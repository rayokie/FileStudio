'use strict';
// Document support for "To PDF": converts text, Office (DOCX/PPTX/XLSX), OpenDocument (ODT/ODP/ODS),
// EPUB, HTML, RTF, CSV and code files into PDF pages — preserving text, tables, images, and charts.
(() => {
    const IMG = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'tif', 'svg', 'heic', 'heif'];
    const CODE = ['css', 'js', 'json', 'py', 'java', 'c', 'cpp', 'php', 'sql', 'xml', 'tex', 'log', 'srt', 'vtt', 'eml', 'mbox', 'vcf', 'ics'];
    const TEXT = ['txt', 'md', 'rtf', 'html', 'htm'];
    const ZIPD = ['docx', 'docm', 'odt', 'ott', 'pptx', 'pptm', 'ppsx', 'odp', 'epub'];
    const SHEET = ['csv', 'tsv', 'xlsx', 'xlsm', 'xls', 'ods', 'numbers'];
    const LEGACY = ['doc', 'ppt', 'pps', 'psd', 'dxf'];   // handled by the lazily loaded engines.js
    const DOC_EXTS = [...TEXT, ...ZIPD, ...SHEET, ...CODE, ...LEGACY];
    const NO = ['key', 'pages', 'indd', 'ai', 'eps', 'cdr', 'xcf', 'dwg', 'djvu', 'xps', 'ps', 'raw', 'msg',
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
        return `Skipped ${n} file${n > 1 ? 's' : ''} (${list}${pdf ? ', PDF' : ''}). FileStudio doesn't have a converter for these yet (it only offers conversions it can really do). Export them as PDF, DOCX or JPG from the original app first.`;
    }

    // ---------- helpers ----------
    const unent = s => String(s || '').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

    async function need(name) {
        try { if (window.loadLib) await window.loadLib(name); } catch { throw DE('LIB'); }
        if (!window[name]) throw DE('LIB');
    }
    async function unzip(file) {
        await need('JSZip');
        const z = await JSZip.loadAsync(file);
        // Decompression-bomb guard: refuse archives that would expand to an unreasonable size.
        let n = 0, total = 0, packed = 0;
        for (const k in z.files) {
            const dd = z.files[k]._data || {};
            n++; total += dd.uncompressedSize || 0; packed += dd.compressedSize || 0;
            if (n > 20000 || (dd.uncompressedSize || 0) > 400e6 || total > 800e6) throw DE('BOMB');
        }
        if (total > 100e6 && packed > 0 && total / packed > 300) throw DE('BOMB');
        return z;
    }
    // Loads the specialised engines (legacy DOC/PPT, PSD, DXF) only when one of those files is added.
    let enginesLoad = null;
    function engines() {
        if (window.FSEngines) return Promise.resolve(window.FSEngines);
        return enginesLoad || (enginesLoad = new Promise((res, rej) => {
            const s = document.createElement('script');
            s.src = 'js/engines.js'; s.async = true;
            s.onload = () => window.FSEngines ? res(window.FSEngines) : (enginesLoad = null, rej(DE('LIB')));
            s.onerror = () => { enginesLoad = null; s.remove(); rej(DE('LIB')); };
            document.head.appendChild(s);
        }));
    }
    let slideLoad = null;
    function slideRenderer() {
        if (window.FSSlideRenderer) return Promise.resolve(window.FSSlideRenderer);
        return slideLoad || (slideLoad = new Promise((res, rej) => {
            const s = document.createElement('script');
            s.src = 'js/slide-renderer.js'; s.async = true;
            s.onload = () => window.FSSlideRenderer ? res(window.FSSlideRenderer) : (slideLoad = null, rej(DE('LIB')));
            s.onerror = () => { slideLoad = null; s.remove(); rej(DE('LIB')); };
            document.head.appendChild(s);
        }));
    }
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

    async function zipImageBlock(z, path) {
        if (!path) return null;
        const f = z.file(path);
        if (!f) return null;
        const ext = path.split('.').pop().toLowerCase();
        if (['emf', 'wmf'].includes(ext)) return null;
        const mime = ext === 'png' ? 'image/png' : ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const u8 = await f.async('uint8array');
        return blobToImgBlock(new Blob([u8], { type: mime }));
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

    function parseCssRules(doc) {
        const rules = {};
        const styleEls = doc.querySelectorAll('style');
        for (const st of styleEls) {
            const css = (st.textContent || '').replace(/\/\*[\s\S]*?\*\//g, '');
            for (const m of css.matchAll(/([^{@}]+)\{([^}]+)\}/g)) {
                const sels = m[1].split(',').map(s => s.trim()).filter(Boolean);
                const decls = {};
                for (const part of m[2].split(';')) {
                    const idx = part.indexOf(':');
                    if (idx < 0) continue;
                    const k = part.slice(0, idx).trim().toLowerCase();
                    const v = part.slice(idx + 1).replace(/!important/i, '').trim();
                    if (k && v) decls[k] = v;
                }
                for (const sel of sels) {
                    if (/^(\.[a-zA-Z0-9_-]+|[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z0-9_-]+)?)$/.test(sel)) {
                        rules[sel.toLowerCase()] = Object.assign(rules[sel.toLowerCase()] || {}, decls);
                    }
                }
            }
        }
        return rules;
    }

    function parseInlineStyle(str) {
        const out = {};
        if (!str) return out;
        for (const part of str.split(';')) {
            const idx = part.indexOf(':');
            if (idx < 0) continue;
            const k = part.slice(0, idx).trim().toLowerCase();
            const v = part.slice(idx + 1).replace(/!important/i, '').trim();
            if (k && v) out[k] = v;
        }
        return out;
    }

    function parseCssColor(val) {
        if (!val) return null;
        const s = val.trim().toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(s)) return s;
        if (/^#[0-9a-f]{3}$/.test(s)) return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
        const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s);
        if (rgb) {
            const h = v => Math.max(0, Math.min(255, +v)).toString(16).padStart(2, '0');
            return '#' + h(rgb[1]) + h(rgb[2]) + h(rgb[3]);
        }
        return null;
    }

    function parseCssLenPt(val, basePt = 11) {
        if (!val) return 0;
        const m = /^(-?[\d.]+)\s*(pt|px|em|rem|in|cm|mm|%)?$/i.exec(val.trim());
        if (!m) return 0;
        const n = parseFloat(m[1]), u = (m[2] || 'px').toLowerCase();
        if (u === 'pt') return n;
        if (u === 'px') return n * 0.75;
        if (u === 'em' || u === 'rem') return n * basePt;
        if (u === 'in') return n * 72;
        if (u === 'cm') return n * 28.346;
        if (u === 'mm') return n * 2.8346;
        if (u === '%') return (n / 100) * basePt;
        return 0;
    }

    function computeElemStyle(el, cssRules) {
        const st = {};
        if (!el || el.nodeType !== 1) return st;
        const tag = el.tagName.toLowerCase();
        if (cssRules[tag]) Object.assign(st, cssRules[tag]);
        const cls = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean);
        for (const c of cls) {
            const lc = c.toLowerCase();
            if (cssRules['.' + lc]) Object.assign(st, cssRules['.' + lc]);
            if (cssRules[tag + '.' + lc]) Object.assign(st, cssRules[tag + '.' + lc]);
        }
        Object.assign(st, parseInlineStyle(el.getAttribute('style') || ''));
        return st;
    }

    async function htmlBlocks(src, resolveImg, opts = {}) {
        const d = new DOMParser().parseFromString(src, 'text/html');
        const cssRules = parseCssRules(d);
        d.querySelectorAll('script,style,noscript,head').forEach(n => n.remove());
        const out = [];
        let runs = [];
        let curMeta = {};
        const isEpub = !!opts.epub;

        const pushRuns = (extra = {}) => {
            // Merge adjacent runs with identical styling and normalize whitespace
            const merged = [];
            for (const r of runs) {
                if (!r.t) continue;
                const prev = merged[merged.length - 1];
                if (prev && prev.bold === r.bold && prev.italic === r.italic && prev.underline === r.underline &&
                    prev.mono === r.mono && prev.color === r.color && prev.size === r.size && prev.sup === r.sup && prev.sub === r.sub) {
                    prev.t += r.t;
                } else merged.push({ ...r });
            }
            let fullText = merged.map(r => r.t).join('').replace(/[ \t\r\n]+/g, ' ').trim();
            if (!fullText) { runs = []; curMeta = {}; return; }
            // Normalize spaces inside runs without destroying leading/trailing word boundaries
            let seenAny = false;
            const cleanRuns = [];
            for (const r of merged) {
                let t = r.t.replace(/[ \t\r\n]+/g, ' ');
                if (!seenAny) t = t.replace(/^ +/, '');
                if (t) { seenAny = true; cleanRuns.push({ ...r, t }); }
            }
            if (cleanRuns.length) cleanRuns[cleanRuns.length - 1].t = cleanRuns[cleanRuns.length - 1].t.replace(/ +$/, '');
            const hasMixed = cleanRuns.length > 1 || cleanRuns.some(r => r.bold || r.italic || r.underline || r.mono || r.color || r.sup || r.sub);
            const blk = Object.assign({ k: 'p', t: fullText }, curMeta, extra);
            if (hasMixed) blk.runs = cleanRuns;
            if (isEpub) blk.serif = true;
            out.push(blk);
            runs = [];
            curMeta = {};
        };

        const BLOCK = /^(P|DIV|LI|SECTION|ARTICLE|BLOCKQUOTE|HEADER|FOOTER|FORM|HR|H[1-6]|FIGCAPTION|DT|DD|NAV|ASIDE|MAIN)$/;

        async function walk(n, inh, listDepth, inToc) {
            for (const c of n.childNodes) {
                if (c.nodeType === 3) {
                    const txt = c.nodeValue;
                    if (txt) runs.push({ t: txt, ...inh });
                    continue;
                }
                if (c.nodeType !== 1) continue;
                const t = c.tagName.toUpperCase();
                const cs = computeElemStyle(c, cssRules);
                const clsStr = (c.getAttribute('class') || '') + ' ' + (c.getAttribute('id') || '') + ' ' + (c.getAttribute('epub:type') || '');
                const nowToc = inToc || /\b(toc|contents|table-of-contents)\b/i.test(clsStr);

                if (/^(always|page|left|right)$/i.test(cs['page-break-before'] || cs['break-before'] || '')) {
                    pushRuns();
                    out.push({ k: 'pb' });
                }

                if (t === 'BR') {
                    runs.push({ t: '\n', ...inh });
                    continue;
                }
                if (t === 'HR') {
                    pushRuns();
                    out.push({ k: 'hr' });
                    continue;
                }
                if (/^H[1-6]$/.test(t)) {
                    pushRuns();
                    const s = c.textContent.replace(/\s+/g, ' ').trim();
                    if (s) {
                        const align = /^(center|right|left|justify)$/i.test(cs['text-align'] || '') ? cs['text-align'].toLowerCase() : (isEpub && +t[1] <= 2 ? 'center' : '');
                        const color = parseCssColor(cs.color);
                        const sz = cs['font-size'] ? Math.max(10, Math.min(28, parseCssLenPt(cs['font-size'], 12))) : 0;
                        out.push({ k: 'h', t: s, l: +t[1], align, color, size: sz || undefined, serif: isEpub });
                    }
                    continue;
                }
                if (t === 'PRE') {
                    pushRuns();
                    out.push({ k: 'm', t: c.textContent });
                    continue;
                }
                if (t === 'TABLE') {
                    pushRuns();
                    const rows = [];
                    c.querySelectorAll('tr').forEach((tr, ri) => {
                        const row = [];
                        tr.querySelectorAll('th,td').forEach(td => {
                            const txt = td.textContent.replace(/\s+/g, ' ').trim();
                            const csTd = computeElemStyle(td, cssRules);
                            const colSpan = Math.max(1, parseInt(td.getAttribute('colspan') || '1', 10) || 1);
                            const isTh = td.tagName.toUpperCase() === 'TH';
                            const bg = parseCssColor(csTd['background-color'] || csTd.background);
                            const align = /^(center|right|left)$/i.test(csTd['text-align'] || '') ? csTd['text-align'].toLowerCase() : '';
                            if (colSpan > 1 || isTh || bg || align) {
                                row.push({ t: txt, colSpan, bold: isTh || ri === 0, bg: bg || undefined, align: align || undefined });
                            } else {
                                row.push(txt);
                            }
                        });
                        if (row.some(x => typeof x === 'string' ? x : x.t)) rows.push(row);
                    });
                    if (rows.length) out.push({ k: 'tbl', rows });
                    continue;
                }
                if (t === 'IMG') {
                    pushRuns();
                    const s = c.getAttribute('src') || '';
                    let imgBlock = null;
                    if (s.startsWith('data:image/')) {
                        try { imgBlock = await blobToImgBlock(await (await fetch(s)).blob()); } catch {}
                    } else if (resolveImg && s) {
                        imgBlock = await resolveImg(s);
                    }
                    if (imgBlock) out.push(imgBlock);
                    continue;
                }
                if (t === 'SVG') {
                    pushRuns();
                    try {
                        const svgStr = new XMLSerializer().serializeToString(c);
                        const imgBlock = await blobToImgBlock(new Blob([svgStr], { type: 'image/svg+xml' }));
                        if (imgBlock) out.push(imgBlock);
                    } catch {}
                    continue;
                }
                if (t === 'BLOCKQUOTE') {
                    pushRuns();
                    const qText = c.textContent.replace(/\s+/g, ' ').trim();
                    if (qText) out.push({ k: 'quote', t: qText, serif: isEpub, italic: true });
                    continue;
                }
                if (t === 'UL' || t === 'OL') {
                    pushRuns();
                    await walk(c, inh, listDepth + 1, nowToc);
                    continue;
                }

                // Inline style inheritance
                const nextInh = { ...inh };
                if (t === 'B' || t === 'STRONG' || /^(bold|[6-9]00)$/i.test(cs['font-weight'] || '')) nextInh.bold = true;
                if (t === 'I' || t === 'EM' || /^(italic|oblique)$/i.test(cs['font-style'] || '')) nextInh.italic = true;
                if (t === 'U' || /underline/i.test(cs['text-decoration'] || '')) nextInh.underline = true;
                if (t === 'CODE' || t === 'TT' || t === 'KBD') nextInh.mono = true;
                if (t === 'SUP') nextInh.sup = true;
                if (t === 'SUB') nextInh.sub = true;
                const col = parseCssColor(cs.color);
                if (col) nextInh.color = col;

                if (t === 'LI') {
                    pushRuns();
                    const lvl = Math.max(0, listDepth - 1);
                    if (nowToc) {
                        // Preserve TOC entries cleanly without bullet noise
                        const txt = c.textContent.replace(/\s+/g, ' ').trim();
                        if (txt) {
                            const pm = /^(.*?)\s+(\d{1,4}|[ivxlcdm]{1,6})$/i.exec(txt);
                            if (pm && pm[1].length >= 2) out.push({ k: 'toc', t: pm[1].trim(), page: pm[2], lvl, serif: isEpub });
                            else out.push({ k: 'toc', t: txt, page: '', lvl, serif: isEpub });
                        }
                        continue;
                    }
                    curMeta = { marker: '\u2022', lvl };
                    await walk(c, nextInh, listDepth, nowToc);
                    pushRuns();
                    continue;
                }

                if (BLOCK.test(t)) {
                    pushRuns();
                    const align = /^(center|right|left|justify)$/i.test(cs['text-align'] || '') ? cs['text-align'].toLowerCase() : '';
                    const fi = parseCssLenPt(cs['text-indent'], 11);
                    const ml = parseCssLenPt(cs['margin-left'] || cs['padding-left'], 11);
                    const sb = parseCssLenPt(cs['margin-top'], 11);
                    const sa = parseCssLenPt(cs['margin-bottom'], 11);
                    const sz = cs['font-size'] ? Math.max(7.5, Math.min(26, parseCssLenPt(cs['font-size'], 11))) : 0;
                    curMeta = {};
                    if (align) curMeta.align = align;
                    if (fi > 2) curMeta.firstLineIndent = Math.min(36, fi);
                    if (ml > 2) curMeta.indentLeft = Math.min(120, ml);
                    if (sb > 2) curMeta.spaceBefore = Math.min(32, sb);
                    if (sa > 2) curMeta.spaceAfter = Math.min(28, sa);
                    if (sz) curMeta.size = sz;
                    if (t === 'FIGCAPTION') { curMeta.italic = true; curMeta.size = 9.5; curMeta.align = 'center'; curMeta.color = '#475569'; }
                    // Detect chapter-like centered bold titles in EPUBs that use <p class="chapter"> instead of <h1>
                    if (isEpub && t === 'P' && /\b(chap|title|part|section|subtitle)\b/i.test(clsStr)) {
                        const txt = c.textContent.replace(/\s+/g, ' ').trim();
                        if (txt && txt.length < 140) {
                            const lvl = /\b(part|book|title)\b/i.test(clsStr) ? 1 : /\b(subtitle)\b/i.test(clsStr) ? 3 : 2;
                            out.push({ k: 'h', t: txt, l: lvl, align: align || 'center', serif: true });
                            curMeta = {};
                            continue;
                        }
                    }
                    await walk(c, nextInh, listDepth, nowToc);
                    pushRuns();
                    if (/^(always|page|left|right)$/i.test(cs['page-break-after'] || cs['break-after'] || '')) {
                        out.push({ k: 'pb' });
                    }
                    continue;
                }

                await walk(c, nextInh, listDepth, nowToc);
            }
        }
        await walk(d.body || d, {}, 0, false);
        pushRuns();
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

        // 1. Page geometry & margins from w:sectPr (twips -> pt: /20)
        const meta = { k: 'meta' };
        const sectPr = firstLocal(body, 'sectPr');
        if (sectPr) {
            const pgSz = firstLocal(sectPr, 'pgSz');
            if (pgSz) {
                const w = (+attrLocal(pgSz, 'w') || 0) / 20;
                const h = (+attrLocal(pgSz, 'h') || 0) / 20;
                if (w > 180 && h > 180) { meta.pw = w; meta.ph = h; }
            }
            const pgMar = firstLocal(sectPr, 'pgMar');
            if (pgMar) {
                const clampM = (v, fb) => { const pt = (+v || 0) / 20; return pt >= 18 && pt <= 144 ? pt : fb; };
                meta.mt = clampM(attrLocal(pgMar, 'top'), 54);
                meta.mr = clampM(attrLocal(pgMar, 'right'), 54);
                meta.mb = clampM(attrLocal(pgMar, 'bottom'), 54);
                meta.ml = clampM(attrLocal(pgMar, 'left'), 54);
            }
        }
        // Optional header/footer text for subtle running headers
        try {
            const hf = z.file('word/header1.xml');
            if (hf) {
                const hdoc = parseXml(await hf.async('string'));
                const ht = byLocal(hdoc, 't').map(n => n.textContent).join('').replace(/\s+/g, ' ').trim();
                if (ht && ht.length < 110) meta.header = ht;
            }
        } catch {}
        if (meta.pw || meta.mt || meta.header) out.push(meta);

        // 2. Real list numbering (word/numbering.xml)
        const abs = {}, nums = {}, counters = {};
        try {
            const nf = z.file('word/numbering.xml');
            if (nf) {
                const nd = parseXml(await nf.async('string'));
                for (const an of byLocal(nd, 'abstractNum')) {
                    const id = attrLocal(an, 'abstractNumId'), lv = {};
                    for (const l of byLocal(an, 'lvl')) {
                        const fm = firstLocal(l, 'numFmt'), tx = firstLocal(l, 'lvlText'), st = firstLocal(l, 'start');
                        lv[attrLocal(l, 'ilvl')] = { fmt: fm ? attrLocal(fm, 'val') : 'decimal', text: tx ? attrLocal(tx, 'val') : '', start: st ? +attrLocal(st, 'val') : 1 };
                    }
                    abs[id] = lv;
                }
                for (const n of byLocal(nd, 'num')) {
                    const ab = firstLocal(n, 'abstractNumId');
                    if (ab) nums[attrLocal(n, 'numId')] = attrLocal(ab, 'val');
                }
            }
        } catch {}

        // 3. Full style inheritance from word/styles.xml (fonts, sizes, colors, spacing, indents, outline levels, numbering)
        const rawStyles = {};
        const styleNum = {};
        const parseRPr = rPr => {
            if (!rPr) return {};
            const s = {};
            const b = firstLocal(rPr, 'b');
            if (b) s.bold = attrLocal(b, 'val') !== '0' && attrLocal(b, 'val') !== 'false';
            const it = firstLocal(rPr, 'i');
            if (it) s.italic = attrLocal(it, 'val') !== '0' && attrLocal(it, 'val') !== 'false';
            const u = firstLocal(rPr, 'u');
            if (u) s.underline = attrLocal(u, 'val') !== 'none';
            const sz = firstLocal(rPr, 'sz');
            if (sz) { const v = (+attrLocal(sz, 'val') || 0) / 2; if (v >= 6 && v <= 64) s.size = v; }
            const col = firstLocal(rPr, 'color');
            if (col) { const v = attrLocal(col, 'val'); if (/^[0-9a-f]{6}$/i.test(v)) s.color = '#' + v; }
            const va = firstLocal(rPr, 'vertAlign');
            if (va) {
                const v = attrLocal(va, 'val');
                if (v === 'superscript') s.sup = true;
                else if (v === 'subscript') s.sub = true;
            }
            const rf = firstLocal(rPr, 'rFonts');
            if (rf) {
                const fn = (attrLocal(rf, 'ascii') || attrLocal(rf, 'hAnsi') || '').toLowerCase();
                if (/times|georgia|garamond|cambria|palatino|serif|baskerville|book/i.test(fn)) s.serif = true;
                else if (/courier|consolas|monaco|menlo|mono|fira code/i.test(fn)) s.mono = true;
            }
            return s;
        };
        const parsePPr = pPr => {
            if (!pPr) return {};
            const s = {};
            const jc = firstLocal(pPr, 'jc');
            if (jc) {
                const v = attrLocal(jc, 'val');
                s.align = v === 'both' ? 'justify' : v;
            }
            const sp = firstLocal(pPr, 'spacing');
            if (sp) {
                const bef = +attrLocal(sp, 'before'); if (bef > 0) s.spaceBefore = Math.min(36, bef / 20);
                const aft = +attrLocal(sp, 'after'); if (aft >= 0 && attrLocal(sp, 'after') !== '') s.spaceAfter = Math.min(32, aft / 20);
                const ln = +attrLocal(sp, 'line');
                const rule = attrLocal(sp, 'lineRule') || 'auto';
                if (ln > 0 && rule === 'auto') s.lh = Math.max(1.05, Math.min(2.2, ln / 240));
            }
            const ind = firstLocal(pPr, 'ind');
            if (ind) {
                const l = (+attrLocal(ind, 'left') || +attrLocal(ind, 'start') || 0) / 20;
                const fl = (+attrLocal(ind, 'firstLine') || 0) / 20;
                if (l > 0) s.indentLeft = Math.min(140, l);
                if (fl > 0) s.firstLineIndent = Math.min(48, fl);
            }
            const shd = firstLocal(pPr, 'shd');
            if (shd) {
                const fill = attrLocal(shd, 'fill');
                if (/^[0-9a-f]{6}$/i.test(fill) && fill.toLowerCase() !== 'ffffff') s.bg = '#' + fill;
            }
            const pBdr = firstLocal(pPr, 'pBdr');
            if (pBdr && firstLocal(pBdr, 'bottom')) {
                const bot = firstLocal(pBdr, 'bottom');
                if (attrLocal(bot, 'val') !== 'none') s.borderBottom = true;
            }
            const ol = firstLocal(pPr, 'outlineLvl');
            if (ol && attrLocal(ol, 'val') !== '') s.outlineLvl = +attrLocal(ol, 'val');
            if (firstLocal(pPr, 'pageBreakBefore')) s.pageBreakBefore = true;
            return s;
        };
        let docDefaultRPr = {};
        try {
            const sf = z.file('word/styles.xml');
            if (sf) {
                const sd = parseXml(await sf.async('string'));
                const dd = firstLocal(sd, 'docDefaults');
                if (dd) docDefaultRPr = parseRPr(firstLocal(dd, 'rPr'));
                for (const st of byLocal(sd, 'style')) {
                    const id = attrLocal(st, 'styleId');
                    if (!id) continue;
                    const nm = firstLocal(st, 'name');
                    const bo = firstLocal(st, 'basedOn');
                    const pPr = firstLocal(st, 'pPr');
                    const rPr = firstLocal(st, 'rPr');
                    rawStyles[id] = {
                        name: nm ? attrLocal(nm, 'val') : id,
                        basedOn: bo ? attrLocal(bo, 'val') : '',
                        p: parsePPr(pPr),
                        r: parseRPr(rPr)
                    };
                    const np = pPr && firstLocal(pPr, 'numPr');
                    if (np) {
                        const ni = firstLocal(np, 'numId'), li = firstLocal(np, 'ilvl');
                        if (ni) styleNum[id] = { numId: attrLocal(ni, 'val'), ilvl: li ? (+attrLocal(li, 'val') || 0) : 0 };
                    }
                }
            }
        } catch {}
        const resolvedStyleCache = {};
        function resolveStyle(id, depth = 0) {
            if (!id || !rawStyles[id] || depth > 8) return { name: '', p: {}, r: { ...docDefaultRPr } };
            if (resolvedStyleCache[id]) return resolvedStyleCache[id];
            const st = rawStyles[id];
            const base = st.basedOn ? resolveStyle(st.basedOn, depth + 1) : { p: {}, r: { ...docDefaultRPr } };
            const outSt = { name: st.name, p: Object.assign({}, base.p, st.p), r: Object.assign({}, base.r, st.r) };
            resolvedStyleCache[id] = outSt;
            return outSt;
        }

        const roman = n => { const m = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]; let r = ''; for (const [v, s] of m) while (n >= v) { r += s; n -= v; } return r; };
        const alpha = n => { let r = ''; while (n > 0) { n--; r = String.fromCharCode(97 + (n % 26)) + r; n = Math.floor(n / 26); } return r; };
        const fmtN = (n, f) => f === 'lowerLetter' ? alpha(n) : f === 'upperLetter' ? alpha(n).toUpperCase() : f === 'lowerRoman' ? roman(n) : f === 'upperRoman' ? roman(n).toUpperCase() : f === 'decimalZero' ? String(n).padStart(2, '0') : String(n);
        function listMarker(numId, ilvl) {
            const a = abs[nums[numId]] || {}, lv = a[ilvl];
            const c = counters[numId] || (counters[numId] = []);
            c[ilvl] = c[ilvl] == null ? ((lv && lv.start) || 1) : c[ilvl] + 1;
            c.length = ilvl + 1;
            if (!lv || /^(bullet|none)$/i.test(lv.fmt)) return '\u2022';
            const txt = (lv.text || '').replace(/%(\d)/g, (_, k) => fmtN(c[k - 1] == null ? ((a[k - 1] && a[k - 1].start) || 1) : c[k - 1], (a[k - 1] || {}).fmt));
            return txt.trim() || '\u2022';
        }

        async function extractMediaFromNode(node) {
            const media = [];
            for (const drawing of byLocal(node, 'drawing')) {
                const extEl = firstLocal(drawing, 'extent');
                const ptW = extEl ? (+attrLocal(extEl, 'cx') || 0) / 12700 : 0;
                const ptH = extEl ? (+attrLocal(extEl, 'cy') || 0) / 12700 : 0;
                for (const blip of byLocal(drawing, 'blip')) {
                    const rid = attrLocal(blip, 'embed') || attrLocal(blip, 'link');
                    const rel = rid && rels[rid];
                    if (rel) {
                        const img = await zipImageBlock(z, resolveZipPath('word/', rel.target));
                        if (img) {
                            if (ptW > 12 && ptH > 12) { img.ptW = ptW; img.ptH = ptH; }
                            media.push(img);
                        }
                    }
                }
                for (const ch of byLocal(drawing, 'chart')) {
                    const rid = attrLocal(ch, 'id');
                    const rel = rid && rels[rid];
                    if (rel) {
                        const cp = resolveZipPath('word/', rel.target);
                        const cf = z.file(cp);
                        if (cf) {
                            const img = parseOoxmlChart(await cf.async('string'));
                            if (img) media.push(img);
                        }
                    }
                }
            }
            for (const imgd of byLocal(node, 'imagedata')) {
                const rid = attrLocal(imgd, 'id');
                const rel = rid && rels[rid];
                if (rel) {
                    const img = await zipImageBlock(z, resolveZipPath('word/', rel.target));
                    if (img) media.push(img);
                }
            }
            return media;
        }

        function paraText(p) {
            let t = '';
            for (const el of p.getElementsByTagName('*')) {
                const ln = localName(el);
                if (ln === 't') t += el.textContent;
                else if (ln === 'tab' || ln === 'ptab') t += '\t';
                else if (ln === 'noBreakHyphen') t += '-';
                else if (ln === 'sym') { const ch = attrLocal(el, 'char'); if (ch) t += String.fromCharCode(parseInt(ch, 16)); }
                else if (ln === 'br' && attrLocal(el, 'type') !== 'page') t += '\n';
            }
            return t;
        }

        function extractRuns(p, baseR) {
            const runs = [];
            for (const r of byLocal(p, 'r')) {
                let txt = '';
                for (const ch of r.children) {
                    const ln = localName(ch);
                    if (ln === 't') txt += ch.textContent;
                    else if (ln === 'tab' || ln === 'ptab') txt += '\t';
                    else if (ln === 'noBreakHyphen') txt += '-';
                    else if (ln === 'sym') { const c = attrLocal(ch, 'char'); if (c) txt += String.fromCharCode(parseInt(c, 16)); }
                    else if (ln === 'br' && attrLocal(ch, 'type') !== 'page') txt += '\n';
                }
                if (!txt) continue;
                const rStyle = Object.assign({}, baseR, parseRPr(firstLocal(r, 'rPr')));
                const prev = runs[runs.length - 1];
                if (prev && prev.bold === rStyle.bold && prev.italic === rStyle.italic && prev.underline === rStyle.underline &&
                    prev.size === rStyle.size && prev.color === rStyle.color && prev.mono === rStyle.mono && prev.serif === rStyle.serif &&
                    prev.sup === rStyle.sup && prev.sub === rStyle.sub) {
                    prev.t += txt;
                } else {
                    runs.push(Object.assign({ t: txt }, rStyle));
                }
            }
            return runs;
        }

        async function handleParagraph(p) {
            for (const br of byLocal(p, 'br')) {
                if (attrLocal(br, 'type') === 'page') out.push({ k: 'pb' });
            }
            const media = await extractMediaFromNode(p);
            const pPr = firstLocal(p, 'pPr');
            const styleEl = pPr && firstLocal(pPr, 'pStyle');
            const styleVal = styleEl ? attrLocal(styleEl, 'val') : '';
            const st = resolveStyle(styleVal);
            const pProps = Object.assign({}, st.p, parsePPr(pPr));
            const baseR = Object.assign({}, docDefaultRPr, st.r, parseRPr(pPr && firstLocal(pPr, 'rPr')));
            if (pProps.pageBreakBefore) out.push({ k: 'pb' });

            const numPr = pPr && firstLocal(pPr, 'numPr');
            const numIdEl = numPr && firstLocal(numPr, 'numId'), lvlEl = numPr && firstLocal(numPr, 'ilvl');
            const viaStyle = !numPr && styleNum[styleVal];
            const numId = numIdEl ? attrLocal(numIdEl, 'val') : (viaStyle ? viaStyle.numId : '');
            const isList = (!!numPr || !!viaStyle) && numId !== '0';
            const ilvl = lvlEl ? (+attrLocal(lvlEl, 'val') || 0) : (viaStyle ? viaStyle.ilvl : 0);

            const runs = extractRuns(p, baseR);
            const t = runs.length ? runs.map(r => r.t).join('') : paraText(p);
            const marker = isList && t.trim() ? listMarker(numId || '0', ilvl) : '';

            const styleName = (st.name || styleVal || '').trim();
            const tocMatch = /^TOC\s*(\d)?$/i.exec(styleVal) || /^toc\s*(\d)?$/i.exec(styleName);
            const hd = /^(Title|Subtitle|TOCHeading|Heading\s*(\d))$/i.exec(styleVal) || /^(Title|Subtitle|TOC Heading|Heading\s*(\d))$/i.exec(styleName);
            const isQuote = /quote/i.test(styleVal) || /quote/i.test(styleName);

            if (t.trim() || !media.length) {
                if (tocMatch || (/\t\s*(\d{1,4}|[ivxlcdm]{1,6})\s*$/i.test(t) && t.length < 160 && !isList)) {
                    const tabIdx = t.lastIndexOf('\t');
                    const titlePart = tabIdx >= 0 ? t.slice(0, tabIdx).replace(/\t/g, ' ').trim() : t.trim();
                    const pagePart = tabIdx >= 0 ? t.slice(tabIdx + 1).trim() : '';
                    const tocLvl = tocMatch && tocMatch[1] ? Math.max(0, +tocMatch[1] - 1) : Math.round((pProps.indentLeft || 0) / 14);
                    out.push({ k: 'toc', t: titlePart, page: pagePart, lvl: tocLvl, bold: !!baseR.bold, serif: !!baseR.serif, size: baseR.size });
                } else if (hd || (pProps.outlineLvl != null && pProps.outlineLvl <= 5)) {
                    const lvl = hd ? (hd[2] ? +hd[2] : (/subtitle/i.test(hd[1]) ? 2 : 1)) : (pProps.outlineLvl + 1);
                    out.push({
                        k: 'h', t: t.replace(/\t/g, ' '), l: Math.min(6, Math.max(1, lvl)),
                        align: pProps.align || '', size: baseR.size, color: baseR.color,
                        serif: !!baseR.serif, spaceBefore: pProps.spaceBefore, spaceAfter: pProps.spaceAfter,
                        borderBottom: pProps.borderBottom
                    });
                } else if (isQuote) {
                    out.push({ k: 'quote', t: t.replace(/\t/g, ' '), serif: !!baseR.serif, italic: true });
                } else {
                    const hasMixed = runs.length > 1 || runs.some(r => r.bold !== baseR.bold || r.italic !== baseR.italic || r.underline || r.color !== baseR.color || r.size !== baseR.size || r.sup || r.sub || r.mono);
                    const blk = {
                        k: 'p', t, align: pProps.align || '',
                        bold: !!baseR.bold, italic: !!baseR.italic, serif: !!baseR.serif,
                        size: baseR.size, color: baseR.color, lh: pProps.lh,
                        spaceBefore: pProps.spaceBefore, spaceAfter: pProps.spaceAfter,
                        indentLeft: pProps.indentLeft, firstLineIndent: pProps.firstLineIndent,
                        bg: pProps.bg, borderBottom: pProps.borderBottom,
                        marker, lvl: marker ? ilvl : 0
                    };
                    if (hasMixed) blk.runs = runs;
                    out.push(blk);
                }
            }
            for (const m of media) out.push(m);
        }

        for (const child of body.children) {
            const ln = localName(child);
            if (ln === 'p') {
                await handleParagraph(child);
            } else if (ln === 'tbl') {
                const rows = [], extraMedia = [];
                const colWidths = [];
                const grid = firstLocal(child, 'tblGrid');
                if (grid) {
                    for (const gc of byLocal(grid, 'gridCol')) {
                        const w = (+attrLocal(gc, 'w') || 0) / 20;
                        if (w > 0) colWidths.push(w);
                    }
                }
                for (const tr of child.children) {
                    if (localName(tr) !== 'tr') continue;
                    const trPr = firstLocal(tr, 'trPr');
                    const isHdr = !!(trPr && firstLocal(trPr, 'tblHeader'));
                    const row = [];
                    for (const tc of tr.children) {
                        if (localName(tc) !== 'tc') continue;
                        const tcPr = firstLocal(tc, 'tcPr');
                        const gs = tcPr && firstLocal(tcPr, 'gridSpan');
                        const colSpan = gs ? Math.max(1, +attrLocal(gs, 'val') || 1) : 1;
                        const shd = tcPr && firstLocal(tcPr, 'shd');
                        const fill = shd ? attrLocal(shd, 'fill') : '';
                        const bg = (/^[0-9a-f]{6}$/i.test(fill) && fill.toLowerCase() !== 'ffffff' && fill.toLowerCase() !== 'auto') ? '#' + fill : undefined;
                        const cellParts = [];
                        let cellAlign = '', cellBold = isHdr;
                        for (const p of byLocal(tc, 'p')) {
                            const txt = paraText(p).trim();
                            if (txt) cellParts.push(txt);
                            if (!cellAlign) {
                                const jc = firstLocal(firstLocal(p, 'pPr'), 'jc');
                                if (jc) cellAlign = attrLocal(jc, 'val');
                            }
                        }
                        const cellTxt = cellParts.join('\n');
                        if (colSpan > 1 || bg || cellBold || cellAlign) {
                            row.push({ t: cellTxt, colSpan, bg, bold: cellBold, align: cellAlign });
                        } else {
                            row.push(cellTxt);
                        }
                        extraMedia.push(...await extractMediaFromNode(tc));
                    }
                    if (row.length) rows.push(row);
                }
                if (rows.length) out.push({ k: 'tbl', rows, colWidths: colWidths.length ? colWidths : undefined });
                out.push(...extraMedia);
            } else if (ln === 'sdt') {
                for (const p of byLocal(child, 'p')) await handleParagraph(p);
            }
        }
        return out;
    }

    let mySlideLoad = null;
    function mySlides() {
        if (window.FSSlides) return Promise.resolve(window.FSSlides);
        return mySlideLoad || (mySlideLoad = new Promise((res, rej) => {
            const s = document.createElement('script'); s.src = 'js/slides.js'; s.async = true;
            s.onload = () => window.FSSlides ? res(window.FSSlides) : (mySlideLoad = null, rej(DE('LIB')));
            s.onerror = () => { mySlideLoad = null; s.remove(); rej(DE('LIB')); };
            document.head.appendChild(s);
        }));
    }
    async function pptx(file) {
        const z = await unzip(file);
        // First choice: the layout-aware slide painter (slides.js): master/layout placeholders, groups, autofit, tables, charts.
        // Slides it cannot paint fall back to the older compositor below, slide by slide.
        try {
            const lib = await mySlides();
            const mine = (await lib.render(z, { parseXml, byLocal, firstLocal, attrLocal, localName, readRels, resolveZipPath, parseChart: x => parseOoxmlChart(x) })).filter(b => b.k !== 'pb');
            if (mine.length) {
                let theirs = null;
                if (mine.some(b => b.k !== 'img')) { try { const sr = await slideRenderer(); const t = await sr.parsePptx(z, { readRels, resolveZipPath, parseOoxmlChart }); if (t && t.length === mine.length) theirs = t; } catch {} }
                const out = mine.map((b, i) => b.k === 'img' ? { k: 'slide', url: b.url, w: b.w, h: b.h, ptW: 960, ptH: Math.round(960 * b.h / b.w) } : (theirs && theirs[i]) || null).filter(Boolean);
                if (out.length === mine.length) return out;
            }
        } catch {}
        // Primary: high-fidelity Canvas2D Slide Compositor preserving layouts, themes, shapes, tables, images & charts
        try {
            const sr = await slideRenderer();
            if (sr && sr.parsePptx) {
                const slides = await sr.parsePptx(z, { readRels, resolveZipPath, parseOoxmlChart });
                if (slides && slides.length) return slides;
            }
        } catch {}

        // Fallback: structured XML extraction
        const out = [];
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
                    return txt ? (hasBul && !isTitle ? '\u2022 ' + txt : txt) : '';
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
                    for (const tc of byLocal(tr, 'tc')) row.push(byLocal(tc, 't').map(t => t.textContent).join(' ').replace(/\s+/g, ' ').trim());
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
        const opfPath = /full-path="([^"]+)"/.exec(await entry(z, 'META-INF/container.xml'))[1];
        const opf = await entry(z, opfPath);
        const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const man = {};
        for (const m of opf.matchAll(/<item\s[^>]*>/g)) {
            const id = /\bid="([^"]+)"/.exec(m[0]), hr = /href="([^"]+)"/.exec(m[0]);
            if (id && hr) man[id[1]] = hr[1];
        }
        const out = [];
        // Book typography margins & running title header
        const titleM = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf);
        const bookTitle = titleM ? unent(titleM[1].replace(/<[^>]+>/g, '')).trim() : '';
        out.push({ k: 'meta', mt: 56, mb: 54, ml: 58, mr: 58, header: bookTitle || undefined, pageNumbers: true });

        // Preserve EPUB cover image full-page if declared in OPF metadata
        let coverHref = '';
        const covProp = /<item\s[^>]*properties="[^"]*cover-image[^"]*"[^>]*>/i.exec(opf);
        if (covProp) { const hr = /href="([^"]+)"/i.exec(covProp[0]); if (hr) coverHref = hr[1]; }
        if (!coverHref) {
            const covMeta = /<meta\s[^>]*name="cover"[^>]*content="([^"]+)"/i.exec(opf) || /<meta\s[^>]*content="([^"]+)"[^>]*name="cover"/i.exec(opf);
            if (covMeta && man[covMeta[1]]) coverHref = man[covMeta[1]];
        }
        let emittedCover = false;
        if (coverHref) {
            const covImg = await zipImageBlock(z, decodeURIComponent(resolveZipPath(base, coverHref)));
            if (covImg) {
                covImg.fullPage = true;
                out.push(covImg, { k: 'pb' });
                emittedCover = true;
            }
        }
        for (const m of opf.matchAll(/<itemref\s[^>]*idref="([^"]+)"/g)) {
            const idref = m[1];
            const relHref = man[idref];
            const chapterPath = relHref && decodeURIComponent(resolveZipPath(base, relHref));
            const f = chapterPath && z.file(chapterPath);
            if (!f) continue;
            const chapDir = chapterPath.includes('/') ? chapterPath.slice(0, chapterPath.lastIndexOf('/') + 1) : '';
            const rawHtml = await f.async('string');
            // Avoid duplicating a cover-only XHTML page if we already rendered the cover image
            if (emittedCover && /cover/i.test(idref + ' ' + relHref)) {
                const plainLen = rawHtml.replace(/<[^>]+>/g, '').trim().length;
                if (plainLen < 40) continue;
            }
            if (out.length > 1 && out[out.length - 1].k !== 'pb') out.push({ k: 'pb' });
            const blocks = await htmlBlocks(rawHtml, src => zipImageBlock(z, decodeURIComponent(resolveZipPath(chapDir, src))), { epub: true });
            for (const b of blocks) out.push(b);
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

    async function toBlocks(file, ext) {
        let blocks;
        try {
            const text = () => file.text().then(t => t.replace(/^\uFEFF/, ''));
            // Trust the file's real signature over its extension: a legacy .doc renamed .docx must not go to the DOCX parser.
            if (['docx', 'docm', 'pptx', 'pptm', 'ppsx', 'odt', 'ott', 'odp', 'epub'].includes(ext)) {
                const m = new Uint8Array(await file.slice(0, 4).arrayBuffer());
                if (m[0] === 0xD0 && m[1] === 0xCF && m[2] === 0x11 && m[3] === 0xE0) {
                    const eng = await engines(), kind = await eng.ole2Kind(file);
                    if (kind === 'doc' || kind === 'ppt') ext = kind;
                }
            }
            if (LEGACY.includes(ext)) blocks = await (await engines()).toBlocks(file, ext);
            else if (ext === 'txt') blocks = txtBlocks(await text());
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
        }
        blocks = tidy(blocks);
        if (!blocks.length) throw DE('DOC', { file: file.name });
        const textSize = blocks.reduce((n, b) => n + (b.t ? b.t.length : b.rows ? b.rows.reduce((a, r) => a + r.join('').length, 0) : 0), 0);
        if (textSize > MAX_CHARS) throw DE('BIG', { file: file.name });
        return blocks;
    }

    // ---------- layout: blocks -> PDF pages ----------
    // How every character is rendered (the "glyph map"):
    //   1. cleanText() removes invisible/odd characters that would print as boxes or shift text, and folds ligatures.
    //   2. Each paragraph / table cell is checked against LATIN (what the PDF's built-in fonts can draw exactly).
    //        - all characters supported  -> real, selectable PDF text, measured with the PDF font itself
    //        - anything else (Hindi, Arabic, CJK, Greek, Cyrillic, arrows, maths, check marks, emoji, ...)
    //                                    -> that paragraph/cell is drawn with the device's own fonts and placed as
    //                                       crisp line images, measured with the SAME font, so nothing can overlap.
    //   3. Wrapping never trusts a guess: every line is measured, over-long words/numbers/URLs are broken to fit,
    //      table columns are sized from the real width of their content and long rows split across pages.
    const SIZES = { a4: [595.28, 841.89], a3: [841.89, 1190.55], a5: [419.53, 595.28], letter: [612, 792] };
    const LATIN = /^[\t\n\x20-\x7E\xA0-\xFF\u2018\u2019\u201C\u201D\u2013\u2014\u2022\u2026\u20AC\u2122]*$/;
    const RTL_CH = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g;
    const LETTER = /[\p{L}]/gu;
    const M = 48;   // page margin, pt
    let K = 3;      // device-font line images are drawn at 3 px per pt (216 dpi) so text stays sharp (raised in Micro mode, where pages are scaled down)
    let MICRO = null;   // set by render() for Micro layouts: { s, lw, lh, m, lead, gap }
    const FAM = {
        helvetica: 'Helvetica, Arial, "Liberation Sans", "Noto Sans", "Segoe UI", Roboto, sans-serif',
        times: '"Times New Roman", Times, "Liberation Serif", "Noto Serif", Georgia, serif',
        courier: '"Courier New", Courier, "Liberation Mono", "Noto Sans Mono", Menlo, monospace'
    };
    const fontCss = (f, st, px) => `${/italic/.test(st) ? 'italic ' : ''}${/bold/.test(st) ? 'bold ' : ''}${px}px ${FAM[f] || FAM.helvetica}`;
    const SEG = (typeof Intl !== 'undefined' && Intl.Segmenter) ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
    const graphemes = str => SEG ? Array.from(SEG.segment(str), x => x.segment) : Array.from(str);
    const NUMERIC = /^[\s(\[]*[-+\u2212]?\s*[$\u20AC\u00A3\u00A5\u20B9]?\s*\d[\d\s.,'\u202F]*\s*(%|\u2030|[KMBkmb]|x)?\s*[)\]]?$/;

    let mc = null;
    const mctx = () => mc || (mc = document.createElement('canvas').getContext('2d'));

    function cleanText(v) {
        let s = String(v == null ? '' : v)
            .replace(/\r\n?/g, '\n')
            .replace(/[\u2028\u2029\f\v]/g, '\n')
            .replace(/[\u00AD\u200B\u2060\uFEFF]/g, '')                 // soft hyphen, zero-width space, BOM
            .replace(/[\u2000-\u200A\u202F\u205F\u3000]/g, ' ')          // exotic spaces -> normal space
            .replace(/[\uF0B7\uF0A7]/g, '\u2022').replace(/\uF0FC/g, '\u2713').replace(/\uF0D8/g, '\u27A2')   // Symbol/Wingdings bullets
            .replace(/[\uE000-\uF8FF]/g, '')                              // other private-use glyphs would print as empty boxes
            .replace(/\uFB00/g, 'ff').replace(/\uFB01/g, 'fi').replace(/\uFB02/g, 'fl').replace(/\uFB03/g, 'ffi').replace(/\uFB04/g, 'ffl')
            .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g, '');   // control characters
        if (LATIN.test(s.replace(/[\u200C-\u200F\u202A-\u202E\u2066-\u2069]/g, ''))) s = s.replace(/[\u200C-\u200F\u202A-\u202E\u2066-\u2069]/g, '');   // joiners only matter in non-Latin scripts
        return s;
    }

    function isRtl(t) {
        const r = (t.match(RTL_CH) || []).length;
        if (!r) return false;
        const all = (t.match(LETTER) || []).length || 1;
        return r / all > 0.5;
    }

    function spec(b) {
        const fam = b.serif ? 'times' : 'helvetica';
        const mi = MICRO;   // Micro: keep every size and style, only squeeze the leading and the gaps
        if (b.k === 'h') return { f: fam, st: 'bold', s: [19, 16, 14, 13, 12, 11][(b.l || 3) - 1] || 12, lh: mi ? 1.12 : 1.3, gap: mi ? mi.gap + 1 : 6 };
        if (b.k === 'm') return { f: 'courier', st: 'normal', s: 9, lh: mi ? 1.1 : 1.25, gap: mi ? mi.gap + 1 : 6, mono: true };
        const st = b.bold && b.italic ? 'bolditalic' : b.bold ? 'bold' : b.italic ? 'italic' : 'normal';
        return { f: fam, st, s: 11, lh: mi ? mi.lead : 1.42, gap: mi ? mi.gap : 7 };
    }

    // Break a paragraph into lines that are guaranteed to fit maxW according to the measuring function mw.
    function wrapText(text, maxW, mw, keepSpaces) {
        const lines = [];
        let cur = '';
        const push = () => { lines.push(keepSpaces ? cur.replace(/\s+$/, '') : cur.trimEnd()); cur = ''; };
        for (const tok of String(text).split(/(\s+)/)) {
            if (tok === '') continue;
            if (/^\s+$/.test(tok)) { if (cur !== '' || keepSpaces) cur += tok; continue; }
            if (mw(cur + tok) <= maxW) { cur += tok; continue; }
            if (cur.trim() !== '') push();                      // word does not fit on this line: start a new one
            if (mw(cur + tok) <= maxW) { cur += tok; continue; }
            // one unbreakable word (long number, URL, CJK sentence...) wider than the line: break it by character
            for (const g of graphemes(tok)) {
                if (cur === '' || mw(cur + g) <= maxW) cur += g;
                else { push(); cur = g; }
            }
        }
        if (cur !== '' || !lines.length) push();
        return lines;
    }

    function hexToRgb(hex) {
        const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
        if (!m) return [17, 24, 39];
        const v = parseInt(m[1], 16);
        return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    }

    async function render(blocks, { newPage, pageOpt, micro }) {
        MICRO = micro || null;
        K = micro ? Math.min(9, Math.max(3, Math.round(30 / micro.s) / 10)) : 3;
        // Pure slide deck fast-path: preserve exact native slide dimensions edge-to-edge
        const metaBlk = blocks.find(b => b.k === 'meta') || {};
        const fmt = SIZES[pageOpt.fmt] ? pageOpt.fmt : 'a4';
        const wideTbl = blocks.some(b => b.k === 'tbl' && b.rows && b.rows[0] && b.rows[0].length >= 6);
        let o = pageOpt.o === 'l' ? 'l' : (pageOpt.o === 'auto' || pageOpt.fmt === 'fit') && wideTbl ? 'l' : 'p';
        let [pw, ph] = SIZES[fmt];
        if (o === 'l') [pw, ph] = [ph, pw];
        let pageFmtArg = fmt;
        // Honor native document page dimensions when user selected Fit/Auto
        if ((pageOpt.fmt === 'fit' || pageOpt.fmt === 'auto') && metaBlk.pw && metaBlk.ph) {
            pw = metaBlk.pw; ph = metaBlk.ph;
            o = pw > ph ? 'l' : 'p';
            pageFmtArg = [Math.min(pw, ph), Math.max(pw, ph)];
        }

        // Micro layout: the page is the logical size of one cell, with small margins instead of the document's own
        if (MICRO) { pw = MICRO.lw; ph = MICRO.lh; o = pw > ph ? 'l' : 'p'; pageFmtArg = [Math.min(pw, ph), Math.max(pw, ph)]; }
        const MT = MICRO ? MICRO.m : (metaBlk.mt || M), MB = MICRO ? MICRO.m : (metaBlk.mb || M), ML = MICRO ? MICRO.m : (metaBlk.ml || M), MR = MICRO ? MICRO.m : (metaBlk.mr || M);
        const UW = pw - ML - MR, LIM = ph - MB;
        let d = null, y = MT, pageNum = 0;

        const decoratePage = () => {
            if (!d || pageNum <= 1 || MICRO) return;
            if (metaBlk.header && LATIN.test(metaBlk.header)) {
                d.setFont('helvetica', 'normal'); d.setFontSize(8); d.setTextColor(120, 130, 145);
                d.text(metaBlk.header.slice(0, 75), ML, Math.max(18, MT - 18));
            }
            if (metaBlk.pageNumbers) {
                d.setFont('helvetica', 'normal'); d.setFontSize(8.5); d.setTextColor(120, 130, 145);
                const lbl = String(pageNum);
                d.text(lbl, pw / 2 - d.getTextWidth(lbl) / 2, ph - Math.max(18, MB - 22));
            }
        };

        const ensurePage = () => {
            if (!d) { d = newPage(pageFmtArg, o); pageNum = 1; y = MT; }
        };
        const brk = () => {
            d = newPage(pageFmtArg, o); pageNum++; y = MT;
            decoratePage();
        };

        // ----- measuring: PDF font metrics for supported text, device font for everything else -----
        const vecW = (t, f, st, size) => { ensurePage(); d.setFont(f, st); d.setFontSize(size); return d.getTextWidth(t); };
        const devW = (t, f, st, size) => { const g = mctx(); g.font = fontCss(f, st, size * 8); return g.measureText(t).width / 8; };
        const measurer = (safe, f, st, size) => safe ? (t => vecW(t, f, st, size)) : (t => devW(t, f, st, size));

        // ----- drawing one uniform line: real text or 216 DPI device-font image -----
        const drawLine = (line, x, top, lineH, size, f, st, safe, rtl, bg, w, color) => {
            if (!line) return;
            ensurePage();
            const colHex = color || '#111827';
            if (safe) {
                const [cr, cg, cb] = hexToRgb(colHex);
                d.setFont(f, st); d.setFontSize(size); d.setTextColor(cr, cg, cb);
                d.text(line, x, top + size * 0.85);
                return;
            }
            const PAD = 2, wpx = Math.max(2, Math.ceil((w + 2 * PAD) * K)), hpx = Math.max(2, Math.ceil(lineH * K));
            const c = document.createElement('canvas');
            c.width = wpx; c.height = hpx;
            const g = c.getContext('2d');
            if (!g) throw DE('MEM');
            g.fillStyle = bg || '#ffffff'; g.fillRect(0, 0, wpx, hpx);
            g.fillStyle = colHex; g.font = fontCss(f, st, size * K); g.textBaseline = 'alphabetic';
            if (rtl) { g.direction = 'rtl'; g.textAlign = 'right'; g.fillText(line, wpx - PAD * K, size * 0.85 * K); }
            else g.fillText(line, PAD * K, size * 0.85 * K);
            const url = c.toDataURL('image/png');
            c.width = c.height = 0;
            d.addImage(url, 'PNG', x - PAD, top, wpx / K, hpx / K, undefined, 'FAST');
        };

        // ----- drawing a rich multi-run line (bold/italic/underline/color/code inline) -----
        function runFontSpec(r, baseSp) {
            const f = r.mono ? 'courier' : (r.serif ? 'times' : baseSp.f);
            const st = r.bold && r.italic ? 'bolditalic' : r.bold ? 'bold' : r.italic ? 'italic' : 'normal';
            const size = (r.size || baseSp.s) * (r.sup || r.sub ? 0.72 : 1);
            return { f, st, size, color: r.color || baseSp.color || '#111827', underline: !!r.underline, sup: !!r.sup, sub: !!r.sub };
        }

        function drawRichLine(segRuns, x, top, lineH, baseSp, safe, rtl, bg, totalW) {
            ensurePage();
            if (safe) {
                let cx = x;
                for (const seg of segRuns) {
                    const rf = runFontSpec(seg, baseSp);
                    const [cr, cg, cb] = hexToRgb(rf.color);
                    d.setFont(rf.f, rf.st); d.setFontSize(rf.size); d.setTextColor(cr, cg, cb);
                    const baseY = top + baseSp.s * 0.85 + (rf.sup ? -baseSp.s * 0.28 : rf.sub ? baseSp.s * 0.16 : 0);
                    d.text(seg.t, cx, baseY);
                    const sw = d.getTextWidth(seg.t);
                    if (rf.underline) {
                        d.setDrawColor(cr, cg, cb); d.setLineWidth(0.5);
                        d.line(cx, baseY + 1.5, cx + sw, baseY + 1.5);
                    }
                    cx += sw;
                }
                return;
            }
            // Non-Latin rich line: composite all styled runs on a single 216 DPI canvas so OpenType shaping works
            const PAD = 2, wpx = Math.max(2, Math.ceil((totalW + 2 * PAD) * K)), hpx = Math.max(2, Math.ceil(lineH * K));
            const c = document.createElement('canvas');
            c.width = wpx; c.height = hpx;
            const g = c.getContext('2d');
            if (!g) throw DE('MEM');
            g.fillStyle = bg || '#ffffff'; g.fillRect(0, 0, wpx, hpx);
            g.textBaseline = 'alphabetic';
            let cx = PAD * K;
            if (rtl) {
                g.direction = 'rtl'; g.textAlign = 'right';
                cx = wpx - PAD * K;
            }
            for (const seg of segRuns) {
                const rf = runFontSpec(seg, baseSp);
                g.font = fontCss(rf.f, rf.st, rf.size * K);
                g.fillStyle = rf.color;
                const by = (baseSp.s * 0.85 + (rf.sup ? -baseSp.s * 0.28 : rf.sub ? baseSp.s * 0.16 : 0)) * K;
                g.fillText(seg.t, cx, by);
                const sw = g.measureText(seg.t).width;
                if (rf.underline) {
                    g.fillRect(rtl ? cx - sw : cx, by + 1.5 * K, sw, Math.max(1, 0.5 * K));
                }
                cx += rtl ? -sw : sw;
            }
            const url = c.toDataURL('image/png');
            c.width = c.height = 0;
            d.addImage(url, 'PNG', x - PAD, top, wpx / K, hpx / K, undefined, 'FAST');
        }

        function wrapRichRuns(runs, maxW, baseSp, safe) {
            // Split runs into word/whitespace tokens preserving run attributes
            const tokens = [];
            for (const r of runs) {
                const clean = cleanText(r.t).replace(/\t/g, '    ');
                for (const part of clean.split(/(\s+)/)) {
                    if (!part) continue;
                    tokens.push({ ...r, t: part });
                }
            }
            const lines = [];
            let cur = [], curW = 0;
            const segW = seg => {
                const rf = runFontSpec(seg, baseSp);
                return safe ? vecW(seg.t, rf.f, rf.st, rf.size) : devW(seg.t, rf.f, rf.st, rf.size);
            };
            const push = () => {
                while (cur.length && /^\s+$/.test(cur[cur.length - 1].t)) { curW -= cur[cur.length - 1]._w; cur.pop(); }
                if (cur.length) lines.push({ segs: cur, w: Math.max(0, curW) });
                cur = []; curW = 0;
            };
            for (const tok of tokens) {
                if (/^\s+$/.test(tok.t)) {
                    if (!cur.length) continue;
                    const w = segW(tok);
                    cur.push({ ...tok, _w: w }); curW += w;
                    continue;
                }
                const w = segW(tok);
                if (curW + w <= maxW || !cur.length) {
                    if (w <= maxW) { cur.push({ ...tok, _w: w }); curW += w; continue; }
                    // Break oversized word by grapheme
                    let piece = '';
                    for (const g of graphemes(tok.t)) {
                        const pw2 = segW({ ...tok, t: piece + g });
                        if (piece && curW + pw2 > maxW) {
                            const w1 = segW({ ...tok, t: piece });
                            cur.push({ ...tok, t: piece, _w: w1 }); curW += w1;
                            push(); piece = g;
                        } else piece += g;
                    }
                    if (piece) { const w2 = segW({ ...tok, t: piece }); cur.push({ ...tok, t: piece, _w: w2 }); curW += w2; }
                } else {
                    push();
                    if (w <= maxW) { cur.push({ ...tok, _w: w }); curW += w; }
                    else {
                        let piece = '';
                        for (const g of graphemes(tok.t)) {
                            const pw2 = segW({ ...tok, t: piece + g });
                            if (piece && pw2 > maxW) {
                                const w1 = segW({ ...tok, t: piece });
                                cur.push({ ...tok, t: piece, _w: w1 }); curW += w1;
                                push(); piece = g;
                            } else piece += g;
                        }
                        if (piece) { const w2 = segW({ ...tok, t: piece }); cur.push({ ...tok, t: piece, _w: w2 }); curW += w2; }
                    }
                }
            }
            if (cur.length || !lines.length) push();
            return lines;
        }

        // ----- tables (supports plain strings AND rich cells with colSpan/bg/bold/align) -----
        function drawTable(blk) {
            ensurePage();
            const rawRows = blk.rows;
            const normCell = c => typeof c === 'string'
                ? { t: cleanText(c).replace(/\t/g, ' ').replace(/[ \t]+\n/g, '\n').trim(), colSpan: 1 }
                : {
                    t: cleanText(c && c.t).replace(/\t/g, ' ').replace(/[ \t]+\n/g, '\n').trim(),
                    colSpan: Math.max(1, (c && c.colSpan) || 1),
                    bg: c && c.bg, bold: !!(c && c.bold), align: c && c.align
                };
            const rows = rawRows.map(r => r.map(normCell));
            const cols = Math.max(1, ...rows.map(r => r.reduce((s, c) => s + c.colSpan, 0)));
            const pad = MICRO ? 1.8 : 4.5;

            // Detect numeric columns on simple 1-span cells
            const numCol = Array.from({ length: cols }, (_, ci) => {
                const vals = rows.slice(1).map(r => r[ci] && r[ci].colSpan === 1 ? r[ci].t : '').filter(Boolean);
                return vals.length >= 2 && vals.filter(v => NUMERIC.test(v)).length / vals.length >= 0.7;
            });

            const cellW = (txt, bold, fs) => { const safe = LATIN.test(txt); return measurer(safe, 'helvetica', bold ? 'bold' : 'normal', fs); };

            const layout = fs => {
                if (blk.colWidths && blk.colWidths.length === cols) {
                    const sum = blk.colWidths.reduce((a, b) => a + b, 0) || 1;
                    return blk.colWidths.map(v => (v / sum) * UW);
                }
                const mn = Array(cols).fill(0), ideal = Array(cols).fill(0);
                rows.slice(0, 250).forEach((r, ri) => {
                    let ci = 0;
                    for (const c of r) {
                        if (c.colSpan === 1 && ci < cols && c.t) {
                            const mw = cellW(c.t, ri === 0 || c.bold, fs);
                            for (const ln of c.t.split('\n')) {
                                ideal[ci] = Math.max(ideal[ci], mw(ln));
                                for (const w of ln.split(/\s+/)) if (w) mn[ci] = Math.max(mn[ci], mw(w));
                            }
                        }
                        ci += c.colSpan;
                    }
                });
                const minW = mn.map(v => Math.ceil(v) + 2 * pad + 1), idealW = ideal.map((v, i) => Math.max(Math.ceil(v) + 2 * pad + 2, minW[i], 24));
                const sMin = minW.reduce((a, v) => a + v, 0), sIdeal = idealW.reduce((a, v) => a + v, 0);
                if (sMin > UW) return null;
                if (sIdeal <= UW) return idealW.map(v => v + (UW - sIdeal) * v / sIdeal);
                const need = sIdeal - sMin, room = UW - sMin;
                return idealW.map((v, i) => minW[i] + room * (v - minW[i]) / need);
            };

            let fs = cols > 7 ? 7.5 : cols > 5 ? 8.5 : 9.5, widths = null;
            while (!(widths = layout(fs))) {
                if (fs <= 5.5) { widths = Array(cols).fill(UW / cols); break; }
                fs -= 0.5;
            }
            const lhT = fs * (MICRO ? 1.12 : 1.28);
            const prepared = rows.map((r, ri) => {
                let ci = 0;
                return r.map(c => {
                    const span = Math.min(c.colSpan, Math.max(1, cols - ci));
                    let cw = 0;
                    for (let k = 0; k < span; k++) cw += widths[ci + k] || 0;
                    const startCi = ci;
                    ci += span;
                    const safe = LATIN.test(c.t), st = (ri === 0 || c.bold) ? 'bold' : 'normal';
                    const mw = measurer(safe, 'helvetica', st, fs);
                    const lines = c.t ? c.t.split('\n').flatMap(p => wrapText(p, Math.max(8, cw - 2 * pad), mw, false)) : [''];
                    return { lines, safe, st, rtl: !safe && isRtl(c.t), mw, cw, bg: c.bg, align: c.align, right: c.align === 'right' || (!c.align && span === 1 && numCol[startCi]), center: c.align === 'center' };
                });
            });
            const maxChunk = Math.max(1, Math.floor((ph - MT - MB - 2 * pad) / lhT));

            const chunk = (ri, off, count) => {
                const rh = count * lhT + 2 * pad, head = ri === 0;
                let cx = ML;
                prepared[ri].forEach(c => {
                    const bgHex = c.bg || (head ? '#eef2f7' : (ri % 2 === 0 ? '#f8fafc' : '#ffffff'));
                    d.setDrawColor(203, 213, 225); d.setLineWidth(0.5);
                    if (bgHex !== '#ffffff') {
                        const [r, g, b] = hexToRgb(bgHex);
                        d.setFillColor(r, g, b);
                        d.rect(cx, y, c.cw, rh, 'FD');
                    } else {
                        d.rect(cx, y, c.cw, rh, 'S');
                    }
                    c.lines.slice(off, off + count).forEach((ln, li) => {
                        if (!ln) return;
                        const w = c.mw(ln);
                        let x = cx + pad;
                        if (c.center) x = cx + Math.max(pad, (c.cw - w) / 2);
                        else if (c.right || c.rtl) x = cx + c.cw - pad - w;
                        drawLine(ln, x, y + pad + li * lhT, lhT, fs, 'helvetica', c.st, c.safe, c.rtl, bgHex, w);
                    });
                    cx += c.cw;
                });
                y += rh;
            };
            const rowLines = ri => Math.max(1, ...prepared[ri].map(c => c.lines.length));

            for (let ri = 0; ri < prepared.length; ri++) {
                let off = 0, left = rowLines(ri);
                while (left > 0) {
                    const avail = Math.floor((LIM - y - 2 * pad) / lhT);
                    if (avail >= left) { chunk(ri, off, left); break; }
                    if (y > MT && left <= maxChunk) { brk(); if (ri > 0) chunk(0, 0, rowLines(0)); continue; }
                    if (avail < 1) { brk(); if (ri > 0) chunk(0, 0, rowLines(0)); continue; }
                    chunk(ri, off, avail); off += avail; left -= avail;
                    brk(); if (ri > 0) chunk(0, 0, rowLines(0));
                }
            }
            y += MICRO ? 4 : 10;
        }

        // ----- TOC row with dot leader & right-aligned page number -----
        function drawToc(b) {
            ensurePage();
            const f = b.serif ? 'times' : 'helvetica';
            const size = b.size || (b.lvl === 0 ? 11.5 : 10.5);
            const st = b.bold || b.lvl === 0 ? 'bold' : 'normal';
            const lh = size * (MICRO ? 1.18 : 1.48);
            if (y + lh > LIM) brk();
            const ind = Math.min(UW * 0.35, (b.lvl || 0) * 16);
            const title = cleanText(b.t);
            const page = cleanText(b.page || '');
            const safeT = LATIN.test(title), safeP = LATIN.test(page);
            const mwT = measurer(safeT, f, st, size), mwP = measurer(safeP, f, 'normal', size);
            const pwTxt = page ? mwP(page) + 12 : 0;
            const maxTitleW = Math.max(40, UW - ind - pwTxt);
            const lines = wrapText(title, maxTitleW, mwT, false);
            lines.forEach((ln, li) => {
                if (y + lh > LIM) brk();
                const lw = mwT(ln);
                drawLine(ln, ML + ind, y, lh, size, f, st, safeT, !safeT && isRtl(ln), '#ffffff', lw);
                if (li === lines.length - 1 && page) {
                    const px = ML + UW - mwP(page);
                    // Dot leader
                    const dotStart = ML + ind + lw + 6;
                    const dotEnd = px - 6;
                    if (dotEnd > dotStart + 8) {
                        d.setFont('helvetica', 'normal'); d.setFontSize(size); d.setTextColor(160, 170, 185);
                        const dotW = d.getTextWidth(' .');
                        const count = Math.floor((dotEnd - dotStart) / dotW);
                        if (count > 0) d.text(' .'.repeat(count), dotStart, y + size * 0.85);
                    }
                    drawLine(page, px, y, lh, size, f, 'normal', safeP, false, '#ffffff', mwP(page));
                }
                y += lh;
            });
            y += 2;
        }

        // ----- paragraphs, headings, quotes, code -----
        function drawText(b) {
            ensurePage();
            const sp = spec(b);
            if (b.size) sp.s = b.size;
            if (b.lh) sp.lh = MICRO ? Math.min(b.lh, MICRO.lead) : b.lh;
            if (b.color) sp.color = b.color;
            if (b.k === 'quote') { sp.st = 'italic'; sp.s = Math.max(9.5, sp.s - 0.5); sp.color = '#334155'; }
            const lh = sp.s * sp.lh;
            if (b.spaceBefore && y > MT) y += MICRO ? Math.min(3, b.spaceBefore) : Math.min(28, b.spaceBefore);
            if (b.k === 'h' && y > MT && y + lh * 3.2 > LIM) brk();
            if (b.k === 'h' && b.t && b.t.trim()) { ensurePage(); if (d.outline) d.outline.add(null, b.t.replace(/\s+/g, ' ').trim().slice(0, 80), { pageNumber: d.internal.getCurrentPageInfo().pageNumber }); }

            const bgHex = b.bg || (b.k === 'quote' ? '#f8fafc' : '#ffffff');
            const extraIndent = (b.indentLeft || 0) + (b.k === 'quote' ? 14 : 0);

            // Multi-run inline rich paragraph path
            if (b.runs && b.runs.length && b.k === 'p' && !b.t.includes('\n')) {
                const fullClean = cleanText(b.t);
                const safe = LATIN.test(fullClean), rtl = !safe && isRtl(fullClean);
                let marker = b.marker ? cleanText(b.marker) : '';
                const mwBase = measurer(safe, sp.f, sp.st, sp.s);
                const hang = marker ? mwBase(marker + ' ') : 0;
                const indent = Math.min(UW / 2, extraIndent + (b.lvl || 0) * 18 + (marker ? 4 : 0));
                const maxW = Math.max(24, UW - indent - hang);
                const richLines = wrapRichRuns(b.runs, maxW, sp, safe);
                richLines.forEach((rl, li) => {
                    if (y + lh > LIM) brk();
                    const fli = li === 0 && !marker ? (b.firstLineIndent || 0) : 0;
                    let x = ML + indent + hang + fli;
                    if (!marker) {
                        const al = b.align || '';
                        if (al === 'center') x = ML + indent + Math.max(0, (maxW - rl.w) / 2);
                        else if (al === 'right' || al === 'end' || (rtl && !al)) x = ML + indent + Math.max(0, maxW - rl.w);
                    }
                    if (bgHex !== '#ffffff') {
                        const [r, g, bl] = hexToRgb(bgHex);
                        d.setFillColor(r, g, bl);
                        d.rect(ML + indent - 2, y - 1, UW - indent + 4, lh + 2, 'F');
                    }
                    if (marker && li === 0) drawLine(marker, ML + indent, y, lh, sp.s, sp.f, sp.st, safe, rtl, bgHex, mwBase(marker), sp.color);
                    drawRichLine(rl.segs, x, y, lh, sp, safe, rtl, bgHex, rl.w);
                    y += lh;
                });
                if (b.borderBottom) {
                    d.setDrawColor(203, 213, 225); d.setLineWidth(0.75);
                    d.line(ML, y + 2, ML + UW, y + 2); y += 5;
                }
                y += b.spaceAfter != null ? (MICRO ? Math.min(b.spaceAfter, MICRO.gap + 1) : b.spaceAfter) : sp.gap;
                return;
            }

            const text = cleanText(b.t).replace(/\t/g, '    ');
            let pendingMarker = b.marker || '';
            const quoteStartY = y;
            for (const para of text.split('\n')) {
                if (para === '' && !pendingMarker) { const bl = MICRO ? lh * 0.5 : lh; if (y + bl > LIM) brk(); y += bl; continue; }
                const safe = LATIN.test(para), rtl = !safe && isRtl(para);
                const mw = measurer(safe, sp.f, sp.st, sp.s);
                let marker = '', rest = para, hang = 0, lm = null;
                if (pendingMarker) { marker = cleanText(pendingMarker); pendingMarker = ''; lm = [marker]; }
                else lm = !sp.mono && b.k === 'p' && /^(\u2022|[-\u2013*]|\d{1,3}[.)]|[A-Za-z][.)])\s+/.exec(para);
                if (lm && !marker) { marker = lm[1]; rest = para.slice(lm[0].length); }
                if (lm) hang = mw(marker + ' ');
                const indent = Math.min(UW / 2, extraIndent + (b.lvl || 0) * 18 + (lm ? 4 : 0));
                const maxW = Math.max(20, UW - indent - hang);
                const lines = wrapText(rest, maxW, mw, !!sp.mono);
                lines.forEach((ln, li) => {
                    if (y + lh > LIM) brk();
                    const w = mw(ln);
                    const fli = li === 0 && !lm && b.k === 'p' ? (b.firstLineIndent || 0) : 0;
                    let x = ML + indent + hang + fli;
                    if (!lm) {
                        const al = b.align || '';
                        if (al === 'center') x = ML + indent + Math.max(0, (maxW - w) / 2);
                        else if (al === 'right' || al === 'end' || (rtl && !al) || (rtl && al === 'left')) x = ML + indent + Math.max(0, maxW - w);
                    }
                    if (bgHex !== '#ffffff') {
                        const [r, g, bl] = hexToRgb(bgHex);
                        d.setFillColor(r, g, bl);
                        d.rect(ML + indent - 4, y - 1, UW - indent + 6, lh + 2, 'F');
                    }
                    if (b.k === 'quote') {
                        d.setFillColor(148, 163, 184);
                        d.rect(ML + 4, y - 1, 2.5, lh + 2, 'F');
                    }
                    if (lm && li === 0) drawLine(marker, ML + indent, y, lh, sp.s, sp.f, sp.st, safe, rtl, bgHex, mw(marker), sp.color);
                    drawLine(ln, x, y, lh, sp.s, sp.f, sp.st, safe, rtl, bgHex, w, sp.color);
                    y += lh;
                });
            }
            if (b.borderBottom) {
                d.setDrawColor(203, 213, 225); d.setLineWidth(0.75);
                d.line(ML, y + 2, ML + UW, y + 2); y += 5;
            }
            y += b.spaceAfter != null ? (MICRO ? Math.min(b.spaceAfter, MICRO.gap + 1) : b.spaceAfter) : sp.gap;
        }

        let n = 0;
        for (const b of blocks) {
            if (++n % 20 === 0) await tick();
            if (b.k === 'meta') continue;
            if (b.k === 'slide') {
                const sw = b.ptW || 720, sh = b.ptH || 405;
                const so = sw >= sh ? 'l' : 'p';
                const sFmt = [Math.min(sw, sh), Math.max(sw, sh)];
                d = newPage(sFmt, so); pageNum++;
                const W = d.internal.pageSize.getWidth(), H = d.internal.pageSize.getHeight();
                d.addImage(b.url, b.url.startsWith('data:image/png') ? 'PNG' : 'JPEG', 0, 0, W, H, undefined, 'FAST');
                y = H;
                continue;
            }
            if (b.k === 'pb') { if (d && y > MT) brk(); continue; }
            if (b.k === 'hr') {
                ensurePage();
                if (y + 12 > LIM) brk();
                d.setDrawColor(203, 213, 225); d.setLineWidth(0.75);
                d.line(ML, y + 4, ML + UW, y + 4);
                y += MICRO ? 7 : 14;
                continue;
            }
            if (b.k === 'toc') { drawToc(b); continue; }
            if (b.k === 'img') {
                if (!b.w || !b.h) continue;
                ensurePage();
                if (b.fullPage) {
                    const gm = MICRO ? 2 * MICRO.m : 32, maxW = pw - gm, maxH = ph - gm;
                    const scale = Math.min(maxW / b.w, maxH / b.h);
                    const w = b.w * scale, h = b.h * scale;
                    d.addImage(b.url, b.url.startsWith('data:image/png') ? 'PNG' : 'JPEG', (pw - w) / 2, (ph - h) / 2, w, h, undefined, 'FAST');
                    y = ph;
                    continue;
                }
                const maxH = (ph - MT - MB) * 0.72;
                let targetW = b.ptW || b.w, targetH = b.ptH || b.h;
                const scale = Math.min(UW / targetW, maxH / targetH, 1);
                const w = targetW * scale, h = targetH * scale;
                if (y > MT && y + h > LIM) brk();
                d.addImage(b.url, b.url.startsWith('data:image/png') ? 'PNG' : 'JPEG', ML + (UW - w) / 2, y, w, h, undefined, 'FAST');
                y += h + (MICRO ? 4 : 10);
                continue;
            }
            if (b.k === 'tbl' && b.rows && b.rows.length) { drawTable(b); continue; }
            drawText(b);
        }
    }

    window.DocConv = { DOC_EXTS, IMG_EXTS: IMG, classify, group, unsupportedMsg, toBlocks, render, XLSX_URL };
})();
