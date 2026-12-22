'use strict';
// FSAIUI: the AI section of Settings and the "Ask FileStudio AI" sheet. Reuses the Settings look so it feels like one app.
(() => {
    const $ = id => document.getElementById(id);
    const h = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
    const fmtGB = mb => mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
    const PROFILE_TXT = { low: 'Low-end', mid: 'Mid-range', high: 'High-end' };
    const MODE_INFO = {
        off: 'AI is off. Every FileStudio tool works exactly as before, fully offline.',
        local: 'Runs a language model inside this browser. Private: nothing leaves your device. Needs a one-time model download, then works offline.',
        online: 'Sends only the text needed (a short excerpt or the relevant passages) to the provider you pick, after you approve. Needs internet.',
        auto: 'Uses the local model when it is ready. If not, it asks you before using the cloud. Never uploads without a yes.'
    };

    // ============================================================ Settings section: Online AI | Offline AI
    const kindOf = m => m === 'online' ? 'online' : m === 'local' ? 'offline' : 'off';
    const lastKind = () => { try { return localStorage.getItem('fs-ai-last') === 'online' ? 'online' : 'offline'; } catch { return 'offline'; } };
    const svgi = d => `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const I_CLOUD = '<path d="M18 10a6 6 0 0 0-11.7-1.5A4.5 4.5 0 0 0 7 18h11a4 4 0 0 0 0-8z"/>';
    const I_DEVICE = '<rect x="6" y="2.5" width="12" height="19" rx="3"/><path d="M10 18.5h4"/>';

    function renderSettings(root) {
        const K = FSSettings.kit, A = window.FSAI;
        root.textContent = '';
        if (!A) { root.append(K.note('AI is loading…')); setTimeout(() => window.FSAI && renderSettings(root), 600); return; }
        if (A.get('mode') === 'auto') A.set('mode', 'local');          // Auto was folded into the two options below
        const cfg = A.config(), kind = kindOf(cfg.mode), again = () => renderSettings(root);

        // master switch
        const master = h('div', 'set-group-card');
        master.append(K.toggleRow('Use FileStudio AI', 'Smarter names, answers about your file and format tips. Off keeps everything exactly as before.', () => A.get('mode') !== 'off', v => {
            const k = lastKind(); A.set('mode', v ? (k === 'online' ? 'online' : 'local') : 'off'); if (v) try { localStorage.setItem('fs-ai-last', k); } catch {} again();
        }));
        root.append(master);
        if (kind === 'off') { root.append(K.note('AI is off. Every FileStudio tool works exactly as before, fully offline.', 'soft')); personalization(); return; }

        // the two engines
        const engines = h('div', 'ai-engines'); engines.setAttribute('role', 'radiogroup'); engines.setAttribute('aria-label', 'AI engine');
        const proxyOk = A.PROVIDERS.proxy.configured(), ownOk = A.PROVIDERS.own.configured(), onlineReady = proxyOk || ownOk;
        const hwi = A.hardware.info, localCap = !!(hwi && hwi.webgpu);
        const eng = (id, icon, title, sub, badge, badgeKind, mode) => {
            const b = h('button', 'ai-engine ' + id); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(kind === id));
            const ic = h('span', 'ai-engine-ic'); ic.innerHTML = svgi(icon);
            const t = h('span', 'ai-engine-tx'); t.append(h('strong', '', title), h('small', '', sub));
            b.append(ic, t, h('span', 'set-badge ' + badgeKind, badge));
            b.onclick = () => { A.set('mode', mode); try { localStorage.setItem('fs-ai-last', id); } catch {} FSSettings.haptic(8); again(); };
            return b;
        };
        engines.append(
            eng('online', I_CLOUD, 'Online AI', 'Fast and capable · needs internet', onlineReady ? (navigator.onLine ? 'Available' : 'Offline') : 'Not set up', onlineReady && navigator.onLine ? 'ok' : '', 'online'),
            eng('offline', I_DEVICE, 'Offline AI', 'Private · runs on this device', !hwi ? '…' : localCap ? (A.Local.state === 'ready' ? 'Ready' : 'Download') : 'Not supported', localCap ? (A.Local.state === 'ready' ? 'ok' : '') : 'bad', 'local')
        );
        root.append(engines);
        if (!hwi) A.hardware.detect().then(() => { if (document.body.contains(root)) again(); });

        const panel = h('div', 'ai-panel ' + kind); root.append(panel);
        const st = A.status();
        const banner = h('div', 'ai-banner on ' + kind);
        banner.append(h('span', 'ai-dot'), (() => { const t = h('div', 'ai-banner-tx'); t.append(h('strong', '', kind === 'online' ? 'Online AI is on' : 'Offline AI is on'), h('small', '', st.detail || '')); return t; })());
        panel.append(banner);

        if (kind === 'online') onlinePanel(panel, K, A, cfg, proxyOk, again); else offlinePanel(panel, K, A, cfg, again);
        personalization();

        function personalization() {
            const pe = h('div', 'ai-card'); root.append(pe); pe.append(h('div', 'ai-card-top')); pe.firstChild.append(h('strong', '', 'Personalization'));
            pe.append(K.toggleRow('Learn from my corrections', 'Remembers your naming choices on this device. Never sent online, in either mode.', () => A.get('personalize'), v => { A.set('personalize', v); FSSettings.set('learn', v); }));
            pe.append(K.note('This is personalization, not training a large AI model: a short list of your corrections plus a tiny built-in classifier that adjusts a few weights.', 'soft'));
            const list = h('div', 'ai-list'); pe.append(list);
            A.Learn.list().then(rows => {
                if (!rows.length) { list.append(K.note('No corrections saved yet. Edit a suggested name and it appears here.', 'soft')); return; }
                rows.slice(0, 5).forEach(r => { const row = h('div', 'ai-corr'); const t = h('div'); t.append(h('small', '', r.suggested.replace(/_/g, ' ') + ' →'), h('b', '', r.final)); const x = h('button', 'set-btn danger', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Forget this correction'); x.onclick = async () => { await A.Learn.remove(r.id); again(); }; row.append(t, x); list.append(row); });
                if (rows.length > 5) list.append(K.note(`+ ${rows.length - 5} more`, 'soft'));
            });
            pe.append(K.actionRow('Reset personalization', 'Deletes saved corrections and resets the built-in classifier.', 'Reset', async () => { if (!(await window.askConfirm('Reset personalization?', 'All saved corrections and learned naming habits are deleted from this device.', 'Reset'))) return; await A.Learn.clear(); if (window.SmartAssist) SmartAssist.resetLearning(); FSSettings.toast('Personalization reset'); again(); }, true));
            root.append(K.actionRow('Clear all AI data', 'Downloaded models, AI settings, approvals and corrections.', 'Clear', async () => { if (!(await window.askConfirm('Clear all AI data?', 'Downloaded models, AI settings, cloud approvals and saved corrections are removed from this device.', 'Clear'))) return; await A.clearAll(); FSSettings.toast('AI data cleared'); again(); }, true));
        }
    }

    function onlinePanel(panel, K, A, cfg, proxyOk, again) {
        panel.append(K.note('Works straight up with no API key required. Sends only a short text excerpt (never pictures). Falls back to built-in AI when offline.', 'soft'));
        panel.append(K.segRow('Provider', [['proxy', 'Free Online AI'], ['own', 'My own key']], () => A.get('provider'), v => { A.set('provider', v); again(); }));
        const p = A.PROVIDERS[cfg.provider];
        panel.append(K.note(p.limits, 'soft'));
        if (cfg.provider === 'proxy') {
            const hb = K.infoRow('Service status', p.host(), navigator.onLine ? 'Ready (no key)' : 'Offline', navigator.onLine ? 'ok' : '');
            panel.append(hb);
            if (cfg.proxyUrl) {
                A.onlineHealth().then(v => { hb.badge.textContent = v.ok ? 'Available' : (v.why || 'Unavailable'); hb.badge.className = 'set-badge ' + (v.ok ? 'ok' : 'bad'); });
            }
            const adv = h('details', 'set-adv'); adv.append(h('summary', '', 'Advanced: custom server URL'));
            const f = h('label', 'set-field'); f.append(h('span', '', 'Custom OpenAI-compatible proxy URL (optional)'));
            const inp = h('input', 'set-input'); inp.type = 'url'; inp.placeholder = 'https://…workers.dev'; inp.value = cfg.proxyUrl || ''; inp.onchange = () => { A.set('proxyUrl', inp.value.trim()); again(); };
            f.append(inp); adv.append(f); panel.append(adv);
            panel.append(K.note('Reading photos and handwriting uses the on-device text reader in this mode. For cloud text reading, choose "My own key".', 'soft'));
        } else {
            const box = h('div', 'ai-own'); panel.append(box); K.renderOwnKey(box);
            const given = cfg.consent.own;
            panel.append(K.infoRow('Your approval', given ? `Approved ${new Date(given).toLocaleDateString()}` : 'You are asked before anything is sent.', given ? 'Approved' : 'Not yet', given ? 'ok' : ''));
            if (given) panel.append(K.actionRow('Revoke approval', 'You will be asked again next time.', 'Revoke', async () => { A.revokeConsent('own'); again(); }));
        }
    }

    function offlinePanel(panel, K, A, cfg, again) {
        panel.append(K.note('Runs a language model inside this browser. Nothing leaves your device. One download, then it works without internet.', 'soft'));
        const hw = h('div', 'ai-card'); panel.append(hw);
        (async () => {
            const i = await A.hardware.detect(), prof = A.hardware.profile(i), auto = A.hardware.auto(i);
            hw.textContent = '';
            const top = h('div', 'ai-card-top'); top.append(h('strong', '', 'This device'), h('span', 'set-badge ' + (prof === 'low' ? '' : 'ok'), PROFILE_TXT[prof] + (cfg.profile === 'auto' ? ' (auto)' : ' (you set)'))); hw.append(top);
            const rows = [
                ['WebGPU', i.webgpu ? 'Yes' + (i.f16 ? ', fast 16-bit' : '') : 'No: local language models cannot run'],
                ['Memory', i.memGB ? `about ${i.memGB}${i.memGB >= 8 ? '+' : ''} GB (browser estimate)` : 'not reported by this browser'],
                ['Processor', `${i.cores} core${i.cores === 1 ? '' : 's'} · speed test ${i.cpuMs} ms`],
                ['Free storage', i.quotaMB ? fmtGB(Math.max(0, i.quotaMB - i.usageMB)) : 'unknown']
            ];
            if (A.Local.tps) rows.push(['Measured speed', `${A.Local.tps} tokens/second`]);
            rows.forEach(([a, b]) => { const r = h('div', 'ai-kv'); r.append(h('span', '', a), h('b', '', b)); hw.append(r); });
            hw.append(K.segRow('Performance profile', [['auto', `Auto (${PROFILE_TXT[auto]})`], ['low', 'Low'], ['mid', 'Mid'], ['high', 'High']], () => A.get('profile'), v => { A.set('profile', v); again(); }));
            hw.append(K.note('Browsers hide the exact chip and free memory, so this is a cautious estimate that real speed corrects.', 'soft'));
            if (A.Local.tps && A.Local.tps < 3) hw.append(K.note('The model runs slowly here. A smaller model, or Online AI, will feel better.', 'soft'));
            renderModels(i);
        })();
        const lm = h('div', 'ai-card'); panel.append(lm);
        function renderModels(i) {
            lm.textContent = ''; lm.append(h('div', 'ai-card-top')); lm.firstChild.append(h('strong', '', 'Offline models'));
            if (!i.webgpu) { lm.append(K.note('This browser has no WebGPU, so on-device language models cannot run. Switch to Online AI, or use a newer Chrome on a recent phone. The built-in tools and name rules still work.')); return; }
            const rec = A.recommend(i), cur = A.Local, rank = { low: 0, mid: 1, high: 2 }, prof = A.hardware.profile(i);
            A.MODELS.forEach(m => {
                const id = A.modelId(m, i.f16), active = cur.modelId === id && cur.state === 'ready', loading = cur.state === 'loading' && cfg.localModel === m.key;
                const row = h('div', 'ai-model' + (active ? ' active' : ''));
                const tx = h('div', 'ai-model-tx'); tx.append(h('strong', '', m.label), h('small', '', `${m.dl} download · ${fmtGB(i.f16 ? m.vram.f16 : m.vram.f32)} GPU memory · ${m.note}`));
                const tags = h('div', 'ai-tags');
                if (rec && rec.key === m.key) tags.append(h('span', 'set-badge ok', 'Recommended'));
                else if (rank[m.min] > rank[prof]) tags.append(h('span', 'set-badge bad', 'Heavy for this device'));
                if (active) tags.append(h('span', 'set-badge ok', 'Ready'));
                tx.append(tags); row.append(tx);
                const b = h('button', 'set-btn', active ? 'Unload' : loading ? 'Loading…' : 'Download'); b.type = 'button'; b.disabled = loading;
                b.onclick = async () => {
                    if (active) { await cur.unload(); again(); return; }
                    const ok = await window.askConfirm(`Download ${m.label}?`, `${m.dl}, stored on this device so it works offline afterwards. Use Wi-Fi if you can. It needs about ${fmtGB(i.f16 ? m.vram.f16 : m.vram.f32)} of GPU memory while running.${rank[m.min] > rank[prof] ? '\n\nThis is heavy for your device profile and may be slow or close the page.' : ''}`, 'Download', false);
                    if (!ok) return;
                    A.set('localModel', m.key); A.set('mode', 'local');
                    try { await cur.load(m); FSSettings.toast('Offline AI is ready'); } catch (e) { FSSettings.toast(String(e.message || e).slice(0, 90), true); }
                    again();
                };
                row.append(b); lm.append(row);
            });
            if (cur.state === 'loading') { const p = h('div', 'ai-prog'); const bar = h('i'); bar.style.width = Math.round(cur.progress * 100) + '%'; p.append(bar); lm.append(p, h('small', 'ai-prog-tx', cur.text)); }
            if (cur.state === 'error') lm.append(K.note('Could not load the model: ' + cur.error, 'soft'));
            lm.append(K.actionRow('Remove downloaded models', 'Frees the storage. You can download again any time.', 'Remove', async () => { await cur.deleteCache(); FSSettings.toast('Offline AI cache removed'); again(); }, true));
        }
        const unsub = A.onChange(k => { if (!document.body.contains(panel) || !FSSettings.isOpen()) { unsub(); return; } if (k === 'local' && A.hardware.info) renderModels(A.hardware.info); });
    }

    // ============================================================ Assistant sheet
    let modal, log, input, sendBtn, stopBtn, pill, ctl = null, history = [];
    function build() {
        modal = h('div', 'modal'); modal.id = 'ai-modal'; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', 'FileStudio AI');
        const box = h('div', 'modal-content modal-lg ai-box');
        const grab = h('div', 'grabber'); const head = h('div', 'modal-header'); const hd = h('div'); hd.append(h('h2', '', 'Ask FileStudio AI')); pill = h('p', 'ver'); hd.append(pill);
        const x = h('button', 'close-btn', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.onclick = close; head.append(hd, x);
        log = h('div', 'ai-log'); log.setAttribute('aria-live', 'polite');
        const chips = h('div', 'ai-chips');
        ['What is this document?', 'Suggest a professional filename', 'Which format is best for this?', 'Should I make it searchable?'].forEach(q => { const c = h('button', 'ai-chip', q); c.type = 'button'; c.onclick = () => send(q); chips.append(c); });
        const row = h('div', 'ai-input'); input = h('textarea'); input.rows = 1; input.placeholder = 'Ask about this document or a FileStudio tool…'; input.setAttribute('aria-label', 'Your question');
        input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = Math.min(120, input.scrollHeight) + 'px'; });
        input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
        sendBtn = h('button', 'ai-send', 'Send'); sendBtn.type = 'button'; sendBtn.onclick = () => send();
        stopBtn = h('button', 'ai-send stop', 'Stop'); stopBtn.type = 'button'; stopBtn.hidden = true; stopBtn.onclick = () => ctl && ctl.abort();
        row.append(input, sendBtn, stopBtn);
        box.append(grab, head, log, chips, row); modal.append(box);
        const c = $('confirm-modal'); if (c) c.before(modal); else document.body.append(modal);
        modal.addEventListener('click', e => { if (e.target === modal) close(); });
    }
    const bubble = (cls, txt) => { const b = h('div', 'ai-msg ' + cls); b.textContent = txt; log.append(b); log.scrollTop = log.scrollHeight; return b; };
    function context() { const r = window.FSApp && FSApp.smart(); if (!r) return null; return { text: r.textFull || r.textSample || '', category: r.category, filename: r.fileName, pages: r.pagesRead || r.totalPages }; }
    function statusLine() { const s = FSAI.status(); pill.textContent = s.mode === 'off' ? 'Built-in AI · On-device' : s.mode === 'local' ? `Offline AI · ${s.detail}` : `Online AI · ${s.detail}`; modal && modal.setAttribute('data-engine', s.mode); }
    async function send(q) {
        q = (q || input.value).trim(); if (!q || ctl) return;
        const A = FSAI;
        if (A.get('mode') === 'off') { bubble('bot', 'AI is switched off. Pick how it should work and I can answer questions about this file.'); const b = h('button', 'ai-act', 'Choose AI mode'); b.onclick = () => { close(); onboard(); }; log.lastChild.append(b); return; }
        const ctx = context();
        if (!ctx || !ctx.text) { bubble('bot', 'Add a file first and let FileStudio read it. I answer from the document, not from guesses.'); return; }
        input.value = ''; input.style.height = 'auto'; bubble('me', q);
        const wait = bubble('bot wait', 'Thinking…'); ctl = new AbortController(); sendBtn.hidden = true; stopBtn.hidden = false;
        try {
            const r = await A.ask(q, ctx, { signal: ctl.signal, history });
            wait.className = 'ai-msg bot'; wait.textContent = r.reply || 'I could not tell from this document.';
            history.push({ role: 'user', content: q }, { role: 'assistant', content: r.reply });
            const tag = h('small', 'ai-eng', r.engine === 'local' ? 'Answered on this device' : 'Answered by ' + A.PROVIDERS[A.get('provider')].name); wait.append(tag);
            (r.actions || []).forEach(a => {
                const label = { rename: `Use name “${a.arg}”`, text_mode: `Text in PDF: ${ { off: 'picture only', search: 'searchable', vector: 'typed pages' }[a.arg] || a.arg }`, page: `Page size: ${a.arg.toUpperCase()}`, orientation: `Orientation: ${ { p: 'portrait', l: 'landscape', auto: 'auto' }[a.arg] || a.arg }` }[a.tool];
                const b = h('button', 'ai-act', label); b.type = 'button';
                b.onclick = () => { if (window.FSApp && FSApp.apply(a)) { b.textContent = '✓ Applied'; b.disabled = true; } };
                wait.append(b);
            });
        } catch (e) { wait.className = 'ai-msg bot err'; wait.textContent = e.cancelled ? 'Stopped.' : (e.message || 'Something went wrong.'); }
        finally { ctl = null; sendBtn.hidden = false; stopBtn.hidden = true; statusLine(); log.scrollTop = log.scrollHeight; }
    }
    function open() {
        if (!modal) build(); history = []; log.textContent = ''; statusLine();
        const c = context();
        bubble('bot', c && c.text ? `I can see ${c.filename || 'your file'}${c.category ? ' (looks like: ' + c.category + ')' : ''}. I only use passages from it, and I never change anything unless you tap a button.` : 'Add a file and let FileStudio read it, then ask me about it.');
        window.showModal(modal);
    }
    function close() { if (modal) window.hideModal(modal); }

    // ============================================================ First-use chooser: Online or Offline
    let ob;
    async function onboard() {
        const A = window.FSAI; if (!A) return;
        const i = await A.hardware.detect(), rec = A.recommend(i), proxyOk = A.PROVIDERS.proxy.configured(), ownOk = A.PROVIDERS.own.configured();
        if (!ob) { ob = h('div', 'modal'); ob.id = 'ai-onboard'; ob.setAttribute('role', 'dialog'); ob.setAttribute('aria-modal', 'true'); ob.setAttribute('aria-label', 'Choose how AI works'); ob.addEventListener('click', e => { if (e.target === ob) closeOb(); }); }
        ob.textContent = '';
        const box = h('div', 'modal-content ai-ob'); const grab = h('div', 'grabber');
        const head = h('div', 'ai-ob-head'); head.append(h('div', 'ai-ob-ic', '✦'), h('h2', '', 'How should AI work?'), h('p', '', 'AI names files from what is inside them, answers questions about them and suggests the best format. It is optional and you can switch any time.'));
        const opt = (cls, icon, title, tag, body, status, ok, onPick) => {
            const b = h('button', 'ai-opt ' + cls + (ok ? '' : ' off')); b.type = 'button'; b.disabled = !ok;
            const ic = h('span', 'ai-engine-ic'); ic.innerHTML = svgi(icon);
            const t = h('div', 'ai-opt-top'); t.append(ic, h('strong', '', title), h('span', 'set-badge ' + (ok ? 'ok' : ''), tag));
            b.append(t, h('p', '', body), h('small', ok ? 'ai-opt-ok' : 'ai-opt-no', status)); b.onclick = onPick; return b;
        };
        const localOk = !!(i.webgpu && rec);
        const offline = opt('offline', I_DEVICE, 'Offline AI', 'Most private', 'Runs inside this browser. Nothing leaves your device. Works without internet after a one-time download.',
            localOk ? `Recommended for this device: ${rec.label} (${rec.dl})` : (i.webgpu ? 'Your device profile is Low-end, so no model is suggested. You can still pick one in Settings.' : 'Not available: this browser has no WebGPU.'), localOk, async () => {
                const ok = await window.askConfirm(`Download ${rec.label}?`, `${rec.dl}, stored on this device so it works offline afterwards. Use Wi-Fi if you can.`, 'Download', false);
                if (!ok) return; A.set('localModel', rec.key); A.set('mode', 'local'); try { localStorage.setItem('fs-ai-last', 'offline'); } catch {}
                closeOb(); FSSettings.toast('Downloading… follow progress in Settings → FileStudio AI');
                A.Local.load(rec).then(() => FSSettings.toast('Offline AI is ready'), e => FSSettings.toast(String(e.message || e).slice(0, 90), true));
            });
        const onlineOk = proxyOk || ownOk;
        const online = opt('online', I_CLOUD, 'Online AI', 'No API key', 'Starts working straight up with no API key needed. Sends only a short text excerpt. Falls back to built-in AI offline.',
            navigator.onLine ? 'Ready now · Free keyless AI' : 'Offline right now (uses built-in AI until connected)', true, () => {
                A.set('provider', 'proxy'); A.set('mode', 'online'); try { localStorage.setItem('fs-ai-last', 'online'); } catch {} closeOb(); FSSettings.toast('Online AI enabled'); });
        const later = h('button', 'ai-ob-later', 'Not now'); later.type = 'button'; later.onclick = closeOb;
        box.append(grab, head, online, offline, later);
        if (!onlineOk) { const k = h('button', 'ai-ob-link', 'Set up Online AI with my own key'); k.type = 'button'; k.onclick = () => { closeOb(); FSSettings.open('ai'); }; box.insertBefore(k, later); }
        ob.append(box); const c = $('confirm-modal'); if (!ob.parentNode) { if (c) c.before(ob); else document.body.append(ob); }
        window.showModal(ob);
    }
    function closeOb() { if (ob) window.hideModal(ob); }

    window.FSAIUI = { renderSettings, open, close, onboard, isOpen: () => !!modal && modal.classList.contains('active') || !!(ob && ob.classList.contains('active')), closeAll() { close(); closeOb(); } };
})();
