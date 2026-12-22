'use strict';
// FSText: turns recognised text into PDF content.
//   searchable : an invisible text layer placed exactly over the photo, so the PDF can be searched and selected from.
//   typed pages: the page is rebuilt as real vector text (sharp at any zoom, tiny file), in a clean or handwriting style.
// Both work with Latin-script text. For other scripts the caller falls back to the plain picture PDF (jsPDF's built-in fonts have no other glyphs).
(() => {
    // Handwriting fonts (all SIL Open Font License). Fetched once from jsDelivr, cached by the service worker. Latin text only.
    const FONTS = {
        patrick: { name: 'PatrickHand', file: 'PatrickHand-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/patrickhand/PatrickHand-Regular.ttf' },
        kalam:   { name: 'Kalam', file: 'Kalam-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/kalam/Kalam-Regular.ttf' },
        indie:   { name: 'IndieFlower', file: 'IndieFlower-Regular.ttf', url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/indieflower/IndieFlower-Regular.ttf' }
    };
    const fontKey = () => { const k = window.FSSettings && FSSettings.get('handFont'); return FONTS[k] ? k : 'patrick'; };
    const fontCache = {}, fontTry = {};
    async function loadHandwriting(key) {
        key = FONTS[key] ? key : fontKey(); if (fontCache[key]) return fontCache[key];
        if (fontTry[key]) return fontTry[key];
        fontTry[key] = (async () => {
            try {
                const res = await fetch(FONTS[key].url, { mode: 'cors' }); if (!res.ok) return null;
                const buf = new Uint8Array(await res.arrayBuffer()); let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
                return (fontCache[key] = btoa(bin));
            } catch { return null; } finally { fontTry[key] = null; }
        })();
        return fontTry[key];
    }

    // jsPDF's built-in fonts speak WinAnsi (Latin-1 plus a few punctuation marks).
    const MAP = { '\u2018': "'", '\u2019': "'", '\u201C': '"', '\u201D': '"', '\u2013': '-', '\u2014': '-', '\u2026': '...', '\u00A0': ' ', '\u2022': '\u2022' };
    const latin = s => String(s).replace(/[\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u00A0]/g, c => MAP[c]);
    const safe = s => latin(s).replace(/[^\x20-\x7E\xA0-\xFF\u2022]/g, '?');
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
        const fk = fontKey(), F = FONTS[fk]; let b64 = null; if (style === 'hand') b64 = await loadHandwriting(fk);
        let usedHand = false, count = 0;
        const fonts = new WeakSet();
        const prep = doc => {
            if (fonts.has(doc)) return; fonts.add(doc);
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
            const font = (kind, weight) => { if (hand) doc.setFont(F.name, 'normal'); else doc.setFont('helvetica', weight || 'normal'); };
            const ensure = need => { if (y + need > bottom) { doc = newPage(opts.format || 'a4', orient); prep(doc); y = M; count++; } };
            doc.setTextColor(hand ? 28 : 20, hand ? 32 : 20, hand ? 52 : 20);
            for (const b of blocks) {
                const kind = b.kind || 'paragraph';
                if (kind === 'table_row') {
                    const cells = b.text.split(/\s*\|\s*/).filter((c, i, a) => c !== '' || a.length < 3);
                    const n = Math.max(1, cells.length), cw = maxW / n; font(kind); doc.setFontSize(base - 1);
                    const parts = cells.map(c => doc.splitTextToSize(safe(c), cw - 8)), rows = Math.max(...parts.map(p => p.length)), rh = (base - 1) * lead;
                    ensure(rows * rh + 8);
                    parts.forEach((p, i) => doc.text(p, M + i * cw + 4, y + rh * 0.85));
                    y += rows * rh + 4; doc.setDrawColor(200); doc.setLineWidth(0.4); doc.line(M, y, M + maxW, y); y += 4;
                    continue;
                }
                const size = kind === 'heading' ? base * 1.45 : kind === 'caption' ? base * 0.85 : base;
                font(kind, kind === 'heading' ? 'bold' : kind === 'caption' ? 'italic' : 'normal'); doc.setFontSize(size);
                const indent = kind === 'list' ? 14 : 0;
                let txt = safe(b.text); if (kind === 'list') txt = txt.replace(LIST_RE, '');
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

    window.FSText = { addInvisibleText, linesToBlocks, buildTypedPages, loadHandwriting, isLatin, scriptInfo, safe };
})();
