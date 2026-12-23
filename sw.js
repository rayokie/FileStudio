// FileStudio v6 Service Worker — Persistent, Self-Healing Offline-First PWA
// Version and build come from js/changelog.js so every update is detected cleanly.
try { importScripts('js/changelog.js'); } catch (e) {}
const VERSION = ((self.CHANGELOG && self.CHANGELOG.version) || '6') + '-' + ((self.CHANGELOG && self.CHANGELOG.build) || 1);
const CACHE = 'filestudio-' + VERSION;
const CORE_REQUIRED = ['index.html', 'style.css', 'js/script.js'];
const LOCAL = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'js/script.js', 'js/docs.js', 'js/slide-renderer.js', 'js/slides.js', 'js/micro.js', 'js/engines.js',
  'js/changelog.js', 'js/settings.js', 'js/textlayer.js', 'js/doc-render.js', 'js/ocr-editor.js',
  'js/ai/learn.js', 'js/ai/core.js', 'js/ai/ui.js', 'js/ai/webllm-worker.js',
  'rename/cloud.js', 'js/fx.js', 'js/editor.js', 'js/scanner.js', 'js/inpaint.js',
  'rename/smart.js', 'rename/intel.js', 'rename/tinyml.js', 'rename/ocr.js', 'editor.html',
  'fonts/FSUni-Regular.ttf', 'fonts/FSUni-Bold.ttf', 'fonts/Caveat-Regular.ttf', 'fonts/Caveat-Bold.ttf',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png'
];
const LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];
const LAZY = ['https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'];
const RUNTIME = 'fs-runtime-v1';
const SHARE = 'fs-share-v1';   // files received from the Share menu wait here until the page picks them up
const RUNTIME_HOSTS = ['cdn.jsdelivr.net', 'esm.run', 'cdnjs.cloudflare.com', 'fastly.jsdelivr.net', 'tessdata.projectnaptha.com', 'storage.googleapis.com', 'tfhub.dev', 'www.kaggle.com', 'storage.googleapis.com'];

let repairing = null;

async function cacheOne(cache, url, forceReload) {
  try {
    const req = forceReload ? new Request(url, { cache: 'reload' }) : new Request(url);
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      await cache.put(url, res.clone());
      return true;
    }
  } catch (e) {}
  return false;
}

// Self-healing cache repair: fills in any missing app shell files or libraries without deleting existing ones.
async function repairCache(includeLazy) {
  if (repairing) return repairing;
  repairing = (async () => {
    try {
      const c = await caches.open(CACHE);
      const missingLocal = [];
      for (const u of LOCAL) {
        if (!(await c.match(u, { ignoreSearch: true }))) missingLocal.push(u);
      }
      if (missingLocal.length) {
        await Promise.all(missingLocal.map(u => cacheOne(c, u, false)));
      }
      const libPool = includeLazy ? LIBS.concat(LAZY) : LIBS;
      const missingLibs = [];
      for (const u of libPool) {
        if (!(await c.match(u))) missingLibs.push(u);
      }
      if (missingLibs.length) {
        await Promise.all(missingLibs.map(u => cacheOne(c, u, false)));
      }
      return { repairedLocal: missingLocal.length, repairedLibs: missingLibs.length };
    } finally {
      repairing = null;
    }
  })();
  return repairing;
}

async function hasCoreShell(cache) {
  for (const u of CORE_REQUIRED) {
    if (!(await cache.match(u, { ignoreSearch: true }))) return false;
  }
  return true;
}

// Search current cache first, then fall back to any older filestudio-* cache if OS partially evicted storage.
async function matchAnyAppCache(req, opts) {
  const c = await caches.open(CACHE);
  const direct = await c.match(req, opts);
  if (direct) return direct;
  const keys = await caches.keys();
  for (const k of keys) {
    if (!k.startsWith('filestudio-') || k === CACHE) continue;
    const old = await caches.open(k);
    const hit = await old.match(req, opts);
    if (hit) return hit;
  }
  return null;
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // Cache each file independently so a single flaky asset never aborts installation.
    await Promise.all(LOCAL.map(u => cacheOne(c, u, true)));
    await Promise.all(LIBS.map(u => cacheOne(c, u, false)));
    if (!(await c.match('index.html')) && !(await c.match('./'))) {
      throw new Error('App shell could not be saved');
    }
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // Only delete older filestudio-* caches when the new cache has a verified core shell.
    // Never delete fs-runtime-v1 or fs-models-v1.
    if (await hasCoreShell(c)) {
      for (const k of await caches.keys()) {
        if (k.startsWith('filestudio-') && k !== CACHE) await caches.delete(k);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => {
  const msg = e.data;
  if (msg === 'skip') { self.skipWaiting(); return; }
  if (msg === 'warm' || msg === 'repair') {
    e.waitUntil(repairCache(msg === 'warm').then(info => {
      if (e.ports && e.ports[0]) e.ports[0].postMessage({ ok: true, cache: CACHE, ...info });
    }));
  }
});

// Smart self-recovering offline fallback:
// Never traps an online user. Immediately probes the network and listens for 'online', auto-reloading as soon as reachable.
const offlinePage = () => new Response(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>FileStudio</title><style>' +
  'body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px}' +
  '.box{max-width:360px;background:#161b22;border:1px solid #30363d;border-radius:20px;padding:28px 22px}' +
  'h2{margin:0 0 10px;font-size:1.2rem;color:#58a6ff}p{margin:0 0 18px;color:#8b949e;font-size:.92rem}' +
  'button{background:#58a6ff;color:#0d1117;border:0;border-radius:12px;padding:11px 20px;font:700 .95rem inherit;cursor:pointer}' +
  '.spin{width:28px;height:28px;border:3px solid #30363d;border-top-color:#58a6ff;border-radius:50%;margin:0 auto 14px;animation:s 1s linear infinite}' +
  '@keyframes s{to{transform:rotate(360deg)}}' +
  '</style></head><body><div class="box">' +
  '<div class="spin" id="sp"></div>' +
  '<h2 id="ht">Reconnecting to FileStudio…</h2>' +
  '<p id="hp">Checking your connection so FileStudio can restore its offline files.</p>' +
  '<button id="rb" type="button" onclick="tryNow()">Retry now</button>' +
  '</div><script>' +
  'var reloading=false;' +
  'function tryNow(){if(reloading)return;fetch("./manifest.webmanifest?ping="+Date.now(),{cache:"no-store"}).then(function(r){if(r&&r.ok){reloading=true;location.reload();}}).catch(function(){' +
  'document.getElementById("sp").style.display="none";' +
  'document.getElementById("ht").textContent="You appear to be offline";' +
  'document.getElementById("hp").textContent="FileStudio\'s offline files were cleared by the browser. Connect to the internet briefly and it will open automatically.";' +
  '});}' +
  'window.addEventListener("online",function(){document.getElementById("sp").style.display="block";document.getElementById("ht").textContent="Connection restored…";tryNow();});' +
  'document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")tryNow();});' +
  'tryNow();setInterval(tryNow,3000);' +
  '</script></body></html>',
  { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
);

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);

  // Share target: another app sent files to FileStudio. Park them, then open the app, which adds them to the list.
  if (req.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      try {
        const fd = await req.formData();
        const list = fd.getAll('files').filter(f => f && typeof f !== 'string');
        await caches.delete(SHARE);
        const c = await caches.open(SHARE);
        let i = 0;
        for (const f of list) {
          await c.put('./shared/' + i, new Response(f, { headers: {
            'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'shared-file'),
            'X-Index': String(i), 'X-Last': String(f.lastModified || Date.now()) } }));
          i++;
        }
      } catch (err) {}
      return Response.redirect(new URL('index.html?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }

  if (req.method !== 'GET') return;

  // Connectivity probe bypasses cache completely so online detection is always truthful.
  if (url.origin === location.origin && url.searchParams.has('ping')) {
    e.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  const lib = LIBS.includes(req.url) || LAZY.includes(req.url);
  if (url.origin !== location.origin && !lib) {
    if (!RUNTIME_HOSTS.includes(url.hostname) || req.headers.has('range')) return;
    e.respondWith((async () => {
      const rc = await caches.open(RUNTIME);
      const hit = await rc.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) rc.put(req, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return new Response('', { status: 504 });
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    if (req.mode === 'navigate') {
      const cached = (await matchAnyAppCache(req, { ignoreSearch: true }))
        || (await matchAnyAppCache('index.html', { ignoreSearch: true }))
        || (await matchAnyAppCache('./', { ignoreSearch: true }));
      if (cached) return cached;
      // Cache was evicted! Fetch from network, save immediately, and self-heal the entire shell cache.
      for (let attempt = 0; attempt < 3; attempt++) try {
        const res = await fetch(attempt === 0 ? req : 'index.html', { cache: 'no-cache' });
        if (res && res.ok) {
          c.put('index.html', res.clone()).catch(() => {});
          e.waitUntil(repairCache(false));
          return res;
        }
      } catch (err) { await new Promise(r => setTimeout(r, 400 * (attempt + 1))); }
      return offlinePage();
    }

    const hit = await matchAnyAppCache(req, { ignoreSearch: !lib });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()).catch(() => {});
      return res;
    } catch (err) {
      return new Response('', { status: 504 });
    }
  })());
});
