'use strict';
// FSDoc (FileStudio v6): Typesets structured OCR blocks into clean or handwritten PDF pages.
// Respects Online AI layout decisions AND learned Offline AI layout profiles (FSOfflineLearn).
(() => {
    const rgb = (c, fallback) => /^#[0-9a-f]{6}$/i.test(c || '')
        ? [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))
        : (fallback || [28, 32, 60]);

    async function render(newPage, blocks, opts = {}) {
        const learned = (!opts.layout && window.FSOfflineLearn) ? FSOfflineLearn.getLearnedLayout(opts.category || '') : null;
        const lay = Object.assign({ paper: 'ruled', lineSpacing: 26, titleSize: 19, headingSize: 16, textSize: 12.5, inkColor: '#1c203c' }, learned || {}, opts.layout || {});
        const LINE = Math.max(18, Math.min(36, Number(opts.lineSpacing || lay.lineSpacing) || 26));
        const TOP = 64, LEFT = 74, RIGHT = 40, MARKS = 38;
        const SIZE = {
            title: Number(lay.titleSize) || 19,
            heading: Number(lay.headingSize) || 16,
            item: Number(lay.textSize) || 12.5,
            bullet: Number(lay.textSize) || 12.5,
            text: Number(lay.textSize) || 12.5,
            table: Math.max(10, (Number(lay.textSize) || 12.5) - 0.5)
        };
        const useRuled = typeof opts.ruled === 'boolean' ? opts.ruled : (lay.paper !== 'plain');
        const useHand = typeof opts.hand === 'boolean' ? opts.hand : !!lay.hand;
        const defaultInk = rgb(lay.inkColor, [28, 32, 60]);

        const selFont = useHand && window.FSText && FSText.loadSelectedHandwriting ? await FSText.loadSelectedHandwriting() : null;
        const F = selFont || { name: 'Caveat', file: 'Caveat-Regular.ttf' };
        const b64 = selFont ? selFont.b64 : (useHand && window.FSText ? await FSText.loadHandwriting('caveat') : null);
        const safe = s => window.FSText ? FSText.safe(s) : String(s);

        const allText = (blocks || []).map(b => b ? `${b.number || ''} ${b.text || ''} ${b.marks || ''} ${JSON.stringify(b.shapes || '')}` : '').join(' ');
        const uni = window.FSText && FSText.needsUni(allText) ? await FSText.loadUni() : null;
        let doc, W, H, y, hand = false, u = false;
        const S = s => u ? FSText.tidy(s) : safe(s);
        const page = () => {
            doc = newPage('a4', 'p');
            W = doc.internal.pageSize.getWidth();
            H = doc.internal.pageSize.getHeight();
            hand = false;
            if (b64) { try { doc.addFileToVFS(F.file, b64); doc.addFont(F.file, F.name, 'normal'); hand = true; } catch {} }
            if (uni) FSText.addUni(doc, uni);
            if (useRuled) {
                doc.setDrawColor(200, 212, 232); doc.setLineWidth(0.5);
                for (let l = TOP; l < H - 30; l += LINE) doc.line(24, l + 5, W - 24, l + 5);
                doc.setDrawColor(232, 170, 170); doc.line(LEFT - 14, 30, LEFT - 14, H - 24);
            }
            y = TOP;
        };
        let cur = { size: 12, bold: false };
        const MAIN = '\\n\\x20-\\x7E\\xA0-\\xB1\\xB4-\\xB8\\xBA-\\xFF\\u2022';
        const mixed = () => hand && !!uni && !!doc.getFontList().FSUni;
        const parts = s => s.match(new RegExp(`[${MAIN}]+|[^${MAIN}]+`, 'g')) || [];
        const pick = p => {
            const sym = !new RegExp(`^[${MAIN}]`).test(p);
            doc.setFont(sym ? 'FSUni' : F.name, sym && cur.bold ? 'bold' : 'normal'); doc.setFontSize(sym ? cur.size : cur.size * 1.45);
        };
        const width = s => mixed() ? parts(s).reduce((n, p) => (pick(p), n + doc.getTextWidth(p)), 0) : doc.getTextWidth(s);
        const put = (s, x, y, o) => {
            if (!mixed()) return doc.text(s, x, y, o);
            x -= o && o.align === 'center' ? width(s) / 2 : o && o.align === 'right' ? width(s) : 0;
            for (const p of parts(s)) { pick(p); doc.text(p, x, y, o && o.baseline ? { baseline: o.baseline } : undefined); x += doc.getTextWidth(p); }
        };
        const wrap = (s, max) => {
            if (!mixed()) return doc.splitTextToSize(s, max);
            const out = [];
            for (const para of s.split('\n')) {
                let line = '';
                for (const word of para.split(' ')) { const t = line ? line + ' ' + word : word; if (line && width(t) > max) { out.push(line); line = word; } else line = t; }
                out.push(line);
            }
            return out;
        };
        const font = (size, bold) => {
            cur = { size, bold };
            doc.setFont(u ? 'FSUni' : hand ? F.name : 'helvetica', (u || !hand) && bold ? 'bold' : 'normal');
            doc.setFontSize(hand ? size * 1.45 : size);
        };
        const next = () => { y += LINE; };
        page();

        // Diagrams: redraw the AI's shapes; if there are none, place the cut-out from the photo.
        const figure = b => {
            const shapes = Array.isArray(b.shapes) ? b.shapes.filter(Array.isArray) : [], src = opts.source;
            let cut = null;
            if (!shapes.length && src && src.width && Array.isArray(b.box)) {
                const [t, l, bt, r] = b.box.map(Number), sw = (r - l) / 1000 * src.width, sh = (bt - t) / 1000 * src.height;
                if (sw > 8 && sh > 8) {
                    const c = document.createElement('canvas'); c.width = sw; c.height = sh;
                    c.getContext('2d').drawImage(src, l / 1000 * src.width, t / 1000 * src.height, sw, sh, 0, 0, sw, sh);
                    cut = FSText.turn(c, opts.rotate);
                }
            }
            if (!shapes.length && !cut) return;
            const maxW = W - LEFT - RIGHT, asp = cut ? cut.height / cut.width : Math.min(1.5, Math.max(0.2, Number(b.aspect) || 0.6));
            let w = maxW * 0.7, h = w * asp;
            if (h > 260) { h = 260; w = h / asp; }
            if (y + h > H - 36) page();
            const x0 = LEFT + (maxW - w) / 2, y0 = y - 10, X = v => x0 + v / 1000 * w, Y = v => y0 + v / 1000 * h;
            if (cut) doc.addImage(cut.toDataURL('image/jpeg', 0.85), 'JPEG', x0, y0, w, h);
            doc.setLineWidth(1);
            for (const [t, ...a] of shapes) {
                const ink = rgb(/^#/.test(a[a.length - 1]) ? a[a.length - 1] : '', defaultInk), n = a.filter(v => typeof v === 'number');
                doc.setDrawColor(...ink); doc.setTextColor(...ink);
                if (t === 'text') {
                    const label = String(a[2] || '');
                    u = !!(uni && doc.getFontList().FSUni);
                    font(SIZE.text, false); put(S(label), X(a[0]), Y(a[1]), { align: 'center', baseline: 'middle' });
                } else if (t === 'circle') doc.ellipse(X(n[0]), Y(n[1]), n[2] / 1000 * w, n[2] / 1000 * w);
                else {
                    for (let i = 0; i + 3 < n.length; i += 2) doc.line(X(n[i]), Y(n[i + 1]), X(n[i + 2]), Y(n[i + 3]));
                    if (t === 'arrow' && n.length >= 4) {
                        const [px, py, qx, qy] = n.slice(-4).map((v, i) => i % 2 ? Y(v) : X(v)), g = Math.atan2(qy - py, qx - px);
                        for (const d of [2.65, -2.65]) doc.line(qx, qy, qx + 6 * Math.cos(g + d), qy + 6 * Math.sin(g + d));
                    }
                }
            }
            y += Math.ceil(h / LINE) * LINE;
        };

        let first = true;
        for (const b of blocks || []) {
            if (!b) continue;
            if (b.type === 'pagebreak') { if (!first && y > TOP) next(); continue; }
            if (b.type === 'figure') { figure(b); first = false; continue; }
            const type = SIZE[b.type] ? b.type : 'text';
            const big = type === 'title' || type === 'heading' || !!b.bold;
            const extraGap = Math.min(1, Math.max(0, big && !first ? 1 : 0));
            for (let g = 0; g < extraGap && y > TOP; g++) next();
            if (y > H - 36 - (big ? LINE : 0)) page();
            first = false;

            u = !!(uni && doc.getFontList().FSUni);
            font(SIZE[type], big);
            doc.setTextColor(...rgb(b.color, defaultInk));
            const number = b.number ? S(String(b.number).replace(/\.$/, '') + '.') : '';
            const hang = type === 'item' ? Math.max(28, width(number) + 8) : type === 'bullet' ? 16 : 0;
            const room = Math.max(120, W - LEFT - RIGHT - hang - (b.marks ? MARKS : 0));
            const rawText = type === 'table' ? String(b.text || '').replace(/\s*\|\s*/g, '     ') : String(b.text || '');
            const rows = wrap(S(rawText), room);
            const align = b.align || (type === 'title' ? 'center' : 'left');

            rows.forEach((r, i) => {
                if (y > H - 36) page();
                font(SIZE[type], big); doc.setTextColor(...rgb(b.color, defaultInk));
                if (!i && type === 'item' && b.number) put(number, LEFT, y);
                if (!i && type === 'bullet') doc.text('\u2022', LEFT + 4, y);
                let tx = LEFT + hang;
                let textOpts;
                if (align === 'center') { tx = (W + LEFT - RIGHT) / 2; textOpts = { align: 'center' }; }
                else if (align === 'right') { tx = W - RIGHT - (b.marks ? MARKS : 0); textOpts = { align: 'right' }; }
                put(r, tx, y, textOpts);
                if (b.underline) {
                    const tw = width(r);
                    const ux = align === 'center' ? tx - tw / 2 : align === 'right' ? tx - tw : tx;
                    doc.setDrawColor(...rgb(b.color, defaultInk));
                    doc.setLineWidth(0.7);
                    doc.line(ux, y + 2.5, ux + tw, y + 2.5);
                }
                if (i === rows.length - 1 && b.marks) put(S(String(b.marks)), W - RIGHT, y, { align: 'right' });
                next();
            });
        }
        return { doc, hand, ruled: useRuled, lineSpacing: LINE };
    }

    window.FSDoc = { render };
})();
