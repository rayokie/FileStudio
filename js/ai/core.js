'use strict';
// FSAI (FileStudio v6): Unified AI controller with strict Master Kill-Switch.
// Modes:
//   'off'    -> ALL AI functionality (online & offline OCR, naming, rendering, Ask AI, learning) is completely OFF.
//   'online' -> Uses ONLY the user's own API keys via FSCloud (Gemini, Groq, NVIDIA). Teaches Offline AI automatically.
//   'local'  -> Offline AI: On-device OCR + FSOfflineLearn distilled knowledge + SmartAssist/TinyML + optional WebLLM.
(() => {
    const SELF = (document.currentScript && document.currentScript.src) || new URL('js/ai/core.js', location.href).href;
    const LS = 'fs-ai-v6';
    const WEBLLM_URL = 'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.79/+esm';
    const DEF = { mode: 'off', profile: 'auto', localModel: 'auto', idleMinutes: 3, personalize: true };
    let cfg = Object.assign({}, DEF);
    try {
        const saved = JSON.parse(localStorage.getItem(LS) || 'null');
        if (saved && typeof saved === 'object') {
            Object.assign(cfg, saved);
        } else {
            // Migrate cleanly from v5/v17 if user had an API key already saved
            const oldCloud = JSON.parse(localStorage.getItem('fs-gemini') || 'null');
            if (oldCloud && oldCloud.key && String(oldCloud.key).trim()) cfg.mode = 'online';
        }
    } catch {}
    if (!['off', 'online', 'local'].includes(cfg.mode)) cfg.mode = 'off';

    const subs = new Set();
    const emit = k => subs.forEach(f => { try { f(k); } catch {} });
    const save = () => { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch {} };
    const online = () => navigator.onLine !== false;

    // ================================================================= hardware
    const H = {
        info: null,
        async detect(force) {
            if (H.info && !force) return H.info;
            const n = navigator, i = {
                cores: n.hardwareConcurrency || 2, memGB: n.deviceMemory || 0,
                mobile: /Android|iPhone|iPad|Mobile/i.test(n.userAgent),
                webgpu: false, f16: false, maxBufferMB: 0, adapter: '',
                isolated: !!self.crossOriginIsolated,
                saveData: !!(n.connection && n.connection.saveData),
                net: (n.connection && n.connection.effectiveType) || '',
                quotaMB: 0, usageMB: 0, persisted: false
            };
            try {
                if (n.gpu) {
                    const a = await n.gpu.requestAdapter();
                    if (a) {
                        i.webgpu = true; i.f16 = a.features.has('shader-f16');
                        i.maxBufferMB = Math.round((a.limits.maxBufferSize || 0) / 1048576);
                        const inf = a.info || (a.requestAdapterInfo && await a.requestAdapterInfo()) || {};
                        i.adapter = [inf.vendor, inf.architecture].filter(Boolean).join(' ');
                    }
                }
            } catch {}
            try {
                if (n.storage && n.storage.estimate) {
                    const e = await n.storage.estimate();
                    i.quotaMB = Math.round((e.quota || 0) / 1048576);
                    i.usageMB = Math.round((e.usage || 0) / 1048576);
                }
                if (n.storage && n.storage.persisted) i.persisted = await n.storage.persisted();
            } catch {}
            i.cpuMs = H.cpuBench();
            H.info = i; return i;
        },
        cpuBench() {
            const N = 64, a = new Float32Array(N * N).fill(1.0001), b = new Float32Array(N * N).fill(0.9999), c = new Float32Array(N * N);
            const t = performance.now();
            for (let x = 0; x < N; x++) for (let y = 0; y < N; y++) { let s = 0; for (let k = 0; k < N; k++) s += a[x * N + k] * b[k * N + y]; c[x * N + y] = s; }
            return Math.round(performance.now() - t);
        },
        auto(i) {
            if (!i.webgpu || (i.memGB && i.memGB <= 2) || i.cpuMs > 90 || (i.mobile && i.cores <= 4)) return 'low';
            if ((i.memGB >= 8 || (!i.mobile && i.cores >= 8)) && i.maxBufferMB >= 2000 && i.cpuMs < 45) return 'high';
            return 'mid';
        },
        profile(i) { return cfg.profile !== 'auto' ? cfg.profile : H.auto(i || H.info || { webgpu: false, cpuMs: 99, cores: 2 }); }
    };

    const MODELS = [
        { key: 'qwen05', base: 'Qwen2.5-0.5B-Instruct', label: 'Qwen2.5 0.5B', vram: { f16: 945, f32: 1000 }, dl: 'about 0.3 GB', min: 'low', note: 'Smallest. Good for names and short Q&A.' }
    ];
    const modelId = (m, f16) => `${m.base}-${f16 ? 'q4f16_1' : 'q4f32_1'}-MLC`;
    const recommend = i => (i && i.webgpu) ? MODELS[0] : null;

    // ================================================================= IndexedDB: naming corrections
    const DB = {
        db: null,
        open() {
            return DB.db || (DB.db = new Promise((res, rej) => {
                if (!window.indexedDB) return rej(new Error('no idb'));
                const r = indexedDB.open('fs-ai', 1);
                r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('corrections')) d.createObjectStore('corrections', { keyPath: 'id', autoIncrement: true }); };
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
            }));
        },
        async tx(mode, fn) {
            const d = await DB.open();
            return new Promise((res, rej) => {
                const t = d.transaction('corrections', mode), s = t.objectStore('corrections');
                const out = fn(s);
                t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
                t.onerror = () => rej(t.error);
            });
        },
        async add(rec) { if (cfg.mode === 'off' || !cfg.personalize) return; try { await DB.tx('readwrite', s => s.add(Object.assign({ ts: Date.now() }, rec))); } catch {} },
        async list() { try { const d = await DB.open(); return await new Promise(res => { const r = d.transaction('corrections').objectStore('corrections').getAll(); r.onsuccess = () => res((r.result || []).reverse()); r.onerror = () => res([]); }); } catch { return []; } },
        async remove(id) { try { await DB.tx('readwrite', s => s.delete(id)); } catch {} },
        async clear() { try { await DB.tx('readwrite', s => s.clear()); } catch {} }
    };
    const norm = s => String(s || '').toLowerCase().replace(/\.[a-z0-9]{1,5}$/, '').replace(/[^a-z0-9\u00C0-\uFFFF]+/g, '_').replace(/^_|_$/g, '');
    const Learn = {
        async record(suggested, final, category) {
            if (cfg.mode === 'off' || !cfg.personalize || !suggested || !final || norm(suggested) === norm(final)) return;
            await DB.add({ suggested: norm(suggested), final: String(final).replace(/\.[a-z0-9]{1,5}$/i, ''), category: category || '' });
        },
        async adjust(names, category) {
            if (cfg.mode === 'off' || !cfg.personalize) return names;
            const rows = await DB.list();
            if (!rows.length) return names;
            const map = new Map(rows.map(r => [r.suggested, r.final]));
            const mine = names.map(n => map.get(norm(n))).filter(Boolean);
            return [...new Set(mine.concat(names))];
        },
        async styleHints(n = 4) { if (cfg.mode === 'off' || !cfg.personalize) return []; return (await DB.list()).slice(0, n).map(r => r.final); },
        list: () => DB.list(),
        remove: id => DB.remove(id),
        clear: () => DB.clear()
    };

    // ================================================================= LOCAL WebLLM engine (optional)
    const Local = {
        state: 'idle', progress: 0, text: '', modelId: '', error: '', engine: null, idleT: 0, chain: Promise.resolve(),
        tps: +(localStorage.getItem('fs-ai-tps') || 0),
        supported: () => !!(H.info && H.info.webgpu),
        chosen(i) { i = i || H.info; if (cfg.localModel !== 'auto') { const m = MODELS.find(x => x.key === cfg.localModel); if (m) return m; } return recommend(i); },
        modelLabel() {
            const m = Local.chosen(H.info);
            if (Local.modelId) { const found = MODELS.find(x => Local.modelId.startsWith(x.base)); if (found) return found.label; }
            return m ? m.label : '';
        },
        async load(m) {
            const i = await H.detect(); m = m || Local.chosen(i);
            if (!i.webgpu) throw new Error('This browser has no WebGPU, so the on-device language model cannot run here.');
            if (!m) throw new Error('No local language model selected.');
            const id = modelId(m, i.f16);
            if (Local.engine && Local.modelId === id) { Local.state = 'ready'; return Local.engine; }
            if (Local.loading) return Local.loading;
            Local.state = 'loading'; Local.progress = 0; Local.text = 'Starting…'; Local.error = ''; emit('local');
            Local.loading = (async () => {
                try {
                    const w = await import(WEBLLM_URL);
                    await Local.unload(true);
                    const worker = new Worker(new URL('webllm-worker.js', SELF), { type: 'module' });
                    Local.worker = worker;
                    Local.engine = await w.CreateWebWorkerMLCEngine(worker, id, { initProgressCallback: r => { Local.progress = r.progress || 0; Local.text = r.text || ''; emit('local'); } });
                    Local.modelId = id; Local.state = 'ready'; Local.touch(); emit('local'); return Local.engine;
                } catch (e) { Local.state = 'error'; Local.error = (e && e.message) || String(e); emit('local'); throw e; }
                finally { Local.loading = null; }
            })();
            return Local.loading;
        },
        touch() { clearTimeout(Local.idleT); if (cfg.idleMinutes > 0) Local.idleT = setTimeout(() => Local.unload(), cfg.idleMinutes * 60000); },
        async unload(quiet) { clearTimeout(Local.idleT); try { if (Local.engine) await Local.engine.unload(); } catch {} try { if (Local.worker) Local.worker.terminate(); } catch {} Local.engine = Local.worker = null; if (!quiet) { Local.state = 'idle'; emit('local'); } },
        async deleteCache() { await Local.unload(); try { if (window.caches) for (const k of await caches.keys()) if (/webllm|mlc/i.test(k)) await caches.delete(k); } catch {} Local.state = 'idle'; emit('local'); },
        async cached() { try { if (!window.caches) return false; return (await caches.keys()).some(k => /webllm/i.test(k)); } catch { return false; } },
        chat(messages, { maxTokens = 400, signal, temperature = 0.2 } = {}) {
            const run = async () => {
                const e = await Local.load(); Local.touch();
                if (signal) signal.addEventListener('abort', () => { try { e.interruptGenerate(); } catch {} }, { once: true });
                const t0 = performance.now(), r = await e.chat.completions.create({ messages, max_tokens: maxTokens, temperature, stream: false });
                if (signal && signal.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
                const toks = r.usage && r.usage.completion_tokens, s = (performance.now() - t0) / 1000;
                if (toks > 12 && s > 0) { Local.tps = Math.round((toks / s) * 10) / 10; try { localStorage.setItem('fs-ai-tps', String(Local.tps)); } catch {} }
                Local.touch(); return r.choices[0].message.content || '';
            };
            const p = Local.chain.then(run, run); Local.chain = p.catch(() => {}); return p;
        }
    };

    // ================================================================= routing & engine info
    const enabled = () => cfg.mode !== 'off';

    async function activeEngineInfo() {
        if (cfg.mode === 'off') return { kind: 'off', label: 'AI Off', model: '', detail: 'All AI features turned off' };
        if (cfg.mode === 'online') {
            const hasKey = !!(window.FSCloud && FSCloud.keys().length);
            const prov = hasKey ? (FSCloud.lastUsed() || FSCloud.providerOf(FSCloud.keys()[0])) : '';
            if (online() && hasKey) {
                return { kind: 'online', label: 'Online AI', model: prov || 'API Key', detail: `${prov || 'API Key'} · ${FSCloud.keys().length} key(s)` };
            }
            return { kind: 'local', label: 'Offline AI', model: !hasKey ? 'Add API key' : 'Offline fallback', detail: !hasKey ? 'Add an API key in Settings' : 'Offline · using learned on-device AI' };
        }
        const i = H.info || await H.detect();
        const chosen = Local.chosen(i);
        const localReady = i.webgpu && !!chosen && (Local.state === 'ready' || Local.state === 'loading' || (await Local.cached()));
        return {
            kind: 'local',
            label: 'Offline AI',
            model: localReady ? (Local.modelLabel() || chosen.label) : 'On-device',
            detail: localReady ? `${Local.modelLabel() || chosen.label} · on-device` : 'On-device learned AI'
        };
    }

    function status() {
        if (cfg.mode === 'off') return { mode: 'off', active: 'Off', detail: 'All AI features are completely turned off.' };
        if (cfg.mode === 'online') {
            const n = window.FSCloud ? FSCloud.keys().length : 0;
            const prov = n ? (FSCloud.lastUsed() || FSCloud.providerOf(FSCloud.keys()[0])) : '';
            const detail = !n ? 'Add a Gemini, Groq, or NVIDIA API key below' : !online() ? 'Offline · falls back to Offline AI until connected' : `${prov} ready (${n} key${n > 1 ? 's' : ''} saved)`;
            return { mode: 'online', active: 'Online AI', detail };
        }
        const st = window.FSOfflineLearn ? FSOfflineLearn.stats() : { ocrWords: 0, renameExamples: 0, renderProfiles: 0 };
        const learned = st.ocrWords + st.renameExamples + st.renderProfiles;
        const lbl = Local.state === 'ready' ? `${Local.modelLabel()} ready · ` : '';
        return { mode: 'local', active: 'Offline AI', detail: `${lbl}On-device OCR, renaming & rendering${learned ? ` (${st.ocrWords} terms learned)` : ''}` };
    }

    const parseJson = t => { const s = String(t || '').replace(/```(?:json)?/gi, ''), a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a < 0 || b <= a) return null; try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; } };
    const safeName = s => String(s || '').normalize('NFC').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[\s_]+/g, ' ').trim().slice(0, 70);
    const lineNames = t => String(t || '').split('\n').map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/["'`*]/g, '').trim()).filter(l => l && l.length <= 80 && !/[:{}]$|^(here|sure|file ?names?)\b/i.test(l));

    function chunks(text, size = 700) {
        const out = [], paras = String(text || '').split(/\n{2,}|(?<=[.!?])\s{2,}/);
        let cur = '';
        for (const p of paras) { if ((cur + p).length > size && cur) { out.push(cur.trim()); cur = ''; } cur += p + '\n'; }
        if (cur.trim()) out.push(cur.trim());
        return out;
    }
    function retrieve(text, query, k = 3) {
        const cs = chunks(text); if (cs.length <= k) return cs;
        const q = new Set((String(query).toLowerCase().match(/[a-z0-9\u00C0-\uFFFF]{3,}/g) || []));
        const scored = cs.map((c, i) => {
            const w = c.toLowerCase().match(/[a-z0-9\u00C0-\uFFFF]{3,}/g) || [];
            let s = 0; for (const x of w) if (q.has(x)) s++;
            return { c, i, s: s / Math.sqrt(w.length + 1) + (i === 0 ? 0.25 : 0) };
        });
        return scored.sort((a, b) => b.s - a.s).slice(0, k).sort((a, b) => a.i - b.i).map(x => x.c);
    }

    // ---- suggestNames (routes to Online API key or Offline WebLLM / Learned Offline AI)
    async function suggestNames({ text, filename, ext, category, pages, signal }) {
        if (!enabled()) throw Object.assign(new Error('FileStudio AI is turned off.'), { code: 'OFF' });
        if (cfg.mode === 'online' && window.FSCloud && FSCloud.available('naming')) {
            const r = await FSCloud.suggestNames({ text, filename, ext, category, signal });
            const names = await Learn.adjust(r.names, r.category || category);
            return Object.assign({}, r, { names, engine: 'online', model: FSCloud.lastUsed() || 'API Key' });
        }
        // Offline AI: try WebLLM if ready/cached, otherwise use FSOfflineLearn
        const i = H.info || await H.detect();
        if (i.webgpu && (Local.state === 'ready' || (await Local.cached()))) {
            const excerpt = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
            if (excerpt.length >= 20) {
                const hints = await Learn.styleHints();
                const user = `File: ${filename || '(none)'}\nType: ${ext || '?'}\nCategory: ${category || '?'}${hints.length ? '\nStyle examples: ' + hints.join(', ') : ''}\n\nText:\n"""\n${excerpt}\n"""`;
                const out = await Local.chat([
                    { role: 'system', content: 'Suggest 4 short, clear file names for this document, one per line, 2-6 words in Title Case. Use only facts from the text. No other text.' },
                    { role: 'user', content: user }
                ], { maxTokens: 160, signal });
                let names = [...new Set(lineNames(out).map(safeName).filter(n => n.length >= 3))].slice(0, 4);
                if (names.length) {
                    names = await Learn.adjust(names, category);
                    return { names, category: category || '', engine: 'local', model: Local.modelLabel() || 'On-device' };
                }
            }
        }
        const enhanced = window.FSOfflineLearn ? FSOfflineLearn.enhanceOfflineNames(text, [], category) : [];
        if (enhanced.length) {
            return { names: enhanced.map(e => e.name), category: (window.FSOfflineLearn && FSOfflineLearn.predictCategory(text)) || category || '', engine: 'local', model: 'Learned Offline AI' };
        }
        throw Object.assign(new Error('Using built-in offline naming.'), { code: 'NOROUTE' });
    }

    // ---- ask (Online API key -> Offline WebLLM -> Offline Extractive QA)
    const TOOLS = 'Tools you may propose (the person must approve each): {"tool":"rename","arg":"<file name without extension>"}, {"tool":"text_mode","arg":"off|search|vector"}, {"tool":"page","arg":"a4|a3|a5|letter|fit"}, {"tool":"orientation","arg":"p|l|auto"}.';
    async function ask(question, ctx, { signal, history = [] } = {}) {
        if (!enabled()) throw Object.assign(new Error('FileStudio AI is turned off.'), { code: 'OFF' });
        const body = ctx && ctx.text ? retrieve(ctx.text, question).join('\n---\n') : '';
        const system = `You are FileStudio AI inside a private file converter. Answer briefly and only from the DOCUMENT below; if it is not there, say you cannot tell. Never invent names, dates or numbers. ${TOOLS} ` +
            'Reply with ONLY JSON: {"reply":"<plain answer, 1-4 sentences>","actions":[<zero or more tools>]}.';
        const msgs = [
            { role: 'system', content: system },
            ...history.slice(-4),
            { role: 'user', content: `DOCUMENT (${(ctx && ctx.category) || 'document'}; ${(ctx && ctx.pages) || '?'} page(s); file: ${(ctx && ctx.filename) || '?'}):\n"""\n${body.slice(0, 2600)}\n"""\n\nQuestion: ${question}` }
        ];

        const parseReply = (raw, engine, model) => {
            const o = parseJson(raw);
            if (!o) return { reply: String(raw || '').trim().slice(0, 700), actions: [], engine, model };
            const ok = new Set(['rename', 'text_mode', 'page', 'orientation']);
            return {
                reply: String(o.reply || '').slice(0, 700),
                actions: (Array.isArray(o.actions) ? o.actions : []).filter(a => a && ok.has(a.tool)).slice(0, 3).map(a => ({
                    tool: a.tool, arg: a.tool === 'rename' ? safeName(a.arg) : String(a.arg || '').slice(0, 20)
                })),
                engine, model
            };
        };

        if (cfg.mode === 'online' && window.FSCloud && FSCloud.available('naming')) {
            const raw = await FSCloud.chatText(msgs, { maxTokens: 380, signal });
            return parseReply(raw, 'online', FSCloud.lastUsed() || 'API Key');
        }
        const i = H.info || await H.detect();
        if (i.webgpu && (Local.state === 'ready' || (await Local.cached()))) {
            const raw = await Local.chat(msgs, { maxTokens: 320, signal });
            return parseReply(raw, 'local', Local.modelLabel() || 'On-device');
        }
        // Offline extractive Q&A fallback so Ask AI always works offline without WebGPU
        if (!body) return { reply: 'No text has been extracted from your files yet. Tap Start Converting or open the OCR Editor to read your pages first.', actions: [], engine: 'local', model: 'Offline AI' };
        const qLow = question.toLowerCase();
        const actions = [];
        if (/searchable|text|copy|handwrit/i.test(qLow)) actions.push({ tool: 'text_mode', arg: /handwrit|typed/i.test(qLow) ? 'vector' : 'search' });
        if (/a4|letter|page|format|best/i.test(qLow)) actions.push({ tool: 'page', arg: 'a4' });
        if (/summar|what is|about|key point/i.test(qLow)) {
            const sents = String(ctx.text).split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(s => s.length > 20).slice(0, 3);
            return {
                reply: `This looks like a ${ctx.category || 'document'} (${ctx.pages || 1} page${(ctx.pages || 1) > 1 ? 's' : ''}). Key lines: ${sents.join(' ')}`.slice(0, 460),
                actions, engine: 'local', model: 'Offline AI'
            };
        }
        return {
            reply: `Most relevant excerpt from your document: "${body.slice(0, 320).replace(/\s+/g, ' ').trim()}…"`,
            actions, engine: 'local', model: 'Offline AI'
        };
    }

    window.FSAI = {
        config: () => Object.assign({}, cfg),
        get: k => cfg[k],
        set(k, v) {
            cfg[k] = v;
            save();
            if (k === 'mode' && v === 'off') Local.unload();
            emit(k);
        },
        onChange: f => { subs.add(f); return () => subs.delete(f); },
        hardware: H, MODELS, modelId, recommend, Local,
        activeEngineInfo, suggestNames, ask, retrieve, status, Learn,
        enabled, safeName, parseJson,
        async clearAll() {
            await Local.deleteCache();
            await DB.clear();
            if (window.FSCloud) FSCloud.reset();
            if (window.FSOfflineLearn) FSOfflineLearn.reset();
            cfg = Object.assign({}, DEF);
            save();
            emit('*');
        }
    };

    if (window.FSCloud) FSCloud.onChange(() => emit('cloud'));
    window.addEventListener('online', () => emit('net'));
    window.addEventListener('offline', () => emit('net'));
    document.addEventListener('visibilitychange', () => { if (document.hidden && Local.state === 'ready' && H.info && H.info.mobile) Local.unload(); });
})();
