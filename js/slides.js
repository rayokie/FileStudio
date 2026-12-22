'use strict';
// FSSlides: draws every PowerPoint slide the way it looks in PowerPoint (positions, sizes, fonts, colours, pictures, tables, charts)
// onto a canvas, one picture per slide. docs.js puts each picture on its own page. If anything in a slide cannot be drawn, that slide
// falls back to plain text blocks, so a file never fails because of this module.
(() => {
    const EMU_PT = 12700;
    const E = v => v / EMU_PT;                 // EMU -> points. All drawing happens in points, so font sizes are ordinary numbers.
    const W_PX = 1600;                         // slide width in pixels (sharp on screen, small enough for phones)
    let H = null;

    // ---------------------------------------------------------------- colours
    const hex2 = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    function rgb2hsl(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; let h = 0, s = 0;
        if (mx !== mn) {
            const d = mx - mn; s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
            h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h /= 6;
        }
        return [h, s, l];
    }
    function hsl2rgb(h, s, l) {
        if (!s) return [l * 255, l * 255, l * 255];
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q, f = t => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
        return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
    }
    function parseHex(s) { const m = /^#?([0-9a-f]{6})$/i.exec(s || ''); return m ? [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4), 16)] : null; }
    const PRESET = { black: '000000', white: 'ffffff', red: 'ff0000', green: '008000', blue: '0000ff', yellow: 'ffff00', gray: '808080', grey: '808080', orange: 'ffa500' };

    // ---------------------------------------------------------------- package model: theme, master, layout
    async function load(z) {
        const M = { z, theme: {}, fonts: { major: '', minor: '' }, clrMap: { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }, imgCache: new Map() };
        const pres = H.parseXml(await z.file('ppt/presentation.xml').async('string'));
        const sz = H.firstLocal(pres, 'sldSz');
        M.W = +H.attrLocal(sz, 'cx') || 9144000; M.Hh = +H.attrLocal(sz, 'cy') || 6858000;
        const prels = await H.readRels(z, 'ppt/_rels/presentation.xml.rels');
        M.slides = H.byLocal(pres, 'sldId').map(e => e.getAttribute('r:id')).map(id => prels[id] && H.resolveZipPath('ppt/', prels[id].target)).filter(p => p && z.file(p));
        if (!M.slides.length) M.slides = Object.keys(z.files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.replace(/\D/g, '')) - parseInt(b.replace(/\D/g, '')));
        M.defaults = H.firstLocal(pres, 'defaultTextStyle');
        return M;
    }
    async function loadTheme(M, masterPath) {
        const rels = await H.readRels(M.z, masterPath.replace(/([^/]+)$/, '_rels/$1.rels'));
        const tr = Object.values(rels).find(r => /theme/.test(r.type));
        if (!tr) return;
        const f = M.z.file(H.resolveZipPath(masterPath.replace(/[^/]*$/, ''), tr.target));
        if (!f) return;
        const t = H.parseXml(await f.async('string')), cs = H.firstLocal(t, 'clrScheme');
        if (cs) for (const c of cs.children) { const n = H.localName(c), v = c.firstElementChild; if (!v) continue; M.theme[n] = H.localName(v) === 'sysClr' ? (v.getAttribute('lastClr') || '000000') : (v.getAttribute('val') || '000000'); }
        const fs = H.firstLocal(t, 'fontScheme');
        if (fs) { const mj = H.firstLocal(H.firstLocal(fs, 'majorFont'), 'latin'), mn = H.firstLocal(H.firstLocal(fs, 'minorFont'), 'latin'); M.fonts.major = mj ? mj.getAttribute('typeface') : ''; M.fonts.minor = mn ? mn.getAttribute('typeface') : ''; }
    }
    function colorOf(M, node) {            // node: an element that holds a colour child (solidFill, schemeClr ...) -> '#rrggbb' or null
        if (!node) return null;
        let c = ['srgbClr', 'schemeClr', 'sysClr', 'prstClr'].includes(H.localName(node)) ? node : null;
        if (!c) for (const k of node.children) if (['srgbClr', 'schemeClr', 'sysClr', 'prstClr'].includes(H.localName(k))) { c = k; break; }
        if (!c) return null;
        const n = H.localName(c); let base = null;
        if (n === 'srgbClr') base = parseHex(c.getAttribute('val'));
        else if (n === 'sysClr') base = parseHex(c.getAttribute('lastClr') || '000000');
        else if (n === 'prstClr') base = parseHex(PRESET[c.getAttribute('val')] || '000000');
        else { let v = c.getAttribute('val'); v = M.clrMap[v] || v; base = parseHex(M.theme[v] || (v === 'phClr' ? '000000' : '')) || [0, 0, 0]; }
        if (!base) return null;
        let [h, s, l] = rgb2hsl(...base);
        for (const m of c.children) {
            const v = +m.getAttribute('val') / 100000, k = H.localName(m);
            if (k === 'lumMod') l *= v; else if (k === 'lumOff') l += v; else if (k === 'tint') l = l + (1 - l) * (1 - v); else if (k === 'shade') l *= v; else if (k === 'satMod') s *= v;
        }
        const [r, g, b] = hsl2rgb(h, Math.max(0, Math.min(1, s)), Math.max(0, Math.min(1, l)));
        return '#' + hex2(r) + hex2(g) + hex2(b);
    }
    const kid = (el, name) => { if (!el) return null; for (const c of el.children) if (H.localName(c) === name) return c; return null; };
    function fillOf(M, spPr) {              // -> '#rrggbb' | null (none) | undefined (not specified)
        if (!spPr) return undefined;
        if (kid(spPr, 'noFill')) return null;
        const sf = kid(spPr, 'solidFill'); if (sf) return colorOf(M, sf);
        const gf = kid(spPr, 'gradFill'); if (gf) { const gs = H.byLocal(gf, 'gs')[0]; return gs ? colorOf(M, gs) : undefined; }
        return undefined;
    }

    // ---------------------------------------------------------------- placeholder inheritance
    function phKey(sp) { const nv = kid(sp, 'nvSpPr') || kid(sp, 'nvPicPr') || kid(sp, 'nvGraphicFramePr'); const ph = nv && H.firstLocal(nv, 'ph'); return ph ? { type: ph.getAttribute('type') || 'body', idx: ph.getAttribute('idx') || '' } : null; }
    function findPh(tree, key) {
        if (!tree || !key) return null;
        const sps = H.byLocal(tree, 'sp'); let best = null;
        for (const sp of sps) { const k = phKey(sp); if (!k) continue; if (key.idx && k.idx === key.idx) return sp; if (!best && k.type === key.type) best = sp; if (!best && ((key.type === 'ctrTitle' && k.type === 'title') || (key.type === 'subTitle' && k.type === 'body'))) best = sp; }
        return best;
    }
    function xfrmOf(sp) {
        const x = kid(sp, 'spPr') && kid(kid(sp, 'spPr'), 'xfrm') || kid(sp, 'xfrm') || (kid(sp, 'grpSpPr') && kid(kid(sp, 'grpSpPr'), 'xfrm'));
        if (!x) return null;
        const off = kid(x, 'off'), ext = kid(x, 'ext');
        if (!off || !ext) return null;
        return { x: +off.getAttribute('x'), y: +off.getAttribute('y'), w: +ext.getAttribute('cx'), h: +ext.getAttribute('cy'), rot: (+x.getAttribute('rot') || 0) / 60000, flipH: x.getAttribute('flipH') === '1', flipV: x.getAttribute('flipV') === '1' };
    }

    // text style lookup: sp lstStyle -> layout ph -> master ph -> master txStyles -> presentation defaults
    function levelProps(chain, lvl) {
        const out = {}, tag = 'lvl' + (lvl + 1) + 'pPr';
        for (const src of chain) {
            const p = src && kid(src, tag); if (!p) continue;
            for (const a of ['algn', 'marL', 'indent']) if (out[a] === undefined && p.hasAttribute(a)) out[a] = p.getAttribute(a);
            const d = kid(p, 'defRPr');
            if (d) {
                for (const a of ['sz', 'b', 'i', 'u']) if (out[a] === undefined && d.hasAttribute(a)) out[a] = d.getAttribute(a);
                if (out.fill === undefined && kid(d, 'solidFill')) out.fill = kid(d, 'solidFill');
                const lt = kid(d, 'latin'); if (out.face === undefined && lt) out.face = lt.getAttribute('typeface');
            }
            for (const b of ['buChar', 'buAutoNum', 'buNone']) if (out.bu === undefined && kid(p, b)) out.bu = { k: b, ch: (kid(p, b).getAttribute('char') || '') };
            const sb = kid(p, 'spcBef'); if (out.spcBef === undefined && sb && kid(sb, 'spcPts')) out.spcBef = +kid(sb, 'spcPts').getAttribute('val') / 100;
            const ln = kid(p, 'lnSpc'); if (out.lnSpc === undefined && ln && kid(ln, 'spcPct')) out.lnSpc = +kid(ln, 'spcPct').getAttribute('val') / 100000;
        }
        return out;
    }

    // ---------------------------------------------------------------- text
    function fontStack(M, face) {
        let f = face || '';
        if (f === '+mj-lt') f = M.fonts.major; else if (f === '+mn-lt') f = M.fonts.minor;
        f = (f || '').replace(/["']/g, '');
        const alias = /calibri/i.test(f) ? 'Calibri, Carlito' : /arial/i.test(f) ? 'Arial, "Liberation Sans"' : /times/i.test(f) ? '"Times New Roman", "Liberation Serif"' : /cambria|georgia|garamond|book|palatino/i.test(f) ? 'Georgia, "Liberation Serif"' : /courier|consolas|mono/i.test(f) ? '"Courier New", "Liberation Mono"' : '';
        return `${f ? '"' + f + '", ' : ''}${alias ? alias + ', ' : ''}"Segoe UI", Roboto, Arial, "Noto Sans", sans-serif`;
    }
    // Draws a text body (a:txBody) into the box. ctx is scaled so that 1 unit = 1 EMU. Returns nothing; throws never (caller catches).
    function drawText(ctx, M, body, box, o) {
        if (!body) return;
        const bp = kid(body, 'bodyPr'), paras = [...body.children].filter(e => H.localName(e) === 'p');
        if (!paras.length) return;
        const text = paras.map(p => H.byLocal(p, 't').map(t => t.textContent).join('')).join('');
        if (!text.trim() && !o.force) return;
        const attr = (a, d) => { const v = bp && bp.getAttribute(a); if (v !== null && v !== '' && v !== undefined) return +v; for (const s of o.bodyPrs || []) { const q = s && s.getAttribute(a); if (q) return +q; } return d; };
        const L = E(attr('lIns', 91440)), T = E(attr('tIns', 45720)), R = E(attr('rIns', 91440)), B = E(attr('bIns', 45720));
        const anchor = (bp && bp.getAttribute('anchor')) || (o.bodyPrs || []).map(s => s && s.getAttribute('anchor')).find(Boolean) || 't';
        const na = bp && kid(bp, 'normAutofit'), fontScale0 = na && na.getAttribute('fontScale') ? +na.getAttribute('fontScale') / 100000 : 1;
        const innerW = Math.max(1, box.w - L - R), innerH = Math.max(1, box.h - T - B);
        const ptToEmu = 1;

        const layout = scale => {
            const lines = []; let total = 0, numCounter = 0;
            paras.forEach((p, pi) => {
                const pPr = kid(p, 'pPr'), lvl = pPr && pPr.getAttribute('lvl') ? +pPr.getAttribute('lvl') : 0;
                const lp = levelProps([o.lst, ...(o.chain || [])].map(x => x), lvl);
                const algn = (pPr && pPr.getAttribute('algn')) || lp.algn || 'l';
                const marL = E(pPr && pPr.hasAttribute('marL') ? +pPr.getAttribute('marL') : +(lp.marL || 0)), indent = E(pPr && pPr.hasAttribute('indent') ? +pPr.getAttribute('indent') : +(lp.indent || 0));
                let bu = lp.bu; if (pPr) for (const b of ['buChar', 'buAutoNum', 'buNone']) if (kid(pPr, b)) bu = { k: b, ch: kid(pPr, b).getAttribute('char') || '' };
                const bulletOn = bu && bu.k !== 'buNone' && (o.bullets !== false);
                const toks = []; let endSz = 0;
                for (const r of p.children) {
                    const n = H.localName(r);
                    if (n === 'br') { toks.push({ br: true }); continue; }
                    if (n !== 'r' && n !== 'fld') continue;
                    const rPr = kid(r, 'rPr'), t = H.byLocal(r, 't').map(x => x.textContent).join('');
                    if (t === '') continue;
                    const sz = ((rPr && rPr.getAttribute('sz')) || lp.sz || o.sz || '1800') / 100 * scale;
                    const bold = (rPr && rPr.hasAttribute('b') ? rPr.getAttribute('b') === '1' : lp.b === '1' || (lp.b === undefined && !!o.bold)), ital = rPr && rPr.hasAttribute('i') ? rPr.getAttribute('i') === '1' : lp.i === '1';
                    const fill = rPr && kid(rPr, 'solidFill') ? colorOf(M, kid(rPr, 'solidFill')) : (lp.fill ? colorOf(M, lp.fill) : o.color || '#000000');
                    const lat = rPr && kid(rPr, 'latin'); const face = (lat && lat.getAttribute('typeface')) || lp.face || o.face || '+mn-lt';
                    toks.push({ t, sz, bold, ital, fill: fill || '#000000', face, u: rPr && rPr.getAttribute('u') && rPr.getAttribute('u') !== 'none' });
                }
                const endRp = kid(p, 'endParaRPr'); endSz = endRp && endRp.getAttribute('sz') ? +endRp.getAttribute('sz') / 100 * scale : (toks[0] ? toks[0].sz : (+(lp.sz || o.sz || 1800) / 100 * scale));
                const firstSz = toks.find(x => x.sz) ? toks.find(x => x.sz).sz : endSz;
                const firstX = marL + indent, textStart = bulletOn ? Math.max(marL, firstX) : firstX;
                const bulletW = bulletOn ? Math.max(0, textStart - firstX) : 0;
                numCounter = bu && bu.k === 'buAutoNum' && bulletOn ? numCounter + 1 : 0;
                const wrapW = Math.max(innerW * 0.15, innerW - marL);
                // wrap into visual lines of word tokens
                const vis = []; let cur = { items: [], w: 0, sz: firstSz };
                const font = t => `${t.ital ? 'italic ' : ''}${t.bold ? 'bold ' : ''}${t.sz * ptToEmu}px ${fontStack(M, t.face)}`;
                const push = () => { vis.push(cur); cur = { items: [], w: 0, sz: firstSz }; };
                for (const t of toks) {
                    if (t.br) { push(); continue; }
                    ctx.font = font(t);
                    for (const w of t.t.split(/(\s+)/)) {
                        if (w === '') continue;
                        const ww = ctx.measureText(w).width, avail = (vis.length ? wrapW : innerW - textStart);
                        if (/^\s+$/.test(w)) { if (cur.items.length) { cur.items.push({ w: ww, t: w, tk: t, sp: true }); cur.w += ww; } continue; }
                        if (cur.w + ww > avail && cur.items.length) { while (cur.items.length && cur.items[cur.items.length - 1].sp) cur.w -= cur.items.pop().w; push(); }
                        cur.items.push({ w: ww, t: w, tk: t }); cur.w += ww; cur.sz = Math.max(cur.sz, t.sz);
                    }
                }
                vis.push(cur);
                const spcBef = (pPr && kid(pPr, 'spcBef') && kid(kid(pPr, 'spcBef'), 'spcPts') ? +kid(kid(pPr, 'spcBef'), 'spcPts').getAttribute('val') / 100 : (lp.spcBef || 0)) * scale;
                const ls = pPr && kid(pPr, 'lnSpc') && kid(kid(pPr, 'lnSpc'), 'spcPct') ? +kid(kid(pPr, 'lnSpc'), 'spcPct').getAttribute('val') / 100000 : (lp.lnSpc || 1);
                vis.forEach((v, vi) => {
                    const lh = (v.sz || firstSz) * 1.2 * ls * ptToEmu;
                    lines.push({ v, lh, algn, x0: vi ? marL : textStart, bx: firstX, bullet: vi === 0 && bulletOn && toks.length ? { bu, sz: firstSz, tk: toks[0], num: numCounter } : null, before: vi === 0 && pi > 0 ? spcBef * ptToEmu : 0, wrapW: vi ? wrapW : innerW - textStart });
                });
            });
            for (const l of lines) total += l.lh + l.before;
            return { lines, total };
        };

        let scale = fontScale0, lay = layout(scale);
        if (na || o.shrink) for (let i = 0; i < 8 && lay.total > innerH; i++) { scale *= 0.92; lay = layout(scale); }
        let y = box.y + T + (anchor === 'ctr' ? Math.max(0, (innerH - lay.total) / 2) : anchor === 'b' ? Math.max(0, innerH - lay.total) : 0);
        ctx.textBaseline = 'alphabetic';
        for (const l of lay.lines) {
            y += l.before;
            const base = y + l.lh * 0.82;
            const free = Math.max(0, l.wrapW - l.v.w);
            let x = box.x + L + l.x0 + (l.algn === 'ctr' ? free / 2 : l.algn === 'r' ? free : 0);
            const justify = l.algn === 'just' || l.algn === 'dist';
            if (l.bullet) {
                const b = l.bullet, t = b.tk; let ch = b.bu.k === 'buChar' ? (b.bu.ch || '\u2022') : b.bu.k === 'buAutoNum' ? b.num + '.' : '\u2022';
                if (/[\uF0A7\uF0B7\uF076\uF0D8\uF0FC]/.test(ch) || ch === 'Wingdings') ch = '\u2022';
                ctx.font = `${t.sz * ptToEmu}px ${fontStack(M, '+mn-lt')}`; ctx.fillStyle = t.fill;
                ctx.fillText(ch, box.x + L + l.bx, base);
            }
            const gaps = l.v.items.filter(i => i.sp).length, extra = justify && gaps && l.v !== lay.lines[lay.lines.length - 1].v ? free / gaps : 0;
            for (const it of l.v.items) {
                const t = it.tk;
                ctx.font = `${t.ital ? 'italic ' : ''}${t.bold ? 'bold ' : ''}${t.sz * ptToEmu}px ${fontStack(M, t.face)}`; ctx.fillStyle = t.fill;
                if (!it.sp) { ctx.fillText(it.t, x, base); if (t.u) { ctx.fillRect(x, base + t.sz * 0.08, it.w, Math.max(0.5, t.sz * 0.05)); } }
                x += it.w + (it.sp ? extra : 0);
            }
            y += l.lh;
        }
    }

    // ---------------------------------------------------------------- shapes
    async function bitmapOf(M, path) {
        if (M.imgCache.has(path)) return M.imgCache.get(path);
        const f = M.z.file(path); let bmp = null;
        if (f && !/\.(emf|wmf)$/i.test(path)) {
            try {
                const ext = path.split('.').pop().toLowerCase(), mime = ext === 'png' ? 'image/png' : ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
                const blob = new Blob([await f.async('uint8array')], { type: mime });
                bmp = ext === 'svg' ? await new Promise(res => { const i = new Image(), u = URL.createObjectURL(blob); i.onload = () => { URL.revokeObjectURL(u); res(i); }; i.onerror = () => { URL.revokeObjectURL(u); res(null); }; i.src = u; }) : await createImageBitmap(blob);
            } catch { bmp = null; }
        }
        M.imgCache.set(path, bmp); return bmp;
    }
    const geomPath = (ctx, g, x, y, w, h, adj) => {
        ctx.beginPath();
        if (g === 'ellipse') ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
        else if (g === 'roundRect') { const r = Math.min(w, h) * (adj == null ? 0.16667 : adj / 100000); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
        else if (g === 'triangle') { ctx.moveTo(x + w / 2, y); ctx.lineTo(x + w, y + h); ctx.lineTo(x, y + h); ctx.closePath(); }
        else if (g === 'diamond') { ctx.moveTo(x + w / 2, y); ctx.lineTo(x + w, y + h / 2); ctx.lineTo(x + w / 2, y + h); ctx.lineTo(x, y + h / 2); ctx.closePath(); }
        else ctx.rect(x, y, w, h);
    };

    async function drawTree(ctx, M, tree, ctxObj, tf) {
        // tf maps child coordinates to slide coordinates: {ox, oy, sx, sy}
        for (const el of tree.children) {
            const n = H.localName(el);
            if (!['sp', 'pic', 'grpSp', 'graphicFrame', 'cxnSp'].includes(n)) continue;
            if ((H.firstLocal(el, 'cNvPr') || {}).getAttribute && H.firstLocal(el, 'cNvPr').getAttribute('hidden') === '1') continue;
            if (n === 'grpSp') {
                const gx = xfrmOf(el), grp = kid(el, 'grpSpPr'), xf = grp && kid(grp, 'xfrm'), cho = xf && kid(xf, 'chOff'), che = xf && kid(xf, 'chExt');
                if (!gx || !cho || !che) { await drawTree(ctx, M, el, ctxObj, tf); continue; }
                const sx = +che.getAttribute('cx') ? gx.w / +che.getAttribute('cx') : 1, sy = +che.getAttribute('cy') ? gx.h / +che.getAttribute('cy') : 1;
                await drawTree(ctx, M, el, ctxObj, { ox: tf.ox + (gx.x - +cho.getAttribute('x') * sx) * tf.sx, oy: tf.oy + (gx.y - +cho.getAttribute('y') * sy) * tf.sy, sx: tf.sx * sx, sy: tf.sy * sy });
                continue;
            }
            const key = phKey(el), lay = key && findPh(ctxObj.layout, key), mas = key && findPh(ctxObj.master, key);
            let xf = xfrmOf(el) || (lay && xfrmOf(lay)) || (mas && xfrmOf(mas));
            if (!xf) continue;
            const box = { x: tf.ox + xf.x * tf.sx, y: tf.oy + xf.y * tf.sy, w: xf.w * tf.sx, h: xf.h * tf.sy };
            ctx.save();
            if (xf.rot || xf.flipH || xf.flipV) {
                ctx.translate(box.x + box.w / 2, box.y + box.h / 2); if (xf.rot) ctx.rotate(xf.rot * Math.PI / 180); ctx.scale(xf.flipH && n !== 'sp' ? -1 : 1, xf.flipV ? -1 : 1); ctx.translate(-(box.x + box.w / 2), -(box.y + box.h / 2));
            }
            try {
                const spPr = kid(el, 'spPr');
                if (n === 'sp' || n === 'cxnSp') {
                    const geom = spPr && kid(spPr, 'prstGeom'), g = geom ? geom.getAttribute('prst') : 'rect';
                    let fill = fillOf(M, spPr); if (fill === undefined && lay) fill = fillOf(M, kid(lay, 'spPr'));
                    if (fill === undefined) { const st = kid(el, 'style'), fr = st && kid(st, 'fillRef'); fill = fr && fr.getAttribute('idx') !== '0' ? colorOf(M, fr) : null; }
                    const ln = spPr && kid(spPr, 'ln'); let stroke = null, lw = 0;
                    if (ln && !kid(ln, 'noFill')) { stroke = kid(ln, 'solidFill') ? colorOf(M, kid(ln, 'solidFill')) : null; lw = E(+(ln.getAttribute('w') || 12700)); if (!stroke) { const st = kid(el, 'style'), lr = st && kid(st, 'lnRef'); stroke = lr ? colorOf(M, lr) : null; } }
                    else if (!ln) { const st = kid(el, 'style'), lr = st && kid(st, 'lnRef'); if (lr && lr.getAttribute('idx') !== '0' && n === 'cxnSp') { stroke = colorOf(M, lr); lw = 1; } }
                    const adj = geom && H.byLocal(geom, 'gd')[0] ? +(/\d+/.exec(H.byLocal(geom, 'gd')[0].getAttribute('fmla') || '') || [null])[0] : null;
                    const isLine = /^(line|straightConnector1)$/.test(g) || n === 'cxnSp';
                    if (isLine) { if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.beginPath(); ctx.moveTo(box.x, box.y); ctx.lineTo(box.x + box.w, box.y + box.h); ctx.stroke(); } }
                    else {
                        if (fill) { geomPath(ctx, g, box.x, box.y, box.w, box.h, adj); ctx.fillStyle = fill; ctx.fill(); }
                        if (stroke) { geomPath(ctx, g, box.x, box.y, box.w, box.h, adj); ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
                    }
                    const body = kid(el, 'txBody');
                    if (body) {
                        const isTitle = key && /title/i.test(key.type);
                        const chain = [lay && kid(lay, 'txBody') && kid(kid(lay, 'txBody'), 'lstStyle'), mas && kid(mas, 'txBody') && kid(kid(mas, 'txBody'), 'lstStyle'), isTitle ? ctxObj.txTitle : (key && key.type !== 'body' ? ctxObj.txOther : (key ? ctxObj.txBody : ctxObj.txOther)), M.defaults];
                        const fnt = (M.slideScale);
                        await drawTextScaled(ctx, M, body, box, { lst: kid(body, 'lstStyle'), chain, bodyPrs: [lay && kid(lay, 'txBody') && kid(kid(lay, 'txBody'), 'bodyPr'), mas && kid(mas, 'txBody') && kid(kid(mas, 'txBody'), 'bodyPr')], color: ctxObj.txColor, bullets: true, shrink: !!key });
                    }
                } else if (n === 'pic') {
                    const blip = H.firstLocal(el, 'blip'), rid = blip && (blip.getAttribute('r:embed') || blip.getAttribute('embed')), rel = rid && ctxObj.rels[rid];
                    const bmp = rel && await bitmapOf(M, H.resolveZipPath('ppt/slides/', rel.target));
                    if (bmp) {
                        const sr = H.firstLocal(el, 'srcRect'), iw = bmp.width || bmp.naturalWidth, ih = bmp.height || bmp.naturalHeight;
                        const cl = sr ? (+sr.getAttribute('l') || 0) / 100000 : 0, ct = sr ? (+sr.getAttribute('t') || 0) / 100000 : 0, cr = sr ? (+sr.getAttribute('r') || 0) / 100000 : 0, cb = sr ? (+sr.getAttribute('b') || 0) / 100000 : 0;
                        const geom = spPr && kid(spPr, 'prstGeom');
                        if (geom && /ellipse|roundRect/.test(geom.getAttribute('prst'))) { geomPath(ctx, geom.getAttribute('prst'), box.x, box.y, box.w, box.h); ctx.clip(); }
                        ctx.drawImage(bmp, iw * cl, ih * ct, iw * (1 - cl - cr), ih * (1 - ct - cb), box.x, box.y, box.w, box.h);
                    }
                } else if (n === 'graphicFrame') {
                    const tbl = H.firstLocal(el, 'tbl'), ch = H.firstLocal(el, 'chart');
                    if (tbl) await drawTable(ctx, M, tbl, box, ctxObj);
                    else if (ch) {
                        const rid = ch.getAttribute('r:id') || H.attrLocal(ch, 'id'), rel = rid && ctxObj.rels[rid], cf = rel && M.z.file(H.resolveZipPath('ppt/slides/', rel.target));
                        const blk = cf && H.parseChart(await cf.async('string'));
                        if (blk && blk.url) { const im = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = blk.url; }); if (im) ctx.drawImage(im, box.x, box.y, box.w, box.h); }
                    }
                }
            } catch (e) { /* one broken shape never blocks the slide */ }
            ctx.restore();
        }
    }
    // Slide text sizes are in points of the real slide (e.g. 13.33 in wide); the canvas works in EMU, so text is already in true proportion.
    const drawTextScaled = async (ctx, M, body, box, o) => drawText(ctx, M, body, box, o);

    async function drawTable(ctx, M, tbl, box, ctxObj) {
        const cols = H.byLocal(kid(tbl, 'tblGrid'), 'gridCol').map(g => E(+g.getAttribute('w'))), rows = [...tbl.children].filter(e => H.localName(e) === 'tr');
        const totalW = cols.reduce((a, b) => a + b, 0) || box.w, kx = box.w / totalW;
        const totalH = rows.reduce((a, r) => a + E(+r.getAttribute('h') || 0), 0) || box.h, ky = totalH > box.h ? 1 : box.h / totalH;
        let y = box.y;
        const first = kid(tbl, 'tblPr'), band = first && first.getAttribute('bandRow') === '1', fr = first && first.getAttribute('firstRow') === '1';
        rows.forEach((tr, ri) => {
            const rh = (E(+tr.getAttribute('h')) || totalH / rows.length) * ky; let x = box.x, ci = 0;
            for (const tc of [...tr.children].filter(e => H.localName(e) === 'tc')) {
                if (tc.getAttribute('hMerge') === '1' || tc.getAttribute('vMerge') === '1') { x += (cols[ci++] || 0) * kx; continue; }
                const span = +tc.getAttribute('gridSpan') || 1; let w = 0; for (let s = 0; s < span; s++) w += (cols[ci + s] || 0) * kx; ci += span;
                const pr = kid(tc, 'tcPr'); let fill = fillOf(M, pr);
                if (fill === undefined) fill = fr && ri === 0 ? (M.theme.accent1 ? '#' + M.theme.accent1 : '#4472c4') : band ? (ri % 2 ? '#e9edf5' : '#f6f8fb') : null;
                if (fill) { ctx.fillStyle = fill; ctx.fillRect(x, y, w, rh); }
                ctx.strokeStyle = '#c3c9d4'; ctx.lineWidth = 0.5; ctx.strokeRect(x, y, w, rh);
                const body = kid(tc, 'txBody');
                if (body) { try { drawText(ctx, M, body, { x, y, w, h: rh }, { lst: null, chain: [M.defaults], color: fr && ri === 0 && fill && !kid(pr || tc, 'solidFill') ? '#ffffff' : ctxObj.txColor, sz: '1400', bold: fr && ri === 0, bullets: false, shrink: true }); } catch {} }
                x += w;
            }
            y += rh;
        });
    }

    // ---------------------------------------------------------------- one slide
    async function drawSlide(M, path, cache) {
        const sFile = path.split('/').pop(), doc = H.parseXml(await M.z.file(path).async('string'));
        const rels = await H.readRels(M.z, `ppt/slides/_rels/${sFile}.rels`);
        const lr = Object.values(rels).find(r => /slideLayout$/.test(r.type));
        const layoutPath = lr && H.resolveZipPath('ppt/slides/', lr.target);
        if (!cache[layoutPath || '']) {
            const c = { layout: null, master: null, txTitle: null, txBody: null, txOther: null, txColor: '#000000', bg: null, layoutBg: null };
            if (layoutPath && M.z.file(layoutPath)) {
                c.layout = H.parseXml(await M.z.file(layoutPath).async('string'));
                const lrels = await H.readRels(M.z, layoutPath.replace(/([^/]+)$/, '_rels/$1.rels')), mr = Object.values(lrels).find(r => /slideMaster$/.test(r.type));
                const mp = mr && H.resolveZipPath(layoutPath.replace(/[^/]*$/, ''), mr.target);
                if (mp && M.z.file(mp)) {
                    c.master = H.parseXml(await M.z.file(mp).async('string')); await loadTheme(M, mp);
                    const cm = H.firstLocal(c.master, 'clrMap'); if (cm) for (const a of cm.attributes) M.clrMap[a.name] = a.value;
                    const ts = H.firstLocal(c.master, 'txStyles'); if (ts) { c.txTitle = kid(ts, 'titleStyle'); c.txBody = kid(ts, 'bodyStyle'); c.txOther = kid(ts, 'otherStyle'); }
                }
            }
            c.txColor = colorOf(M, { children: [], localName: 'x' }) || ('#' + (M.theme.dk1 || '000000'));
            cache[layoutPath || ''] = c;
        }
        const c = cache[layoutPath || ''];
        const canvas = document.createElement('canvas'), SWp = E(M.W), SHp = E(M.Hh), k = W_PX / SWp;
        canvas.width = W_PX; canvas.height = Math.max(1, Math.round(SHp * k));
        const ctx = canvas.getContext('2d'); ctx.scale(k, k);
        // background: slide, then layout, then master, else white
        let bg = '#ffffff';
        for (const d of [doc, c.layout, c.master]) {
            const b = d && H.firstLocal(d, 'bg'); if (!b) continue;
            const pr = kid(b, 'bgPr'), ref = kid(b, 'bgRef'); const col = pr ? fillOf(M, pr) : ref ? colorOf(M, ref) : undefined;
            if (col) { bg = col; break; } else if (col === null) break;
        }
        ctx.fillStyle = bg; ctx.fillRect(0, 0, SWp, SHp);
        const objCtx = { layout: c.layout, master: c.master, txTitle: c.txTitle, txBody: c.txBody, txOther: c.txOther, txColor: c.txColor, rels };
        // master and layout decorations (logos, lines) sit behind slide shapes; placeholders themselves are not drawn from them
        for (const d of [c.master, c.layout]) {
            const tree = d && H.firstLocal(d, 'spTree'); if (!tree) continue;
            const clone = { children: [...tree.children].filter(e => !phKey(e) && !(H.firstLocal(e, 'ph'))) };
            await drawTree(ctx, M, clone, { ...objCtx, rels: {} }, { ox: 0, oy: 0, sx: 1 / EMU_PT, sy: 1 / EMU_PT });
        }
        const tree = H.firstLocal(doc, 'spTree');
        await drawTree(ctx, M, tree, objCtx, { ox: 0, oy: 0, sx: 1 / EMU_PT, sy: 1 / EMU_PT });
        const url = canvas.toDataURL('image/jpeg', 0.88), w = canvas.width, h = canvas.height;
        canvas.width = canvas.height = 0;
        return { k: 'img', url, w, h, full: true };
    }

    // Public: returns blocks (one full-page image per slide) or null if the deck cannot be drawn at all.
    async function render(z, helpers, onSlide) {
        H = helpers;
        const M = await load(z), out = [], cache = {};
        for (let i = 0; i < M.slides.length; i++) {
            if (i) out.push({ k: 'pb' });
            let blk = null;
            try { blk = await drawSlide(M, M.slides[i], cache); } catch (e) { blk = null; }
            out.push(blk || { k: 'slide-fail', i });
            if (onSlide) await onSlide(i, M.slides.length);
        }
        return out;
    }
    window.FSSlides = { render };
})();
