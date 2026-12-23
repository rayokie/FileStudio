'use strict';
// FSSettings: one place for every preference. Appearance (theme, AMOLED, accent, custom colour, wallpaper, dynamic colours),
// privacy, permissions, online AI, layouts, data. Everything is stored on this device only (localStorage + IndexedDB for wallpaper).
(() => {
    const KEY = 'fs-settings-v1';
    const DEF = {
        theme: 'system',
        amoled: false,
        accent: 'blue',
        customAccent: '#2563eb',
        dynamicColor: false,
        dynamicAccent: '',
        dynamicPalette: [],
        hasWallpaper: false,
        haptics: true,
        uiSounds: true,
        motion: 'system',
        multiUp: false,
        saveHistory: true,
        learn: true,
        handFont: 'caveat',
        afterConvert: 'ask'
    };
    const cfg = Object.assign({}, DEF);
    try { Object.assign(cfg, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch {}
    const subs = new Set();
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch {} };
    const $ = id => document.getElementById(id);

    const ACCENTS = {
        blue:   { name: 'Blue',   light: '#2563eb', dark: '#58a6ff', hl: '#1d4ed8', hd: '#79b8ff' },
        violet: { name: 'Violet', light: '#7c3aed', dark: '#a78bfa', hl: '#6d28d9', hd: '#c4b5fd' },
        teal:   { name: 'Teal',   light: '#0d9488', dark: '#2dd4bf', hl: '#0f766e', hd: '#5eead4' },
        green:  { name: 'Green',  light: '#16a34a', dark: '#4ade80', hl: '#15803d', hd: '#86efac' },
        orange: { name: 'Orange', light: '#ea580c', dark: '#fb923c', hl: '#c2410c', hd: '#fdba74' },
        pink:   { name: 'Pink',   light: '#db2777', dark: '#f472b6', hl: '#be185d', hd: '#f9a8d4' }
    };

    // ---------------------------------------------------------------- colour helpers
    function hexToRgb(hex) {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
        if (!m) return { r: 37, g: 99, b: 235 };
        const n = parseInt(m[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }
    function rgbToHex(r, g, b) {
        const cl = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
        return '#' + cl(r) + cl(g) + cl(b);
    }
    function rgbToHsl(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        let h = 0, s = 0, l = (max + min) / 2;
        if (max !== min) {
            const d = max - min;
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
            else if (max === g) h = ((b - r) / d + 2) / 6;
            else h = ((r - g) / d + 4) / 6;
        }
        return { h: h * 360, s: s * 100, l: l * 100 };
    }
    function hslToHex(h, s, l) {
        h = ((h % 360) + 360) % 360;
        s = Math.max(0, Math.min(100, s)) / 100;
        l = Math.max(0, Math.min(100, l)) / 100;
        const c = (1 - Math.abs(2 * l - 1)) * s;
        const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
        const m = l - c / 2;
        let r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; }
        else if (h < 120) { r = x; g = c; }
        else if (h < 180) { g = c; b = x; }
        else if (h < 240) { g = x; b = c; }
        else if (h < 300) { r = x; b = c; }
        else { r = c; b = x; }
        return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
    }
    function relLuminance(hex) {
        const { r, g, b } = hexToRgb(hex);
        const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    }
    function deriveAccent(hex) {
        const { r, g, b } = hexToRgb(hex);
        const hsl = rgbToHsl(r, g, b);
        // Light mode: keep rich and readable on white surfaces
        const lightL = Math.max(30, Math.min(54, hsl.l));
        const lightS = Math.max(hsl.s, hsl.s > 8 ? 48 : hsl.s);
        const light = hslToHex(hsl.h, lightS, lightL);
        const hl = hslToHex(hsl.h, Math.min(100, lightS + 4), Math.max(22, lightL - 8));
        // Dark mode: lift lightness so accent pops cleanly on dark/AMOLED surfaces
        const darkL = Math.max(64, Math.min(76, hsl.l + 18));
        const darkS = Math.max(hsl.s, hsl.s > 8 ? 55 : hsl.s);
        const dark = hslToHex(hsl.h, darkS, darkL);
        const hd = hslToHex(hsl.h, Math.min(100, darkS + 4), Math.min(86, darkL + 8));
        return { light, dark, hl, hd };
    }

    // ---------------------------------------------------------------- wallpaper IndexedDB + auto-crop + Monet palette
    const WP_DB = 'fs-wallpaper-v1';
    const WP_STORE = 'wp';
    let wpObjectUrl = null;
    let wpPreviewEl = null;

    function openWpDb() {
        return new Promise((res, rej) => {
            try {
                const req = indexedDB.open(WP_DB, 1);
                req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(WP_STORE)) req.result.createObjectStore(WP_STORE); };
                req.onsuccess = () => res(req.result);
                req.onerror = () => rej(req.error);
            } catch (e) { rej(e); }
        });
    }
    async function saveWallpaperBlob(blob) {
        const db = await openWpDb();
        return new Promise((res, rej) => {
            const tx = db.transaction(WP_STORE, 'readwrite');
            tx.objectStore(WP_STORE).put(blob, 'current');
            tx.oncomplete = () => { db.close(); res(); };
            tx.onerror = () => { db.close(); rej(tx.error); };
        });
    }
    async function loadWallpaperBlob() {
        try {
            const db = await openWpDb();
            return await new Promise((res, rej) => {
                const tx = db.transaction(WP_STORE, 'readonly');
                const r = tx.objectStore(WP_STORE).get('current');
                r.onsuccess = () => { db.close(); res(r.result || null); };
                r.onerror = () => { db.close(); rej(r.error); };
            });
        } catch { return null; }
    }
    async function deleteWallpaperBlob() {
        try {
            const db = await openWpDb();
            await new Promise((res, rej) => {
                const tx = db.transaction(WP_STORE, 'readwrite');
                tx.objectStore(WP_STORE).delete('current');
                tx.oncomplete = () => { db.close(); res(); };
                tx.onerror = () => { db.close(); rej(tx.error); };
            });
        } catch {}
    }

    function applyWallpaperUrl(url) {
        const bg = $('fs-wallpaper-bg');
        if (wpObjectUrl && wpObjectUrl !== url) { try { URL.revokeObjectURL(wpObjectUrl); } catch {} }
        wpObjectUrl = url || null;
        if (bg) bg.style.backgroundImage = url ? `url("${url}")` : '';
        document.documentElement.classList.toggle('has-wallpaper', !!url);
        if (wpPreviewEl) {
            wpPreviewEl.style.backgroundImage = url ? `url("${url}")` : '';
            wpPreviewEl.classList.toggle('empty', !url);
        }
    }

    async function loadAndApplyWallpaper() {
        if (!cfg.hasWallpaper) { applyWallpaperUrl(null); return; }
        const blob = await loadWallpaperBlob();
        if (!blob) {
            cfg.hasWallpaper = false; save();
            applyWallpaperUrl(null);
            return;
        }
        applyWallpaperUrl(URL.createObjectURL(blob));
    }

    function loadImageElement(file) {
        return new Promise((res, rej) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); res(img); };
            img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read that image.')); };
            img.src = url;
        });
    }

    function extractWallpaperPalette(canvas) {
        const s = 64;
        const small = document.createElement('canvas');
        small.width = s; small.height = s;
        const ctx = small.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(canvas, 0, 0, s, s);
        const data = ctx.getImageData(0, 0, s, s).data;
        // 18 hue buckets (20 deg each) weighted by saturation & mid-tone vibrancy
        const buckets = Array.from({ length: 18 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
        const fallback = { w: 0, r: 0, g: 0, b: 0 };
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue;
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const hsl = rgbToHsl(r, g, b);
            fallback.w += 1; fallback.r += r; fallback.g += g; fallback.b += b;
            if (hsl.l < 12 || hsl.l > 90 || hsl.s < 14) continue;
            const bi = Math.floor(hsl.h / 20) % 18;
            const lWeight = 1 - Math.abs(hsl.l - 50) / 50;
            const weight = (0.35 + (hsl.s / 100) * 1.65) * (0.4 + lWeight * 0.6);
            buckets[bi].w += weight;
            buckets[bi].r += r * weight;
            buckets[bi].g += g * weight;
            buckets[bi].b += b * weight;
        }
        const ranked = buckets
            .map((bk, idx) => ({ idx, w: bk.w, hex: bk.w > 0 ? rgbToHex(bk.r / bk.w, bk.g / bk.w, bk.b / bk.w) : null }))
            .filter(x => x.hex && x.w > 0)
            .sort((a, b) => b.w - a.w);

        const picked = [];
        for (const cand of ranked) {
            // Keep hues reasonably distinct (>= 2 buckets / ~40 deg apart)
            if (picked.every(p => { const d = Math.abs(p.idx - cand.idx); return Math.min(d, 18 - d) >= 2; })) {
                const rgb = hexToRgb(cand.hex);
                const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b);
                const refined = hslToHex(hsl.h, Math.max(46, Math.min(82, hsl.s)), Math.max(40, Math.min(58, hsl.l)));
                picked.push({ idx: cand.idx, hex: refined });
            }
            if (picked.length >= 5) break;
        }
        if (!picked.length && fallback.w > 0) {
            const hex = rgbToHex(fallback.r / fallback.w, fallback.g / fallback.w, fallback.b / fallback.w);
            picked.push({ idx: 0, hex });
        }
        small.width = small.height = 0;
        return picked.map(p => p.hex);
    }

    async function processWallpaperUpload(file) {
        const img = await loadImageElement(file);
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const vw = Math.max(320, window.innerWidth || screen.width || 390);
        const vh = Math.max(480, window.innerHeight || screen.height || 844);
        let tw = Math.round(vw * dpr);
        let th = Math.round(vh * dpr);
        const maxDim = 1920;
        if (Math.max(tw, th) > maxDim) {
            const k = maxDim / Math.max(tw, th);
            tw = Math.round(tw * k);
            th = Math.round(th * k);
        }
        const srcAspect = img.naturalWidth / Math.max(1, img.naturalHeight);
        const dstAspect = tw / Math.max(1, th);
        let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
        if (srcAspect > dstAspect) {
            sw = img.naturalHeight * dstAspect;
            sx = (img.naturalWidth - sw) / 2;
        } else {
            sh = img.naturalWidth / dstAspect;
            sy = (img.naturalHeight - sh) / 2;
        }
        const cv = document.createElement('canvas');
        cv.width = tw; cv.height = th;
        const ctx = cv.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, tw, th);

        const palette = extractWallpaperPalette(cv);
        const blob = await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.88));
        cv.width = cv.height = 0;
        if (!blob) throw new Error('Could not save wallpaper on this device.');

        await saveWallpaperBlob(blob);
        cfg.hasWallpaper = true;
        cfg.dynamicPalette = palette;
        if (palette.length) {
            cfg.dynamicAccent = palette[0];
            cfg.dynamicColor = true;
        }
        save();
        applyWallpaperUrl(URL.createObjectURL(blob));
        applyTheme();
        sync();
        subs.forEach(f => { try { f('wallpaper', true); } catch {} });
    }

    async function removeWallpaper() {
        await deleteWallpaperBlob();
        cfg.hasWallpaper = false;
        cfg.dynamicColor = false;
        cfg.dynamicAccent = '';
        cfg.dynamicPalette = [];
        save();
        applyWallpaperUrl(null);
        applyTheme();
        sync();
        subs.forEach(f => { try { f('wallpaper', false); } catch {} });
    }

    // ---------------------------------------------------------------- theme engine
    const darkRules = [];
    function collectRules() {
        if (darkRules.length) return;
        for (const sheet of document.styleSheets) {
            let rules; try { rules = sheet.cssRules; } catch { continue; }
            for (const r of rules) if (r.type === CSSRule.MEDIA_RULE && /prefers-color-scheme:\s*dark/.test(r.media.mediaText)) darkRules.push({ r, orig: r.media.mediaText });
        }
    }
    const systemDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
    function resolveAccent() {
        if (cfg.dynamicColor && cfg.hasWallpaper && cfg.dynamicAccent) {
            return deriveAccent(cfg.dynamicAccent);
        }
        if (cfg.accent === 'custom' && cfg.customAccent) {
            return deriveAccent(cfg.customAccent);
        }
        return ACCENTS[cfg.accent] || ACCENTS.blue;
    }
    function applyTheme() {
        collectRules();
        const mode = cfg.theme;
        darkRules.forEach(({ r, orig }) => { try { r.media.mediaText = mode === 'dark' ? 'all' : mode === 'light' ? 'not all' : orig; } catch {} });
        const dark = mode === 'dark' || (mode === 'system' && systemDark());
        const root = document.documentElement;
        root.dataset.theme = dark ? 'dark' : 'light';
        root.classList.toggle('amoled', dark && cfg.amoled);
        root.style.colorScheme = dark ? 'dark' : 'light';
        const a = resolveAccent();
        const acc = dark ? a.dark : a.light;
        const hov = dark ? a.hd : a.hl;
        const onAcc = relLuminance(acc) > 0.42 ? '#0d1117' : '#ffffff';
        root.style.setProperty('--accent', acc);
        root.style.setProperty('--accent-hover', hov);
        root.style.setProperty('--on-accent', onAcc);
        root.style.setProperty('--badge-bg', `color-mix(in srgb, ${acc} 12%, transparent)`);
        root.style.setProperty('--badge-text', dark ? acc : a.hl);
        const bg = dark ? (cfg.amoled ? '#000000' : '#0d1117') : '#f5f6f8';
        document.querySelectorAll('meta[name="theme-color"]').forEach(m => { m.setAttribute('content', bg); m.removeAttribute('media'); });
        root.classList.toggle('reduce-motion', cfg.motion === 'reduce');
    }
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (cfg.theme === 'system') applyTheme(); });

    // Soft, synthesized touch ticks: no downloaded assets, network access or audio files.
    // O-Haptics-style feel: a few short, distinct pulses, each paired with a soft synthesized "tok".
    let ac = null, noise = null, last = 0;
    const FEEL = { tick: [6, 2100, .05, .018], tap: [11, 1250, .09, .030], on: [[8, 30, 14], 1650, .09, .035],
        off: [12, 850, .08, .035], heavy: [24, 520, .14, .060] };
    const kindOf = ms => ms <= 6 ? 'tick' : ms >= 18 ? 'heavy' : 'tap';
    function touchSound(kind) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!cfg.uiSounds || !AC || document.visibilityState === 'hidden' || performance.now() - last < 40) return;
        last = performance.now();
        try {
            ac = ac || new AC({ latencyHint: 'interactive' });
            if (ac.state !== 'running') ac.resume().catch(() => {});
            const [, hz, vol, len] = FEEL[kind] || FEEL.tap, t = ac.currentTime;
            if (!noise) { noise = ac.createBuffer(1, ac.sampleRate * .012 | 0, ac.sampleRate); const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 4); }
            const n = ac.createBufferSource(), f = ac.createBiquadFilter(), ng = ac.createGain();
            n.buffer = noise; f.type = 'bandpass'; f.frequency.value = hz * 2.4; f.Q.value = 1.4; ng.gain.value = vol * .7;
            n.connect(f).connect(ng).connect(ac.destination); n.start(t);
            const o = ac.createOscillator(), g = ac.createGain();
            o.frequency.setValueAtTime(hz, t); o.frequency.exponentialRampToValueAtTime(hz * .6, t + len);
            g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + .002); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
            o.connect(g).connect(ac.destination); o.start(t); o.stop(t + len + .01);
        } catch {}
    }
    function haptic(ms, kind) {
        kind = kind || kindOf(ms || 8);
        if (cfg.haptics && navigator.vibrate) { try { navigator.vibrate((FEEL[kind] || FEEL.tap)[0]); } catch {} }
        touchSound(kind);
    }

    // Give ordinary taps the same quiet sound too; explicit haptic() calls still
    // control vibration and are debounced here so a single tap never double-clicks.
    document.addEventListener('click', e => {
        if (!e.isTrusted) return;
        const target = e.target && e.target.closest ? e.target : null;
        if (!target) return;
        const control = target.closest('button, [role="button"], [role="radio"], [role="switch"], input[type="checkbox"], input[type="range"], select, summary');
        const toggleRow = target.closest('.set-row');
        if ((control && !control.disabled) || (toggleRow && toggleRow.querySelector('.set-sw-in'))) {
            const box = target.matches('input[type="checkbox"]') ? target : null;
            if (box) haptic(8, box.checked ? 'on' : 'off'); else touchSound('tap');
        }
    }, true);

    function get(k) { return cfg[k]; }
    function set(k, v) {
        if (cfg[k] === v) return;
        cfg[k] = v; save();
        if (k === 'haptics' && !v && navigator.vibrate) { try { navigator.vibrate(0); } catch {} }
        if (['theme', 'amoled', 'accent', 'customAccent', 'dynamicColor', 'dynamicAccent', 'motion'].includes(k)) applyTheme();
        subs.forEach(f => { try { f(k, v); } catch {} });
    }

    // ---------------------------------------------------------------- sheet markup helpers
    const h = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
    const ICON = {
        paint: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.3A3.7 3.7 0 0 0 21 8.7C21 5.4 17 3 12 3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7" r="1"/>',
        lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
        cloud: '<path d="M18 10a6 6 0 0 0-11.7-1.5A4.5 4.5 0 0 0 7 18h11a4 4 0 0 0 0-8z"/>',
        key: '<circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3M17 6l3 3M14.5 8.5l2 2"/>',
        layout: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 12h18M12 3v18"/>',
        db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
        info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
        spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
        back: '<path d="M15 18l-6-6 6-6"/>',
        fwd: '<path d="M9 6l6 6-6 6"/>',
        chev: '<path d="M6 9l6 6 6-6"/>',
        image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>'
    };
    const svg = (name, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;

    const accordionBlocks = [];
    function setAccordionOpen(targetSec, scrollInto) {
        accordionBlocks.forEach(sec => {
            const isTarget = sec === targetSec;
            sec.wrap.classList.toggle('open', isTarget);
            sec.head.setAttribute('aria-expanded', String(isTarget));
        });
        if (targetSec && scrollInto) {
            setTimeout(() => {
                try { targetSec.wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
            }, 180);
        }
    }

    function section(id, icon, title, sub, pill) {
        const wrap = h('section', 'set-block'); wrap.dataset.id = id;
        const head = h('button', 'set-block-head');
        head.type = 'button';
        head.setAttribute('aria-expanded', 'false');
        const ic = h('span', 'set-ic'); ic.innerHTML = svg(icon);
        const tx = h('span', 'set-sec-tx'); tx.append(h('strong', '', title), h('small', '', sub));
        const chev = h('span', 'set-block-chev'); chev.innerHTML = svg('chev', 18);
        head.append(ic, tx);
        if (pill) head.append(h('span', 'set-pill', pill));
        head.append(chev);

        const body = h('div', 'set-block-body');
        const bodyIn = h('div', 'set-block-body-in');
        const inner = h('div', 'set-card' + (id === 'ai' ? ' bare' : '')); inner.dataset.id = id;
        bodyIn.append(inner);
        body.append(bodyIn);
        wrap.append(head, body);

        const obj = { id, wrap, head, inner, title, icon };
        accordionBlocks.push(obj);
        head.onclick = () => {
            const willOpen = !wrap.classList.contains('open');
            setAccordionOpen(willOpen ? obj : null, willOpen);
            haptic(8);
        };
        return obj;
    }
    function toggleRow(title, desc, get_, set_, opts = {}) {
        const row = h('label', 'set-row' + (opts.warn ? ' warn' : ''));
        const tx = h('span', 'set-tx'); tx.append(h('strong', '', title)); if (desc) tx.append(h('small', '', desc));
        const input = h('input'); input.type = 'checkbox'; input.className = 'set-sw-in'; input.checked = !!get_();
        const track = h('span', 'set-sw'); track.setAttribute('aria-hidden', 'true');
        input.onchange = () => { set_(input.checked); haptic(8); };
        row.append(tx, input, track);
        row.sync = () => { input.checked = !!get_(); };
        row.input = input;
        return row;
    }
    function segRow(title, options, get_, set_) {
        const row = h('div', 'set-row col');
        row.append(h('span', 'set-tx')); row.firstChild.append(h('strong', '', title));
        const seg = h('div', 'set-seg'); seg.setAttribute('role', 'radiogroup'); seg.setAttribute('aria-label', title);
        options.forEach(([v, label]) => {
            const b = h('button', '', label); b.type = 'button'; b.setAttribute('role', 'radio'); b.dataset.v = v;
            b.onclick = () => { set_(v); haptic(8); mark(); };
            seg.append(b);
        });
        const mark = () => seg.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.v === String(get_()))));
        mark(); row.append(seg); row.sync = mark;
        return row;
    }
    function actionRow(title, desc, label, fn, danger) {
        const row = h('div', 'set-row');
        const tx = h('span', 'set-tx'); tx.append(h('strong', '', title)); if (desc) tx.append(h('small', '', desc));
        const b = h('button', 'set-btn' + (danger ? ' danger' : ''), label); b.type = 'button';
        b.onclick = async () => { b.disabled = true; try { await fn(b); } finally { b.disabled = false; } };
        row.append(tx, b);
        return row;
    }
    function infoRow(title, desc, badgeText, badgeKind) {
        const row = h('div', 'set-row');
        const tx = h('span', 'set-tx'); tx.append(h('strong', '', title)); if (desc) tx.append(h('small', '', desc));
        const b = h('span', 'set-badge ' + (badgeKind || ''), badgeText);
        row.append(tx, b); row.badge = b;
        return row;
    }
    const note = (txt, cls) => h('p', 'set-note' + (cls ? ' ' + cls : ''), txt);

    // ---------------------------------------------------------------- the sheet
    let modal, syncers = [];
    const sync = () => syncers.forEach(f => { try { f(); } catch {} });

    function build() {
        accordionBlocks.length = 0;
        modal = h('div', 'modal'); modal.id = 'settings-modal';
        modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-labelledby', 'settings-title');
        const box = h('div', 'modal-content modal-lg settings-box');
        const grab = h('div', 'grabber'); grab.setAttribute('aria-hidden', 'true');
        const head = h('div', 'modal-header');
        const hd = h('div'); const t = h('h2', '', 'Settings & Privacy'); t.id = 'settings-title'; hd.append(t, h('p', 'ver', 'Theme, AI, permissions and layout preferences'));
        const x = h('button', 'close-btn', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.onclick = close;
        head.append(hd, x);
        const scroll = h('div', 'set-scroll');
        const track = (row) => { if (row.sync) syncers.push(row.sync); return row; };

        // --- Appearance
        const ap = section('appearance', 'paint', 'Appearance', 'Theme, colour, wallpaper and feel');
        ap.inner.append(
            track(segRow('Theme', [['system', 'System'], ['light', 'Light'], ['dark', 'Dark'], ['amoled', 'AMOLED']], () => (cfg.theme === 'dark' && cfg.amoled ? 'amoled' : cfg.theme), v => {
            if (v === 'amoled') {
                cfg.theme = 'dark'; cfg.amoled = true; save(); applyTheme();
                subs.forEach(f => { try { f('theme', 'dark'); f('amoled', true); } catch {} });
            } else {
                cfg.amoled = false; cfg.theme = v; save(); applyTheme();
                subs.forEach(f => { try { f('amoled', false); f('theme', v); } catch {} });
            }
        }))
        );

        // Accent colour swatches + custom colour picker at the end
        const sw = h('div', 'set-row col');
        const swHead = h('span', 'set-tx');
        const swTitle = h('strong', '', 'Accent colour');
        const swSub = h('small', '', '');
        swHead.append(swTitle, swSub);
        sw.append(swHead);

        const dots = h('div', 'set-dots'); dots.setAttribute('role', 'radiogroup'); dots.setAttribute('aria-label', 'Accent colour');
        Object.entries(ACCENTS).forEach(([k, a]) => {
            const d = h('button', 'set-dot'); d.type = 'button'; d.setAttribute('role', 'radio'); d.setAttribute('aria-label', a.name); d.dataset.k = k; d.style.setProperty('--c', a.light);
            d.onclick = () => {
                cfg.dynamicColor = false;
                set('accent', k);
                haptic(8);
                sync();
            };
            dots.append(d);
        });

        // Custom colour picker swatch at the end
        const pickerWrap = h('label', 'set-dot set-dot-picker');
        pickerWrap.setAttribute('aria-label', 'Pick any custom colour');
        pickerWrap.title = 'Choose any colour';
        const colorInput = h('input', 'set-color-input');
        colorInput.type = 'color';
        colorInput.value = cfg.customAccent || '#2563eb';
        colorInput.setAttribute('aria-label', 'Custom accent colour');
        const pickerIcon = h('span', 'set-picker-ic');
        pickerIcon.setAttribute('aria-hidden', 'true');
        pickerIcon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>';
        pickerWrap.append(colorInput, pickerIcon);
        const onPickColor = () => {
            cfg.dynamicColor = false;
            cfg.customAccent = colorInput.value;
            cfg.accent = 'custom';
            save();
            applyTheme();
            sync();
            subs.forEach(f => { try { f('accent', 'custom'); } catch {} });
        };
        colorInput.addEventListener('input', onPickColor);
        colorInput.addEventListener('change', () => { onPickColor(); haptic(8); });
        dots.append(pickerWrap);

        sw.sync = () => {
            const dynActive = !!(cfg.dynamicColor && cfg.hasWallpaper && cfg.dynamicAccent);
            dots.querySelectorAll('.set-dot[data-k]').forEach(d => {
                d.setAttribute('aria-checked', String(!dynActive && d.dataset.k === cfg.accent));
            });
            const isCustom = !dynActive && cfg.accent === 'custom';
            pickerWrap.classList.toggle('is-active', isCustom);
            pickerWrap.style.setProperty('--c', cfg.customAccent || '#2563eb');
            colorInput.value = cfg.customAccent || '#2563eb';
            swSub.textContent = dynActive
                ? 'Using Dynamic colour from your wallpaper'
                : isCustom ? `Custom (${(cfg.customAccent || '').toUpperCase()})` : 'Pick a preset or choose any colour at the end.';
        };
        sw.sync(); sw.append(dots); syncers.push(sw.sync);
        ap.inner.append(sw);

        // Custom wallpaper & Dynamic colours
        const wpRow = h('div', 'set-row col');
        const wpHead = h('span', 'set-tx');
        wpHead.append(h('strong', '', 'Custom wallpaper'), h('small', '', 'Auto-cropped to your display size. Stored only on this device.'));
        const wpCtrl = h('div', 'set-wp-ctrl');
        const wpPrev = h('div', 'set-wp-preview empty');
        wpPrev.innerHTML = svg('image', 20);
        wpPreviewEl = wpPrev;
        const wpInput = h('input'); wpInput.type = 'file'; wpInput.accept = 'image/*'; wpInput.hidden = true;
        const wpPick = h('button', 'set-btn', 'Upload wallpaper'); wpPick.type = 'button';
        const wpRemove = h('button', 'set-btn danger', 'Remove'); wpRemove.type = 'button';
        wpPick.onclick = () => wpInput.click();
        wpInput.onchange = async () => {
            const f = wpInput.files && wpInput.files[0];
            wpInput.value = '';
            if (!f) return;
            wpPick.disabled = true;
            const prevTxt = wpPick.textContent;
            wpPick.textContent = 'Cropping…';
            try {
                await processWallpaperUpload(f);
                haptic(10);
                toast('Wallpaper applied & cropped to screen');
            } catch (err) {
                toast(err && err.message ? err.message : 'Could not apply wallpaper', true);
            } finally {
                wpPick.disabled = false;
                wpPick.textContent = cfg.hasWallpaper ? 'Change' : prevTxt;
            }
        };
        wpRemove.onclick = async () => {
            await removeWallpaper();
            haptic(8);
            toast('Wallpaper removed');
        };
        wpCtrl.append(wpPrev, wpPick, wpRemove, wpInput);
        wpRow.append(wpHead, wpCtrl);
        wpRow.sync = () => {
            wpPick.textContent = cfg.hasWallpaper ? 'Change' : 'Upload wallpaper';
            wpRemove.hidden = !cfg.hasWallpaper;
            if (wpObjectUrl) {
                wpPrev.style.backgroundImage = `url("${wpObjectUrl}")`;
                wpPrev.classList.remove('empty');
            } else {
                wpPrev.style.backgroundImage = '';
                wpPrev.classList.add('empty');
            }
        };
        wpRow.sync(); syncers.push(wpRow.sync);
        ap.inner.append(wpRow);

        // Dynamic colours toggle + extracted swatches
        const dynRow = toggleRow(
            'Dynamic colours',
            'Automatically match accent colours to your custom wallpaper.',
            () => !!(cfg.dynamicColor && cfg.hasWallpaper),
            v => {
                if (v && !cfg.hasWallpaper) {
                    toast('Upload a wallpaper first to use Dynamic colours');
                    dynRow.sync();
                    return;
                }
                if (v && !cfg.dynamicAccent && cfg.dynamicPalette && cfg.dynamicPalette.length) {
                    cfg.dynamicAccent = cfg.dynamicPalette[0];
                }
                set('dynamicColor', v);
                sync();
            }
        );
        ap.inner.append(track(dynRow));

        const dynSwRow = h('div', 'set-row col set-dyn-row');
        const dynSwHead = h('span', 'set-tx');
        dynSwHead.append(h('small', '', 'Wallpaper palette'));
        const dynDots = h('div', 'set-dots set-dyn-dots');
        dynSwRow.append(dynSwHead, dynDots);
        dynSwRow.sync = () => {
            const show = !!(cfg.hasWallpaper && cfg.dynamicColor && Array.isArray(cfg.dynamicPalette) && cfg.dynamicPalette.length);
            dynSwRow.hidden = !show;
            if (!show) return;
            dynDots.textContent = '';
            cfg.dynamicPalette.forEach((hex, idx) => {
                const d = h('button', 'set-dot');
                d.type = 'button';
                d.setAttribute('aria-label', `Wallpaper colour ${idx + 1}`);
                d.style.setProperty('--c', hex);
                d.setAttribute('aria-checked', String(cfg.dynamicAccent === hex));
                d.onclick = () => {
                    cfg.dynamicColor = true;
                    set('dynamicAccent', hex);
                    haptic(8);
                    sync();
                };
                dynDots.append(d);
            });
        };
        dynSwRow.sync(); syncers.push(dynSwRow.sync);
        ap.inner.append(dynSwRow);

        ap.inner.append(
            track(toggleRow('Vibration feedback', 'A light tap when you pick an option.', () => cfg.haptics, v => set('haptics', v))),
            track(toggleRow('Touch sounds', 'Quiet, tactile clicks for taps and selections.', () => cfg.uiSounds, v => set('uiSounds', v))),
            track(toggleRow('Reduce motion', 'Fewer animations. Also follows your phone setting.', () => cfg.motion === 'reduce', v => set('motion', v ? 'reduce' : 'system')))
        );

        // --- Privacy
        const pv = section('privacy', 'lock', 'Privacy', 'What is kept and what is forgotten');
        const acRow = toggleRow('Clear files after converting', 'Removes your selection once the PDF is saved.',
            () => { try { return localStorage.getItem('fs-autoclear') !== '0'; } catch { return true; } },
            v => { try { localStorage.setItem('fs-autoclear', v ? '1' : '0'); } catch {} const c = $('auto-clear'); if (c) c.checked = v; });
        pv.inner.append(
            track(acRow),
            track(toggleRow('Keep a history of converted files', 'Off: files are saved to your downloads only, nothing is stored inside FileStudio.', () => cfg.saveHistory, v => set('saveHistory', v))),
            track(toggleRow('Learn from the names I choose', 'Stays on this device. Only word counts are kept, never your text.', () => cfg.learn, v => set('learn', v))),
            actionRow('Erase learned naming data', 'Forget everything the name suggester learned.', 'Erase', async () => { if (window.SmartAssist) SmartAssist.resetLearning(); toast('Naming data erased'); }),
            actionRow('Delete conversion history', 'Removes saved PDFs and images from inside FileStudio.', 'Delete', async () => {
                if (!(await window.askConfirm('Delete all history?', 'Every converted file stored inside FileStudio is removed. Files already in your downloads stay.', 'Delete all'))) return;
                const b = $('clear-history'); if (b) b.click(); toast('History deleted');
            }, true),
            note('FileStudio converts everything on your device. Nothing is uploaded unless you turn on Online AI below.')
        );

        // --- AI (Online or Offline, built in js/ai/ui.js)
        const ai = section('ai', 'spark', 'FileStudio AI', 'Online or offline. You choose.', 'Optional');
        // --- Permissions
        const pm = section('permissions', 'key', 'Permissions', 'What FileStudio can access');
        const camRow = infoRow('Camera', 'The Camera button opens your phone\u2019s own camera app for one photo. FileStudio never watches the camera.', 'Checking…');
        const stoRow = infoRow('Keep my data safe', 'Asks the browser not to clear FileStudio\u2019s saved files when space runs low.', 'Checking…');
        const netRow = infoRow('Connection', 'Online AI only works while connected.', navigator.onLine ? 'Online' : 'Offline', navigator.onLine ? 'ok' : '');
        pm.inner.append(camRow, stoRow, netRow);
        const reqBtn = actionRow('Protect saved files', 'Request persistent storage now.', 'Allow', async () => { await refreshPerms(); if (navigator.storage && navigator.storage.persist) { await navigator.storage.persist(); await refreshPerms(); } });
        pm.inner.append(reqBtn);
        const never = h('div', 'set-never');
        ['Location', 'Microphone', 'Contacts', 'Notifications', 'Background access'].forEach(n => { const c = h('span', 'set-chip'); c.append(h('i'), document.createTextNode(n)); never.append(c); });
        const neverHead = h('div', 'set-tx pad'); neverHead.append(h('strong', '', 'Not used by FileStudio'));
        pm.inner.append(neverHead, never, note('Never requested. Files are opened only when you pick them, and access ends right after.'));
        pm.inner.append(note('To change a permission: Android Settings → Apps → your browser or FileStudio → Permissions. In Chrome you can also tap the lock icon next to the address.', 'soft'));
        async function refreshPerms() {
            netRow.badge.textContent = navigator.onLine ? 'Online' : 'Offline'; netRow.badge.className = 'set-badge ' + (navigator.onLine ? 'ok' : '');
            try {
                if (navigator.permissions && navigator.permissions.query) {
                    const r = await navigator.permissions.query({ name: 'camera' });
                    camRow.badge.textContent = r.state === 'granted' ? 'Allowed' : r.state === 'denied' ? 'Blocked' : 'Ask each time'; camRow.badge.className = 'set-badge ' + (r.state === 'denied' ? 'bad' : r.state === 'granted' ? 'ok' : '');
                } else { camRow.badge.textContent = 'Handled by phone'; }
            } catch { camRow.badge.textContent = 'Handled by phone'; }
            try {
                const p = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null;
                stoRow.badge.textContent = p === null ? 'Not supported' : p ? 'Protected' : 'Not yet'; stoRow.badge.className = 'set-badge ' + (p ? 'ok' : '');
                reqBtn.hidden = p !== false;
            } catch { stoRow.badge.textContent = 'Unknown'; }
        }
        build.refreshPerms = refreshPerms;

        // --- Layouts & editor
        const ly = section('layouts', 'layout', 'Layouts, text & editor', 'Export action, page options, PDF text and editing');
        ly.inner.append(
            track(segRow('After converting', [['ask', 'Ask'], ['download', 'Download'], ['share', 'Share']], () => cfg.afterConvert || 'ask', v => set('afterConvert', v))),
            note('Choose whether FileStudio asks Share or Download before saving, downloads directly, or opens the share sheet.', 'soft'),
            track(toggleRow('Micro layouts', 'Show Micro (4, 6 or 9 pages per A4) in the Page size menu. Off by default.', () => cfg.multiUp, v => set('multiUp', v))),
            track(toggleRow('Auto-detect page edges in Crop', 'Finds the paper edges when you open Crop.',
                () => { try { return localStorage.getItem('fs-autocrop') !== '0'; } catch { return true; } },
                v => { try { localStorage.setItem('fs-autocrop', v ? '1' : '0'); } catch {} const c = $('st-autocrop'); if (c) c.checked = v; }))
        );
        const langRow = h('div', 'set-row col'); langRow.append(h('span', 'set-tx')); langRow.firstChild.append(h('strong', '', 'Offline OCR text language'), h('small', '', 'Used in Offline AI mode. Online AI auto-detects the document language automatically.'));
        const sel = h('select', 'set-select'); sel.setAttribute('aria-label', 'Text language');
        const src = $('ocr-lang'); if (src) [...src.options].forEach(o => { const n = h('option', '', o.textContent); n.value = o.value; sel.append(n); });
        sel.onchange = () => { if (src) { src.value = sel.value; src.dispatchEvent(new Event('change', { bubbles: true })); } };
        langRow.sync = () => { if (src) sel.value = src.value; };
        langRow.append(sel); syncers.push(langRow.sync);
        ly.inner.append(langRow);

        const fontRow = h('div', 'set-row col'); fontRow.append(h('span', 'set-tx')); fontRow.firstChild.append(h('strong', '', 'Handwriting font for typed PDF pages'), h('small', '', 'Used when you pick "Typed pages" with Handwriting style, or in the OCR Editor.'));
        const fsel = h('select', 'set-select'); fsel.setAttribute('aria-label', 'Handwriting font');
        function rebuildFontOptions() {
            fsel.textContent = '';
            const list = [['caveat', 'Caveat (built-in)'], ['patrick', 'Patrick Hand (clear)'], ['kalam', 'Kalam (natural)'], ['indie', 'Indie Flower (casual)']];
            const cm = window.FSText && FSText.getCustomFontMeta ? FSText.getCustomFontMeta() : null;
            if (cm) list.unshift(['custom', `Custom: ${cm.name}`]);
            list.forEach(([v, l]) => { const o = h('option', '', l); o.value = v; fsel.append(o); });
            fsel.value = (cfg.handFont === 'custom' && !cm) ? 'caveat' : cfg.handFont;
        }
        rebuildFontOptions();
        fsel.onchange = () => { set('handFont', fsel.value); window.dispatchEvent(new Event('fs-font-picked')); };
        fontRow.sync = () => { rebuildFontOptions(); };
        fontRow.append(fsel); syncers.push(fontRow.sync);
        ly.inner.append(fontRow);

        const fontFileIn = h('input'); fontFileIn.type = 'file'; fontFileIn.accept = '.ttf,font/ttf,application/x-font-ttf'; fontFileIn.hidden = true;
        const customFontWrap = h('div');
        function renderCustomFontRow() {
            customFontWrap.textContent = '';
            const cm = window.FSText && FSText.getCustomFontMeta ? FSText.getCustomFontMeta() : null;
            customFontWrap.append(actionRow(
                cm ? `Custom font: ${cm.name}` : 'Import custom font (.ttf)',
                cm ? 'TrueType (.ttf) saved offline on this device. Tap Import to replace it.' : 'Requires a TrueType font file (.ttf, up to 12 MB). Saved offline on this device.',
                'Import .ttf',
                () => { fontFileIn.value = ''; fontFileIn.click(); }
            ));
            if (cm) {
                customFontWrap.append(actionRow('Remove custom font', 'Deletes the imported .ttf font from this device.', 'Remove', async () => {
                    if (window.FSText && FSText.removeCustomFont) await FSText.removeCustomFont();
                    if (cfg.handFont === 'custom') set('handFont', 'caveat');
                    rebuildFontOptions(); renderCustomFontRow(); toast('Custom font removed');
                }, true));
            }
        }
        fontFileIn.onchange = async () => {
            const f = fontFileIn.files && fontFileIn.files[0]; if (!f) return;
            try {
                const meta = await FSText.saveCustomFont(f);
                set('handFont', 'custom');
                window.dispatchEvent(new Event('fs-font-picked'));
                rebuildFontOptions(); renderCustomFontRow();
                toast(`Custom font "${meta.name}" imported ✓`);
            } catch (e) { toast((e && e.message) || 'Could not import font (.ttf required)', true); }
        };
        renderCustomFontRow();
        ly.inner.append(fontFileIn, customFontWrap);

        // --- Data
        const dt = section('data', 'db', 'Data & storage', 'Models, cache and reset');
        dt.inner.append(
            actionRow('Offline text & AI models', 'Frees the space used by the text reader and photo models.', 'Clear', async () => { const b = $('st-clear-ai'); if (b) b.click(); }),
            actionRow('Reset settings', 'Puts every option on this sheet back to its default.', 'Reset', async () => {
                if (!(await window.askConfirm('Reset settings?', 'Your files and history are not touched.', 'Reset', false))) return;
                await removeWallpaper();
                Object.assign(cfg, DEF); save(); try { localStorage.removeItem('fs-autoclear'); localStorage.removeItem('fs-autocrop'); } catch {}
                if (window.FSCloud) FSCloud.reset(); applyTheme(); sync(); subs.forEach(f => f('*')); if (window.FSAIUI) FSAIUI.renderSettings(ai.inner); toast('Settings reset');
            }, true),
            actionRow('Erase everything', 'History, saved models, learned data and settings. Cannot be undone.', 'Erase', async () => {
                if (!(await window.askConfirm('Erase everything?', 'This removes all FileStudio data from this device, including your online AI key.', 'Erase everything'))) return;
                try { await deleteWallpaperBlob(); } catch {}
                try { if (window.FSAI) await FSAI.clearAll(); } catch {}
                try { Object.keys(localStorage).filter(k => k.startsWith('fs-')).forEach(k => localStorage.removeItem(k)); } catch {}
                try { const ks = await caches.keys(); await Promise.all(ks.filter(k => /^fs-|^filestudio-/.test(k)).map(k => caches.delete(k))); } catch {}
                try { if (indexedDB.databases) for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); } catch {}
                location.reload();
            }, true)
        );

        // --- About
        const ab = section('about', 'info', 'About', 'Version and what changed');
        const ver = (window.CHANGELOG && CHANGELOG.version) || '6';
        ab.inner.append(infoRow('FileStudio', 'App by Ray', 'v' + ver), actionRow('What\u2019s new', 'See everything in this version.', 'Open', async () => { close(); setTimeout(() => { const v = $('version-btn'); if (v) v.click(); }, 320); }));

        scroll.append(ap.wrap, ai.wrap, pv.wrap, pm.wrap, ly.wrap, dt.wrap, ab.wrap);
        const done = h('button', 'glass-btn done-btn', 'Done'); done.type = 'button'; done.onclick = close;
        box.append(grab, head, scroll, done); modal.append(box);
        const confirm = $('confirm-modal'); if (confirm) confirm.before(modal); else document.body.append(modal);
        modal.addEventListener('click', e => { if (e.target === modal) close(); });
        window.addEventListener('online', onNet); window.addEventListener('offline', onNet);
        function onNet() { if (modal.classList.contains('active')) { refreshPerms(); if (window.FSAIUI) FSAIUI.renderSettings(ai.inner); } }
        build.sections = { ap, ai, pv, pm, ly, dt, ab };
        if (window.FSAIUI) FSAIUI.renderSettings(ai.inner);
    }

    // The Online AI section follows FSCloud's live state, so it is rebuilt when something changes.
    function renderOnline(root) {
        root.textContent = '';
        const C = window.FSCloud;
        if (!C) { root.append(note('Online AI is loading…')); setTimeout(() => { if (window.FSCloud) renderOnline(root); }, 600); return; }
        if (!C.config().enabled) C.update({ enabled: true });
        const c = C.config();
        const kRow = h('div', 'set-row col');
        kRow.append(h('span', 'set-tx')); kRow.firstChild.append(h('strong', '', 'AI API keys (Gemini, Groq or NVIDIA)'), h('small', '', 'Saved only on this device. Create one at aistudio.google.com.'));
        const kWrap = h('div', 'set-key');
        const kIn = h('input', 'set-input'); kIn.type = 'password'; kIn.placeholder = 'Paste your key'; kIn.autocomplete = 'off'; kIn.spellcheck = false; kIn.setAttribute('aria-label', 'API key');
        kIn.value = c.key ? '••••••••••••••••' : '';
        kIn.onfocus = () => { if (kIn.value.startsWith('••')) kIn.value = ''; };
        kIn.onchange = () => { const v = kIn.value.trim(); if (v && !v.startsWith('••')) { if (!C.addKey(v)) toast('That is not a Gemini, Groq or NVIDIA key', true); renderOnline(root); } };
        const test = h('button', 'set-btn', 'Test'); test.type = 'button';
        test.onclick = async () => {
            test.disabled = true; const t0 = test.textContent; test.textContent = '…';
            const r = await C.test(); test.textContent = t0; test.disabled = false;
            toast(r.ok ? 'Connected ✓' : r.error || 'Could not connect', !r.ok);
        };
        kWrap.append(kIn, test); kRow.append(kWrap);
        root.append(kRow);
        // For phones where the box will not take typing or pasting: read the clipboard, or ask with the system's own input box.
        root.append(actionRow('Paste an API key', 'Copy the key first, then tap Paste.', 'Paste', async () => {
            let v = ''; try { v = (await navigator.clipboard.readText()).trim(); } catch {}
            if (!C.providerOf(v)) v = (window.prompt('Paste your Gemini, Groq or NVIDIA API key here') || '').trim();
            if (!v) return;
            const p = C.addKey(v); renderOnline(root); toast(p ? p + ' key saved' : 'That is not a Gemini, Groq or NVIDIA key', !p);
        }));
        C.order().forEach((name, i) => root.append(actionRow(`${i + 1}. ${name}`, i ? 'Tap to try this one earlier.' : 'Tried first.', 'Move up', async () => { C.moveUp(name); renderOnline(root); })));
        C.keys().forEach(k => {
            const q = C.quota(k), row = h('div', 'set-row col'), tx = h('span', 'set-tx');
            tx.append(h('strong', '', `${q.name} …${q.tail}`), h('small', '', q.left != null && q.limit ? `${q.left} of ${q.limit} requests left today` : q.left === 0 ? 'Daily limit reached' : `${q.used} requests used today in this app. Enter your daily limit to see what is left.`));
            row.append(tx);
            if (q.limit) { const bar = document.createElement('progress'); bar.max = 1; bar.value = 1 - q.share; bar.style.width = '100%'; row.append(bar); }
            const wrap = h('div', 'set-key'), lim = h('input', 'set-input'); lim.type = 'number'; lim.inputMode = 'numeric'; lim.placeholder = 'Requests per day'; lim.value = q.limit || '';
            lim.onchange = () => C.setLimit(k, lim.value);
            const del = h('button', 'set-btn danger', 'Remove'); del.type = 'button'; del.onclick = () => { C.removeKey(k); renderOnline(root); };
            wrap.append(lim, del); row.append(wrap); root.append(row);
        });
        if (!root._live) { root._live = true; C.onChange(() => { if (root.isConnected && !root.contains(document.activeElement)) renderOnline(root); }); }
        root.append(
            toggleRow('Cloud text reading (OCR)', 'Sends your page photos to read printed text and handwriting more accurately. Photos leave this device.', () => C.config().ocr, v => C.update({ ocr: v }), { warn: true }),
            toggleRow('Not on data saver', 'Skip online AI when your phone is in data-saver mode.', () => C.config().respectSaver, v => C.update({ respectSaver: v }))
        );
        const relay = h('input', 'set-input'); relay.type = 'url'; relay.placeholder = 'NVIDIA relay address (https://…workers.dev)'; relay.value = c.nvProxy || '';
        relay.onchange = () => C.update({ nvProxy: relay.value.trim() }); root.append(relay);
        const adv = h('details', 'set-adv'); adv.append(h('summary', '', 'Advanced'));
        const field = (label, key, ph) => {
            const r = h('label', 'set-field'); r.append(h('span', '', label));
            const i = h('input', 'set-input'); i.type = 'text'; i.value = c[key] || ''; i.placeholder = ph; i.autocomplete = 'off'; i.spellcheck = false;
            i.onchange = () => C.update({ [key]: i.value.trim() }); r.append(i); return r;
        };
        adv.append(field('Naming model', 'modelName', 'automatic (smallest)'), field('Reading model', 'modelOcr', 'automatic (smallest)'));
        root.append(adv);
        root.append(note('Your key stays on this device and is only sent to the address above.', 'soft'));
    }

    function toast(msg, bad) {
        let t = $('set-toast');
        if (!t) { t = h('div', 'set-toast'); t.id = 'set-toast'; t.setAttribute('role', 'status'); document.body.append(t); }
        t.textContent = msg; t.classList.toggle('bad', !!bad); t.classList.remove('show'); void t.offsetWidth; t.classList.add('show');
        clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200);
    }
    const secKey = k => ({ online: 'ai', appearance: 'ap', privacy: 'pv', permissions: 'pm', layouts: 'ly', data: 'dt', about: 'ab' }[k] || k);
    function open(section_) {
        if (!modal) build();
        sync(); build.refreshPerms(); if (window.FSAIUI) FSAIUI.renderSettings(build.sections.ai.inner);
        const target = section_ && build.sections[secKey(section_)] ? build.sections[secKey(section_)] : build.sections.ap;
        setAccordionOpen(target, false);
        modal.querySelector('.set-scroll').scrollTop = 0;
        window.showModal(modal); document.body.classList.add('set-open');
        const b = $('settings-btn'); if (b) b.classList.add('on');
        if (target) setTimeout(() => target.wrap.scrollIntoView({ block: 'start', behavior: 'smooth' }), 320);
    }
    function close() { if (modal) window.hideModal(modal); document.body.classList.remove('set-open'); const b = $('settings-btn'); if (b) b.classList.remove('on'); }
    const isOpen = () => !!modal && modal.classList.contains('active');
    const goBack = () => false;

    window.FSSettings = { kit: { h, toggleRow, segRow, actionRow, infoRow, note, renderOwnKey: renderOnline }, get, set, haptic, open, close, back: goBack, isOpen, onChange: f => { subs.add(f); return () => subs.delete(f); }, toast, accents: ACCENTS, apply: applyTheme, refresh: () => { if (modal) { sync(); if (window.FSAIUI) FSAIUI.renderSettings(build.sections.ai.inner); } } };

    // ---------------------------------------------------------------- boot
    const boot = () => {
        applyTheme();
        build();
        loadAndApplyWallpaper();
        const b = $('settings-btn'); if (b) b.onclick = () => { b.classList.add('spin'); setTimeout(() => b.classList.remove('spin'), 700); isOpen() ? close() : open(); };
        document.addEventListener('keydown', e => { if (e.key === 'Escape' && isOpen()) { if (!goBack()) close(); } });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
