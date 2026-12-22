'use strict';
// Smart Assist: reads a file's own content and suggests a name. No AI download, no network (OCR is the only optional download).
// Pipeline: extractors (this file) -> intel.js (headings, entities, categories) -> tinyml.js (learned ranking + calibrated confidence).
(() => {
    const GENERIC_NAMES = /^(document|untitled|scan|img|image|photo|pic|file|download|new\s*doc|microsoft\s*word|presentation|workbook|book|ebook|pdf|export|output|converted(_document)?|whatsapp\s*image|screenshot|camscanner|adobe\s*scan)[\s_-]*\d*$/i;
    const BAD_CHARS = /[\\/:*?"<>|\x00-\x1f]/g;
    const infoCache = new WeakMap();   // extracted info per File, so a re-scan does not read the file twice

    function cleanTitle(raw, maxLen = 76) {
        if (!raw) return '';
        let s = String(raw)
            .replace(/\u00A0/g, ' ')
            .replace(/[\r\n\t]+/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(BAD_CHARS, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        s = s.replace(/\.(pdf|docx?|epub|pptx?|xlsx?|txt|html?|md|rtf|odt|odp|ods)$/i, '').trim();
        if (!s || s.length < 2 || GENERIC_NAMES.test(s)) return '';
        if (/^[\d\s._-]+$/.test(s)) return '';
        if (s.length > maxLen) {
            s = s.slice(0, maxLen).replace(/\s+\S*$/, '').trim() || s.slice(0, maxLen).trim();
        }
        return s;
    }

    function xmlText(xmlStr, tagNames) {
        try {
            const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
            for (const name of tagNames) {
                for (const el of doc.getElementsByTagName('*')) {
                    const ln = el.localName || (el.nodeName || '').split(':').pop();
                    if (ln === name && el.textContent && el.textContent.trim()) return el.textContent.trim();
                }
            }
        } catch {}
        return '';
    }

    function decodeEntities(s) {
        return String(s || '')
            .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    }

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

    async function needLib(name) {
        if (window[name]) return true;
        if (window.loadLib) {
            try { await window.loadLib(name); return !!window[name]; } catch { return false; }
        }
        return false;
    }


    // --- Scheduling: the page's responsiveness comes before analysis speed ---
    const gate = { lastInput: 0 };
    ['pointerdown', 'touchstart', 'touchmove', 'wheel', 'keydown', 'input'].forEach(t =>
        addEventListener(t, () => { gate.lastInput = performance.now(); }, { passive: true, capture: true }));
    addEventListener('scroll', () => { gate.lastInput = performance.now(); }, { passive: true, capture: true });
    function whenIdle(maxWait = 4000) {
        const start = performance.now();
        return new Promise(res => {
            const step = () => {
                const now = performance.now();
                if (now - start >= maxWait || (!document.hidden && now - gate.lastInput > 350)) return res();
                setTimeout(step, 120);
            };
            step();
        });
    }
    const yieldToMain = () => (self.scheduler && scheduler.yield) ? scheduler.yield() : new Promise(r => setTimeout(r, 0));

    function readHead(entry, maxChars) {
        return new Promise((res, rej) => {
            let out = '', done = false;
            const h = entry.internalStream('string');
            const fin = () => { if (!done) { done = true; res(out); } };
            h.on('data', d => { out += d; if (out.length >= maxChars) { try { h.pause(); } catch {} fin(); } })
                .on('error', e => { if (!done) { done = true; rej(e); } })
                .on('end', fin);
            h.resume();
        });
    }
    const TXT_RE = /<(?:\w+:)?t(?:\s[^>]*)?>([^<]*)<\/(?:\w+:)?t>/g;
    const joinT = xml => { let o = '', m; TXT_RE.lastIndex = 0; while ((m = TXT_RE.exec(xml))) o += m[1]; return decodeEntities(o); };

    // --- Content extractors: each returns { text, lines[{t,size?,level?,page?}], metaTitle, author, ... } for FSIntel ---
    // They read only the START of each file and never build a DOM for a whole document.
    const MAX_TEXT = 8000;
    const entities = s => decodeEntities(s);
    const stripTags = s => entities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

    async function extractEpub(file) {
        if (!(await needLib('JSZip'))) return null;
        const z = await window.JSZip.loadAsync(file);
        const contFile = z.file('META-INF/container.xml');
        if (!contFile) return null;
        const mOpf = /full-path="([^"]+)"/i.exec(await readHead(contFile, 4000));
        if (!mOpf) return null;
        const opfPath = mOpf[1];
        const opfFile = z.file(opfPath);
        if (!opfFile) return null;
        const opf = await readHead(opfFile, 60000);
        const title = cleanTitle(xmlText(opf, ['title']));
        const author = cleanTitle(xmlText(opf, ['creator']), 60);
        const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
        const man = {};
        for (const m of opf.matchAll(/<item\s[^>]*>/g)) {
            const id = /\bid="([^"]+)"/.exec(m[0]), hr = /href="([^"]+)"/.exec(m[0]);
            if (id && hr) man[id[1]] = hr[1];
        }
        let body = '', chaptersRead = 0;
        for (const m of opf.matchAll(/<itemref\s[^>]*idref="([^"]+)"/g)) {
            const href = man[m[1]];
            if (!href || !/\.(x?html?)$/i.test(href)) continue;
            const f = z.file(resolveZipPath(base, decodeURIComponent(href)));
            if (!f) continue;
            const t = stripTags((await readHead(f, 30000)).replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' '));
            if (t.length > 40) { body += t + '\n'; if (++chaptersRead >= 4 || body.length > 4500) break; }
        }
        const lines = [];
        if (title) lines.push({ t: title, level: 1 });
        body.split('\n').forEach(l => lines.push({ t: l.slice(0, 200) }));
        return {
            category: 'E-book', metaTitle: title, author, text: `${title}\n${author}\n${body}`.slice(0, MAX_TEXT), lines,
            sampleText: `Title: ${title || 'Unknown'}\nAuthor: ${author || 'Unknown'}\nContent:\n${body.slice(0, 2200)}`,
            preserveNote: 'Keeps the cover and book-style text.'
        };
    }

    const DOCX_LEVEL = { title: 1, subtitle: 3, heading1: 2, heading2: 3, heading3: 4 };
    async function extractDocx(file) {
        if (!(await needLib('JSZip'))) return null;
        const z = await window.JSZip.loadAsync(file);
        let title = '', author = '';
        const core = z.file('docProps/core.xml');
        if (core) {
            const cXml = await readHead(core, 20000);
            title = cleanTitle(xmlText(cXml, ['title']));
            author = cleanTitle(xmlText(cXml, ['creator']), 36);
        }
        let hasTables = false;
        const hasCharts = Object.keys(z.files).some(p => /^word\/charts\/.+\.xml$/i.test(p));
        const lines = [];
        const docFile = z.file('word/document.xml');
        if (docFile) {
            const dXml = await readHead(docFile, 400000);
            hasTables = /<w:tbl[\s>]/i.test(dXml);
            let total = 0, pm, n = 0;
            const P_RE = /<w:p[\s>][\s\S]*?<\/w:p>/g;
            while ((pm = P_RE.exec(dXml))) {
                const txt = joinT(pm[0]).replace(/\s+/g, ' ').trim();
                if (++n % 200 === 0) await yieldToMain();
                if (!txt) continue;
                const sv = /<w:pStyle\s[^>]*?w:val="([^"]*)"/.exec(pm[0]);
                lines.push({ t: txt.slice(0, 300), level: sv ? (DOCX_LEVEL[sv[1].toLowerCase()] || 0) : 0 });
                total += txt.length;
                if (total >= MAX_TEXT) break;
            }
        }
        const text = lines.map(l => l.t).join('\n');
        return {
            category: 'Word Document', metaTitle: title, author, text, lines,
            sampleText: `Metadata Title: ${title || 'None'}\nContent:\n${text.slice(0, 2200)}`,
            preserveNote: `Preserves headings, bold/italic paragraphs, lists${hasTables ? ', tables' : ''}${hasCharts ? ', charts' : ''}, and images.`
        };
    }

    async function extractPptx(file) {
        if (!(await needLib('JSZip'))) return null;
        const z = await window.JSZip.loadAsync(file);
        let title = '', slideFiles = [];
        const core = z.file('docProps/core.xml');
        if (core) title = cleanTitle(xmlText(await readHead(core, 20000), ['title']));
        z.forEach(p => { if (/^ppt\/slides\/slide\d+\.xml$/i.test(p)) slideFiles.push(p); });
        slideFiles.sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
        const lines = [];
        let total = 0;
        for (let i = 0; i < Math.min(slideFiles.length, 6); i++) {
            const xml = await readHead(z.file(slideFiles[i]), 60000);
            let m, first = true; TXT_RE.lastIndex = 0;
            while ((m = TXT_RE.exec(xml))) {
                const t = decodeEntities(m[1]).trim();
                if (!t) continue;
                lines.push({ t: t.slice(0, 200), level: first ? (i === 0 ? 1 : 3) : 0 });
                first = false; total += t.length;
            }
            if (total > MAX_TEXT) break;
            await yieldToMain();
        }
        const text = lines.map(l => l.t).join('\n');
        return {
            category: slideFiles.length ? `Presentation (${slideFiles.length} slides)` : 'Presentation', metaTitle: title, text, lines, preferLandscape: true,
            sampleText: text.slice(0, 2200),
            preserveNote: 'Preserves slide layouts, bullet points, tables, charts, and embedded graphics.'
        };
    }

    async function extractXlsx(file) {
        if (!(await needLib('JSZip'))) return null;
        const z = await window.JSZip.loadAsync(file);
        let title = '', sheets = [];
        const core = z.file('docProps/core.xml');
        if (core) title = cleanTitle(xmlText(await readHead(core, 20000), ['title']));
        const wb = z.file('xl/workbook.xml');
        if (wb) for (const m of (await readHead(wb, 60000)).matchAll(/<sheet\s[^>]*name="([^"]+)"/g)) sheets.push(decodeEntities(m[1]));
        // Column headers and labels live at the start of the shared strings table.
        const ss = z.file('xl/sharedStrings.xml');
        const lines = [];
        if (ss) { let m; const xml = await readHead(ss, 40000); TXT_RE.lastIndex = 0; while ((m = TXT_RE.exec(xml)) && lines.length < 60) { const t = decodeEntities(m[1]).trim(); if (t) lines.push({ t: t.slice(0, 120) }); } }
        const real = sheets.filter(n => !/^(sheet|table|blad|hoja|feuille)\s*\d*$/i.test(n));
        const text = (sheets.length ? 'Sheets: ' + sheets.join(', ') + '\n' : '') + lines.map(l => l.t).join('\n');
        return {
            category: 'Spreadsheet / Data', metaTitle: title, sheetName: real[0] || '', text, lines: lines, preferLandscape: true,
            sampleText: `Workbook Title: ${title || 'None'}\nSheets: ${sheets.join(', ') || 'Sheet1'}\n${text.slice(0, 1200)}`,
            preserveNote: 'Preserves table gridlines, column proportions, headers, and embedded charts.'
        };
    }

    async function extractOdf(file, ext) {
        if (!(await needLib('JSZip'))) return null;
        const z = await window.JSZip.loadAsync(file);
        let title = '';
        const meta = z.file('meta.xml');
        if (meta) title = cleanTitle(xmlText(await readHead(meta, 20000), ['title']));
        const lines = [];
        const cont = z.file('content.xml');
        if (cont) {
            const cXml = await readHead(cont, 250000);
            const re = /<text:(h|p)\b([^>]*)>([\s\S]*?)<\/text:\1>/g;
            let m, total = 0;
            while ((m = re.exec(cXml)) && total < MAX_TEXT) {
                const t = stripTags(m[3]);
                if (!t) continue;
                const lv = m[1] === 'h' ? parseInt((/outline-level="(\d+)"/.exec(m[2]) || [0, 2])[1], 10) : 0;
                lines.push({ t: t.slice(0, 300), level: lv ? Math.min(lv + 1, 4) : 0 }); total += t.length;
            }
        }
        const text = lines.map(l => l.t).join('\n');
        const isSlide = ext === 'odp', isSheet = ext === 'ods';
        return {
            category: isSlide ? 'Presentation' : (isSheet ? 'Spreadsheet' : 'OpenDocument'), metaTitle: title, text, lines,
            preferLandscape: isSlide || isSheet, sampleText: text.slice(0, 2200),
            preserveNote: 'Preserves headings, tables, charts, and embedded media.'
        };
    }

    async function extractText(file, ext) {
        const raw = await file.slice(0, 24576).text();
        let lines = [], metaTitle = '', text = raw;
        if (ext === 'html' || ext === 'htm') {
            const re = /<(title|h1|h2|h3)\b[^>]*>([\s\S]*?)<\/\1>/gi; let m;
            while ((m = re.exec(raw)) && lines.length < 25) { const t = stripTags(m[2]); if (t) lines.push({ t: t.slice(0, 200), level: m[1].toLowerCase() === 'h2' ? 3 : m[1].toLowerCase() === 'h3' ? 4 : 1 }); }
            const body = stripTags(raw.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')).slice(0, MAX_TEXT);
            body.split(/(?<=[.!?])\s+/).slice(0, 30).forEach(s => lines.push({ t: s.slice(0, 200) }));
            text = lines.map(l => l.t).join('\n');
        } else if (ext === 'md') {
            lines = raw.split(/\r?\n/).filter(l => l.trim()).slice(0, 120).map(l => { const m = /^(#{1,4})\s+(.*)$/.exec(l); return m ? { t: m[2].replace(/[*_`]/g, ''), level: m[1].length === 1 ? 1 : m[1].length + 1 } : { t: l.replace(/[*_`>]/g, '') }; });
        } else if (ext === 'json') {
            try {
                const o = JSON.parse(raw.length < 24576 ? raw : '{}');
                const pick = ['title', 'name', 'subject', 'description', 'label'].map(k => o && typeof o === 'object' && typeof o[k] === 'string' ? o[k] : '').find(Boolean);
                if (pick) lines.push({ t: pick.slice(0, 200), level: 1 });
                if (o && typeof o === 'object') lines.push({ t: Object.keys(o).slice(0, 12).join(' ') });
            } catch {}
            if (!lines.length) lines = raw.split(/\r?\n/).filter(l => l.trim()).slice(0, 40).map(t => ({ t }));
        } else if (ext === 'rtf') {
            const plain = raw.replace(/\{\\\*[^{}]*\}/g, ' ').replace(/\\par[d]?/g, '\n').replace(/\\'[0-9a-f]{2}/gi, ' ').replace(/\\[a-z]+-?\d*\s?/gi, ' ').replace(/[{}]/g, ' ');
            lines = plain.split(/\n/).map(s => s.trim()).filter(s => s.length > 1).slice(0, 120).map(t => ({ t }));
        } else {
            lines = raw.split(/\r?\n/).map(s => s.trim()).filter(s => s.length >= 2 && !/^[-=_*#\/]{3,}$/.test(s)).slice(0, 150).map(t => ({ t: t.replace(/^(\/\/|#|\/\*|--)\s*/, '').slice(0, 300) }));
        }
        if (ext !== 'html' && ext !== 'htm') text = lines.map(l => l.t).join('\n').slice(0, MAX_TEXT);
        const isCode = ['js', 'py', 'java', 'c', 'cpp', 'php', 'sql', 'xml', 'css', 'json', 'tex'].includes(ext);
        return {
            category: isCode ? `Code (${ext.toUpperCase()})` : (ext === 'csv' || ext === 'tsv' ? 'Data Table' : 'Text Document'),
            metaTitle, text, lines, preferLandscape: ext === 'csv' || ext === 'tsv', sampleText: text.slice(0, 2200),
            preserveNote: isCode ? 'Preserves indentation and syntax lines in monospace.' : 'Preserves clean paragraphs, headings, and tables.'
        };
    }

    // PDF: text with font sizes and positions (for heading detection). Reads at most 3 pages; "scanned" PDFs have almost no text.
    async function extractPdf(file, deepPages, onProgress) {
        if (onProgress) onProgress({ pct: 10, step: 'Loading PDF reader…' });
        if (!(await needLib('pdfjsLib'))) return null;
        await intel();
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        if (onProgress) onProgress({ pct: 18, step: 'Opening PDF…' });
        const data = await file.arrayBuffer();
        const pdf = await window.pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
        try {
            const numPages = pdf.numPages;
            let metaTitle = '', metaAuthor = '';
            try {
                const meta = await pdf.getMetadata();
                if (meta && meta.info) { metaTitle = cleanTitle(meta.info.Title); metaAuthor = cleanTitle(meta.info.Author, 36); }
            } catch {}
            const lines = [];
            let chars = 0;
            const pagesToRead = Math.min(numPages, deepPages || 3);
            for (let p = 1; p <= pagesToRead; p++) {
                try {
                    const pct = 22 + Math.round(((p - 1) / Math.max(1, pagesToRead)) * 46);
                    if (onProgress) onProgress({ pct, step: numPages === 1 ? 'Scanning full page…' : `Scanning page ${p} of ${pagesToRead}…`, page: p, totalPages: pagesToRead });
                    const page = await pdf.getPage(p);
                    const tc = await page.getTextContent();
                    const pl = window.FSIntel.groupPdfItems(tc.items, p);
                    pl.forEach(l => { lines.push(l); chars += l.t.length; });
                    page.cleanup();
                    if (onProgress) onProgress({ pct: 22 + Math.round((p / Math.max(1, pagesToRead)) * 48), step: numPages === 1 ? 'Scanned full page' : `Scanned page ${p} of ${pagesToRead}`, page: p, totalPages: pagesToRead });
                    if (chars >= MAX_TEXT) break;
                    await yieldToMain();
                } catch {}
            }
            const text = lines.map(l => l.t).join('\n').slice(0, MAX_TEXT);
            return {
                category: numPages >= 25 ? `PDF Book (${numPages} pages)` : `PDF (${numPages} page${numPages > 1 ? 's' : ''})`,
                metaTitle, author: metaAuthor, numPages, pagesScanned: pagesToRead, text, lines,
                needsOcr: chars < 40,
                sampleText: `PDF Metadata Title: ${metaTitle || 'None'}\nAuthor: ${metaAuthor || 'None'}\nPages: ${numPages}\nContent:\n${text.slice(0, 2200)}`,
                preserveNote: numPages > 1 ? `Converts all ${numPages} pages into crisp JPGs bundled in a single ZIP.` : 'Converts this page into a high-resolution JPG.'
            };
        } finally {
            pdf.destroy();
        }
    }

    async function inspectImage(item) {
        return new Promise(resolve => {
            const img = new Image();
            img.onload = () => {
                const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
                let looksLikeScan = false;
                try {
                    const c = document.createElement('canvas');
                    c.width = 64; c.height = 64;
                    const g = c.getContext('2d');
                    if (g) {
                        g.drawImage(img, 0, 0, 64, 64);
                        const d = g.getImageData(0, 0, 64, 64).data;
                        let bright = 0, lowSat = 0;
                        const total = d.length / 4;
                        for (let i = 0; i < d.length; i += 4) {
                            const r = d[i], gr = d[i + 1], b = d[i + 2];
                            const lum = (r * 77 + gr * 150 + b * 29) >> 8;
                            const spread = Math.max(r, gr, b) - Math.min(r, gr, b);
                            if (lum > 175) bright++;
                            if (spread < 28) lowSat++;
                        }
                        if (bright / total > 0.55 && lowSat / total > 0.72) looksLikeScan = true;
                    }
                    c.width = c.height = 0;
                } catch {}
                const nameLooksScan = /(scan|doc|note|page|receipt|bill|whatsapp|camscanner|img_)/i.test(item.file.name || '');
                resolve({ w, h, landscape: w > h * 1.15, looksLikeScan: looksLikeScan || nameLooksScan });
            };
            img.onerror = () => resolve({ w: 0, h: 0, landscape: false, looksLikeScan: false });
            img.src = item.url;
        });
    }

    // --- Result builder ---

    // --- Lazy loaders (each piece is downloaded only when first needed, then reused) ---
    const loaders = {};
    function loadOnce(key, src, global) {
        if (window[global]) return Promise.resolve(window[global]);
        return loaders[key] || (loaders[key] = new Promise((res, rej) => {
            const sc = document.createElement('script');
            sc.src = src; sc.async = true;
            sc.onload = () => window[global] ? res(window[global]) : (delete loaders[key], rej(new Error(key + ' did not load')));
            sc.onerror = () => { delete loaders[key]; sc.remove(); rej(new Error(key + ' could not be loaded')); };
            document.head.appendChild(sc);
        }));
    }
    const BASE = (() => { try { return document.currentScript && document.currentScript.src ? document.currentScript.src.replace(/[^/]*$/, '') : 'rename/'; } catch { return 'rename/'; } })();
    const intel = async () => { await loadOnce('tiny', BASE + 'tinyml.js', 'FSTiny'); return loadOnce('intel', BASE + 'intel.js', 'FSIntel'); };
    const ocrMod = () => loadOnce('ocr', BASE + 'ocr.js', 'FSOcr');

    async function buildResult(files, mode, f, ext, info, opts, extra) {
        const I = await intel();
        const ocr = opts.ocr || null;
        const lines = ocr ? ocr.lines : (info && info.lines);
        const text = ocr ? ocr.text : (info && info.text) || '';
        const r = I.analyze({ filename: f.name, ext, text, lines, title: info && info.metaTitle, author: info && info.author, sheetName: info && info.sheetName, pages: info && info.numPages, ocrConfidence: ocr && typeof ocr.confidence === 'number' ? ocr.confidence : undefined, photoSet: !!(ocr && ocr.photoSet) });
        let name = r.name, source = `${r.source}`, engineUsed = 'instant';

        const signals = r.signals.length ? r.signals.join(' · ') : '';
        let summary = r.conservative
            ? 'Not enough readable content to name this with confidence, so a safe, generic name is suggested. Edit it or read the text with OCR.'
            : signals;
        if (info && info.preserveNote) summary = `${summary}${summary ? ' ' : ''}${info.preserveNote}`.trim();
        if (ocr) summary = `Read ${ocr.pagesRead || 1} ${ocr.photoSet ? 'photo' : 'page'}${(ocr.pagesRead || 1) > 1 ? 's' : ''} with on-device OCR. ${summary}`;
        if (ocr && typeof ocr.confidence === 'number' && ocr.confidence < 55) summary += ' The text was hard to read. If it is not English, choose the text language below and tap Read text again.';

        const actions = [];
        if (name) actions.push({ id: 'rename', label: 'Use suggested name', value: name });
        (r.alternatives || []).slice(0, 2).forEach(a => { if (a !== name) actions.push({ id: 'alt', label: `Or: ${a.replace(/_/g, ' ')}`, value: a }); });
        const layoutPref = info && info.preferLandscape ? 'a4-l' : (ext === 'epub' ? 'a5-p' : '');
        if (layoutPref === 'a4-l') actions.push({ id: 'page', label: 'Use A4 Landscape', fmt: 'a4', o: 'l' });
        else if (layoutPref === 'a5-p') actions.push({ id: 'page', label: 'Booklet A5 Portrait', fmt: 'a5', o: 'p' });
        const needsOcr = !!(extra && extra.canOcr) && (!ocr);
        if (needsOcr) actions.push({ id: 'ocr', label: 'Read text (OCR)', deep: false });
        else if (ocr && ocr.totalPages > ocr.pagesRead) actions.push({ id: 'ocr', label: `Scan more pages (${ocr.pagesRead}/${ocr.totalPages} read)`, deep: true });
        if (extra && extra.more) actions.push(...extra.more);

        const cat = r.category === 'General Document' && info && info.category ? info.category : r.category;
        return {
            category: `${cat}${info && info.numPages && !/\(\d+ page/.test(cat) ? ` (${info.numPages}p)` : ''}${files.length > 1 && (extra && extra.suffixMore) ? ` (+${files.length - 1} more)` : ''}`,
            suggestedName: name, source, summary, engineUsed, confidence: r.confidence, matchPct: r.matchPct, candidates: r.candidates, autoFill: r.confidence === 'high' || r.confidence === 'medium',
            needsOcr, hasTextContent: !!text && text.length > 40, textSample: String(text || '').slice(0, 2400), textFull: String(text || '').slice(0, 24000), fileName: f.name, ext, pagesRead: (ocr && ocr.pagesRead) || (info && info.pagesScanned) || 1, totalPages: (ocr && ocr.totalPages) || (info && info.numPages) || files.length, intel: r, actions
        };
    }

    // --- Photo recognition: name photos after what they show when there is no readable text ---
    const visionMod = () => loadOnce('vision', BASE + 'vision.js', 'FSVision');
    async function visionRename(res, imgFile) {
        try {
            const V = await visionMod(), top = await V.describe(imgFile, { timeout: 15000 });
            if (!top || !top.length || top[0].p < 0.3) return res;
            const d = new Date(imgFile.lastModified || Date.now()), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const us = t => t.replace(/\s+/g, '_');
            const a = `${us(top[0].label)}_Photo_${day}`, b = us(top[0].label), c2 = top[1] && top[1].p > 0.12 ? `${us(top[0].label)}_and_${us(top[1].label)}` : null;
            const p0 = Math.round(Math.min(0.9, 0.35 + top[0].p) * 100);
            const cands = [{ name: a, p: p0, src: 'photo recognition' }, { name: b, p: p0 - 8, src: 'photo recognition' }].concat(c2 ? [{ name: c2, p: p0 - 18, src: 'photo recognition' }] : []);
            return Object.assign({}, res, { suggestedName: a, source: `Looks like: ${top[0].label} (${Math.round(top[0].p * 100)}%)`, confidence: p0 >= 72 ? 'high' : 'medium', matchPct: p0, candidates: cands.concat((res.candidates || []).filter(x => x.p >= 60)), autoFill: true,
                summary: `Photo recognition sees: ${top.slice(0, 3).map(x => x.label).join(', ')}. ${res.summary || ''}`, actions: [{ id: 'rename', label: 'Use suggested name', value: a }].concat((res.actions || []).filter(x => x.id !== 'rename')) });
        } catch { return res; }
    }

    // --- Main Analysis Entry Point ---
    async function analyze(files, mode, opts = {}) {
        if (!files || !files.length) return null;

        const report = opts.onProgress;
        if (mode === 'pdf2img') {
            const f = files[0].file;
            let info = opts.forceRefresh ? null : (infoCache.get(f) || null);
            if (!info) { try { info = await extractPdf(f, 3, report); } catch {} if (info) infoCache.set(f, info); }
            else if (report) report({ pct: 68, step: info.numPages === 1 ? 'Scanned full page' : `Scanned ${info.pagesScanned || Math.min(3, info.numPages || 1)} pages` });
            await yieldToMain();
            if (report) report({ pct: 76, step: 'Understanding content…' });
            return buildResult(files, mode, f, 'pdf', info, opts, { canOcr: !!(info && info.needsOcr) || !info });
        }

        const docs = files.filter(f => f.kind === 'doc');
        const imgs = files.filter(f => f.kind === 'img');

        if (docs.length) {
            const primary = docs[0];
            const ext = primary.ext;
            let info = opts.forceRefresh ? null : (infoCache.get(primary.file) || null);
            if (report) report({ pct: 24, step: docs.length > 1 ? `Scanning first ${Math.min(3, docs.length)} documents…` : 'Scanning document content…' });
            if (!info) try {
                if (['doc', 'ppt', 'pps', 'psd', 'dxf'].includes(ext)) {
                    // Binary formats: never read them as text. The converter's own engine handles them at convert time.
                    const lab = { doc: 'Word 97-2003 Document', ppt: 'PowerPoint 97-2003', pps: 'PowerPoint 97-2003 Show', psd: 'Photoshop Image', dxf: 'CAD Drawing (DXF)' }[ext];
                    info = { category: lab, text: '', lines: [], preferLandscape: ext === 'ppt' || ext === 'pps' || ext === 'dxf', sampleText: '',
                        preserveNote: { doc: 'Text, paragraphs and tables are converted. Fonts, colours and pictures are not.', ppt: 'Slides are rendered as 16:9 visual presentation pages.', pps: 'Slides are rendered as 16:9 visual presentation pages.', psd: 'The saved preview image is converted (layers are not exported).', dxf: 'Lines, arcs, circles, polylines and text are drawn to a picture.' }[ext] };
                }
                else if (ext === 'xls' || ext === 'numbers') info = { category: 'Spreadsheet / Data', text: '', lines: [], preferLandscape: true, sampleText: '', preserveNote: 'Preserves table gridlines, column proportions and headers.' };
                else if (ext === 'epub') info = await extractEpub(primary.file);
                else if (ext === 'docx' || ext === 'docm') info = await extractDocx(primary.file);
                else if (ext === 'pptx' || ext === 'pptm' || ext === 'ppsx') info = await extractPptx(primary.file);
                else if (ext === 'xlsx' || ext === 'xlsm') info = await extractXlsx(primary.file);
                else if (['odt', 'ott', 'odp', 'ods'].includes(ext)) info = await extractOdf(primary.file, ext);
                else info = await extractText(primary.file, ext);
            } catch {}
            if (info) infoCache.set(primary.file, info);
            if (report) report({ pct: 74, step: 'Understanding content…' });
            await yieldToMain();
            return buildResult(files, mode, primary.file, ext, info, opts, { suffixMore: true });
        }

        if (imgs.length) {
            const scanCount = Math.min(imgs.length, 3);
            if (report) report({ pct: 20, step: imgs.length === 1 ? 'Scanning full page…' : `Scanning first ${scanCount} of ${imgs.length} pages…` });
            const sample = await Promise.all(imgs.slice(0, 6).map(inspectImage));
            if (report) report({ pct: 55, step: 'Analyzing visual content…' });
            const scanVotes = sample.filter(s => s.looksLikeScan).length;
            const landVotes = sample.filter(s => s.landscape).length;
            const portVotes = sample.filter(s => !s.landscape && s.w > 0).length;
            const totalSize = imgs.reduce((n, f) => n + f.file.size, 0);
            const isLikelyScan = scanVotes >= Math.ceil(sample.length / 2);
            const isMixed = landVotes > 0 && portVotes > 0;
            const allLandscape = landVotes === sample.length && sample.length > 0;

            const more = [];
            if (isLikelyScan && imgs.some(f => !f.fx || f.fx.mode !== 'doc')) more.push({ id: 'fx', label: 'Enhance scan (Document look)' });
            if (isMixed) more.push({ id: 'page', label: 'Fit to image (mixed sizes)', fmt: 'fit', o: '' });
            else if (allLandscape) more.push({ id: 'page', label: 'Use A4 Landscape', fmt: 'a4', o: 'l' });
            if (totalSize > 4 * 1024 * 1024) more.push({ id: 'size', label: 'Compress under 2 MB', sliderIndex: 6 });

            const info = { category: isLikelyScan ? `Scanned Pages (${imgs.length})` : `Photos (${imgs.length})`, text: '', lines: [], sampleText: '' };
            const res = await buildResult(files, mode, imgs[0].file, imgs[0].ext, info, opts, { canOcr: true, more });
            res.category = info.category;
            if (!opts.ocr && !isLikelyScan && imgs.length === 1) return visionRename(res, imgs[0].file);
            if (!opts.ocr) res.summary = (isLikelyScan ? 'Detected paper/document pages. ' : (isMixed ? 'Mixed portrait & landscape photos. ' : '')) + res.summary;
            return res;
        }
        return null;
    }

    // --- OCR: reads the first image / PDF with Tesseract.js (in its own worker), then re-runs the analysis on the text ---
    async function deepScan(files, mode, opts = {}) {
        const primary = mode === 'pdf2img' ? files[0] : files.find(f => f.kind === 'img');
        if (!primary) return null;
        const O = await ocrMod();
        let read;
        if (mode === 'pdf2img') {
            await needLib('pdfjsLib');
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
            read = await O.readPdf(primary.file, { pages: opts.deep ? 8 : 2, deep: !!opts.deep, onProgress: opts.onProgress });
        } else {
            // A set of photos: read the first few (a title is often on page 2 or 3) and look at them together.
            const photos = files.filter(f => f.kind === 'img'), take = photos.slice(0, opts.deep ? 8 : 3);
            if (take.length <= 1) read = await O.readImage(primary.file, { onProgress: opts.onProgress });
            else {
                let text = '', lines = [], confSum = 0;
                for (let i = 0; i < take.length; i++) {
                    if (opts.onProgress) opts.onProgress({ status: 'page', page: i + 1, total: take.length });
                    const r = await O.readImage(take[i].file, { onProgress: opts.onProgress });
                    text += (text ? '\n' : '') + (r.text || '');
                    lines = lines.concat((r.lines || []).map(l => Object.assign({}, l, { page: i + 1 })));
                    confSum += r.confidence || 0;
                }
                read = { text, lines, confidence: confSum / take.length, pagesRead: take.length, totalPages: photos.length, photoSet: true };
            }
        }
        await yieldToMain();
        const out = await analyze(files, mode, { ocr: read });
        if (out && mode !== 'pdf2img' && files.filter(f => f.kind === 'img').length === 1 && out.confidence === 'low') return visionRename(out, primary.file);
        return out;
    }

    // --- On-device learning: called with the name the person finally used. Only hashed word counts and 18 numbers are kept. ---
    let lastLearn = null, lastName = '';
    const normWords = s => String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1);
    function remember(res) { lastLearn = res && res.intel && res.intel.learn || null; lastName = res ? res.suggestedName : ''; }
    function feedback(finalName) {
        const T = window.FSTiny;
        if (!T || !lastLearn || lastLearn.privacy || !finalName) return false;
        const fw = new Set(normWords(finalName)), sw = new Set(normWords(lastName));
        if (fw.size < 2) return false;
        const same = fw.size === sw.size && [...fw].every(w => sw.has(w));
        if (lastLearn.cls && lastLearn.cls !== 'general') T.learnClass(lastLearn.cls, lastLearn.text);   // the type guess was good enough to keep
        if (!same) {
            // Which line of the document did the person take their name from? Teach the title ranker to prefer lines like it.
            let best = -1, bestJ = 0;
            lastLearn.lines.forEach((l, i) => { const lw = new Set(normWords(l.t)); const inter = [...lw].filter(w => fw.has(w)).length; const j = inter / (lw.size + fw.size - inter || 1); if (j > bestJ) { bestJ = j; best = i; } });
            if (best >= 0 && bestJ >= 0.5) T.learnTitle(lastLearn.lines[best].f, lastLearn.lines.filter((_, i) => i !== best).map(l => l.f));
        } else {
            const top = lastLearn.lines[0]; if (top) T.learnTitle(top.f, lastLearn.lines.slice(1).map(l => l.f));
        }
        return true;
    }
    function resetLearning() { if (window.FSTiny) window.FSTiny.reset(); }
    function resetSession() {
        lastLearn = null;
        lastName = '';
        if (window.FSOcr) { try { window.FSOcr.cancel(); } catch {} }
    }

    window.SmartAssist = {
        analyze: async (files, mode, opts) => { const r = await analyze(files, mode, opts); remember(r); return r; },
        deepScan: async (files, mode, opts) => { const r = await deepScan(files, mode, opts); remember(r); return r; },
        feedback, resetLearning, resetSession,
        learnedCount: () => window.FSTiny ? window.FSTiny.stats.docs + window.FSTiny.stats.edits : 0,
        cancelOcr: () => { if (window.FSOcr) window.FSOcr.cancel(); },
        ocrReady: () => { try { return localStorage.getItem('fs-ocr-ready') === '1'; } catch { return false; } },
        ocr: () => ocrMod(),
        cleanTitle, whenIdle, yieldToMain
    };
})();
