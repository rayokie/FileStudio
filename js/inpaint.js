'use strict';
// FSInpaint: object removal, fully offline.
//  - quick():  built-in, 0 MB. Onion-peel fill for a clean start, then PatchMatch (Barnes et al.) patch voting copies real texture
//              from the rest of the picture. Runs on a small crop around the mask so it never lags; best for small/medium objects.
//  - neural(): MI-GAN (Picsart, ICCV 2023, MIT licence) ONNX "pipeline" model via onnxruntime-web, ~80 MB, downloaded once, cached,
//              then works offline. Built for phones, handles bigger objects and complex backgrounds better than the built-in engine.
(function (root) {
    // ============================================================ built-in engine (pure arrays, testable)
    function boxBlur(src, w, h, r) {
        const tmp = new Float32Array(src.length), out = new Float32Array(src.length), n = 2 * r + 1;
        for (let y = 0; y < h; y++) { let a = 0; const row = y * w; for (let x = -r; x <= r; x++) a += src[row + Math.min(w - 1, Math.max(0, x))]; for (let x = 0; x < w; x++) { tmp[row + x] = a / n; a += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; } }
        for (let x = 0; x < w; x++) { let a = 0; for (let y = -r; y <= r; y++) a += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]; for (let y = 0; y < h; y++) { out[y * w + x] = a / n; a += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
        return out;
    }
    // rgba: Uint8ClampedArray(w*h*4) is filled in place where hole[i] = 1. Returns true when something was filled.
    function fillCore(rgba, w, h, hole, opts = {}) {
        const N = w * h, pr = opts.patch || 3, iters = opts.iters == null ? 2 : opts.iters;
        const img = new Float32Array(N * 3), known = new Uint8Array(N);
        let remaining = 0;
        for (let i = 0; i < N; i++) { img[i * 3] = rgba[i * 4]; img[i * 3 + 1] = rgba[i * 4 + 1]; img[i * 3 + 2] = rgba[i * 4 + 2]; if (hole[i]) remaining++; else known[i] = 1; }
        if (!remaining || remaining === N) return false;
        function diffuse() { diffuseMissing(known.slice()); }
        function diffuseMissing(kk) {
            let rem = 0; for (let i = 0; i < N; i++) if (!kk[i]) rem++;
            while (rem > 0) {
                const batch = [];
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (kk[i]) continue; if ((x > 0 && kk[i - 1]) || (x < w - 1 && kk[i + 1]) || (y > 0 && kk[i - w]) || (y < h - 1 && kk[i + w])) batch.push(i); }
                if (!batch.length) return;
                const vals = [];
                for (const i of batch) { const x = i % w, y = (i / w) | 0; let r = 0, g = 0, b = 0, c = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; const j = yy * w + xx; if (!kk[j]) continue; r += img[j * 3]; g += img[j * 3 + 1]; b += img[j * 3 + 2]; c++; } vals.push(r / c, g / c, b / c); }
                batch.forEach((i, n) => { img[i * 3] = vals[n * 3]; img[i * 3 + 1] = vals[n * 3 + 1]; img[i * 3 + 2] = vals[n * 3 + 2]; kk[i] = 1; });
                rem -= batch.length;
            }
        }
        function finish() { for (let i = 0; i < N; i++) if (hole[i]) { rgba[i * 4] = img[i * 3]; rgba[i * 4 + 1] = img[i * 3 + 1]; rgba[i * 4 + 2] = img[i * 3 + 2]; rgba[i * 4 + 3] = 255; } }
        // Valid sources: patch centres whose whole (2pr+1)^2 patch lies outside the hole.
        const sat = new Int32Array((w + 1) * (h + 1));
        for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += hole[y * w + x]; sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row; } }
        const holeIn = (x0, y0, x1, y1) => sat[(y1 + 1) * (w + 1) + x1 + 1] - sat[y0 * (w + 1) + x1 + 1] - sat[(y1 + 1) * (w + 1) + x0] + sat[y0 * (w + 1) + x0];
        const valid = new Uint8Array(N), validList = [];
        for (let y = pr; y < h - pr; y++) for (let x = pr; x < w - pr; x++) if (!holeIn(x - pr, y - pr, x + pr, y + pr)) { valid[y * w + x] = 1; validList.push(y * w + x); }
        let seed = 12345; const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
        const canCopy = validList.length >= 60;
        if (!canCopy) { diffuse(); finish(); return true; }
        // 1) exemplar fill, outside-in: each boundary pixel copies the centre of the best-matching real patch (compared on known pixels only)
        {
            const kn = known.slice(), mx = new Int16Array(N), my = new Int16Array(N), hasM = new Uint8Array(N);
            let left = 0; for (let i = 0; i < N; i++) if (hole[i]) left++;
            const CAND = opts.cands || 220;
            const cost = (px, py, sx, sy, best) => {
                let s = 0, c = 0;
                for (let dy = -pr; dy <= pr; dy++) for (let dx = -pr; dx <= pr; dx++) {
                    const qx = px + dx, qy = py + dy; if (qx < 0 || qy < 0 || qx >= w || qy >= h || !kn[qy * w + qx]) continue;
                    const a = (qy * w + qx) * 3, b = ((sy + dy) * w + sx + dx) * 3, r = img[a] - img[b], g = img[a + 1] - img[b + 1], bl = img[a + 2] - img[b + 2];
                    s += r * r + g * g + bl * bl; c++;
                }
                return c ? s / c : Infinity;
            };
            const okc = (x, y) => x >= pr && y >= pr && x < w - pr && y < h - pr && valid[y * w + x] === 1;
            while (left > 0) {
                const layer = [];
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (kn[i]) continue; if ((x > 0 && kn[i - 1]) || (x < w - 1 && kn[i + 1]) || (y > 0 && kn[i - w]) || (y < h - 1 && kn[i + w])) layer.push(i); }
                if (!layer.length) break;
                for (const i of layer) {
                    const px = i % w, py = (i / w) | 0; let bx = -1, by = -1, bc = Infinity;
                    const tryC = (cx, cy) => { if (!okc(cx, cy)) return; const c = cost(px, py, cx, cy, bc); if (c < bc) { bc = c; bx = cx; by = cy; } };
                    for (const [qx, qy] of [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]]) { if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue; const q = qy * w + qx; if (hasM[q]) tryC(mx[q] + (px - qx), my[q] + (py - qy)); }
                    for (let t = 0; t < CAND; t++) { const s = validList[(rnd() * validList.length) | 0]; tryC(s % w, (s / w) | 0); }
                    if (bx < 0) continue;
                    img[i * 3] = img[(by * w + bx) * 3]; img[i * 3 + 1] = img[(by * w + bx) * 3 + 1]; img[i * 3 + 2] = img[(by * w + bx) * 3 + 2];
                    mx[i] = bx; my[i] = by; hasM[i] = 1; kn[i] = 1; left--;
                }
                // pixels that found nothing are left to the next layer; guard against an endless loop
                if (layer.every(i => !hasM[i])) break;
            }
            if (left > 0) { for (let i = 0; i < N; i++) if (hole[i] && !hasM[i]) { /* stay unknown */ } diffuseMissing(kn); }
        }
        // 2) PatchMatch refinement: patches vote, which removes visible seams between copied pieces
        const nx = new Int16Array(N), ny = new Int16Array(N), nd = new Float32Array(N);
        const dist = (px, py, sx, sy, best) => {
            let s = 0;
            for (let dy = -pr; dy <= pr; dy++) {
                let a = ((py + dy) * w + px - pr) * 3, b = ((sy + dy) * w + sx - pr) * 3;
                for (let dx = -pr; dx <= pr; dx++) { const r = img[a] - img[b], g = img[a + 1] - img[b + 1], bl = img[a + 2] - img[b + 2]; s += r * r + g * g + bl * bl; a += 3; b += 3; }
                if (s >= best) return s;
            }
            return s;
        };
        const targets = []; for (let y = pr; y < h - pr; y++) for (let x = pr; x < w - pr; x++) if (hole[y * w + x]) targets.push(y * w + x);
        if (!targets.length || iters === 0) { finish(); return true; }
        for (const i of targets) { const s = validList[(rnd() * validList.length) | 0]; nx[i] = s % w; ny[i] = (s / w) | 0; nd[i] = dist(i % w, (i / w) | 0, nx[i], ny[i], Infinity); }
        const ok = (x, y) => x >= pr && y >= pr && x < w - pr && y < h - pr && valid[y * w + x] === 1;
        const acc = new Float32Array(N * 3), cnt = new Float32Array(N);
        for (let it = 0; it < iters; it++) {
            const fwd = it % 2 === 0;
            for (let t = 0; t < targets.length; t++) {
                const i = targets[fwd ? t : targets.length - 1 - t], px = i % w, py = (i / w) | 0, d = fwd ? -1 : 1;
                for (const [qx, qy] of [[px + d, py], [px, py + d]]) {       // propagation from the already-visited neighbours
                    if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
                    const q = qy * w + qx; if (!hole[q]) continue;
                    const cx = qx === px ? nx[q] : nx[q] - d, cy = qx === px ? ny[q] - d : ny[q];
                    if (!ok(cx, cy)) continue;
                    const dd = dist(px, py, cx, cy, nd[i]); if (dd < nd[i]) { nd[i] = dd; nx[i] = cx; ny[i] = cy; }
                }
                for (let r = Math.max(w, h) >> 1; r >= 1; r >>= 1) {          // random search around the current best, shrinking radius
                    const cx = nx[i] + (((rnd() * 2 - 1) * r) | 0), cy = ny[i] + (((rnd() * 2 - 1) * r) | 0);
                    if (!ok(cx, cy)) continue;
                    const dd = dist(px, py, cx, cy, nd[i]); if (dd < nd[i]) { nd[i] = dd; nx[i] = cx; ny[i] = cy; }
                }
            }
            // vote: every hole pixel becomes the average of what the overlapping patches say it should be
            acc.fill(0); cnt.fill(0);
            for (const i of targets) {
                const px = i % w, py = (i / w) | 0, sx = nx[i], sy = ny[i];
                for (let dy = -pr; dy <= pr; dy++) for (let dx = -pr; dx <= pr; dx++) {
                    const q = (py + dy) * w + px + dx; if (!hole[q]) continue;
                    const s = (sy + dy) * w + sx + dx;
                    acc[q * 3] += img[s * 3]; acc[q * 3 + 1] += img[s * 3 + 1]; acc[q * 3 + 2] += img[s * 3 + 2]; cnt[q]++;
                }
            }
            for (let q = 0; q < N; q++) if (hole[q] && cnt[q] > 0) { img[q * 3] = acc[q * 3] / cnt[q]; img[q * 3 + 1] = acc[q * 3 + 1] / cnt[q]; img[q * 3 + 2] = acc[q * 3 + 2] / cnt[q]; }
        }
        finish();
        return true;
    }

    // ============================================================ canvas glue
    function bboxOf(md, W, H) {
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (md[(y * W + x) * 4 + 3] > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        return x1 < 0 ? null : { x0, y0, x1, y1 };
    }
    // Blend `fresh` (a canvas the same size as the crop) into `canvas` at (rx, ry), only where the mask is, with a soft edge.
    function composite(canvas, fresh, mdCrop, rx, ry, cw, ch, grow) {
        const ctx = canvas.getContext('2d'), base = ctx.getImageData(rx, ry, cw, ch), fd = fresh.getContext('2d').getImageData(0, 0, cw, ch).data;
        let m = new Float32Array(cw * ch); for (let i = 0; i < m.length; i++) m[i] = mdCrop[i * 4 + 3] > 40 ? 1 : 0;
        if (grow > 0) { const b = boxBlur(m, cw, ch, grow); for (let i = 0; i < m.length; i++) m[i] = b[i] > 0.02 ? 1 : 0; }
        m = boxBlur(m, cw, ch, 2);
        const d = base.data;
        for (let i = 0; i < m.length; i++) { const a = Math.min(1, m[i] * 1.6); if (a <= 0) continue; for (let c = 0; c < 3; c++) d[i * 4 + c] = d[i * 4 + c] * (1 - a) + fd[i * 4 + c] * a; }
        ctx.putImageData(base, rx, ry);
    }
    function quick(canvas, mask, onStep) {
        const W = canvas.width, H = canvas.height, md = mask.getContext('2d').getImageData(0, 0, W, H).data;
        const bb = bboxOf(md, W, H); if (!bb) return false;
        const bw = bb.x1 - bb.x0 + 1, bh = bb.y1 - bb.y0 + 1, m = Math.max(24, Math.round(Math.max(bw, bh) * 0.7));
        const rx = Math.max(0, bb.x0 - m), ry = Math.max(0, bb.y0 - m), cw = Math.min(W, bb.x1 + m + 1) - rx, ch = Math.min(H, bb.y1 + m + 1) - ry;
        const k = Math.min(1, 300 / Math.max(cw, ch)), w = Math.max(8, Math.round(cw * k)), h = Math.max(8, Math.round(ch * k));
        const tc = document.createElement('canvas'); tc.width = w; tc.height = h; const tx = tc.getContext('2d', { willReadFrequently: true });
        tx.imageSmoothingQuality = 'high'; tx.drawImage(canvas, rx, ry, cw, ch, 0, 0, w, h);
        const small = tx.getImageData(0, 0, w, h);
        const mc = document.createElement('canvas'); mc.width = w; mc.height = h; const mx = mc.getContext('2d', { willReadFrequently: true });
        mx.drawImage(mask, rx, ry, cw, ch, 0, 0, w, h);
        const ma = mx.getImageData(0, 0, w, h).data; let hole = new Float32Array(w * h);
        for (let i = 0; i < hole.length; i++) hole[i] = ma[i * 4 + 3] > 20 ? 1 : 0;
        const g = boxBlur(hole, w, h, Math.max(1, Math.round(2 * k + 1))), hb = new Uint8Array(w * h);   // grow by a few pixels: soft brush edges, shadows
        for (let i = 0; i < hb.length; i++) hb[i] = g[i] > 0.02 ? 1 : 0;
        const done = fillCore(small.data, w, h, hb);
        if (!done) { tc.width = tc.height = mc.width = mc.height = 0; return false; }
        tx.putImageData(small, 0, 0);
        const fresh = document.createElement('canvas'); fresh.width = cw; fresh.height = ch;
        const fx = fresh.getContext('2d'); fx.imageSmoothingQuality = 'high'; fx.drawImage(tc, 0, 0, cw, ch);
        const mdCrop = mask.getContext('2d').getImageData(rx, ry, cw, ch).data;
        composite(canvas, fresh, mdCrop, rx, ry, cw, ch, Math.max(2, Math.round(3 / Math.max(k, 0.2))));
        tc.width = tc.height = mc.width = mc.height = fresh.width = fresh.height = 0;
        return true;
    }

    // ============================================================ MI-GAN (neural) through onnxruntime-web
    const ORT_VER = '1.20.1', ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`;
    const MODEL = {
        name: 'migan_pipeline_v2.onnx', cache: 'fs-models-v1', approxMB: 80, sha256: '6f1f3530a1a2324b19752018ce756088b07973cda8d7d890034ace5c8a48c40b',
        urls: ['https://huggingface.co/andraniksargsyan/migan/resolve/main/migan_pipeline_v2.onnx', 'https://huggingface.co/edgetools/migan/resolve/main/migan_pipeline_v2.onnx']
    };
    const key = () => new Request(location.origin + '/__fs-model/' + MODEL.name);
    let session = null, ortLoad = null, idle = 0;
    async function installed() { try { return !!(window.caches && await (await caches.open(MODEL.cache)).match(key())); } catch { return false; } }
    async function removeModel() { session = null; try { await caches.delete(MODEL.cache); } catch {} }
    function loadOrt() {
        if (window.ort) return Promise.resolve(window.ort);
        return ortLoad || (ortLoad = new Promise((res, rej) => {
            const s = document.createElement('script'); s.src = ORT_BASE + 'ort.min.js'; s.async = true;
            s.onload = () => { if (!window.ort) { ortLoad = null; return rej(new Error('Runtime did not start')); } window.ort.env.wasm.wasmPaths = ORT_BASE; window.ort.env.wasm.numThreads = 1; window.ort.env.wasm.proxy = false; res(window.ort); };
            s.onerror = () => { ortLoad = null; s.remove(); rej(new Error('Could not load the AI runtime (internet needed once)')); };
            document.head.appendChild(s);
        }));
    }
    async function sha256Hex(buf) { const d = await crypto.subtle.digest('SHA-256', buf); return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join(''); }
    // Downloads the model with progress and stores it in CacheStorage. Safe to cancel via AbortController.
    async function download(onProgress, signal) {
        if (navigator.storage && navigator.storage.estimate) { try { const e = await navigator.storage.estimate(); if (e.quota && e.quota - e.usage < 160 * 1048576) throw new Error('Not enough free space on this device (about 160 MB needed).'); } catch (err) { if (/free space/.test(err.message)) throw err; } }
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
        onProgress && onProgress(0.02, 'Loading the AI runtime…');
        await loadOrt();
        let lastErr = null;
        for (const url of MODEL.urls) {
            try {
                const res = await fetch(url, { signal, mode: 'cors', credentials: 'omit' });
                if (!res.ok) throw new Error('Download failed (' + res.status + ')');
                const total = +res.headers.get('content-length') || MODEL.approxMB * 1048576, rd = res.body.getReader(), chunks = []; let got = 0;
                for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); got += value.length; onProgress && onProgress(0.05 + 0.9 * Math.min(1, got / total), `Downloading object remover… ${Math.round(got / 1048576)} of ~${Math.round(total / 1048576)} MB`); }
                const blob = new Blob(chunks);
                if (blob.size < 20 * 1048576) throw new Error('The download was incomplete');
                if (window.crypto && crypto.subtle) { onProgress && onProgress(0.97, 'Checking the file…'); if ((await sha256Hex(await blob.arrayBuffer())) !== MODEL.sha256) throw new Error('The downloaded file did not match the expected checksum'); }
                await (await caches.open(MODEL.cache)).put(key(), new Response(blob, { headers: { 'Content-Type': 'application/octet-stream' } }));
                onProgress && onProgress(1, 'Ready');
                return true;
            } catch (err) { if (err && err.name === 'AbortError') throw err; lastErr = err; }
        }
        throw lastErr || new Error('Download failed');
    }
    async function getSession() {
        clearTimeout(idle); idle = setTimeout(() => { session = null; }, 3 * 60000);            // free ~300 MB of memory when not in use
        if (session) return session;
        const ort = await loadOrt(), hit = await (await caches.open(MODEL.cache)).match(key());
        if (!hit) throw new Error('The object remover is not downloaded yet');
        session = await ort.InferenceSession.create(new Uint8Array(await hit.arrayBuffer()), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return session;
    }
    // canvas: full-size picture; mask: same-size canvas painted where the object is. Works on a copy capped at `cap` px, then blends back.
    async function neural(canvas, mask, cap = 1280) {
        const W = canvas.width, H = canvas.height, md = mask.getContext('2d').getImageData(0, 0, W, H).data;
        const bb = bboxOf(md, W, H); if (!bb) return false;
        const k = Math.min(1, cap / Math.max(W, H)), w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
        const sc = document.createElement('canvas'); sc.width = w; sc.height = h; const sx = sc.getContext('2d', { willReadFrequently: true });
        sx.imageSmoothingQuality = 'high'; sx.drawImage(canvas, 0, 0, w, h);
        const mc = document.createElement('canvas'); mc.width = w; mc.height = h; const mx = mc.getContext('2d', { willReadFrequently: true }); mx.drawImage(mask, 0, 0, w, h);
        const px = sx.getImageData(0, 0, w, h).data, mp = mx.getImageData(0, 0, w, h).data, n = w * h;
        // grow the hole a little so soft brush edges and shadows are covered
        let hm = new Float32Array(n); for (let i = 0; i < n; i++) hm[i] = mp[i * 4 + 3] > 20 ? 1 : 0;
        hm = boxBlur(hm, w, h, Math.max(1, Math.round(3 * k + 1)));
        const img = new Uint8Array(3 * n), msk = new Uint8Array(n);
        for (let i = 0; i < n; i++) { img[i] = px[i * 4]; img[n + i] = px[i * 4 + 1]; img[2 * n + i] = px[i * 4 + 2]; msk[i] = hm[i] > 0.02 ? 0 : 255; }   // 0 = erase, 255 = keep
        const ort = await loadOrt(), ses = await getSession();
        const feeds = {}; feeds[ses.inputNames[0]] = new ort.Tensor('uint8', img, [1, 3, h, w]); feeds[ses.inputNames[1]] = new ort.Tensor('uint8', msk, [1, 1, h, w]);
        const out = (await ses.run(feeds))[ses.outputNames[0]].data;
        const od = sx.createImageData(w, h);
        for (let i = 0; i < n; i++) { od.data[i * 4] = out[i]; od.data[i * 4 + 1] = out[n + i]; od.data[i * 4 + 2] = out[2 * n + i]; od.data[i * 4 + 3] = 255; }
        sx.putImageData(od, 0, 0);
        const fresh = document.createElement('canvas'); fresh.width = W; fresh.height = H;
        const fx = fresh.getContext('2d'); fx.imageSmoothingQuality = 'high'; fx.drawImage(sc, 0, 0, W, H);
        composite(canvas, fresh, md, 0, 0, W, H, Math.max(2, Math.round(4 / Math.max(k, 0.25))));
        sc.width = sc.height = mc.width = mc.height = fresh.width = fresh.height = 0;
        return true;
    }
    const api = { quick, neural, installed, download, removeModel, fillCore, MODEL };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FSInpaint = api;
})(typeof window !== 'undefined' ? window : globalThis);
