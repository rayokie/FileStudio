'use strict';
// FSScan: document edge finder + perspective crop. Pure JavaScript, no model, no download, ~15 ms on a phone.
// detect():  shrink -> grey -> blur -> Otsu threshold (tries "paper brighter" and "paper darker") -> close gaps -> fill holes ->
//            biggest blob -> convex hull -> reduce to 4 corners by extending edges -> score (how rectangular, how much of the frame).
// warp():    maps the 4 corners to a flat rectangle with a homography and bilinear sampling (straightens skewed phone photos).
(function (root) {
    // ---------------------------------------------------------------- image helpers (work on plain arrays so they can be tested)
    function boxBlur(src, w, h, r) {
        const tmp = new Float32Array(src.length), out = new Float32Array(src.length), n = 2 * r + 1;
        for (let y = 0; y < h; y++) {
            let acc = 0; const row = y * w;
            for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
            for (let x = 0; x < w; x++) { tmp[row + x] = acc / n; acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; }
        }
        for (let x = 0; x < w; x++) {
            let acc = 0;
            for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
            for (let y = 0; y < h; y++) { out[y * w + x] = acc / n; acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; }
        }
        return out;
    }
    function otsu(g) {
        const hist = new Uint32Array(256); for (let i = 0; i < g.length; i++) hist[Math.max(0, Math.min(255, g[i] | 0))]++;
        let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
        let wB = 0, sB = 0, best = 0, thr = 128; const total = g.length;
        for (let t = 0; t < 256; t++) {
            wB += hist[t]; if (!wB) continue; const wF = total - wB; if (!wF) break;
            sB += t * hist[t]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
            if (v > best) { best = v; thr = t; }
        }
        return thr;
    }
    // Morphology with a (2r+1) square: dilate = any neighbour set, erode = all set (via separable running counts).
    function morph(m, w, h, r, dilate) {
        const f = new Float32Array(m.length); for (let i = 0; i < m.length; i++) f[i] = m[i];
        const b = boxBlur(f, w, h, r), out = new Uint8Array(m.length), full = 0.999;
        for (let i = 0; i < m.length; i++) out[i] = dilate ? (b[i] > 0.0001 ? 1 : 0) : (b[i] >= full ? 1 : 0);
        return out;
    }
    function fillHoles(m, w, h) {
        const out = new Uint8Array(m), seen = new Uint8Array(m.length), st = [];
        const push = i => { if (!seen[i] && !m[i]) { seen[i] = 1; st.push(i); } };
        for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
        for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
        while (st.length) {
            const i = st.pop(), x = i % w, y = (i / w) | 0;
            if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (y > 0) push(i - w); if (y < h - 1) push(i + w);
        }
        for (let i = 0; i < m.length; i++) if (!m[i] && !seen[i]) out[i] = 1;
        return out;
    }
    function biggestBlob(m, w, h) {
        const lab = new Int32Array(m.length); let best = { id: 0, n: 0, minx: 0, miny: 0, maxx: 0, maxy: 0 }, id = 0;
        const st = [];
        for (let s = 0; s < m.length; s++) {
            if (!m[s] || lab[s]) continue;
            id++; lab[s] = id; st.push(s); let n = 0, minx = w, miny = h, maxx = 0, maxy = 0;
            while (st.length) {
                const i = st.pop(), x = i % w, y = (i / w) | 0; n++;
                if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
                if (x > 0 && m[i - 1] && !lab[i - 1]) { lab[i - 1] = id; st.push(i - 1); }
                if (x < w - 1 && m[i + 1] && !lab[i + 1]) { lab[i + 1] = id; st.push(i + 1); }
                if (y > 0 && m[i - w] && !lab[i - w]) { lab[i - w] = id; st.push(i - w); }
                if (y < h - 1 && m[i + w] && !lab[i + w]) { lab[i + w] = id; st.push(i + w); }
            }
            if (n > best.n) best = { id, n, minx, miny, maxx, maxy };
        }
        return { lab, best };
    }
    // ---------------------------------------------------------------- geometry
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    function hull(pts) {
        pts = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
        if (pts.length < 3) return pts;
        const lo = [], up = [];
        for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
        for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
        lo.pop(); up.pop(); return lo.concat(up);
    }
    const area = p => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i].x * q.y - q.x * p[i].y; } return Math.abs(a) / 2; };
    function intersect(a, b, c, d) {   // line(a,b) with line(c,d) -> {x,y,t,s} (t along a->b, s along c->d)
        const rx = b.x - a.x, ry = b.y - a.y, sx = d.x - c.x, sy = d.y - c.y, den = rx * sy - ry * sx;
        if (Math.abs(den) < 1e-9) return null;
        const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den, s = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
        return { x: a.x + t * rx, y: a.y + t * ry, t, s };
    }
    // Reduce a convex polygon to 4 corners: repeatedly delete the shortest-cost edge by extending its two neighbours until they meet.
    function toQuad(poly) {
        let p = poly.slice();
        while (p.length > 4) {
            const n = p.length; let bi = -1, bc = Infinity, bp = null;
            for (let i = 0; i < n; i++) {
                const a = p[(i - 1 + n) % n], b = p[i], c = p[(i + 1) % n], d = p[(i + 2) % n];
                const X = intersect(a, b, d, c);                       // extend a->b forwards and d->c backwards
                if (!X || X.t < 1 || X.s < 1) continue;
                const cost = area([b, { x: X.x, y: X.y }, c]);
                if (cost < bc) { bc = cost; bi = i; bp = { x: X.x, y: X.y }; }
            }
            if (bi < 0) {                                               // no valid extension: drop the least important vertex
                let wi = 0, wa = Infinity;
                for (let i = 0; i < n; i++) { const a = area([p[(i - 1 + n) % n], p[i], p[(i + 1) % n]]); if (a < wa) { wa = a; wi = i; } }
                p.splice(wi, 1); continue;
            }
            const j = (bi + 1) % n, q = [];
            for (let k = 0; k < n; k++) { if (k === bi) q.push(bp); else if (k !== j) q.push(p[k]); }
            p = q;
        }
        return p;
    }
    function orderQuad(q) {            // -> TL, TR, BR, BL
        const cx = q.reduce((s, p) => s + p.x, 0) / 4, cy = q.reduce((s, p) => s + p.y, 0) / 4;
        const s = q.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));   // clockwise on screen
        let k = 0, m = Infinity; s.forEach((p, i) => { if (p.x + p.y < m) { m = p.x + p.y; k = i; } });
        return [s[k], s[(k + 1) % 4], s[(k + 2) % 4], s[(k + 3) % 4]];
    }
    function quadOk(q, w, h) {
        for (let i = 0; i < 4; i++) {
            const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
            const v1 = { x: a.x - b.x, y: a.y - b.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
            const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
            const ang = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
            if (ang < 42 || ang > 138) return false;
        }
        return q.every(p => p.x > -w * 0.08 && p.x < w * 1.08 && p.y > -h * 0.08 && p.y < h * 1.08) && cross(q[0], q[1], q[2]) > 0;
    }

    // Sobel gradient magnitude for verifying that candidate quad edges align with real paper boundaries
    function sobelMag(g, w, h) {
        const out = new Float32Array(w * h);
        for (let y = 1; y < h - 1; y++) {
            const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
            for (let x = 1; x < w - 1; x++) {
                const gx = -g[r0 + x - 1] + g[r0 + x + 1] - 2 * g[r1 + x - 1] + 2 * g[r1 + x + 1] - g[r2 + x - 1] + g[r2 + x + 1];
                const gy = -g[r0 + x - 1] - 2 * g[r0 + x] - g[r0 + x + 1] + g[r2 + x - 1] + 2 * g[r2 + x] + g[r2 + x + 1];
                out[r1 + x] = Math.hypot(gx, gy);
            }
        }
        return out;
    }

    function quadEdgeSupport(q, grad, w, h) {
        let sum = 0, count = 0;
        for (let e = 0; e < 4; e++) {
            const a = q[e], b = q[(e + 1) % 4];
            const steps = Math.max(12, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 2));
            for (let s = 1; s < steps; s++) {
                const fx = a.x + (b.x - a.x) * (s / steps);
                const fy = a.y + (b.y - a.y) * (s / steps);
                const ix = Math.round(fx), iy = Math.round(fy);
                if (ix <= 1 || iy <= 1 || ix >= w - 2 || iy >= h - 2) continue;
                // Sample local 3x3 max gradient to tolerate 1px subpixel offset
                let mx = 0;
                for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                    const v = grad[(iy + dy) * w + (ix + dx)];
                    if (v > mx) mx = v;
                }
                sum += mx; count++;
            }
        }
        return count ? Math.min(1, (sum / count) / 95) : 0;
    }

    // Expand quad slightly outward from its centroid (~1.5%) so borders, page numbers, and edge text are never clipped
    function expandQuad(q, w, h, padFrac = 0.015) {
        const cx = q.reduce((s, p) => s + p.x, 0) / 4;
        const cy = q.reduce((s, p) => s + p.y, 0) / 4;
        return q.map(p => ({
            x: Math.max(0, Math.min(w - 1, cx + (p.x - cx) * (1 + padFrac))),
            y: Math.max(0, Math.min(h - 1, cy + (p.y - cy) * (1 + padFrac)))
        }));
    }

    // ---------------------------------------------------------------- detection on a grey array
    // Region enclosed by strong edges: flood in from the picture border through calm pixels; whatever the flood cannot reach is "inside" something.
    // Works when paper and table have similar brightness but the page edge still shows as a line.
    function edgeEnclosed(grad, w, h, pct, r) {
        const n = w * h, sorted = Float32Array.from(grad).sort(), thr = Math.max(8, sorted[Math.floor(n * pct)]);
        let e = new Uint8Array(n); for (let i = 0; i < n; i++) e[i] = grad[i] > thr ? 1 : 0;
        e = morph(e, w, h, r, true);
        const seen = new Uint8Array(n), q = new Int32Array(n); let qh = 0, qt = 0;
        const push = i => { if (!seen[i] && !e[i]) { seen[i] = 1; q[qt++] = i; } };
        for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
        for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
        while (qh < qt) { const i = q[qh++], x = i % w; if (x > 0) push(i - 1); if (x < w - 1) push(i + 1); if (i >= w) push(i - w); if (i < n - w) push(i + w); }
        const m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = seen[i] ? 0 : 1;
        return m;
    }
    function detectGray(g0, w, h) {
        const blurred = boxBlur(boxBlur(g0, w, h, 2), w, h, 2);
        const grad = sobelMag(blurred, w, h);
        const rad = Math.max(2, Math.round(Math.max(w, h) / 85));

        // Build illumination-normalized map to handle desk shadows & uneven lighting
        const bgRad = Math.max(12, Math.round(Math.min(w, h) / 11));
        const bg = boxBlur(blurred, w, h, bgRad);
        const norm = new Float32Array(w * h);
        for (let i = 0; i < norm.length; i++) norm[i] = Math.max(0, Math.min(255, 128 + (blurred[i] - bg[i]) * 1.8));

        const tRaw = otsu(blurred);
        const tNorm = otsu(norm);
        const candidates = [
            { field: blurred, thr: tRaw, pb: true },
            { field: blurred, thr: Math.max(10, tRaw - 18), pb: true },
            { field: blurred, thr: Math.min(245, tRaw + 18), pb: true },
            { field: blurred, thr: tRaw, pb: false },
            { field: norm, thr: tNorm, pb: true },
            { field: norm, thr: tNorm, pb: false },
            { edge: true, pct: 0.80 }, { edge: true, pct: 0.88 }
        ];

        let best = null;
        for (const cand of candidates) {
            let m = new Uint8Array(w * h);
            if (cand.edge) m = edgeEnclosed(grad, w, h, cand.pct, 1);
            else for (let i = 0; i < m.length; i++) m[i] = (cand.field[i] > cand.thr) === cand.pb ? 1 : 0;
            m = morph(morph(m, w, h, rad, true), w, h, rad, false);                  // close: bridge printed text and creases
            m = fillHoles(m, w, h);
            m = morph(morph(m, w, h, 2, false), w, h, 2, true);                     // open: cut thin bridges to the background
            const { lab, best: b } = biggestBlob(m, w, h);
            const frac = b.n / (w * h);
            if (frac < 0.12 || frac > 0.985) continue;
            const pts = [];
            for (let y = b.miny; y <= b.maxy; y++) for (let x = b.minx; x <= b.maxx; x++) {
                const i = y * w + x; if (lab[i] !== b.id) continue;
                if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || lab[i - 1] !== b.id || lab[i + 1] !== b.id || lab[i - w] !== b.id || lab[i + w] !== b.id) pts.push({ x, y });
            }
            if (pts.length < 8) continue;
            const hl = hull(pts); if (hl.length < 3) continue;
            const quad = hl.length > 4 ? toQuad(hl) : hl.length === 4 ? hl : null;
            if (!quad || quad.length !== 4) continue;
            const q = orderQuad(quad);
            if (!quadOk(q, w, h)) continue;
            const solid = b.n / Math.max(1, area(q));                                  // blob area / quad area: 1 = perfectly rectangular
            let edge = 0; for (const p of pts) if (p.x === 0 || p.y === 0 || p.x === w - 1 || p.y === h - 1) edge++;
            const touch = edge / (2 * (w + h));                                         // a "paper" that hugs the whole frame is usually the background
            const es = quadEdgeSupport(q, grad, w, h);
            const score = Math.min(1, solid) * (1 - Math.min(0.6, touch * 1.6)) * (0.62 + 0.25 * Math.min(1, frac / 0.5) + 0.18 * es);
            if (!best || score > best.score) best = { quad: q, score, frac };
        }
        if (best) best.quad = expandQuad(best.quad, w, h, 0.015);
        return best;
    }
    // Three different "views" of the photo: brightness, whiteness (min of R,G,B) and low colour saturation. Paper on a coloured or
    // shiny surface is often invisible in one of them and obvious in another, so each is tried and the best-scoring page wins.
    function channels(d, n) {
        const g = new Float32Array(n), m = new Float32Array(n), s = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            const r = d[i * 4], gg = d[i * 4 + 1], b = d[i * 4 + 2], mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
            g[i] = (r * 77 + gg * 150 + b * 29) / 256; m[i] = mn; s[i] = 255 - (mx ? 255 * (mx - mn) / mx : 0);
        }
        return [g, m, s];
    }
    function fitLine(pts) {            // total least squares with outlier rejection
        let use = pts;
        for (let it = 0; it < 3; it++) {
            const n = use.length; let mx = 0, my = 0; for (const p of use) { mx += p.x; my += p.y; } mx /= n; my /= n;
            let sxx = 0, sxy = 0, syy = 0; for (const p of use) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
            const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), dir = { x: Math.cos(ang), y: Math.sin(ang) };
            const res = pts.map(p => Math.abs((p.x - mx) * -dir.y + (p.y - my) * dir.x)), sorted = res.slice().sort((a, b) => a - b), med = sorted[sorted.length >> 1];
            const keep = pts.filter((_, i) => res[i] <= 2 * med + 1.2);
            if (it === 2 || keep.length < 6 || keep.length === use.length) return { p: { x: mx, y: my }, d: dir, n: use.length };
            use = keep;
        }
    }
    const meet = (l1, l2) => { const det = l1.d.x * -l2.d.y - l1.d.y * -l2.d.x; if (Math.abs(det) < 1e-6) return null; const bx = l2.p.x - l1.p.x, by = l2.p.y - l1.p.y, t = (bx * -l2.d.y - by * -l2.d.x) / det; return { x: l1.p.x + l1.d.x * t, y: l1.p.y + l1.d.y * t }; };
    // Snap the rough quad onto the real page edges at higher resolution: along each side, find the strongest brightness step,
    // fit a straight line through those points and intersect neighbouring lines. Returns null if it does not look better.
    function refine(canvas, q01) {
        const k = Math.min(1, 900 / Math.max(canvas.width, canvas.height)), w = Math.max(16, Math.round(canvas.width * k)), h = Math.max(16, Math.round(canvas.height * k));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(canvas, 0, 0, w, h);
        const d = x.getImageData(0, 0, w, h).data; c.width = c.height = 0;
        const g0 = new Float32Array(w * h); for (let i = 0; i < g0.length; i++) g0[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) / 256;
        const g = boxBlur(g0, w, h, 1), at = (px, py) => g[Math.max(0, Math.min(h - 1, Math.round(py))) * w + Math.max(0, Math.min(w - 1, Math.round(px)))];
        const P = q01.map(p => ({ x: p.x * (w - 1), y: p.y * (h - 1) })), cx = (P[0].x + P[1].x + P[2].x + P[3].x) / 4, cy = (P[0].y + P[1].y + P[2].y + P[3].y) / 4;
        const range = Math.max(8, Math.round(Math.min(w, h) * 0.045)), lines = [];
        for (let s = 0; s < 4; s++) {
            const a = P[s], b = P[(s + 1) % 4], L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
            let nx = -(b.y - a.y) / L, ny = (b.x - a.x) / L; if (((a.x + b.x) / 2 - cx) * nx + ((a.y + b.y) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
            const pts = [];
            for (let i = 0; i <= 24; i++) {
                const t = 0.1 + 0.8 * i / 24, px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
                let bg = 0, bd = null;
                for (let dd = -range; dd <= range; dd++) { const gr = Math.abs(at(px + nx * (dd + 2), py + ny * (dd + 2)) - at(px + nx * (dd - 2), py + ny * (dd - 2))); if (gr > bg + 0.01) { bg = gr; bd = dd; } }
                if (bd !== null && bg > 14) pts.push({ x: px + nx * bd, y: py + ny * bd });
            }
            if (pts.length < 8) return null;
            lines.push(fitLine(pts));
        }
        const out = [];
        for (let i = 0; i < 4; i++) {
            const p = meet(lines[(i + 3) % 4], lines[i]); if (!p) return null;
            if (Math.hypot(p.x - P[i].x, p.y - P[i].y) > 0.06 * Math.max(w, h)) return null;
            out.push({ x: Math.max(0, Math.min(1, p.x / (w - 1))), y: Math.max(0, Math.min(1, p.y / (h - 1))) });
        }
        return quadOk(out.map(p => ({ x: p.x * w, y: p.y * h })), w, h) ? out : null;
    }
    // Public: detect on a canvas/ImageBitmap. Returns { corners: [{x,y}*4 in 0..1], confidence: 0..1, found }.
    function detect(canvas) {
        const k = 380 / Math.max(canvas.width, canvas.height), w = Math.max(8, Math.round(canvas.width * Math.min(1, k))), h = Math.max(8, Math.round(canvas.height * Math.min(1, k)));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(canvas, 0, 0, w, h);
        const d = x.getImageData(0, 0, w, h).data; c.width = c.height = 0;
        let r = null;
        for (const g of channels(d, w * h)) { const t = detectGray(g, w, h); if (t && (!r || t.score > r.score)) r = t; }
        if (!r) { const m = 0.03; return { corners: [{ x: m, y: m }, { x: 1 - m, y: m }, { x: 1 - m, y: 1 - m }, { x: m, y: 1 - m }], confidence: 0, found: false }; }
        const clampN = v => Math.max(0, Math.min(1, v));
        let corners = r.quad.map(p => ({ x: clampN(p.x / (w - 1)), y: clampN(p.y / (h - 1)) })), refined = false;
        try { const f = refine(canvas, corners); if (f) { corners = f; refined = true; } } catch (e) {}
        return { corners, confidence: Math.min(1, Math.round((r.score + (refined ? 0.05 : 0)) * 100) / 100), found: true, refined };
    }

    // ---------------------------------------------------------------- perspective warp
    function homography(src, dst) {     // solve for H mapping dst -> src (8 unknowns, Gaussian elimination)
        const A = [], B = [];
        for (let i = 0; i < 4; i++) {
            const { x: u, y: v } = dst[i], { x, y } = src[i];
            A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); B.push(x);
            A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); B.push(y);
        }
        for (let i = 0; i < 8; i++) {
            let p = i; for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
            [A[i], A[p]] = [A[p], A[i]]; [B[i], B[p]] = [B[p], B[i]];
            const dv = A[i][i] || 1e-12;
            for (let r = i + 1; r < 8; r++) { const f = A[r][i] / dv; for (let c = i; c < 8; c++) A[r][c] -= f * A[i][c]; B[r] -= f * B[i]; }
        }
        const H = new Array(8);
        for (let i = 7; i >= 0; i--) { let s = B[i]; for (let c = i + 1; c < 8; c++) s -= A[i][c] * H[c]; H[i] = s / (A[i][i] || 1e-12); }
        return H;
    }
    // corners: normalised 0..1 (TL,TR,BR,BL). Output is a new canvas; max side and pixel count are capped for phones.
    function warp(srcCanvas, corners, opts = {}) {
        const maxSide = opts.maxSide || 3000, maxPx = opts.maxPixels || 7e6;
        const sw = srcCanvas.width, sh = srcCanvas.height;
        const q = corners.map(p => ({ x: p.x * (sw - 1), y: p.y * (sh - 1) }));
        const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
        let W = Math.max(dist(q[0], q[1]), dist(q[3], q[2])), Hh = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
        const k = Math.min(1, maxSide / Math.max(W, Hh), Math.sqrt(maxPx / (W * Hh)));
        W = Math.max(16, Math.round(W * k)); Hh = Math.max(16, Math.round(Hh * k));
        const out = document.createElement('canvas'); out.width = W; out.height = Hh;
        const sctx = srcCanvas.getContext('2d', { willReadFrequently: true }), S = sctx.getImageData(0, 0, sw, sh).data;
        const octx = out.getContext('2d'), O = octx.createImageData(W, Hh), od = O.data;
        const H = homography(q, [{ x: 0, y: 0 }, { x: W - 1, y: 0 }, { x: W - 1, y: Hh - 1 }, { x: 0, y: Hh - 1 }]);
        for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) {
            const den = H[6] * x + H[7] * y + 1;
            let u = (H[0] * x + H[1] * y + H[2]) / den, v = (H[3] * x + H[4] * y + H[5]) / den;
            u = Math.max(0, Math.min(sw - 1.001, u)); v = Math.max(0, Math.min(sh - 1.001, v));
            const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0, i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4, o = (y * W + x) * 4;
            for (let c = 0; c < 3; c++) od[o + c] = (S[i00 + c] * (1 - fx) + S[i10 + c] * fx) * (1 - fy) + (S[i01 + c] * (1 - fx) + S[i11 + c] * fx) * fy;
            od[o + 3] = 255;
        }
        octx.putImageData(O, 0, 0);
        return out;
    }
    const api = { detect, detectGray, warp, homography, toQuad, hull, orderQuad };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FSScan = api;
})(typeof window !== 'undefined' ? window : globalThis);
