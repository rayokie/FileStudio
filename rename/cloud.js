'use strict';
// FSCloud: Online AI via the user's own API key (Gemini, Groq, or NVIDIA).
// Never runs when FileStudio AI is off or when Offline AI mode is selected.
// Teaches FSOfflineLearn automatically whenever it reads pages or suggests names.
(() => {
    const LS = 'fs-gemini';
    const DEF = { enabled: true, key: '', naming: true, ocr: true, respectSaver: true, modelName: '', modelOcr: '', endpoint: '', nvProxy: '', perFileOff: false, order: ['Gemini', 'Groq', 'NVIDIA'] };
    const DEFAULT_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/';
    const DEFAULT_NAME_MODEL = '', DEFAULT_OCR_MODEL = '';
    let cfg = Object.assign({}, DEF);
    try { Object.assign(cfg, JSON.parse(localStorage.getItem(LS) || '{}')); } catch {}
    const persist = () => { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch {} };
    const listeners = new Set();
    const emit = () => listeners.forEach(f => { try { f(); } catch {} });

    const online = () => navigator.onLine !== false;
    const saver = () => !!(cfg.respectSaver && navigator.connection && navigator.connection.saveData);
    const endpoint = () => cfg.endpoint || DEFAULT_ENDPOINT;
    const hasAuth = () => keys().length > 0;

    // Master gate: must have FileStudio AI ON and mode set to 'online'
    function masterOnlineAllowed() {
        if (window.FSAI) {
            if (!FSAI.enabled()) return false;
            if (FSAI.get('mode') !== 'online') return false;
        }
        return true;
    }

    function available(kind) {
        if (!masterOnlineAllowed()) return false;
        if (!cfg.enabled || !hasAuth() || !online() || saver()) return false;
        if (kind === 'naming') return !!cfg.naming && !cfg.perFileOff;
        if (kind === 'ocr') return !!cfg.ocr;
        return true;
    }

    function why(kind) {
        if (window.FSAI && !FSAI.enabled()) return 'FileStudio AI is turned off.';
        if (window.FSAI && FSAI.get('mode') !== 'online') return 'Offline AI mode is selected.';
        if (!cfg.enabled) return 'Online AI is off. Turn it on in Settings.';
        if (!hasAuth()) return 'Add your Gemini, Groq or NVIDIA API key in Settings first.';
        if (!online()) return 'You are offline. Online AI needs a connection.';
        if (saver()) return 'Data saver is on, so online AI is paused.';
        if (kind === 'naming' && !cfg.naming) return 'Smarter file names is off in Settings.';
        if (kind === 'ocr' && !cfg.ocr) return 'Cloud text reading is off in Settings.';
        return '';
    }

    class CloudError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

    // Several keys can be saved (one per line). Provider is auto-detected from the key prefix.
    const GROQ_MODEL = 'qwen/qwen3.8-27b', NV_MODEL = 'meta/llama-3.2-90b-vision-instruct', ORDER = ['Gemini', 'Groq', 'NVIDIA'];
    const providerOf = k => /^gsk_/.test(k) ? 'Groq' : /^nvapi-/.test(k) ? 'NVIDIA' : /^(AQ\.|AIza)/.test(k) ? 'Gemini' : '';
    const order = () => [...new Set((cfg.order || []).concat(ORDER))];
    const moveUp = name => { const o = order(), i = o.indexOf(name); if (i > 0) { [o[i - 1], o[i]] = [o[i], o[i - 1]]; cfg.order = o; persist(); emit(); } };
    const keys = () => String(cfg.key || '').split(/\s+/).filter(providerOf).sort((a, b) => order().indexOf(providerOf(a)) - order().indexOf(providerOf(b)));
    function addKey(v) {
        const found = String(v || '').split(/[\s,;]+/).filter(providerOf); if (!found.length) return '';
        cfg.key = [...new Set(keys().concat(found))].join('\n'); persist(); emit();
        return found.map(providerOf).join(' + ');
    }
    function removeKey(k) { cfg.key = keys().filter(x => x !== k).join('\n'); persist(); emit(); }

    // Requests per day tracking
    const USE = 'fs-ai-usage';
    const usage = () => { try { return JSON.parse(localStorage.getItem(USE)) || {}; } catch { return {}; } };
    const today = k => new Date().toLocaleDateString('en-CA', { timeZone: providerOf(k) === 'Gemini' ? 'America/Los_Angeles' : 'UTC' });
    function record(k, patch) {
        const all = usage(), id = k.slice(-8), old = all[id] || {};
        const u = old.day === today(k) ? old : { day: today(k), used: 0, limit: old.limit };
        all[id] = Object.assign(u, patch(u));
        try { localStorage.setItem(USE, JSON.stringify(all)); } catch {}
        emit();
    }
    function quota(k) {
        const u = usage()[k.slice(-8)] || {}, fresh = u.day === today(k), used = fresh ? u.used || 0 : 0, limit = u.limit || 0;
        const left = fresh && u.full ? 0 : fresh && u.left != null ? u.left : limit ? Math.max(0, limit - used) : null;
        const share = fresh && u.full ? 1 : limit && left != null ? 1 - left / limit : 0;
        return { name: providerOf(k), tail: k.slice(-4), used, limit, left, share };
    }
    const setLimit = (k, n) => record(k, () => ({ limit: Math.max(0, parseInt(n, 10) || 0) }));
    const warning = () => keys().map(quota).filter(q => q.share >= 0.8).map(q => q.left === 0
        ? `${q.name} (…${q.tail}): requests per day (RPD) limit reached.`
        : `${q.name} (…${q.tail}): only ${q.left} of ${q.limit} requests per day (RPD) left.`).join(' ');

    async function send(key, { model, system, content, maxTokens, timeout }) {
        const nv = providerOf(key) === 'NVIDIA', groq = nv || providerOf(key) === 'Groq', list = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        if (nv && !/^https:\/\//.test(cfg.nvProxy || '')) throw new CloudError('NVIDIA needs your relay address in Settings.', 'SETUP');
        const url = nv ? cfg.nvProxy : groq ? 'https://api.groq.com/openai/v1/chat/completions' : endpoint() + encodeURIComponent(model) + ':generateContent';
        const body = groq
            ? { model: nv ? NV_MODEL : GROQ_MODEL, [nv ? 'max_tokens' : 'max_completion_tokens']: Math.min(nv ? 4096 : 8000, Math.max(2000, maxTokens)), ...(nv ? {} : { reasoning_effort: 'none' }),
                messages: [{ role: 'system', content: system || 'Be brief.' }, { role: 'user', content: list.map(p => p.type === 'image' ? { type: 'image_url', image_url: { url: `data:${p.source.media_type};base64,${p.source.data}` } } : p) }] }
            : { systemInstruction: { parts: [{ text: system || 'Be brief.' }] }, generationConfig: { maxOutputTokens: Math.max(8192, maxTokens) },
                contents: [{ role: 'user', parts: list.map(p => p.type === 'image' ? { inline_data: { mime_type: p.source.media_type, data: p.source.data } } : { text: p.text }) }] };
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout), name = providerOf(key);
        try {
            const res = await fetch(url, { method: 'POST', signal: ctl.signal, referrerPolicy: 'no-referrer', credentials: 'omit',
                headers: Object.assign({ 'content-type': 'application/json' }, groq ? { authorization: 'Bearer ' + key } : { 'x-goog-api-key': key }), body: JSON.stringify(body) });
            if (!res.ok) {
                if (res.status === 401 || res.status === 403) throw new CloudError(`The ${name} key was not accepted.`, 'AUTH');
                if (res.status === 429) throw new CloudError(`${name} quota exceeded. Try again later.`, 'RATE');
                throw new CloudError(`${name} answered with an error (${res.status}).`, 'HTTP');
            }
            const h = n => { const v = res.headers && res.headers.get(n); return v == null ? null : Number(v); };
            record(key, u => Object.assign({ used: (u.used || 0) + 1, full: false }, h('x-ratelimit-remaining-requests') != null ? { left: h('x-ratelimit-remaining-requests'), limit: h('x-ratelimit-limit-requests') || u.limit } : u.left != null ? { left: Math.max(0, u.left - 1) } : {}));
            const j = await res.json();
            if (groq) return (j.choices && j.choices[0] && j.choices[0].message.content) || '';
            return ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || []).filter(p => !p.thought).map(p => p.text || '').join('');
        } catch (e) {
            if (e instanceof CloudError) throw e;
            throw new CloudError(e && e.name === 'AbortError' ? `${name} took too long.` : `Could not reach ${name}.`, 'NET');
        } finally { clearTimeout(t); }
    }

    let lastUsed = '';
    async function call({ model, system, content, maxTokens = 900, timeout = 45000 }) {
        if (!masterOnlineAllowed()) throw new CloudError(why() || 'Online AI is off.', 'OFF');
        if (!online()) throw new CloudError('You are offline.', 'OFFLINE');
        const errors = [];
        for (const k of keys()) {
            const models = providerOf(k) !== 'Gemini' ? [''] : model ? [model] : ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
            let last;
            for (const m of models) {
                try { const out = await send(k, { model: m, system, content, maxTokens, timeout }); lastUsed = providerOf(k); return out; }
                catch (e) { last = e; if (e.code === 'AUTH' || e.code === 'NET') break; }
            }
            if (last && last.code === 'RATE') record(k, () => ({ full: true }));
            if (last) errors.push(last.message);
        }
        throw new CloudError(errors.join(' ') || 'Add an API key in Settings.', 'ALL');
    }

    function parseJson(txt) {
        if (!txt) return null;
        const t = String(txt).replace(/```(?:json)?/gi, '');
        const a = t.indexOf('{'), b = t.lastIndexOf('}');
        if (a < 0 || b <= a) return null;
        try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
    }
    const safeName = s => String(s || '').normalize('NFC').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[\s_]+/g, ' ').trim().slice(0, 70);

    // ------------------------------------------------------------ naming (text only)
    async function suggestNames({ text, filename, ext, category, signal }) {
        if (!available('naming')) throw new CloudError(why('naming') || 'Unavailable', 'OFF');
        const excerpt = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2200);
        if (excerpt.length < 15 && !filename) throw new CloudError('Not enough text to name this.', 'EMPTY');
        const system = 'You name files accurately from their content. Reply with ONLY a JSON object, no prose: ' +
            '{"category":"<2-3 word document type>","summary":"<1 short sentence summarizing the document>","names":["<name1>","<name2>","<name3>","<name4>"]}. ' +
            'Rules: 4 distinct, specific, meaningful names ordered best-first; 2-6 words separated by spaces in Title Case; no file extension; include a date/year ONLY if present in the text (use YYYY-MM-DD or YYYY); match the document language; never invent facts.';
        const content = `Current file name: ${filename || '(none)'}\nFile type: ${ext || 'unknown'}\nLocal guess: ${category || 'unknown'}\n\nText excerpt:\n"""\n${excerpt}\n"""`;
        const out = parseJson(await call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system, content, maxTokens: 350, timeout: 25000 }));
        if (!out || !Array.isArray(out.names)) throw new CloudError('The answer could not be understood.', 'PARSE');
        const names = [...new Set(out.names.map(safeName).filter(n => n.length >= 3))].slice(0, 4);
        if (!names.length) throw new CloudError('No usable name came back.', 'PARSE');
        const res = { category: String(out.category || '').slice(0, 40), summary: String(out.summary || '').slice(0, 180), names };
        if (window.FSOfflineLearn) FSOfflineLearn.learnRename({ text: excerpt, category: res.category, chosenName: names[0], candidates: names, source: 'online-ai' });
        return res;
    }

    // ------------------------------------------------------------ reading a page photo
    const toJpeg = (src, max = 1568, q = 0.85) => new Promise((res, rej) => {
        const draw = (w, h, paint) => {
            const k = Math.min(1, max / Math.max(w, h)), c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
            paint(c.getContext('2d'), c.width, c.height); const url = c.toDataURL('image/jpeg', q); c.width = c.height = 0; res(url.split(',')[1]);
        };
        if (src instanceof HTMLCanvasElement) return draw(src.width, src.height, (g, w, h) => { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(src, 0, 0, w, h); });
        const u = URL.createObjectURL(src), im = new Image();
        im.onload = () => { try { draw(im.naturalWidth, im.naturalHeight, (g, w, h) => { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(im, 0, 0, w, h); }); } catch (e) { rej(e); } URL.revokeObjectURL(u); };
        im.onerror = () => { URL.revokeObjectURL(u); rej(new CloudError('The picture could not be read.', 'DECODE')); };
        im.src = u;
    });

    async function readPage(src, { hint } = {}) {
        if (!available('ocr')) throw new CloudError(why('ocr') || 'Unavailable', 'OFF');
        let mime = 'image/jpeg', b64;
        const raw = () => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(',')[1]); r.onerror = () => rej(new CloudError('The file could not be opened.', 'DECODE')); r.readAsDataURL(src); });
        if (src && (src.type === 'application/pdf' || /\.(pdf|heic|heif)$/i.test(src.name || ''))) { b64 = await raw(); mime = /pdf$/i.test(src.name || src.type) ? 'application/pdf' : 'image/heic'; }
        else b64 = await toJpeg(src);
        const system = 'You turn a photographed or scanned document into clean structured text. Automatically detect the document language(s) (English, Bengali, Hindi, Arabic, etc.) and keep the original script and meaning; do not translate or invent facts. Read like a careful editor, not a scanner: when a word is smudged or unclear, infer the most likely word from the sentence and subject, and fix obvious misspellings. Use the subject to repair misreads (in chemistry "H2SOr" is H₂SO₄) and write formulas with Unicode subscripts. Correct known formulas and constants when the subject makes them certain, but never guess any other unreadable number, name or date: write [unclear]. "rotate" is the clockwise degrees (0, 90, 180 or 270) that make the page upright; read it that way up. Every diagram, graph or chart is a block of type "figure" in reading order with "box":[top,left,bottom,right] (0-1000 of the image as given), "aspect" (upright height/width) and "shapes": ["line",x1,y1,x2,y2], ["arrow",x1,y1,x2,y2], ["poly",x1,y1,x2,y2,...], ["circle",cx,cy,r] or ["text",x,y,"label"], in 0-1000 across the upright figure, each with an optional last "#rrggbb"; use "shapes":[] if lines cannot draw it. For an ordinary photo with little or no text, return few or no blocks and base "category" and all names on the main objects, setting and activity (e.g. "Black Dog Sleeping On Sofa"); never identify a person from their face. Structure the page with headings, bullets and numbered items even if the original is crowded. Write symbols and powers as Unicode characters (α, →, e⁻, 10⁻¹⁹), never as LaTeX, dollar signs or question marks. Leave out crossed-out words, printed calendars and show-through. Put caret insertions where they belong. ' +
            'Join wrapped lines of one question or sentence into ONE block. Every numbered question is its own "item", with its number in "number" and its marks in "marks", even if numbers are circled or lines are crowded. Large or underlined headings are "title" or "heading". ' +
            'You also design the typeset page: choose "layout" and each block\'s alignment, emphasis and spacing so it looks organized and keeps what stood out in the original. ' +
            'Reply with ONLY JSON: {"category":"<document type>","summary":"<1 short sentence summary>","names":["<Name 1>","<Name 2>","<Name 3>","<Name 4>"],"handwriting":<true|false>,' +
            '"rotate":0,"layout":{"paper":"ruled|plain","lineSpacing":<20-34>,"titleSize":<16-24>,"headingSize":<13-20>,"textSize":<10-15>},' +
            '"blocks":[{"align":"left|center|right","bold":<bool>,"underline":<bool>,"spaceBefore":<0-2>,"type":"title|heading|item|bullet|text|table|figure|pagebreak","number":"","text":"","marks":"","color":"#rrggbb"},{"type":"figure","box":[0,0,0,0],"aspect":0.6,"shapes":[["line",0,0,1000,1000]]}]}. Never describe a diagram in text such as "[Figure: ...]"; return a figure block with box and shapes. Correct misspelled subject terms (Columb is Coulomb). Table rows use " | " between cells. Add a "pagebreak" block between pages.';
        const content = [{ type: 'image', source: { type: 'base64', media_type: mime, data: b64 } }, { type: 'text', text: 'Auto-detect the language and read this document.' }];
        const out = parseJson(await call({ model: cfg.modelOcr || DEFAULT_OCR_MODEL, system, content, maxTokens: 20000, timeout: 150000 }));
        if (!out || !Array.isArray(out.blocks)) throw new CloudError('The page could not be read this time.', 'PARSE');
        const blocks = out.blocks.filter(b => b && (b.text || b.type === 'pagebreak' || b.type === 'figure')).map(b => ({
            type: String(b.type || 'text'),
            kind: b.type === 'title' || b.type === 'heading' ? 'heading' : 'paragraph',
            number: String(b.number || ''),
            text: b.type === 'figure' ? 'Diagram' : String(b.text || '').trim(),
            box: b.box, aspect: b.aspect, shapes: b.shapes,
            marks: String(b.marks || ''),
            color: String(b.color || ''),
            align: String(b.align || ''),
            bold: !!b.bold,
            underline: !!b.underline,
            spaceBefore: Number(b.spaceBefore) || 0
        }));
        const layout = out.layout || null;
        if (layout) { try { localStorage.setItem('fs-ai-layout', JSON.stringify(layout)); } catch {} }
        const res = {
            layout,
            docType: String(out.category || 'Document'),
            summary: String(out.summary || '').slice(0, 180),
            names: [...new Set((out.names || []).map(safeName).filter(n => n.length >= 3))].slice(0, 4),
            handwriting: !!out.handwriting,
            language: '',
            blocks,
            rotate: Number(out.rotate) || 0,
            text: blocks.filter(b => b.type !== 'figure').map(b => [b.number, b.text].filter(Boolean).join(' ')).join('\n')
        };
        if (window.FSOfflineLearn) FSOfflineLearn.learnFromCloud(res);
        return res;
    }

    // Per-page cache so reading once serves both naming and conversion
    const STORE = 'fs-ai-answers-6';
    const idOf = item => [item.file.name, item.file.size, item.file.lastModified, JSON.stringify(item.fx || null)].join('|');
    const store = () => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } };
    const keep = (id, r) => { const all = store(); delete all[id]; all[id] = r; const ids = Object.keys(all); while (ids.length > 60) delete all[ids.shift()]; try { localStorage.setItem(STORE, JSON.stringify(all)); } catch {} };
    const hasSaved = item => masterOnlineAllowed() && !!store()[idOf(item)];

    const saved = new Map();
    function readItem(item, { force, hint } = {}) {
        const m = saved, key = idOf(item);
        const old = !force && store()[key];
        if (old) return Promise.resolve(old);
        if (force || !m.has(key)) {
            const p = (async () => {
                let c;
                try { c = await loadToCanvas(item.file, 2200, item.fx, 6e6); }
                catch { const r = await readPage(item.file, { hint }); keep(key, r); return r; }
                try { const r = await readPage(c, { hint }); keep(key, r); return r; } finally { c.width = c.height = 0; }
            })();
            p.catch(() => m.delete(key));
            m.set(key, p);
        }
        return m.get(key);
    }

    // Plain chat for Ask FileStudio AI (own-key provider)
    async function chatText(messages, { maxTokens = 450, signal } = {}) {
        if (!masterOnlineAllowed()) throw new CloudError(why() || 'Online AI is off.', 'OFF');
        if (!cfg.enabled || !hasAuth()) throw new CloudError('Add your API key in Settings first.', 'OFF');
        const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
        const rest = messages.filter(m => m.role !== 'system');
        const user = rest.map(m => `${m.role === 'user' ? '' : 'Assistant: '}${m.content}`).join('\n\n');
        return call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system: sys, content: user, maxTokens, timeout: 30000 });
    }

    // Cleanup OCR text using Online AI
    async function cleanOcrBlocks(blocks) {
        if (!available('naming')) throw new CloudError(why('naming') || 'Unavailable', 'OFF');
        const payload = (blocks || []).map((b, idx) => ({ i: idx, type: b.type, number: b.number || '', text: b.text || '', marks: b.marks || '' }));
        const system = 'Fix obvious OCR typos, broken words, and spacing in these document blocks without changing meaning or inventing facts. Reply with ONLY JSON: {"blocks":[{"i":0,"text":"..."}]}.';
        const out = parseJson(await call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system, content: JSON.stringify(payload).slice(0, 12000), maxTokens: 4000, timeout: 45000 }));
        if (!out || !Array.isArray(out.blocks)) throw new CloudError('Could not clean OCR text.', 'PARSE');
        return out.blocks;
    }

    async function test() {
        if (!cfg.enabled) return { ok: false, error: 'Turn on Online AI first.' };
        if (!hasAuth()) return { ok: false, error: 'Add your API key first.' };
        if (!online()) return { ok: false, error: 'You are offline.' };
        try {
            // Test directly even if mode is temporarily offline while user configures keys
            const errors = [];
            for (const k of keys()) {
                const models = providerOf(k) !== 'Gemini' ? [''] : cfg.modelName ? [cfg.modelName] : ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
                for (const m of models) {
                    try { await send(k, { model: m, system: 'Reply with the single word: ok', content: 'ping', maxTokens: 8, timeout: 15000 }); lastUsed = providerOf(k); return { ok: true, provider: lastUsed }; }
                    catch (e) { errors.push(e.message); if (e.code === 'AUTH' || e.code === 'NET') break; }
                }
            }
            return { ok: false, error: errors.join(' ') || 'Could not connect.' };
        } catch (e) { return { ok: false, error: e.message }; }
    }

    function fixWords(text) {
        return window.FSOfflineLearn ? FSOfflineLearn.applyOcr(text) : String(text || '');
    }

    window.FSCloud = {
        config: () => Object.assign({}, cfg),
        update(patch) { cfg = Object.assign(cfg, patch); persist(); emit(); },
        reset() { cfg = Object.assign({}, DEF); persist(); try { localStorage.removeItem(STORE); } catch {} emit(); },
        available, why, suggestNames, readPage, readItem, hasSaved, addKey, removeKey, order, moveUp,
        fixWords, quota, setLimit, warning, keys, providerOf, lastUsed: () => lastUsed,
        test, chatText, cleanOcrBlocks, safeName, CloudError,
        onChange: f => { listeners.add(f); return () => listeners.delete(f); },
        setPerFileOff(v) { cfg.perFileOff = !!v; persist(); emit(); }
    };
    window.addEventListener('online', emit);
    window.addEventListener('offline', emit);
})();
