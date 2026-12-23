'use strict';
// FSSlideRenderer: High-fidelity Canvas2D Slide Compositor for PPTX/PPTM/PPSX and legacy PPT/PPS.
// Renders each slide at its native aspect ratio (16:9, 4:3, custom) preserving backgrounds, theme colors,
// positioned shapes, rich text runs, bullets, pictures, tables, and charts.
(() => {
    const EMU_PT = 12700;
    const DEFAULT_W = 720, DEFAULT_H = 405; // 16:9 widescreen in points
    const FAM = {
        sans: '"Segoe UI", "Liberation Sans", "Noto Sans", Helvetica, Arial, sans-serif',
        serif: 'Georgia, "Liberation Serif", "Noto Serif", "Times New Roman", serif',
        mono: '"Courier New", "Liberation Mono", Menlo, monospace'
    };

    const localName = n => n && (n.localName || (n.nodeName || '').split(':').pop());
    const byLocal = (r, name) => {
        const out = []; if (!r) return out;
        for (const el of r.getElementsByTagName('*')) if (localName(el) === name) out.push(el);
        return out;
    };
    const firstLocal = (r, name) => {
        if (!r) return null;
        for (const el of r.getElementsByTagName('*')) if (localName(el) === name) return el;
        return null;
    };
    const directChildren = (r, name) => {
        const out = []; if (!r) return out;
        for (const el of r.children) if (localName(el) === name) out.push(el);
        return out;
    };
    const attrLocal = (el, name) => {
        if (!el || !el.attributes) return '';
        for (const a of el.attributes) if (a.localName === name || a.name === name || a.name.endsWith(':' + name)) return a.value;
        return '';
    };
    const parseXml = s => new DOMParser().parseFromString(s, 'application/xml');

    function hexRgb(hex) {
        const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
        if (!m) return [0, 0, 0];
        const v = parseInt(m[1], 16);
        return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    }
    function rgbHex(r, g, b) {
        const c = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
        return '#' + c(r) + c(g) + c(b);
    }
    function applyColorMods(hex, el) {
        let [r, g, b] = hexRgb(hex);
        const lumMod = firstLocal(el, 'lumMod'), lumOff = firstLocal(el, 'lumOff');
        const tint = firstLocal(el, 'tint'), shade = firstLocal(el, 'shade');
        if (lumMod) {
            const f = (+attrLocal(lumMod, 'val') || 100000) / 100000;
            r *= f; g *= f; b *= f;
        }
        if (lumOff) {
            const o = (+attrLocal(lumOff, 'val') || 0) / 100000 * 255;
            r += o; g += o; b += o;
        }
        if (tint) {
            const f = (+attrLocal(tint, 'val') || 100000) / 100000;
            r = r * f + 255 * (1 - f); g = g * f + 255 * (1 - f); b = b * f + 255 * (1 - f);
        }
        if (shade) {
            const f = (+attrLocal(shade, 'val') || 100000) / 100000;
            r *= f; g *= f; b *= f;
        }
        const alpha = firstLocal(el, 'alpha');
        const a = alpha ? (+attrLocal(alpha, 'val') || 100000) / 100000 : 1;
        if (a < 0.99) return `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${a.toFixed(2)})`;
        return rgbHex(r, g, b);
    }

    const DEFAULT_THEME = {
        dk1: '#111827', lt1: '#ffffff', dk2: '#1f2937', lt2: '#f3f4f6',
        tx1: '#111827', bg1: '#ffffff', tx2: '#374151', bg2: '#f3f4f6',
        accent1: '#2563eb', accent2: '#ea580c', accent3: '#16a34a',
        accent4: '#9333ea', accent5: '#0891b2', accent6: '#eab308',
        hlink: '#2563eb', folHlink: '#7c3aed'
    };

    function parseTheme(xmlStr) {
        const map = Object.assign({}, DEFAULT_THEME);
        if (!xmlStr) return map;
        try {
            const doc = parseXml(xmlStr);
            const cs = firstLocal(doc, 'clrScheme');
            if (!cs) return map;
            for (const ch of cs.children) {
                const k = localName(ch);
                const srgb = firstLocal(ch, 'srgbClr'), sys = firstLocal(ch, 'sysClr');
                const val = srgb ? attrLocal(srgb, 'val') : (sys ? (attrLocal(sys, 'lastClr') || attrLocal(sys, 'val')) : '');
                if (/^[0-9a-f]{6}$/i.test(val)) map[k] = '#' + val;
            }
            map.tx1 = map.dk1; map.bg1 = map.lt1; map.tx2 = map.dk2; map.bg2 = map.lt2;
        } catch {}
        return map;
    }

    function resolveColor(parent, theme) {
        if (!parent) return null;
        const srgb = firstLocal(parent, 'srgbClr');
        if (srgb) {
            const v = attrLocal(srgb, 'val');
            if (/^[0-9a-f]{6}$/i.test(v)) return applyColorMods('#' + v, srgb);
        }
        const scheme = firstLocal(parent, 'schemeClr');
        if (scheme) {
            const v = attrLocal(scheme, 'val');
            const base = theme[v] || DEFAULT_THEME[v] || '#111827';
            return applyColorMods(base, scheme);
        }
        const prst = firstLocal(parent, 'prstClr');
        if (prst) {
            const v = attrLocal(prst, 'val');
            if (v) return v;
        }
        return null;
    }

    function resolveFill(node, theme) {
        if (!node) return null;
        if (directChildren(node, 'noFill').length) return { type: 'none' };
        const solid = directChildren(node, 'solidFill')[0];
        if (solid) {
            const col = resolveColor(solid, theme);
            return col ? { type: 'solid', color: col } : null;
        }
        const grad = directChildren(node, 'gradFill')[0];
        if (grad) {
            const stops = [];
            for (const gs of byLocal(grad, 'gs')) {
                const pos = (+attrLocal(gs, 'pos') || 0) / 100000;
                const col = resolveColor(gs, theme);
                if (col) stops.push({ pos: Math.max(0, Math.min(1, pos)), color: col });
            }
            stops.sort((a, b) => a.pos - b.pos);
            const lin = firstLocal(grad, 'lin');
            const ang = lin ? (+attrLocal(lin, 'ang') || 0) / 60000 : 90;
            if (stops.length >= 2) return { type: 'grad', stops, ang };
            if (stops.length === 1) return { type: 'solid', color: stops[0].color };
        }
        const blip = directChildren(node, 'blipFill')[0];
        if (blip) {
            const b = firstLocal(blip, 'blip');
            const rid = b && (attrLocal(b, 'embed') || attrLocal(b, 'link'));
            if (rid) return { type: 'img', rid };
        }
        return null;
    }

    function applyFill(g, fill, x, y, w, h, imgMap) {
        if (!fill || fill.type === 'none') return false;
        if (fill.type === 'solid') {
            g.fillStyle = fill.color;
            return true;
        }
        if (fill.type === 'grad') {
            const rad = (fill.ang || 0) * Math.PI / 180;
            const cx = x + w / 2, cy = y + h / 2, dx = Math.cos(rad) * w / 2, dy = Math.sin(rad) * h / 2;
            const gr = g.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
            fill.stops.forEach(s => gr.addColorStop(s.pos, s.color));
            g.fillStyle = gr;
            return true;
        }
        if (fill.type === 'img' && imgMap && imgMap[fill.rid]) {
            g.drawImage(imgMap[fill.rid], x, y, w, h);
            return false;
        }
        return false;
    }

    function getXfrm(el) {
        const xf = firstLocal(el, 'xfrm');
        if (!xf) return null;
        const off = firstLocal(xf, 'off'), ext = firstLocal(xf, 'ext');
        if (!off || !ext) return null;
        return {
            x: (+attrLocal(off, 'x') || 0) / EMU_PT,
            y: (+attrLocal(off, 'y') || 0) / EMU_PT,
            w: (+attrLocal(ext, 'cx') || 0) / EMU_PT,
            h: (+attrLocal(ext, 'cy') || 0) / EMU_PT,
            rot: (+attrLocal(xf, 'rot') || 0) / 60000
        };
    }

    function isDarkColor(col) {
        if (!col || !col.startsWith('#')) return false;
        const [r, g, b] = hexRgb(col);
        return (r * 0.299 + g * 0.587 + b * 0.114) < 120;
    }

    function drawRoundedRect(g, x, y, w, h, r) {
        r = Math.min(r, w / 2, h / 2);
        g.beginPath();
        g.moveTo(x + r, y);
        g.arcTo(x + w, y, x + w, y + h, r);
        g.arcTo(x + w, y + h, x, y + h, r);
        g.arcTo(x, y + h, x, y, r);
        g.arcTo(x, y, x + w, y, r);
        g.closePath();
    }

    function drawTextBody(g, txBody, box, theme, defaultColor, isTitle, isSub, S) {
        if (!txBody || box.w < 4 || box.h < 4) return;
        const bodyPr = firstLocal(txBody, 'bodyPr');
        const padL = bodyPr && attrLocal(bodyPr, 'lIns') ? (+attrLocal(bodyPr, 'lIns') / EMU_PT) : 7;
        const padR = bodyPr && attrLocal(bodyPr, 'rIns') ? (+attrLocal(bodyPr, 'rIns') / EMU_PT) : 7;
        const padT = bodyPr && attrLocal(bodyPr, 'tIns') ? (+attrLocal(bodyPr, 'tIns') / EMU_PT) : 4;
        const padB = bodyPr && attrLocal(bodyPr, 'bIns') ? (+attrLocal(bodyPr, 'bIns') / EMU_PT) : 4;
        const anchor = bodyPr ? attrLocal(bodyPr, 'anchor') : '';

        const innerW = Math.max(10, (box.w - padL - padR) * S);
        const paras = directChildren(txBody, 'p');
        const layoutLines = [];
        let numIdx = 0;

        for (const p of paras) {
            const pPr = directChildren(p, 'pPr')[0];
            const algn = pPr ? (attrLocal(pPr, 'algn') || (isTitle ? 'l' : 'l')) : (isTitle ? 'l' : 'l');
            const lvl = pPr ? (+attrLocal(pPr, 'lvl') || 0) : 0;
            const buNone = pPr && !!firstLocal(pPr, 'buNone');
            const buCharEl = pPr && firstLocal(pPr, 'buChar');
            const buAuto = pPr && firstLocal(pPr, 'buAutoNum');
            let bullet = '';
            if (!buNone && !isTitle) {
                if (buCharEl) bullet = attrLocal(buCharEl, 'char') || '•';
                else if (buAuto) bullet = (++numIdx) + '.';
            }
            const spcBefEl = pPr && firstLocal(pPr, 'spcBef');
            const spcBefPts = spcBefEl && firstLocal(spcBefEl, 'spcPts') ? (+attrLocal(firstLocal(spcBefEl, 'spcPts'), 'val') / 100) : 0;
            const spcAftEl = pPr && firstLocal(pPr, 'spcAft');
            const spcAftPts = spcAftEl && firstLocal(spcAftEl, 'spcPts') ? (+attrLocal(firstLocal(spcAftEl, 'spcPts'), 'val') / 100) : 4;

            const defSz = isTitle ? 32 : isSub ? 20 : Math.max(12, 17 - lvl * 2);
            const runs = [];
            for (const ch of p.children) {
                const ln = localName(ch);
                if (ln === 'r' || ln === 'fld') {
                    const tEl = firstLocal(ch, 't');
                    const txt = tEl ? tEl.textContent : '';
                    if (!txt) continue;
                    const rPr = directChildren(ch, 'rPr')[0];
                    const szAttr = rPr && attrLocal(rPr, 'sz');
                    const sz = szAttr ? (+szAttr / 100) : defSz;
                    const bold = rPr ? (attrLocal(rPr, 'b') === '1' || attrLocal(rPr, 'b') === 'true') : isTitle;
                    const italic = rPr ? (attrLocal(rPr, 'i') === '1' || attrLocal(rPr, 'i') === 'true') : false;
                    const solid = rPr && directChildren(rPr, 'solidFill')[0];
                    const color = (solid && resolveColor(solid, theme)) || defaultColor;
                    runs.push({ txt, sz, bold, italic, color });
                } else if (ln === 'br') {
                    runs.push({ txt: '\n', sz: defSz, bold: false, italic: false, color: defaultColor });
                }
            }
            if (!runs.length) {
                layoutLines.push({ tokens: [], maxSz: defSz * 0.55, algn, indent: 0, spcBef: 0, spcAft: 2 });
                continue;
            }
            const indentPx = (lvl * 18 + (bullet ? 14 : 0)) * S;
            const availW = Math.max(20, innerW - indentPx);

            // Word-wrap runs into visual lines
            const flatToks = [];
            if (bullet) flatToks.push({ txt: bullet + ' ', sz: runs[0].sz, bold: runs[0].bold, italic: false, color: runs[0].color, isBullet: true });
            for (const r of runs) {
                if (r.txt === '\n') { flatToks.push({ br: true, sz: r.sz }); continue; }
                for (const part of r.txt.split(/(\s+)/)) {
                    if (!part) continue;
                    flatToks.push({ txt: part, sz: r.sz, bold: r.bold, italic: r.italic, color: r.color });
                }
            }

            let cur = [], curW = 0, curMax = defSz, firstLine = true;
            const flushLine = () => {
                layoutLines.push({
                    tokens: cur, maxSz: curMax, algn,
                    indent: firstLine ? Math.max(0, indentPx - (bullet ? 14 * S : 0)) : indentPx,
                    spcBef: firstLine ? spcBefPts * S : 0,
                    spcAft: 0
                });
                cur = []; curW = 0; curMax = defSz; firstLine = false;
            };

            for (const tk of flatToks) {
                if (tk.br) { flushLine(); continue; }
                g.font = `${tk.italic ? 'italic ' : ''}${tk.bold ? 'bold ' : ''}${tk.sz * S}px ${FAM.sans}`;
                const tw = g.measureText(tk.txt).width;
                if (cur.length && !/^\s+$/.test(tk.txt) && curW + tw > availW) {
                    flushLine();
                }
                if (!cur.length && /^\s+$/.test(tk.txt)) continue;
                cur.push({ ...tk, w: tw });
                curW += tw;
                if (tk.sz > curMax) curMax = tk.sz;
            }
            if (cur.length) flushLine();
            if (layoutLines.length) layoutLines[layoutLines.length - 1].spcAft = spcAftPts * S;
        }

        // Compute total height for vertical alignment (top / ctr / b)
        let totalH = 0;
        for (const ln of layoutLines) totalH += ln.spcBef + ln.maxSz * 1.24 * S + ln.spcAft;
        const innerH = (box.h - padT - padB) * S;
        let y = (box.y + padT) * S;
        if (anchor === 'ctr') y += Math.max(0, (innerH - totalH) / 2);
        else if (anchor === 'b') y += Math.max(0, innerH - totalH);

        g.save();
        g.beginPath();
        g.rect(box.x * S, box.y * S, box.w * S, box.h * S);
        g.clip();
        g.textBaseline = 'alphabetic';

        for (const ln of layoutLines) {
            y += ln.spcBef;
            const lh = ln.maxSz * 1.24 * S;
            const lineW = ln.tokens.reduce((a, t) => a + t.w, 0);
            let x = (box.x + padL) * S + ln.indent;
            if (ln.algn === 'ctr') x = (box.x + padL) * S + Math.max(0, (innerW - lineW) / 2);
            else if (ln.algn === 'r') x = (box.x + box.w - padR) * S - lineW;
            const baseY = y + ln.maxSz * 0.96 * S;
            for (const tk of ln.tokens) {
                g.font = `${tk.italic ? 'italic ' : ''}${tk.bold ? 'bold ' : ''}${tk.sz * S}px ${FAM.sans}`;
                g.fillStyle = tk.color;
                g.fillText(tk.txt, x, baseY);
                x += tk.w;
            }
            y += lh + ln.spcAft;
            if (y > (box.y + box.h) * S + 4) break;
        }
        g.restore();
    }

    function drawSlideTable(g, tbl, box, theme, S) {
        const gridCols = byLocal(firstLocal(tbl, 'tblGrid'), 'gridCol').map(c => (+attrLocal(c, 'w') || 0) / EMU_PT);
        const trs = directChildren(tbl, 'tr');
        if (!trs.length) return;
        const nCols = Math.max(gridCols.length, ...trs.map(tr => directChildren(tr, 'tc').length), 1);
        const sumW = gridCols.reduce((a, b) => a + b, 0);
        const colW = sumW > 0 ? gridCols.map(w => (w / sumW) * box.w) : Array(nCols).fill(box.w / nCols);
        const rowH = trs.map(tr => (+attrLocal(tr, 'h') || 0) / EMU_PT);
        const sumH = rowH.reduce((a, b) => a + b, 0);
        const heights = sumH > 0 ? rowH.map(h => (h / sumH) * box.h) : Array(trs.length).fill(box.h / trs.length);

        let cy = box.y;
        trs.forEach((tr, ri) => {
            const rh = heights[ri] || 24;
            let cx = box.x;
            const tcs = directChildren(tr, 'tc');
            tcs.forEach((tc, ci) => {
                if (attrLocal(tc, 'hMerge') === '1' || attrLocal(tc, 'vMerge') === '1') { cx += (colW[ci] || 40); return; }
                const span = Math.max(1, +attrLocal(tc, 'gridSpan') || 1);
                let cw = 0;
                for (let k = 0; k < span; k++) cw += (colW[ci + k] || (box.w / nCols));
                const tcPr = directChildren(tc, 'tcPr')[0];
                const fill = resolveFill(tcPr, theme);
                const bgCol = fill && fill.type === 'solid' ? fill.color : (ri === 0 ? theme.accent1 : (ri % 2 ? '#f8fafc' : '#ffffff'));
                g.fillStyle = bgCol;
                g.fillRect(cx * S, cy * S, cw * S, rh * S);
                g.strokeStyle = '#cbd5e1';
                g.lineWidth = Math.max(1, 0.75 * S);
                g.strokeRect(cx * S, cy * S, cw * S, rh * S);
                const txBody = directChildren(tc, 'txBody')[0];
                const defTxt = isDarkColor(bgCol) ? '#ffffff' : '#111827';
                if (txBody) drawTextBody(g, txBody, { x: cx, y: cy, w: cw, h: rh }, theme, defTxt, false, false, S);
                cx += (colW[ci] || (box.w / nCols));
            });
            cy += rh;
        });
    }

    async function loadBitmap(z, path) {
        const f = z.file(path);
        if (!f) return null;
        const ext = path.split('.').pop().toLowerCase();
        if (['emf', 'wmf'].includes(ext)) return null;
        const mime = ext === 'png' ? 'image/png' : ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const blob = new Blob([await f.async('uint8array')], { type: mime });
        try { return await createImageBitmap(blob); }
        catch {
            return new Promise(res => {
                const img = new Image(), u = URL.createObjectURL(blob);
                img.onload = () => { URL.revokeObjectURL(u); res(img); };
                img.onerror = () => { URL.revokeObjectURL(u); res(null); };
                img.src = u;
            });
        }
    }

    async function loadDataUrlImage(dataUrl) {
        return new Promise(res => {
            const img = new Image();
            img.onload = () => res(img);
            img.onerror = () => res(null);
            img.src = dataUrl;
        });
    }

    async function parsePptx(z, helpers) {
        const { readRels, resolveZipPath, parseOoxmlChart } = helpers;
        // Slide dimensions from presentation.xml
        let ptW = DEFAULT_W, ptH = DEFAULT_H;
        const presFile = z.file('ppt/presentation.xml');
        if (presFile) {
            const pDoc = parseXml(await presFile.async('string'));
            const sldSz = firstLocal(pDoc, 'sldSz');
            if (sldSz) {
                const cx = +attrLocal(sldSz, 'cx') || 0, cy = +attrLocal(sldSz, 'cy') || 0;
                if (cx > 0 && cy > 0) { ptW = cx / EMU_PT; ptH = cy / EMU_PT; }
            }
        }
        const themeFile = z.file('ppt/theme/theme1.xml');
        const theme = parseTheme(themeFile ? await themeFile.async('string') : '');

        // Master background fallback
        let masterBg = null;
        const masterFile = z.file('ppt/slideMasters/slideMaster1.xml');
        if (masterFile) {
            const mDoc = parseXml(await masterFile.async('string'));
            const bgPr = firstLocal(firstLocal(mDoc, 'bg'), 'bgPr');
            masterBg = resolveFill(bgPr, theme);
        }

        const names = Object.keys(z.files)
            .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
            .sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
        if (!names.length) return null;

        const scale = Math.min(2.2, 1600 / Math.max(ptW, ptH));
        const W = Math.round(ptW * scale), H = Math.round(ptH * scale);
        const out = [];

        for (let i = 0; i < names.length; i++) {
            const sPath = names[i], sFile = sPath.split('/').pop();
            const rels = await readRels(z, `ppt/slides/_rels/${sFile}.rels`);
            const doc = parseXml(await z.file(sPath).async('string'));

            // Load referenced images for this slide
            const imgMap = {};
            for (const [rid, rel] of Object.entries(rels)) {
                if (/image/i.test(rel.type) || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(rel.target)) {
                    const p = resolveZipPath('ppt/slides/', rel.target);
                    const bmp = await loadBitmap(z, p);
                    if (bmp) imgMap[rid] = bmp;
                }
            }

            // Check layout background if slide has no explicit background
            let bgFill = resolveFill(firstLocal(firstLocal(doc, 'bg'), 'bgPr'), theme);
            if (!bgFill) {
                const layRel = Object.values(rels).find(r => /slideLayout/i.test(r.type));
                if (layRel) {
                    const layFile = z.file(resolveZipPath('ppt/slides/', layRel.target));
                    if (layFile) {
                        const layDoc = parseXml(await layFile.async('string'));
                        bgFill = resolveFill(firstLocal(firstLocal(layDoc, 'bg'), 'bgPr'), theme);
                    }
                }
            }
            if (!bgFill) bgFill = masterBg;

            const canvas = document.createElement('canvas');
            canvas.width = W; canvas.height = H;
            const g = canvas.getContext('2d');
            g.fillStyle = '#ffffff';
            g.fillRect(0, 0, W, H);
            if (bgFill && applyFill(g, bgFill, 0, 0, W, H, imgMap)) g.fillRect(0, 0, W, H);

            const bgDark = bgFill && bgFill.type === 'solid' && isDarkColor(bgFill.color);
            const slideTextColor = bgDark ? '#f8fafc' : (theme.tx1 || '#111827');

            const spTree = firstLocal(doc, 'spTree');
            if (spTree) {
                // Default fallback layout positions for placeholders missing explicit xfrm
                let phSlot = 0;
                for (const node of spTree.children) {
                    const ln = localName(node);
                    if (ln === 'sp') {
                        const ph = firstLocal(node, 'ph');
                        const phType = ph ? (attrLocal(ph, 'type') || '') : '';
                        const isTitle = /title|ctrTitle/i.test(phType);
                        const isSub = /subTitle/i.test(phType);
                        let box = getXfrm(node);
                        if (!box || (!box.w && !box.h)) {
                            if (isTitle) box = { x: 40, y: 28, w: ptW - 80, h: 72, rot: 0 };
                            else if (isSub) box = { x: 60, y: 115, w: ptW - 120, h: 56, rot: 0 };
                            else { box = { x: 44, y: 112 + phSlot * 48, w: ptW - 88, h: Math.max(80, ptH - 150), rot: 0 }; phSlot++; }
                        }
                        const spPr = directChildren(node, 'spPr')[0];
                        const fill = resolveFill(spPr, theme);
                        const lnEl = spPr && directChildren(spPr, 'ln')[0];
                        const strokeFill = lnEl && resolveFill(lnEl, theme);
                        const geom = spPr && firstLocal(spPr, 'prstGeom');
                        const prst = geom ? attrLocal(geom, 'prst') : 'rect';

                        g.save();
                        if (box.rot) {
                            g.translate((box.x + box.w / 2) * scale, (box.y + box.h / 2) * scale);
                            g.rotate(box.rot * Math.PI / 180);
                            g.translate(-(box.x + box.w / 2) * scale, -(box.y + box.h / 2) * scale);
                        }
                        const sx = box.x * scale, sy = box.y * scale, sw = box.w * scale, sh = box.h * scale;
                        if (fill && fill.type !== 'none') {
                            const hasGradOrSolid = applyFill(g, fill, sx, sy, sw, sh, imgMap);
                            if (hasGradOrSolid) {
                                if (prst === 'ellipse') { g.beginPath(); g.ellipse(sx + sw / 2, sy + sh / 2, sw / 2, sh / 2, 0, 0, Math.PI * 2); g.fill(); }
                                else if (prst === 'roundRect') { drawRoundedRect(g, sx, sy, sw, sh, Math.min(sw, sh) * 0.14); g.fill(); }
                                else g.fillRect(sx, sy, sw, sh);
                            }
                        }
                        if (strokeFill && strokeFill.type === 'solid') {
                            g.strokeStyle = strokeFill.color;
                            g.lineWidth = Math.max(1, ((+attrLocal(lnEl, 'w') || 12700) / EMU_PT) * scale);
                            if (prst === 'ellipse') { g.beginPath(); g.ellipse(sx + sw / 2, sy + sh / 2, sw / 2, sh / 2, 0, 0, Math.PI * 2); g.stroke(); }
                            else if (prst === 'roundRect') { drawRoundedRect(g, sx, sy, sw, sh, Math.min(sw, sh) * 0.14); g.stroke(); }
                            else g.strokeRect(sx, sy, sw, sh);
                        }
                        const shapeDark = fill && fill.type === 'solid' ? isDarkColor(fill.color) : bgDark;
                        const txBody = directChildren(node, 'txBody')[0];
                        if (txBody) drawTextBody(g, txBody, box, theme, shapeDark ? '#ffffff' : slideTextColor, isTitle, isSub, scale);
                        g.restore();
                    } else if (ln === 'pic') {
                        const box = getXfrm(node);
                        const blip = firstLocal(node, 'blip');
                        const rid = blip && (attrLocal(blip, 'embed') || attrLocal(blip, 'link'));
                        const bmp = rid && imgMap[rid];
                        if (bmp && box && box.w > 1 && box.h > 1) {
                            g.save();
                            if (box.rot) {
                                g.translate((box.x + box.w / 2) * scale, (box.y + box.h / 2) * scale);
                                g.rotate(box.rot * Math.PI / 180);
                                g.translate(-(box.x + box.w / 2) * scale, -(box.y + box.h / 2) * scale);
                            }
                            g.drawImage(bmp, box.x * scale, box.y * scale, box.w * scale, box.h * scale);
                            g.restore();
                        }
                    } else if (ln === 'graphicFrame') {
                        const box = getXfrm(node);
                        if (!box || box.w < 4 || box.h < 4) continue;
                        const tbl = firstLocal(node, 'tbl');
                        if (tbl) { drawSlideTable(g, tbl, box, theme, scale); continue; }
                        const ch = firstLocal(node, 'chart');
                        if (ch && parseOoxmlChart) {
                            const rid = attrLocal(ch, 'id');
                            const rel = rid && rels[rid];
                            if (rel) {
                                const cf = z.file(resolveZipPath('ppt/slides/', rel.target));
                                if (cf) {
                                    const imgBlock = parseOoxmlChart(await cf.async('string'));
                                    if (imgBlock && imgBlock.url) {
                                        const ci = await loadDataUrlImage(imgBlock.url);
                                        if (ci) g.drawImage(ci, box.x * scale, box.y * scale, box.w * scale, box.h * scale);
                                    }
                                }
                            }
                        }
                    } else if (ln === 'cxnSp') {
                        const box = getXfrm(node);
                        const spPr = directChildren(node, 'spPr')[0];
                        const lnEl = spPr && directChildren(spPr, 'ln')[0];
                        const sf = lnEl && resolveFill(lnEl, theme);
                        if (box && sf && sf.type === 'solid') {
                            g.strokeStyle = sf.color;
                            g.lineWidth = Math.max(1.5, ((+attrLocal(lnEl, 'w') || 12700) / EMU_PT) * scale);
                            g.beginPath();
                            g.moveTo(box.x * scale, box.y * scale);
                            g.lineTo((box.x + box.w) * scale, (box.y + box.h) * scale);
                            g.stroke();
                        }
                    }
                }
            }

            // Free bitmaps
            Object.values(imgMap).forEach(b => { if (b && b.close) b.close(); });
            const url = canvas.toDataURL('image/jpeg', 0.92);
            canvas.width = canvas.height = 0;
            out.push({ k: 'slide', url, w: W, h: H, ptW, ptH });
        }
        return out;
    }

    // Legacy PPT/PPS visual slide renderer (clean 16:9 presentation layout instead of raw text dump)
    function renderLegacySlide(title, bullets, index, total) {
        const ptW = DEFAULT_W, ptH = DEFAULT_H, S = 2, W = ptW * S, H = ptH * S;
        const c = document.createElement('canvas'); c.width = W; c.height = H;
        const g = c.getContext('2d');
        const isTitleSlide = index === 0 && bullets.length <= 3;
        const wrapLines = (text, font, maxWidth) => {
            g.font = font; const out = []; let line = '';
            for (const w of String(text).split(/\s+/)) { const t = line ? line + ' ' + w : w; if (g.measureText(t).width > maxWidth && line) { out.push(line); line = w; } else line = t; }
            if (line) out.push(line); return out;
        };
        if (isTitleSlide) {
            const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, '#0f2a52'); gr.addColorStop(1, '#1d4ed8');
            g.fillStyle = gr; g.fillRect(0, 0, W, H);
            g.fillStyle = 'rgba(255,255,255,0.08)'; g.beginPath(); g.arc(W * 0.86, H * 0.12, H * 0.5, 0, Math.PI * 2); g.fill();
            const maxW = W - 140 * S; let fs = 44;
            let tl; for (; fs >= 24; fs -= 2) { tl = wrapLines(title || 'Presentation', `700 ${fs * S}px ${FAM.sans}`, maxW); if (tl.length <= 3) break; }
            const lh = fs * 1.25 * S, sub = bullets.map(b => b.replace(/^•\s*/, '')).filter(Boolean);
            const subL = sub.flatMap(t => wrapLines(t, `400 ${20 * S}px ${FAM.sans}`, maxW));
            let y = (H - (tl.length * lh + (subL.length ? 22 * S + subL.length * 28 * S : 0))) / 2 + fs * S;
            g.fillStyle = '#ffffff'; g.font = `700 ${fs * S}px ${FAM.sans}`; g.textAlign = 'center';
            for (const l of tl) { g.fillText(l, W / 2, y); y += lh; }
            if (subL.length) { y += 6 * S; g.fillStyle = '#c7d8ff'; g.font = `400 ${20 * S}px ${FAM.sans}`; for (const l of subL) { g.fillText(l, W / 2, y); y += 28 * S; } }
            g.textAlign = 'left';
        } else {
            g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H);
            g.fillStyle = '#1d4ed8'; g.fillRect(0, 0, 14 * S, H);
            g.fillStyle = '#94a3b8'; g.font = `600 ${11 * S}px ${FAM.sans}`; g.textAlign = 'right'; g.fillText(`${index + 1} / ${total}`, (ptW - 30) * S, (ptH - 18) * S); g.textAlign = 'left';
            const padX = 52 * S, maxW = (ptW - 104) * S;
            let y = 60 * S;
            if (title) {
                let fs = 30, tl; for (; fs >= 20; fs -= 2) { tl = wrapLines(title, `700 ${fs * S}px ${FAM.sans}`, maxW); if (tl.length <= 2) break; }
                g.fillStyle = '#0f172a'; g.font = `700 ${fs * S}px ${FAM.sans}`;
                for (const l of tl) { g.fillText(l, padX, y); y += fs * 1.25 * S; }
                g.fillStyle = '#dbe4f3'; g.fillRect(padX, y - 8 * S, maxW, 2 * S); y += 22 * S;
            }
            // pick the largest text size at which every bullet fits on the slide
            const bottom = (ptH - 40) * S, items = bullets.map(b => ({ bul: b.startsWith('• '), sub: /^\s{2,}|^[–-]\s/.test(b), t: b.replace(/^•\s*|^\s+|^[–-]\s/g, '') }));
            let size = 22, laid;
            for (; size >= 11; size -= 1) {
                let h = 0; laid = items.map(it => { const ind = (it.bul ? 22 : 0) + (it.sub ? 22 : 0), ls = wrapLines(it.t, `400 ${size * S}px ${FAM.sans}`, maxW - ind * S); h += ls.length * size * 1.3 * S + size * 0.45 * S; return { it, ls, ind }; });
                if (y + h <= bottom) break;
            }
            for (const { it, ls, ind } of laid) {
                if (y > bottom) break;
                if (it.bul) { g.fillStyle = '#1d4ed8'; g.beginPath(); g.arc(padX + (ind - 14) * S + 4 * S, y - size * 0.32 * S, Math.max(2.5, size * 0.14) * S, 0, Math.PI * 2); g.fill(); }
                g.fillStyle = '#1e293b'; g.font = `400 ${size * S}px ${FAM.sans}`;
                for (const l of ls) { g.fillText(l, padX + ind * S, y); y += size * 1.3 * S; }
                y += size * 0.45 * S;
            }
        }
        const url = c.toDataURL('image/jpeg', 0.92);
        c.width = c.height = 0;
        return { k: 'slide', url, w: W, h: H, ptW, ptH };
    }

    window.FSSlideRenderer = { parsePptx, renderLegacySlide };
})();
