'use strict';
// FSCloud: OPTIONAL online AI. Off by default. It only runs when ALL of these are true:
//   1. the person switched "Use online AI" on in Settings, 2. the specific feature (names / text reading) is on,
//   3. the phone is online, 4. a key (or their own endpoint) is set, 5. data saver is not blocking it.
// What leaves the device:
//   naming  -> the file name + a short text excerpt (about 1,500 characters). Never an image.
//   reading -> the page photo (downscaled JPEG). Only when "Cloud text reading" is on.
// Nothing is logged and nothing is sent anywhere except the endpoint shown in Settings.
(() => {
    const LS = 'fs-cloud';
    const DEF = { enabled: false, key: '', naming: true, ocr: false, respectSaver: true, modelName: '', modelOcr: '', endpoint: '', perFileOff: false };
    const DEFAULT_ENDPOINT = 'https://api.anthropic.com/v1/messages';
    const DEFAULT_NAME_MODEL = 'claude-haiku-5-5', DEFAULT_OCR_MODEL = 'claude-sonnet-5-5';
    let cfg = Object.assign({}, DEF);
    try { Object.assign(cfg, JSON.parse(localStorage.getItem(LS) || '{}')); } catch {}
    const persist = () => { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch {} };
    const listeners = new Set();
    const emit = () => listeners.forEach(f => { try { f(); } catch {} });

    const online = () => navigator.onLine !== false;
    const saver = () => !!(cfg.respectSaver && navigator.connection && navigator.connection.saveData);
    const endpoint = () => cfg.endpoint || DEFAULT_ENDPOINT;
    const hasAuth = () => !!cfg.key || !!cfg.endpoint;   // a custom endpoint may hold the key itself

    function available(kind) {
        if (!cfg.enabled || !hasAuth() || !online() || saver()) return false;
        if (kind === 'naming') return !!cfg.naming && !cfg.perFileOff;
        if (kind === 'ocr') return !!cfg.ocr;
        return true;
    }
    // Why not? One plain sentence for the UI.
    function why(kind) {
        if (!cfg.enabled) return 'Online AI is off. Turn it on in Settings.';
        if (!hasAuth()) return 'Add your API key in Settings first.';
        if (!online()) return 'You are offline. Online AI needs a connection.';
        if (saver()) return 'Data saver is on, so online AI is paused.';
        if (kind === 'naming' && !cfg.naming) return 'Smarter file names is off in Settings.';
        if (kind === 'ocr' && !cfg.ocr) return 'Cloud text reading is off in Settings.';
        return '';
    }

    class CloudError extends Error { constructor(msg, code) { super(msg); this.code = code; } }

    async function call({ model, system, content, maxTokens = 900, timeout = 45000 }) {
        if (!online()) throw new CloudError('You are offline.', 'OFFLINE');
        const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout);
        const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
        if (cfg.key) { headers['x-api-key'] = cfg.key; headers['anthropic-dangerous-direct-browser-access'] = 'true'; }
        try {
            const res = await fetch(endpoint(), { method: 'POST', headers, signal: ctl.signal, referrerPolicy: 'no-referrer', credentials: 'omit',
                body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }) });
            if (!res.ok) {
                let detail = ''; try { const j = await res.json(); detail = (j && j.error && j.error.message) || ''; } catch {}
                if (res.status === 401 || res.status === 403) throw new CloudError('The API key was not accepted.', 'AUTH');
                if (res.status === 429) throw new CloudError('Rate limit reached. Try again in a moment.', 'RATE');
                if (res.status === 404 || (res.status === 400 && /model/i.test(detail))) throw new CloudError('That model name was not found. Check Advanced in Settings.', 'MODEL');
                if (res.status === 400 && /credit|billing/i.test(detail)) throw new CloudError('The account has no credit left.', 'BILLING');
                throw new CloudError(`The service answered with an error (${res.status}).`, 'HTTP');
            }
            const j = await res.json();
            return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
        } catch (e) {
            if (e instanceof CloudError) throw e;
            if (e && e.name === 'AbortError') throw new CloudError('The request took too long.', 'TIMEOUT');
            throw new CloudError('Could not reach the service. Check your connection.', 'NET');
        } finally { clearTimeout(t); }
    }

    function parseJson(txt) {
        if (!txt) return null;
        const t = String(txt).replace(/```(?:json)?/gi, '');
        const a = t.indexOf('{'), b = t.lastIndexOf('}');
        if (a < 0 || b <= a) return null;
        try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
    }
    const safeName = s => String(s || '').normalize('NFC').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[\s_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 70);

    // ------------------------------------------------------------ naming (text only)
    async function suggestNames({ text, filename, ext, category, signal }) {
        if (!available('naming')) throw new CloudError(why('naming') || 'Unavailable', 'OFF');
        const excerpt = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
        if (excerpt.length < 20 && !filename) throw new CloudError('Not enough text to name this.', 'EMPTY');
        const system = 'You name files. Reply with ONLY a JSON object, no prose: {"category":"<2-3 word document type>","names":["<name1>","<name2>","<name3>"]}. ' +
            'Names: 2-6 meaningful words joined by underscores, Title_Case, no extension, no dates unless the document shows one (then use YYYY-MM-DD), ' +
            'most specific first (who/what/which period). Use the same language as the document. Never invent facts that are not in the text.';
        const content = `Current file name: ${filename || '(none)'}\nFile type: ${ext || 'unknown'}\nLocal guess: ${category || 'unknown'}\n\nText excerpt:\n"""\n${excerpt}\n"""`;
        const out = parseJson(await call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system, content, maxTokens: 300, timeout: 25000 }));
        if (!out || !Array.isArray(out.names)) throw new CloudError('The answer could not be understood.', 'PARSE');
        const names = out.names.map(safeName).filter(n => n.length >= 3);
        if (!names.length) throw new CloudError('No usable name came back.', 'PARSE');
        return { category: String(out.category || '').slice(0, 40), names };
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

    // Returns { docType, handwriting, language, blocks:[{kind,text}], text }
    async function readPage(src, { hint } = {}) {
        if (!available('ocr')) throw new CloudError(why('ocr') || 'Unavailable', 'OFF');
        const b64 = await toJpeg(src);
        const system = 'You are a precise document transcriber. Transcribe ALL visible text exactly as written, in natural reading order. Do not summarise, translate, correct spelling or add anything. ' +
            'For handwriting, transcribe as faithfully as you can; use [illegible] for words you cannot read. ' +
            'Reply with ONLY a JSON object: {"docType":"<letter|invoice|receipt|form|notes|handwritten notes|book page|slide|table|id|other>","handwriting":<true|false>,"language":"<ISO code>",' +
            '"blocks":[{"kind":"heading|paragraph|list|table_row|caption","text":"<text>"}]}. Use "list" for one bullet/number item per block (keep the marker). Use "table_row" for a table row with cells separated by " | ".';
        const content = [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }, { type: 'text', text: hint ? `Language hint: ${hint}. Transcribe this page.` : 'Transcribe this page.' }];
        const out = parseJson(await call({ model: cfg.modelOcr || DEFAULT_OCR_MODEL, system, content, maxTokens: 4000, timeout: 70000 }));
        if (!out || !Array.isArray(out.blocks)) throw new CloudError('The page could not be read this time.', 'PARSE');
        const blocks = out.blocks.map(b => ({ kind: ['heading', 'paragraph', 'list', 'table_row', 'caption'].includes(b && b.kind) ? b.kind : 'paragraph', text: String((b && b.text) || '').trim() })).filter(b => b.text);
        return { docType: String(out.docType || 'other'), handwriting: !!out.handwriting, language: String(out.language || ''), blocks, text: blocks.map(b => b.text).join('\n') };
    }

    // Plain chat for the shared AI layer (own-key provider). Same limits and error handling as every other call.
    async function chatText(messages, { maxTokens = 400, signal } = {}) {
        if (!cfg.enabled || !hasAuth()) throw new CloudError('Add your key in Settings first.', 'OFF');
        const sys = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
        const rest = messages.filter(m => m.role !== 'system');
        const user = rest.map(m => `${m.role === 'user' ? '' : 'Assistant: '}${m.content}`).join('\n\n');
        return call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system: sys, content: user, maxTokens, timeout: 30000 });
    }

    async function test() {
        if (!cfg.enabled) return { ok: false, error: 'Turn on Online AI first.' };
        if (!hasAuth()) return { ok: false, error: 'Add your API key first.' };
        if (!online()) return { ok: false, error: 'You are offline.' };
        try { await call({ model: cfg.modelName || DEFAULT_NAME_MODEL, system: 'Reply with the single word: ok', content: 'ping', maxTokens: 8, timeout: 15000 }); return { ok: true }; }
        catch (e) { return { ok: false, error: e.message }; }
    }

    window.FSCloud = {
        config: () => Object.assign({}, cfg),
        update(patch) { cfg = Object.assign(cfg, patch); persist(); emit(); },
        reset() { cfg = Object.assign({}, DEF); persist(); emit(); },
        available, why, suggestNames, readPage, test, chatText, safeName, CloudError,
        onChange: f => { listeners.add(f); return () => listeners.delete(f); },
        setPerFileOff(v) { cfg.perFileOff = !!v; persist(); emit(); }
    };
    window.addEventListener('online', emit); window.addEventListener('offline', emit);
})();
