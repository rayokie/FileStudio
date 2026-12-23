'use strict';
// FSOcrEditor & FSReviewModal (FileStudio v6):
// 1. FSReviewModal — Appears after user clicks Start Converting (when FileStudio AI is ON):
//    lets user choose 1 of multiple AI-generated names, inspect summary/quality notes,
//    open the OCR Editing Menu, adjust layout, and proceed to build the PDF.
// 2. FSOcrEditor — Full native-styled OCR Editing Menu right inside FileStudio:
//    edit/reorder/style recognized blocks, run AI typo cleanup, teach Offline AI from edits,
//    and apply directly to PDF or export TXT/PDF.
(() => {
    const $ = id => document.getElementById(id);
    const h = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
    const DRAFT = 'fs-editor-draft';

    // =========================================================================
    // 1. INTEGRATED OCR EDITING MENU (FSOcrEditor)
    // =========================================================================
    let edModal = null, edState = null;

    function buildEditor() {
        if (edModal) return edModal;
        edModal = h('div', 'modal');
        edModal.id = 'ocr-editor-modal';
        edModal.setAttribute('role', 'dialog');
        edModal.setAttribute('aria-modal', 'true');
        edModal.setAttribute('aria-label', 'OCR Editing Menu');

        const box = h('div', 'modal-content modal-lg ocr-ed-box');
        const grab = h('div', 'grabber');
        const head = h('div', 'modal-header');
        const hd = h('div');
        hd.append(h('h2', '', 'OCR Editing Menu'), h('p', 'ver', 'Review and edit recognized text blocks before converting'));
        const closeBtn = h('button', 'close-btn', '×');
        closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.onclick = () => closeEditor(false);
        head.append(hd, closeBtn);

        // Layout & quick action toolbar
        const bar = h('div', 'ocr-ed-bar');
        const ruledLbl = h('label', 'ocr-ed-chk');
        const ruledIn = h('input'); ruledIn.type = 'checkbox'; ruledIn.id = 'ocr-ed-ruled'; ruledIn.checked = true;
        ruledLbl.append(ruledIn, h('span', '', 'Ruled paper'));

        const handLbl = h('label', 'ocr-ed-chk');
        const handIn = h('input'); handIn.type = 'checkbox'; handIn.id = 'ocr-ed-hand'; handIn.checked = false;
        handLbl.append(handIn, h('span', '', 'Handwriting font'));

        const spaceLbl = h('label', 'ocr-ed-chk');
        const spaceIn = h('input'); spaceIn.type = 'range'; spaceIn.id = 'ocr-ed-space'; spaceIn.min = '20'; spaceIn.max = '34'; spaceIn.value = '26'; spaceIn.style.width = '76px';
        const spaceOut = h('span', '', 'Spacing 26'); spaceOut.id = 'ocr-ed-space-val';
        spaceIn.oninput = () => { spaceOut.textContent = 'Spacing ' + spaceIn.value; };
        spaceLbl.append(spaceOut, spaceIn);

        const cleanBtn = h('button', 'set-btn ocr-ed-clean', '✦ AI Clean');
        cleanBtn.type = 'button'; cleanBtn.id = 'ocr-ed-clean';
        cleanBtn.onclick = runAiClean;

        bar.append(ruledLbl, handLbl, spaceLbl, cleanBtn);

        const statusEl = h('p', 'ocr-ed-msg'); statusEl.id = 'ocr-ed-msg';
        const list = h('div', 'ocr-ed-list'); list.id = 'ocr-ed-list';

        const addRow = h('div', 'ocr-ed-add-row');
        const addText = h('button', 'set-btn', '+ Add block'); addText.type = 'button';
        addText.onclick = () => { if (!edState) return; edState.blocks.push({ type: 'text', text: '', number: '', marks: '', color: '#1c203c', align: 'left', bold: false }); drawBlocks(); };
        const addBreak = h('button', 'set-btn', '+ Page break'); addBreak.type = 'button';
        addBreak.onclick = () => { if (!edState) return; edState.blocks.push({ type: 'pagebreak', text: '' }); drawBlocks(); };
        const expTxt = h('button', 'set-btn', 'Export .txt'); expTxt.type = 'button';
        expTxt.onclick = exportTxt;
        addRow.append(addText, addBreak, expTxt);

        const foot = h('div', 'ocr-ed-foot');
        const cancelBtn = h('button', 'glass-btn', 'Cancel'); cancelBtn.type = 'button'; cancelBtn.onclick = () => closeEditor(false);
        const applyBtn = h('button', 'primary-btn ocr-ed-apply', 'Apply to PDF'); applyBtn.type = 'button'; applyBtn.id = 'ocr-ed-apply';
        applyBtn.onclick = () => closeEditor(true);
        foot.append(cancelBtn, applyBtn);

        box.append(grab, head, bar, statusEl, list, addRow, foot);
        edModal.append(box);
        const c = $('confirm-modal'); if (c) c.before(edModal); else document.body.append(edModal);
        edModal.addEventListener('click', e => { if (e.target === edModal) closeEditor(false); });
        return edModal;
    }

    function setEdMsg(txt, bad) {
        const m = $('ocr-ed-msg'); if (!m) return;
        m.textContent = txt || '';
        m.hidden = !txt;
        m.classList.toggle('bad', !!bad);
    }

    function drawBlocks() {
        const list = $('ocr-ed-list');
        if (!list || !edState) return;
        list.textContent = '';
        try { localStorage.setItem(DRAFT, JSON.stringify(edState.blocks)); } catch {}

        if (!edState.blocks.length) {
            list.append(h('p', 'ocr-ed-empty', 'No text blocks yet. Tap "+ Add block" or run OCR on your loaded files.'));
            return;
        }
        edState.blocks.forEach((b, i) => {
            if (b.type === 'pagebreak') {
                const pb = h('div', 'ocr-ed-break');
                pb.append(h('span', '', '— Page break —'));
                const rm = h('button', 'set-btn danger', '✕'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove page break');
                rm.onclick = () => { edState.blocks.splice(i, 1); drawBlocks(); };
                pb.append(rm);
                list.append(pb);
                return;
            }
            const card = h('div', 'ocr-ed-card type-' + (b.type || 'text'));
            const top = h('div', 'ocr-ed-card-top');

            const sel = h('select', 'ocr-ed-sel');
            [['title', 'Title'], ['heading', 'Heading'], ['item', 'Question / Item'], ['bullet', 'Bullet'], ['text', 'Paragraph'], ['table', 'Table row']].forEach(([v, l]) => {
                const o = h('option', '', l); o.value = v; sel.append(o);
            });
            sel.value = ['title', 'heading', 'item', 'bullet', 'text', 'table'].includes(b.type) ? b.type : 'text';
            sel.onchange = () => { b.type = sel.value; b.kind = (b.type === 'title' || b.type === 'heading') ? 'heading' : 'paragraph'; drawBlocks(); };

            const num = h('input', 'ocr-ed-mini'); num.type = 'text'; num.placeholder = 'No.'; num.value = b.number || ''; num.title = 'Item number';
            num.oninput = () => { b.number = num.value; };

            const mrk = h('input', 'ocr-ed-mini'); mrk.type = 'text'; mrk.placeholder = 'Marks'; mrk.value = b.marks || ''; mrk.title = 'Marks / right label';
            mrk.oninput = () => { b.marks = mrk.value; };

            const col = h('input', 'ocr-ed-color'); col.type = 'color'; col.value = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#1c203c'; col.title = 'Ink color';
            col.oninput = () => { b.color = col.value; };

            const boldBtn = h('button', 'ocr-ed-ic' + (b.bold ? ' on' : ''), 'B'); boldBtn.type = 'button'; boldBtn.title = 'Bold';
            boldBtn.onclick = () => { b.bold = !b.bold; boldBtn.classList.toggle('on', b.bold); };

            const upBtn = h('button', 'ocr-ed-ic', '↑'); upBtn.type = 'button'; upBtn.title = 'Move up'; upBtn.disabled = i === 0;
            upBtn.onclick = () => { if (i > 0) { [edState.blocks[i - 1], edState.blocks[i]] = [b, edState.blocks[i - 1]]; drawBlocks(); } };

            const dnBtn = h('button', 'ocr-ed-ic', '↓'); dnBtn.type = 'button'; dnBtn.title = 'Move down'; dnBtn.disabled = i === edState.blocks.length - 1;
            dnBtn.onclick = () => { if (i < edState.blocks.length - 1) { [edState.blocks[i + 1], edState.blocks[i]] = [b, edState.blocks[i + 1]]; drawBlocks(); } };

            const delBtn = h('button', 'ocr-ed-ic danger', '✕'); delBtn.type = 'button'; delBtn.title = 'Delete block';
            delBtn.onclick = () => { edState.blocks.splice(i, 1); drawBlocks(); };

            top.append(sel, num, mrk, col, boldBtn, upBtn, dnBtn, delBtn);

            const ta = h('textarea', 'ocr-ed-ta');
            ta.rows = Math.max(2, Math.min(6, Math.ceil((b.text || '').length / 56)));
            ta.value = b.text || '';
            ta.placeholder = 'Recognized text…';
            ta.oninput = () => { b.text = ta.value; };

            card.append(top, ta);
            list.append(card);
        });
    }

    async function runAiClean() {
        if (!edState || !edState.blocks.length) return;
        const btn = $('ocr-ed-clean');
        if (btn) { btn.disabled = true; btn.textContent = 'Cleaning…'; }
        setEdMsg('Cleaning OCR typos and spacing…');
        try {
            if (window.FSCloud && FSCloud.available('naming')) {
                const fixed = await FSCloud.cleanOcrBlocks(edState.blocks);
                let changed = 0;
                for (const item of fixed) {
                    const b = edState.blocks[item.i];
                    if (b && b.type !== 'pagebreak' && typeof item.text === 'string' && item.text.trim() && item.text.trim() !== b.text) {
                        if (window.FSOfflineLearn) FSOfflineLearn.learnOcrEdit(b.text, item.text.trim());
                        b.text = item.text.trim();
                        changed++;
                    }
                }
                drawBlocks();
                setEdMsg(changed ? `Cleaned ${changed} block${changed > 1 ? 's' : ''} with Online AI (Offline AI learned these fixes).` : 'Text already looks clean.');
            } else if (window.FSOfflineLearn) {
                let changed = 0;
                for (const b of edState.blocks) {
                    if (b.type === 'pagebreak' || !b.text) continue;
                    const nxt = FSOfflineLearn.applyOcr(b.text);
                    if (nxt !== b.text) { b.text = nxt; changed++; }
                }
                drawBlocks();
                setEdMsg(changed ? `Cleaned ${changed} block${changed > 1 ? 's' : ''} using Offline AI learned vocabulary.` : 'Offline AI found no known typos to fix.');
            }
        } catch (e) {
            setEdMsg((e && e.message) || 'Could not clean text.', true);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '✦ AI Clean'; }
        }
    }

    function exportTxt() {
        if (!edState || !edState.blocks.length) return;
        const txt = edState.blocks.map(b => b.type === 'pagebreak' ? '\n---\n' : [b.number && b.number + '.', b.text, b.marks && '(' + b.marks + ')'].filter(Boolean).join(' ')).join('\n');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
        a.download = ((edState.name || 'Document').replace(/\.[a-z0-9]{1,5}$/i, '')) + '.txt';
        document.body.appendChild(a); a.click(); a.remove();
    }

    function closeEditor(apply) {
        if (!edModal) return;
        const st = edState;
        window.hideModal(edModal);
        if (!st) return;
        const ruled = $('ocr-ed-ruled') ? $('ocr-ed-ruled').checked : true;
        const hand = $('ocr-ed-hand') ? $('ocr-ed-hand').checked : false;
        const lineSpacing = $('ocr-ed-space') ? Number($('ocr-ed-space').value) || 26 : 26;

        if (apply) {
            // Teach Offline AI from every user edit in OCR Editor!
            if (window.FSOfflineLearn) {
                st.blocks.forEach((b, idx) => {
                    const orig = st.origTexts[idx];
                    if (orig && b.text && orig !== b.text) FSOfflineLearn.learnOcrEdit(orig, b.text);
                });
                const firstInk = (st.blocks.find(b => /^#[0-9a-f]{6}$/i.test(b.color || '')) || {}).color || '';
                FSOfflineLearn.learnRender({
                    category: st.category || '',
                    layout: { paper: ruled ? 'ruled' : 'plain', lineSpacing },
                    hand,
                    inkColor: firstInk
                });
            }
            if (st.resolve) st.resolve({ applied: true, blocks: st.blocks, ruled, hand, lineSpacing });
        } else {
            if (st.resolve) st.resolve({ applied: false });
        }
        edState = null;
    }

    function openEditor(opts = {}) {
        if (window.FSAI && !FSAI.enabled()) {
            if (window.FSSettings) FSSettings.toast('Turn on FileStudio AI in Settings to use the OCR Editor.', true);
            return Promise.resolve({ applied: false });
        }
        buildEditor();
        let initialBlocks = Array.isArray(opts.blocks) ? opts.blocks.map(b => Object.assign({}, b)) : null;
        if (!initialBlocks) {
            try { initialBlocks = JSON.parse(localStorage.getItem(DRAFT) || '[]'); } catch { initialBlocks = []; }
        }
        const learned = (!opts.layout && window.FSOfflineLearn) ? FSOfflineLearn.getLearnedLayout(opts.category || '') : null;
        const lay = Object.assign({ paper: 'ruled', lineSpacing: 26, hand: false }, learned || {}, opts.layout || {});
        const ruled = typeof opts.ruled === 'boolean' ? opts.ruled : lay.paper !== 'plain';
        const hand = typeof opts.hand === 'boolean' ? opts.hand : !!lay.hand;
        const lineSpacing = Number(opts.lineSpacing || lay.lineSpacing) || 26;

        if ($('ocr-ed-ruled')) $('ocr-ed-ruled').checked = ruled;
        if ($('ocr-ed-hand')) $('ocr-ed-hand').checked = hand;
        if ($('ocr-ed-space')) { $('ocr-ed-space').value = String(lineSpacing); $('ocr-ed-space-val').textContent = 'Spacing ' + lineSpacing; }
        if ($('ocr-ed-apply')) $('ocr-ed-apply').textContent = opts.applyLabel || 'Apply to PDF';
        setEdMsg(opts.message || (initialBlocks.length ? `${initialBlocks.length} block${initialBlocks.length === 1 ? '' : 's'} ready to edit. Any fixes teach Offline AI.` : ''));

        return new Promise(resolve => {
            edState = {
                blocks: initialBlocks,
                origTexts: initialBlocks.map(b => b.text || ''),
                category: opts.category || '',
                name: opts.name || '',
                resolve
            };
            drawBlocks();
            window.showModal(edModal);
        });
    }

    // =========================================================================
    // 2. PRE-CONVERT AI REVIEW & NAME PICKER MODAL (FSReviewModal)
    // =========================================================================
    let rvModal = null, rvResolve = null;

    function buildReview() {
        if (rvModal) return rvModal;
        rvModal = h('div', 'modal');
        rvModal.id = 'ai-review-modal';
        rvModal.setAttribute('role', 'dialog');
        rvModal.setAttribute('aria-modal', 'true');
        rvModal.setAttribute('aria-label', 'Choose file name and review OCR');

        const box = h('div', 'modal-content modal-lg ai-rv-box');
        const grab = h('div', 'grabber');
        const head = h('div', 'modal-header');
        const hd = h('div');
        hd.append(h('h2', '', 'Choose File Name'), h('p', 'ver', 'Select one of the AI-suggested names or edit the OCR text before creating your PDF'));
        const closeBtn = h('button', 'close-btn', '×'); closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.onclick = () => finishReview(null);
        head.append(hd, closeBtn);

        const body = h('div', 'ai-rv-body'); body.id = 'ai-rv-body';
        box.append(grab, head, body);
        rvModal.append(box);
        const c = $('confirm-modal'); if (c) c.before(rvModal); else document.body.append(rvModal);
        rvModal.addEventListener('click', e => { if (e.target === rvModal) finishReview(null); });
        return rvModal;
    }

    function finishReview(val) {
        if (!rvModal) return;
        window.hideModal(rvModal);
        if (rvResolve) { const r = rvResolve; rvResolve = null; r(val); }
    }

    function openReview(data) {
        buildReview();
        const body = $('ai-rv-body');
        body.textContent = '';

        const state = {
            selectedName: (data.candidates && data.candidates[0] && data.candidates[0].name) || data.fallbackName || 'Document',
            blocks: Array.isArray(data.blocks) ? data.blocks.map(b => Object.assign({}, b)) : [],
            ocrEdited: false,
            ruled: typeof data.ruled === 'boolean' ? data.ruled : true,
            hand: typeof data.hand === 'boolean' ? data.hand : false,
            lineSpacing: data.lineSpacing || 26,
            useEditedBlocks: !!data.useEditedBlocks
        };

        // Engine & document meta strip
        const meta = h('div', 'ai-rv-meta');
        const badge = h('span', 'set-badge ok', data.engineLabel || 'FileStudio AI');
        meta.append(badge);
        if (data.category) meta.append(h('span', 'ai-rv-cat', data.category));
        if (data.pageCount) meta.append(h('span', 'ai-rv-cat', `${data.pageCount} page${data.pageCount > 1 ? 's' : ''}`));
        body.append(meta);

        if (data.summary) body.append(h('p', 'ai-rv-summary', data.summary));
        if (data.warning) body.append(h('p', 'ai-rv-warn', data.warning));

        // Multiple Name Choices
        body.append(h('div', 'ai-rv-sec-lbl', 'Pick a file name'));
        const nameGrid = h('div', 'ai-rv-names');
        nameGrid.setAttribute('role', 'radiogroup');
        nameGrid.setAttribute('aria-label', 'Suggested file names');

        const customIn = h('input', 'custom-input ai-rv-input');
        customIn.type = 'text';
        customIn.value = state.selectedName;
        customIn.placeholder = 'Or type your own file name…';
        customIn.maxLength = 100;
        customIn.oninput = () => {
            state.selectedName = customIn.value.trim();
            nameGrid.querySelectorAll('.ai-rv-name-btn').forEach(b => b.setAttribute('aria-checked', String(b.dataset.name === state.selectedName)));
        };

        const cands = (data.candidates && data.candidates.length) ? data.candidates : [{ name: state.selectedName, src: 'AI' }];
        cands.slice(0, 5).forEach((c, idx) => {
            const btn = h('button', 'ai-rv-name-btn');
            btn.type = 'button';
            btn.setAttribute('role', 'radio');
            btn.dataset.name = c.name;
            btn.setAttribute('aria-checked', String(idx === 0));
            const title = h('strong', '', c.name);
            const sub = h('small', '', c.src || (idx === 0 ? 'Best match' : 'Option ' + (idx + 1)));
            btn.append(title, sub);
            btn.onclick = () => {
                state.selectedName = c.name;
                customIn.value = c.name;
                nameGrid.querySelectorAll('.ai-rv-name-btn').forEach(x => x.setAttribute('aria-checked', String(x === btn)));
                if (window.FSSettings) FSSettings.haptic(8);
            };
            nameGrid.append(btn);
        });
        body.append(nameGrid, customIn);

        // OCR Preview & Edit Menu Launch Card
        if (state.blocks.length || data.hasImages) {
            const ocrCard = h('div', 'ai-rv-ocr-card');
            const ocrTop = h('div', 'ai-rv-ocr-top');
            const ocrInfo = h('div');
            const blkCount = state.blocks.filter(b => b.type !== 'pagebreak').length;
            const ocrTitle = h('strong', '', blkCount ? `OCR Text Ready (${blkCount} block${blkCount === 1 ? '' : 's'})` : 'OCR Editing Menu');
            const previewTxt = state.blocks.filter(b => b.text).slice(0, 2).map(b => b.text).join(' · ').slice(0, 140);
            const ocrSub = h('small', '', previewTxt || 'Open the OCR editor to inspect or add structured text blocks.');
            ocrInfo.append(ocrTitle, ocrSub);

            const editBtn = h('button', 'set-btn', '✎ Edit OCR');
            editBtn.type = 'button';
            editBtn.onclick = async () => {
                const res = await openEditor({
                    blocks: state.blocks,
                    category: data.category || '',
                    name: state.selectedName,
                    ruled: state.ruled,
                    hand: state.hand,
                    lineSpacing: state.lineSpacing,
                    applyLabel: 'Apply edits'
                });
                if (res && res.applied) {
                    state.blocks = res.blocks;
                    state.ruled = res.ruled;
                    state.hand = res.hand;
                    state.lineSpacing = res.lineSpacing;
                    state.ocrEdited = true;
                    state.useEditedBlocks = true;
                    const n2 = state.blocks.filter(b => b.type !== 'pagebreak').length;
                    ocrTitle.textContent = `OCR Edited ✓ (${n2} block${n2 === 1 ? '' : 's'})`;
                    ocrSub.textContent = state.blocks.filter(b => b.text).slice(0, 2).map(b => b.text).join(' · ').slice(0, 140) || 'Edited blocks will be rendered into your PDF.';
                }
            };
            ocrTop.append(ocrInfo, editBtn);
            ocrCard.append(ocrTop);
            body.append(ocrCard);
        }

        // Actions
        const foot = h('div', 'ai-rv-foot');
        const cancelBtn = h('button', 'glass-btn', 'Cancel'); cancelBtn.type = 'button'; cancelBtn.onclick = () => finishReview(null);
        const goBtn = h('button', 'primary-btn', 'Create PDF'); goBtn.type = 'button';
        goBtn.onclick = () => finishReview(Object.assign({}, state, { selectedName: customIn.value.trim() || state.selectedName }));
        foot.append(cancelBtn, goBtn);
        body.append(foot);

        return new Promise(resolve => {
            rvResolve = resolve;
            window.showModal(rvModal);
        });
    }

    window.FSOcrEditor = {
        open: openEditor,
        close: () => closeEditor(false),
        isOpen: () => !!edModal && edModal.classList.contains('active')
    };
    window.FSReviewModal = {
        open: openReview,
        close: () => finishReview(null),
        isOpen: () => !!rvModal && rvModal.classList.contains('active')
    };
})();
