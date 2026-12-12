// The version and build come from changelog.js. Edit THAT file for every upload (browsers re-check imported scripts too),
// and installed apps will show an "update available" pop-up.
try { importScripts('changelog.js'); } catch (e) {}
const VERSION = ((self.CHANGELOG && self.CHANGELOG.version) || '0') + '-' + ((self.CHANGELOG && self.CHANGELOG.build) || 0);
const CACHE = 'filestudio-' + VERSION;
const LOCAL = ['./', 'index.html', 'style.css', 'script.js', 'docs.js', 'changelog.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png'];
const LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];
const LAZY = ['https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'];   // big; cached on first use or when the app asks

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // Each file on its own: one missing file must never stop the app from installing (that is what caused "site not found" offline).
    await Promise.all(LOCAL.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await Promise.all(LIBS.map(u => c.add(u).catch(() => {})));
    if (!(await c.match('index.html')) && !(await c.match('./'))) throw new Error('App shell could not be saved');   // retry later instead of activating a broken copy
    // No skipWaiting here: an update waits until the person taps Update, so the app never changes under their hands.
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('filestudio-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => {
  if (e.data === 'skip') { self.skipWaiting(); return; }
  if (e.data !== 'warm') return;
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(LAZY.map(u => c.match(u).then(h => h || c.add(u)).catch(() => {})))));
});

const offlinePage = () => new Response(
  '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Filestudio</title>' +
  '<body style="font:16px system-ui;background:#0B192C;color:#e6edf3;display:grid;place-items:center;height:100vh;margin:0;text-align:center;padding:24px">' +
  '<div><h2>Filestudio isn\'t saved on this device yet</h2><p>Open it once while online and it will work offline from then on.</p></div>',
  { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const lib = LIBS.includes(req.url) || LAZY.includes(req.url);
  if (url.origin !== location.origin && !lib) return;

  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    // Opening the app: always answer from the saved copy, whatever the URL looks like. No network wait, no "not found".
    if (req.mode === 'navigate') {
      return (await c.match(req, { ignoreSearch: true })) || (await c.match('index.html')) || (await c.match('./'))
        || fetch(req).catch(offlinePage);
    }
    // Everything else: saved copy first (instant), network only when it isn't saved yet.
    const hit = await c.match(req, { ignoreSearch: !lib });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone());
      return res;
    } catch { return new Response('', { status: 504 }); }
  })());
});
