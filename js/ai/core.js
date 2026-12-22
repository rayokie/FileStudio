'use strict';
// FSAI: one interface over three ways of thinking. LOCAL (WebLLM in a worker, runs in the browser), ONLINE (free keyless AI or own key), and BUILT-IN on-device logic.
// Rules baked in here: AI is never required; personal learning data never leaves the device; online keyless AI works out of the box without any API key.
(() => {
    const SELF = (document.currentScript && document.currentScript.src) || new URL('js/ai/core.js', location.href).href;
    const LS = 'fs-ai-v1';
    const WEBLLM_URL = 'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.79/+esm';
    const KEYLESS_OPENAI_URL = 'https://text.pollinations.ai/openai';
    const KEYLESS_TEXT_URL = 'https://text.pollinations.ai/';
    const DEF = { mode: 'off', provider: 'proxy', profile: 'auto', localModel: 'auto', quality: 'balanced', proxyUrl: '', consent: {}, idleMinutes: 3, personalize: true };
    let cfg = Object.assign({}, DEF);
    try { Object.assign(cfg, JSON.parse(localStorage.getItem(LS) || '{}')); } catch {}
    if (cfg.mode === 'auto') cfg.mode = 'local';   // Auto was folded into the two choices: Online AI and Offline AI
    const subs = new Set(); const emit = k => subs.forEach(f => { try { f(k); } catch {} });
    const save = () => { try { localStorage.setItem(LS, JSON.stringify(cfg)); } catch {} };
    const sessionOK = new Set();

    // ================================================================= hardware
    const H = {
        info: null,
        async detect(force) {
            if (H.info && !force) return H.info;
            const n = navigator, i = { cores: n.hardwareConcurrency || 2, memGB: n.deviceMemory || 0, mobile: /Android|iPhone|iPad|Mobile/i.test(n.userAgent), webgpu: false, f16: false, maxBufferMB: 0, adapter: '', isolated: !!self.crossOriginIsolated,
                saveData: !!(n.connection && n.connection.saveData), net: (n.connection && n.connection.effectiveType) || '', quotaMB: 0, usageMB: 0, persisted: false };
            try {
                if (n.gpu) {
                    const a = await n.gpu.requestAdapter();
                    if (a) { i.webgpu = true; i.f16 = a.features.has('shader-f16'); i.maxBufferMB = Math.round((a.limits.maxBufferSize || 0) / 1048576); const inf = a.info || (a.requestAdapterInfo && await a.requestAdapterInfo()) || {}; i.adapter = [inf.vendor, inf.architecture].filter(Boolean).join(' '); }
                }
            } catch {}
            try { if (n.storage && n.storage.estimate) { const e = await n.storage.estimate(); i.quotaMB = Math.round((e.quota || 0) / 1048576); i.usageMB = Math.round((e.usage || 0) / 1048576); } if (n.storage && n.storage.persisted) i.persisted = await n.storage.persisted(); } catch {}
            i.cpuMs = H.cpuBench();
            H.info = i; return i;
        },
        cpuBench() { const N = 96, a = new Float32Array(N * N).fill(1.0001), b = new Float32Array(N * N).fill(0.9999), c = new Float32Array(N * N); const t = performance.now(); for (let r = 0; r < 3; r++) for (let x = 0; x < N; x++) for (let y = 0; y < N; y++) { let s = 0; for (let k = 0; k < N; k++) s += a[x * N + k] * b[k * N + y]; c[x * N + y] = s; } return Math.round(performance.now() - t); },
        auto(i) {
            if (!i.webgpu || (i.memGB && i.memGB <= 2) || i.cpuMs > 90 || (i.mobile && i.cores <= 4)) return 'low';
            if ((i.memGB >= 8 || (!i.mobile && i.cores >= 8)) && i.maxBufferMB >= 2000 && i.cpuMs < 45) return 'high';
            return 'mid';
        },
        profile(i) { return cfg.profile !== 'auto' ? cfg.profile : H.auto(i || H.info || { webgpu: false, cpuMs: 99, cores: 2 }); }
    };

    const MODELS = [
        { key: 'qwen05', base: 'Qwen2.5-0.5B-Instruct', label: 'Qwen2.5 0.5B', vram: { f16: 945, f32: 1000 }, dl: 'about 0.3 GB', min: 'low', note: 'Smallest. Good for names and short answers.' }
            ];
    const modelId = (m, f16) => `${m.base}-${f16 ? 'q4f16_1' : 'q4f32_1'}-MLC`;
    const RANK = { low: 0, mid: 1, high: 2 };
    function recommend(i) {
        return i.webgpu ? MODELS[0] : null;
    }

    // ================================================================= IndexedDB: personalization store
    const DB = { db: null,
        open() { return DB.db || (DB.db = new Promise((res, rej) => { if (!window.indexedDB) return rej(new Error('no idb')); const r = indexedDB.open('fs-ai', 1); r.onupgradeneeded = () => { const d = r.result; if (!d.objectStoreNames.contains('corrections')) d.createObjectStore('corrections', { keyPath: 'id', autoIncrement: true }); }; r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
        async tx(mode, fn) { const d = await DB.open(); return new Promise((res, rej) => { const t = d.transaction('corrections', mode), s = t.objectStore('corrections'); const out = fn(s); t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined); t.onerror = () => rej(t.error); }); },
        async add(rec) { if (!cfg.personalize) return; try { await DB.tx('readwrite', s => s.add(Object.assign({ ts: Date.now() }, rec))); } catch {} },
        async list() { try { const d = await DB.open(); return await new Promise(res => { const r = d.transaction('corrections').objectStore('corrections').getAll(); r.onsuccess = () => res((r.result || []).reverse()); r.onerror = () => res([]); }); } catch { return []; } },
        async remove(id) { try { await DB.tx('readwrite', s => s.delete(id)); } catch {} },
        async clear() { try { await DB.tx('readwrite', s => s.clear()); } catch {} }
    };
    const norm = s => String(s || '').toLowerCase().replace(/\.[a-z0-9]{1,5}$/, '').replace(/[^a-z0-9\u00C0-\uFFFF]+/g, '_').replace(/^_|_$/g, '');
    const Learn = {
        async record(suggested, final, category) { if (!cfg.personalize || !suggested || !final || norm(suggested) === norm(final)) return; await DB.add({ suggested: norm(suggested), final: String(final).replace(/\.[a-z0-9]{1,5}$/i, ''), category: category || '' }); },
        async adjust(names, category) { if (!cfg.personalize) return names; const rows = await DB.list(); if (!rows.length) return names; const map = new Map(rows.map(r => [r.suggested, r.final])); const mine = names.map(n => map.get(norm(n))).filter(Boolean); return [...new Set(mine.concat(names))]; },
        async styleHints(n = 4) { if (!cfg.personalize) return []; return (await DB.list()).slice(0, n).map(r => r.final); },
        list: () => DB.list(), remove: id => DB.remove(id), clear: () => DB.clear()
    };

    // ================================================================= LOCAL engine (WebLLM in a module worker)
    const Local = {
        state: 'idle', progress: 0, text: '', modelId: '', error: '', engine: null, idleT: 0, chain: Promise.resolve(), tps: +(localStorage.getItem('fs-ai-tps') || 0),
        supported: () => !!(H.info && H.info.webgpu),
        chosen(i) { i = i || H.info; if (cfg.localModel !== 'auto') { const m = MODELS.find(x => x.key === cfg.localModel); if (m) return m; } return recommend(i); },
        modelLabel() {
            const m = Local.chosen(H.info);
            if (Local.modelId) {
                const found = MODELS.find(x => Local.modelId.startsWith(x.base));
                if (found) return found.label;
            }
            return m ? m.label : '';
        },
        async load(m) {
            const i = await H.detect(); m = m || Local.chosen(i);
            if (!i.webgpu) throw new Error('This browser has no WebGPU, so the on-device language model cannot run here.');
            if (!m) throw new Error('This device profile is Low-end, so no large model is loaded. Choose a model manually if you want to try.');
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

    // ================================================================= ONLINE providers (keyless by default)
    const CONF = () => window.FS_AI_CONFIG || {};
    const proxyUrl = () => (cfg.proxyUrl || CONF().proxyUrl || '').replace(/\/+$/, '');

    function mergeSignals(signal, timeoutMs) {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), timeoutMs);
        const onAbort = () => ac.abort();
        if (signal) {
            if (signal.aborted) ac.abort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        return {
            signal: ac.signal,
            done() { clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); }
        };
    }

    async function keylessChat(messages, { maxTokens = 320, signal } = {}) {
        const s1 = mergeSignals(signal, 16000);
        try {
            const r = await fetch(KEYLESS_OPENAI_URL, {
                method: 'POST',
                signal: s1.signal,
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: 'openai', messages, max_tokens: maxTokens, temperature: 0.2 })
            });
            if (r.ok) {
                const ct = r.headers.get('content-type') || '';
                if (/json/i.test(ct)) {
                    const j = await r.json();
                    const txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || j.content || '';
                    if (txt) return txt;
                } else {
                    const txt = await r.text();
                    if (txt && txt.trim()) return txt;
                }
            }
        } catch (e) {
            if (signal && signal.aborted) throw e;
        } finally {
            s1.done();
        }
        // Fallback to plain text POST endpoint
        const s2 = mergeSignals(signal, 14000);
        try {
            const r2 = await fetch(KEYLESS_TEXT_URL, {
                method: 'POST',
                signal: s2.signal,
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages, model: 'openai', jsonMode: false })
            });
            if (!r2.ok) throw Object.assign(new Error(`Free online AI is unavailable (${r2.status}). Add your own key in Settings.`), { code: 'HTTP' });
            return await r2.text();
        } finally {
            s2.done();
        }
    }

    const PROVIDERS = {
        proxy: {
            id: 'proxy',
            name: 'Free Online AI (no API key)',
            host: () => { try { return proxyUrl() ? new URL(proxyUrl()).host : 'text.pollinations.ai'; } catch { return 'text.pollinations.ai'; } },
            limits: 'Works straight up with no API key needed. Sends only a short text excerpt (never full files or pictures). Falls back to built-in AI if offline.',
            keyless: true,
            configured: () => true,
            async chat(messages, { maxTokens = 400, signal, task } = {}) {
                if (proxyUrl()) {
                    const s = mergeSignals(signal, 16000);
                    try {
                        const r = await fetch(proxyUrl() + '/v1/chat/completions', { method: 'POST', signal: s.signal, credentials: 'omit', referrerPolicy: 'no-referrer', headers: { 'content-type': 'application/json', 'x-fs-task': task || 'chat' }, body: JSON.stringify({ messages, max_tokens: maxTokens, temperature: 0.2 }) });
                        if (r.status === 429) throw Object.assign(new Error('The free shared quota is used up for now. Falling back to built-in AI.'), { code: 'RATE' });
                        if (!r.ok) throw Object.assign(new Error(`The AI server answered with an error (${r.status}).`), { code: 'HTTP' });
                        const j = await r.json(); return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
                    } finally { s.done(); }
                }
                return keylessChat(messages, { maxTokens, signal });
            },
            async health() {
                if (navigator.onLine === false) return { ok: false, why: 'Offline' };
                if (!proxyUrl()) return { ok: true, keyless: true };
                const c = new AbortController(), t = setTimeout(() => c.abort(), 6000);
                try { const r = await fetch(proxyUrl() + '/health', { signal: c.signal, credentials: 'omit' }); if (!r.ok) return { ok: false, why: 'Server error ' + r.status }; return Object.assign({ ok: true }, await r.json().catch(() => ({}))); } catch { return { ok: false, why: 'Not reachable' }; } finally { clearTimeout(t); }
            }
        },
        own: {
            id: 'own', name: 'My own Anthropic key', host: () => 'api.anthropic.com', keyless: false,
            limits: 'Uses your own key and your own account limits. Billed to you.',
            configured: () => !!(window.FSCloud && FSCloud.config().enabled && (FSCloud.config().key || FSCloud.config().endpoint)),
            async chat(messages, o) { return FSCloud.chatText(messages, o); },
            async health() { return { ok: !!navigator.onLine, why: navigator.onLine ? '' : 'Offline' }; }
        }
    };
    let healthCache = { t: 0, v: null };
    async function onlineHealth() { const p = PROVIDERS[cfg.provider]; if (!p || !p.configured()) return { ok: false, why: 'Not set up' }; if (Date.now() - healthCache.t < 60000 && healthCache.v) return healthCache.v; const v = await p.health(); healthCache = { t: Date.now(), v }; return v; }

    // ================================================================= routing + active engine info
    const online = () => navigator.onLine !== false;
    const consentKey = () => cfg.provider;
    const hasConsent = () => (cfg.provider === 'proxy' && !proxyUrl()) || !!cfg.consent[consentKey()] || sessionOK.has(consentKey());
    async function askCloud(what, sessionOnly) {
        const p = PROVIDERS[cfg.provider];
        if (p && p.keyless && !proxyUrl()) return true;
        const ok = await window.askConfirm(`Send to ${p.name}?`, `${what}\n\nIt will be sent to ${p.host() || 'the provider'}. ${p.limits}\n\nChoose Offline AI in Settings to keep everything on this device.`, 'Send once', true);
        if (!ok) return false;
        if (sessionOnly) sessionOK.add(consentKey()); else { cfg.consent[consentKey()] = Date.now(); save(); emit('consent'); }
        return true;
    }

    // Returns what engine will ACTUALLY execute right now:
    // - online mode: Online AI when online, Built-in AI when offline
    // - local mode: Offline AI + model label when downloaded; if not downloaded -> Online AI (keyless) when online, Built-in AI when offline
    // - off mode: Built-in AI on-device
    async function activeEngineInfo() {
        const i = H.info || await H.detect();
        const isOnline = online();
        const chosen = Local.chosen(i);
        const localReady = i.webgpu && !!chosen && (Local.state === 'ready' || Local.state === 'loading' || (await Local.cached()));
        if (cfg.mode === 'online') {
            const p = PROVIDERS[cfg.provider] || PROVIDERS.proxy;
            if (isOnline && p.configured()) {
                return { kind: 'online', label: 'Online AI', model: cfg.provider === 'own' ? 'Anthropic' : (proxyUrl() ? 'Custom proxy' : 'Keyless'), detail: p.name };
            }
            return { kind: 'builtin', label: 'Built-in AI', model: 'On-device', detail: !isOnline ? 'Offline · built-in logic' : 'Built-in logic' };
        }
        if (cfg.mode === 'local') {
            if (localReady) {
                return { kind: 'local', label: 'Offline AI', model: Local.modelLabel() || chosen.label, detail: `${Local.modelLabel() || chosen.label} · on-device` };
            }
            if (isOnline) {
                return { kind: 'builtin', label: 'Built-in AI', model: 'On-device', detail: 'Offline model not downloaded' };
            }
            return { kind: 'builtin', label: 'Built-in AI', model: 'On-device', detail: 'Offline · built-in logic' };
        }
        return { kind: 'builtin', label: 'Built-in AI', model: 'On-device', detail: 'On-device smart logic' };
    }

    async function route(what, { allowAsk = true } = {}) {
        if (cfg.mode === 'off') return { engine: 'none', why: 'AI is off.' };
        const i = await H.detect();
        const localOk = i.webgpu && !!Local.chosen(i);
        const p = PROVIDERS[cfg.provider] || PROVIDERS.proxy;
        const onlineOk = p.configured() && online() && !(i.saveData);
        const useOnline = async (sessionOnly, forceKeyless) => {
            if (!online()) return { engine: 'none', why: 'Offline.' };
            if (forceKeyless) return { engine: 'online', provider: 'proxy' };
            if (!onlineOk) return { engine: 'none', why: 'Online AI is unavailable.' };
            if (!hasConsent()) { if (!allowAsk || !(await askCloud(what, sessionOnly))) return { engine: 'none', why: 'Cloud use was not approved.' }; }
            return { engine: 'online', provider: cfg.provider };
        };
        if (cfg.mode === 'local') {
            if (localOk && (Local.state === 'ready' || Local.state === 'loading' || (await Local.cached()))) {
                return { engine: 'local', model: Local.modelLabel() || (Local.chosen(i) && Local.chosen(i).label) || '' };
            }
            // Offline mode never sends text online.
            return { engine: 'none', why: 'Using built-in on-device AI.' };
        }
        if (cfg.mode === 'online') return useOnline(false, false);
        return { engine: 'none', why: 'Using built-in on-device AI.' };
    }

    async function chat(messages, { what = 'A short text excerpt from your document', maxTokens = 400, signal, task } = {}) {
        const r = await route(what); if (r.engine === 'none') throw Object.assign(new Error(r.why), { code: 'NOROUTE' });
        try {
            const prov = PROVIDERS[r.provider || cfg.provider] || PROVIDERS.proxy;
            const text = r.engine === 'local' ? await Local.chat(messages, { maxTokens, signal }) : await prov.chat(messages, { maxTokens, signal, task });
            return { text, engine: r.engine, model: r.model || (r.engine === 'online' ? (prov.id === 'own' ? 'Anthropic' : 'Keyless') : '') };
        } catch (e) {
            if (e && (e.cancelled || e.name === 'AbortError')) throw Object.assign(new Error('Cancelled'), { cancelled: true });
            throw e;
        }
    }
    const parseJson = t => { const s = String(t || '').replace(/```(?:json)?/gi, ''), a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a < 0 || b <= a) return null; try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; } };
    const safeName = s => String(s || '').normalize('NFC').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[\s_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 70);

    const lineNames = t => String(t || '').split('\n').map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/["'`*]/g, '').trim()).filter(l => l && l.length <= 80 && !/[:{}]$|^(here|sure|file ?names?)\b/i.test(l));
    function chunks(text, size = 700) { const out = [], paras = String(text || '').split(/\n{2,}|(?<=[.!?])\s{2,}/); let cur = ''; for (const p of paras) { if ((cur + p).length > size && cur) { out.push(cur.trim()); cur = ''; } cur += p + '\n'; } if (cur.trim()) out.push(cur.trim()); return out; }
    function retrieve(text, query, k = 3) {
        const cs = chunks(text); if (cs.length <= k) return cs;
        const q = new Set((String(query).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []));
        const scored = cs.map((c, i) => { const w = c.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []; let s = 0; for (const x of w) if (q.has(x)) s++; return { c, i, s: s / Math.sqrt(w.length + 1) + (i === 0 ? 0.3 : 0) }; });
        return scored.sort((a, b) => b.s - a.s).slice(0, k).sort((a, b) => a.i - b.i).map(x => x.c);
    }

    // ---- naming (returns 3-4 clean content-understood presets)
    async function suggestNames({ text, filename, ext, category, pages, signal }) {
        const excerpt = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2400);
        if (excerpt.length < 20) throw Object.assign(new Error('Not enough text to name this.'), { code: 'EMPTY' });
        const system = 'You read document content and suggest clean, accurate file name presets. Reply with ONLY JSON: {"category":"<2-3 word type>","confidence":<0-1>,"why":"<short phrase>","names":["<n1>","<n2>","<n3>","<n4>"]}. ' +
            'Rules: 4 distinct, meaningful presets ordered best-first; 2-6 words joined by underscores in Title_Case, no file extension; include a date/year or subject/topic ONLY if present in the text; match the document language; never invent facts.';
        const msgs = [];
        const hints = (await Learn.styleHints()), routed = await route('x', { allowAsk: false }), local = routed.engine === 'local';
        let user = `Current file name: ${filename || '(none)'}\nType: ${ext || '?'}\nCategory: ${category || '?'}${pages ? `\nPages scanned: ${pages}` : ''}\n`;
        if (local && hints.length) user += `This person's usual naming style (examples): ${hints.join(', ')}\n`;
        user += `\nDocument content:\n"""\n${excerpt}\n"""`;
        msgs.push({ role: 'system', content: local ? 'You name files. Reply with 4 short file names for the document, one per line, 2 to 6 words joined by underscores. Use only facts from the document. No other text.' : system }, { role: 'user', content: user });
        const r = await chat(msgs, { what: 'A short text excerpt from your document.', maxTokens: 260, signal, task: 'name' });
        const o = parseJson(r.text) || { names: lineNames(r.text) }; if (!Array.isArray(o.names)) throw new Error('The answer could not be understood.');
        let names = [...new Set(o.names.map(safeName).filter(n => n.length >= 3))].slice(0, 4);
        if (!names.length) throw new Error('No usable name came back.');
        names = await Learn.adjust(names, category);
        return { names, category: String(o.category || '').slice(0, 40), confidence: Math.max(0, Math.min(1, +o.confidence || 0.8)), why: String(o.why || '').slice(0, 140), engine: r.engine, model: r.model || '' };
    }

    // ---- assistant
    const TOOLS = 'Tools you may propose (the person must approve each): {"tool":"rename","arg":"<file name without extension>"}, {"tool":"text_mode","arg":"off|search|vector"}, {"tool":"page","arg":"a4|a3|a5|letter|fit"}, {"tool":"orientation","arg":"p|l|auto"}.';
    async function ask(question, ctx, { signal, history = [] } = {}) {
        const body = ctx && ctx.text ? retrieve(ctx.text, question).join('\n---\n') : '';
        const system = `You are the assistant inside FileStudio, a private file converter. Answer briefly and only from the DOCUMENT below; if it is not there, say you cannot tell. Never invent names, dates or numbers. ${TOOLS} ` +
            'Reply with ONLY JSON: {"reply":"<plain answer, 1-4 sentences>","actions":[<zero or more tools>]}. Explain briefly WHY when you recommend something.';
        const msgs = [{ role: 'system', content: system }, ...history.slice(-4), { role: 'user', content: `DOCUMENT (${ctx && ctx.category || 'unknown type'}; ${ctx && ctx.pages || '?'} page(s); file: ${ctx && ctx.filename || '?'}):\n"""\n${body.slice(0, 2400)}\n"""\n\nQuestion: ${question}` }];
        const r = await chat(msgs, { what: 'Your question and the passages of the document most relevant to it.', maxTokens: 320, signal, task: 'ask' });
        const o = parseJson(r.text);
        if (!o) return { reply: r.text.trim().slice(0, 600), actions: [], engine: r.engine, model: r.model || '' };
        const ok = new Set(['rename', 'text_mode', 'page', 'orientation']);
        return { reply: String(o.reply || '').slice(0, 700), actions: (Array.isArray(o.actions) ? o.actions : []).filter(a => a && ok.has(a.tool)).slice(0, 3).map(a => ({ tool: a.tool, arg: a.tool === 'rename' ? safeName(a.arg) : String(a.arg || '').slice(0, 20) })), engine: r.engine, model: r.model || '' };
    }

    function status() {
        const mode = cfg.mode; let active = 'Off', detail = '';
        if (mode === 'local') {
            active = 'Offline AI';
            const lbl = Local.modelLabel();
            detail = Local.state === 'ready' ? `${lbl || 'Model'} ready · runs on this device` : Local.state === 'loading' ? 'Loading model…' : (online() ? 'Not downloaded · uses keyless Online AI while online' : 'Not downloaded · uses built-in AI offline');
        }
        else if (mode === 'online') {
            const p = PROVIDERS[cfg.provider];
            active = 'Online AI';
            detail = !online() ? 'Offline · using built-in AI' : (cfg.provider === 'proxy' && !proxyUrl() ? 'Free keyless AI · ready' : p.name);
        }
        return { mode, active, detail };
    }

    window.FSAI = {
        config: () => Object.assign({}, cfg), get: k => cfg[k], set(k, v) { cfg[k] = v; save(); if (k === 'mode' || k === 'provider') healthCache = { t: 0, v: null }; if (k === 'mode' && v === 'off') Local.unload(); emit(k); }, onChange: f => { subs.add(f); return () => subs.delete(f); },
        hardware: H, MODELS, modelId, recommend, Local, PROVIDERS, onlineHealth, activeEngineInfo, route, chat, suggestNames, ask, retrieve, status, Learn,
        revokeConsent(id) { delete cfg.consent[id || cfg.provider]; sessionOK.delete(id || cfg.provider); save(); emit('consent'); },
        hasConsent, enabled: () => cfg.mode !== 'off', safeName, parseJson,
        async clearAll() { await Local.deleteCache(); await DB.clear(); cfg = Object.assign({}, DEF); save(); emit('*'); }
    };
    window.addEventListener('online', () => emit('net')); window.addEventListener('offline', () => emit('net'));
    document.addEventListener('visibilitychange', () => { if (document.hidden && Local.state === 'ready' && H.info && H.info.mobile) Local.unload(); });
})();
