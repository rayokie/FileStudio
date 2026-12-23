'use strict';
// FSOfflineLearn: On-device knowledge distillation for FileStudio v6.
// Learns from Online AI runs (Gemini / Groq / NVIDIA) and user edits across three pillars:
//   1. OCR       — domain vocabulary + misread->corrected substitution pairs + punctuation cleanup
//   2. Renaming  — keyword-to-category & title-token weights + separator & casing style
//   3. Rendering — per-category layout profiles (paper style, lineSpacing, font sizes, ink color, handwriting)
// 100% local in localStorage; completely inactive when FileStudio AI is off.
(() => {
    const LS = 'fs-offline-learn-v1';
    const SEED_WORDS = (
        'anthropology archaeology archaeological prehistoric globalisation economy political ideology hegemony ' +
        'encoding decoding hyperreality interactionism feminism resistance consumer holism antiquarianism ' +
        'processual experimental adaptation biological deciduous permanent pelvic pectoral girdle cranium ' +
        'sociology kinship descent structuralism functionalism totemic environmental exploration excavation ' +
        'skeleton bipedal posture phratry moiety incest taboo dowry zoology botany ecology taxonomy ' +
        'invoice receipt statement certificate assignment syllabus question marks semester practical ' +
        'university college examination laboratory report summary notes chapter lecture'
    ).split(/\s+/);

    const DEF = () => ({
        v: 1,
        ocr: {
            words: [],       // learned words (case-preserved, up to 4000)
            pairs: {}        // lowercase_wrong -> right_word (up to 500)
        },
        rename: {
            sep: ' ',        // ' ' or '_'
            examples: [],    // last 100 { tokens: [...], category, name, source, ts }
            kwCat: {},       // keyword -> { category: weight }
            kwTitle: {}      // keyword -> { titleToken: weight }
        },
        render: {
            defaultLayout: null,
            byCategory: {}   // normalizedCategory -> { paper, lineSpacing, titleSize, headingSize, textSize, inkColor, hand, count }
        }
    });

    let state = DEF();
    try {
        const raw = JSON.parse(localStorage.getItem(LS) || 'null');
        if (raw && raw.v === 1) {
            state = Object.assign(DEF(), raw);
            state.ocr = Object.assign(DEF().ocr, raw.ocr || {});
            state.rename = Object.assign(DEF().rename, raw.rename || {});
            state.render = Object.assign(DEF().render, raw.render || {});
        }
    } catch {}

    const listeners = new Set();
    const emit = () => listeners.forEach(fn => { try { fn(); } catch {} });
    const persist = () => { try { localStorage.setItem(LS, JSON.stringify(state)); } catch {} emit(); };

    const aiEnabled = () => !(window.FSAI && !FSAI.enabled());
    const learnAllowed = () => aiEnabled() && (!window.FSAI || FSAI.get('personalize') !== false) && (!window.FSSettings || FSSettings.get('learn') !== false);

    const STOP = new Set('the and for with that this from have were been into over such their there they them these those about which when where what whose while would could should will shall your page marks question answer note notes file scan image photo document'.split(' '));
    const normCat = c => String(c || 'general').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'general';
    const tokenize = txt => {
        const ms = String(txt || '').toLowerCase().match(/[a-z\u00C0-\u024F\u0980-\u09FF]{3,}/g) || [];
        const freq = new Map();
        for (const w of ms) {
            if (STOP.has(w)) continue;
            freq.set(w, (freq.get(w) || 0) + 1);
        }
        return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18).map(e => e[0]);
    };

    // =========================================================================
    // 1. OFFLINE OCR LEARNING & REPAIR
    // =========================================================================
    function learnOcrWords(text) {
        if (!learnAllowed() || !text) return;
        const found = String(text).match(/[A-Za-z][A-Za-z'-]{3,}/g) || [];
        if (!found.length) return;
        const map = new Map();
        for (const w of state.ocr.words) map.set(w.toLowerCase(), w);
        for (const w of found) {
            const low = w.toLowerCase();
            if (!map.has(low)) map.set(low, w);
        }
        state.ocr.words = [...map.values()].slice(-4000);
    }

    function learnOcrEdit(beforeText, afterText) {
        if (!learnAllowed() || !beforeText || !afterText || beforeText === afterText) return;
        const a = String(beforeText).trim().split(/\s+/);
        const b = String(afterText).trim().split(/\s+/);
        learnOcrWords(afterText);
        // Align same-length or near-same-length word sequences to extract 1-to-1 correction pairs
        if (Math.abs(a.length - b.length) <= 3) {
            const len = Math.min(a.length, b.length);
            for (let i = 0; i < len; i++) {
                const wa = a[i].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
                const wb = b[i].replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
                if (wa.length >= 3 && wb.length >= 3 && wa.toLowerCase() !== wb.toLowerCase() && editDist(wa.toLowerCase(), wb.toLowerCase()) <= 2) {
                    state.ocr.pairs[wa.toLowerCase()] = wb;
                }
            }
            const pKeys = Object.keys(state.ocr.pairs);
            if (pKeys.length > 500) {
                for (const k of pKeys.slice(0, pKeys.length - 500)) delete state.ocr.pairs[k];
            }
        }
        persist();
    }

    function editDist(a, b) {
        if (Math.abs(a.length - b.length) > 2) return 3;
        const m = a.length, n = b.length;
        const dp = Array.from({ length: m + 1 }, (_, i) => i);
        for (let j = 1; j <= n; j++) {
            let prev = dp[0];
            dp[0] = j;
            for (let i = 1; i <= m; i++) {
                const tmp = dp[i];
                dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
                prev = tmp;
            }
        }
        return dp[m];
    }

    function applyOcr(text) {
        if (!aiEnabled() || !text) return String(text || '');
        const pairs = state.ocr.pairs || {};
        const vocab = [...new Set(SEED_WORDS.concat(state.ocr.words.map(w => w.toLowerCase())))];
        const vocabSet = new Set(vocab);
        let out = String(text)
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/([a-z])-\s*\n\s*([a-z])/g, '$1$2');
        out = out.replace(/[A-Za-z0-9]{3,}/g, w => {
            if (/^\d+$/.test(w)) return w;
            const low = w.toLowerCase();
            if (pairs[low]) {
                const rep = pairs[low];
                return w[0] === w[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep;
            }
            if (low.length < 5 || vocabSet.has(low)) return w;
            let best = null, hits = 0;
            for (const cand of vocab) {
                if (Math.abs(cand.length - low.length) > 1) continue;
                if (editDist(low, cand) === 1) { best = cand; hits++; if (hits > 1) break; }
            }
            if (hits !== 1 || !best) return w;
            return w[0] === w[0].toUpperCase() ? best[0].toUpperCase() + best.slice(1) : best;
        });
        return out;
    }

    // =========================================================================
    // 2. OFFLINE RENAMING LEARNING & SUGGESTION
    // =========================================================================
    function learnRename({ text = '', category = '', chosenName = '', candidates = [], source = 'user' } = {}) {
        if (!learnAllowed()) return;
        const clean = String(chosenName || '').replace(/\.[a-z0-9]{1,5}$/i, '').trim();
        if (!clean || clean.length < 2) return;
        const cat = String(category || '').trim().slice(0, 40);
        const tokens = tokenize(text || clean);
        if (clean.includes('_') && !clean.includes(' ')) state.rename.sep = '_';
        else if (clean.includes(' ')) state.rename.sep = ' ';

        const titleTokens = clean.split(/[\s_-]+/).filter(w => w.length >= 2 && !/^\d+$/.test(w)).slice(0, 6);
        for (const kw of tokens.slice(0, 12)) {
            if (cat) {
                state.rename.kwCat[kw] = state.rename.kwCat[kw] || {};
                state.rename.kwCat[kw][cat] = (state.rename.kwCat[kw][cat] || 0) + (source === 'user' ? 2 : 1);
            }
            state.rename.kwTitle[kw] = state.rename.kwTitle[kw] || {};
            for (const tt of titleTokens) {
                state.rename.kwTitle[kw][tt] = (state.rename.kwTitle[kw][tt] || 0) + (source === 'user' ? 2 : 1);
            }
        }
        // Trim maps to stay compact
        const trimMap = (obj, max) => {
            const ks = Object.keys(obj);
            if (ks.length > max) for (const k of ks.slice(0, ks.length - max)) delete obj[k];
        };
        trimMap(state.rename.kwCat, 450);
        trimMap(state.rename.kwTitle, 450);

        state.rename.examples.unshift({ tokens: tokens.slice(0, 12), category: cat, name: clean, source, ts: Date.now() });
        state.rename.examples = state.rename.examples.slice(0, 100);
        persist();
    }

    function predictCategory(text) {
        if (!aiEnabled() || !text) return '';
        const tokens = tokenize(text);
        const scores = {};
        for (const kw of tokens) {
            const row = state.rename.kwCat[kw];
            if (!row) continue;
            for (const [cat, w] of Object.entries(row)) scores[cat] = (scores[cat] || 0) + w;
        }
        const top = Object.entries(scores).sort((a, b) => b[1] - a[1])[0];
        return top && top[1] >= 2 ? top[0] : '';
    }

    function formatByStyle(name) {
        const sep = state.rename.sep || ' ';
        const cleaned = String(name || '').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[\s_]+/g, ' ').trim();
        return sep === '_' ? cleaned.replace(/\s+/g, '_') : cleaned;
    }

    function enhanceOfflineNames(text, baseCandidates = [], category = '') {
        if (!aiEnabled()) return baseCandidates;
        const tokens = tokenize(text);
        const tokenSet = new Set(tokens);
        const out = [];
        const seen = new Set();
        const push = (name, p, src) => {
            const fmt = formatByStyle(name);
            const k = fmt.toLowerCase().replace(/[\s_-]+/g, ' ');
            if (!fmt || fmt.length < 3 || seen.has(k)) return;
            seen.add(k);
            out.push({ name: fmt, p, src });
        };

        // 1. Check similar past learned examples
        if (tokens.length && state.rename.examples.length) {
            const scored = state.rename.examples.map(ex => {
                let overlap = 0;
                for (const t of ex.tokens || []) if (tokenSet.has(t)) overlap++;
                const sim = overlap / Math.max(1, Math.min(tokens.length, (ex.tokens || []).length));
                return { ex, sim };
            }).filter(x => x.sim >= 0.45).sort((a, b) => b.sim - a.sim);
            if (scored[0]) {
                push(scored[0].ex.name, Math.round(78 + scored[0].sim * 16), 'Learned Offline AI');
            }
        }

        // 2. Synthesize from learned keyword->title weights
        if (tokens.length) {
            const tScores = {};
            for (const kw of tokens) {
                const row = state.rename.kwTitle[kw];
                if (!row) continue;
                for (const [tt, w] of Object.entries(row)) tScores[tt] = (tScores[tt] || 0) + w;
            }
            const bestTitle = Object.entries(tScores).sort((a, b) => b[1] - a[1]).slice(0, 4).map(e => e[0]);
            if (bestTitle.length >= 2) {
                push(bestTitle.join(' '), 82, 'Learned Offline AI');
            }
        }

        // 3. Re-format base offline candidates using learned separator style
        for (const c of baseCandidates || []) {
            const n = typeof c === 'string' ? c : c.name;
            const p = typeof c === 'object' && c.p ? c.p : 70;
            const src = typeof c === 'object' && c.src ? c.src : 'Offline AI';
            push(n, p, src);
        }

        // 4. Add a learned-category + top-keyword candidate if we still have < 4 options
        const predCat = predictCategory(text) || category;
        if (out.length < 4 && predCat && tokens.length) {
            const topKw = tokens.slice(0, 2).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
            push(`${topKw} ${predCat}`, 72, 'Offline AI');
        }
        return out.slice(0, 5);
    }

    // =========================================================================
    // 3. OFFLINE RENDERING LEARNING & LAYOUT RETRIEVAL
    // =========================================================================
    function learnRender({ category = '', layout = null, hand = null, inkColor = '' } = {}) {
        if (!learnAllowed()) return;
        if (!layout && hand == null && !inkColor) return;
        const catKey = normCat(category);
        const cur = state.render.byCategory[catKey] || {
            paper: 'ruled',
            lineSpacing: 26,
            titleSize: 19,
            headingSize: 16,
            textSize: 12.5,
            inkColor: '#1c203c',
            hand: false,
            count: 0
        };
        const next = Object.assign({}, cur);
        const alpha = cur.count === 0 ? 1 : 0.4;
        if (layout) {
            if (layout.paper === 'ruled' || layout.paper === 'plain') next.paper = layout.paper;
            if (Number(layout.lineSpacing) >= 16 && Number(layout.lineSpacing) <= 38) {
                next.lineSpacing = Math.round(cur.lineSpacing * (1 - alpha) + Number(layout.lineSpacing) * alpha);
            }
            if (Number(layout.titleSize) >= 14 && Number(layout.titleSize) <= 28) {
                next.titleSize = Math.round((cur.titleSize * (1 - alpha) + Number(layout.titleSize) * alpha) * 10) / 10;
            }
            if (Number(layout.headingSize) >= 12 && Number(layout.headingSize) <= 22) {
                next.headingSize = Math.round((cur.headingSize * (1 - alpha) + Number(layout.headingSize) * alpha) * 10) / 10;
            }
            if (Number(layout.textSize) >= 9 && Number(layout.textSize) <= 18) {
                next.textSize = Math.round((cur.textSize * (1 - alpha) + Number(layout.textSize) * alpha) * 10) / 10;
            }
        }
        if (typeof hand === 'boolean') next.hand = hand;
        if (/^#[0-9a-f]{6}$/i.test(inkColor || '')) next.inkColor = inkColor;
        next.count = (cur.count || 0) + 1;
        state.render.byCategory[catKey] = next;
        state.render.defaultLayout = next;
        // Also mirror to fs-ai-layout for compatibility with FSDoc
        try { localStorage.setItem('fs-ai-layout', JSON.stringify(next)); } catch {}
        persist();
    }

    function getLearnedLayout(category = '') {
        if (!aiEnabled()) return null;
        const catKey = normCat(category);
        return state.render.byCategory[catKey] || state.render.defaultLayout || null;
    }

    // Unified hook called whenever Online AI finishes reading a page or document
    function learnFromCloud(result) {
        if (!learnAllowed() || !result) return;
        if (result.text) learnOcrWords(result.text);
        if (result.names && result.names.length) {
            learnRename({
                text: result.text || '',
                category: result.docType || result.category || '',
                chosenName: result.names[0],
                candidates: result.names,
                source: 'online-ai'
            });
        }
        const firstColor = (result.blocks || []).find(b => /^#[0-9a-f]{6}$/i.test(b.color || ''))?.color || '';
        if (result.layout || typeof result.handwriting === 'boolean') {
            learnRender({
                category: result.docType || result.category || '',
                layout: result.layout || null,
                hand: typeof result.handwriting === 'boolean' ? result.handwriting : null,
                inkColor: firstColor
            });
        }
        persist();
    }

    function stats() {
        return {
            ocrWords: state.ocr.words.length,
            ocrPairs: Object.keys(state.ocr.pairs).length,
            renameExamples: state.rename.examples.length,
            renameKeywords: Object.keys(state.rename.kwTitle).length,
            renderProfiles: Object.keys(state.render.byCategory).length,
            sep: state.rename.sep
        };
    }

    function reset() {
        state = DEF();
        try { localStorage.removeItem(LS); localStorage.removeItem('fs-ai-layout'); localStorage.removeItem('fs-ai-words'); } catch {}
        emit();
    }

    window.FSOfflineLearn = {
        learnOcrWords,
        learnOcrEdit,
        applyOcr,
        learnRename,
        predictCategory,
        enhanceOfflineNames,
        learnRender,
        getLearnedLayout,
        learnFromCloud,
        stats,
        reset,
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); }
    };
})();
