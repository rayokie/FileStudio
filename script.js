'use strict';
const $ = id => document.getElementById(id);

// --- SPLASH: continues the system launch screen, then fades into the app (never a hard cut) ---
const bootAt = performance.now();
function hideSplash() {
    const sp = $('custom-splash');
    if (!sp || sp.dataset.done) return;
    sp.dataset.done = '1';
    setTimeout(() => {
        document.documentElement.classList.remove('boot');
        document.body.classList.add('ready');
        sp.classList.add('out');
        setTimeout(() => sp.remove(), 500);
    }, Math.max(0, 450 - (performance.now() - bootAt)));
}
setTimeout(hideSplash, 1500);   // safety net

// --- APP FEEL: nothing to select, copy, drag or long-press (typing fields still work) ---
const inField = t => { const n = t && t.nodeType === 3 ? t.parentElement : t; return !!(n && n.closest && n.closest('input, textarea')); };
['contextmenu', 'copy', 'cut', 'dragstart', 'selectstart'].forEach(ev => document.addEventListener(ev, e => { if (!inField(e.target)) e.preventDefault(); }));

// --- STATE & ELEMENTS ---
const el = {
    navImg: $('nav-img2pdf'), navPdf: $('nav-pdf2img'), navHist: $('nav-history'),
    hint: $('upload-hint'), zone: $('upload-zone'), zoneTitle: $('zone-title'),
    inImg: $('file-input-img'), inDoc: $('file-input-doc'), inPdf: $('file-input-pdf'), inCam: $('camera-input'),
    face: $('face-pick'), pickPhotos: $('pick-photos'), pickFiles: $('pick-files'), drop: document.querySelector('.upload-container'), dock: document.querySelector('.glass-dock'),
    camBtn: $('trigger-camera-btn'), list: $('file-list'),
    summary: $('file-summary'), count: $('file-count'), clear: $('clear-files'),
    options: $('options-container'), slider: $('size-slider'), sizeLabel: $('size-label'), sizeEst: $('size-estimate'), histMeta: $('history-meta'), clearHist: $('clear-history'), pageSize: $('page-size'),
    name: $('custom-filename'), convert: $('convert-btn'), status: $('status-message'),
    modal: $('history-modal'), closeHist: $('close-history'), histList: $('history-list'),
    loader: $('loading-overlay'), loaderText: $('loading-text'), bar: $('progress-bar')
};
let mode = 'img2pdf';
let files = [];            // { file, url }
let history = [];          // { id, name, blob, size, ts }
const LIMITS_KB = [100, 200, 300, 500, 750, 1024, 2048, 3072, 5120, Infinity]; // slider steps; last = original
let busy = false;
let statusTimer;
const MAX_IMAGES = 50;     // most files allowed in one PDF (keeps phones from running out of memory)
const ui = {
    edit: $('edit-modal'), editTitle: $('edit-title'), editCanvas: $('edit-canvas'), fxBw: $('fx-bw'), fxHc: $('fx-hc'),
    fxAll: $('fx-all'), prev: $('edit-prev'), next: $('edit-next'), closeEdit: $('close-edit'),
    confirm: $('confirm-modal'), cTitle: $('confirm-title'), cMsg: $('confirm-msg'), cOk: $('confirm-ok'), cCancel: $('confirm-cancel'),
    stSlider: $('storage-slider'), stLabel: $('storage-label'), stFill: $('storage-fill'), stUsage: $('storage-usage'), stWarn: $('storage-warning')
};

// --- UI HELPERS ---
const tick = () => new Promise(r => setTimeout(r));
const fmtSize = b => b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB` : `${(b / 1073741824).toFixed(1)} GB`;
const cleanName = (s, fallback) => (s || '').replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 80) || fallback;

function setStatus(msg, type = '') {
    clearTimeout(statusTimer);
    el.status.textContent = msg;
    el.status.className = 'status ' + type;
    if (msg && type !== 'err') statusTimer = setTimeout(() => { el.status.textContent = ''; }, 5000);
}

let locked = false, lockY = 0;
// Freeze the page behind popups so it can't be scrolled (works on iOS too).
function syncLock() {
    const any = busy || !!document.querySelector('.modal.active');
    if (any && !locked) { lockY = window.scrollY; document.body.style.top = `-${lockY}px`; document.body.classList.add('modal-open'); locked = true; }
    else if (!any && locked) { document.body.classList.remove('modal-open'); document.body.style.top = ''; window.scrollTo(0, lockY); locked = false; }
}

function showLoader(text, pct) {
    busy = true;
    el.loader.style.display = 'flex';
    el.loaderText.textContent = text;
    el.bar.style.width = (pct || 0) + '%';
    syncLock();
}
function hideLoader() { busy = false; el.loader.style.display = 'none'; syncLock(); }

// --- MODE SWITCHING ---
function updateNav(hist) {
    const idx = hist ? 2 : (mode === 'img2pdf' ? 0 : 1);
    el.dock.style.setProperty('--i', idx);
    [el.navImg, el.navPdf, el.navHist].forEach((b, k) => b.classList.toggle('active', k === idx));
}

function setMode(next) {
    if (busy) return;
    const cont = document.querySelector('.container');
    cont.classList.remove('swap'); void cont.offsetWidth; cont.classList.add('swap');
    mode = next;
    clearFiles();
    setStatus('');
    const img = mode === 'img2pdf';
    updateNav(false);
    el.options.hidden = !img;
    el.face.hidden = !img;
    el.zone.hidden = img;
    el.hint.textContent = img ? 'Photos, documents or the camera' : 'Choose a PDF to turn into JPG images';
    el.zoneTitle.textContent = 'Choose a PDF';
    el.convert.textContent = img ? 'Convert to PDF' : 'Convert to JPG';
    if (!img) loadLib('pdfjsLib').catch(() => {});
}

// Switching screens clears the selection, so warn first if there is one.
async function guardLeave(go, same) {
    if (busy || same) return;
    if (files.length) {
        const ok = await askConfirm('Your files will be removed', "Leaving this screen clears the files you selected. You'll need to select or capture them again.", 'Clear and continue');
        if (!ok) return;
        clearFiles();
    }
    go();
}
el.navImg.onclick = () => guardLeave(() => setMode('img2pdf'), mode === 'img2pdf');
el.navPdf.onclick = () => guardLeave(() => setMode('pdf2img'), mode === 'pdf2img');
el.navHist.onclick = () => guardLeave(openHistory, false);

// --- FILE SELECTION ---
if (window.DocConv) el.inDoc.accept = DocConv.DOC_EXTS.map(e => '.' + e).join(',');
const pickFrom = inp => { inp.value = ''; inp.click(); };
el.pickPhotos.onclick = () => pickFrom(el.inImg);
el.pickFiles.onclick = () => pickFrom(el.inDoc);
el.zone.onclick = () => pickFrom(el.inPdf);
el.camBtn.onclick = () => pickFrom(el.inCam);
[el.inImg, el.inDoc, el.inPdf, el.inCam].forEach(i => i.addEventListener('change', e => addFiles(e.target.files, true)));

['dragenter', 'dragover'].forEach(t => el.drop.addEventListener(t, e => { e.preventDefault(); el.drop.classList.add('drag'); }));
['dragleave', 'drop'].forEach(t => el.drop.addEventListener(t, e => { e.preventDefault(); el.drop.classList.remove('drag'); }));
el.drop.addEventListener('drop', e => addFiles(e.dataTransfer.files, true));

function addFiles(list, append) {
    if (busy || !list || !list.length) return;
    if (!window.DocConv) { setStatus('Document support did not load. Reload the page.', 'err'); return; }
    const wantPdf = mode === 'pdf2img', ok = [], bad = new Set();
    let dropped = 0;
    for (const f of Array.from(list)) {
        if (wantPdf) { if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) ok.push({ f, kind: 'pdf', ext: 'pdf' }); else dropped++; continue; }
        const c = DocConv.classify(f);
        if (c.kind === 'img' || c.kind === 'doc') ok.push({ f, kind: c.kind, ext: c.ext });
        else { bad.add(c.ext || 'file'); dropped++; }
    }
    if (dropped) setStatus(wantPdf ? `Skipped ${dropped} file${dropped > 1 ? 's' : ''}. Only PDF files work here.` : DocConv.unsupportedMsg([...bad], dropped), 'err');
    if (!ok.length) return;

    if (wantPdf || !append) clearFiles(true);
    let next = wantPdf ? ok.slice(0, 1) : ok;
    if (!wantPdf) {
        const room = MAX_IMAGES - files.length;
        if (next.length > room) {
            setStatus(`Up to ${MAX_IMAGES} files at a time. ${next.length - room} not added.`, 'err');
            next = next.slice(0, Math.max(0, room));
        }
    }
    next.forEach(({ f, kind, ext }) => {
        const item = { file: f, kind, ext, url: kind === 'img' ? URL.createObjectURL(f) : '', thumb: '', fx: { bw: false, hc: false }, fresh: true };
        files.push(item);
        if (kind === 'img') makeThumb(item);
    });
    render();
}

// A 144px copy of each photo for the list. Decoding a 12 MP original just for a 48px thumbnail is what made the list stutter on phones.
async function makeThumb(item) {
    try {
        const bmp = await createImageBitmap(item.file, { resizeWidth: 144, resizeQuality: 'medium', imageOrientation: 'from-image' });
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        if (bmp.close) bmp.close();
        const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
        c.width = 0;
        if (!blob || !files.includes(item)) return;
        item.thumb = URL.createObjectURL(blob);
        if (item.img) item.img.src = item.thumb;
    } catch { /* HEIC or an unusual format: the list keeps the original */ }
}
function revokeItem(f) {
    if (f.url) URL.revokeObjectURL(f.url);
    if (f.thumb) URL.revokeObjectURL(f.thumb);
}

function clearFiles(keepStatus) {
    files.forEach(revokeItem);
    files = [];
    render();
}
el.clear.onclick = () => { if (!busy) clearFiles(); };

function move(i, d) {
    const j = i + d;
    if (j < 0 || j >= files.length) return;
    [files[i], files[j]] = [files[j], files[i]];
    render();
}

function render() {
    el.list.textContent = '';
    files.forEach((f, i) => {
        const li = document.createElement('li');
        li.className = 'file-item';
        if (f.fresh) { li.classList.add('enter'); f.fresh = false; }
        if (f.kind === 'img') {
            const tb = document.createElement('button');
            tb.type = 'button'; tb.className = 'thumb-btn'; tb.setAttribute('aria-label', `Enhance page ${i + 1}`);
            tb.onclick = () => openEditor(i);
            if (!f.img) { f.img = document.createElement('img'); f.img.src = f.thumb || f.url; f.img.alt = ''; f.img.decoding = 'async'; }
            f.img.style.filter = fxCss(f.fx);
            tb.appendChild(f.img); li.appendChild(tb);
        } else if (f.kind === 'doc') {
            const d = document.createElement('div');
            d.className = 'doc-thumb g-' + DocConv.group(f.ext); d.textContent = f.ext.toUpperCase().slice(0, 4);
            li.appendChild(d);
        } else {
            const d = document.createElement('div');
            d.className = 'pdf-thumb'; d.textContent = 'PDF';
            li.appendChild(d);
        }
        const info = document.createElement('div');
        info.className = 'file-info';
        const n = document.createElement('span'); n.className = 'file-name'; n.textContent = f.file.name || `Photo ${i + 1}`;
        const s = document.createElement('span'); s.className = 'file-size'; s.textContent = (f.kind === 'doc' ? f.ext.toUpperCase() + ' · ' : '') + fmtSize(f.file.size);
        info.append(n, s);
        if (f.fx && (f.fx.bw || f.fx.hc)) {
            const chips = document.createElement('span'); chips.className = 'chips';
            [[f.fx.bw, 'B&W'], [f.fx.hc, 'High contrast']].forEach(([on, t]) => { if (on) { const c = document.createElement('span'); c.className = 'chip'; c.textContent = t; chips.appendChild(c); } });
            info.appendChild(chips);
        }
        li.appendChild(info);

        const acts = document.createElement('div');
        acts.className = 'file-actions';
        const mk = (label, aria, fn, dis) => {
            const b = document.createElement('button');
            b.type = 'button'; b.textContent = label; b.setAttribute('aria-label', aria); b.disabled = !!dis; b.onclick = fn;
            return b;
        };
        if (f.kind === 'img') acts.append(mk('✨', 'Enhance image', () => openEditor(i)));
        if (mode === 'img2pdf' && files.length > 1) {
            acts.append(mk('↑', 'Move up', () => move(i, -1), i === 0), mk('↓', 'Move down', () => move(i, 1), i === files.length - 1));
        }
        acts.append(mk('✕', 'Remove', () => removeAt(i, li)));
        swipe(li, { box: li, axis: 'x', dir: -1, threshold: 90, onDismiss: () => removeAt(i, li, true) });
        li.appendChild(acts);
        el.list.appendChild(li);
    });
    const n = files.length;
    el.summary.hidden = n === 0;
    el.count.textContent = n === 1 ? '1 file selected' : `${n} files selected`;
    el.convert.disabled = n === 0 || busy;
    updateEstimate();
}

// --- PAGE FILTERS (black & white, high contrast) ---
const fxCss = fx => fx ? [fx.bw && 'grayscale(1)', fx.hc && 'contrast(1.6) brightness(1.05)'].filter(Boolean).join(' ') : '';

function applyFx(c, fx) {
    if (!fx || (!fx.bw && !fx.hc)) return c;
    const ctx = c.getContext('2d'), img = ctx.getImageData(0, 0, c.width, c.height), d = img.data;
    let lo = 0, hi = 255;
    if (fx.hc) { // stretch the tonal range (ignoring the extreme 1%), then add contrast
        const hist = new Uint32Array(256), n = d.length / 4;
        for (let i = 0; i < d.length; i += 4) hist[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
        let acc = 0;
        for (lo = 0; lo < 255 && (acc += hist[lo]) < n * 0.01; lo++);
        acc = 0;
        for (hi = 255; hi > 0 && (acc += hist[hi]) < n * 0.01; hi--);
        if (hi - lo < 32) { lo = 0; hi = 255; }
    }
    const k = 255 / (hi - lo), lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) lut[v] = fx.hc ? ((v - lo) * k - 128) * 1.35 + 128 : v;
    for (let i = 0; i < d.length; i += 4) {
        let r = d[i], g = d[i + 1], b = d[i + 2];
        if (fx.bw) r = g = b = (r * 77 + g * 150 + b * 29) >> 8;
        d[i] = lut[r]; d[i + 1] = lut[g]; d[i + 2] = lut[b];
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

const ed = { i: 0, base: null, token: 0 };
const imgList = () => files.map((f, i) => f.kind === 'img' ? i : -1).filter(i => i >= 0);
function openEditor(i) {
    if (busy || !files[i] || files[i].kind !== 'img') return;
    ed.i = i;
    showModal(ui.edit);
    showEditPage();
}
async function showEditPage() {
    const list = imgList(), pos = list.indexOf(ed.i), f = files[ed.i], token = ++ed.token;
    ui.editTitle.textContent = `Image ${pos + 1} of ${list.length}`;
    ui.prev.disabled = pos <= 0; ui.next.disabled = pos >= list.length - 1;
    ui.fxAll.hidden = list.length < 2;
    syncToggles();
    try {
        const base = await loadToCanvas(f.file, 900);
        if (token !== ed.token) return;
        ed.base = base;
        drawPreview();
        ui.editCanvas.classList.remove('flip'); void ui.editCanvas.offsetWidth; ui.editCanvas.classList.add('flip');
    } catch (err) { if (token === ed.token) ui.editTitle.textContent = explain(err); }
}
function drawPreview() {
    if (!ed.base) return;
    const c = ui.editCanvas;
    c.width = ed.base.width; c.height = ed.base.height;
    c.getContext('2d').drawImage(ed.base, 0, 0);
    applyFx(c, files[ed.i].fx);
}
function syncToggles() {
    const fx = files[ed.i].fx;
    ui.fxBw.setAttribute('aria-pressed', fx.bw); ui.fxHc.setAttribute('aria-pressed', fx.hc);
}
function toggleFx(key) {
    const fx = files[ed.i].fx;
    fx[key] = !fx[key];
    syncToggles(); drawPreview(); render();
}
ui.fxBw.onclick = () => toggleFx('bw');
ui.fxHc.onclick = () => toggleFx('hc');
ui.fxAll.onclick = () => { const { bw, hc } = files[ed.i].fx, n = imgList().length; files.forEach(f => { if (f.kind === 'img') f.fx = { bw, hc }; }); render(); setStatus(`Applied to all ${n} images.`, 'ok'); closeEditor(); };
ui.prev.onclick = () => { const l = imgList(), p = l.indexOf(ed.i); if (p > 0) { ed.i = l[p - 1]; showEditPage(); } };
ui.next.onclick = () => { const l = imgList(), p = l.indexOf(ed.i); if (p >= 0 && p < l.length - 1) { ed.i = l[p + 1]; showEditPage(); } };
function closeEditor() { ed.token++; ed.base = null; hideModal(ui.edit); }
ui.closeEdit.onclick = closeEditor;
ui.edit.addEventListener('click', e => { if (e.target === ui.edit) closeEditor(); });

// --- POPUP MOTION (spring open, animated close, swipe to dismiss) ---
function showModal(m) {
    clearTimeout(m._t);
    m.classList.remove('closing');
    m.classList.add('active');
    syncLock();
}
function hideModal(m) {
    if (!m.classList.contains('active') || m.classList.contains('closing')) return;
    m.classList.add('closing');
    m._t = setTimeout(() => {
        m.classList.remove('active', 'closing');
        const box = m.querySelector('.modal-content, .alert-box');
        if (box) { box.style.transform = ''; box.style.transition = ''; box.style.opacity = ''; }
        syncLock();
    }, 290);
}

// Drag `box` along an axis from any of `targets`; past the threshold (or a fast flick) it flies off and onDismiss runs,
// otherwise it springs back. dir: 1 = down/right, -1 = up/left. Pointer capture starts only once a drag is clear,
// so taps on buttons inside still work.
function swipe(targets, { box, axis = 'y', dir = 1, threshold = 100, base = '', onDismiss, reset = true }) {
    const apply = v => { box.style.transform = `${base} translate3d(${axis === 'y' ? `0,${v}px` : `${v}px,0`},0)`.trim(); };
    let sx, sy, d = 0, on = false, track = false, t0 = 0, pid;
    [].concat(targets).forEach(t => {
        t.style.touchAction = axis === 'y' ? 'none' : 'pan-y';
        t.addEventListener('pointerdown', e => {
            if (e.pointerType === 'mouse' && e.button) return;
            sx = e.clientX; sy = e.clientY; d = 0; on = false; track = true; pid = e.pointerId; t0 = performance.now();
        });
        t.addEventListener('pointermove', e => {
            if (!track || e.pointerId !== pid) return;
            const raw = axis === 'y' ? e.clientY - sy : e.clientX - sx, cross = axis === 'y' ? e.clientX - sx : e.clientY - sy;
            if (!on) {
                if (Math.abs(cross) > 10 && Math.abs(cross) > Math.abs(raw)) { track = false; return; }
                if (Math.abs(raw) < 8 || Math.sign(raw) !== dir) return;
                on = true; box.style.transition = 'none';
                try { t.setPointerCapture(pid); } catch {}
            }
            d = dir > 0 ? Math.max(0, raw) : Math.min(0, raw);
            apply(d);
            box.style.opacity = String(1 - Math.min(0.5, Math.abs(d) / 600));
        });
        const end = () => {
            if (!track) return;
            track = false;
            if (!on) return;
            on = false;
            const v = Math.abs(d) / Math.max(1, performance.now() - t0);
            if (Math.abs(d) > threshold || (Math.abs(d) > 40 && v > 0.6)) {
                box.style.transition = 'transform 0.26s cubic-bezier(0.4, 0, 1, 1), opacity 0.26s';
                apply(dir * (axis === 'y' ? innerHeight : innerWidth));
                box.style.opacity = '0';
                setTimeout(() => {
                    onDismiss();
                    if (reset) { box.style.transition = ''; box.style.opacity = ''; box.style.transform = base; }
                }, 250);
            } else {
                box.style.transition = 'transform 0.42s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.3s';
                box.style.opacity = '';
                box.style.transform = base;
            }
        };
        t.addEventListener('pointerup', end);
        t.addEventListener('pointercancel', end);
    });
}

function removeAt(i, li, instant) {
    if (busy) return;
    const done = () => { const f = files[i]; if (f) revokeItem(f); files.splice(i, 1); render(); };
    if (instant || !li) return done();
    li.style.maxHeight = li.offsetHeight + 'px';
    void li.offsetHeight;
    li.classList.add('leaving');
    setTimeout(done, 260);
}

// Apple-style confirmation dialog (replaces the browser's confirm())
let confirmDone = null;
function askConfirm(title, msg, okLabel = 'Delete', danger = true) {
    return new Promise(res => {
        ui.cTitle.textContent = title; ui.cMsg.textContent = msg; ui.cOk.textContent = okLabel; ui.cOk.classList.toggle('danger', danger);
        showModal(ui.confirm);
        confirmDone = v => { confirmDone = null; hideModal(ui.confirm); res(v); };
        ui.cOk.focus();
    });
}
ui.cOk.onclick = () => confirmDone && confirmDone(true);
ui.cCancel.onclick = () => confirmDone && confirmDone(false);
ui.confirm.addEventListener('click', e => { if (e.target === ui.confirm && confirmDone) confirmDone(false); });

// --- PAGE SIZE PICKER (custom menu instead of the native select) ---
const PAGE_GROUPS = [['A4', 'a4'], ['A3', 'a3'], ['A5', 'a5'], ['Letter', 'letter']];
const ORIENTS = [['p', 'Portrait'], ['l', 'Landscape'], ['auto', 'Auto orientation']];
let pageOpt = { fmt: 'a4', o: 'p' };   // default: A4 Portrait
try {
    const v = JSON.parse(localStorage.getItem('fs-page'));
    if (v && (v.fmt === 'fit' || (PAGE_GROUPS.some(g => g[1] === v.fmt) && ORIENTS.some(o => o[0] === v.o)))) pageOpt = v;
} catch {}
const pickBtn = $('page-size'), pickMenu = $('page-size-menu'), pickVal = $('page-size-value');
const optLabel = p => p.fmt === 'fit' ? 'Fit to image' : `${PAGE_GROUPS.find(g => g[1] === p.fmt)[0]} ${ORIENTS.find(o => o[0] === p.o)[1]}`;

(function buildPicker() {
    const add = (fmt, o, text) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'picker-item'; b.setAttribute('role', 'option');
        b.dataset.fmt = fmt; b.dataset.o = o; b.textContent = text;
        pickMenu.appendChild(b);
    };
    const group = t => { const g = document.createElement('div'); g.className = 'picker-group'; g.textContent = t; pickMenu.appendChild(g); };
    PAGE_GROUPS.forEach(([name, fmt]) => { group(name); ORIENTS.forEach(([o, label]) => add(fmt, o, label)); });
    group('Other');
    add('fit', '', 'Fit to image');
})();

function markPicker() {
    pickVal.textContent = optLabel(pageOpt);
    pickMenu.querySelectorAll('.picker-item').forEach(b => b.setAttribute('aria-selected', b.dataset.fmt === pageOpt.fmt && (pageOpt.fmt === 'fit' || b.dataset.o === pageOpt.o)));
}
function openPicker() {
    if (!pickMenu.hidden) return;
    pickMenu.classList.remove('closing', 'up');
    pickMenu.hidden = false;
    const r = pickBtn.getBoundingClientRect(), below = innerHeight - r.bottom - 100;
    const up = below < 300 && r.top > below;   // flip upward when there is no room below
    pickMenu.classList.toggle('up', up);
    pickMenu.style.maxHeight = Math.max(160, Math.min(380, (up ? r.top : below + 84) - 24)) + 'px';
    pickBtn.setAttribute('aria-expanded', 'true');
    pickAt = performance.now(); pickY = window.scrollY;
    const sel = pickMenu.querySelector('[aria-selected="true"]');
    if (sel) pickMenu.scrollTop = Math.max(0, sel.offsetTop - pickMenu.clientHeight / 2);
}
function closePicker() {
    if (pickMenu.hidden || pickMenu.classList.contains('closing')) return;
    pickMenu.classList.add('closing');
    pickBtn.setAttribute('aria-expanded', 'false');
    setTimeout(() => { pickMenu.hidden = true; pickMenu.classList.remove('closing'); }, 160);
}
pickBtn.onclick = () => pickMenu.hidden ? openPicker() : closePicker();
pickMenu.addEventListener('click', e => {
    const b = e.target.closest('.picker-item');
    if (!b) return;
    pageOpt = { fmt: b.dataset.fmt, o: b.dataset.o };
    try { localStorage.setItem('fs-page', JSON.stringify(pageOpt)); } catch {}
    markPicker(); closePicker();
});
document.addEventListener('pointerdown', e => { if (!pickMenu.hidden && !e.target.closest('.picker')) closePicker(); });
let pickAt = 0, pickY = 0;
window.addEventListener('scroll', () => { if (performance.now() - pickAt > 400 && Math.abs(window.scrollY - pickY) > 8) closePicker(); }, { passive: true });
window.addEventListener('resize', closePicker);
markPicker();

// --- SIZE SLIDER ---
const limitBytes = () => LIMITS_KB[+el.slider.value] * 1024;
const fmtLimit = b => b === Infinity ? 'Original quality' : 'Under ' + fmtSize(b);
function updateEstimate() {
    const lim = limitBytes();
    el.sizeLabel.textContent = fmtLimit(lim);
    el.slider.style.setProperty('--fill', (el.slider.value / el.slider.max * 100) + '%');
    const imgs = files.filter(f => f.kind === 'img'), docs = files.length - imgs.length;
    el.slider.disabled = files.length > 0 && !imgs.length;
    if (!files.length) { el.sizeEst.textContent = 'Add photos or documents to see the estimated size.'; return; }
    if (!imgs.length) { el.sizeEst.textContent = 'Documents keep their text, tables, images and charts, so the image size limit does not apply.'; return; }
    const total = imgs.reduce((n, f) => n + f.file.size, 0), overhead = 2048 + imgs.length * 600;
    const note = docs ? ` Documents add a little more.` : '';
    if (lim === Infinity || total + overhead <= lim) {
        el.sizeEst.textContent = `Estimated size: about ${fmtSize(total + overhead)}. Images keep full quality.${note}`;
    } else {
        const floor = imgs.length * 25 * 1024;
        const est = Math.max(Math.min(lim * 0.92, total), Math.min(floor, lim));
        el.sizeEst.textContent = floor > lim
            ? `${imgs.length} images may not fit under ${fmtSize(lim)}. Expect about ${fmtSize(floor)} at best.${note}`
            : `Estimated size: about ${fmtSize(est)}, never above ${fmtSize(lim)}.${note}`;
    }
}
el.slider.addEventListener('input', updateEstimate);

// --- CONVERT ---
el.convert.onclick = async () => {
    if (!files.length || busy) return;
    el.convert.disabled = true;
    setStatus('');
    showLoader(mode === 'img2pdf' ? 'Building PDF…' : 'Reading PDF…', 0);
    try {
        setStatus(mode === 'img2pdf' ? await imagesToPdf() : await pdfToImages(), 'ok');
    } catch (err) {
        console.error(err);
        setStatus(explain(err), 'err');
    } finally {
        files.forEach(f => { f.blocks = null; });   // free decoded document data once the conversion is over
        hideLoader();
        render();
    }
};

const E = (code, extra) => Object.assign(new Error(code), { code }, extra);

// Turn low-level failures into messages that say what actually went wrong.
function explain(err) {
    const n = err && err.name, c = err && err.code;
    if (n === 'PasswordException') return 'This PDF is password protected.';
    if (n === 'InvalidPDFException' || n === 'MissingPDFException') return 'This PDF looks damaged and could not be opened.';
    if (c === 'LIB') return 'The converter has not loaded yet. Connect to the internet once, then try again.';
    if (c === 'DOC') return `Couldn't read "${err.file || 'the file'}". It may be damaged, password protected, or in a format this app can't open.`;
    if (c === 'BIG') return `"${err.file || 'The file'}" has too much text to convert here (limit is about 2 MB of text).`;
    if (c === 'DECODE') return `Couldn't read "${err.file || 'an image'}". It may be damaged or in a format this browser can't open, such as HEIC.`;
    if (c === 'MEM' || err instanceof RangeError || /memory|allocat/i.test((err && err.message) || ''))
        return 'This device ran out of memory. Try fewer or smaller files, or move the size slider lower.';
    return 'Something went wrong. Please try again.';
}

// Libraries are loaded the first time they're needed (served from the offline copy when there is no network),
// so opening the app never waits on ~1 MB of scripts.
const LIBS = {
    jspdf: ['https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'],
    pdfjsLib: ['https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'],
    JSZip: ['https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'],
    XLSX: ['https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js']
};
const libLoads = {};
function loadLib(name) {
    if (window[name]) return Promise.resolve();
    if (libLoads[name]) return libLoads[name];
    return libLoads[name] = new Promise((res, rej) => {
        const t = setTimeout(() => { delete libLoads[name]; rej(E('LIB')); }, 20000);
        const sc = document.createElement('script');
        sc.src = LIBS[name][0]; sc.async = true;
        sc.onload = () => { clearTimeout(t); window[name] ? res() : (delete libLoads[name], rej(E('LIB'))); };
        sc.onerror = () => { clearTimeout(t); delete libLoads[name]; sc.remove(); rej(E('LIB')); };
        document.head.appendChild(sc);
    });
}
window.loadLib = loadLib;
const needLib = loadLib;
// Warm the PDF builder once the app is idle, so the first conversion starts instantly.
(window.requestIdleCallback || (f => setTimeout(f, 2500)))(() => {
    if (!(navigator.connection && navigator.connection.saveData)) loadLib('jspdf').catch(() => {});
}, { timeout: 6000 });

// Decode (EXIF-corrected) and draw onto a white canvas capped by side length AND pixel count,
// so huge photos never exceed what the device's canvas can hold.
async function loadToCanvas(file, maxSide, fx, maxPixels = 8e6) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch {
        try {
            bmp = await new Promise((res, rej) => {
                const img = new Image(), u = URL.createObjectURL(file);
                img.onload = () => { URL.revokeObjectURL(u); res(img); };
                img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('decode')); };
                img.src = u;
            });
        } catch { throw E('DECODE', { file: file.name }); }
    }
    const w0 = bmp.width, h0 = bmp.height;
    if (!w0 || !h0) throw E('DECODE', { file: file.name });
    const k = Math.min(1, maxSide / Math.max(w0, h0), Math.sqrt(maxPixels / (w0 * h0)));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
    const ctx = c.getContext('2d');
    if (!ctx) { if (bmp.close) bmp.close(); throw E('MEM'); }
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    return applyFx(c, fx);
}

// toDataURL silently returns an empty result when a canvas is too big for the device; shrink and retry.
function jpegUrl(c, q) {
    for (let i = 0; i < 4; i++) {
        const url = c.toDataURL('image/jpeg', q);
        if (url.length > 64) { const r = { url, w: c.width, h: c.height }; if (i) c.width = 0; return r; }
        const n = document.createElement('canvas');
        n.width = Math.max(1, Math.round(c.width * 0.7)); n.height = Math.max(1, Math.round(c.height * 0.7));
        n.getContext('2d').drawImage(c, 0, 0, n.width, n.height);
        if (i) c.width = 0;
        c = n;
    }
    throw E('MEM');
}

// Binary-search the best JPEG quality that fits the byte budget; shrink the image only if quality alone can't.
function encodeToBudget(canvas, budget) {
    let c = canvas;
    for (let round = 0; round < 6; round++) {
        let lo = 0.3, hi = 0.85, best = null;
        for (let i = 0; i < 4; i++) {
            const q = (lo + hi) / 2, r = jpegUrl(c, q);
            if ((r.url.length * 3) / 4 <= budget) { best = r; lo = q; } else hi = q;
        }
        if (best) { if (c !== canvas) c.width = 0; return best; }
        if (Math.max(c.width, c.height) <= 400) break;
        const n = document.createElement('canvas');
        n.width = Math.round(c.width * 0.8); n.height = Math.round(c.height * 0.8);
        n.getContext('2d').drawImage(c, 0, 0, n.width, n.height);
        if (c !== canvas) c.width = 0;
        c = n;
    }
    const r = jpegUrl(c, 0.3);
    if (c !== canvas) c.width = 0;
    return r;
}

async function imagesToPdf() {
    await needLib('jspdf');
    const { jsPDF } = window.jspdf;
    const limit = limitBytes(), fit = pageOpt.fmt === 'fit';
    const imgs = files.filter(f => f.kind === 'img');
    const total = imgs.reduce((n, f) => n + f.file.size, 0) || 1;
    const overhead = 2048 + imgs.length * 600;
    const original = !imgs.length || limit === Infinity || total + overhead <= limit;
    const tries = original ? 1 : 3;
    let scale = 0.92, blob, skipped = [], lastErr = null;

    for (let t = 0; t < tries; t++) {
        let doc;
        skipped = [];
        const newPage = (format, orient) => {
            if (!doc) doc = new jsPDF({ unit: 'pt', format, orientation: orient, compress: true });
            else doc.addPage(format, orient);
            return doc;
        };
        for (let i = 0; i < files.length; i++) {
            const item = files[i];
            showLoader(`${t ? 'Shrinking, attempt ' + (t + 1) + ': ' : ''}${item.kind === 'doc' ? 'document' : 'image'} ${i + 1} of ${files.length}…`, ((t * files.length + i) / (tries * files.length)) * 100);
            await tick();
            try {
                if (item.kind === 'doc') {
                    if (!item.blocks) item.blocks = await DocConv.toBlocks(item.file, item.ext, p => showLoader(`Reading "${item.file.name}" · ${p}%`, ((t * files.length + i) / (tries * files.length)) * 100));
                    await DocConv.render(item.blocks, { newPage, pageOpt });
                    continue;
                }
                const canvas = await loadToCanvas(item.file, original ? 3300 : 1600, item.fx, original ? 9e6 : 4e6);
                const out = original ? jpegUrl(canvas, 0.9) : encodeToBudget(canvas, Math.max(8 * 1024, (limit - overhead) * scale * (item.file.size / total)));
                canvas.width = canvas.height = 0;

                let pw, ph;
                if (fit) { const k = 842 / Math.max(out.w, out.h); pw = out.w * k; ph = out.h * k; }
                const orient = (fit || pageOpt.o === 'auto') ? (out.w > out.h ? 'l' : 'p') : pageOpt.o;
                const format = fit ? [Math.min(pw, ph), Math.max(pw, ph)] : pageOpt.fmt;
                const d = newPage(format, orient);
                const W = d.internal.pageSize.getWidth(), H = d.internal.pageSize.getHeight();
                const r = Math.min(W / out.w, H / out.h), w = out.w * r, h = out.h * r;
                d.addImage(out.url, 'JPEG', (W - w) / 2, (H - h) / 2, w, h, undefined, 'FAST');
            } catch (err) {
                // One unreadable file should not sink the whole PDF: skip it and report it.
                if (['DECODE', 'DOC', 'BIG'].includes(err.code)) { skipped.push(err.file || item.file.name || `item ${i + 1}`); lastErr = err; continue; }
                throw err;
            }
        }
        if (!doc) throw lastErr || E('DECODE', { file: skipped[0] });
        blob = doc.output('blob');
        doc = null;
        if (original || blob.size <= limit) break;
        scale *= Math.min(0.85, (limit / blob.size) * 0.95);
    }
    showLoader('Saving…', 100);
    const name = cleanName(el.name.value, 'converted_document') + '.pdf';
    await saveFile(blob, name, 'To PDF');
    let msg = `Saved ${name} (${fmtSize(blob.size)})`;
    if (!original && blob.size > limit) msg += `. This many pages can't go under ${fmtSize(limit)}; pick a higher limit`;
    if (skipped.length) msg += `. Skipped ${skipped.length} unreadable file${skipped.length > 1 ? 's' : ''}: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? '…' : ''}`;
    return msg;
}

async function pdfToImages() {
    await needLib('pdfjsLib');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const file = files[0].file;
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
    const base = cleanName(el.name.value || file.name, 'document');
    const n = pdf.numPages, out = [];
    try {
        for (let p = 1; p <= n; p++) {
            showLoader(`Rendering page ${p} of ${n}…`, ((p - 1) / n) * 100);
            await tick();
            const page = await pdf.getPage(p);
            const v1 = page.getViewport({ scale: 1 });
            let scale = Math.min(2, Math.sqrt(8e6 / (v1.width * v1.height))), blob = null;
            for (let a = 0; a < 3 && !blob; a++) {   // retry smaller if the device can't allocate the canvas
                const vp = page.getViewport({ scale });
                const c = document.createElement('canvas');
                c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
                try {
                    await page.render({ canvasContext: c.getContext('2d'), viewport: vp, background: '#ffffff' }).promise;
                    blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
                } finally { c.width = c.height = 0; }
                if (!blob) scale *= 0.7;
            }
            page.cleanup();
            if (!blob) throw E('MEM');
            out.push({ blob, name: n > 1 ? `${base}_${String(p).padStart(String(n).length, '0')}.jpg` : `${base}.jpg` });
        }
    } finally { pdf.destroy(); }

    if (n > 1 && !window.cordova && window.JSZip) {
        showLoader('Zipping…', 100);
        const zip = new JSZip();
        out.forEach(o => zip.file(o.name, o.blob));
        const zb = await zip.generateAsync({ type: 'blob', compression: 'STORE' });   // JPEGs don't shrink; skip the slow deflate
        await saveFile(zb, `${base}.zip`, 'PDF to JPG');
        return `Saved ${n} pages as ${base}.zip`;
    }
    for (const o of out) await saveFile(o.blob, o.name, 'PDF to JPG');
    return n > 1 ? `Saved ${n} images` : `Saved ${out[0].name}`;
}

// --- SAVING ---
function saveFile(blob, name, sub) {
    const url = URL.createObjectURL(blob);
    addHistory({ id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), name, size: blob.size, ts: Date.now() }, blob);

    if (!window.cordova) {
        const a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return Promise.resolve();
    }
    // Cordova: write to FileStudio/<sub>/<name>
    const getDir = (parent, dirName) => new Promise((res, rej) => parent.getDirectory(dirName, { create: true }, res, rej));
    return new Promise((res, rej) => window.resolveLocalFileSystemURL(cordova.file.externalRootDirectory, res, rej))
        .then(root => getDir(root, 'FileStudio')).then(d => getDir(d, sub))
        .then(d => new Promise((res, rej) => d.getFile(name, { create: true, exclusive: false }, res, rej)))
        .then(fe => new Promise((res, rej) => fe.createWriter(w => { w.onwriteend = res; w.onerror = rej; w.write(blob); }, rej)))
        .catch(e => { throw Object.assign(new Error('Storage error. Check app permissions.'), { cause: e }); });
}

// --- HISTORY (persistent in IndexedDB, survives browser restarts) ---
const DB_NAME = 'filestudio', META = 'meta', BLOBS = 'blobs';
let dbp;
function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
        if (!window.indexedDB) return rej(new Error('no idb'));
        const r = indexedDB.open(DB_NAME, 2);
        r.onupgradeneeded = () => {
            const d = r.result, t = r.transaction;
            if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'id' });
            if (!d.objectStoreNames.contains(BLOBS)) d.createObjectStore(BLOBS, { keyPath: 'id' });
            if (d.objectStoreNames.contains('history')) {   // v1 kept each whole file inside its record: split them so start-up only reads the small list
                const meta = t.objectStore(META), blobs = t.objectStore(BLOBS);
                t.objectStore('history').openCursor().onsuccess = ev => {
                    const c = ev.target.result;
                    if (!c) { d.deleteObjectStore('history'); return; }
                    const { blob, ...m } = c.value;
                    if (blob) { m.size = m.size || blob.size; blobs.put({ id: m.id, blob }); }
                    meta.put(m);
                    c.continue();
                };
            }
        };
        r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); dbp = null; }; res(r.result); };
        r.onerror = () => { dbp = null; rej(r.error); };
    });
    return dbp;
}
async function tx(names, mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
        const t = d.transaction(names, mode), out = fn(t);
        t.oncomplete = () => res(out && out.result);
        t.onerror = t.onabort = () => rej(t.error);
    });
}
const sessionBlobs = new Map();   // files that could not be written to disk stay available until the tab closes
async function getBlob(id) {
    if (sessionBlobs.has(id)) return sessionBlobs.get(id);
    try { const r = await tx(BLOBS, 'readonly', t => t.objectStore(BLOBS).get(id)); return r && r.blob; } catch { return null; }
}
async function loadHistory() {
    try { history = (await tx(META, 'readonly', t => t.objectStore(META).getAll())) || []; } catch { history = []; }
    history.sort((a, b) => b.ts - a.ts);
    renderHistory();
}
async function addHistory(item, blob) {
    history.unshift(item);
    renderHistory();
    for (let attempt = 0; attempt < 6; attempt++) {
        try {
            await tx([META, BLOBS], 'readwrite', t => { t.objectStore(BLOBS).put({ id: item.id, blob }); t.objectStore(META).put(item); });
            sessionBlobs.delete(item.id);
            await enforceLimit(item.id);
            if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // ask the browser not to evict
            return;
        } catch (e) {
            // Browser is out of space: drop the oldest saved file and try again.
            const oldest = history.filter(h => h.id !== item.id).sort((a, b) => a.ts - b.ts)[0];
            if (e && e.name === 'QuotaExceededError' && oldest) { await removeHistory([oldest.id]); continue; }
            console.warn('History not saved to disk', e);
            break;
        }
    }
    sessionBlobs.set(item.id, blob);
    setStatus('Converted and downloaded, but the browser had no room to keep it in history.', 'warn');
}

const STORAGE_STEPS = [50, 100, 250, 500, 1024, 2048, 5120].map(m => m * 1048576);
let storageLimit = STORAGE_STEPS[3], siteQuota = 0;
try { const v = +localStorage.getItem('fs-storage-limit'); if (STORAGE_STEPS.includes(v)) storageLimit = v; } catch {}
ui.stSlider.value = STORAGE_STEPS.indexOf(storageLimit);
const histTotal = () => history.reduce((n, h) => n + h.size, 0);

// Ids to delete, oldest first, until history fits under `limit` (never the file just saved).
function overflow(limit, keepId) {
    let total = histTotal();
    const del = [];
    for (const h of [...history].sort((a, b) => a.ts - b.ts)) {
        if (total <= limit) break;
        if (h.id === keepId) continue;
        del.push(h.id); total -= h.size;
    }
    return del;
}
async function enforceLimit(keepId) {
    const del = overflow(storageLimit, keepId);
    if (del.length) {
        await removeHistory(del);
        setStatus(`Storage limit reached: removed ${del.length} oldest file${del.length > 1 ? 's' : ''} from history.`, 'warn');
    }
    if (histTotal() > storageLimit) setStatus('This file is larger than your storage limit. Raise the limit in History.', 'warn');
}
function updateStorageUI() {
    const used = histTotal(), pct = Math.min(100, used / storageLimit * 100), near = pct >= 90;
    ui.stLabel.textContent = fmtSize(storageLimit);
    ui.stSlider.style.setProperty('--fill', (ui.stSlider.value / ui.stSlider.max * 100) + '%');
    ui.stFill.style.width = pct + '%';
    ui.stFill.className = near ? 'hot' : '';
    ui.stUsage.textContent = `${fmtSize(used)} of ${fmtSize(storageLimit)} used` + (siteQuota ? ` · your browser allows about ${fmtSize(siteQuota)} for this site` : '');
    ui.stWarn.className = 'storage-warning' + (near ? ' hot' : '');
    ui.stWarn.textContent = near
        ? '⚠️ Almost full. Your next conversion will delete the oldest files to make room.'
        : `⚠️ Storage limit is ${fmtSize(storageLimit)}. When it fills up, the oldest files are deleted first to make room for new ones.`;
}
ui.stSlider.addEventListener('input', () => { ui.stLabel.textContent = fmtSize(STORAGE_STEPS[+ui.stSlider.value]); });
ui.stSlider.addEventListener('change', async () => {
    const lim = STORAGE_STEPS[+ui.stSlider.value], del = overflow(lim);
    if (del.length && !(await askConfirm('Lower storage limit?', `This deletes the ${del.length} oldest file${del.length > 1 ? 's' : ''} to fit under ${fmtSize(lim)}.`, 'Delete and apply'))) {
        ui.stSlider.value = STORAGE_STEPS.indexOf(storageLimit); updateStorageUI(); return;
    }
    storageLimit = lim;
    try { localStorage.setItem('fs-storage-limit', String(lim)); } catch {}
    if (del.length) await removeHistory(del); else updateStorageUI();
});
if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(e => { siteQuota = e.quota || 0; updateStorageUI(); }).catch(() => {});

async function removeHistory(ids) {
    history = history.filter(h => !ids.includes(h.id));
    renderHistory();
    ids.forEach(id => sessionBlobs.delete(id));
    try { await tx([META, BLOBS], 'readwrite', t => ids.forEach(id => { t.objectStore(META).delete(id); t.objectStore(BLOBS).delete(id); })); } catch {}
}
el.clearHist.onclick = async () => { if (history.length && await askConfirm('Delete all files?', `${history.length} saved file${history.length > 1 ? 's' : ''} will be removed from this browser. This can't be undone.`)) removeHistory(history.map(h => h.id)); };

function download(item, blob) {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = item.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
}

const CAN_SHARE = (() => { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.pdf', { type: 'application/pdf' })] })); } catch { return false; } })();
function renderHistory() {
    el.histList.textContent = '';
    updateStorageUI();
    const total = history.reduce((n, h) => n + h.size, 0);
    el.histMeta.textContent = history.length ? `${history.length} file${history.length > 1 ? 's' : ''} · ${fmtSize(total)}` : '';
    el.clearHist.hidden = !history.length;
    if (!history.length) {
        const d = document.createElement('div');
        d.className = 'empty-history'; d.textContent = 'Nothing converted yet. Files you convert are saved here.';
        el.histList.appendChild(d);
        return;
    }
    history.forEach(item => {
        const row = document.createElement('div');
        row.className = 'history-item';
        const info = document.createElement('div');
        info.className = 'history-info';
        const n = document.createElement('span'); n.className = 'history-name'; n.textContent = item.name;
        const d = new Date(item.ts);
        const t = document.createElement('span'); t.className = 'history-time';
        t.textContent = `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${fmtSize(item.size)}`;
        info.append(n, t);
        row.append(info);

        const btn = (label, cls, fn, aria) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'history-action ' + cls; b.textContent = label; b.onclick = fn;
            if (aria) b.setAttribute('aria-label', aria);
            return b;
        };
        if (CAN_SHARE) row.append(btn('Share', 'alt', async () => { const b = await getBlob(item.id); if (b) navigator.share({ files: [new File([b], item.name, { type: b.type })] }).catch(() => {}); }));
        row.append(btn('Save', '', async () => { const b = await getBlob(item.id); if (b) download(item, b); else setStatus('That file is no longer stored.', 'err'); }));
        row.append(btn('🗑', 'alt', () => removeHistory([item.id]), 'Delete ' + item.name));
        el.histList.appendChild(row);
    });
}

function openHistory() { renderHistory(); showModal(el.modal); updateNav(true); el.closeHist.focus(); }
function closeHistory() { hideModal(el.modal); updateNav(false); el.navHist.focus(); }
el.closeHist.onclick = closeHistory;
$('done-history').onclick = closeHistory;
$('done-edit').onclick = () => closeEditor();
el.modal.addEventListener('click', e => { if (e.target === el.modal) closeHistory(); });
function closeTop() {
    if (!pickMenu.hidden) { closePicker(); return true; }
    if (confirmDone) { confirmDone(false); return true; }
    if (ui.edit.classList.contains('active')) { closeEditor(); return true; }
    if (clModal.classList.contains('active')) { closeChangelog(); return true; }
    if (el.modal.classList.contains('active')) { closeHistory(); return true; }
    return false;
}
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeTop(); });
document.addEventListener('backbutton', e => { if (closeTop()) e.preventDefault(); }, false);

// Stop the browser from opening a file that is dropped outside the drop zone.
['dragover', 'drop'].forEach(t => window.addEventListener(t, e => e.preventDefault()));

// --- WHAT'S NEW (version button + changelog sheet) ---
const CL = window.CHANGELOG || { version: '?', date: '', items: [] };
const clModal = $('changelog-modal'), clBody = $('changelog-body');
let clNerd = false;
$('version-btn').textContent = `v${CL.version} · What's new`;
function renderChangelog() {
    $('changelog-sub').textContent = `Version ${CL.version}${CL.date ? ' · ' + CL.date : ''}`;
    $('cl-simple').setAttribute('aria-pressed', !clNerd); $('cl-nerd').setAttribute('aria-pressed', clNerd);
    clBody.textContent = '';
    [['big', 'Biggest changes'], ['mid', 'Useful improvements'], ['small', 'Small touches']].forEach(([lvl, label]) => {
        const items = CL.items.filter(i => i.level === lvl);
        if (!items.length) return;
        const hd = document.createElement('h3'); hd.className = 'cl-head'; hd.textContent = label; clBody.appendChild(hd);
        items.forEach(it => {
            const d = document.createElement('div'); d.className = 'cl-item';
            const t = document.createElement('strong'); t.textContent = it.title;
            const p = document.createElement('p'); p.textContent = it.simple;
            d.append(t, p);
            if (clNerd && it.nerd) { const n = document.createElement('p'); n.className = 'cl-nerd'; n.textContent = it.nerd; d.appendChild(n); }
            clBody.appendChild(d);
        });
    });
}
function openChangelog() { renderChangelog(); clBody.scrollTop = 0; showModal(clModal); $('close-changelog').focus(); }
function closeChangelog() { hideModal(clModal); }
$('version-btn').onclick = openChangelog;
$('close-changelog').onclick = closeChangelog;
$('done-changelog').onclick = closeChangelog;
clModal.addEventListener('click', e => { if (e.target === clModal) closeChangelog(); });
$('cl-simple').onclick = () => { clNerd = false; renderChangelog(); };
$('cl-nerd').onclick = () => { clNerd = true; renderChangelog(); };

[[el.modal, closeHistory], [ui.edit, closeEditor], [clModal, closeChangelog]].forEach(([m, close]) => {
    swipe([m.querySelector('.grabber'), m.querySelector('.modal-header')], { box: m.querySelector('.modal-content'), dir: 1, onDismiss: close, reset: false });
});
swipe($('install-banner'), { box: $('install-banner'), dir: 1, threshold: 60, base: 'translateX(-50%)', onDismiss: () => $('install-dismiss').onclick() });
swipe($('update-banner'), { box: $('update-banner'), dir: 1, threshold: 60, base: 'translateX(-50%)', onDismiss: () => $('update-later').onclick() });

setMode('img2pdf');
loadHistory().finally(hideSplash);

// --- OFFLINE APP (PWA) ---
const netPill = $('net-pill'), installBtn = $('install-btn');
function updateNet() {
    netPill.hidden = navigator.onLine && !netPill.dataset.ready;
    if (!navigator.onLine) { netPill.textContent = 'Offline: everything still works'; netPill.className = 'net-pill off'; netPill.hidden = false; }
    else if (netPill.dataset.ready) { netPill.textContent = 'Ready to use offline'; netPill.className = 'net-pill ok'; }
}
window.addEventListener('online', updateNet);
window.addEventListener('offline', updateNet);

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    const reg = () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r0 => { watchUpdates(r0); return navigator.serviceWorker.ready; }).then(async r => {
        const need = ['pdf.min.js', 'pdf.worker.min.js', 'jspdf.umd.min.js', 'jszip.min.js'];
        let ready = false;
        for (const k of await caches.keys()) {
            if (!k.startsWith('filestudio-')) continue;
            const have = (await (await caches.open(k)).keys()).map(q => q.url);
            if (need.every(n => have.some(u => u.endsWith(n)))) ready = true;
        }
        if (ready) { netPill.dataset.ready = '1'; updateNet(); setTimeout(() => { if (navigator.onLine) netPill.hidden = true; }, 6000); }
        if (navigator.onLine && r.active) r.active.postMessage('warm');
    }).catch(e => console.warn('Offline mode unavailable', e));
    if (document.readyState === 'complete') reg(); else window.addEventListener('load', reg, { once: true });
}

// --- INSTALL (rebuilt: real native app install only, consistent popup & header button) ---
let installEvt = window.__bip || null;
const banner = $('install-banner'), installMsg = $('install-msg'), chip = $('install-chip');
const isInstalled = () => (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    navigator.standalone === true
);
const canInstallHere = () => !isInstalled() && !window.cordova && /^https?:$/.test(location.protocol);
const laterNow = () => { try { return sessionStorage.getItem('fs-install-later') === '1'; } catch { return false; } };

function hideInstallBanner() {
    banner.hidden = true;
    document.body.classList.remove('has-banner');
}

function showInstallBanner() {
    if (!canInstallHere() || !installEvt || !$('update-banner').hidden) return;
    installMsg.textContent = 'Install as a real app and use it offline.';
    installBtn.hidden = false;
    banner.hidden = false;
    document.body.classList.add('has-banner');
}

function syncInstallUI(allowPopup) {
    const ready = canInstallHere() && !!installEvt;
    chip.hidden = !ready;
    if (!ready) {
        hideInstallBanner();
        return;
    }
    if (allowPopup && !laterNow() && $('update-banner').hidden) {
        showInstallBanner();
    }
}

async function triggerInstall() {
    if (!installEvt) {
        syncInstallUI(false);
        return;
    }
    const ev = installEvt;
    installEvt = null;
    window.__bip = null;
    try {
        await ev.prompt();
        const choice = await ev.userChoice;
        hideInstallBanner();
        chip.hidden = true;
        if (choice && choice.outcome === 'accepted') {
            setStatus('Installing Filestudio…', 'ok');
        }
    } catch {
        hideInstallBanner();
        chip.hidden = true;
    }
}

function dismissInstallBanner() {
    hideInstallBanner();
    try { sessionStorage.setItem('fs-install-later', '1'); } catch {}
}

chip.onclick = triggerInstall;
installBtn.onclick = triggerInstall;
$('install-dismiss').onclick = dismissInstallBanner;

function onBipEvent(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.prompt) installEvt = e;
    else if (window.__bip) installEvt = window.__bip;
    syncInstallUI(true);
}

window.addEventListener('beforeinstallprompt', onBipEvent);
window.addEventListener('fs:bip-ready', () => onBipEvent(window.__bip));
window.addEventListener('appinstalled', () => {
    installEvt = null;
    window.__bip = null;
    hideInstallBanner();
    chip.hidden = true;
    setStatus('Filestudio installed!', 'ok');
});

// If beforeinstallprompt fired before script.js loaded, surface the button immediately and popup after splash
syncInstallUI(false);
if (installEvt) setTimeout(() => syncInstallUI(true), 2200);

// --- UPDATES (a pop-up when a new version is waiting) ---
const upBanner = $('update-banner');
const hadController = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
let waitingSW = null, reloadingForUpdate = false;
function showUpdate(w) {
    waitingSW = w;
    hideInstallBanner();
    upBanner.hidden = false;
    document.body.classList.add('has-banner');
}
function watchUpdates(reg) {
    const check = () => { if (navigator.onLine) reg.update().catch(() => {}); };
    const sync = () => { if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting); };
    sync();
    reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') sync(); });
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 30 * 60 * 1000);
    check();
}
$('update-later').onclick = () => { upBanner.hidden = true; document.body.classList.remove('has-banner'); };
$('update-btn').onclick = async () => {
    if (!waitingSW) return;
    if (busy) { setStatus('Finish the conversion first, then update.', 'warn'); return; }
    if (files.length && !(await askConfirm('Update now?', 'The app will restart and the files you selected will be removed. Your History stays safe.', 'Update', false))) return;
    try { sessionStorage.setItem('fs-updated', '1'); } catch {}
    waitingSW.postMessage('skip');
};
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadingForUpdate) return;
    reloadingForUpdate = true;
    location.reload();
});
try { if (sessionStorage.getItem('fs-updated')) { sessionStorage.removeItem('fs-updated'); setTimeout(() => setStatus(`Updated to version ${CL.version}`, 'ok'), 900); } } catch {}
updateNet();
