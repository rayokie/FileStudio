'use strict';
// FSText: turns recognised text into PDF content.
//   searchable : an invisible text layer placed exactly over the photo, so the PDF can be searched and selected from.
//   typed pages: the page is rebuilt as real vector text (sharp at any zoom, tiny file), in a clean or handwriting style.
// Both work with Latin-script text. For other scripts the caller falls back to the plain picture PDF (jsPDF's built-in fonts have no other glyphs).
(() => {
    // Handwriting fonts (all SIL Open Font License). Fetched once from jsDelivr, cached by the service worker. Latin text only.
    const FONTS = {
        caveat:  { name: 'Caveat', file: 'Caveat-Regular.ttf', url: 'fonts/Caveat-Regular.ttf', alt: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/caveat/Caveat%5Bwght%5D.ttf' },
        patrick: { name: 'PatrickHand', file: 'PatrickHand-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/patrickhand/PatrickHand-Regular.ttf' },
        kalam:   { name: 'Kalam', file: 'Kalam-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/kalam/Kalam-Regular.ttf' },
        indie:   { name: 'IndieFlower', file: 'IndieFlower-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/indieflower/IndieFlower-Regular.ttf' }
    };
    const CUSTOM_META_KEY = 'fs-custom-font-meta';
    const FONT_DB = 'fs-custom-fonts';
    function openFontDb() {
        return new Promise((res, rej) => {
            if (!window.indexedDB) return rej(new Error('no idb'));
            const r = indexedDB.open(FONT_DB, 1);
            r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('fonts')) r.result.createObjectStore('fonts', { keyPath: 'id' }); };
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
        });
    }
    function getCustomFontMeta() {
        try { const m = JSON.parse(localStorage.getItem(CUSTOM_META_KEY) || 'null'); return m && m.name ? m : null; } catch { return null; }
    }
    function bytesToBase64(buf) {
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return btoa(bin);
    }
    async function saveCustomFont(file) {
        if (!file) throw new Error('No font file selected.');
        const fname = String(file.name || '');
        if (!/\.ttf$/i.test(fname)) throw new Error('Please choose a TrueType (.ttf) font file.');
        if (file.size > 12 * 1024 * 1024) throw new Error('Font file is too large (max 12 MB).');
        const buf = new Uint8Array(await file.arrayBuffer());
        // Verify TrueType header (0x00010000 or "true")
        const sig = (buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3];
        if (buf.length < 16 || (sig !== 0x00010000 && sig !== 0x74727565)) {
            throw new Error('This file does not look like a valid TrueType (.ttf) font.');
        }
        const b64 = bytesToBase64(buf);
        const cleanLabel = fname.replace(/\.ttf$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 40) || 'Custom Font';
        const meta = { name: cleanLabel, fileName: 'CustomUserFont.ttf', size: file.size };
        try {
            const db = await openFontDb();
            await new Promise((res, rej) => {
                const t = db.transaction('fonts', 'readwrite');
                t.objectStore('fonts').put({ id: 'custom', b64, meta });
                t.oncomplete = () => res();
                t.onerror = () => rej(t.error);
            });
        } catch {
            // Fallback to localStorage if small enough and IDB unavailable
            if (b64.length < 2.5e6) localStorage.setItem('fs-custom-font-b64', b64);
            else throw new Error('Could not store font in browser storage.');
        }
        fontCache.custom = b64;
        try { localStorage.setItem(CUSTOM_META_KEY, JSON.stringify(meta)); } catch {}
        return meta;
    }
    async function loadCustomFontB64() {
        if (fontCache.custom) return fontCache.custom;
        try {
            const db = await openFontDb();
            const rec = await new Promise((res, rej) => {
                const r = db.transaction('fonts', 'readonly').objectStore('fonts').get('custom');
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
            });
            if (rec && rec.b64) return (fontCache.custom = rec.b64);
        } catch {}
        try { const ls = localStorage.getItem('fs-custom-font-b64'); if (ls) return (fontCache.custom = ls); } catch {}
        return null;
    }
    async function removeCustomFont() {
        delete fontCache.custom;
        try { localStorage.removeItem(CUSTOM_META_KEY); localStorage.removeItem('fs-custom-font-b64'); } catch {}
        try {
            const db = await openFontDb();
            await new Promise((res) => { const t = db.transaction('fonts', 'readwrite'); t.objectStore('fonts').delete('custom'); t.oncomplete = t.onerror = () => res(); });
        } catch {}
    }

    const fontKey = () => {
        const k = window.FSSettings && FSSettings.get('handFont');
        if (k === 'custom' && getCustomFontMeta()) return 'custom';
        return FONTS[k] ? k : 'caveat';
    };
    const fontCache = {}, fontTry = {};
    async function loadHandwriting(key) {
        key = key === 'custom' ? 'custom' : (FONTS[key] ? key : fontKey());
        if (key === 'custom') return loadCustomFontB64();
        if (fontCache[key]) return fontCache[key];
        if (fontTry[key]) return fontTry[key];
        fontTry[key] = (async () => {
            try {
                let res = await fetch(FONTS[key].url, { mode: 'cors' }).catch(() => null);
                if ((!res || !res.ok) && FONTS[key].alt) res = await fetch(FONTS[key].alt, { mode: 'cors' });
                if (!res.ok) return null;
                const buf = new Uint8Array(await res.arrayBuffer());
                return (fontCache[key] = bytesToBase64(buf));
            } catch { return null; } finally { fontTry[key] = null; }
        })();
        return fontTry[key];
    }
    async function loadSelectedHandwriting(overrideKey) {
        const key = overrideKey || fontKey();
        if (key === 'custom') {
            const meta = getCustomFontMeta();
            const b64 = await loadCustomFontB64();
            if (b64 && meta) return { key: 'custom', name: 'CustomUserFont', label: meta.name, file: meta.fileName || 'CustomUserFont.ttf', b64 };
        }
        const eff = FONTS[key] ? key : 'caveat';
        let b64 = await loadHandwriting(eff);
        if (b64) return { key: eff, name: FONTS[eff].name, label: FONTS[eff].name, file: FONTS[eff].file, b64 };
        // Fallback to local bundled Caveat if a CDN font failed while offline
        if (eff !== 'caveat') {
            b64 = await loadHandwriting('caveat');
            if (b64) return { key: 'caveat', name: FONTS.caveat.name, label: FONTS.caveat.name, file: FONTS.caveat.file, b64 };
        }
        return null;
    }

    // jsPDF's built-in fonts speak WinAnsi (Latin-1 plus a few punctuation marks).
    const MAP = { '\u2018': "'", '\u2019': "'", '\u201C': '"', '\u201D': '"', '\u2013': '-', '\u2014': '-', '\u2026': '...', '\u00A0': ' ', '\u2022': '\u2022' };
    const latin = s => String(s).replace(/[\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u00A0]/g, c => MAP[c]);
    const safe = s => latin(s).replace(/[^\n\x20-\x7E\xA0-\xFF\u2022]/g, '?');
    // Symbols the built-in fonts lack (Greek, arrows, powers) are drawn with the bundled FSUni font.
    const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻' };
    const TEX = { alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', epsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', rho: 'ρ', sigma: 'σ', phi: 'φ', omega: 'ω', Omega: 'Ω', rightarrow: '→', to: '→', times: '×', cdot: '·', pm: '±', approx: '≈', leq: '≤', geq: '≥', neq: '≠', infty: '∞', propto: '∝', therefore: '∴', sqrt: '√', sum: '∑', int: '∫' };
    const tidy = s => String(s)
        .replace(/\$([^$\n]*[\\^_][^$\n]*)\$/g, '$1')
        .replace(/\\([A-Za-z]+)/g, (m, k) => TEX[k] || m)
        .replace(/\^\{?([+-]?\d+|[+-])\}?/g, (m, p) => [...p].map(c => SUP[c]).join(''));
    const needsUni = s => /[^\x20-\x7E\xA0-\xFF\u2022\s]/.test(latin(tidy(s)));
    let uniJob = null;
    const loadUni = () => uniJob || (uniJob = Promise.all(['Regular', 'Bold'].map(async w => {
        const r = await fetch(`fonts/FSUni-${w}.ttf`); if (!r.ok) throw new Error('font');
        return bytesToBase64(new Uint8Array(await r.arrayBuffer()));
    })).catch(() => (uniJob = null)));
    function addUni(doc, u) {
        try { ['Regular', 'Bold'].forEach((w, i) => { const f = `FSUni-${w}.ttf`; doc.addFileToVFS(f, u[i]); doc.addFont(f, 'FSUni', i ? 'bold' : 'normal'); }); return true; } catch { return false; }
    }
    // Returns a copy of the canvas turned clockwise by 90, 180 or 270 degrees.
    function turn(src, deg) {
        if (![90, 180, 270].includes(deg)) return src;
        const c = document.createElement('canvas'), side = deg !== 180;
        c.width = side ? src.height : src.width; c.height = side ? src.width : src.height;
        const g = c.getContext('2d'); g.translate(c.width / 2, c.height / 2); g.rotate(deg * Math.PI / 180); g.drawImage(src, -src.width / 2, -src.height / 2);
        return c;
    }
    // Share of letters outside Latin: decides whether the text can be set in a built-in font.
    function scriptInfo(text) {
        let letters = 0, other = 0;
        for (const ch of String(text)) { if (/\p{L}/u.test(ch)) { letters++; if (!/\p{Script=Latin}/u.test(ch)) other++; } }
        return { letters, latinShare: letters ? 1 - other / letters : 1 };
    }
    const isLatin = text => scriptInfo(text).latinShare >= 0.85;

    // ---------------------------------------------------------------- searchable layer
    // lines: [{ t, bbox:{x0,y0,x1,y1} }] in source pixels. geom maps them to the page: { srcW, srcH, x, y, w, h } in pt.
    function addInvisibleText(doc, lines, geom) {
        const sx = geom.w / geom.srcW, sy = geom.h / geom.srcH;
        let drawn = 0;
        doc.setFont('helvetica', 'normal');
        for (const l of lines) {
            if (!l.bbox || !l.t) continue;
            const t = safe(l.t).trim(); if (t.replace(/[?\s]/g, '').length < 1) continue;
            const bw = (l.bbox.x1 - l.bbox.x0) * sx, bh = (l.bbox.y1 - l.bbox.y0) * sy;
            if (bw < 2 || bh < 2) continue;
            const fs = Math.max(3, Math.min(60, bh * 0.82));
            doc.setFontSize(fs);
            const natural = doc.getTextWidth(t), cs = t.length > 1 ? Math.max(-1.5, Math.min(12, (bw - natural) / (t.length - 1))) : 0;
            try { doc.text(t, geom.x + l.bbox.x0 * sx, geom.y + l.bbox.y1 * sy - bh * 0.2, { renderingMode: 'invisible', charSpace: cs }); drawn++; } catch {}
        }
        return drawn;
    }

    // ---------------------------------------------------------------- lines -> blocks
    const LIST_RE = /^\s*([\u2022\u00B7*\-\u2013]|\d{1,3}[.)]|[a-zA-Z][.)])\s+/;
    function linesToBlocks(lines) {
        const L = (lines || []).filter(l => l && l.t);
        if (!L.length) return [];
        const hs = L.map(l => l.bbox ? l.bbox.y1 - l.bbox.y0 : l.size || 0).filter(x => x > 0).sort((a, b) => a - b);
        const med = hs.length ? hs[hs.length >> 1] : 0;
        const blocks = []; let cur = null, prev = null;
        const flush = () => { if (cur) { blocks.push(cur); cur = null; } };
        for (const l of L) {
            const h = l.bbox ? l.bbox.y1 - l.bbox.y0 : l.size || 0, text = l.t.trim();
            const big = med && h > med * 1.35 && text.length < 90, list = LIST_RE.test(text);
            const gap = prev && prev.bbox && l.bbox ? l.bbox.y0 - prev.bbox.y1 : 0, para = prev && prev.bbox && l.bbox && gap > Math.max(med * 0.9, 8);
            if (big) { flush(); blocks.push({ kind: 'heading', text }); prev = l; continue; }
            if (list) { flush(); cur = { kind: 'list', text }; prev = l; continue; }
            if (cur && cur.kind === 'paragraph' && !para && !(prev && l.page !== prev.page)) cur.text += (/-$/.test(cur.text) ? '' : ' ') + text;
            else if (cur && cur.kind === 'list' && !para && !list) cur.text += ' ' + text;
            else { flush(); cur = { kind: 'paragraph', text }; }
            prev = l;
        }
        flush();
        return blocks.map(b => ({ kind: b.kind, text: b.text.replace(/-\s+(?=[a-z])/g, m => m) }));
    }

    // ---------------------------------------------------------------- typed pages
    // pages: [{ blocks:[{kind,text}], landscape }]. newPage(format, orient) comes from the converter (returns the jsPDF doc).
    // opts: { style:'clean'|'hand', format:'a4', orient:'p'|'l'|'auto' }. Returns { pages, usedHand }.
    async function buildTypedPages(newPage, pages, opts = {}) {
        const style = opts.style === 'hand' ? 'hand' : 'clean';
        const selFont = style === 'hand' ? await loadSelectedHandwriting() : null;
        const F = selFont || FONTS.caveat;
        const b64 = selFont ? selFont.b64 : null;
        let usedHand = false, count = 0;
        const fonts = new WeakSet();
        const uni = (pages || []).some(p => (p.blocks || []).some(b => needsUni(b.text || ''))) ? await loadUni() : null;
        const prep = doc => {
            if (fonts.has(doc)) return; fonts.add(doc);
            if (uni) addUni(doc, uni);
            if (b64) { try { doc.addFileToVFS(F.file, b64); doc.addFont(F.file, F.name, 'normal'); } catch { /* falls back to Helvetica */ } }
        };
        for (const pg of pages) {
            const blocks = (pg.blocks || []).filter(b => b && b.text);
            if (!blocks.length) continue;
            const orient = opts.orient === 'auto' ? (pg.landscape ? 'l' : 'p') : (opts.orient || 'p');
            let doc = newPage(opts.format || 'a4', orient); prep(doc); count++;
            const hasHand = !!(b64 && (doc.getFontList()[F.name]));
            const hand = style === 'hand' && hasHand; if (hand) usedHand = true;
            const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
            const M = Math.max(36, W * 0.09), maxW = W - M * 2, bottom = H - M;
            const base = hand ? 14.5 : 11.5, lead = hand ? 1.32 : 1.42;
            let y = M;
            let u = false, S = safe;
            const font = (kind, weight) => { if (u) doc.setFont('FSUni', weight === 'bold' ? 'bold' : 'normal'); else if (hand) doc.setFont(F.name, 'normal'); else doc.setFont('helvetica', weight || 'normal'); };
            const ensure = need => { if (y + need > bottom) { doc = newPage(opts.format || 'a4', orient); prep(doc); y = M; count++; } };
            doc.setTextColor(hand ? 28 : 20, hand ? 32 : 20, hand ? 52 : 20);
            for (const b of blocks) {
                const kind = b.kind || 'paragraph';
                u = !!(uni && doc.getFontList().FSUni && (!hand || needsUni(b.text))); S = u ? tidy : safe;
                if (kind === 'table_row') {
                    const cells = b.text.split(/\s*\|\s*/).filter((c, i, a) => c !== '' || a.length < 3);
                    const n = Math.max(1, cells.length), cw = maxW / n; font(kind); doc.setFontSize(base - 1);
                    const parts = cells.map(c => doc.splitTextToSize(S(c), cw - 8)), rows = Math.max(...parts.map(p => p.length)), rh = (base - 1) * lead;
                    ensure(rows * rh + 8);
                    parts.forEach((p, i) => doc.text(p, M + i * cw + 4, y + rh * 0.85));
                    y += rows * rh + 4; doc.setDrawColor(200); doc.setLineWidth(0.4); doc.line(M, y, M + maxW, y); y += 4;
                    continue;
                }
                const size = kind === 'heading' ? base * 1.45 : kind === 'caption' ? base * 0.85 : base;
                font(kind, kind === 'heading' ? 'bold' : kind === 'caption' ? 'italic' : 'normal'); doc.setFontSize(size);
                const indent = kind === 'list' ? 14 : 0;
                let txt = S(b.text); if (kind === 'list') txt = txt.replace(LIST_RE, '');
                const rows = doc.splitTextToSize(txt, maxW - indent), rh = size * lead;
                if (kind === 'heading') { y += size * 0.35; }
                ensure(rh * Math.min(rows.length, 3));
                if (kind === 'list') { doc.text('\u2022', M + 3, y + rh * 0.85); }
                for (const r of rows) { ensure(rh); doc.text(r, M + indent, y + rh * 0.85); y += rh; }
                y += kind === 'heading' ? size * 0.3 : size * 0.45;
            }
        }
        return { pages: count, usedHand };
    }

    // Vector page that keeps the original layout: each line of text and each drawn rule where it was in the photo.
    // Ink colour of one line: the average of its darkest pixels in the photo.
    function inkColor(canvas, x, y, w, h) {
        try {
            const d = canvas.getContext('2d').getImageData(Math.max(0, x | 0), Math.max(0, y | 0), Math.max(1, w | 0), Math.max(1, h | 0)).data, px = [];
            for (let i = 0; i < d.length; i += 4) px.push([d[i] * 0.3 + d[i + 1] * 0.6 + d[i + 2] * 0.1, i]);
            px.sort((a, b) => a[0] - b[0]);
            const dark = px.slice(0, Math.max(1, px.length * 0.06 | 0)), c = [0, 0, 0];
            for (const [, i] of dark) for (let n = 0; n < 3; n++) c[n] += d[i + n];
            return c.map(v => Math.round(v / dark.length * 0.85));
        } catch { return [25, 30, 60]; }
    }
    async function buildLayoutPage(newPage, r, canvas, opts) {
        const srcW = canvas.width, srcH = canvas.height;
        const selFont = opts.hand ? await loadSelectedHandwriting() : null;
        const F = selFont || FONTS.caveat;
        const b64 = selFont ? selFont.b64 : null;
        const wide = srcW > srcH, k0 = 842 / Math.max(srcW, srcH);
        const doc = opts.fit ? newPage([Math.min(srcW, srcH) * k0, Math.max(srcW, srcH) * k0], wide ? 'l' : 'p') : newPage(opts.format, opts.orient === 'auto' ? (wide ? 'l' : 'p') : opts.orient);
        const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), k = Math.min(W / srcW, H / srcH);
        const w = srcW * k / 1000, h = srcH * k / 1000, ox = (W - srcW * k) / 2, oy = (H - srcH * k) / 2;
        let hand = false;
        if (b64) { try { doc.addFileToVFS(F.file, b64); doc.addFont(F.file, F.name, 'normal'); hand = true; } catch {} }
        doc.setDrawColor(60, 70, 120); doc.setLineWidth(0.8);
        for (const [y0, x0, y1, x1] of r.circles || []) doc.ellipse(ox + (x0 + x1) / 2 * w, oy + (y0 + y1) / 2 * h, (x1 - x0) / 2 * w, (y1 - y0) / 2 * h);
        for (const [x1, y1, x2, y2] of r.rules) doc.line(ox + x1 * w, oy + y1 * h, ox + x2 * w, oy + y2 * h);
        for (const b of r.blocks) {
            const [y0, x0, y1, x1] = b.box, t = safe(b.text), bw = (x1 - x0) * w;
            doc.setFont(hand ? F.name : 'helvetica', !hand && b.kind === 'heading' ? 'bold' : 'normal');
            doc.setTextColor(...inkColor(canvas, x0 * srcW / 1000, y0 * srcH / 1000, (x1 - x0) * srcW / 1000, (y1 - y0) * srcH / 1000));
            let size = Math.max(4, (y1 - y0) * h * (hand ? 0.95 : 0.72)); doc.setFontSize(size);
            const tw = doc.getTextWidth(t); if (tw > bw && bw > 0) doc.setFontSize(size * bw / tw);
            doc.text(t, ox + x0 * w, oy + y1 * h - (y1 - y0) * h * 0.22);
        }
        return hand;
    }

    window.FSText = { turn, tidy, needsUni, loadUni, addUni, buildLayoutPage, addInvisibleText, linesToBlocks, buildTypedPages, loadHandwriting, loadSelectedHandwriting, saveCustomFont, getCustomFontMeta, removeCustomFont, isLatin, scriptInfo, safe };
})();
