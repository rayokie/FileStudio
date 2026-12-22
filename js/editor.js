'use strict';
// FSEditor: full-screen image studio with three tools + smooth pinch/wheel zoom & free pan.
//   Enhance - one-tap looks (Auto, Document, Magic colour, Clean B&W) + brightness / contrast / sharpness. Non-destructive (stored as fx).
//   Crop    - finds the page edges by itself, lets you drag the 4 corners or 4 edge handles (with a zoom loupe), then flattens the perspective.
//   Erase   - paint over something to remove it. Built-in engine (0 MB) or the optional offline AI engine (MI-GAN, ~80 MB, downloaded once).
// Crop and Erase change the picture itself; every such change can be undone. script.js hands in the app hooks through init().
(() => {
    const $ = id => document.getElementById(id);
    const BASE = (() => { try { return document.currentScript.src.replace(/[^/]*$/, ''); } catch { return 'js/'; } })();
    const PRESETS = [['none', 'Original'], ['auto', 'Auto'], ['doc', 'Document'], ['color', 'Magic colour'], ['bw', 'Clean B&W']];
    const MIN_ZOOM = 0.5, MAX_ZOOM = 6;
    let H = null;                      // hooks from script.js
    const S = {
        i: -1, f: null, mode: 'enhance', base: null, full: null, mask: null, strokes: [], quad: null,
        disp: { x: 0, y: 0, w: 1, h: 1 }, view: { zoom: 1, panX: 0, panY: 0 },
        token: 0, engine: 'quick', busy: false, comparing: false, dl: null,
        drag: -1, dragEdge: -1, dragEdgeStart: null, dragEdgeQuad: null,
        panning: false, panStart: null, pinch: null, pointers: new Map(), lastTap: 0,
        skipAutoDetectOnce: false,
        batch: { active: false, quads: new Map(), reviewed: new Set(), notifDismissed: false }
    };
    const els = {};
    const loaded = {};
    const loadScript = (key, src, global) => loaded[key] || (loaded[key] = window[global] ? Promise.resolve() : new Promise((res, rej) => {
        const s = document.createElement('script'); s.src = src; s.async = true;
        s.onload = () => window[global] ? res() : (delete loaded[key], rej(new Error(key + ' did not load')));
        s.onerror = () => { delete loaded[key]; s.remove(); rej(new Error('Could not load ' + key + ' (open the app online once)')); };
        document.head.appendChild(s);
    }));
    const scan = () => loadScript('scan', BASE + 'scanner.js', 'FSScan');
    const inpaint = () => loadScript('inpaint', BASE + 'inpaint.js', 'FSInpaint');

    function cache() {
        ['studio', 'st-close', 'st-done', 'st-title', 'st-sub', 'st-prev', 'st-next', 'st-stage', 'st-canvas', 'st-over', 'st-loupe', 'st-compare', 'st-busy', 'st-busy-t',
            'st-presets', 'st-br', 'st-ct', 'st-sh', 'st-reset', 'st-all', 'st-undo', 'st-autocrop', 'st-auto', 'st-full', 'st-rotl', 'st-rotr', 'st-apply-crop', 'st-hint',
            'st-brush', 'st-stroke-undo', 'st-clear', 'st-eng-quick', 'st-eng-ai', 'st-ai-note', 'st-ai-dl', 'st-ai-prog', 'st-ai-fill', 'st-remove',
            'st-zoom-out', 'st-zoom-pct', 'st-zoom-in', 'st-zoom-fit',
            'st-check-all', 'st-batch-bar', 'st-batch-prog', 'st-batch-next', 'st-batch-cancel',
            'st-batch-notif', 'st-batch-notif-title', 'st-batch-notif-sub', 'st-batch-apply-all', 'st-batch-keep'].forEach(id => els[id] = $(id));
        els.canvas = els['st-canvas']; els.over = els['st-over']; els.stage = els['st-stage'];
    }
    const fx = () => S.f.fx;
    const setBusy = (on, text) => { S.busy = on; els['st-busy'].hidden = !on; if (text) els['st-busy-t'].textContent = text; };
    const say = t => { els['st-sub'].textContent = t || ''; };
    const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

    // ------------------------------------------------------------------ viewport transform (zoom + free pan)
    function applyTransform() {
        const { zoom, panX, panY } = S.view;
        const tf = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${zoom.toFixed(4)})`;
        for (const c of [els.canvas, els.over]) {
            if (!c) continue;
            c.style.transformOrigin = '0 0';
            c.style.transform = tf;
        }
        if (els['st-zoom-pct']) els['st-zoom-pct'].textContent = Math.round(zoom * 100) + '%';
        if (els['st-zoom-fit']) els['st-zoom-fit'].hidden = (Math.abs(zoom - 1) < 0.02 && Math.abs(panX) < 2 && Math.abs(panY) < 2);
        if (els.stage) els.stage.classList.toggle('is-zoomed', zoom > 1.02 || Math.abs(panX) > 2 || Math.abs(panY) > 2);
    }

    function resetView() {
        S.view = { zoom: 1, panX: 0, panY: 0 };
        applyTransform();
        drawOver();
    }

    function clampPan() {
        if (!els.stage) return;
        const r = els.stage.getBoundingClientRect();
        const scaledW = S.disp.w * S.view.zoom, scaledH = S.disp.h * S.view.zoom;
        // Allow free repositioning while keeping at least 48px of the image reachable inside the stage
        const minX = -S.disp.x - scaledW + 48, maxX = r.width - S.disp.x - 48;
        const minY = -S.disp.y - scaledH + 48, maxY = r.height - S.disp.y - 48;
        S.view.panX = Math.max(minX, Math.min(maxX, S.view.panX));
        S.view.panY = Math.max(minY, Math.min(maxY, S.view.panY));
    }

    function zoomAt(clientX, clientY, targetZoom) {
        if (!els.stage || !S.base) return;
        const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
        const r = els.stage.getBoundingClientRect();
        const sx = clientX - r.left, sy = clientY - r.top;
        // Local point on unscaled canvas
        const lx = (sx - (S.disp.x + S.view.panX)) / S.view.zoom;
        const ly = (sy - (S.disp.y + S.view.panY)) / S.view.zoom;
        S.view.zoom = nextZoom;
        S.view.panX = sx - S.disp.x - lx * nextZoom;
        S.view.panY = sy - S.disp.y - ly * nextZoom;
        clampPan();
        applyTransform();
        drawOver();
    }

    function zoomByStep(mult) {
        if (!els.stage) return;
        const r = els.stage.getBoundingClientRect();
        zoomAt(r.left + r.width / 2, r.top + r.height / 2, S.view.zoom * mult);
    }

    // ------------------------------------------------------------------ layout + drawing
    function fit() {
        if (!S.base) return;
        const r = els.stage.getBoundingClientRect(), pad = 16, aw = Math.max(40, r.width - pad * 2), ah = Math.max(40, r.height - pad * 2);
        const k = Math.min(aw / S.base.width, ah / S.base.height), w = Math.round(S.base.width * k), h = Math.round(S.base.height * k);
        S.disp = { x: Math.round((r.width - w) / 2), y: Math.round((r.height - h) / 2), w, h };
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        for (const c of [els.canvas, els.over]) { c.style.left = S.disp.x + 'px'; c.style.top = S.disp.y + 'px'; c.style.width = w + 'px'; c.style.height = h + 'px'; }
        els.over.width = Math.round(w * dpr); els.over.height = Math.round(h * dpr); S.dpr = dpr;
        S.view = { zoom: 1, panX: 0, panY: 0 };
        applyTransform();
        drawMain(); drawOver();
    }
    let raf = 0;
    function releaseCanvas(canvas) {
        if (!canvas) return;
        try { canvas.width = 0; canvas.height = 0; } catch {}
    }
    function releaseWorkingImages() {
        cancelAnimationFrame(raf); raf = 0;
        [S.base, S.full, S.mask, els.canvas, els.over].forEach(releaseCanvas);
        S.base = S.full = S.mask = null;
        S.strokes.length = 0;
        S.quad = null;
    }
    function drawMain() {
        if (!S.base) return;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
            const c = els.canvas; c.width = S.base.width; c.height = S.base.height;
            const x = c.getContext('2d'); x.drawImage(S.base, 0, 0);
            if (S.mode === 'enhance' && !S.comparing) window.FSFx.apply(c, fx());
        });
    }
    function drawOver() {
        if (!els.over) return;
        const o = els.over, x = o.getContext('2d'), w = S.disp.w, h = S.disp.h, d = S.dpr || 1;
        const invZ = 1 / Math.max(0.5, S.view.zoom);
        x.setTransform(d, 0, 0, d, 0, 0); x.clearRect(0, 0, w, h);
        if (S.mode === 'crop' && S.quad) {
            const p = S.quad.map(q => ({ x: q.x * w, y: q.y * h }));
            x.fillStyle = 'rgba(0,0,0,0.48)'; x.beginPath(); x.rect(0, 0, w, h);
            x.moveTo(p[0].x, p[0].y); for (let i = 3; i >= 0; i--) x.lineTo(p[i].x, p[i].y); x.closePath(); x.fill('evenodd');
            x.strokeStyle = '#fff'; x.lineWidth = 2 * invZ; x.beginPath(); p.forEach((q, i) => i ? x.lineTo(q.x, q.y) : x.moveTo(q.x, q.y)); x.closePath(); x.stroke();
            // Rule-of-thirds guides inside the page
            x.strokeStyle = 'rgba(255,255,255,0.35)'; x.lineWidth = 1 * invZ; x.beginPath();
            for (const t of [1 / 3, 2 / 3]) {
                x.moveTo(p[0].x + (p[1].x - p[0].x) * t, p[0].y + (p[1].y - p[0].y) * t); x.lineTo(p[3].x + (p[2].x - p[3].x) * t, p[3].y + (p[2].y - p[3].y) * t);
                x.moveTo(p[0].x + (p[3].x - p[0].x) * t, p[0].y + (p[3].y - p[0].y) * t); x.lineTo(p[1].x + (p[2].x - p[1].x) * t, p[1].y + (p[2].y - p[1].y) * t);
            }
            x.stroke();
            // 4 edge midpoint pill handles for straight-edge fine tuning
            for (let i = 0; i < 4; i++) {
                const a = p[i], b = p[(i + 1) % 4];
                const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
                const ang = Math.atan2(b.y - a.y, b.x - a.x);
                x.save();
                x.translate(mx, my); x.rotate(ang);
                const hw = 14 * invZ, hh = 5 * invZ;
                x.fillStyle = i === S.dragEdge ? '#2563eb' : '#ffffff';
                x.strokeStyle = '#2563eb'; x.lineWidth = 2 * invZ;
                x.beginPath();
                x.roundRect ? x.roundRect(-hw, -hh, hw * 2, hh * 2, hh) : x.rect(-hw, -hh, hw * 2, hh * 2);
                x.fill(); x.stroke();
                x.restore();
            }
            // 4 corner handles (zoom-compensated radius)
            p.forEach((q, i) => {
                x.beginPath(); x.arc(q.x, q.y, (i === S.drag ? 14 : 11) * invZ, 0, Math.PI * 2);
                x.fillStyle = i === S.drag ? '#2563eb' : '#fff'; x.fill();
                x.lineWidth = 2.8 * invZ; x.strokeStyle = '#2563eb'; x.stroke();
            });
        } else if (S.mode === 'erase' && S.mask) {
            x.globalAlpha = 0.5; x.drawImage(S.mask, 0, 0, w, h); x.globalAlpha = 1;
            if (S.cursor) {
                const r = ((+els['st-brush'].value) / 2) * invZ;
                x.beginPath(); x.arc(S.cursor.x, S.cursor.y, r, 0, Math.PI * 2);
                x.strokeStyle = '#fff'; x.lineWidth = 2 * invZ; x.stroke();
                x.strokeStyle = 'rgba(0,0,0,.5)'; x.lineWidth = 1 * invZ; x.stroke();
            }
        }
    }
    // Maps pointer screen coordinates into unscaled overlay coordinates (0..S.disp.w, 0..S.disp.h) at any zoom/pan
    const pt = e => {
        const r = els.over.getBoundingClientRect();
        return {
            x: (e.clientX - r.left) * (S.disp.w / Math.max(1, r.width)),
            y: (e.clientY - r.top) * (S.disp.h / Math.max(1, r.height))
        };
    };

    // ------------------------------------------------------------------ loading
    async function loadImage() {
        const token = ++S.token, f = S.f, list = H.list(), pos = list.indexOf(S.i);
        els['st-title'].textContent = `Image ${pos + 1} of ${list.length}`;
        els['st-prev'].disabled = pos <= 0; els['st-next'].disabled = pos >= list.length - 1;
        els['st-all'].hidden = list.length < 2; els['st-undo'].disabled = !(f.hist && f.hist.length);
        if (els['st-check-all']) els['st-check-all'].hidden = list.length < 2;
        releaseWorkingImages();
        setBusy(true, 'Opening…'); say('');
        try {
            const b = await H.loadToCanvas(f.file, 1400);
            if (token !== S.token) { releaseCanvas(b); return; }
            S.base = b; S.mask = document.createElement('canvas'); S.mask.width = b.width; S.mask.height = b.height;
            fit(); buildThumbs(); syncControls();
            if (S.mode === 'crop') await initCrop();
            syncBatchUi();
        } catch (err) { if (token === S.token) say(H.explain(err)); }
        finally { if (token === S.token) setBusy(false); }
    }
    async function ensureFull() {
        if (S.full) return S.full;
        S.full = await H.loadToCanvas(S.f.file, 3000, null, 8e6);
        return S.full;
    }
    function buildThumbs() {
        const small = document.createElement('canvas'), k = 84 / Math.max(S.base.width, S.base.height);
        small.width = Math.max(1, Math.round(S.base.width * k)); small.height = Math.max(1, Math.round(S.base.height * k));
        small.getContext('2d').drawImage(S.base, 0, 0, small.width, small.height);
        els['st-presets'].querySelectorAll('canvas').forEach(cv => {
            const key = cv.dataset.mode, t = document.createElement('canvas'); t.width = small.width; t.height = small.height;
            t.getContext('2d').drawImage(small, 0, 0);
            window.FSFx.apply(t, key === 'none' ? null : { mode: key });
            cv.width = t.width; cv.height = t.height; cv.getContext('2d').drawImage(t, 0, 0);
            releaseCanvas(t);
        });
        releaseCanvas(small);
    }
    function syncControls() {
        const f = window.FSFx.norm(fx());
        els['st-presets'].querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === f.mode)));
        els['st-br'].value = f.br; els['st-ct'].value = f.ct; els['st-sh'].value = f.sh;
        els['st-undo'].disabled = !(S.f.hist && S.f.hist.length);
    }

    // ------------------------------------------------------------------ tabs
    function setMode(m) {
        S.mode = m;
        document.querySelectorAll('.st-tab').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
        document.querySelectorAll('.st-pane').forEach(p => { p.hidden = p.dataset.pane !== m; });
        els.over.style.pointerEvents = 'none'; // stage captures all unified zoom/pan/crop/erase pointer events cleanly
        els.stage.style.touchAction = 'none';
        els['st-compare'].hidden = m !== 'enhance';
        els['st-loupe'].hidden = true;
        if (m === 'crop' && S.base) initCrop();
        if (m === 'erase') refreshAiNote();
        syncBatchUi();
        drawMain(); drawOver();
    }
    // "Auto-detect edges when I open Crop": on by default. When it is off, the Auto detect button still works, it just waits to be pressed.
    const autoCropOn = () => { try { return localStorage.getItem('fs-autocrop') !== '0'; } catch { return true; } };
    const cloneQuad = q => q ? q.map(p => ({ x: p.x, y: p.y })) : null;
    const isFullQuad = q => !q || q.every((p, i) => Math.abs(p.x - (i === 1 || i === 2 ? 1 : 0)) < 0.025 && Math.abs(p.y - (i >= 2 ? 1 : 0)) < 0.025);
    const saveBatchQuad = () => { if (S.batch.active && S.quad) S.batch.quads.set(S.i, cloneQuad(S.quad)); };

    function syncBatchUi() {
        const list = H ? H.list() : [];
        const b = S.batch;
        const active = b.active && S.mode === 'crop' && list.length > 0;
        if (els['st-batch-bar']) els['st-batch-bar'].hidden = !active;
        if (!active) {
            if (els['st-batch-notif']) els['st-batch-notif'].hidden = true;
            if (els['st-apply-crop']) els['st-apply-crop'].textContent = 'Crop & straighten';
            if (els['st-check-all']) {
                els['st-check-all'].hidden = list.length < 2;
                els['st-check-all'].classList.remove('active');
            }
            return;
        }
        const checkedCount = list.filter(idx => b.reviewed.has(idx)).length;
        const allChecked = checkedCount >= list.length;
        const pos = list.indexOf(S.i);
        if (els['st-batch-prog']) {
            els['st-batch-prog'].textContent = allChecked
                ? `All ${list.length} files checked ✓`
                : `Checked ${checkedCount} of ${list.length} · File ${pos + 1}/${list.length}`;
        }
        if (els['st-batch-next']) {
            const nextUnreviewed = list.findIndex((idx, p) => p > pos && !b.reviewed.has(idx));
            const anyUnreviewed = list.findIndex(idx => !b.reviewed.has(idx));
            const hasNext = pos < list.length - 1 || anyUnreviewed >= 0;
            els['st-batch-next'].hidden = allChecked && pos >= list.length - 1;
            els['st-batch-next'].textContent = nextUnreviewed >= 0 || pos < list.length - 1 ? 'Next file ›' : 'Next unchecked ›';
            els['st-batch-next'].disabled = !hasNext;
        }
        if (els['st-batch-notif']) {
            els['st-batch-notif'].hidden = !(allChecked && !b.notifDismissed);
            if (els['st-batch-notif-title']) els['st-batch-notif-title'].textContent = 'Straighten & crop all?';
            if (els['st-batch-notif-sub']) els['st-batch-notif-sub'].textContent = `All ${list.length} files are checked and ready to edit together.`;
        }
        if (els['st-apply-crop']) {
            els['st-apply-crop'].textContent = allChecked
                ? `Straighten & crop all (${list.length})`
                : 'Crop & straighten this file';
        }
        if (els['st-check-all']) els['st-check-all'].classList.add('active');
    }

    function clearBatch() {
        S.batch.active = false;
        S.batch.quads.clear();
        S.batch.reviewed.clear();
        S.batch.notifDismissed = false;
        syncBatchUi();
    }

    async function initCrop() {
        if (S.skipAutoDetectOnce) {
            S.skipAutoDetectOnce = false;
            S.quad = [{ x: 0.02, y: 0.02 }, { x: 0.98, y: 0.02 }, { x: 0.98, y: 0.98 }, { x: 0.02, y: 0.98 }];
            els['st-hint'].textContent = 'Cropped & straightened. Drag corners to adjust again, or move to the next photo.';
            drawOver();
            return;
        }
        if (S.batch.active && S.batch.quads.has(S.i)) {
            S.quad = cloneQuad(S.batch.quads.get(S.i));
            S.batch.reviewed.add(S.i);
            els['st-hint'].textContent = 'Auto-detected edges ready. Drag corners to fine-tune, then tap Next file.';
            drawOver();
            syncBatchUi();
            return;
        }
        if (!S.quad) S.quad = [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }];
        drawOver();
        if (autoCropOn()) await autoDetect(true);
        else els['st-hint'].textContent = 'Auto-detect is off. Tap Auto detect, or drag the corners onto the page edges.';
        if (S.batch.active) {
            saveBatchQuad();
            S.batch.reviewed.add(S.i);
            syncBatchUi();
        }
    }
    let cropDetectToken = 0;
    async function autoDetect(quiet) {
        if (!S.base) return;
        const imageToken = S.token, detectToken = ++cropDetectToken;
        try {
            await scan();
            if (imageToken !== S.token || detectToken !== cropDetectToken || S.mode !== 'crop' || !S.base) return;
            const r = window.FSScan.detect(S.base);
            if (imageToken !== S.token || detectToken !== cropDetectToken || S.mode !== 'crop') return;
            S.quad = r.corners;
            saveBatchQuad();
            els['st-hint'].textContent = r.found && r.confidence >= 0.52
                ? 'Page edges found. Drag corners or edges to fine-tune, pinch to zoom.'
                : r.found ? 'Edges found, please verify corners. Pinch to zoom in.'
                : 'Drag the 4 corners or edges onto the page borders.';
        } catch (err) { if (imageToken === S.token && detectToken === cropDetectToken && !quiet) say(err.message); }
        if (imageToken === S.token && detectToken === cropDetectToken && S.mode === 'crop') drawOver();
    }

    async function checkAllFiles() {
        if (S.busy) return;
        const list = H.list();
        if (!list.length) return;
        setMode('crop');
        setBusy(true, `Detecting edges (1 of ${list.length})…`);
        await nextFrame();
        try {
            await scan();
            S.batch.quads.clear();
            S.batch.reviewed.clear();
            S.batch.notifDismissed = false;
            const allFiles = H.files();
            for (let k = 0; k < list.length; k++) {
                const idx = list[k];
                setBusy(true, `Detecting edges (${k + 1} of ${list.length})…`);
                await nextFrame();
                let cv = null;
                try {
                    cv = await H.loadToCanvas(allFiles[idx].file, 1000);
                    const r = window.FSScan.detect(cv);
                    S.batch.quads.set(idx, cloneQuad(r.corners));
                } catch {
                    S.batch.quads.set(idx, [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.96, y: 0.96 }, { x: 0.04, y: 0.96 }]);
                } finally { releaseCanvas(cv); }
            }
            S.batch.active = true;
            const firstIdx = list[0];
            if (S.i !== firstIdx) {
                S.i = firstIdx;
                S.f = H.files()[S.i];
                setBusy(false);
                await loadImage();
            } else {
                S.quad = cloneQuad(S.batch.quads.get(S.i));
                S.batch.reviewed.add(S.i);
                setBusy(false);
                els['st-hint'].textContent = 'Edges detected for all files. Review each file and adjust corners if needed.';
                drawOver();
                syncBatchUi();
            }
            say(`Detected edges on ${list.length} file${list.length === 1 ? '' : 's'}.`);
        } catch (err) {
            say(H.explain(err));
            setBusy(false);
        }
    }

    async function applyBatchCropAll() {
        if (S.busy || !S.batch.active) return;
        saveBatchQuad();
        const list = H.list();
        if (!list.length) return;
        setBusy(true, `Straightening 1 of ${list.length}…`);
        await nextFrame();
        let croppedCount = 0;
        try {
            await scan();
            const allFiles = H.files();
            for (let k = 0; k < list.length; k++) {
                const idx = list[k];
                const q = S.batch.quads.get(idx);
                if (!q || isFullQuad(q)) continue;
                setBusy(true, `Straightening ${k + 1} of ${list.length}…`);
                await nextFrame();
                let src = null, out = null, blob = null;
                try {
                    src = await H.loadToCanvas(allFiles[idx].file, 3000, null, 8e6);
                    out = window.FSScan.warp(src, q);
                    releaseCanvas(src); src = null;
                    blob = await new Promise(res => out.toBlob(res, 'image/jpeg', 0.92)) || null;
                } finally { releaseCanvas(src); releaseCanvas(out); }
                if (!blob) throw new Error('This device ran out of memory while saving an edited picture.');
                const name = (allFiles[idx].file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
                H.replaceFile(idx, new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() }));
                croppedCount++;
            }
            clearBatch();
            if (S.full && S.full !== S.base) releaseCanvas(S.full);
            S.full = null;
            S.skipAutoDetectOnce = true;
            setBusy(false);
            await loadImage();
            say(croppedCount ? `Straightened & cropped ${croppedCount} file${croppedCount === 1 ? '' : 's'}.` : 'All files were already full frame.');
        } catch (err) {
            say(H.explain(err));
            setBusy(false);
        }
    }

    // ------------------------------------------------------------------ unified pointer: pinch-zoom, pan, crop corners/edges, erase brush
    function loupe(p, on) {
        const L = els['st-loupe']; L.hidden = !on; if (!on) return;
        const c = L.firstElementChild, x = c.getContext('2d'), size = c.width, z = 3.2, sw = size / z;
        const sx = (p.x / S.disp.w) * S.base.width, sy = (p.y / S.disp.h) * S.base.height, k = S.base.width / S.disp.w;
        x.fillStyle = '#000'; x.fillRect(0, 0, size, size);
        x.drawImage(S.base, sx - sw * k / 2, sy - sw * k / 2, sw * k, sw * k, 0, 0, size, size);
        x.strokeStyle = '#2563eb'; x.lineWidth = 2; x.beginPath(); x.moveTo(size / 2, size / 2 - 10); x.lineTo(size / 2, size / 2 + 10); x.moveTo(size / 2 - 10, size / 2); x.lineTo(size / 2 + 10, size / 2); x.stroke();
        const r = els.stage.getBoundingClientRect();
        const screenX = S.disp.x + S.view.panX + p.x * S.view.zoom;
        L.style.left = Math.max(8, Math.min(r.width - 112, screenX < r.width / 2 ? r.width - 112 - 8 : 8)) + 'px';
        L.style.top = '8px';
    }

    function startPinch() {
        const pts = Array.from(S.pointers.values());
        if (pts.length < 2) return;
        // Cancel any single-finger drag/paint when a second finger lands
        if (S.painting && S.strokes.length) { const s0 = S.strokes.pop(); S.mask.getContext('2d').putImageData(s0, 0, 0); drawOver(); }   // a second finger means zoom, not paint: undo the stray dab
        S.pendingPaint = null; S.multiSeen = true; S.drag = -1; S.dragEdge = -1; S.panning = false; S.painting = false; loupe(null, false);
        const [a, b] = pts;
        const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
        const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
        const r = els.stage.getBoundingClientRect();
        S.pinch = {
            dist, zoom0: S.view.zoom,
            // Stage-local anchor point under initial midpoint
            lx: ((midX - r.left) - (S.disp.x + S.view.panX)) / S.view.zoom,
            ly: ((midY - r.top) - (S.disp.y + S.view.panY)) / S.view.zoom
        };
    }

    function stageDown(e) {
        if (S.busy || !S.base) return;
        // Ignore clicks on floating HUD buttons inside stage
        if (e.target.closest('button, .st-zoom-hud, .st-compare, .st-busy')) return;
        els.stage.setPointerCapture(e.pointerId);
        S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (S.pointers.size === 2) {
            startPinch();
            return;
        }
        if (S.pointers.size > 2) return;

        // Double-tap / double-click quick zoom toggle (Enhance mode)
        const now = Date.now();
        if (S.mode === 'enhance' && now - S.lastTap < 300) {
            S.lastTap = 0;
            if (S.view.zoom > 1.25) resetView();
            else zoomAt(e.clientX, e.clientY, 2.25);
            return;
        }
        S.lastTap = now;

        const p = pt(e);
        const hitR = 38 / Math.max(0.6, S.view.zoom);

        if (S.mode === 'crop' && S.quad) {
            // 1. Check 4 corner handles first
            let best = -1, bd = hitR * hitR;
            S.quad.forEach((q, i) => {
                const d = (q.x * S.disp.w - p.x) ** 2 + (q.y * S.disp.h - p.y) ** 2;
                if (d < bd) { bd = d; best = i; }
            });
            if (best >= 0) { S.drag = best; stageMove(e); return; }

            // 2. Check 4 edge midpoint handles
            let bestE = -1, bde = hitR * hitR;
            for (let i = 0; i < 4; i++) {
                const a = S.quad[i], b = S.quad[(i + 1) % 4];
                const mx = ((a.x + b.x) / 2) * S.disp.w, my = ((a.y + b.y) / 2) * S.disp.h;
                const d = (mx - p.x) ** 2 + (my - p.y) ** 2;
                if (d < bde) { bde = d; bestE = i; }
            }
            if (bestE >= 0) {
                S.dragEdge = bestE;
                S.dragEdgeStart = p;
                S.dragEdgeQuad = S.quad.map(q => ({ x: q.x, y: q.y }));
                return;
            }
            // 3. Dragging anywhere else in Crop mode freely pans the image
            S.panning = true;
            S.panStart = { x: e.clientX, y: e.clientY, panX: S.view.panX, panY: S.view.panY };
            return;
        }

        if (S.mode === 'erase') {
            S.cursor = p;
            // Accidental-touch protection: ignore palms and the moments right after zooming, and wait for the finger to actually drag
            // (or tap and release) before anything is painted. A second finger cancels the stroke completely.
            const palm = e.pointerType === 'touch' && Math.max(e.width || 0, e.height || 0) > 56;
            if (palm || S.multiSeen || now < (S.noPaintUntil || 0)) { S.pendingPaint = null; return; }
            if (e.pointerType === 'touch') S.pendingPaint = { p, cx: e.clientX, cy: e.clientY, t: now };
            else { S.painting = true; snapshot(); paint(p, p); }
            return;
        }

        // Enhance mode: freely pan/reposition image with mouse or finger
        S.panning = true;
        S.panStart = { x: e.clientX, y: e.clientY, panX: S.view.panX, panY: S.view.panY };
    }

    function stageMove(e) {
        if (!S.base) return;
        if (S.pointers.has(e.pointerId)) S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        // Active 2-finger pinch-to-zoom + simultaneous pan
        if (S.pinch && S.pointers.size >= 2) {
            const pts = Array.from(S.pointers.values());
            const [a, b] = pts;
            const dist = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
            const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
            const r = els.stage.getBoundingClientRect();
            const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, S.pinch.zoom0 * (dist / S.pinch.dist)));
            S.view.zoom = nextZoom;
            S.view.panX = (midX - r.left) - S.disp.x - S.pinch.lx * nextZoom;
            S.view.panY = (midY - r.top) - S.disp.y - S.pinch.ly * nextZoom;
            clampPan();
            applyTransform();
            drawOver();
            return;
        }

        if (S.panning && S.panStart) {
            S.view.panX = S.panStart.panX + (e.clientX - S.panStart.x);
            S.view.panY = S.panStart.panY + (e.clientY - S.panStart.y);
            clampPan();
            applyTransform();
            return;
        }

        const p = pt(e);
        if (S.mode === 'crop' && S.drag >= 0) {
            S.quad[S.drag] = { x: Math.max(0, Math.min(1, p.x / S.disp.w)), y: Math.max(0, Math.min(1, p.y / S.disp.h)) };
            loupe(p, true); drawOver();
        } else if (S.mode === 'crop' && S.dragEdge >= 0 && S.dragEdgeStart && S.dragEdgeQuad) {
            const dx = (p.x - S.dragEdgeStart.x) / S.disp.w;
            const dy = (p.y - S.dragEdgeStart.y) / S.disp.h;
            const i1 = S.dragEdge, i2 = (S.dragEdge + 1) % 4;
            S.quad[i1] = { x: Math.max(0, Math.min(1, S.dragEdgeQuad[i1].x + dx)), y: Math.max(0, Math.min(1, S.dragEdgeQuad[i1].y + dy)) };
            S.quad[i2] = { x: Math.max(0, Math.min(1, S.dragEdgeQuad[i2].x + dx)), y: Math.max(0, Math.min(1, S.dragEdgeQuad[i2].y + dy)) };
            drawOver();
        } else if (S.mode === 'erase') {
            const prev = S.cursor; S.cursor = p;
            if (S.pendingPaint && !S.multiSeen && S.pointers.size === 1 && Math.hypot(e.clientX - S.pendingPaint.cx, e.clientY - S.pendingPaint.cy) > 7) {
                S.painting = true; snapshot(); paint(S.pendingPaint.p, p); S.pendingPaint = null;
            } else if (S.painting && S.pointers.size === 1) paint(prev || p, p);
            drawOver();
        }
    }

    function stageUp(e) {
        if (S.mode === 'erase' && S.pendingPaint && !S.multiSeen && e.type === 'pointerup' && Date.now() - S.pendingPaint.t < 450) { snapshot(); paint(S.pendingPaint.p, S.pendingPaint.p); }   // a deliberate tap leaves one dab
        S.pendingPaint = null;
        S.pointers.delete(e.pointerId);
        if (S.pointers.size === 0) { if (S.multiSeen) S.noPaintUntil = Date.now() + 350; S.multiSeen = false; }
        if (S.pointers.size < 2) S.pinch = null;
        if (S.mode === 'crop' && (S.drag >= 0 || S.dragEdge >= 0)) {
            S.drag = -1; S.dragEdge = -1; S.dragEdgeStart = null; S.dragEdgeQuad = null;
            saveBatchQuad();
            loupe(null, false); drawOver();
        }
        S.panning = false; S.panStart = null; S.painting = false;
    }

    function stageWheel(e) {
        if (!S.base || S.busy) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
        zoomAt(e.clientX, e.clientY, S.view.zoom * factor);
    }

    function snapshot() { const c = S.mask.getContext('2d'); S.strokes.push(c.getImageData(0, 0, S.mask.width, S.mask.height)); if (S.strokes.length > 12) S.strokes.shift(); }
    function paint(a, b) {
        const invZ = 1 / Math.max(0.5, S.view.zoom);
        const k = S.mask.width / S.disp.w, x = S.mask.getContext('2d');
        x.strokeStyle = x.fillStyle = '#ef4444'; x.lineCap = x.lineJoin = 'round'; x.lineWidth = (+els['st-brush'].value) * invZ * k;
        x.beginPath(); x.moveTo(a.x * k, a.y * k); x.lineTo(b.x * k + 0.01, b.y * k); x.stroke(); drawOver();
    }

    // ------------------------------------------------------------------ committing destructive edits
    async function commit(canvas) {
        const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92)) || null;
        if (canvas !== S.base) releaseCanvas(canvas);
        if (S.full && S.full !== S.base && S.full !== canvas) releaseCanvas(S.full);
        S.full = null;
        if (!blob) throw new Error('This device could not save the edited picture (out of memory). Try a smaller image.');
        const name = (S.f.file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
        H.replaceFile(S.i, new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() }));
        await loadImage();
    }
    async function applyCrop() {
        if (S.busy || !S.quad) return;
        const list = H.list();
        if (S.batch.active && list.length && list.every(idx => S.batch.reviewed.has(idx))) {
            return applyBatchCropAll();
        }
        const q = S.quad;
        if (isFullQuad(q)) { say('The whole picture is already selected. Move the corners first.'); return; }
        setBusy(true, 'Straightening…'); await nextFrame();
        try {
            await scan();
            const src = await ensureFull();
            const out = window.FSScan.warp(src, q);
            S.skipAutoDetectOnce = true;
            await commit(out);
            out.width = out.height = 0;
            if (S.batch.active) {
                S.batch.quads.set(S.i, [{ x: 0.02, y: 0.02 }, { x: 0.98, y: 0.02 }, { x: 0.98, y: 0.98 }, { x: 0.02, y: 0.98 }]);
                syncBatchUi();
            }
            say('Cropped & straightened. Use Undo to go back.');
        } catch (err) { say(H.explain(err)); } finally { setBusy(false); }
    }
    async function rotate(dir) {
        if (S.busy) return;
        setBusy(true, 'Rotating…'); await nextFrame();
        try {
            const src = await ensureFull(), c = document.createElement('canvas'); c.width = src.height; c.height = src.width;
            const x = c.getContext('2d'); x.translate(c.width / 2, c.height / 2); x.rotate(dir * Math.PI / 2); x.drawImage(src, -src.width / 2, -src.height / 2);
            await commit(c); c.width = c.height = 0;
        } catch (err) { say(H.explain(err)); } finally { setBusy(false); }
    }
    async function removeObject() {
        if (S.busy) return;
        if (!S.mask.getContext('2d').getImageData(0, 0, S.mask.width, S.mask.height).data.some((v, i) => i % 4 === 3 && v > 40)) { say('Paint over the object first.'); return; }
        const useAi = S.engine === 'ai';
        setBusy(true, useAi ? 'Removing with AI…' : 'Removing…'); await nextFrame();
        try {
            await inpaint();
            const full = await ensureFull(), fm = document.createElement('canvas'); fm.width = full.width; fm.height = full.height;
            fm.getContext('2d').drawImage(S.mask, 0, 0, fm.width, fm.height);
            let ok = false;
            if (useAi) {
                try { ok = await window.FSInpaint.neural(full, fm, /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? 1024 : 1536); }
                catch (err) { say('AI engine failed (' + String(err.message || err).slice(0, 60) + '). Used the built-in engine instead.'); ok = window.FSInpaint.quick(full, fm); }
            } else ok = window.FSInpaint.quick(full, fm);
            fm.width = fm.height = 0;
            if (!ok) { say('Nothing was removed. Paint over the object and try again.'); return; }
            S.strokes = []; await commit(full);
            say('Removed. Use Undo if it is not right.');
        } catch (err) { say(H.explain(err)); } finally { setBusy(false); }
    }
    function undoEdit() { if (S.busy || !(S.f.hist && S.f.hist.length)) return; H.undoFile(S.i); loadImage(); say('Undone.'); }

    // ------------------------------------------------------------------ AI engine download UI
    async function refreshAiNote() {
        const note = els['st-ai-note'], dl = els['st-ai-dl'];
        if (S.engine !== 'ai') { note.textContent = 'Built-in: instant, nothing to download. Best for small and medium objects.'; dl.hidden = true; els['st-ai-prog'].hidden = true; return; }
        try { await inpaint(); } catch { note.textContent = 'The AI engine needs the internet once to load.'; dl.hidden = false; dl.textContent = 'Retry'; return; }
        const have = await window.FSInpaint.installed();
        if (S.dl) return;
        note.textContent = have ? 'AI engine ready. Works offline. Better for big objects and busy backgrounds.' : 'Needs a one-time ~80 MB download. After that it works offline.';
        dl.hidden = have; dl.textContent = 'Download (~80 MB)'; els['st-ai-prog'].hidden = true;
    }
    async function downloadAi() {
        const dl = els['st-ai-dl'];
        if (S.dl) { S.dl.abort(); return; }
        S.dl = new AbortController(); dl.textContent = 'Cancel'; els['st-ai-prog'].hidden = false; els['st-ai-fill'].style.width = '2%';
        try {
            await inpaint();
            await window.FSInpaint.download((p, t) => { els['st-ai-fill'].style.width = Math.round(p * 100) + '%'; els['st-ai-note'].textContent = t; }, S.dl.signal);
            S.dl = null; await refreshAiNote(); say('AI engine installed.');
        } catch (err) {
            S.dl = null; els['st-ai-prog'].hidden = true; dl.hidden = false; dl.textContent = 'Retry';
            els['st-ai-note'].textContent = err && err.name === 'AbortError' ? 'Download cancelled.' : (navigator.onLine ? String(err.message || err).slice(0, 110) : 'You are offline. Connect once to download it.');
        }
    }
    function pickEngine(e) {
        S.engine = e;
        els['st-eng-quick'].setAttribute('aria-pressed', String(e === 'quick')); els['st-eng-ai'].setAttribute('aria-pressed', String(e === 'ai'));
        refreshAiNote();
    }

    // ------------------------------------------------------------------ wiring
    function bind() {
        els['st-presets'].innerHTML = PRESETS.map(([k, t]) => `<button type="button" class="st-preset" data-mode="${k}" aria-pressed="false"><canvas data-mode="${k}" width="1" height="1"></canvas><span>${t}</span></button>`).join('');
        els['st-presets'].onclick = e => { const b = e.target.closest('button'); if (!b || !S.f) return; Object.assign(S.f.fx, { mode: b.dataset.mode, bw: false, hc: false }); syncControls(); drawMain(); H.render(); };
        for (const [id, k] of [['st-br', 'br'], ['st-ct', 'ct'], ['st-sh', 'sh']]) els[id].addEventListener('input', () => { S.f.fx[k] = +els[id].value; drawMain(); }), els[id].addEventListener('change', () => H.render());
        els['st-reset'].onclick = () => { Object.assign(S.f.fx, window.FSFx.none()); syncControls(); drawMain(); H.render(); };
        els['st-all'].onclick = () => { const v = Object.assign({}, S.f.fx); H.applyAll(v); say(`Applied to all ${H.list().length} images.`); };
        const cmp = els['st-compare'];
        cmp.addEventListener('pointerdown', e => { e.stopPropagation(); S.comparing = true; cmp.setPointerCapture(e.pointerId); drawMain(); });
        const stop = () => { if (S.comparing) { S.comparing = false; drawMain(); } };
        cmp.addEventListener('pointerup', stop); cmp.addEventListener('pointercancel', stop);
        document.querySelectorAll('.st-tab').forEach(b => b.onclick = () => setMode(b.dataset.mode));
        els['st-auto'].onclick = () => autoDetect(false);
        if (els['st-autocrop']) {
            els['st-autocrop'].checked = autoCropOn();
            els['st-autocrop'].onchange = () => {
                try { localStorage.setItem('fs-autocrop', els['st-autocrop'].checked ? '1' : '0'); } catch {}
                if (els['st-autocrop'].checked && S.mode === 'crop' && S.base) autoDetect(true);
                else if (!els['st-autocrop'].checked) els['st-hint'].textContent = 'Auto-detect is off. Tap Auto detect, or drag the corners onto the page edges.';
            };
        }
        els['st-full'].onclick = () => { S.quad = [{ x: 0.02, y: 0.02 }, { x: 0.98, y: 0.02 }, { x: 0.98, y: 0.98 }, { x: 0.02, y: 0.98 }]; saveBatchQuad(); drawOver(); };
        els['st-rotl'].onclick = () => rotate(-1); els['st-rotr'].onclick = () => rotate(1);
        els['st-apply-crop'].onclick = applyCrop;
        if (els['st-check-all']) els['st-check-all'].onclick = checkAllFiles;
        if (els['st-batch-apply-all']) els['st-batch-apply-all'].onclick = applyBatchCropAll;
        if (els['st-batch-keep']) els['st-batch-keep'].onclick = () => { S.batch.notifDismissed = true; syncBatchUi(); };
        if (els['st-batch-cancel']) els['st-batch-cancel'].onclick = () => { clearBatch(); say('Batch check closed.'); };
        if (els['st-batch-next']) els['st-batch-next'].onclick = () => {
            if (S.busy) return;
            saveBatchQuad();
            const l = H.list(), p = l.indexOf(S.i);
            const nextUn = l.findIndex((idx, i2) => i2 > p && !S.batch.reviewed.has(idx));
            const anyUn = l.findIndex(idx => !S.batch.reviewed.has(idx));
            const targetPos = nextUn >= 0 ? nextUn : (p < l.length - 1 ? p + 1 : anyUn);
            if (targetPos >= 0 && targetPos !== p) {
                S.i = l[targetPos]; S.f = H.files()[S.i]; S.quad = null; loadImage();
            }
        };
        els['st-brush'].addEventListener('input', drawOver);
        els['st-stroke-undo'].onclick = () => { const s = S.strokes.pop(); if (s) S.mask.getContext('2d').putImageData(s, 0, 0); drawOver(); };
        els['st-clear'].onclick = () => { S.strokes = []; S.mask.getContext('2d').clearRect(0, 0, S.mask.width, S.mask.height); drawOver(); };
        els['st-eng-quick'].onclick = () => pickEngine('quick'); els['st-eng-ai'].onclick = () => pickEngine('ai');
        els['st-ai-dl'].onclick = downloadAi; els['st-remove'].onclick = removeObject; els['st-undo'].onclick = undoEdit;
        if (els['st-zoom-in']) els['st-zoom-in'].onclick = () => zoomByStep(1.3);
        if (els['st-zoom-out']) els['st-zoom-out'].onclick = () => zoomByStep(1 / 1.3);
        if (els['st-zoom-fit']) els['st-zoom-fit'].onclick = resetView;
        els.stage.addEventListener('pointerdown', stageDown);
        els.stage.addEventListener('pointermove', stageMove);
        els.stage.addEventListener('pointerup', stageUp);
        els.stage.addEventListener('pointercancel', stageUp);
        els.stage.addEventListener('pointerleave', () => { if (!S.painting) { S.cursor = null; drawOver(); } });
        els.stage.addEventListener('wheel', stageWheel, { passive: false });
        els['st-close'].onclick = els['st-done'].onclick = close;
        els['st-prev'].onclick = () => step(-1); els['st-next'].onclick = () => step(1);
        addEventListener('resize', () => { if (els.studio.classList.contains('active')) fit(); });
    }
    function step(d) { if (S.busy) return; saveBatchQuad(); const l = H.list(), p = l.indexOf(S.i) + d; if (p < 0 || p >= l.length) return; S.i = l[p]; S.f = H.files()[S.i]; S.quad = null; loadImage(); }
    function open(i, mode) {
        if (!H || !H.files()[i]) return;
        if (!els.studio) { cache(); bind(); }
        S.i = i; S.f = H.files()[i]; S.quad = null; S.pointers.clear(); S.pinch = null;
        els.studio.classList.add('active'); H.lock();
        setMode(mode || 'enhance'); pickEngine(S.engine);
        loadImage();
    }
    function close() {
        if (S.dl) S.dl.abort();
        clearBatch(); S.skipAutoDetectOnce = false;
        S.token++; releaseWorkingImages(); S.pointers.clear(); S.pinch = null;
        els.studio.classList.remove('active'); H.lock(); H.render();
    }
    window.FSEditor = { init: h => { H = h; }, open, close, isOpen: () => !!(els.studio && els.studio.classList.contains('active')) };
})();
