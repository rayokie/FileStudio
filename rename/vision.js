'use strict';
// FSVision: tells what is in a photo (dog, laptop, mountain ...) with a small on-device MobileNet model (TensorFlow.js), so photos
// without readable text can get a name that makes sense. Loads only when needed; after the first online use it is cached for offline.
(() => {
    const TF = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
    const MN = 'https://cdn.jsdelivr.net/npm/@tensorflow-models/mobilenet@2.1.1/dist/mobilenet.min.js';
    let model = null, loading = null;
    const script = src => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.async = true; s.onload = res; s.onerror = () => { s.remove(); rej(new Error('load')); }; document.head.appendChild(s); });
    async function load() {
        if (model) return model;
        if (!loading) loading = (async () => {
            if (!window.tf) await script(TF);
            if (!window.mobilenet) await script(MN);
            try { await tf.setBackend('webgl'); } catch { try { await tf.setBackend('cpu'); } catch {} }
            model = await mobilenet.load({ version: 2, alpha: 0.5 });
            return model;
        })().catch(e => { loading = null; throw e; });
        return loading;
    }
    // Generic ImageNet labels that are not good file names
    const SKIP = /^(web site|menu|envelope|comic book|jigsaw puzzle|crossword puzzle|book jacket|packet|binder|notebook|paper towel|monitor|screen|television|window screen|doormat|carton|tray|shower curtain|slot|nematode|chain mail|honeycomb|mosquito net|handkerchief|pillow|quilt|prayer rug|wall clock)$/i;
    const nice = s => s.split(',')[0].trim().replace(/\b[a-z]/g, c => c.toUpperCase()).replace(/[^A-Za-z0-9 '-]/g, '').trim();
    // Returns [{ label, p }] best first, or null when unavailable
    async function describe(file, opts = {}) {
        const timeout = opts.timeout || 12000;
        const run = (async () => {
            const m = await load();
            const bmp = await createImageBitmap(file);
            const c = document.createElement('canvas'); const k = Math.min(1, 320 / Math.max(bmp.width, bmp.height)); c.width = Math.max(8, Math.round(bmp.width * k)); c.height = Math.max(8, Math.round(bmp.height * k));
            c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); if (bmp.close) bmp.close();
            const r = await m.classify(c, 5); c.width = c.height = 0;
            return r.map(x => ({ label: nice(x.className), raw: x.className, p: x.probability })).filter(x => x.label && !SKIP.test(x.raw.split(',')[0].trim()));
        })();
        try { return await Promise.race([run, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeout))]); } catch { return null; }
    }
    window.FSVision = { describe, ready: () => !!model };
})();
