'use strict';
// OCRManager + OfflineDependencyManager. Loaded only when the person asks to read text from a scan or photo
// (or automatically after the first successful install). Tesseract.js runs the recognition in its own Web Worker
// with WebAssembly; nothing is uploaded. After the first download everything is served from the device:
//  - tesseract.js, its worker and the WASM core come through the service worker's runtime cache (sw.js)
//  - the language data is cached by Tesseract.js in IndexedDB
(() => {
    const TESS = '5.1.1', CORE = '5.1.0';
    const URLS = {
        lib: `https://cdn.jsdelivr.net/npm/tesseract.js@${TESS}/dist/tesseract.min.js`,
        worker: `https://cdn.jsdelivr.net/npm/tesseract.js@${TESS}/dist/worker.min.js`,
        core: `https://cdn.jsdelivr.net/npm/tesseract.js-core@${CORE}`,
        lang: 'https://tessdata.projectnaptha.com/4.0.0'               // standard models: more accurate than "fast" (~10 MB, saved after first use)
    };
    const LS_READY = 'fs-ocr-ready', LS_LANG = 'fs-ocr-lang';
    const MAX_SIDE_PX = 2200;           // photos are shrunk to this before recognition (about 2 megapixels)
    const PDF_TARGET_W = 1800;          // PDF pages are rendered at this width
    const IDLE_RELEASE_MS = 45000;

    let worker = null, loading = null, libLoad = null, job = 0, releaseTimer = 0, progressCb = null;
    const cancelled = () => Object.assign(new Error('Reading cancelled'), { cancelled: true });
    const lsGet = k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
    const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

    // ---- OfflineDependencyManager
    const deps = {
        ready: () => lsGet(LS_READY) === '1',
        language: () => lsGet(LS_LANG) || 'eng',
        setLanguage: l => lsSet(LS_LANG, /^[a-z]{3}(_[a-z]{3})?(\+[a-z]{3}(_[a-z]{3})?)*$/.test(l) ? l : 'eng'),
        loadScript(src) {
            return new Promise((res, rej) => {
                const t = setTimeout(() => rej(new Error('The text reader could not be downloaded (check your connection once)')), 30000);
                const s = document.createElement('script');
                s.src = src; s.async = true;
                s.onload = () => { clearTimeout(t); res(); };
                s.onerror = () => { clearTimeout(t); s.remove(); rej(new Error('The text reader could not be downloaded (check your connection once)')); };
                document.head.appendChild(s);
            });
        }
    };

    async function getWorker() {
        if (worker) return worker;
        if (loading) return loading;                          // never two initialisations at once
        loading = (async () => {
            if (!window.Tesseract) { libLoad = libLoad || deps.loadScript(URLS.lib).finally(() => { libLoad = null; }); await libLoad; }
            const w = await window.Tesseract.createWorker(deps.language(), 1, {
                workerPath: URLS.worker, corePath: URLS.core, langPath: URLS.lang,
                logger: m => { if (progressCb && m && m.status) progressCb(m); }
            });
            try { await w.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' }); } catch {}
            worker = w;
            lsSet(LS_READY, '1');
            return w;
        })();
        try { return await loading; } finally { loading = null; }
    }
    function scheduleRelease() {
        clearTimeout(releaseTimer);
        releaseTimer = setTimeout(release, IDLE_RELEASE_MS);
    }
    function release() {
        clearTimeout(releaseTimer);
        const w = worker; worker = null;
        if (w) { try { w.terminate(); } catch {} }           // frees the WASM heap and the language model from memory
    }
    function cancel() { job++; release(); }

    // ---- image preparation: never recognise a full-resolution photo
    function imageSize(u8) {
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.length);
        if (u8[0] === 0x89 && u8[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) };           // PNG IHDR
        if (u8[0] === 0xFF && u8[1] === 0xD8) {                                                              // JPEG: walk the segments
            let p = 2;
            while (p + 9 < u8.length) {
                if (u8[p] !== 0xFF) { p++; continue; }
                const m = u8[p + 1];
                if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { h: dv.getUint16(p + 5), w: dv.getUint16(p + 7) };
                p += 2 + dv.getUint16(p + 2);
            }
        }
        return null;
    }
    async function prepImage(file) {
        let bmp;
        let dims = null;
        try { dims = imageSize(new Uint8Array(await file.slice(0, 131072).arrayBuffer())); } catch {}
        try {
            if (dims && Math.max(dims.w, dims.h) > MAX_SIDE_PX) {
                const k = MAX_SIDE_PX / Math.max(dims.w, dims.h);
                bmp = await createImageBitmap(file, { imageOrientation: 'from-image', resizeWidth: Math.round(dims.w * k), resizeHeight: Math.round(dims.h * k), resizeQuality: 'medium' });
            } else bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch {
            bmp = await new Promise((res, rej) => {                  // browsers without createImageBitmap options
                const u = URL.createObjectURL(file), i = new Image();
                i.onload = () => { URL.revokeObjectURL(u); res(i); };
                i.onerror = () => { URL.revokeObjectURL(u); rej(new Error('This image could not be opened')); };
                i.src = u;
            });
        }
        const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
        const k = Math.min(1, MAX_SIDE_PX / Math.max(w, h));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(bmp, 0, 0, c.width, c.height);
        if (bmp.close) bmp.close();
        return c;
    }

    // Adaptive OCR preprocessor: flattens uneven lighting/shadows, stretches contrast, and optionally binarizes.
    function enhanceForOcr(srcCanvas, binarize) {
        const w = srcCanvas.width, h = srcCanvas.height;
        const out = document.createElement('canvas');
        out.width = w; out.height = h;
        const g = out.getContext('2d', { willReadFrequently: true });
        g.drawImage(srcCanvas, 0, 0);
        const img = g.getImageData(0, 0, w, h), d = img.data;
        const n = w * h;
        const gray = new Uint8Array(n);
        for (let i = 0, p = 0; i < n; i++, p += 4) {
            gray[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
        }
        // Estimate local background illumination via fast downsampled canvas
        const bw = Math.max(16, Math.round(w / 24)), bh = Math.max(16, Math.round(h / 24));
        const bc = document.createElement('canvas');
        bc.width = bw; bc.height = bh;
        const bg = bc.getContext('2d', { willReadFrequently: true });
        bg.drawImage(srcCanvas, 0, 0, bw, bh);
        const bd = bg.getImageData(0, 0, bw, bh).data;
        bc.width = bc.height = 0;
        const bgray = new Uint8Array(bw * bh);
        for (let i = 0, p = 0; i < bgray.length; i++, p += 4) bgray[i] = (bd[p] * 77 + bd[p + 1] * 150 + bd[p + 2] * 29) >> 8;

        const norm = new Uint8Array(n);
        const hist = new Uint32Array(256);
        for (let y = 0; y < h; y++) {
            const by = Math.min(bh - 1, (y * bh / h) | 0) * bw;
            const row = y * w;
            for (let x = 0; x < w; x++) {
                const bx = Math.min(bw - 1, (x * bw / w) | 0);
                const bgVal = Math.max(40, bgray[by + bx]);
                const v = Math.max(0, Math.min(255, Math.round((gray[row + x] / bgVal) * 238)));
                norm[row + x] = v;
                hist[v]++;
            }
        }
        // Percentile contrast stretch (2%..96%)
        let lo = 0, hi = 255, acc = 0;
        for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.02) { lo = i; break; } }
        acc = 0;
        for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= n * 0.04) { hi = i; break; } }
        const span = Math.max(24, hi - lo);
        // Otsu threshold if binarizing
        let thr = 148;
        if (binarize) {
            let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
            let wB = 0, sB = 0, best = 0;
            for (let t = 0; t < 256; t++) {
                wB += hist[t]; if (!wB) continue; const wF = n - wB; if (!wF) break;
                sB += t * hist[t]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
                if (v > best) { best = v; thr = t; }
            }
            thr = Math.max(80, Math.min(210, thr));
        }
        for (let i = 0, p = 0; i < n; i++, p += 4) {
            let v = Math.max(0, Math.min(255, Math.round(((norm[i] - lo) * 255) / span)));
            if (binarize) v = v < thr ? 0 : 255;
            d[p] = d[p + 1] = d[p + 2] = v; d[p + 3] = 255;
        }
        g.putImageData(img, 0, 0);
        return out;
    }
    const free = c => { if (c) { c.width = 0; c.height = 0; } };

    const fix = t => (window.FSAI && !FSAI.enabled()) ? t : (window.FSOfflineLearn ? FSOfflineLearn.applyOcr(t) : (window.FSCloud && FSCloud.fixWords ? FSCloud.fixWords(t) : t));
    function toLines(data, page) {
        const ls = (data && data.lines) || [];
        if (ls.length) return ls.map(l => ({ t: fix(String(l.text || '').replace(/\s+/g, ' ').trim()), size: l.bbox ? Math.max(0, l.bbox.y1 - l.bbox.y0) : 0, page, bbox: l.bbox ? { x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1 } : null })).filter(l => l.t);
        return String((data && data.text) || '').split(/\r?\n/).map(t => ({ t: t.trim(), size: 0, page })).filter(l => l.t);
    }
    function oomGuard(err) {
        if (err && (err instanceof RangeError || /memory|alloc|abort/i.test(String(err.message)))) { release(); return Object.assign(err, { code: 'MEM' }); }
        return err;
    }

    async function readImage(file, opts = {}) {
        const my = ++job; progressCb = opts.onProgress || null;
        let rawCanvas = null, pass1 = null, pass2 = null;
        try {
            rawCanvas = await prepImage(file);
            if (my !== job) throw cancelled();
            pass1 = enhanceForOcr(rawCanvas, false);
            const w = await getWorker();
            if (my !== job) throw cancelled();
            let best = await w.recognize(pass1);
            if (my !== job) throw cancelled();
            const txt1 = (best.data.text || '').replace(/\s/g, '');
            const conf1 = best.data.confidence || 0;
            // Automatic binarized retry for shadowed, low-contrast, or colored-paper scans
            if (conf1 < 44 || txt1.length < 25) {
                pass2 = enhanceForOcr(rawCanvas, true);
                const r2 = await w.recognize(pass2);
                if (my !== job) throw cancelled();
                const txt2 = (r2.data.text || '').replace(/\s/g, '');
                const conf2 = r2.data.confidence || 0;
                if (conf2 > conf1 + 4 || (txt2.length > txt1.length * 1.4 && conf2 >= conf1 - 5)) best = r2;
            }
            return { text: fix(best.data.text || ''), lines: toLines(best.data, 1), confidence: best.data.confidence || 0, pagesRead: 1, totalPages: 1 };
        } catch (e) { throw oomGuard(e); }
        finally { free(rawCanvas); free(pass1); free(pass2); progressCb = null; scheduleRelease(); }
    }

    // Reads a canvas that is already on screen-quality (the exact picture that goes into the PDF), so the boxes line up with it.
    // Returns line boxes in the canvas' own pixel coordinates.
    async function readCanvas(canvas, opts = {}) {
        const my = ++job; progressCb = opts.onProgress || null;
        let small = null, pass1 = null, pass2 = null;
        try {
            const k = Math.min(1, MAX_SIDE_PX / Math.max(canvas.width, canvas.height));
            small = document.createElement('canvas'); small.width = Math.max(1, Math.round(canvas.width * k)); small.height = Math.max(1, Math.round(canvas.height * k));
            const g = small.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, small.width, small.height); g.drawImage(canvas, 0, 0, small.width, small.height);
            pass1 = enhanceForOcr(small, false);
            const w = await getWorker();
            if (my !== job) throw cancelled();
            let best = await w.recognize(pass1);
            const t1 = (best.data.text || '').replace(/\s/g, ''), c1 = best.data.confidence || 0;
            if (c1 < 44 || t1.length < 25) {
                pass2 = enhanceForOcr(small, true);
                const r2 = await w.recognize(pass2);
                const t2 = (r2.data.text || '').replace(/\s/g, ''), c2 = r2.data.confidence || 0;
                if (c2 > c1 + 4 || (t2.length > t1.length * 1.4 && c2 >= c1 - 5)) best = r2;
            }
            if (my !== job) throw cancelled();
            const inv = 1 / k;
            const lines = toLines(best.data, 1).map(l => l.bbox ? Object.assign(l, { bbox: { x0: l.bbox.x0 * inv, y0: l.bbox.y0 * inv, x1: l.bbox.x1 * inv, y1: l.bbox.y1 * inv }, size: l.size * inv }) : l);
            return { text: fix(best.data.text || ''), lines, confidence: best.data.confidence || 0, srcW: canvas.width, srcH: canvas.height };
        } catch (e) { throw oomGuard(e); }
        finally { free(small); free(pass1); free(pass2); progressCb = null; scheduleRelease(); }
    }

    // PDFs: render and read page by page (one canvas alive at a time). Stops early once page one gave enough text.
    async function readPdf(file, opts = {}) {
        const pdfjs = opts.pdfjs || window.pdfjsLib;
        if (!pdfjs) throw new Error('The PDF reader is not loaded');
        const my = ++job; progressCb = opts.onProgress || null;
        const maxPages = opts.pages || 2;
        const data = await file.arrayBuffer();
        const pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
        let text = '', lines = [], confSum = 0, read = 0;
        try {
            const total = pdf.numPages, n = Math.min(total, maxPages);
            const w = await getWorker();
            for (let p = 1; p <= n; p++) {
                if (my !== job) throw cancelled();
                const page = await pdf.getPage(p);
                const v1 = page.getViewport({ scale: 1 });
                const scale = Math.max(0.5, Math.min(3, PDF_TARGET_W / v1.width));
                const vp = page.getViewport({ scale });
                const c = document.createElement('canvas');
                c.width = Math.round(vp.width); c.height = Math.round(vp.height);
                const g = c.getContext('2d');
                g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
                try {
                    await page.render({ canvasContext: g, viewport: vp }).promise;
                    if (my !== job) throw cancelled();
                    if (opts.onProgress) opts.onProgress({ status: 'page', page: p, total: n });
                    const r = await w.recognize(c);
                    text += (text ? '\n' : '') + (r.data.text || '');
                    lines = lines.concat(toLines(r.data, p));
                    confSum += r.data.confidence || 0; read++;
                } finally { free(c); page.cleanup(); }
                if (!opts.deep && p === 1 && text.replace(/\s/g, '').length >= 300 && confSum >= 60) break;   // page one is enough for naming
            }
            return { text, lines, confidence: read ? confSum / read : 0, pagesRead: read, totalPages: total };
        } catch (e) { throw oomGuard(e); }
        finally { pdf.destroy(); progressCb = null; scheduleRelease(); }
    }

    window.FSOcr = { readImage, readCanvas, readPdf, cancel, release, ready: deps.ready, setLanguage: deps.setLanguage, language: deps.language, imageSize };
})();
