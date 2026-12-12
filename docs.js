'use strict';
// Document support for "To PDF": converts text, Office (DOCX/PPTX/XLSX), OpenDocument (ODT/ODP/ODS),
// EPUB, HTML, RTF, CSV and code files into PDF pages — preserving text, tables, images, and charts.
(() => {
    const IMG = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'tif', 'svg', 'heic', 'heif'];
    const CODE = ['css', 'js', 'json', 'py', 'java', 'c', 'cpp', 'php', 'sql', 'xml', 'tex', 'log', 'srt', 'vtt', 'eml', 'mbox', 'vcf', 'ics'];
    const TEXT = ['txt', 'md', 'rtf', 'html', 'htm'];
    const ZIPD = ['docx', 'docm', 'odt', 'ott', 'pptx', 'pptm', 'ppsx', 'odp', 'epub'];
    const SHEET = ['csv', 'tsv', 'xlsx', 'xlsm', 'xls', 'ods', 'numbers'];
    const DOC_EXTS = [...TEXT, ...ZIPD, ...SHEET, ...CODE];
    const NO = ['doc', 'ppt', 'pps', 'key', 'indd', 'psd', 'ai', 'eps', 'cdr', 'xcf', 'dxf', 'dwg', 'djvu', 'xps', 'ps', 'raw', 'msg',
        'mp3', 'wav', 'flac', 'mp4', 'mkv', 'avi', 'mov', 'pdf'];
    const MAX_CHARS = 2.5e6;
    const XLSX_URL = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    const PALETTE = ['#2563eb', '#ea580c', '#16a34a', '#9333ea', '#0891b2', '#eab308', '#dc2626', '#64748b'];

    const DE = (code, extra) => Object.assign(new Error(code), { code }, extra);
    const tick = () => new Promise(r => setTimeout(r));
    const extOf = f => ((f.name || '').split('.').pop() || '').toLowerCase();
    const group = e => ['csv', 'tsv', 'xlsx', 'xlsm', 'xls', 'ods', 'numbers'].includes(e) ? 'sheet'
        : ['pptx', 'pptm', 'ppsx', 'odp'].includes(e) ? 'slide' : CODE.includes(e) ? 'code' : 'doc';

    function classify(f) {
        const ext = extOf(f);
        if (NO.includes(ext)) return { kind: 'no', ext };
        if ((f.type || '').startsWith('image/') || IMG.includes(ext)) return { kind: 'img', ext };
        if (DOC_EXTS.includes(ext)) return { kind: 'doc', ext };
        return { kind: 'no', ext };
    }

    function unsupportedMsg(exts, n) {
        const pdf = exts.includes('pdf'), rest = exts.filter(e => e !== 'pdf');
        const list = rest.map(e => e === 'file' ? 'unknown type' : e.toUpperCase()).join(', ');
        if (pdf && !rest.length) return `Skipped ${n} file${n > 1 ? 's' : ''}: already a PDF. Use the PDF to JPG tab if you want images.`;
        return `Skipped ${n} file${n > 1 ? 's' : ''} (${list}${pdf ? ', PDF' : ''}). These can't be converted in the browser. Export them as PDF, DOCX or JPG first.`;
    }

    // ---------- helpers ----------
    const unent = s => String(s || '').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

    async function need(name) {
        try { if (window.loadLib) await window.loadLib(name); } catch { throw DE('LIB'); }
        if (!window[name]) throw DE('LIB');
    }
    async function unzip(file) { await need('JSZip'); return JSZip.loadAsync(file); }
    async function entry(z, path) { const f = z.file(path); if (!f) throw DE('DOC'); return f.async('string'); }
    function resolveZipPath(baseDir, target) {
        if (!target) return '';
        const clean = target.replace(/\\/g, '/');
        if (clean.startsWith('/')) return clean.slice(1);
        const parts = (baseDir ? baseDir.split('/').filter(Boolean) : []).concat(clean.split('/'));
        const out = [];
        for (const p of parts) {
            if (!p || p === '.') continue;
            if (p === '..') out.pop();
            else out.push(p);
        }
        return out.join('/');
    }
    function parseXml(str) {
        return new DOMParser().parseFromString(str, 'application/xml');
    }
    function localName(node) {
        return node && (node.localName || (node.nodeName || '').split(':').pop());
    }
    function byLocal(root, name) {
        const out = [];
        if (!root) return out;
        for (const el of root.getElementsByTagName('*')) {
            if (localName(el) === name) out.push(el);
        }
        return out;
    }
    function firstLocal(root, name) {
        if (!root) return null;
        for (const el of root.getElementsByTagName('*')) {
            if (localName(el) === name) return el;
        }
        return null;
    }
    function attrLocal(el, name) {
        if (!el || !el.attributes) return '';
        for (const a of el.attributes) {
            if (a.localName === name || a.name === name || a.name.endsWith(':' + name)) return a.value;
        }
        return '';
    }
    async function readRels(z, relsPath) {
        const map = {};
        const f = z.file(relsPath);
        if (!f) return map;
        const doc = parseXml(await f.async('string'));
        for (const r of byLocal(doc, 'Relationship')) {
            const id = r.getAttribute('Id'), target = r.getAttribute('Target'), type = r.getAttribute('Type') || '';
            if (id && target) map[id] = { target, type };
        }
        return map;
    }

    // ---------- shared style model ----------
    // A block can carry its own look: b (bold), i (italic), sz (size in pt), c (#hex colour), f ('serif' | 'mono' | '').
    const PAGE = '\u0001';                       // stands for the page number; replaced when the page is drawn
    const PAGE_RE = /\u0001/g;
    let progress = null;                         // optional callback(percent), set by toBlocks
    const report = (i, n) => { if (progress && n > 0) progress(Math.min(99, Math.round((i / n) * 100))); };
    const childLocal = (el, name) => { if (el) for (const c of el.children) if (localName(c) === name) return c; return null; };
    const onOff = el => { if (!el) return false; const v = attrLocal(el, 'val'); return !(v === '0' || v === 'false' || v === 'off'); };
    const famOf = s => /mono|courier|consol|code/i.test(s) ? 'mono'
        : /sans/i.test(s) ? ''
        : /times|georgia|garamond|cambria|palatino|book|minion|baskerville|charter|caslon|cochin|didot|bodoni|goudy|serif/i.test(s) ? 'serif' : '';
    // Near-white text is invisible on a white page, so it is ignored.
    const colorOk = hex => { const n = parseInt(hex.slice(1), 16), avg = ((n >> 16) + ((n >> 8) & 255) + (n & 255)) / 3; return avg < 225 ? hex : null; };
    const dh = v => /^[0-9a-f]{6}$/i.test(v || '') ? colorOk('#' + v.toLowerCase()) : null;
    const cssColor = v => {
        let m, hex = null;
        if ((m = /^#([0-9a-f]{3})$/i.exec(v))) hex = '#' + [...m[1]].map(ch => ch + ch).join('');
        else if ((m = /^#([0-9a-f]{6})$/i.exec(v))) hex = '#' + m[1];
        else if ((m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(v))) hex = '#' + [m[1], m[2], m[3]].map(n => Math.min(255, +n).toString(16).padStart(2, '0')).join('');
        return hex ? colorOk(hex.toLowerCase()) : null;
    };

    // Collects text with the formatting of each piece, then reports the formatting that covers most of it.
    // A paragraph is bold only when most of its text is bold, so one bold word does not bold the whole line.
    class Runs {
        constructor() { this.t = ''; this.n = 0; this.b = 0; this.i = 0; this.sz = new Map(); this.c = new Map(); this.f = new Map(); }
        add(text, st = {}) {
            if (!text) return;
            this.t += text;
            const L = text.replace(/\s/g, '').length;
            if (!L) return;
            this.n += L;
            if (st.b) this.b += L;
            if (st.i) this.i += L;
            const bump = (m, k) => m.set(k, (m.get(k) || 0) + L);
            bump(this.sz, st.sz || 0); bump(this.c, st.c || ''); bump(this.f, st.f || '');
        }
        style() {
            const out = {};
            if (!this.n) return out;
            if (this.b > this.n / 2) out.b = true;
            if (this.i > this.n / 2) out.i = true;
            const top = m => { let k = null, v = 0; for (const [key, n] of m) if (n > v) { k = key; v = n; } return k; };
            const sz = top(this.sz), c = top(this.c), f = top(this.f);
            if (sz) out.sz = sz;
            if (c) out.c = c;
            if (f) out.f = f;
            return out;
        }
    }

    // CSS, read as far as it changes how text looks: alignment, weight, italics, size, colour and typeface.
    function toPt(v, parent) {
        const m = /^(\d*\.?\d+)(px|pt|em|rem|%)?$/.exec(v);
        if (!m) return 0;
        const n = +m[1], base = parent || 11, u = m[2] || 'px';
        const pt = u === 'pt' ? n : u === 'px' ? n * 0.75 : u === 'rem' ? n * 12 : u === 'em' ? n * base : (n / 100) * base;
        return pt > 0 ? Math.min(36, Math.max(6, Math.round(pt * 10) / 10)) : 0;
    }
    function parseDecl(str) {
        const d = {};
        for (const part of String(str || '').split(';')) {
            const i = part.indexOf(':');
            if (i < 0) continue;
            const k = part.slice(0, i).trim().toLowerCase();
            const v = part.slice(i + 1).replace(/!important/i, '').trim().toLowerCase();
            if (k === 'text-align') {
                if (/^(left|start|justify)$/.test(v)) d.align = 'left';
                else if (v === 'center' || v === 'right') d.align = v;
                else if (v === 'end') d.align = 'right';
            }
            else if (k === 'font-weight') { if (/^(bold|bolder|[6-9]00)$/.test(v)) d.b = true; else if (/^(normal|lighter|[1-5]00)$/.test(v)) d.b = false; }
            else if (k === 'font-style') { if (/^(italic|oblique)/.test(v)) d.i = true; else if (v === 'normal') d.i = false; }
            else if (k === 'font-size') d.szv = v;
            else if (k === 'color') { const c = cssColor(v); if (c) d.c = c; }
            else if (k === 'font-family') {
                const first = v.split(',')[0].replace(/["']/g, '').trim();
                const f = famOf(first);
                if (f || /sans/.test(first)) d.f = f;
            }
        }
        return d;
    }
    function parseCss(text) {
        const rules = [], clean = String(text || '').replace(/\/\*[\s\S]*?\*\//g, '');
        for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
            if (m[1].trim().startsWith('@')) continue;          // @font-face, @import and friends
            const d = parseDecl(m[2]);
            if (!Object.keys(d).length) continue;
            for (const s of m[1].split(',')) {
                const sel = s.trim();
                if (sel && !/::|:(before|after|first-line|first-letter|marker|selection)\b/.test(sel)) rules.push({ sel, d });
            }
        }
        return rules;
    }
    // Applies one set of declarations to a style. Returns true when it sets the size on this element itself.
    function applyDecl(s, d, parentPt) {
        for (const k of ['align', 'b', 'i', 'c', 'f']) if (d[k] !== undefined) s[k] = d[k];
        const pt = d.szv ? toPt(d.szv, parentPt) : 0;
        if (pt) { s.sz = pt; return true; }
        return false;
    }

    // DOCX run formatting: bold, italic, size (half-points), colour and typeface.
    function runStyle(r) {
        const st = {}, rPr = childLocal(r, 'rPr');
        if (!rPr) return st;
        if (onOff(childLocal(rPr, 'b'))) st.b = true;
        if (onOff(childLocal(rPr, 'i'))) st.i = true;
        const sz = childLocal(rPr, 'sz');
        if (sz) { const pt = parseInt(attrLocal(sz, 'val'), 10) / 2; if (pt > 0) st.sz = Math.min(36, Math.max(6, pt)); }
        const col = childLocal(rPr, 'color');
        const c = col ? dh(attrLocal(col, 'val')) : null;
        if (c) st.c = c;
        const fonts = childLocal(rPr, 'rFonts');
        const f = fonts ? famOf(attrLocal(fonts, 'ascii') || attrLocal(fonts, 'hAnsi') || '') : '';
        if (f) st.f = f;
        return st;
    }

    // Reads a DOCX paragraph in document order: text, tabs, line breaks, page-number fields, and each run's formatting.
    function paragraphRuns(p) {
        const runs = new Runs(), skip = new Set(), fld = { inInstr: false, instr: '', showing: true };
        for (const el of p.getElementsByTagName('*')) {
            const ln = localName(el);
            if (ln === 'fldSimple') {
                byLocal(el, 'r').forEach(r => skip.add(r));
                if (/\bPAGE\b/i.test(attrLocal(el, 'instr'))) runs.add(PAGE);
                continue;
            }
            if (ln !== 'r' || skip.has(el)) continue;
            // Word stores text boxes twice (modern + fallback); keep only the modern copy.
            let fallback = false;
            for (let a = el.parentElement; a && a !== p; a = a.parentElement) if (localName(a) === 'Fallback') { fallback = true; break; }
            if (fallback) continue;
            let text = '';
            for (const c of el.children) {
                const cn = localName(c);
                if (cn === 'fldChar') {
                    const type = attrLocal(c, 'fldCharType');
                    if (type === 'begin') { fld.inInstr = true; fld.instr = ''; fld.showing = true; }
                    else if (type === 'separate') { fld.inInstr = false; if (/\bPAGE\b/i.test(fld.instr)) { text += PAGE; fld.showing = false; } }
                    else if (type === 'end') { fld.inInstr = false; fld.showing = true; fld.instr = ''; }
                }
                else if (cn === 'instrText') { if (fld.inInstr) fld.instr += c.textContent; }
                else if (cn === 't') { if (fld.showing) text += c.textContent; }
                else if (cn === 'tab') text += '\t';
                else if (cn === 'br') { if (attrLocal(c, 'type') !== 'page') text += '\n'; }
            }
            runs.add(text, runStyle(el));
        }
        return runs;
    }

    // Header and footer text of the first section (the "default" pages).
    async function headerFooter(z, rels, sect) {
        const hf = { header: [], footer: [] };
        if (!sect) return hf;
        for (const kind of ['header', 'footer']) {
            const ref = [...sect.children].find(c => localName(c) === kind + 'Reference' && (attrLocal(c, 'type') || 'default') === 'default');
            const rel = ref && rels[attrLocal(ref, 'id')];
            const f = rel && z.file(resolveZipPath('word/', rel.target));
            if (!f) continue;
            const xml = parseXml(await f.async('string'));
            for (const p of byLocal(xml, 'p')) {
                const runs = paragraphRuns(p);
                const segs = runs.t.split('\t').map(s => s.replace(/\s+$/, ''));
                if (!segs.some(s => s.trim())) continue;
                const jc = attrLocal(childLocal(childLocal(p, 'pPr'), 'jc'), 'val');
                hf[kind].push({ segs, align: jc === 'center' ? 'center' : (jc === 'right' || jc === 'end') ? 'right' : 'left' });
            }
        }
        return hf;
    }

    // A file inside the archive as a data: URL (used for SVG images inside EPUB covers).
    async function dataUrlOf(z, path) {
        const f = z.file(path);
        if (!f) return null;
        const ext = path.split('.').pop().toLowerCase();
        const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        return `data:${mime};base64,${await f.async('base64')}`;
    }

    async function blobToImgBlock(blob, maxSide = 1400) {
        try {
            let bmp;
            try {
                bmp = await createImageBitmap(blob);
            } catch {
                bmp = await new Promise((res, rej) => {
                    const img = new Image(), u = URL.createObjectURL(blob);
                    img.onload = () => { URL.revokeObjectURL(u); res(img); };
                    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('img')); };
                    img.src = u;
                });
            }
            const w0 = bmp.width || bmp.naturalWidth, h0 = bmp.height || bmp.naturalHeight;
            if (!w0 || !h0) { if (bmp.close) bmp.close(); return null; }
            const k = Math.min(1, maxSide / Math.max(w0, h0));
            const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
            const c = document.createElement('canvas');
            c.width = w; c.height = h;
            const ctx = c.getContext('2d');
            if (!ctx) { if (bmp.close) bmp.close(); return null; }
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(bmp, 0, 0, w, h);
            if (bmp.close) bmp.close();
            const url = c.toDataURL('image/jpeg', 0.9);
            c.width = c.height = 0;
            if (!url || url.length < 64) return null;
            return { k: 'img', url, w, h };
        } catch {
            return null;
        }
    }

    // One cache per archive: an image used on many pages is decoded and shrunk only once.
    const imgCache = new WeakMap();
    async function zipImageBlock(z, path) {
        if (!path) return null;
        let cache = imgCache.get(z);
        if (!cache) imgCache.set(z, cache = new Map());
        if (cache.has(path)) return cache.get(path);
        let res = null;
        const f = z.file(path), ext = path.split('.').pop().toLowerCase();
        if (f && !['emf', 'wmf'].includes(ext)) {
            const mime = ext === 'png' ? 'image/png' : ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
            res = await blobToImgBlock(new Blob([await f.async('uint8array')], { type: mime }));
        }
        cache.set(path, res);
        return res;
    }

    function tidy(blocks) {
        const out = [];
        for (const b of blocks) {
            const blank = b.k === 'p' && !(b.t || '').trim();
            if (blank && (!out.length || (out[out.length - 1].k === 'p' && !out[out.length - 1].t.trim()))) continue;
            out.push(b);
        }
        while (out.length && out[out.length - 1].k === 'p' && !out[out.length - 1].t.trim()) out.pop();
        return out;
    }

    // ---------- Chart Renderer (Canvas -> high-DPI image block) ----------
    function fmtNum(v) {
        if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
        if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
        return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '');
    }

    function renderChartToImg(spec) {
        if (!spec || !spec.series || !spec.series.length) return null;
        const hasValues = spec.series.some(s => s.values && s.values.some(v => Number.isFinite(v)));
        if (!hasValues) return null;

        const W = 1200, H = 720;
        const c = document.createElement('canvas');
        c.width = W; c.height = H;
        const g = c.getContext('2d');
        if (!g) return null;

        g.fillStyle = '#ffffff';
        g.fillRect(0, 0, W, H);
        g.strokeStyle = '#e2e8f0';
        g.lineWidth = 2;
        g.strokeRect(1, 1, W - 2, H - 2);

        let topY = 34;
        if (spec.title) {
            g.fillStyle = '#0f172a';
            g.font = 'bold 28px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
            g.textAlign = 'center';
            g.textBaseline = 'top';
            g.fillText(spec.title.slice(0, 70), W / 2, topY);
            topY += 46;
        }

        const showLegend = spec.series.length > 1 || spec.type === 'pie' || spec.type === 'doughnut';
        const legendH = showLegend ? 56 : 16;
        const padL = spec.horizontal ? 150 : 88, padR = 44, padT = topY + 14, padB = H - legendH - 54;
        const plotW = W - padL - padR, plotH = Math.max(120, padB - padT);

        const cats = spec.categories && spec.categories.length
            ? spec.categories
            : Array.from({ length: Math.max(...spec.series.map(s => s.values.length)) }, (_, i) => String(i + 1));

        if (spec.type === 'pie' || spec.type === 'doughnut') {
            const s0 = spec.series[0];
            const vals = s0.values.map(v => Math.max(0, Number.isFinite(v) ? v : 0));
            const sum = vals.reduce((a, b) => a + b, 0) || 1;
            const cx = W / 2, cy = padT + plotH / 2, rad = Math.min(plotW, plotH) * 0.42;
            let ang = -Math.PI / 2;
            vals.forEach((v, i) => {
                const slice = (v / sum) * Math.PI * 2;
                if (slice <= 0) return;
                g.beginPath();
                g.moveTo(cx, cy);
                g.arc(cx, cy, rad, ang, ang + slice);
                g.closePath();
                g.fillStyle = PALETTE[i % PALETTE.length];
                g.fill();
                g.strokeStyle = '#ffffff';
                g.lineWidth = 3;
                g.stroke();

                if (v / sum >= 0.04) {
                    const mid = ang + slice / 2;
                    const lx = cx + Math.cos(mid) * (rad * (spec.type === 'doughnut' ? 0.75 : 0.65));
                    const ly = cy + Math.sin(mid) * (rad * (spec.type === 'doughnut' ? 0.75 : 0.65));
                    g.fillStyle = '#ffffff';
                    g.font = 'bold 18px sans-serif';
                    g.textAlign = 'center';
                    g.textBaseline = 'middle';
                    g.fillText(Math.round((v / sum) * 100) + '%', lx, ly);
                }
                ang += slice;
            });
            if (spec.type === 'doughnut') {
                g.beginPath();
                g.arc(cx, cy, rad * 0.48, 0, Math.PI * 2);
                g.fillStyle = '#ffffff';
                g.fill();
            }
            // Legend for pie slices
            const items = cats.slice(0, 10);
            g.font = '18px sans-serif';
            g.textBaseline = 'middle';
            const cols = Math.min(items.length, 5), colW = (W - 80) / Math.max(1, cols);
            items.forEach((lbl, i) => {
                const row = Math.floor(i / cols), col = i % cols;
                const x = 50 + col * colW, y = H - legendH + 14 + row * 24;
                g.fillStyle = PALETTE[i % PALETTE.length];
                g.fillRect(x, y - 7, 14, 14);
                g.fillStyle = '#334155';
                g.textAlign = 'left';
                g.fillText(String(lbl).slice(0, 18), x + 20, y);
            });
        } else if (spec.type === 'radar') {
            const n = Math.max(3, cats.length);
            const cx = W / 2, cy = padT + plotH / 2, rad = Math.min(plotW, plotH) * 0.4;
            const maxV = Math.max(1, ...spec.series.flatMap(s => s.values.filter(Number.isFinite)));
            g.strokeStyle = '#cbd5e1';
            g.lineWidth = 1.5;
            for (let ring = 1; ring <= 4; ring++) {
                const r = (rad * ring) / 4;
                g.beginPath();
                for (let i = 0; i < n; i++) {
                    const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
                    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
                    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
                }
                g.closePath();
                g.stroke();
            }
            g.font = '18px sans-serif';
            g.fillStyle = '#334155';
            for (let i = 0; i < n; i++) {
                const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
                g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad); g.stroke();
                g.textAlign = Math.cos(a) > 0.2 ? 'left' : Math.cos(a) < -0.2 ? 'right' : 'center';
                g.textBaseline = 'middle';
                g.fillText(String(cats[i] || '').slice(0, 16), cx + Math.cos(a) * (rad + 22), cy + Math.sin(a) * (rad + 22));
            }
            spec.series.forEach((s, si) => {
                const col = s.color || PALETTE[si % PALETTE.length];
                g.beginPath();
                for (let i = 0; i < n; i++) {
                    const v = Math.max(0, s.values[i] || 0) / maxV;
                    const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
                    const x = cx + Math.cos(a) * rad * v, y = cy + Math.sin(a) * rad * v;
                    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
                }
                g.closePath();
                g.fillStyle = col + '33';
                g.fill();
                g.strokeStyle = col;
                g.lineWidth = 3;
                g.stroke();
            });
        } else {
            // Bar / Column / Line / Area / Scatter
            let allVals = spec.series.flatMap(s => s.values.filter(Number.isFinite));
            if (spec.stacked && spec.series.length > 1) {
                const sums = cats.map((_, ci) => spec.series.reduce((a, s) => a + (Number.isFinite(s.values[ci]) ? s.values[ci] : 0), 0));
                allVals = allVals.concat(sums);
            }
            let minV = Math.min(0, ...allVals), maxV = Math.max(0, ...allVals);
            if (maxV === minV) maxV = minV + 10;
            const span = maxV - minV;

            const ticks = 5;
            g.font = '18px sans-serif';
            g.lineWidth = 1.5;

            if (spec.horizontal) {
                // Horizontal Bar Chart
                for (let t = 0; t <= ticks; t++) {
                    const val = minV + (span * t) / ticks;
                    const x = padL + (plotW * t) / ticks;
                    g.strokeStyle = '#e2e8f0';
                    g.beginPath(); g.moveTo(x, padT); g.lineTo(x, padB); g.stroke();
                    g.fillStyle = '#64748b';
                    g.textAlign = 'center'; g.textBaseline = 'top';
                    g.fillText(fmtNum(val), x, padB + 8);
                }
                const nCat = Math.max(1, cats.length), slotH = plotH / nCat;
                const zeroX = padL + ((0 - minV) / span) * plotW;
                cats.forEach((cat, ci) => {
                    const cy = padT + ci * slotH;
                    g.fillStyle = '#334155';
                    g.textAlign = 'right'; g.textBaseline = 'middle';
                    g.fillText(String(cat).slice(0, 16), padL - 12, cy + slotH / 2);
                    if (spec.stacked) {
                        let posAcc = 0, negAcc = 0;
                        const bh = Math.min(36, slotH * 0.65), by = cy + (slotH - bh) / 2;
                        spec.series.forEach((s, si) => {
                            const v = Number.isFinite(s.values[ci]) ? s.values[ci] : 0;
                            const start = v >= 0 ? posAcc : negAcc;
                            const x1 = padL + ((start - minV) / span) * plotW;
                            const x2 = padL + ((start + v - minV) / span) * plotW;
                            if (v >= 0) posAcc += v; else negAcc += v;
                            g.fillStyle = s.color || PALETTE[si % PALETTE.length];
                            g.fillRect(Math.min(x1, x2), by, Math.max(2, Math.abs(x2 - x1)), bh);
                        });
                    } else {
                        const ns = spec.series.length, grpH = slotH * 0.72, bh = Math.max(4, grpH / ns - 2);
                        spec.series.forEach((s, si) => {
                            const v = Number.isFinite(s.values[ci]) ? s.values[ci] : 0;
                            const x2 = padL + ((v - minV) / span) * plotW;
                            const by = cy + (slotH - grpH) / 2 + si * (grpH / ns);
                            g.fillStyle = s.color || PALETTE[si % PALETTE.length];
                            g.fillRect(Math.min(zeroX, x2), by, Math.max(2, Math.abs(x2 - zeroX)), bh);
                        });
                    }
                });
            } else {
                // Vertical Column / Line / Area / Scatter
                for (let t = 0; t <= ticks; t++) {
                    const val = minV + (span * t) / ticks;
                    const y = padB - (plotH * t) / ticks;
                    g.strokeStyle = t === 0 ? '#94a3b8' : '#e2e8f0';
                    g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + plotW, y); g.stroke();
                    g.fillStyle = '#64748b';
                    g.textAlign = 'right'; g.textBaseline = 'middle';
                    g.fillText(fmtNum(val), padL - 12, y);
                }
                const nCat = Math.max(1, cats.length), slotW = plotW / nCat;
                const stepLbl = Math.max(1, Math.ceil(nCat / 12));
                cats.forEach((cat, ci) => {
                    if (ci % stepLbl !== 0) return;
                    g.fillStyle = '#334155';
                    g.textAlign = 'center'; g.textBaseline = 'top';
                    g.fillText(String(cat).slice(0, 14), padL + ci * slotW + slotW / 2, padB + 10);
                });

                const zeroY = padB - ((0 - minV) / span) * plotH;
                if (spec.type === 'line' || spec.type === 'area' || spec.type === 'scatter') {
                    spec.series.forEach((s, si) => {
                        const col = s.color || PALETTE[si % PALETTE.length];
                        const pts = [];
                        for (let ci = 0; ci < nCat; ci++) {
                            const v = s.values[ci];
                            if (!Number.isFinite(v)) continue;
                            pts.push([padL + ci * slotW + slotW / 2, padB - ((v - minV) / span) * plotH]);
                        }
                        if (!pts.length) return;
                        if (spec.type === 'area' && pts.length > 1) {
                            g.beginPath();
                            g.moveTo(pts[0][0], zeroY);
                            pts.forEach(([x, y]) => g.lineTo(x, y));
                            g.lineTo(pts[pts.length - 1][0], zeroY);
                            g.closePath();
                            g.fillStyle = col + '2e';
                            g.fill();
                        }
                        if (spec.type !== 'scatter' && pts.length > 1) {
                            g.beginPath();
                            pts.forEach(([x, y], idx) => idx === 0 ? g.moveTo(x, y) : g.lineTo(x, y));
                            g.strokeStyle = col;
                            g.lineWidth = 4;
                            g.stroke();
                        }
                        pts.forEach(([x, y]) => {
                            g.beginPath();
                            g.arc(x, y, 5.5, 0, Math.PI * 2);
                            g.fillStyle = col;
                            g.fill();
                            g.strokeStyle = '#ffffff';
                            g.lineWidth = 2;
                            g.stroke();
                        });
                    });
                } else if (spec.stacked) {
                    const bw = Math.min(64, slotW * 0.62);
                    cats.forEach((_, ci) => {
                        let posAcc = 0, negAcc = 0;
                        const bx = padL + ci * slotW + (slotW - bw) / 2;
                        spec.series.forEach((s, si) => {
                            const v = Number.isFinite(s.values[ci]) ? s.values[ci] : 0;
                            const start = v >= 0 ? posAcc : negAcc;
                            const y1 = padB - ((start - minV) / span) * plotH;
                            const y2 = padB - ((start + v - minV) / span) * plotH;
                            if (v >= 0) posAcc += v; else negAcc += v;
                            g.fillStyle = s.color || PALETTE[si % PALETTE.length];
                            g.fillRect(bx, Math.min(y1, y2), bw, Math.max(2, Math.abs(y2 - y1)));
                        });
                    });
                } else {
                    const ns = spec.series.length, grpW = slotW * 0.72, bw = Math.max(6, Math.min(54, grpW / ns - 3));
                    cats.forEach((_, ci) => {
                        const startX = padL + ci * slotW + (slotW - (bw * ns + (ns - 1) * 3)) / 2;
                        spec.series.forEach((s, si) => {
                            const v = Number.isFinite(s.values[ci]) ? s.values[ci] : 0;
                            const y2 = padB - ((v - minV) / span) * plotH;
                            const bx = startX + si * (bw + 3);
                            g.fillStyle = s.color || PALETTE[si % PALETTE.length];
                            g.fillRect(bx, Math.min(zeroY, y2), bw, Math.max(2, Math.abs(y2 - zeroY)));
                        });
                    });
                }
            }
        }

        if (showLegend && spec.type !== 'pie' && spec.type !== 'doughnut') {
            g.font = '18px sans-serif';
            g.textBaseline = 'middle';
            const items = spec.series.slice(0, 6);
            const totalW = items.reduce((a, s) => a + Math.min(200, g.measureText(s.name || 'Series').width + 44), 0);
            let lx = Math.max(40, (W - totalW) / 2);
            const ly = H - 28;
            items.forEach((s, si) => {
                g.fillStyle = s.color || PALETTE[si % PALETTE.length];
                g.fillRect(lx, ly - 7, 16, 14);
                g.fillStyle = '#334155';
                g.textAlign = 'left';
                const lbl = String(s.name || `Series ${si + 1}`).slice(0, 22);
                g.fillText(lbl, lx + 22, ly);
                lx += Math.min(200, g.measureText(lbl).width + 44);
            });
        }

        const url = c.toDataURL('image/png');
        c.width = c.height = 0;
        if (!url || url.length < 64) return null;
        return { k: 'img', url, w: W, h: H };
    }

    function resolveFormulaRange(formula, wb) {
        if (!wb || !formula || !window.XLSX) return [];
        try {
            const m = /^(?:'([^']+)'|([^!]+))!(.+)$/.exec(formula.trim());
            const sheetName = m ? (m[1] || m[2]) : wb.SheetNames[0];
            const rangeRef = (m ? m[3] : formula).replace(/\$/g, '');
            const ws = wb.Sheets[sheetName];
            if (!ws) return [];
            const rng = XLSX.utils.decode_range(rangeRef);
            const out = [];
            for (let r = rng.s.r; r <= rng.e.r; r++) {
                for (let c = rng.s.c; c <= rng.e.c; c++) {
                    const cell = ws[XLSX.utils.encode_cell({ r, c })];
                    out.push(cell ? (cell.v !== undefined ? cell.v : cell.w) : '');
                }
            }
            return out;
        } catch {
            return [];
        }
    }

    function parseOoxmlChart(xmlStr, wb) {
        const doc = parseXml(xmlStr);
        const titleEl = firstLocal(doc, 'title');
        const title = titleEl ? byLocal(titleEl, 't').map(n => n.textContent).join('').trim() : '';

        const chartTypes = [
            ['barChart', 'bar'], ['bar3DChart', 'bar'],
            ['lineChart', 'line'], ['line3DChart', 'line'],
            ['areaChart', 'area'], ['area3DChart', 'area'],
            ['pieChart', 'pie'], ['pie3DChart', 'pie'],
            ['doughnutChart', 'doughnut'], ['scatterChart', 'scatter'], ['radarChart', 'radar']
        ];
        let typeEl = null, type = 'bar';
        for (const [tag, t] of chartTypes) {
            const el = firstLocal(doc, tag);
            if (el) { typeEl = el; type = t; break; }
        }
        if (!typeEl) return null;

        const dirEl = firstLocal(typeEl, 'barDir');
        const horizontal = type === 'bar' && dirEl && dirEl.getAttribute('val') === 'bar';
        const grpEl = firstLocal(typeEl, 'grouping');
        const stacked = !!(grpEl && /stacked/i.test(grpEl.getAttribute('val') || ''));

        let categories = [];
        const series = [];

        const readPts = (container, isNum) => {
            if (!container) return [];
            const pts = byLocal(container, 'pt');
            if (pts.length) {
                const arr = [];
                for (const pt of pts) {
                    const idx = +(pt.getAttribute('idx') || arr.length);
                    const vEl = firstLocal(pt, 'v');
                    const raw = vEl ? vEl.textContent : '';
                    arr[idx] = isNum ? parseFloat(raw) : raw;
                }
                return arr;
            }
            const fEl = firstLocal(container, 'f');
            if (fEl && wb) {
                const vals = resolveFormulaRange(fEl.textContent, wb);
                return isNum ? vals.map(v => parseFloat(v)) : vals.map(v => String(v ?? ''));
            }
            return [];
        };

        byLocal(typeEl, 'ser').forEach((ser, idx) => {
            const txEl = firstLocal(ser, 'tx');
            let name = '';
            if (txEl) {
                const vEl = firstLocal(txEl, 'v');
                name = vEl ? vEl.textContent.trim() : byLocal(txEl, 't').map(n => n.textContent).join('').trim();
                if (!name && wb) {
                    const fEl = firstLocal(txEl, 'f');
                    if (fEl) name = String(resolveFormulaRange(fEl.textContent, wb)[0] || '').trim();
                }
            }
            const clrEl = firstLocal(ser, 'srgbClr');
            const color = clrEl && /^[0-9a-f]{6}$/i.test(clrEl.getAttribute('val') || '') ? '#' + clrEl.getAttribute('val') : null;

            const catEl = firstLocal(ser, 'cat') || firstLocal(ser, 'xVal');
            const cats = readPts(catEl, false);
            if (cats.length > categories.length) categories = cats;

            const valEl = firstLocal(ser, 'val') || firstLocal(ser, 'yVal');
            const values = readPts(valEl, true);
            if (values.length) series.push({ name: name || `Series ${idx + 1}`, values, color });
        });

        return renderChartToImg({ title, type, horizontal, stacked, categories, series });
    }

    function parseOdfChart(xmlStr) {
        const doc = parseXml(xmlStr);
        const chartEl = firstLocal(doc, 'chart');
        if (!chartEl) return null;
        const cls = attrLocal(chartEl, 'class') || '';
        const type = cls.includes('line') ? 'line' : cls.includes('area') ? 'area' : cls.includes('circle') ? 'pie'
            : cls.includes('ring') ? 'doughnut' : cls.includes('scatter') ? 'scatter' : cls.includes('radar') ? 'radar' : 'bar';
        const titleEl = firstLocal(chartEl, 'title');
        const title = titleEl ? titleEl.textContent.trim() : '';

        const tbl = firstLocal(chartEl, 'table');
        if (!tbl) return null;
        const rows = [];
        for (const tr of byLocal(tbl, 'table-row')) {
            const r = [];
            for (const tc of byLocal(tr, 'table-cell')) r.push(tc.textContent.trim());
            if (r.some(Boolean)) rows.push(r);
        }
        if (rows.length < 2) return null;
        const headers = rows[0].slice(1);
        const categories = rows.slice(1).map(r => r[0] || '');
        const series = headers.map((name, si) => ({
            name: name || `Series ${si + 1}`,
            values: rows.slice(1).map(r => parseFloat(r[si + 1]))
        }));
        return renderChartToImg({ title, type, horizontal: false, stacked: false, categories, series });
    }

    // ---------- parsers: file -> blocks ({k:'h'|'p'|'m'|'tbl'|'img'|'pb', ...}) ----------
    const txtBlocks = t => t.replace(/\r/g, '').split(/\n{2,}/).map(p => ({ k: 'p', t: p.replace(/^\n+|\n+$/g, '') }));

    function mdBlocks(text) {
        const out = []; let cur = [], code = null;
        const flush = () => { if (cur.length) { out.push({ k: 'p', t: cur.join('\n') }); cur = []; } };
        const clean = s => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)/g, '').replace(/^\s*[-*+]\s+/, '• ').replace(/^\s*>\s?/, '');
        for (const line of text.replace(/\r/g, '').split('\n')) {
            if (/^\s*```/.test(line)) { if (code) { out.push({ k: 'm', t: code.join('\n') }); code = null; } else { flush(); code = []; } continue; }
            if (code) { code.push(line); continue; }
            const h = /^(#{1,6})\s+(.*)$/.exec(line);
            if (h) { flush(); out.push({ k: 'h', t: clean(h[2]), l: h[1].length }); continue; }
            if (!line.trim()) { flush(); continue; }
            cur.push(clean(line));
        }
        if (code) out.push({ k: 'm', t: code.join('\n') });
        flush();
        return out;
    }

    // Embedded <image> references inside an SVG (typical EPUB cover pages) become data: URLs, so they still draw once serialised.
    async function inlineSvgImages(svg, dataOf) {
        if (!dataOf) return;
        for (const im of svg.querySelectorAll('image')) {
            const href = im.getAttribute('href') || im.getAttribute('xlink:href');
            if (!href || href.startsWith('data:')) continue;
            const u = await dataOf(href);
            if (u) { im.setAttribute('href', u); im.removeAttribute('xlink:href'); }
        }
    }

    // opts: { rules: CSS rules from the book's stylesheets, img(src) -> image block, data(src) -> data URL }
    async function htmlBlocks(src, opts = {}) {
        const d = new DOMParser().parseFromString(src, 'text/html');
        const local = [...d.querySelectorAll('style')].map(s => s.textContent).join('\n');
        const rules = (opts.rules || []).concat(parseCss(local));
        d.querySelectorAll('script,style,noscript,head').forEach(n => n.remove());

        // Which rules match which element (later rules win, as in the browser).
        const applied = new Map();
        for (const r of rules) {
            let list;
            try { list = d.querySelectorAll(r.sel); } catch { continue; }
            for (const el of list) { let a = applied.get(el); if (!a) applied.set(el, a = []); a.push(r.d); }
        }
        const styleOf = (el, parent) => {
            const s = { ...parent };
            let own = false;
            for (const dd of applied.get(el) || []) own = applyDecl(s, dd, parent.sz) || own;
            const inl = el.getAttribute && el.getAttribute('style');
            if (inl) own = applyDecl(s, parseDecl(inl), parent.sz) || own;
            if (el.tagName === 'B' || el.tagName === 'STRONG') s.b = true;
            if (el.tagName === 'I' || el.tagName === 'EM') s.i = true;
            s.own = own;
            return s;
        };

        const out = [];
        let run = new Runs(), align = '';
        const flush = () => {
            const t = run.t.replace(/[ \t\r\n]+/g, ' ').trim();
            if (t) out.push({ k: 'p', t, align, ...run.style() });
            run = new Runs();
        };
        const BLOCK = /^(P|DIV|LI|SECTION|ARTICLE|BLOCKQUOTE|HEADER|FOOTER|FORM|HR|BR|H[1-6]|FIGURE|FIGCAPTION|CAPTION|DL|DT|DD|UL|OL|NAV|ASIDE|MAIN)$/;

        const walk = async (n, st) => {
            for (const c of n.childNodes) {
                if (c.nodeType === 3) { run.add(c.nodeValue, st); continue; }
                if (c.nodeType !== 1) continue;
                const t = c.tagName, s = styleOf(c, st);
                if (/^H[1-6]$/.test(t)) {
                    flush();
                    const txt = c.textContent.replace(/\s+/g, ' ').trim();
                    if (txt) out.push({ k: 'h', t: txt, l: +t[1], align: s.align || '', c: s.c, f: s.f || undefined, sz: s.own ? s.sz : undefined });
                    continue;
                }
                if (t === 'PRE') { flush(); out.push({ k: 'm', t: c.textContent }); continue; }
                if (t === 'TABLE') {
                    flush();
                    const rows = [];
                    c.querySelectorAll('tr').forEach(tr => {
                        const row = [];
                        tr.querySelectorAll('th,td').forEach(td => row.push(td.textContent.replace(/\s+/g, ' ').trim()));
                        if (row.some(Boolean)) rows.push(row);
                    });
                    if (rows.length) out.push({ k: 'tbl', rows });
                    continue;
                }
                if (t === 'IMG') {
                    flush();
                    const url = c.getAttribute('src') || '';
                    let blk = null;
                    if (url.startsWith('data:image/')) { try { blk = await blobToImgBlock(await (await fetch(url)).blob()); } catch {} }
                    else if (opts.img && url) blk = await opts.img(url);
                    if (blk) out.push(blk);
                    continue;
                }
                if (t === 'SVG' || t === 'svg') {
                    flush();
                    try {
                        await inlineSvgImages(c, opts.data);
                        const blk = await blobToImgBlock(new Blob([new XMLSerializer().serializeToString(c)], { type: 'image/svg+xml' }));
                        if (blk) out.push(blk);
                    } catch {}
                    continue;
                }
                if (t === 'BR') { flush(); continue; }
                if (BLOCK.test(t)) {
                    flush();
                    const prev = align;
                    align = s.align || '';
                    if (t === 'LI') run.add('• ', s);
                    await walk(c, s);
                    flush();
                    align = prev;
                    continue;
                }
                await walk(c, s);      // inline element: keeps its formatting for the text inside
            }
        };
        await walk(d.body || d, {});
        flush();
        return out;
    }

    function rtfText(s) {
        let out = '', i = 0, depth = 0, skip = -1;
        const n = s.length;
        while (i < n) {
            const c = s[i];
            if (c === '{') {
                depth++; i++;
                if (skip < 0 && /^\\(\*|fonttbl|colortbl|stylesheet|info|pict|header|footer)/.test(s.slice(i, i + 14))) skip = depth;
                continue;
            }
            if (c === '}') { if (depth === skip) skip = -1; depth--; i++; continue; }
            if (c === '\\') {
                const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(s.slice(i, i + 32));
                if (m) {
                    i += m[0].length;
                    if (skip >= 0) continue;
                    if (m[1] === 'par' || m[1] === 'line') out += '\n';
                    else if (m[1] === 'tab') out += '\t';
                    else if (m[1] === 'u') { let cp = +m[2]; if (cp < 0) cp += 65536; out += String.fromCharCode(cp); i++; }
                    continue;
                }
                const h = /^\\'([0-9a-fA-F]{2})/.exec(s.slice(i, i + 4));
                if (h) { i += 4; if (skip < 0) out += String.fromCharCode(parseInt(h[1], 16)); continue; }
                i++; if (skip < 0 && i < n) out += s[i];
                i++; continue;
            }
            if (c !== '\r' && c !== '\n' && skip < 0) out += c;
            i++;
        }
        return out;
    }

    async function docx(file) {
        const z = await unzip(file);
        const xmlStr = await entry(z, 'word/document.xml');
        const rels = await readRels(z, 'word/_rels/document.xml.rels');
        const doc = parseXml(xmlStr);
        const body = firstLocal(doc, 'body') || doc.documentElement;
        const out = [];

        // Pictures and charts that sit inside a node (ignores Word's fallback copies).
        const inFallback = (el, root) => { for (let a = el.parentElement; a && a !== root; a = a.parentElement) if (localName(a) === 'Fallback') return true; return false; };
        async function mediaOf(node) {
            const media = [];
            for (const blip of byLocal(node, 'blip')) {
                const rid = attrLocal(blip, 'embed') || attrLocal(blip, 'link');
                const rel = rid && rels[rid];
                if (rel && !inFallback(blip, node)) { const img = await zipImageBlock(z, resolveZipPath('word/', rel.target)); if (img) media.push(img); }
            }
            for (const imgd of byLocal(node, 'imagedata')) {
                const rid = attrLocal(imgd, 'id');
                const rel = rid && rels[rid];
                if (rel && !inFallback(imgd, node)) { const img = await zipImageBlock(z, resolveZipPath('word/', rel.target)); if (img) media.push(img); }
            }
            for (const ch of byLocal(node, 'chart')) {
                const rid = attrLocal(ch, 'id');
                const rel = rid && rels[rid];
                if (rel) {
                    const cf = z.file(resolveZipPath('word/', rel.target));
                    if (cf) { const img = parseOoxmlChart(await cf.async('string')); if (img) media.push(img); }
                }
            }
            return media;
        }

        async function paragraphOut(p) {
            for (const br of byLocal(p, 'br')) if (attrLocal(br, 'type') === 'page') out.push({ k: 'pb' });
            const media = await mediaOf(p);
            const pPr = childLocal(p, 'pPr');
            const styleVal = attrLocal(childLocal(pPr, 'pStyle'), 'val');
            const jc = attrLocal(childLocal(pPr, 'jc'), 'val');
            const align = jc === 'center' ? 'center' : (jc === 'right' || jc === 'end') ? 'right' : '';
            const runs = paragraphRuns(p);
            let t = runs.t;
            if (childLocal(pPr, 'numPr') && t.trim()) t = '• ' + t;
            const hd = /^(Title|Subtitle|Heading(\d))$/i.exec(styleVal);
            if (t.trim() || !media.length) {
                if (hd) {
                    const st = runs.style();
                    out.push({ k: 'h', t, l: hd[2] ? +hd[2] : (styleVal.toLowerCase() === 'subtitle' ? 2 : 1), align, c: st.c, sz: st.sz, f: st.f });
                } else out.push({ k: 'p', t, align, ...runs.style() });
            }
            for (const m of media) out.push(m);
        }

        async function tableOut(tbl) {
            const rows = [], extra = [];
            for (const tr of tbl.children) {
                if (localName(tr) !== 'tr') continue;
                const row = [];
                for (const tc of tr.children) {
                    if (localName(tc) !== 'tc') continue;
                    row.push(byLocal(tc, 'p').map(p => paragraphRuns(p).t.trim()).filter(Boolean).join('\n'));
                    extra.push(...await mediaOf(tc));
                }
                if (row.length) rows.push(row);
            }
            if (rows.length) out.push({ k: 'tbl', rows });
            out.push(...extra);
        }

        const kids = [...body.children];
        for (let i = 0; i < kids.length; i++) {
            const child = kids[i], ln = localName(child);
            report(i, kids.length);
            if (i % 40 === 39) await tick();
            if (ln === 'p') await paragraphOut(child);
            else if (ln === 'tbl') await tableOut(child);
            else if (ln === 'sdt') { for (const p of byLocal(child, 'p')) await paragraphOut(p); }
        }
        const sect = kids.filter(c => localName(c) === 'sectPr').pop() || null;
        out.hf = await headerFooter(z, rels, sect);
        return out;
    }

    async function pptx(file) {
        const z = await unzip(file), out = [];
        const names = Object.keys(z.files)
            .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
            .sort((a, b) => parseInt(a.replace(/\D/g, '')) - parseInt(b.replace(/\D/g, '')));
        if (!names.length) throw DE('DOC');

        for (let i = 0; i < names.length; i++) {
            const sPath = names[i];
            const sFile = sPath.split('/').pop();
            const rels = await readRels(z, `ppt/slides/_rels/${sFile}.rels`);
            const doc = parseXml(await z.file(sPath).async('string'));
            if (i) out.push({ k: 'pb' });
            out.push({ k: 'h', t: `Slide ${i + 1}`, l: 2 });

            for (const sp of byLocal(doc, 'sp')) {
                const isTitle = /title|ctrTitle/i.test(attrLocal(firstLocal(sp, 'ph'), 'type') || '');
                const paras = byLocal(sp, 'p').map(p => {
                    const txt = byLocal(p, 't').map(t => t.textContent).join('').trim();
                    const hasBul = !!(firstLocal(p, 'buChar') || firstLocal(p, 'buAutoNum'));
                    return txt ? (hasBul && !isTitle ? '• ' + txt : txt) : '';
                }).filter(Boolean);
                if (paras.length) {
                    if (isTitle) out.push({ k: 'h', t: paras.join(' '), l: 3 });
                    else paras.forEach(t => out.push({ k: 'p', t }));
                }
            }

            for (const tbl of byLocal(doc, 'tbl')) {
                const rows = [];
                for (const tr of byLocal(tbl, 'tr')) {
                    const row = [];
                    for (const tc of byLocal(tr, 'tc')) {
                        row.push(byLocal(tc, 't').map(t => t.textContent).join(' ').replace(/\s+/g, ' ').trim());
                    }
                    if (row.some(Boolean)) rows.push(row);
                }
                if (rows.length) out.push({ k: 'tbl', rows });
            }

            for (const blip of byLocal(doc, 'blip')) {
                const rid = attrLocal(blip, 'embed');
                const rel = rid && rels[rid];
                if (rel) {
                    const img = await zipImageBlock(z, resolveZipPath('ppt/slides/', rel.target));
                    if (img) out.push(img);
                }
            }

            for (const ch of byLocal(doc, 'chart')) {
                const rid = attrLocal(ch, 'id');
                const rel = rid && rels[rid];
                if (rel) {
                    const cp = resolveZipPath('ppt/slides/', rel.target);
                    const cf = z.file(cp);
                    if (cf) {
                        const img = parseOoxmlChart(await cf.async('string'));
                        if (img) out.push(img);
                    }
                }
            }
        }
        return out;
    }

    async function odf(file) {
        const z = await unzip(file);
        const doc = parseXml(await entry(z, 'content.xml'));
        const out = [];
        let pages = 0;

        async function walk(node) {
            for (const e of node.children) {
                const n = e.nodeName;
                if (n === 'draw:page') {
                    if (pages++) out.push({ k: 'pb' });
                    await walk(e);
                } else if (n === 'text:h') {
                    out.push({ k: 'h', t: e.textContent, l: +(e.getAttribute('text:outline-level') || 2) });
                } else if (n === 'text:p') {
                    const prefix = e.parentNode && e.parentNode.nodeName === 'text:list-item' ? '• ' : '';
                    out.push({ k: 'p', t: prefix + e.textContent });
                    for (const imgEl of byLocal(e, 'image')) {
                        const href = attrLocal(imgEl, 'href');
                        if (href) {
                            const img = await zipImageBlock(z, href.replace(/^\.\//, ''));
                            if (img) out.push(img);
                        }
                    }
                } else if (n === 'table:table') {
                    const rows = [];
                    for (const tr of byLocal(e, 'table-row')) {
                        const row = [];
                        for (const tc of byLocal(tr, 'table-cell')) row.push(tc.textContent.replace(/\s+/g, ' ').trim());
                        if (row.some(Boolean)) rows.push(row);
                    }
                    if (rows.length) out.push({ k: 'tbl', rows });
                } else if (n === 'draw:image') {
                    const href = attrLocal(e, 'href');
                    if (href) {
                        const img = await zipImageBlock(z, href.replace(/^\.\//, ''));
                        if (img) out.push(img);
                    }
                } else if (n === 'draw:object') {
                    const href = (attrLocal(e, 'href') || '').replace(/^\.\//, '').replace(/\/$/, '');
                    if (href) {
                        const objFile = z.file(`${href}/content.xml`);
                        if (objFile) {
                            const chartImg = parseOdfChart(await objFile.async('string'));
                            if (chartImg) out.push(chartImg);
                        }
                    }
                } else {
                    await walk(e);
                }
            }
        }
        await walk(firstLocal(doc, 'body') || doc.documentElement);
        return out;
    }

    async function epub(file) {
        const z = await unzip(file);
        const cm = /full-path="([^"]+)"/.exec(await entry(z, 'META-INF/container.xml'));
        if (!cm) throw DE('DOC');
        const opfPath = cm[1];
        const opf = await entry(z, opfPath);
        const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const man = {}, cssFiles = [];
        for (const m of opf.matchAll(/<item\s[^>]*>/g)) {
            const id = /\sid="([^"]+)"/.exec(m[0]), hr = /\shref="([^"]+)"/.exec(m[0]), mt = /media-type="([^"]+)"/.exec(m[0]);
            if (id && hr) { man[id[1]] = hr[1]; if (mt && mt[1] === 'text/css') cssFiles.push(hr[1]); }
        }
        // The book's stylesheets: fonts, alignment, weight, italics, sizes and colours come from here.
        const rules = [];
        for (const h of cssFiles) {
            const f = z.file(decodeURIComponent(resolveZipPath(base, h)));
            if (f) rules.push(...parseCss(await f.async('string')));
        }
        const refs = [...opf.matchAll(/<itemref\s[^>]*idref="([^"]+)"/g)];
        const out = [];
        for (let i = 0; i < refs.length; i++) {
            report(i, refs.length);
            const relHref = man[refs[i][1]];
            const chapterPath = relHref && decodeURIComponent(resolveZipPath(base, relHref));
            const f = chapterPath && z.file(chapterPath);
            if (!f) continue;
            const chapDir = chapterPath.includes('/') ? chapterPath.slice(0, chapterPath.lastIndexOf('/') + 1) : '';
            if (out.length) out.push({ k: 'pb' });
            out.push(...await htmlBlocks(await f.async('string'), {
                rules,
                img: s => zipImageBlock(z, decodeURIComponent(resolveZipPath(chapDir, s))),
                data: s => dataUrlOf(z, decodeURIComponent(resolveZipPath(chapDir, s)))
            }));
        }
        return out;
    }

    function parseCsv(t, delim) {
        const rows = []; let row = [], cell = '', q = false;
        for (let i = 0; i < t.length; i++) {
            const c = t[i];
            if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
            else if (c === '"') q = true;
            else if (c === delim) { row.push(cell); cell = ''; }
            else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cell); cell = ''; rows.push(row); row = []; }
            else cell += c;
        }
        if (cell || row.length) { row.push(cell); rows.push(row); }
        return rows;
    }

    function tableBlocks(rows, title) {
        rows = rows.filter(r => r.some(c => String(c ?? '').trim() !== ''));
        const out = [];
        if (title) out.push({ k: 'h', t: title, l: 2 });
        if (!rows.length) return out;
        const cols = Math.max(...rows.map(r => r.length));
        const clean = rows.map(r => Array.from({ length: cols }, (_, i) => String(r[i] ?? '').replace(/\s+/g, ' ').trim()));
        out.push({ k: 'tbl', rows: clean, cols });
        return out;
    }

    async function sheets(file, ext) {
        await need('XLSX');
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        const out = [];

        // Extract charts and images per sheet from XLSX/XLSM zip structure if available
        const sheetMedia = {};
        if (['xlsx', 'xlsm'].includes(ext)) {
            try {
                const z = await unzip(file);
                const wbRels = await readRels(z, 'xl/_rels/workbook.xml.rels');
                const wbXml = z.file('xl/workbook.xml');
                if (wbXml) {
                    const wbDoc = parseXml(await wbXml.async('string'));
                    for (const sh of byLocal(wbDoc, 'sheet')) {
                        const sName = sh.getAttribute('name');
                        const rid = attrLocal(sh, 'id');
                        const sRel = rid && wbRels[rid];
                        if (!sName || !sRel) continue;
                        const sPath = resolveZipPath('xl/', sRel.target);
                        const sFile = sPath.split('/').pop();
                        const sDir = sPath.slice(0, sPath.lastIndexOf('/') + 1);
                        const sRels = await readRels(z, `${sDir}_rels/${sFile}.rels`);
                        const media = [];
                        for (const rel of Object.values(sRels)) {
                            if (!/drawing/i.test(rel.type) && !/drawing/i.test(rel.target)) continue;
                            const dPath = resolveZipPath(sDir, rel.target);
                            const dFile = dPath.split('/').pop();
                            const dDir = dPath.slice(0, dPath.lastIndexOf('/') + 1);
                            const dRels = await readRels(z, `${dDir}_rels/${dFile}.rels`);
                            for (const dr of Object.values(dRels)) {
                                const targetPath = resolveZipPath(dDir, dr.target);
                                if (/chart/i.test(dr.type) || /charts\/chart/i.test(targetPath)) {
                                    const cf = z.file(targetPath);
                                    if (cf) {
                                        const img = parseOoxmlChart(await cf.async('string'), wb);
                                        if (img) media.push(img);
                                    }
                                } else if (/image/i.test(dr.type) || /media\//i.test(targetPath)) {
                                    const img = await zipImageBlock(z, targetPath);
                                    if (img) media.push(img);
                                }
                            }
                        }
                        if (media.length) sheetMedia[sName] = media;
                    }
                }
            } catch {}
        }

        wb.SheetNames.forEach((n, i) => {
            if (i) out.push({ k: 'pb' });
            const rows = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '' });
            out.push(...tableBlocks(rows, n));
            if (sheetMedia[n]) out.push(...sheetMedia[n]);
        });
        return out;
    }

    async function toBlocks(file, ext, onProgress) {
        let blocks;
        progress = onProgress || null;
        try {
            const text = () => file.text().then(t => t.replace(/^\uFEFF/, ''));
            if (ext === 'txt') blocks = txtBlocks(await text());
            else if (ext === 'md') blocks = mdBlocks(await text());
            else if (ext === 'html' || ext === 'htm') blocks = await htmlBlocks(await text());
            else if (ext === 'rtf') blocks = txtBlocks(rtfText(await text()));
            else if (ext === 'docx' || ext === 'docm') blocks = await docx(file);
            else if (ext === 'pptx' || ext === 'pptm' || ext === 'ppsx') blocks = await pptx(file);
            else if (ext === 'odt' || ext === 'ott' || ext === 'odp') blocks = await odf(file);
            else if (ext === 'epub') blocks = await epub(file);
            else if (ext === 'csv' || ext === 'tsv') {
                const t = await text(), first = t.split('\n', 1)[0];
                const d = ext === 'tsv' ? '\t' : ((first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',');
                blocks = tableBlocks(parseCsv(t, d));
            }
            else if (SHEET.includes(ext)) blocks = await sheets(file, ext);
            else if (ext === 'json') {
                const t = await text();
                try { blocks = [{ k: 'm', t: JSON.stringify(JSON.parse(t), null, 2) }]; } catch { blocks = [{ k: 'm', t }]; }
            }
            else blocks = [{ k: 'm', t: await text() }];
        } catch (err) {
            throw Object.assign(err.code ? err : DE('DOC'), { file: file.name });
        } finally {
            progress = null;
        }
        const hf = blocks.hf || null;
        blocks = tidy(blocks);
        if (!blocks.length) throw DE('DOC', { file: file.name });
        blocks.hf = hf;
        const textSize = blocks.reduce((n, b) => n + (b.t ? b.t.length : b.rows ? b.rows.reduce((a, r) => a + r.join('').length, 0) : 0), 0);
        if (textSize > MAX_CHARS) throw DE('BIG', { file: file.name });
        return blocks;
    }

    // ---------- layout: blocks -> PDF pages ----------
    const SIZES = { a4: [595.28, 841.89], a3: [841.89, 1190.55], a5: [419.53, 595.28], letter: [612, 792] };
    const LATIN = /^[\t\n\x01\x20-\x7E\xA0-\xFF\u2018\u2019\u201C\u201D\u2013\u2014\u2022\u2026\u20AC\u2122]*$/;
    const M = 48;   // page margin, pt

    // Font, size, weight, italics and ink for a block. The document's own values win; the defaults match before.
    function spec(b) {
        const bold = b.k === 'h' || !!b.b, ital = !!b.i;
        const st = bold && ital ? 'bolditalic' : bold ? 'bold' : ital ? 'italic' : 'normal';
        if (b.k === 'm') return { f: 'courier', st: bold ? 'bold' : 'normal', s: 9, lh: 1.25, gap: 6, c: b.c || null };
        const base = b.k === 'h' ? ([19, 16, 14, 13, 12, 11][(b.l || 3) - 1] || 12) : 11;
        const f = b.f === 'serif' ? 'times' : b.f === 'mono' ? 'courier' : 'helvetica';
        return { f, st, s: Math.min(40, Math.max(5, b.sz || base)), lh: b.k === 'h' ? 1.3 : 1.4, gap: b.k === 'h' ? 6 : 7, c: b.c || null };
    }
    const rgbOf = hex => hex ? [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)] : [17, 24, 39];
    const inkCss = hex => hex || '#111827';

    function colWidths(rows, UW) {
        const cols = Math.max(...rows.map(r => r.length));
        const weights = Array(cols).fill(4);
        rows.slice(0, 40).forEach(r => r.forEach((c, i) => {
            weights[i] = Math.min(36, Math.max(weights[i], String(c || '').length));
        }));
        const sum = weights.reduce((a, b) => a + b, 0) || cols;
        return weights.map(w => (w / sum) * UW);
    }

    // Header and footer of one page. put(text, x, y, align) draws in points. Tabs in a header line put the
    // first part on the left and the last part on the right, the way Word's default header tabs do.
    function chrome(hf, no, pw, ph, put) {
        if (!hf) return;
        const seg = s => s.replace(PAGE_RE, String(no));
        const line = (ln, y) => {
            const segs = ln.segs.map(seg);
            if (segs.length > 1) {
                if (segs[0].trim()) put(segs[0].trim(), M, y, 'left');
                if (segs.length > 2 && segs[1].trim()) put(segs[1].trim(), pw / 2, y, 'center');
                if (segs[segs.length - 1].trim()) put(segs[segs.length - 1].trim(), pw - M, y, 'right');
            } else if (segs[0].trim()) {
                const al = ln.align === 'center' ? 'center' : ln.align === 'right' ? 'right' : 'left';
                put(segs[0].trim(), al === 'center' ? pw / 2 : al === 'right' ? pw - M : M, y, al);
            }
        };
        hf.header.forEach((ln, i) => line(ln, 30 + i * 11));
        hf.footer.forEach((ln, i) => line(ln, ph - 26 - (hf.footer.length - 1 - i) * 11));
    }
    function chromeVector(d, P, pw, ph) {
        if (!P.hf) return;
        d.setFont('helvetica', 'normal'); d.setFontSize(8.5); d.setTextColor(107, 114, 128);
        chrome(P.hf, P.pages, pw, ph, (t, x, y, al) => d.text(t, x, y, { align: al }));
    }

    // Latin text + vector tables + embedded images/charts
    function vector(blocks, np, fmt, o, pw, ph, P) {
        const UW = pw - 2 * M, pad = 4;
        let d = np(fmt, o), y = M;
        const brk = () => { d = np(fmt, o); y = M; };
        const txt = s => String(s || '').replace(PAGE_RE, String(P.pages));

        for (const b of blocks) {
            if (b.k === 'pb') { if (y > M) brk(); continue; }
            if (b.k === 'img') {
                const maxH = (ph - 2 * M) * 0.72;
                const scale = Math.min(UW / b.w, maxH / b.h, 1);
                const w = b.w * scale, h = b.h * scale;
                if (y > M && y + h > ph - M) brk();
                d.addImage(b.url, b.url.startsWith('data:image/png') ? 'PNG' : 'JPEG', M + (UW - w) / 2, y, w, h, undefined, 'FAST');
                y += h + 10;
                continue;
            }
            if (b.k === 'tbl' && b.rows && b.rows.length) {
                const widths = colWidths(b.rows, UW);
                const fontSize = widths.length > 7 ? 7.5 : widths.length > 5 ? 8.5 : 9.5;
                const lh = fontSize * 1.25;
                const measure = (row, ri) => {
                    d.setFont('helvetica', ri === 0 ? 'bold' : 'normal'); d.setFontSize(fontSize);
                    const cells = widths.map((cw, ci) => { const s = txt(row[ci]); return s ? d.splitTextToSize(s, Math.max(10, cw - pad * 2)) : ['']; });
                    return { cells, rh: Math.max(1, ...cells.map(l => l.length)) * lh + pad * 2 };
                };
                const paint = (ri, rh, cells) => {
                    let cx = M;
                    cells.forEach((lines, ci) => {
                        const cw = widths[ci];
                        if (ri === 0) { d.setFillColor(238, 242, 247); d.rect(cx, y, cw, rh, 'FD'); }
                        else { d.setDrawColor(203, 213, 225); d.rect(cx, y, cw, rh, 'S'); }
                        d.setFont('helvetica', ri === 0 ? 'bold' : 'normal'); d.setFontSize(fontSize); d.setTextColor(17, 24, 39);
                        lines.forEach((ln, li) => { if (ln) d.text(ln, cx + pad, y + pad + fontSize * 0.85 + li * lh); });
                        cx += cw;
                    });
                    y += rh;
                };
                b.rows.forEach((row, ri) => {
                    let m = measure(row, ri);
                    if (y + m.rh > ph - M) {
                        brk();
                        if (ri > 0) { const h = measure(b.rows[0], 0); paint(0, h.rh, h.cells); }   // repeat the header row on each page
                        m = measure(row, ri);
                    }
                    paint(ri, m.rh, m.cells);
                });
                y += 10;
                continue;
            }

            const sp = spec(b), lh = sp.s * sp.lh;
            const ink = () => { d.setFont(sp.f, sp.st); d.setFontSize(sp.s); const [r, g, bl] = rgbOf(sp.c); d.setTextColor(r, g, bl); };
            ink();
            if (b.k === 'h' && y > M && y + lh * 3 > ph - M) brk();
            for (const para of txt(b.t).replace(/\t/g, '    ').replace(/\r/g, '').split('\n')) {
                const lines = para === '' ? [''] : d.splitTextToSize(para, UW);
                for (const ln of lines) {
                    if (y + lh > ph - M) { brk(); ink(); }
                    if (ln) {
                        let x = M;
                        if (b.align === 'center') x = M + Math.max(0, (UW - d.getTextWidth(ln)) / 2);
                        else if (b.align === 'right') x = M + Math.max(0, UW - d.getTextWidth(ln));
                        d.text(ln, x, y + sp.s * 0.85);
                    }
                    y += lh;
                }
            }
            y += sp.gap;
        }
    }

    // Any other script (Hindi, Bengali, Tamil, Arabic, CJK...): draw with device fonts + tables + images/charts
    async function raster(blocks, np, fmt, o, pw, ph, P) {
        const S = 2, W = Math.round(pw * S), H = Math.round(ph * S), UW = (pw - 2 * M) * S;
        let c, g, y;
        const fresh = () => {
            c = document.createElement('canvas'); c.width = W; c.height = H;
            g = c.getContext('2d'); if (!g) throw DE('MEM');
            g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
            g.textBaseline = 'alphabetic';
            chrome(P.hf, P.pages + 1, pw, ph, (t, x, yy, al) => {
                g.font = `${8.5 * S}px sans-serif`; g.fillStyle = '#6b7280'; g.textAlign = al;
                g.fillText(t, x * S, yy * S);
            });
            g.textAlign = 'left'; g.fillStyle = '#111827';
            y = M * S;
        };
        const done = () => {
            const url = c.toDataURL('image/jpeg', 0.88);
            if (url.length < 64) throw DE('MEM');
            np(fmt, o).addImage(url, 'JPEG', 0, 0, pw, ph, undefined, 'FAST');
            c.width = 0;
        };
        const wrap = (text, maxW) => {
            const lines = [];
            for (const para of String(text || '').split('\n')) {
                if (!para.trim()) { lines.push(''); continue; }
                let cur = '';
                for (const w of para.split(/(\s+)/)) {
                    if (!cur || g.measureText(cur + w).width <= maxW) cur += w;
                    else { lines.push(cur.trimEnd()); cur = w.trimStart(); }
                    if (g.measureText(cur).width > maxW) {
                        let part = '';
                        for (const ch of [...cur]) { if (g.measureText(part + ch).width > maxW) { lines.push(part); part = ch; } else part += ch; }
                        cur = part;
                    }
                }
                lines.push(cur);
            }
            return lines;
        };
        const loadImg = url => new Promise((res, rej) => { const img = new Image(); img.onload = () => res(img); img.onerror = rej; img.src = url; });
        const cur = () => String(P.pages + 1);

        fresh();
        for (const b of blocks) {
            if (b.k === 'pb') { if (y > M * S) { done(); fresh(); } continue; }
            if (b.k === 'img') {
                const maxH = (ph - 2 * M) * S * 0.72;
                const scale = Math.min(UW / b.w, maxH / b.h, S);
                const w = b.w * scale, h = b.h * scale;
                if (y > M * S && y + h > H - M * S) { done(); fresh(); }
                try { const im = await loadImg(b.url); g.drawImage(im, M * S + (UW - w) / 2, y, w, h); y += h + 10 * S; } catch {}
                await tick();
                continue;
            }
            if (b.k === 'tbl' && b.rows && b.rows.length) {
                const widths = colWidths(b.rows, UW);
                const px = (widths.length > 7 ? 7.5 : widths.length > 5 ? 8.5 : 9.5) * S;
                const lh = px * 1.25, pad = 4 * S;
                const cellFont = ri => { g.font = `${ri === 0 ? 'bold ' : ''}${px}px sans-serif`; g.fillStyle = '#111827'; };
                const paint = (row, ri) => {
                    cellFont(ri);
                    const cells = widths.map((cw, ci) => wrap(String(row[ci] ?? '').replace(PAGE_RE, cur()), Math.max(10 * S, cw - pad * 2)));
                    const rh = Math.max(1, ...cells.map(l => l.length)) * lh + pad * 2;
                    let cx = M * S;
                    cells.forEach((lines, ci) => {
                        const cw = widths[ci];
                        if (ri === 0) { g.fillStyle = '#eef2f7'; g.fillRect(cx, y, cw, rh); }
                        g.strokeStyle = '#cbd5e1'; g.lineWidth = 1; g.strokeRect(cx, y, cw, rh);
                        cellFont(ri);
                        lines.forEach((ln, li) => { if (ln) g.fillText(ln, cx + pad, y + pad + px * 0.85 + li * lh); });
                        cx += cw;
                    });
                    y += rh;
                };
                b.rows.forEach((row, ri) => {
                    cellFont(ri);
                    const probe = widths.map((cw, ci) => wrap(String(row[ci] ?? ''), Math.max(10 * S, cw - pad * 2)).length);
                    const rh = Math.max(1, ...probe) * lh + pad * 2;
                    if (y + rh > H - M * S) { done(); fresh(); if (ri > 0) paint(b.rows[0], 0); }
                    paint(row, ri);
                });
                y += 10 * S;
                await tick();
                continue;
            }

            const sp = spec(b), px = sp.s * S, lh = px * sp.lh;
            const fam = sp.f === 'times' ? '"Times New Roman", Times, serif' : sp.f === 'courier' ? '"Courier New", monospace' : 'sans-serif';
            const font = () => {
                g.font = `${sp.st.includes('italic') ? 'italic ' : ''}${sp.st.includes('bold') ? 'bold ' : ''}${px}px ${fam}`;
                g.fillStyle = inkCss(sp.c);
            };
            font();
            const lines = wrap(String(b.t || '').replace(PAGE_RE, cur()).replace(/\t/g, '    ').replace(/\r/g, ''), UW);
            for (const ln of lines) {
                if (y + lh > H - M * S) { done(); fresh(); font(); }
                if (ln) {
                    const tw = g.measureText(ln).width;
                    const x = b.align === 'center' ? M * S + (UW - tw) / 2 : b.align === 'right' ? M * S + (UW - tw) : M * S;
                    g.fillText(ln, x, y + px * 0.85);
                }
                y += lh;
            }
            y += sp.gap * S;
            await tick();
        }
        done();
    }

    function blockIsLatin(b) {
        if (b.k === 'img' || b.k === 'pb') return true;
        if (b.k === 'tbl') return b.rows.every(r => r.every(c => !c || LATIN.test(c)));
        return !b.t || LATIN.test(b.t);
    }

    async function render(blocks, { newPage, pageOpt }) {
        const fmt = SIZES[pageOpt.fmt] ? pageOpt.fmt : 'a4';
        const wideTbl = blocks.some(b => b.k === 'tbl' && b.rows && b.rows[0] && b.rows[0].length >= 6);
        const o = pageOpt.o === 'l' ? 'l' : (pageOpt.o === 'auto' || pageOpt.fmt === 'fit') && wideTbl ? 'l' : 'p';
        let [pw, ph] = SIZES[fmt];
        if (o === 'l') [pw, ph] = [ph, pw];
        const hf = blocks.hf && (blocks.hf.header.length || blocks.hf.footer.length) ? blocks.hf : null;
        // Built-in PDF fonts only cover Latin text, so a non-Latin header also forces the raster path.
        const hfLatin = !hf || [...hf.header, ...hf.footer].every(l => l.segs.every(s => LATIN.test(s)));
        const P = { pages: 0, hf };
        if (blocks.every(blockIsLatin) && hfLatin) {
            vector(blocks, (f, orient) => { const d = newPage(f, orient); P.pages++; chromeVector(d, P, pw, ph); return d; }, fmt, o, pw, ph, P);
        } else {
            await raster(blocks, (f, orient) => { P.pages++; return newPage(f, orient); }, fmt, o, pw, ph, P);
        }
    }
    window.DocConv = { DOC_EXTS, IMG_EXTS: IMG, classify, group, unsupportedMsg, toBlocks, render, XLSX_URL };
})();
