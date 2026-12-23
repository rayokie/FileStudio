'use strict';
// FileStudio specialised engines (loaded on demand the first time one of these formats is used).
// Everything here parses the real file structure locally. Nothing is uploaded and nothing is executed.
//   core     : signature sniffing (the file's real type, not its extension), a safe zip reader guard, the REGISTRY
//   ole2     : Compound File Binary reader (the container of legacy DOC / PPT / XLS / MSG)
//   doc      : Word 97-2003 binary .doc  -> paragraphs + tables (text-level, see REGISTRY for limits)
//   ppt      : PowerPoint 97-2003 binary .ppt/.pps -> slide titles and text (text-level)
//   psd      : Photoshop -> composite image (8/16-bit RGB, gray, CMYK, indexed; raw and RLE) + layer list
//   dxf      : AutoCAD ASCII DXF -> vector drawing rendered to an image
(() => {
    const DE = (code, extra) => Object.assign(new Error(code), { code }, extra);
    const MAX_PIXELS = 64e6;                  // refuse images that would need more than ~256 MB as RGBA
    const MAX_OUT_SIDE = 4096;
    const tick = () => new Promise(r => setTimeout(r));

    // ============================================================ REGISTRY
    // Honest status of every conversion. `status`: native = full-fidelity for what the target can hold,
    // partial = real parsing with stated gaps, text = text/structure only, none = detected but no engine yet.
    const REGISTRY = [
        { in: ['doc'], out: ['pdf'], engine: 'ole2+doc (this file)', status: 'text', renders: 'paragraphs, tables, field results; page breaks only when stored as a form-feed character',
          limits: 'No fonts, bold/italic, colours, lists, headers/footers or images yet. Multi-paragraph table cells are split. Password-protected files are refused.', needs: 'none' },
        { in: ['ppt', 'pps'], out: ['pdf'], engine: 'ole2+ppt (this file)', status: 'text', renders: 'slide titles and text in order',
          limits: 'Slides are NOT drawn: no layout, shapes, pictures or charts. Text-only extraction.', needs: 'none' },
        { in: ['psd'], out: ['pdf'], engine: 'psd (this file)', status: 'partial', renders: 'the saved composite image, with transparency flattened on white',
          limits: 'Uses the flattened preview stored in the file (needs "Maximize Compatibility" when saved). Layers are listed, not exported. Lab, 1-bit and 32-bit files and ZIP-compressed previews are refused.', needs: 'none' },
        { in: ['dxf'], out: ['pdf'], engine: 'dxf (this file)', status: 'partial', renders: 'lines, arcs, circles, ellipses, polylines (with bulges), splines (as control polygon), text, blocks/inserts, dimensions (via their blocks)',
          limits: 'ASCII DXF only. No hatches, 3D solids, line types or line weights. Colours follow layer/entity ACI colours.', needs: 'none' },
        { in: ['docx', 'docm', 'odt', 'ott', 'pptx', 'pptm', 'ppsx', 'odp', 'epub', 'xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'txt', 'md', 'html', 'htm', 'rtf'], out: ['pdf'],
          engine: 'docs.js', status: 'partial', renders: 'text, tables, images, charts, lists', limits: 'See the changelog for per-format details. Macros are never run.', needs: 'jsPDF, JSZip, SheetJS (cached offline)' },
        { in: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'heic', 'heif', 'tif', 'tiff'], out: ['pdf'], engine: 'browser decoders', status: 'partial',
          renders: 'pictures', limits: 'Depends on what this browser can decode (HEIC and TIFF only where the browser supports them).', needs: 'none' },
        { in: ['numbers', 'key', 'pages'], out: [], engine: 'none', status: 'none', limits: 'Apple iWork packages are detected but not parsed yet.' },
        { in: ['ai', 'eps', 'ps', 'cdr', 'xcf', 'indd', 'dwg', 'djvu', 'xps', 'msg', 'raw'], out: [], engine: 'none', status: 'none',
          limits: 'Detected by signature; a dedicated decoder (typically WebAssembly) is not bundled yet.' },
        { in: ['mp3', 'wav', 'flac', 'mp4', 'mkv', 'avi', 'mov'], out: [], engine: 'none', status: 'none', limits: 'Needs an FFmpeg WebAssembly build, which is not bundled.' }
    ];
    const entryFor = ext => REGISTRY.find(r => r.in.includes(ext));

    // ============================================================ SIGNATURES
    const ascii = (u, a, n) => { let s = ''; for (let i = a; i < Math.min(u.length, a + n); i++) s += String.fromCharCode(u[i]); return s; };
    async function sniff(file) {
        const u = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
        const h4 = ascii(u, 0, 4), h8 = ascii(u, 0, 8);
        let format = 'unknown', family = 'unknown';
        if (u[0] === 0xD0 && u[1] === 0xCF && u[2] === 0x11 && u[3] === 0xE0) { format = 'ole2'; family = 'ole2'; }
        else if (h4 === 'PK\x03\x04' || h4 === 'PK\x05\x06') { format = 'zip'; family = 'zip'; }
        else if (h4 === '%PDF') { format = 'pdf'; family = 'pdf'; }
        else if (h4 === '8BPS') { format = 'psd'; family = 'image'; }
        else if (ascii(u, 0, 9) === 'gimp xcf ') { format = 'xcf'; family = 'image'; }
        else if (h4 === 'AT&T') { format = 'djvu'; family = 'document'; }
        else if (/^AC10\d\d/.test(ascii(u, 0, 6))) { format = 'dwg'; family = 'cad'; }
        else if (h4 === '{\\rt') { format = 'rtf'; family = 'document'; }
        else if (ascii(u, 0, 14) === '%!PS-Adobe-3.0' || h4 === '%!PS' || (u[0] === 0xC5 && u[1] === 0xD0 && u[2] === 0xD3 && u[3] === 0xC6)) { format = 'eps/ps'; family = 'vector'; }
        else if (h4 === 'RIFF') { const t = ascii(u, 8, 4); format = t === 'WEBP' ? 'webp' : t === 'WAVE' ? 'wav' : t === 'AVI ' ? 'avi' : 'riff'; family = 'media'; }
        else if (ascii(u, 4, 4) === 'ftyp') { const b = ascii(u, 8, 4); format = /^(heic|heix|hevc|mif1|msf1|heim|heis)/.test(b) ? 'heic' : /^qt/.test(b) ? 'mov' : 'mp4'; family = format === 'heic' ? 'image' : 'media'; }
        else if (h4 === '\x1A\x45\xDF\xA3') { format = 'mkv'; family = 'media'; }
        else if (h4 === 'fLaC') { format = 'flac'; family = 'media'; }
        else if (h4.startsWith('ID3') || (u[0] === 0xFF && (u[1] & 0xE0) === 0xE0)) { format = 'mp3'; family = 'media'; }
        else if (h4 === 'II*\0' || h4 === 'MM\0*') { format = 'tiff'; family = 'image'; }
        else if (h4 === '\x89PNG') { format = 'png'; family = 'image'; }
        else if (u[0] === 0xFF && u[1] === 0xD8) { format = 'jpeg'; family = 'image'; }
        else if (h4 === 'GIF8') { format = 'gif'; family = 'image'; }
        else if (h4.startsWith('BM')) { format = 'bmp'; family = 'image'; }
        else if (ascii(u, 0, 19) === 'AutoCAD Binary DXF') { format = 'dxf-binary'; family = 'cad'; }
        else if (/^\s*0\s*\r?\n\s*SECTION/.test(ascii(u, 0, 64))) { format = 'dxf'; family = 'cad'; }
        return { format, family, h8 };
    }

    // Looks inside a zip's file list (cheap) to tell Office / OpenDocument / iWork / XPS / EPUB apart.
    async function sniffZip(file) {
        await window.loadLib('JSZip');
        const z = await JSZip.loadAsync(file);
        guardZip(z);
        const names = Object.keys(z.files);
        const has = re => names.some(n => re.test(n));
        if (has(/^word\//)) return 'docx';
        if (has(/^ppt\//)) return 'pptx';
        if (has(/^xl\//)) return 'xlsx';
        if (has(/^META-INF\/container\.xml$/) && has(/\.(xhtml|opf)$/i)) return 'epub';
        if (has(/^Index\.zip$|^Index\/.*\.iwa$/i)) return 'iwork';
        if (has(/FixedDocumentSequence|\.fpage$/i)) return 'xps';
        if (has(/^content\.xml$/) && has(/^mimetype$/)) return 'odf';
        return 'zip';
    }

    // Protects against zip bombs: too many entries, one huge entry, or an absurd expansion ratio.
    function guardZip(z) {
        let n = 0, total = 0, packed = 0;
        for (const k in z.files) {
            const d = z.files[k]._data || {};
            n++; total += d.uncompressedSize || 0; packed += d.compressedSize || 0;
            if (n > 20000 || (d.uncompressedSize || 0) > 400e6 || total > 800e6) throw DE('BOMB');
        }
        if (total > 100e6 && packed > 0 && total / packed > 300) throw DE('BOMB');
        return { entries: n, bytes: total };
    }

    // ============================================================ OLE2 / COMPOUND FILE
    function openCfb(u8) {
        const len = u8.length;
        if (len < 1536 || !(u8[0] === 0xD0 && u8[1] === 0xCF && u8[2] === 0x11 && u8[3] === 0xE0)) throw DE('DOC');
        const dv = new DataView(u8.buffer, u8.byteOffset, len);
        const ss = 1 << dv.getUint16(30, true), mss = 1 << dv.getUint16(32, true);
        if (ss !== 512 && ss !== 4096) throw DE('DOC');
        const dirStart = dv.getUint32(48, true), cutoff = dv.getUint32(56, true);
        const miniStart = dv.getUint32(60, true), difStart = dv.getUint32(68, true), nDif = dv.getUint32(72, true);
        const END = 0xFFFFFFFC;
        const off = s => (s + 1) * ss;
        const fatSecs = [];
        for (let i = 0; i < 109; i++) { const v = dv.getUint32(76 + i * 4, true); if (v < END) fatSecs.push(v); }
        let d = difStart;
        for (let k = 0; k < nDif && d < END; k++) {
            const o = off(d); if (o + ss > len) throw DE('DOC');
            for (let j = 0; j < ss / 4 - 1; j++) { const v = dv.getUint32(o + j * 4, true); if (v < END) fatSecs.push(v); }
            d = dv.getUint32(o + ss - 4, true);
        }
        const per = ss / 4, fat = new Uint32Array(fatSecs.length * per);
        fatSecs.forEach((s, i) => { const o = off(s); if (o + ss > len) throw DE('DOC'); for (let j = 0; j < per; j++) fat[i * per + j] = dv.getUint32(o + j * 4, true); });
        const chain = (start, table) => { const out = []; let s = start; while (s < END && out.length <= table.length) { out.push(s); s = table[s]; } return out; };
        const readSecs = (secs, size, secSize, base, get) => {
            const out = new Uint8Array(secs.length * secSize);
            secs.forEach((s, i) => { const o = get(s); if (o < 0 || o + secSize > base.length) throw DE('DOC'); out.set(base.subarray(o, o + secSize), i * secSize); });
            return size == null ? out : out.subarray(0, size);
        };
        const dirBytes = readSecs(chain(dirStart, fat), null, ss, u8, off);
        const entries = [];
        for (let i = 0; i + 128 <= dirBytes.length && entries.length < 20000; i += 128) {
            const dd = new DataView(dirBytes.buffer, dirBytes.byteOffset + i, 128);
            const nl = Math.max(0, Math.min(64, dd.getUint16(64, true)) - 2);
            let name = ''; for (let j = 0; j < nl; j += 2) name += String.fromCharCode(dd.getUint16(j, true));
            entries.push({ name, type: dd.getUint8(66), start: dd.getUint32(116, true), size: dd.getUint32(120, true) });
        }
        const root = entries[0];
        if (!root) throw DE('DOC');
        let mini = null, miniFat = null;
        const loadMini = () => {
            if (mini) return;
            mini = readSecs(chain(root.start, fat), root.size, ss, u8, off);
            const mb = readSecs(chain(miniStart, fat), null, ss, u8, off);
            const mdv = new DataView(mb.buffer, mb.byteOffset, mb.length);
            miniFat = new Uint32Array(mb.length / 4);
            for (let i = 0; i < miniFat.length; i++) miniFat[i] = mdv.getUint32(i * 4, true);
        };
        return {
            names: () => entries.filter(e => e.type === 2).map(e => e.name),
            has: n => entries.some(e => e.type === 2 && e.name.toLowerCase() === n.toLowerCase()),
            stream(n) {
                const e = entries.find(x => x.type === 2 && x.name.toLowerCase() === n.toLowerCase());
                if (!e) return null;
                if (e.size > 300e6) throw DE('BOMB');
                if (e.size < cutoff) {
                    loadMini();
                    return readSecs(chain(e.start, miniFat), e.size, mss, mini, s => s * mss);
                }
                return readSecs(chain(e.start, fat), e.size, ss, u8, off);
            }
        };
    }
    async function openOle(file) { return openCfb(new Uint8Array(await file.arrayBuffer())); }
    async function ole2Kind(file) {
        const c = await openOle(file), n = c.names();
        if (n.includes('WordDocument')) return 'doc';
        if (n.includes('PowerPoint Document')) return 'ppt';
        if (n.includes('Workbook') || n.includes('Book')) return 'xls';
        if (n.some(x => /^__substg1\.0_/.test(x)) || n.includes('__properties_version1.0')) return 'msg';
        return 'ole2';
    }

    // ============================================================ DOC (Word 97-2003)
    const cp1252 = new TextDecoder('windows-1252');
    function docBlocks(c) {
        const wd = c.stream('WordDocument');
        if (!wd || wd.length < 512) throw DE('DOC');
        const dv = new DataView(wd.buffer, wd.byteOffset, wd.length);
        if (dv.getUint16(0, true) !== 0xA5EC) throw DE('DOC');
        const flags = dv.getUint16(0x0A, true);
        if (flags & 0x0100) throw DE('ENC', { detail: 'This Word file is password protected.' });
        const tbl = c.stream((flags & 0x0200) ? '1Table' : '0Table');
        if (!tbl) throw DE('DOC');
        const ccpText = dv.getInt32(0x4C, true);
        const fcClx = dv.getUint32(0x1A2, true), lcbClx = dv.getUint32(0x1A6, true);
        if (!lcbClx || fcClx + lcbClx > tbl.length || ccpText <= 0) throw DE('DOC');
        const tv = new DataView(tbl.buffer, tbl.byteOffset, tbl.length);
        let pos = fcClx, plc = -1, plcLen = 0;
        while (pos < fcClx + lcbClx) {
            const t = tbl[pos];
            if (t === 1) pos += 3 + tv.getUint16(pos + 1, true);
            else if (t === 2) { plcLen = tv.getUint32(pos + 1, true); plc = pos + 5; break; }
            else throw DE('DOC');
        }
        if (plc < 0) throw DE('DOC');
        const n = Math.floor((plcLen - 4) / 12);
        if (n < 1 || n > 200000) throw DE('DOC');
        let text = '';
        for (let i = 0; i < n && text.length < ccpText; i++) {
            const cpA = tv.getUint32(plc + i * 4, true), cpB = tv.getUint32(plc + (i + 1) * 4, true);
            const fcRaw = tv.getUint32(plc + 4 * (n + 1) + i * 8 + 2, true);
            let cnt = Math.min(cpB - cpA, ccpText - text.length);
            if (cnt <= 0) continue;
            if (fcRaw & 0x40000000) {
                const o = (fcRaw & 0x3FFFFFFF) >> 1;
                if (o + cnt > wd.length) throw DE('DOC');
                text += cp1252.decode(wd.subarray(o, o + cnt));
            } else {
                if (fcRaw + cnt * 2 > wd.length) throw DE('DOC');
                text += new TextDecoder('utf-16le').decode(wd.subarray(fcRaw, fcRaw + cnt * 2));
            }
        }
        // Walk the control characters: paragraphs, table cells/rows, page breaks, fields.
        const blocks = [], stack = [];
        let cur = '', cells = [], rows = [];
        const flushTable = () => { if (rows.length) { blocks.push({ k: 'tbl', rows }); rows = []; } };
        const para = () => {
            flushTable();
            const trimmed = cur.trim();
            if (trimmed && trimmed.length <= 90 && !/[.,;]$/.test(trimmed) && (
                /^(chapter|part|section|unit|appendix|contents|table of contents|preface|introduction|conclusion)\b/i.test(trimmed) ||
                (blocks.length === 0 && trimmed.length <= 75)
            )) {
                blocks.push({ k: 'h', t: trimmed, l: blocks.length === 0 ? 1 : 2 });
            } else {
                blocks.push({ k: 'p', t: cur });
            }
            cur = '';
        };
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (ch === '\x13') { stack.push(true); continue; }
            if (ch === '\x14') { if (stack.length) stack[stack.length - 1] = false; continue; }
            if (ch === '\x15') { stack.pop(); continue; }
            if (stack.includes(true)) continue;                         // field instruction text (HYPERLINK ..., PAGEREF ...)
            if (ch === '\r') { para(); continue; }
            if (ch === '\x07') {
                if (cur === '' && cells.length) { rows.push(cells); cells = []; }   // empty cell mark = end of row
                else { cells.push(cur.trim()); cur = ''; }
                continue;
            }
            if (ch === '\x0C') { flushTable(); if (cur) para(); blocks.push({ k: 'pb' }); continue; }
            if (ch === '\x0B') { cur += '\n'; continue; }
            if (ch === '\x1E') { cur += '-'; continue; }
            if (ch < ' ' && ch !== '\t' && ch !== '\n') continue;       // pictures, footnote refs, drawing anchors, etc.
            cur += ch;
        }
        if (cells.length) rows.push(cells);
        flushTable();
        if (cur.trim()) blocks.push({ k: 'p', t: cur });
        return blocks;
    }

    // ============================================================ PPT (PowerPoint 97-2003)
    function pptBlocks(c) {
        const s = c.stream('PowerPoint Document');
        if (!s || s.length < 16) throw DE('DOC');
        const dv = new DataView(s.buffer, s.byteOffset, s.length);
        const u32 = o => (o >= 0 && o + 4 <= s.length) ? dv.getUint32(o, true) : 0;
        const rec = o => (o >= 0 && o + 8 <= s.length) ? { vi: dv.getUint16(o, true), type: dv.getUint16(o + 2, true), len: dv.getUint32(o + 4, true) } : null;
        const dec = (type, a, b) => type === 4000 ? new TextDecoder('utf-16le').decode(s.subarray(a, b)) : cp1252.decode(s.subarray(a, b));
        let budget = 600000;
        // Text atoms anywhere under a container, in order, each tagged with the preceding TextHeaderAtom type.
        const collect = (start, end, out, st) => {
            let p = start;
            while (p + 8 <= end && budget-- > 0) {
                const r = rec(p), body = p + 8, next = body + r.len;
                if (next > end) return;
                if ((r.vi & 0xF) === 0xF) collect(body, next, out, st);
                else if (r.type === 3999 && r.len >= 4) st.t = u32(body);
                else if (r.type === 4000 || r.type === 4008) out.push({ type: st.t, text: dec(r.type, body, next) });
                p = next;
            }
        };
        // 1. Slide order: SlideListWithText (instance 0) lists SlidePersistAtoms; each holds a persist id.
        const order = [];
        const findList = (start, end) => {
            let p = start;
            while (p + 8 <= end && budget-- > 0) {
                const r = rec(p), body = p + 8, next = body + r.len;
                if (next > end) return;
                if (r.type === 4080 && (r.vi >> 4) === 0) {
                    let q = body, cur = null;
                    while (q + 8 <= next) {
                        const rr = rec(q), bb = q + 8, nn = bb + rr.len;
                        if (nn > next) break;
                        if (rr.type === 1011) { cur = { id: u32(bb), items: [] }; order.push(cur); }
                        else if (cur && (rr.type === 4000 || rr.type === 4008)) cur.items.push({ type: cur.t, text: dec(rr.type, bb, nn) });
                        else if (cur && rr.type === 3999) cur.t = u32(bb);
                        q = nn;
                    }
                } else if ((r.vi & 0xF) === 0xF && r.type === 1000) findList(body, next);
                p = next;
            }
        };
        findList(0, s.length);
        // 2. Persist id -> stream offset, from the newest edit back through older ones (newest wins).
        const persist = new Map();
        const cu = c.stream('Current User');
        let edit = cu && cu.length >= 20 ? new DataView(cu.buffer, cu.byteOffset, cu.length).getUint32(16, true) : -1;
        for (let guard = 0; edit > 0 && guard < 200; guard++) {
            const r = rec(edit);
            if (!r || r.type !== 4085) break;
            const offLast = u32(edit + 16), offDir = u32(edit + 20);
            const d = rec(offDir);
            if (d && d.type === 6002) {
                let p = offDir + 8; const end = Math.min(s.length, p + d.len);
                while (p + 4 <= end) {
                    const w = u32(p); p += 4;
                    const id = w & 0xFFFFF, cnt = w >>> 20;
                    for (let i = 0; i < cnt && p + 4 <= end; i++, p += 4) if (!persist.has(id + i)) persist.set(id + i, u32(p));
                }
            }
            if (!offLast || offLast === edit) break;
            edit = offLast;
        }
        // 3. Each slide's text = text kept in the slide list + text in the Slide container's own text boxes.
        const slides = [];
        for (const sl of order) {
            const items = sl.items.slice();
            const off = persist.get(sl.id), r = off != null ? rec(off) : null;
            if (r && r.type === 1006) {
                const extra = []; collect(off + 8, off + 8 + r.len, extra, { t: -1 });
                for (const x of extra) if (!items.some(y => y.text === x.text)) items.push(x);
            }
            slides.push({ items });
        }
        if (!slides.some(x => x.items.length)) {          // no usable persist table: fall back to Slide containers in file order
            const walkAll = (start, end) => {
                let p = start;
                while (p + 8 <= end && budget-- > 0) {
                    const r = rec(p), next = p + 8 + r.len;
                    if (next > end) return;
                    if (r.type === 1006) { const items = []; collect(p + 8, next, items, { t: -1 }); slides.push({ items }); }
                    else if ((r.vi & 0xF) === 0xF) walkAll(p + 8, next);
                    p = next;
                }
            };
            slides.length = 0; walkAll(0, s.length);
        }
        const nonEmpty = slides.filter(sl => sl.items.length);
        const blocks = [];
        nonEmpty.forEach((sl, i) => {
            const titleItem = sl.items.find(x => x.type === 0 || x.type === 6);
            const titleTxt = titleItem ? titleItem.text.replace(/[\r\x0B]+/g, ' ').trim() : `Slide ${i + 1}`;
            const bullets = [];
            for (const it of sl.items) {
                if (it === titleItem) continue;
                const lines = it.text.split(/[\r\x0B]+/).map(x => x.replace(/[\x00-\x08\x0E-\x1F]/g, '').trim()).filter(Boolean);
                for (const ln of lines) bullets.push((it.type === 1 ? '\u2022 ' : '') + ln);
            }
            if (typeof window !== 'undefined' && window.FSSlideRenderer && window.FSSlideRenderer.renderLegacySlide) {
                blocks.push(window.FSSlideRenderer.renderLegacySlide(titleTxt, bullets, i, nonEmpty.length));
            } else {
                if (blocks.length) blocks.push({ k: 'pb' });
                blocks.push({ k: 'h', l: 1, t: titleTxt });
                for (const b of bullets) blocks.push({ k: 'p', t: b });
            }
        });
        if (!blocks.length) throw DE('DOC');
        return blocks;
    }

    // ============================================================ PSD
    function unpackBits(src, p, n, out, o, rowBytes) {
        const end = p + n, oEnd = o + rowBytes;
        while (p < end && o < oEnd) {
            const h = src[p++] << 24 >> 24;
            if (h >= 0) { const c = h + 1; for (let i = 0; i < c && o < oEnd; i++) out[o++] = src[p++]; }
            else if (h !== -128) { const c = 1 - h, v = src[p++]; for (let i = 0; i < c && o < oEnd; i++) out[o++] = v; }
        }
    }
    function readPsd(u8) {
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.length);
        if (u8.length < 40 || ascii(u8, 0, 4) !== '8BPS') throw DE('DOC');
        const ver = dv.getUint16(4);
        const channels = dv.getUint16(12), H = dv.getUint32(14), W = dv.getUint32(18), depth = dv.getUint16(22), mode = dv.getUint16(24);
        if (ver !== 1 && ver !== 2) throw DE('DOC');
        if (!W || !H || W * H > MAX_PIXELS) throw DE('BIG');
        if (depth !== 8 && depth !== 16) throw DE('FMT', { detail: `PSD with ${depth}-bit channels isn't supported (8 and 16-bit are).` });
        if (![1, 2, 3, 4, 7, 8].includes(mode)) throw DE('FMT', { detail: 'This PSD colour mode (Bitmap or Lab) is not supported.' });
        let p = 26;
        const cmLen = dv.getUint32(p); const cm = u8.subarray(p + 4, p + 4 + cmLen); p += 4 + cmLen;
        const irLen = dv.getUint32(p); p += 4 + irLen;
        const big = ver === 2;
        const lmLen = big ? Number(dv.getBigUint64(p)) : dv.getUint32(p);
        const layerStart = p + (big ? 8 : 4);
        p = layerStart + lmLen;
        const layers = readLayers(u8, dv, layerStart, lmLen, big);
        const comp = dv.getUint16(p); p += 2;
        const bpc = depth / 8, plane = W * H * bpc;
        const planes = [];
        const nUse = Math.min(channels, 6);
        if (comp === 0) {
            for (let c = 0; c < nUse; c++) { if (p + (c + 1) * plane > u8.length) throw DE('DOC'); planes.push(u8.subarray(p + c * plane, p + (c + 1) * plane)); }
        } else if (comp === 1) {
            const cs = big ? 4 : 2;
            let dp = p + H * channels * cs;
            for (let c = 0; c < channels; c++) {
                const pl = c < nUse ? new Uint8Array(plane) : null;
                for (let y = 0; y < H; y++) {
                    const cnt = big ? dv.getUint32(p + (c * H + y) * cs) : dv.getUint16(p + (c * H + y) * cs);
                    if (dp + cnt > u8.length) throw DE('DOC');
                    if (pl) unpackBits(u8, dp, cnt, pl, y * W * bpc, W * bpc);
                    dp += cnt;
                }
                if (pl) planes.push(pl);
            }
        } else throw DE('FMT', { detail: 'This PSD stores its preview with ZIP compression, which is not supported.' });
        const px = (pl, i) => pl[i * bpc];     // 16-bit: high byte
        const rgba = new Uint8ClampedArray(W * H * 4);
        const N = W * H;
        for (let i = 0; i < N; i++) {
            let r, g, b, a = 255;
            if (mode === 3) { r = px(planes[0], i); g = px(planes[1], i); b = px(planes[2], i); if (planes[3]) a = px(planes[3], i); }
            else if (mode === 4) {
                const k = px(planes[3] || planes[0], i);
                r = px(planes[0], i) * k / 255; g = px(planes[1], i) * k / 255; b = px(planes[2], i) * k / 255;   // PSD CMYK is stored inverted
                if (planes[4]) a = px(planes[4], i);
            } else if (mode === 2) {
                const idx = px(planes[0], i);
                if (cm.length >= 768) { r = cm[idx]; g = cm[256 + idx]; b = cm[512 + idx]; } else r = g = b = idx;
            } else { r = g = b = px(planes[0], i); if (planes[1] && mode === 1) a = px(planes[1], i); }
            const o = i * 4; rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
        }
        return { W, H, depth, mode, channels, rgba, layers };
    }
    function readLayers(u8, dv, start, total, big) {
        const out = [];
        try {
            if (total < 8) return out;
            let p = start + (big ? 8 : 4);                         // skip layer-info length
            let count = dv.getInt16(p); p += 2;
            count = Math.abs(count);
            for (let i = 0; i < count && i < 2000; i++) {
                p += 16; const nc = dv.getUint16(p); p += 2 + nc * (big ? 10 : 6);
                p += 8;                                             // '8BIM' + blend key
                p += 2;                                             // opacity, clipping
                const flags = u8[p]; p += 2;
                const extra = dv.getUint32(p); p += 4;
                const eEnd = p + extra;
                const maskLen = dv.getUint32(p); let q = p + 4 + maskLen;
                const brLen = dv.getUint32(q); q += 4 + brLen;
                let name = ''; const nl = u8[q]; for (let j = 0; j < nl; j++) name += String.fromCharCode(u8[q + 1 + j]);
                const seg = u8.subarray(q, eEnd), at = ascii(seg, 0, seg.length).indexOf('luni');
                if (at >= 0) {
                    const sdv = new DataView(seg.buffer, seg.byteOffset, seg.length), cnt = sdv.getUint32(at + 8);
                    if (cnt > 0 && cnt < 512 && at + 12 + cnt * 2 <= seg.length) { name = ''; for (let j = 0; j < cnt; j++) name += String.fromCharCode(sdv.getUint16(at + 12 + j * 2)); }
                }
                out.push({ name, visible: !(flags & 2) });
                p = eEnd;
            }
        } catch {}
        return out;
    }
    async function psdBlocks(file) {
        const psd = readPsd(new Uint8Array(await file.arrayBuffer()));
        await tick();
        const { W, H, rgba } = psd;
        let hasAlpha = false;
        for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { hasAlpha = true; break; }
        const scale = Math.min(1, MAX_OUT_SIDE / Math.max(W, H));
        const src = document.createElement('canvas'); src.width = W; src.height = H;
        src.getContext('2d').putImageData(new ImageData(rgba, W, H), 0, 0);
        const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
        const out = document.createElement('canvas'); out.width = w; out.height = h;
        const g = out.getContext('2d');
        g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h);
        g.drawImage(src, 0, 0, w, h);
        const url = hasAlpha ? out.toDataURL('image/png') : out.toDataURL('image/jpeg', 0.92);
        src.width = src.height = 0; out.width = out.height = 0;
        return { blocks: [{ k: 'img', url, w, h }], info: { W, H, depth: psd.depth, mode: psd.mode, layers: psd.layers } };
    }

    // ============================================================ DXF (ASCII)
    const ACI = { 1: '#e00000', 2: '#c9a400', 3: '#009a00', 4: '#009a9a', 5: '#0000e0', 6: '#b000b0', 7: '#000000', 8: '#808080', 9: '#b0b0b0' };
    function aciColor(n) {
        if (ACI[n]) return ACI[n];
        if (n >= 10 && n <= 249) { const hue = Math.floor((n - 10) / 10) * 15, l = (n % 2) ? 42 : 30; return `hsl(${hue},80%,${l}%)`; }
        return '#444444';
    }
    function parseDxf(text) {
        const lines = text.split(/\r?\n/);
        const pairs = [];
        for (let i = 0; i + 1 < lines.length; i += 2) {
            const code = parseInt(lines[i], 10);
            if (Number.isNaN(code)) continue;
            pairs.push([code, lines[i + 1]]);
            if (pairs.length > 3e6) throw DE('BIG');
        }
        const sections = {};
        let sec = null, ents = null, i = 0;
        const blocks = {}, layers = {};
        let curBlock = null, curEnt = null, tableName = '', curLayer = null;
        const push = e => { if (curBlock) curBlock.ents.push(e); else if (sec === 'ENTITIES') (sections.ents = sections.ents || []).push(e); };
        for (; i < pairs.length; i++) {
            const [c, v0] = pairs[i], v = v0.trim();
            if (c === 0) {
                if (curEnt) { push(curEnt); curEnt = null; }
                if (v === 'SECTION') { sec = null; continue; }
                if (v === 'ENDSEC') { sec = null; curBlock = null; continue; }
                if (sec === 'TABLES') { if (v === 'TABLE') continue; if (v === 'LAYER') { curLayer = { name: '', color: 7, off: false }; continue; } curLayer = null; continue; }
                if (sec === 'BLOCKS') {
                    if (v === 'BLOCK') { curBlock = { name: '', base: [0, 0], ents: [] }; continue; }
                    if (v === 'ENDBLK') { if (curBlock && curBlock.name) blocks[curBlock.name] = curBlock; curBlock = null; continue; }
                }
                if (sec === 'ENTITIES' || (sec === 'BLOCKS' && curBlock)) { curEnt = { type: v, p: [] }; }
                continue;
            }
            if (c === 2 && !sec && pairs[i - 1] && pairs[i - 1][0] === 0 && pairs[i - 1][1].trim() === 'SECTION') { sec = v; continue; }
            if (sec === 'TABLES' && curLayer) {
                if (c === 2) { curLayer.name = v; layers[v] = curLayer; }
                else if (c === 62) { const n = parseInt(v, 10); curLayer.color = Math.abs(n); curLayer.off = n < 0; }
                continue;
            }
            if (curEnt) { curEnt.p.push([c, v0]); continue; }
            if (sec === 'BLOCKS' && curBlock && !curBlock.ents.length) {
                if (c === 2 && !curBlock.name) curBlock.name = v0.trim();
                else if (c === 10) curBlock.base[0] = parseFloat(v) || 0;
                else if (c === 20) curBlock.base[1] = parseFloat(v) || 0;
            }
        }
        if (curEnt) push(curEnt);
        return { ents: sections.ents || [], blocks, layers };
    }
    function dxfToSvg(model) {
        const out = [];             // { pts:[[x,y]...], color, closed } | { text, x, y, h, rot, color }
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, count = 0;
        const note = (x, y) => { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; };
        const num = (e, code, d = 0) => { for (const [c, v] of e.p) if (c === code) return parseFloat(v); return d; };
        const all = (e, code) => e.p.filter(x => x[0] === code).map(x => x[1]);
        const first = (e, code, d = '') => { for (const [c, v] of e.p) if (c === code) return v; return d; };
        const arcPts = (cx, cy, r, a0, a1, rx = r, ry = r, rot = 0) => {
            while (a1 <= a0) a1 += Math.PI * 2;
            const n = Math.max(8, Math.ceil((a1 - a0) / (Math.PI / 36))), pts = [];
            for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; const x = Math.cos(a) * rx, y = Math.sin(a) * ry; pts.push([cx + x * Math.cos(rot) - y * Math.sin(rot), cy + x * Math.sin(rot) + y * Math.cos(rot)]); }
            return pts;
        };
        const bulgePts = (v, closed) => {
            const pts = [];
            const n = v.length;
            for (let i = 0; i < n; i++) {
                const a = v[i], b = v[(i + 1) % n];
                pts.push([a.x, a.y]);
                if ((!closed && i === n - 1) || !a.b) continue;
                const th = 4 * Math.atan(a.b), dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
                if (d === 0) continue;
                const r = d / (2 * Math.sin(th / 2)), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
                const h = r * Math.cos(th / 2), cx = mx - dy / d * h, cy = my + dx / d * h;
                const a0 = Math.atan2(a.y - cy, a.x - cx), steps = Math.max(2, Math.ceil(Math.abs(th) / (Math.PI / 36)));
                for (let s = 1; s < steps; s++) { const t = a0 + th * s / steps; pts.push([cx + Math.abs(r) * Math.cos(t), cy + Math.abs(r) * Math.sin(t)]); }
            }
            return pts;
        };
        const colorOf = (e, parentColor) => {
            const c = parseInt(first(e, 62, '256'), 10), lay = model.layers[first(e, 8, '0').trim()];
            if (lay && lay.off) return null;
            if (c === 0) return parentColor || '#000';
            if (c > 0 && c < 256) return aciColor(c);
            return aciColor(lay ? lay.color : 7);
        };
        const draw = (ents, M, depth, pc) => {
            for (const e of ents) {
                if (++count > 400000) throw DE('BIG');
                const col = colorOf(e, pc); if (col === null) continue;
                const T = (x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
                const poly = (pts, closed) => { const t = pts.map(q => T(q[0], q[1])); t.forEach(q => note(q[0], q[1])); out.push({ pts: t, closed, color: col }); };
                switch (e.type) {
                    case 'LINE': poly([[num(e, 10), num(e, 20)], [num(e, 11), num(e, 21)]], false); break;
                    case 'CIRCLE': poly(arcPts(num(e, 10), num(e, 20), num(e, 40), 0, Math.PI * 2), true); break;
                    case 'ARC': poly(arcPts(num(e, 10), num(e, 20), num(e, 40), num(e, 50) * Math.PI / 180, num(e, 51) * Math.PI / 180), false); break;
                    case 'ELLIPSE': {
                        const mx = num(e, 11), my = num(e, 21), rx = Math.hypot(mx, my), ratio = num(e, 40, 1);
                        poly(arcPts(num(e, 10), num(e, 20), 1, num(e, 41, 0), num(e, 42, Math.PI * 2), rx, rx * ratio, Math.atan2(my, mx)), false); break;
                    }
                    case 'LWPOLYLINE': {
                        const v = []; let cur = null;
                        for (const [c, val] of e.p) {
                            if (c === 10) { cur = { x: parseFloat(val), y: 0, b: 0 }; v.push(cur); }
                            else if (c === 20 && cur) cur.y = parseFloat(val);
                            else if (c === 42 && cur) cur.b = parseFloat(val);
                        }
                        const closed = (parseInt(first(e, 70, '0'), 10) & 1) === 1;
                        if (v.length > 1) poly(bulgePts(v, closed), closed); break;
                    }
                    case 'POLYLINE': e._poly = true; e._v = e._v || []; break;
                    case 'VERTEX': break;
                    case 'SPLINE': { const xs = all(e, 10), ys = all(e, 20); const pts = xs.map((x, i) => [parseFloat(x), parseFloat(ys[i])]); if (pts.length > 1) poly(pts, false); break; }
                    case 'SOLID': case '3DFACE': {
                        const pts = [0, 1, 2, 3].map(i => [num(e, 10 + i), num(e, 20 + i)]);
                        poly([pts[0], pts[1], pts[3], pts[2]], true); break;
                    }
                    case 'TEXT': case 'MTEXT': {
                        let t = e.type === 'MTEXT' ? all(e, 3).join('') + first(e, 1) : first(e, 1);
                        t = t.replace(/\\P/g, ' ').replace(/\\[A-Za-z][^;]*;/g, '').replace(/[{}]/g, '').replace(/%%[dD]/g, '\u00B0').replace(/%%[pP]/g, '\u00B1').replace(/%%[cC]/g, '\u2300').trim();
                        if (!t) break;
                        const [x, y] = T(num(e, 10), num(e, 20));
                        const h = (num(e, 40, 2.5) || 2.5) * Math.hypot(M[0], M[1]);
                        note(x, y); note(x + h * t.length * 0.55, y + h);
                        out.push({ text: t, x, y, h, rot: num(e, 50) + Math.atan2(M[1], M[0]) * 180 / Math.PI, color: col });
                        break;
                    }
                    case 'INSERT': case 'DIMENSION': {
                        const name = first(e, 2).trim(), blk = model.blocks[name];
                        if (!blk || depth > 8) break;
                        const sx = e.type === 'INSERT' ? num(e, 41, 1) : 1, sy = e.type === 'INSERT' ? num(e, 42, 1) : 1;
                        const a = (e.type === 'INSERT' ? num(e, 50) : 0) * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
                        const ix = e.type === 'INSERT' ? num(e, 10) : 0, iy = e.type === 'INSERT' ? num(e, 20) : 0;
                        // local = scale, rotate, translate(-base) then insert point, then parent matrix
                        const L = [ca * sx, sa * sx, -sa * sy, ca * sy, ix - (ca * sx * blk.base[0] - sa * sy * blk.base[1]), iy - (sa * sx * blk.base[0] + ca * sy * blk.base[1])];
                        const C = [M[0] * L[0] + M[2] * L[1], M[1] * L[0] + M[3] * L[1], M[0] * L[2] + M[2] * L[3], M[1] * L[2] + M[3] * L[3],
                            M[0] * L[4] + M[2] * L[5] + M[4], M[1] * L[4] + M[3] * L[5] + M[5]];
                        draw(blk.ents, C, depth + 1, col); break;
                    }
                    default: break;
                }
            }
        };
        // Old-style POLYLINE: vertices are separate entities that follow it.
        const fuse = ents => {
            const res = []; let cur = null;
            for (const e of ents) {
                if (e.type === 'POLYLINE') { cur = { type: 'LWPOLYLINE', p: [], src: e }; cur.p.push([8, (e.p.find(x => x[0] === 8) || [8, '0'])[1]], [70, (e.p.find(x => x[0] === 70) || [70, '0'])[1]]); res.push(cur); }
                else if (e.type === 'VERTEX' && cur) { for (const q of e.p) if (q[0] === 10 || q[0] === 20 || q[0] === 42) cur.p.push(q); }
                else if (e.type === 'SEQEND') cur = null;
                else { cur = null; res.push(e); }
            }
            return res;
        };
        for (const b of Object.values(model.blocks)) b.ents = fuse(b.ents);
        draw(fuse(model.ents), [1, 0, 0, 1, 0, 0], 0, null);
        if (!out.length || !isFinite(minX)) throw DE('DOC');
        const w = Math.max(maxX - minX, 1e-9), h = Math.max(maxY - minY, 1e-9), pad = Math.max(w, h) * 0.03;
        const sw = Math.max(w, h) / 1400;
        const vb = `${minX - pad} ${-(maxY + pad)} ${w + 2 * pad} ${h + 2 * pad}`;
        const f = n => (Math.round(n * 1000) / 1000);
        let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}"><rect x="${minX - pad}" y="${-(maxY + pad)}" width="${w + 2 * pad}" height="${h + 2 * pad}" fill="#fff"/>` +
            `<g fill="none" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">`;
        for (const o of out) {
            if (o.pts) svg += `<path stroke="${o.color}" d="M${o.pts.map(q => f(q[0]) + ' ' + f(-q[1])).join('L')}${o.closed ? 'Z' : ''}"/>`;
            else svg += `<text fill="${o.color}" stroke="none" font-family="Arial,Helvetica,sans-serif" font-size="${f(o.h)}" transform="translate(${f(o.x)} ${f(-o.y)}) rotate(${f(-o.rot)})">${o.text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</text>`;
        }
        svg += '</g></svg>';
        return { svg, aspect: (w + 2 * pad) / (h + 2 * pad), entities: count, layers: Object.keys(model.layers).length };
    }
    async function dxfBlocks(file) {
        const head = await file.slice(0, 64).text();
        if (/^AutoCAD Binary DXF/.test(head)) throw DE('FMT', { detail: 'Binary DXF files are not supported (ASCII DXF is).' });
        if (file.size > 80e6) throw DE('BIG');
        const model = parseDxf(await file.text());
        await tick();
        const r = dxfToSvg(model);
        const W = r.aspect >= 1 ? 2400 : Math.round(2400 * r.aspect), H = r.aspect >= 1 ? Math.round(2400 / r.aspect) : 2400;
        const url = await new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => {
                const c = document.createElement('canvas'); c.width = W; c.height = H;
                const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.drawImage(img, 0, 0, W, H);
                const u = c.toDataURL('image/png'); c.width = c.height = 0; res(u);
            };
            img.onerror = () => rej(DE('DOC'));
            img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(r.svg);
        });
        return { blocks: [{ k: 'img', url, w: W, h: H }], info: { entities: r.entities, layers: r.layers }, svg: r.svg };
    }

    // ============================================================ ENTRY POINT
    async function toBlocks(file, ext) {
        if (ext === 'doc') return docBlocks(await openOle(file));
        if (ext === 'ppt' || ext === 'pps') return pptBlocks(await openOle(file));
        if (ext === 'psd') return (await psdBlocks(file)).blocks;
        if (ext === 'dxf') return (await dxfBlocks(file)).blocks;
        throw DE('FMT', { detail: 'No engine for this format yet.' });
    }

    window.FSEngines = { REGISTRY, entryFor, sniff, sniffZip, guardZip, ole2Kind, toBlocks, psdBlocks, dxfBlocks, docBlocks, pptBlocks, openOle, parseDxf, dxfToSvg };
})();
