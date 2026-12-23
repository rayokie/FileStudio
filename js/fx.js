'use strict';
// FSFx: the image "Enhance" filters. fx = { mode: 'none'|'auto'|'doc'|'color'|'bw', br, ct, sh, bw, hc }
//   mode  : one-tap look. 'doc' flattens shadows and whitens paper, 'color' does the same but keeps colour, 'bw' is a clean black-on-white scan,
//           'auto' stretches the tonal range. br/ct: -100..100, sh (sharpness): 0..100. bw/hc are the older v6 toggles (still honoured).
(() => {
    const clamp = v => v < 0 ? 0 : v > 255 ? 255 : v;
    const none = () => ({ mode: 'none', br: 0, ct: 0, sh: 0, bw: false, hc: false });
    const norm = fx => Object.assign(none(), fx || {});
    const active = fx => !!fx && ((fx.mode && fx.mode !== 'none') || fx.bw || fx.hc || fx.br || fx.ct || fx.sh);
    const label = fx => {
        const o = []; fx = norm(fx);
        if (fx.mode !== 'none') o.push({ auto: 'Auto', doc: 'Document', color: 'Magic colour', bw: 'Clean B&W' }[fx.mode]);
        if (fx.bw && fx.mode !== 'bw') o.push('B&W'); if (fx.hc) o.push('High contrast');
        if (fx.br || fx.ct) o.push('Tuned'); if (fx.sh) o.push('Sharp');
        return o;
    };
    // Quick approximation for thumbnails in the file list (the real filter runs at convert time).
    const css = fx => {
        fx = norm(fx); const p = [];
        if (fx.mode === 'bw' || fx.bw) p.push('grayscale(1)');
        if (fx.mode === 'bw') p.push('contrast(1.6) brightness(1.08)');
        else if (fx.mode === 'doc') p.push('contrast(1.35) brightness(1.1) saturate(0.7)');
        else if (fx.mode === 'color') p.push('contrast(1.2) brightness(1.06) saturate(1.2)');
        else if (fx.mode === 'auto' || fx.hc) p.push('contrast(1.3) brightness(1.04)');
        if (fx.br || fx.ct) p.push(`brightness(${1 + fx.br / 200}) contrast(${1 + fx.ct / 100})`);
        return p.join(' ');
    };

    // Paper/background estimate on a tiny copy (text strokes vanish when shrunk), returns a sampler.
    function background(c) {
        const k = Math.max(1, Math.round(Math.max(c.width, c.height) / 160));
        const w = Math.max(2, Math.round(c.width / k)), h = Math.max(2, Math.round(c.height / k));
        const s = document.createElement('canvas'); s.width = w; s.height = h;
        const sc = s.getContext('2d'); sc.imageSmoothingQuality = 'high'; sc.drawImage(c, 0, 0, w, h);
        const d = sc.getImageData(0, 0, w, h).data; s.width = s.height = 0;
        let g = new Float32Array(w * h);
        for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) / 256;
        const pass = (src, horizontal, r, max) => {
            const out = new Float32Array(src.length), n = horizontal ? w : h, m = horizontal ? h : w;
            for (let j = 0; j < m; j++) for (let i = 0; i < n; i++) {
                let acc = max ? 0 : 0, cnt = 0;
                for (let t = -r; t <= r; t++) {
                    const q = Math.min(n - 1, Math.max(0, i + t)), v = src[horizontal ? j * w + q : q * w + j];
                    if (max) acc = Math.max(acc, v); else acc += v; cnt++;
                }
                out[horizontal ? j * w + i : i * w + j] = max ? acc : acc / cnt;
            }
            return out;
        };
        g = pass(pass(g, true, 2, true), false, 2, true);                 // dilate: look past dark text to the paper
        for (let i = 0; i < 2; i++) g = pass(pass(g, true, 4, false), false, 4, false);   // smooth
        const sx = (w - 1) / Math.max(1, c.width - 1), sy = (h - 1) / Math.max(1, c.height - 1);
        return (x, y) => {
            const u = x * sx, v = y * sy, x0 = u | 0, y0 = v | 0, x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), fx = u - x0, fy = v - y0;
            return (g[y0 * w + x0] * (1 - fx) + g[y0 * w + x1] * fx) * (1 - fy) + (g[y1 * w + x0] * (1 - fx) + g[y1 * w + x1] * fx) * fy;
        };
    }

    function apply(c, fxIn) {
        const fx = norm(fxIn);
        if (!active(fx)) return c;
        const ctx = c.getContext('2d'), img = ctx.getImageData(0, 0, c.width, c.height), d = img.data, W = c.width, H = c.height;
        const flat = fx.mode === 'doc' || fx.mode === 'color' || fx.mode === 'bw';
        let bg = null; if (flat) bg = background(c);
        // tonal range (ignoring the extreme 1%) for auto / high contrast
        let lo = 0, hi = 255;
        if (fx.mode === 'auto' || fx.hc) {
            const hist = new Uint32Array(256), n = d.length / 4;
            for (let i = 0; i < d.length; i += 4) hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
            let acc = 0; for (lo = 0; lo < 255 && (acc += hist[lo]) < n * 0.01; lo++);
            acc = 0; for (hi = 255; hi > 0 && (acc += hist[hi]) < n * 0.01; hi--);
            if (hi - lo < 32) { lo = 0; hi = 255; }
        }
        // look-up table: levels -> contrast/brightness sliders
        const black = fx.mode === 'doc' ? 38 : fx.mode === 'bw' ? 78 : fx.mode === 'color' ? 14 : lo;
        const white = fx.mode === 'doc' ? 228 : fx.mode === 'bw' ? 196 : fx.mode === 'color' ? 242 : hi;
        const k = 255 / Math.max(16, white - black), cf = 1 + fx.ct / 100, bo = fx.br * 1.28, lut = new Uint8ClampedArray(256);
        for (let v = 0; v < 256; v++) {
            let o = (v - black) * k;
            if (fx.hc && fx.mode !== 'auto') o = (o - 128) * 1.35 + 128;
            if (fx.mode === 'auto') o = (o - 128) * 1.08 + 128;
            lut[v] = clamp((o - 128) * cf + 128 + bo);
        }
        const gray = fx.mode === 'bw' || fx.bw, sat = fx.mode === 'color' ? 1.18 : fx.mode === 'doc' ? 0.82 : 1;
        for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p += 4) {
            let r = d[p], g = d[p + 1], b = d[p + 2];
            if (bg) { const f = 250 / Math.max(40, bg(x, y)); r = clamp(r * f); g = clamp(g * f); b = clamp(b * f); }
            const l = (r * 77 + g * 150 + b * 29) >> 8;
            if (gray) r = g = b = l; else if (sat !== 1) { r = clamp(l + (r - l) * sat); g = clamp(l + (g - l) * sat); b = clamp(l + (b - l) * sat); }
            d[p] = lut[r | 0]; d[p + 1] = lut[g | 0]; d[p + 2] = lut[b | 0];
        }
        if (fx.sh > 0) sharpen(d, W, H, fx.sh / 100 * 1.4);
        ctx.putImageData(img, 0, 0);
        return c;
    }
    // Unsharp mask with a 3x3 box blur.
    function sharpen(d, W, H, amt) {
        const src = new Uint8ClampedArray(d);
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
            const p = (y * W + x) * 4;
            for (let ch = 0; ch < 3; ch++) {
                const i = p + ch;
                const blur = (src[i - 4] + src[i + 4] + src[i - W * 4] + src[i + W * 4] + src[i - W * 4 - 4] + src[i - W * 4 + 4] + src[i + W * 4 - 4] + src[i + W * 4 + 4] + src[i]) / 9;
                d[i] = clamp(src[i] + amt * (src[i] - blur));
            }
        }
    }
    window.FSFx = { apply, active, css, label, none, norm };
})();
