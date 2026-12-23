'use strict';
// FSAIUI (FileStudio v6): Settings AI section (Master Toggle + Online API-key / Offline AI + Learned Knowledge)
// and the "Ask FileStudio AI" assistant sheet.
(() => {
    const $ = id => document.getElementById(id);
    const h = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
    const fmtGB = mb => mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
    const PROFILE_TXT = { low: 'Low-end', mid: 'Mid-range', high: 'High-end' };
    const kindOf = m => m === 'online' ? 'online' : m === 'local' ? 'offline' : 'off';
    const lastKind = () => { try { return localStorage.getItem('fs-ai-last') === 'online' ? 'online' : 'offline'; } catch { return 'offline'; } };
    const svgi = d => `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const I_CLOUD = '<path d="M18 10a6 6 0 0 0-11.7-1.5A4.5 4.5 0 0 0 7 18h11a4 4 0 0 0 0-8z"/>';
    const I_DEVICE = '<rect x="6" y="2.5" width="12" height="19" rx="3"/><path d="M10 18.5h4"/>';

    function renderSettings(root) {
        const K = FSSettings.kit, A = window.FSAI;
        root.textContent = '';
        if (!A) { root.append(K.note('AI is loading…')); setTimeout(() => window.FSAI && renderSettings(root), 600); return; }
        const cfg = A.config(), kind = kindOf(cfg.mode), again = () => renderSettings(root);

        // Master Kill-Switch
        const master = h('div', 'set-group-card');
        master.append(K.toggleRow(
            'Use FileStudio AI',
            'Enables OCR text reading, smart file naming, OCR editor, AI rendering, Ask AI and offline learning. Turning this off disables ALL AI completely.',
            () => A.enabled(),
            v => {
                const k = lastKind();
                A.set('mode', v ? (k === 'online' ? 'online' : 'local') : 'off');
                if (v) try { localStorage.setItem('fs-ai-last', k); } catch {}
                again();
            }
        ));
        root.append(master);

        // When Master Switch is OFF, hide ALL AI settings & features completely
        if (kind === 'off') {
            root.append(K.note('FileStudio AI is completely off. No online API calls, no offline OCR/renaming AI, no OCR editor, and no learning will run.', 'soft'));
            return;
        }

        // Engine Chooser: Online AI (API Key) vs Offline AI (On-Device)
        const engines = h('div', 'ai-engines'); engines.setAttribute('role', 'radiogroup'); engines.setAttribute('aria-label', 'AI engine');
        const hasKey = !!(window.FSCloud && FSCloud.keys().length);
        const hwi = A.hardware.info;
        const eng = (id, icon, title, sub, badge, badgeKind, mode) => {
            const b = h('button', 'ai-engine ' + id); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(kind === id));
            const ic = h('span', 'ai-engine-ic'); ic.innerHTML = svgi(icon);
            const t = h('span', 'ai-engine-tx'); t.append(h('strong', '', title), h('small', '', sub));
            b.append(ic, t, h('span', 'set-badge ' + badgeKind, badge));
            b.onclick = () => { A.set('mode', mode); try { localStorage.setItem('fs-ai-last', id); } catch {} FSSettings.haptic(8); again(); };
            return b;
        };
        engines.append(
            eng('online', I_CLOUD, 'Online AI', 'Your API key · Gemini, Groq or NVIDIA', hasKey ? (navigator.onLine ? 'Ready' : 'Offline') : 'Add key', hasKey && navigator.onLine ? 'ok' : '', 'online'),
            eng('offline', I_DEVICE, 'Offline AI', 'Private · on-device & learned from AI', 'Ready', 'ok', 'local')
        );
        root.append(engines);
        if (!hwi) A.hardware.detect().then(() => { if (document.body.contains(root)) again(); });

        const panel = h('div', 'ai-panel ' + kind); root.append(panel);
        const st = A.status();
        const banner = h('div', 'ai-banner on ' + kind);
        banner.append(h('span', 'ai-dot'), (() => {
            const t = h('div', 'ai-banner-tx');
            t.append(h('strong', '', kind === 'online' ? 'Online AI (API Key)' : 'Offline AI (On-Device)'), h('small', '', st.detail || ''));
            return t;
        })());
        panel.append(banner);

        if (kind === 'online') {
            onlinePanel(panel, K);
        } else {
            offlinePanel(panel, K, A, cfg, again);
        }

        // Quick-launch integrated OCR Editor
        root.append(K.actionRow('OCR Editing Menu', 'Inspect and edit recognized text blocks, layout, ruled paper and handwriting font.', 'Open', () => {
            FSSettings.close();
            if (window.FSOcrEditor) FSOcrEditor.open();
        }));

        // Offline AI Distillation / Learning Dashboard
        learningPanel(root, K, A, again);
    }

    function onlinePanel(panel, K) {
        panel.append(K.note('Uses your own API key directly from this device. Runs only after you add your files and tap Start Converting. Every online run also teaches Offline AI for later.', 'soft'));
        const box = h('div', 'ai-own');
        panel.append(box);
        K.renderOwnKey(box);
    }

    function offlinePanel(panel, K, A, cfg, again) {
        panel.append(K.note('Runs 100% on this device with zero internet. Uses on-device OCR, SmartRename/TinyML, and layout/vocabulary patterns learned whenever you use Online AI.', 'soft'));
        const hw = h('div', 'ai-card'); panel.append(hw);
        (async () => {
            const i = await A.hardware.detect(), prof = A.hardware.profile(i);
            hw.textContent = '';
            const top = h('div', 'ai-card-top'); top.append(h('strong', '', 'On-device hardware'), h('span', 'set-badge ' + (prof === 'low' ? '' : 'ok'), PROFILE_TXT[prof])); hw.append(top);
            const rows = [
                ['WebGPU (optional LLM)', i.webgpu ? 'Yes' + (i.f16 ? ', fast 16-bit' : '') : 'No (built-in Offline AI still works)'],
                ['Memory', i.memGB ? `about ${i.memGB}${i.memGB >= 8 ? '+' : ''} GB` : 'Not reported'],
                ['Processor', `${i.cores} core${i.cores === 1 ? '' : 's'}`],
                ['Free storage', i.quotaMB ? fmtGB(Math.max(0, i.quotaMB - i.usageMB)) : 'Unknown']
            ];
            rows.forEach(([a, b]) => { const r = h('div', 'ai-kv'); r.append(h('span', '', a), h('b', '', b)); hw.append(r); });
            renderModels(i);
        })();

        const lm = h('div', 'ai-card'); panel.append(lm);
        function renderModels(i) {
            lm.textContent = ''; lm.append(h('div', 'ai-card-top')); lm.firstChild.append(h('strong', '', 'Optional local language model'));
            if (!i.webgpu) {
                lm.append(K.note('This browser has no WebGPU. FileStudio Offline AI still runs OCR, learned renaming, learned rendering and document Q&A on-device.', 'soft'));
                return;
            }
            const cur = A.Local;
            A.MODELS.forEach(m => {
                const id = A.modelId(m, i.f16), active = cur.modelId === id && cur.state === 'ready', loading = cur.state === 'loading' && cfg.localModel === m.key;
                const row = h('div', 'ai-model' + (active ? ' active' : ''));
                const tx = h('div', 'ai-model-tx'); tx.append(h('strong', '', m.label), h('small', '', `${m.dl} download · ${fmtGB(i.f16 ? m.vram.f16 : m.vram.f32)} GPU memory · ${m.note}`));
                const tags = h('div', 'ai-tags');
                if (active) tags.append(h('span', 'set-badge ok', 'Ready'));
                tx.append(tags); row.append(tx);
                const b = h('button', 'set-btn', active ? 'Unload' : loading ? 'Loading…' : 'Download'); b.type = 'button'; b.disabled = loading;
                b.onclick = async () => {
                    if (active) { await cur.unload(); again(); return; }
                    const ok = await window.askConfirm(`Download ${m.label}?`, `${m.dl}, stored on this device so it works offline afterwards.`, 'Download', false);
                    if (!ok) return;
                    A.set('localModel', m.key); A.set('mode', 'local');
                    try { await cur.load(m); FSSettings.toast('Offline model is ready'); } catch (e) { FSSettings.toast(String(e.message || e).slice(0, 90), true); }
                    again();
                };
                row.append(b); lm.append(row);
            });
            if (cur.state === 'loading') { const p = h('div', 'ai-prog'); const bar = h('i'); bar.style.width = Math.round(cur.progress * 100) + '%'; p.append(bar); lm.append(p, h('small', 'ai-prog-tx', cur.text)); }
            if (cur.state === 'error') lm.append(K.note('Could not load the model: ' + cur.error, 'soft'));
        }
    }

    function learningPanel(root, K, A, again) {
        const pe = h('div', 'ai-card'); root.append(pe);
        const top = h('div', 'ai-card-top'); top.append(h('strong', '', 'Offline AI Learning')); pe.append(top);
        pe.append(K.toggleRow(
            'Teach Offline AI from Online AI & edits',
            'Saves OCR vocabulary/fixes, naming habits, and rendering layouts on this device so Offline AI improves over time.',
            () => A.get('personalize') !== false,
            v => { A.set('personalize', v); FSSettings.set('learn', v); }
        ));
        if (window.FSOfflineLearn) {
            const st = FSOfflineLearn.stats();
            const kv = [
                ['Learned OCR terms & fixes', `${st.ocrWords} words · ${st.ocrPairs} typo fixes`],
                ['Learned naming patterns', `${st.renameExamples} files · ${st.renameKeywords} keywords`],
                ['Learned rendering profiles', `${st.renderProfiles} layout profile${st.renderProfiles === 1 ? '' : 's'}`]
            ];
            kv.forEach(([a, b]) => { const r = h('div', 'ai-kv'); r.append(h('span', '', a), h('b', '', b)); pe.append(r); });
        }
        pe.append(K.actionRow('Reset learned data', 'Clears learned OCR terms, naming habits and rendering layouts.', 'Reset', async () => {
            if (!(await window.askConfirm('Reset learned data?', 'All saved corrections and learned offline AI patterns will be deleted from this device.', 'Reset'))) return;
            await A.Learn.clear();
            if (window.FSOfflineLearn) FSOfflineLearn.reset();
            if (window.SmartAssist && SmartAssist.resetLearning) SmartAssist.resetLearning();
            FSSettings.toast('Learned AI data reset');
            again();
        }, true));
        root.append(K.actionRow('Clear all AI data', 'API keys, downloaded models, AI settings and learned data.', 'Clear', async () => {
            if (!(await window.askConfirm('Clear all AI data?', 'API keys, downloaded models, AI settings and learned data will be removed from this device.', 'Clear'))) return;
            await A.clearAll();
            FSSettings.toast('All AI data cleared');
            again();
        }, true));
    }

    // ============================================================ Ask FileStudio AI Sheet
    let modal, log, input, sendBtn, stopBtn, pill, ctl = null, history = [];
    function build() {
        modal = h('div', 'modal'); modal.id = 'ai-modal'; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', 'FileStudio AI');
        const box = h('div', 'modal-content modal-lg ai-box');
        const grab = h('div', 'grabber'); const head = h('div', 'modal-header'); const hd = h('div'); hd.append(h('h2', '', 'Ask FileStudio AI')); pill = h('p', 'ver'); hd.append(pill);
        const x = h('button', 'close-btn', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.onclick = close; head.append(hd, x);
        log = h('div', 'ai-log'); log.setAttribute('aria-live', 'polite');
        const chips = h('div', 'ai-chips');
        ['Summarize this document', 'List key points', 'Suggest better filenames', 'Best export settings'].forEach(q => {
            const c = h('button', 'ai-chip', q); c.type = 'button'; c.onclick = () => send(q); chips.append(c);
        });
        const row = h('div', 'ai-input'); input = h('textarea'); input.rows = 1; input.placeholder = 'Ask about your loaded document…'; input.setAttribute('aria-label', 'Your question');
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
    function statusLine() {
        const s = FSAI.status();
        pill.textContent = s.mode === 'off' ? 'AI Off' : `${s.active} · ${s.detail}`;
        modal && modal.setAttribute('data-engine', s.mode);
    }
    async function send(q) {
        q = (q || input.value).trim(); if (!q || ctl) return;
        const A = FSAI;
        if (!A.enabled()) { bubble('bot', 'FileStudio AI is turned off. Enable it in Settings to ask questions.'); return; }
        const ctx = context();
        if (!ctx || !ctx.text) { bubble('bot', 'No extracted text yet. Click Start Converting or open the OCR Editor to read your files first.'); return; }
        input.value = ''; input.style.height = 'auto'; bubble('me', q);
        const wait = bubble('bot wait', 'Thinking…'); ctl = new AbortController(); sendBtn.hidden = true; stopBtn.hidden = false;
        try {
            const r = await A.ask(q, ctx, { signal: ctl.signal, history });
            wait.className = 'ai-msg bot'; wait.textContent = r.reply || 'I could not tell from this document.';
            history.push({ role: 'user', content: q }, { role: 'assistant', content: r.reply });
            const tag = h('small', 'ai-eng', r.engine === 'local' ? `Answered by ${r.model || 'Offline AI'}` : `Answered by ${r.model || 'Online AI'}`);
            wait.append(tag);
            (r.actions || []).forEach(a => {
                const label = { rename: `Use name “${a.arg}”`, text_mode: `Text in PDF: ${{ off: 'picture only', search: 'searchable', vector: 'typed pages' }[a.arg] || a.arg}`, page: `Page size: ${a.arg.toUpperCase()}`, orientation: `Orientation: ${{ p: 'portrait', l: 'landscape', auto: 'auto' }[a.arg] || a.arg}` }[a.tool];
                const b = h('button', 'ai-act', label); b.type = 'button';
                b.onclick = () => { if (window.FSApp && FSApp.apply(a)) { b.textContent = '✓ Applied'; b.disabled = true; } };
                wait.append(b);
            });
        } catch (e) { wait.className = 'ai-msg bot err'; wait.textContent = e.cancelled ? 'Stopped.' : (e.message || 'Something went wrong.'); }
        finally { ctl = null; sendBtn.hidden = false; stopBtn.hidden = true; statusLine(); log.scrollTop = log.scrollHeight; }
    }
    function open() {
        if (!window.FSAI || !FSAI.enabled()) { if (window.FSSettings) FSSettings.open('ai'); return; }
        if (!modal) build();
        history = []; log.textContent = ''; statusLine();
        const c = context();
        bubble('bot', c && c.text
            ? `I can see ${c.filename || 'your document'}${c.category ? ' (' + c.category + ')' : ''}. Ask me anything about it.`
            : 'Add your files and click Start Converting (or open the OCR Editor) to read them, then ask me anything about the content.');
        window.showModal(modal);
    }
    function close() { if (modal) window.hideModal(modal); }

    window.FSAIUI = {
        renderSettings, open, close,
        isOpen: () => !!modal && modal.classList.contains('active'),
        closeAll() { close(); }
    };
})();
