'use strict';
// FileStudio Micro layout: packs 4, 6 or 9 pages onto one A4 sheet (for micro cheat sheets).
//
// Documents are NOT shrunk after the fact. Each cell gets a "logical page" that is bigger than the cell by 1/s, the document
// is laid out on it with micro typography (tight line spacing, small margins, small gaps, see docs.js), and every drawing call
// is mapped into the cell by the proxy below. Text stays real, selectable PDF text, text is measured with the same scaled font,
// so lines never overlap and nothing runs outside its cell. Photos are fitted into their cell untouched.
(function () {
    const A4 = [595.28, 841.89];
    const SIZES = { a4: A4, a3: [841.89, 1190.55], a5: [419.53, 595.28], letter: [612, 792] };
    const SHEET_MARGIN = 12;   // pt around the whole sheet
    const CELL_PAD = 3;        // pt inside every cell
    const DOC_MARGIN = 13;     // logical pt of margin inside a document page (docs.js uses it instead of 48 pt)
    // cols x rows on a portrait A4; s = how much each logical page is scaled down (body text 11 pt becomes 11 * s pt)
    const LAYOUTS = {
        '4': { cols: 2, rows: 2, s: 0.58, label: '4 pages per A4' },
        '6': { cols: 2, rows: 3, s: 0.48, label: '6 pages per A4' },
        '9': { cols: 3, rows: 3, s: 0.40, label: '9 pages per A4' }
    };

    // zoom: 1 = the layout's own text size; the Text size slider on the main screen passes 0.7 to 1.8
    function geometry(key, zoom) {
        const L = LAYOUTS[key] || LAYOUTS['4'];
        const z = Math.min(2.2, Math.max(0.5, +zoom || 1));
        const cw = (A4[0] - 2 * SHEET_MARGIN) / L.cols, ch = (A4[1] - 2 * SHEET_MARGIN) / L.rows;
        const bw = cw - 2 * CELL_PAD, bh = ch - 2 * CELL_PAD;   // usable box of one cell
        const s = L.s * z;
        return { L, s, cw, ch, bw, bh, per: L.cols * L.rows, spec: { s, lw: bw / s, lh: bh / s, m: DOC_MARGIN, lead: 1.16, gap: 2.5 } };
    }
    const specFor = (key, zoom) => geometry(key, zoom).spec;
    const bodyPt = (key, zoom) => Math.round(11 * geometry(key, zoom).s * 10) / 10;   // body text is 11 pt on the logical page

    function create(jsPDF, key, opt) {
        const G = geometry(key, opt && opt.zoom), L = G.L, per = G.per, cw = G.cw, ch = G.ch, bw = G.bw, bh = G.bh;
        let doc = null, used = 0, sheets = 0;

        // light dashed cut guides so the sheet can be trimmed into micro pages
        function guides() {
            doc.setDrawColor(190, 196, 205); doc.setLineWidth(0.3);
            if (doc.setLineDashPattern) doc.setLineDashPattern([2, 2], 0);
            for (let i = 0; i <= L.cols; i++) { const x = SHEET_MARGIN + i * cw; doc.line(x, SHEET_MARGIN, x, A4[1] - SHEET_MARGIN); }
            for (let j = 0; j <= L.rows; j++) { const y = SHEET_MARGIN + j * ch; doc.line(SHEET_MARGIN, y, A4[0] - SHEET_MARGIN, y); }
            if (doc.setLineDashPattern) doc.setLineDashPattern([], 0);
        }
        function nextCell() {
            if (!doc) { doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: 'p', compress: true }); sheets = 1; guides(); used = 0; }
            else if (used >= per) { doc.addPage('a4', 'p'); sheets++; guides(); used = 0; }
            const i = used++, c = i % L.cols, r = Math.floor(i / L.cols);
            return { x: SHEET_MARGIN + c * cw + CELL_PAD, y: SHEET_MARGIN + r * ch + CELL_PAD, w: bw, h: bh };
        }

        // A jsPDF-like page that draws into one cell. Only the calls docs.js uses are implemented.
        function page(format, orient) {
            let lw, lh;
            const f = Array.isArray(format) ? format : (SIZES[format] || A4);
            lw = Math.min(f[0], f[1]); lh = Math.max(f[0], f[1]);
            if (orient === 'l') [lw, lh] = [lh, lw];
            const cell = nextCell();
            const s = Math.min(cell.w / lw, cell.h / lh);
            const ox = cell.x + (cell.w - lw * s) / 2, oy = cell.y + (cell.h - lh * s) / 2;
            const P = {
                internal: { pageSize: { getWidth: () => lw, getHeight: () => lh } },
                setFont(a, b) { doc.setFont(a, b); return P; },
                setFontSize(z) { doc.setFontSize(z * s); return P; },
                setTextColor(...a) { doc.setTextColor(...a); return P; },
                setDrawColor(...a) { doc.setDrawColor(...a); return P; },
                setFillColor(...a) { doc.setFillColor(...a); return P; },
                setLineWidth(w) { doc.setLineWidth(w * s); return P; },
                getTextWidth(t) { return doc.getTextWidth(t) / s; },
                text(t, x, y, o) { doc.text(t, ox + x * s, oy + y * s, o); return P; },
                line(a, b, c, d) { doc.line(ox + a * s, oy + b * s, ox + c * s, oy + d * s); return P; },
                rect(x, y, w, h, st) { doc.rect(ox + x * s, oy + y * s, w * s, h * s, st); return P; },
                addImage(u, fm, x, y, w, h, alias, comp) { doc.addImage(u, fm, ox + x * s, oy + y * s, w * s, h * s, alias, comp); return P; }
            };
            return P;
        }

        // Put one photo into the next cell, centred and never stretched.
        function image(url, iw, ih) {
            const cell = nextCell();
            const r = Math.min(cell.w / iw, cell.h / ih), w = iw * r, h = ih * r;
            doc.addImage(url, 'JPEG', cell.x + (cell.w - w) / 2, cell.y + (cell.h - h) / 2, w, h, undefined, 'FAST');
        }

        return {
            key: String(key), per, s: G.s, label: L.label,
            // size of the logical page documents are laid out on, and the tight spacing docs.js should use
            spec: G.spec,
            page, image,
            count: () => sheets,
            output: () => doc.output('blob')
        };
    }

    window.FSMicro = { create, specFor, bodyPt, LAYOUTS, keys: Object.keys(LAYOUTS) };
})();
