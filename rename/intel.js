'use strict';
// FileStudio Document Intelligence: turns extracted text into a meaningful file name. No download, no network.
// Rules (this file) propose; the learned models in tinyml.js (Naive Bayes classifier, logistic title ranker, name scorer) decide and grade.
// Pipeline: normalise lines -> find title/headings -> detect entities (dates, ids, chapters, organisations, people)
//           -> score categories -> pick subject/keywords -> build the name -> grade confidence.
// Modules (all in this file so one small download covers it): FilenameAnalyzer, HeadingDetector, EntityExtractor,
// KeywordEngine, DocumentClassifier (pluggable CATEGORIES), FilenameGenerator, ConfidenceEvaluator, analyze().
(function (root) {
    const tiny = () => root.FSTiny || (typeof module !== 'undefined' && module.exports ? (() => { try { return require('./tinyml.js'); } catch { return null; } })() : null);
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const MON_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
    const monthNum = s => { const i = MONTHS.findIndex(m => m.toLowerCase().startsWith(String(s).slice(0, 3).toLowerCase())); return i < 0 ? 0 : i + 1; };

    const STOP = new Set(('the a an and or but if then else of to in on at by for with from as is are was were be been being this that these those it its you your we our they their he she his her i me my not no yes ' +
        'will would can could should may might must shall do does did done has have had having so than too very also into over under about after before between through during up down out off again further once here there when where why how all any both each few more most other some such only own same just ' +
        'el la los las un una unos unas y o de del al en con por para que es son se su sus como mas pero le les lo ' +
        'le la les un une des du de et ou en dans pour par sur avec est sont ce cette ces au aux ' +
        'der die das ein eine und oder von zu mit auf fur ist sind nicht ' +
        'il lo gli di che per con una sono non ' +
        'o os um uma e de do da dos das em para com nao').split(/\s+/));
    const GENERIC_DOC = new Set(('page pages chapter section table contents index figure fig appendix document file untitled copy final draft version confidential draft date name total number no ' +
        'www http https com org net pdf doc docx slide slides note notes sheet').split(/\s+/));
    const GENERIC_FILE = /^(img|image|images|photo|pic|picture|scan|scanned|scanner|document|doc|docs|file|files|untitled|new|copy|final|draft|download|downloads|screenshot|screen|shot|whatsapp|camscanner|adobe|page|pages|export|output|converted|dsc|dscn|dcim|pxl|mvimg|vid|print|sample|test|temp|tmp|microsoft|word|presentation|workbook|book|pdf|office|lens|cs|jpeg|jpg|png|at|v\d+|\d+)$/i;
    const BOILER = /^(page\s*\d+(\s*(of|\/)\s*\d+)?|\d+\s*(\/|of)\s*\d+|confidential|all rights reserved|table of contents|contents|index|www\.\S+|https?:\/\/\S+|\S+@\S+\.\S+|tel[:.]?.*|phone[:.]?.*|fax[:.]?.*|copyright.*|\u00a9.*|printed on.*|draft|abstract|keywords?[:.]?)$/i;

    // ---------------------------------------------------------------- small helpers
    const ROMAN = { i: 1, v: 5, x: 10, l: 50 };
    const romanToInt = s => { s = s.toLowerCase(); let n = 0; for (let i = 0; i < s.length; i++) { const v = ROMAN[s[i]], nx = ROMAN[s[i + 1]]; if (!v) return 0; n += nx && nx > v ? -v : v; } return n; };
    const WORDNUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
    const pad2 = n => String(n).padStart(2, '0');
    const cap = w => w.length > 1 && w === w.toUpperCase() && w.length <= 3 && /^[A-Z0-9&]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    const alphaRatio = s => { const m = s.match(/[\p{L}\p{M}]/gu); return s.length ? (m ? m.length : 0) / s.length : 0; };
    const words = s => (s.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'\u2019-]*/gu) || []);
    const clean = s => String(s || '').replace(/[\u00a0\u200b-\u200f\u2028\u2029\ufeff]/g, ' ').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();

    // ---------------------------------------------------------------- FilenameAnalyzer
    function analyzeFilename(name) {
        const base = String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
        const spaced = base.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-.+()\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
        const tokens = spaced.split(' ').filter(Boolean);
        const meaningful = tokens.filter(t => !GENERIC_FILE.test(t) && !/^\d+$/.test(t) && /\p{L}{2,}/u.test(t));
        let date = null;
        const m1 = /(?:^|\D)(20\d{2}|19\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:\D|$)/.exec(base);
        if (m1) date = { y: +m1[1], m: +m1[2], d: +m1[3] };
        else { const m2 = /(?:^|\D)(20\d{2}|19\d{2})[-_.](0[1-9]|1[0-2])(?:\D|$)/.exec(base); if (m2) date = { y: +m2[1], m: +m2[2], d: 0 }; }
        return { base, tokens, meaningful, date, isGeneric: meaningful.length === 0 };
    }

    // ---------------------------------------------------------------- EntityExtractor
    function findDates(text) {
        const out = [];
        const push = (y, m, d, idx, ctx) => { if (y >= 1990 && y <= 2100 && m >= 1 && m <= 12) out.push({ y, m, d: d || 0, idx, ctx }); };
        let m;
        const iso = /\b(19|20)(\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/g;
        while ((m = iso.exec(text))) push(+(m[1] + m[2]), +m[3], +m[4], m.index);
        const dmy = /\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.]((?:19|20)\d{2})\b/g;
        while ((m = dmy.exec(text))) { const a = +m[1], b = +m[2]; if (a > 12) push(+m[3], b, a, m.index); else if (b > 12) push(+m[3], a, b, m.index); else out.push({ y: +m[3], m: 0, d: 0, idx: m.index, amb: true }); }
        const dMonY = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s,.-]+' + MON_RE + '[a-z]*\\.?[\\s,.-]+((?:19|20)\\d{2})\\b', 'gi');
        while ((m = dMonY.exec(text))) push(+m[3], monthNum(m[2]), +m[1], m.index);
        const monDY = new RegExp('\\b' + MON_RE + '[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d{2})\\b', 'gi');
        while ((m = monDY.exec(text))) push(+m[3], monthNum(m[1]), +m[2], m.index);
        const monY = new RegExp('\\b' + MON_RE + '[a-z]*\\.?,?\\s+((?:19|20)\\d{2})\\b', 'gi');
        while ((m = monY.exec(text))) push(+m[2], monthNum(m[1]), 0, m.index);
        for (const d of out) { const pre = text.slice(Math.max(0, d.idx - 36), d.idx).toLowerCase(); d.labelled = /(date|dated|issued|period|statement|bill(ing)?|invoice|due|on)\W*$/.test(pre); }
        return out;
    }
    const bestDate = (dates, fileDate) => {
        const good = dates.filter(d => d.m);
        if (good.length) {
            // prefer labelled; then the most frequent month-year; then the first one
            const lab = good.filter(d => d.labelled);
            const pool = lab.length ? lab : good;
            const freq = {}; pool.forEach(d => { const k = d.y + '-' + d.m; freq[k] = (freq[k] || 0) + 1; });
            const top = pool.slice().sort((a, b) => freq[b.y + '-' + b.m] - freq[a.y + '-' + a.m] || a.idx - b.idx)[0];
            const exact = pool.find(d => d.y === top.y && d.m === top.m && d.d);
            return exact || top;
        }
        if (fileDate) return { y: fileDate.y, m: fileDate.m, d: fileDate.d, fromFile: true };
        const y = dates.find(d => d.y);
        return y ? { y: y.y, m: 0, d: 0 } : null;
    };
    const fmtDay = d => d && d.m && d.d ? `${d.y}-${pad2(d.m)}-${pad2(d.d)}` : d && d.m ? `${MONTHS[d.m - 1]}_${d.y}` : d ? String(d.y) : '';
    const fmtMonth = d => d && d.m ? `${MONTHS[d.m - 1]}_${d.y}` : d ? String(d.y) : '';

    function findChapter(text, headingText) {
        const re = /\b(chapter|ch\.?|unit|lesson|module|lecture|week|part|section)\s*[-:#.]?\s*(\d{1,3}|[ivxl]{1,6}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/i;
        const tryText = s => { const m = re.exec(s); if (!m) return null; const raw = m[2].toLowerCase(); const n = /^\d+$/.test(raw) ? +raw : WORDNUM[raw] || romanToInt(raw); return n ? { kind: cap(m[1].replace('.', '').replace(/^ch$/i, 'chapter')), n, raw: m[0] } : null; };
        return tryText(headingText || '') || tryText(text.slice(0, 1500));
    }
    function findOrg(lines) {
        const re = /\b(inc\.?|ltd\.?|llc|l\.l\.c|corp(?:oration)?\.?|co\.|gmbh|plc|pvt\.?|limited|university|college|school|institute|academy|bank|hospital|clinic|electricity|electric|power|water|telecom|airlines|ministry|department|council|board|authority|company|group|foundation|association|laboratories|labs)\b/i;
        for (const l of lines.slice(0, 25)) {
            const t = clean(l.t);
            if (t.length < 4 || t.length > 70 || BOILER.test(t) || /[.:]\s*$/.test(t) || (t.match(/\d/g) || []).length > 4) continue;
            if (re.test(t) && alphaRatio(t) > 0.7) return t.replace(/\s*[|,;].*$/, '').trim();
        }
        return '';
    }
    function findPerson(text, lines) {
        const lab = /(?:^|\n)\s*(?:name|author|authors|by|issued to|awarded to|presented to|candidate|student|employee|patient|customer|holder)\s*[:\-]\s*([\p{Lu}][\p{L}'.\u2019-]+(?:\s+[\p{Lu}][\p{L}'.\u2019-]+){0,3})/u.exec(text);
        if (lab) return lab[1].trim();
        const l = lines.slice(0, 4).map(x => clean(x.t)).find(t => /^[\p{Lu}][\p{L}'.\u2019-]+(\s+[\p{Lu}][\p{L}'.\u2019-]+){1,2}$/u.test(t) && !/\d/.test(t));
        return l || '';
    }
    function findInvoiceNo(text) {
        const re = /\b(?:invoice|inv|bill|receipt|order|reference|ref)\s*(?:no\.?|number|num|#|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/]{2,18})/gi;
        let m;
        while ((m = re.exec(text))) { if (/\d/.test(m[1]) && !/^(?:20\d{2}|19\d{2})$/.test(m[1])) return m[1].toUpperCase(); re.lastIndex = m.index + 1; }
        return '';
    }

    // ---------------------------------------------------------------- HeadingDetector
    function normaliseLines(input) {
        // input: array of {t, size?, level?, page?, y?} or a plain string
        let lines = Array.isArray(input) ? input : String(input || '').split(/\r?\n/).map(t => ({ t }));
        // OCR leaves stray bars, underscores and bullets at the edges of lines ("| Reflection of Light _"): trim them, drop lines that were only noise.
        const edge = /^[\s|_~=*#•·.\\/<>^`'"\u2014\u2013-]+|[\s|_~=*#•·\\/<>^`\u2014\u2013-]+$/g;
        lines = lines.map((l, i) => ({ t: clean(l.t).replace(edge, '').trim(), size: l.size || 0, level: l.level || 0, page: l.page || 1, idx: i, y: l.y })).filter(l => l.t && /[\p{L}\p{N}]/u.test(l.t));
        return lines;
    }
    // Rules on top of the learned ranker. They look at things the ranker cannot see: how a line compares with the BODY text
    // (not just the biggest line) and whether it reads like a sentence. Without them, a photo of a plain page makes any
    // sentence look like a heading, because every line has the same size.
    const STOPSET = STOP;
    function titleAdjust(l, w, ctx) {
        let a = 0;
        const n = w.length;
        if (ctx.medSize > 0 && l.size > 0 && !l.level && !ctx.flat) {
            const r = l.size / ctx.medSize;
            if (r < 1.12) {   // same size as the body text: not emphasised. Only a first line that is short and Title Case may still be a title.
                const caps = w.filter(x => /^\p{Lu}/u.test(x)).length / (n || 1);
                a -= (l.idx === 0 && n <= 8 && caps >= 0.6 && !/[.,;:!?]$/.test(l.t)) ? 0.4 : 1.7;
            }
            else if (r < 1.3) a -= 0.5;
            else a += Math.min(1.4, (r - 1.3) * 1.6);                                          // clearly larger than the body text
        }
        if (n >= 5) {
            // Sentence test: function words + a finite verb + lowercase content words. A Title Case heading capitalises its content words, a sentence does not.
            const content = w.filter(x => !STOPSET.has(x.toLowerCase()));
            const capsContent = content.length ? content.filter(x => /^\p{Lu}/u.test(x)).length / content.length : 1;
            const sw = 1 - content.length / n;
            const verb = /\b(is|are|was|were|has|have|had|can|will|may|must|should|called|used|known|means|shows|gives)\b/i.test(l.t);
            if (verb && capsContent < 0.8) a -= 2.4;
            else if (sw > 0.3 && capsContent < 0.6) a -= 1.4;
        }
        return a;
    }
    function titleScore(l, ctx) {
        const t = l.t, w = words(t);
        if (t.length < 3 || t.length > 120 || w.length === 0 || w.length > 16) return -9;
        if (BOILER.test(t) || /^\d+[\d\s./-]*$/.test(t)) return -9;
        if (alphaRatio(t) < 0.55) return -9;
        if (/^(chapter|unit|lesson|module|part|section|week|lecture)\s*[-:#.]?\s*([0-9]+|[ivxl]+|\w+)$/i.test(t)) return -5;   // "Chapter 3" alone is an identifier, not a title
        if (/^(name|date|class|roll|subject|student|teacher|page)\s*[:.]/i.test(t)) return -6;
        const T = tiny();
        if (T) return T.titleLogit(T.lineFeatures(l, ctx.flat ? Object.assign({}, ctx, { maxSize: 0 }) : ctx)) + 1.6 + titleAdjust(l, w, ctx);   // flat page: size says nothing, so rank by position and wording   // learned ranker; +1.6 keeps the old thresholds meaningful
        let s = 0;
        if (ctx.maxSize > 0 && l.size > 0) s += Math.pow(l.size / ctx.maxSize, 3) * 5;
        else s += Math.max(0, 2.6 - l.idx * 0.18);
        if (l.level) s += [0, 4, 3, 1.5, 1][Math.min(l.level, 4)];
        if (w.length >= 2 && w.length <= 9) s += 0.8;
        if (ctx.fileTokens.size && w.some(x => ctx.fileTokens.has(x.toLowerCase()))) s += 0.9;
        if (l.page > 1) s -= 1.5;
        return s;
    }
    function findHeadings(lines, fileTokens, meta, maxPage) {
        const head = lines.filter(l => l.page <= (maxPage || 1)).slice(0, 80 * (maxPage || 1));
        const maxSize = Math.max(0, ...head.map(l => l.size));
        const sizes = lines.map(l => l.size).filter(x => x > 0).sort((a, b) => a - b);
        const medSize = sizes.length >= 3 ? sizes[Math.floor(sizes.length / 2)] : 0;
        const seen = new Map(); lines.forEach(l => { const k = l.t.toLowerCase(); seen.set(k, (seen.get(k) || 0) + 1); });
        const sizeAt = new Map(); lines.forEach(l => sizeAt.set(l.idx, l.size));
        const ctx = { maxSize, medSize, flat: medSize > 0 && maxSize / medSize < 1.12, fileTokens, words, meta: meta || '', repeatCount: t => seen.get(t.toLowerCase()) || 0, nextSize: l => sizeAt.get(l.idx + 1) || 0 };
        // Join a title that wraps onto a second line of the same size.
        const merged = [];
        for (let i = 0; i < head.length; i++) {
            const a = head[i], b = head[i + 1];
            if (b && a.size && Math.abs(a.size - b.size) < 0.6 && a.size >= maxSize * 0.8 && !/[.:]$/.test(a.t) && a.t.length + b.t.length < 95 && alphaRatio(a.t) > 0.7 && alphaRatio(b.t) > 0.7 && b.idx === a.idx + 1) {
                merged.push(Object.assign({}, a, { t: a.t + ' ' + b.t })); i++;
            } else merged.push(a);
        }
        const scored = merged.map(l => ({ l, s: titleScore(l, ctx) })).filter(x => x.s > -5).sort((a, b) => b.s - a.s);
        const title = scored[0] && scored[0].s >= 1.6 ? scored[0] : null;
        const secondary = scored.filter(x => x !== title && x.s >= 1.2).slice(0, 4).sort((a, b) => a.l.idx - b.l.idx).map(x => x.l.t);
        return { title: title ? title.l.t : '', titleScore: title ? title.s : (scored[0] ? scored[0].s : 0), secondary, all: scored.slice(0, 6).map(x => x.l.t), ranked: scored.slice(0, 6).map(x => ({ t: x.l.t, f: tiny() ? tiny().lineFeatures(x.l, ctx) : null, s: x.s })) };
    }

    // ---------------------------------------------------------------- KeywordEngine
    const SUBJECTS = {
        Physics: 'physics force motion velocity acceleration momentum energy optics reflection refraction lens lenses mirror ray wave frequency amplitude voltage current resistance circuit magnetic electric electrostatics thermodynamics gravity newton quantum photon nuclear relativity kinematics',
        Chemistry: 'chemistry chemical reaction compound element atom molecule molecular acid base salt periodic bond ionic covalent mole solution oxidation reduction organic inorganic catalyst electrolysis titration stoichiometry',
        Mathematics: 'mathematics algebra geometry calculus trigonometry equation theorem integral derivative matrix vector polynomial probability statistics function logarithm sequence series proof',
        Biology: 'biology cell cells dna gene genetics evolution species organism photosynthesis enzyme protein ecosystem tissue anatomy physiology bacteria virus mitosis meiosis chromosome',
        History: 'history empire dynasty revolution century war treaty colonial independence ancient medieval kingdom civilization battle',
        Geography: 'geography climate continent latitude longitude population erosion tectonic river mountain ocean map soil',
        Economics: 'economics demand supply inflation gdp market monetary fiscal elasticity trade microeconomics macroeconomics equilibrium',
        Computer_Science: 'algorithm programming software database network compiler data structure python java javascript function variable array operating system encryption'
    };
    const SUBJ_SETS = Object.fromEntries(Object.entries(SUBJECTS).map(([k, v]) => [k, new Set(v.split(' '))]));
    function keywordScores(lines, fileTokens, headingText) {
        const tf = {}, bi = {};
        const hTok = new Set(words(headingText).map(w => w.toLowerCase()));
        let n = 0;
        for (const l of lines) {
            const toks = words(l.t).map(w => w.toLowerCase().replace(/^['\u2019-]+|['\u2019-]+$/g, ''));
            const early = l.idx < 12 ? 2 : 1;
            let prev = '';
            for (const w of toks) {
                if (w.length < 3 || STOP.has(w) || GENERIC_DOC.has(w) || /^\d+$/.test(w)) { prev = ''; continue; }
                tf[w] = (tf[w] || 0) + early * (hTok.has(w) ? 3 : 1) * (fileTokens.has(w) ? 1.5 : 1);
                if (prev) { const k = prev + ' ' + w; bi[k] = (bi[k] || 0) + 1; }
                prev = w; n++;
            }
        }
        const kw = Object.entries(tf).map(([w, c]) => [w, c * (1 + 0.06 * Math.min(w.length, 12))]).sort((a, b) => b[1] - a[1]);
        const phrases = Object.entries(bi).filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(x => x[0]);
        return { keywords: kw.slice(0, 12).map(x => x[0]), phrases, tokenCount: n, tf };
    }
    function pickSubject(text, headingText, tf) {
        const hay = new Set(words(headingText).map(w => w.toLowerCase()));
        let best = null;
        for (const [name, set] of Object.entries(SUBJ_SETS)) {
            let hits = 0, inHead = 0;
            for (const w of set) { if (tf[w]) hits++; if (hay.has(w)) inHead++; }
            const literal = new RegExp('\\b' + name.replace('_', ' ') + '\\b', 'i').test(text.slice(0, 4000));
            const score = hits + inHead * 2 + (literal ? 3 : 0);
            if (score >= 3 && (!best || score > best.score)) best = { name, score, literal };
        }
        return best;
    }

    // ---------------------------------------------------------------- DocumentClassifier
    // Add categories with register(): { id, label, score(ctx) -> number, build(ctx) -> parts[] }.
    const has = (re, s) => re.test(s) ? 1 : 0;
    const count = (re, s) => (s.match(re) || []).length;
    const BAD_AUTHOR = /^(calibre|adobe|microsoft|word|writer|admin|administrator|user|owner|unknown|anonymous|editor|publisher|inc\.?|ltd\.?|llc|press|books|pdf|scanner|hp|canon|epson|xerox|apple|google|libreoffice|openoffice)$/i;
    // Word-likeness: how much a token looks like a real English word (character-trigram model). Garbled OCR scores low.
    const WL_T = {"er$":9.0,"on$":8.7,"ess":8.6,"ion":8.6,"ing":8.5,"^co":8.5,"te$":8.5,"al$":8.5,"ss$":8.5,"ter":8.4,"ati":8.4,"ic$":8.4,"ng$":8.4,"tio":8.4,"nes":8.3,"ent":8.3,"le$":8.3,"an$":8.3,"ate":8.3,"us$":8.2,"ist":8.2,"ed$":8.1,"ine":8.1,"tic":8.1,"ous":8.1,"nt$":8.0,"^ca":8.0,"ne$":8.0,"^ma":8.0,"ica":7.9,"ly$":7.9,"st$":7.9,"^in":7.9,"^re":7.9,"ty$":7.9,"ant":7.9,"ry$":7.9,"^pr":7.9,"cal":7.8,"tor":7.8,"per":7.8,"^de":7.8,"men":7.8,"ali":7.8,"^pa":7.7,"^ch":7.7,"^st":7.7,"ver":7.7,"ble":7.7,"ity":7.7,"con":7.7,"man":7.7,"all":7.6,"^su":7.6,"tra":7.6,"sti":7.6,"^di":7.6,"lit":7.6,"ism":7.6,"rat":7.6,"ian":7.6,"and":7.6,"^ba":7.6,"her":7.6,"lin":7.6,"sm$":7.5,"en$":7.5,"tri":7.5,"^tr":7.5,"abl":7.5,"eri":7.5,"ce$":7.5,"gra":7.5,"ste":7.5,"tin":7.5,"^an":7.5,"in$":7.5,"ran":7.5,"ato":7.5,"^pe":7.5,"re$":7.5,"the":7.5,"se$":7.5,"es$":7.5,"ene":7.5,"str":7.5,"ari":7.5,"^me":7.5,"^mo":7.5,"der":7.5,"ia$":7.4,"^mi":7.4,"ive":7.4,"or$":7.4,"nti":7.4,"lat":7.4,"^se":7.4,"era":7.4,"^he":7.4,"res":7.4,"sta":7.4,"nte":7.4,"^un":7.4,"olo":7.4,"^sa":7.4,"nce":7.4,"log":7.4,"oni":7.4,"est":7.4,"is$":7.4,"ill":7.4,"ast":7.4,"pro":7.4,"^no":7.4,"rin":7.3,"^po":7.3,"ite":7.3,"ric":7.3,"ili":7.3,"int":7.3,"^be":7.3,"^ha":7.3,"ona":7.3,"pre":7.3,"min":7.3,"ve$":7.3,"nde":7.3,"ell":7.3,"ect":7.3,"ina":7.2,"^la":7.2,"ria":7.2,"ize":7.2,"mat":7.2,"les":7.2,"lan":7.2,"tro":7.2,"ard":7.2,"^ho":7.2,"ish":7.2,"iti":7.2,"^sp":7.2,"^br":7.2,"lis":7.2,"rap":7.2,"che":7.2,"ze$":7.2,"^sh":7.2,"cat":7.2,"um$":7.2,"ani":7.2,"ove":7.2,"ere":7.2,"^sc":7.2,"ome":7.2,"cha":7.2,"ers":7.2,"^te":7.1,"cti":7.1,"one":7.1,"nal":7.1,"anc":7.1,"^bo":7.1,"nat":7.1,"ar$":7.1,"ris":7.1,"enc":7.1,"^al":7.1,"de$":7.1,"ge$":7.1,"met":7.1,"mon":7.1,"ele":7.1,"car":7.1,"ide":7.1,"et$":7.1,"und":7.1,"chi":7.1,"nis":7.1,"^li":7.1,"nic":7.1,"ula":7.1,"for":7.1,"^ex":7.1,"^gr":7.1,"ten":7.1,"^cr":7.1,"ori":7.1,"sto":7.1,"par":7.1,"^ta":7.1,"ero":7.1,"gen":7.1,"sh$":7.1,"art":7.0,"com":7.0,"nd$":7.0,"tiv":7.0,"non":7.0,"tte":7.0,"ial":7.0,"ck$":7.0,"ton":7.0,"aph":7.0,"tat":7.0,"^th":7.0,"tal":7.0,"ron":7.0,"ber":7.0,"ort":7.0,"lle":7.0,"^fo":7.0,"^en":7.0,"^ra":7.0,"pho":7.0,"ara":7.0,"rea":7.0,"dis":7.0,"ore":7.0,"ang":7.0,"tan":7.0,"age":7.0,"lli":7.0,"^so":7.0,"^ga":7.0,"rit":7.0,"ass":7.0,"erm":6.9,"rd$":6.9,"oli":6.9,"^ar":6.9,"ath":6.9,"rop":6.9,"mar":6.9,"eli":6.9,"mis":6.9,"ssi":6.9,"id$":6.9,"rac":6.9,"ack":6.9,"^bi":6.9,"^bu":6.9,"ici":6.9,"nta":6.9,"tur":6.9,"^do":6.9,"sis":6.9,"ete":6.9,"ost":6.9,"lar":6.9,"end":6.9,"^to":6.9,"lla":6.9,"^fl":6.9,"^le":6.9,"mer":6.9,"bil":6.9,"^ph":6.9,"rou":6.9,"^ro":6.9,"cul":6.9,"har":6.9,"ita":6.9,"ros":6.9,"han":6.8,"oma":6.8,"^lo":6.8,"^si":6.8,"ner":6.8,"^cl":6.8,"pla":6.8,"shi":6.8,"len":6.8,"ind":6.8,"ral":6.8,"lic":6.8,"mic":6.8,"el$":6.8,"^wa":6.8,"ler":6.8,"ont":6.8,"^fr":6.8,"^fa":6.8,"ted":6.8,"^pi":6.8,"^ne":6.8,"ana":6.8,"cen":6.8,"lly":6.8,"ace":6.8,"ain":6.8,"oph":6.8,"phi":6.8,"rec":6.8,"ogr":6.8,"^im":6.8,"kin":6.8,"hea":6.8,"eti":6.8,"ale":6.8,"^fi":6.8,"hor":6.7,"tis":6.7,"^vi":6.7,"ven":6.7,"^ov":6.7,"ren":6.7,"ger":6.7,"act":6.7,"ure":6.7,"can":6.7,"ens":6.7,"ini":6.7,"den":6.7,"eni":6.7,"ll$":6.7,"cor":6.7,"ret":6.7,"ch$":6.7,"ear":6.7,"^mu":6.7,"ons":6.7,"out":6.7,"ary":6.7,"cho":6.7,"igh":6.7,"emi":6.7,"^ac":6.7,"ily":6.7,"tar":6.7,"^pl":6.7,"abi":6.7,"din":6.7,"ert":6.7,"ach":6.7,"cro":6.7,"na$":6.7,"pin":6.7,"ick":6.7,"oun":6.7,"gy$":6.7,"ora":6.7,"ead":6.7,"ogi":6.7,"wor":6.7,"ght":6.7,"ose":6.6,"nit":6.6,"nia":6.6,"ole":6.6,"red":6.6,"^bl":6.6,"ker":6.6,"ram":6.6,"rom":6.6,"etr":6.6,"pol":6.6,"ett":6.6,"^hy":6.6,"son":6.6,"^as":6.6,"^ge":6.6,"bra":6.6,"hs$":6.6,"imp":6.6,"^da":6.6,"ern":6.6,"qui":6.6,"ame":6.6,"ane":6.6,"ono":6.6,"pen":6.6,"eme":6.6,"las":6.6,"^ve":6.6,"osi":6.6,"ser":6.6,"tho":6.6,"dia":6.6,"col":6.6,"^wi":6.6,"ie$":6.6,"ans":6.6,"hin":6.6,"mor":6.6,"ful":6.6,"are":6.6,"esi":6.6,"iou":6.6,"eat":6.6,"lia":6.6,"ust":6.6,"th$":6.6,"ium":6.6,"rti":6.6,"err":6.6,"la$":6.6,"oth":6.6,"ock":6.6,"cy$":6.6,"orm":6.6,"hal":6.6,"ura":6.6,"arc":6.5,"llo":6.5,"dic":6.5,"sio":6.5,"sne":6.5,"spe":6.5,"nge":6.5,"att":6.5,"ra$":6.5,"ala":6.5,"^qu":6.5,"ndi":6.5,"sub":6.5,"^go":6.5,"ory":6.5,"pat":6.5,"app":6.5,"sco":6.5,"bar":6.5,"cra":6.5,"sha":6.5,"phy":6.5,"iat":6.5,"ins":6.5,"ad$":6.5,"nne":6.5,"^ap":6.5,"ade":6.5,"uri":6.5,"inc":6.5,"^cu":6.5,"que":6.5,"^am":6.5,"me$":6.5,"ery":6.5,"ntr":6.5,"fer":6.5,"^fe":6.5,"hol":6.5,"at$":6.5,"^pu":6.5,"sen":6.5,"ann":6.5,"^na":6.5,"ami":6.5,"por":6.5,"erc":6.5,"oto":6.5,"rot":6.5,"tre":6.5,"pos":6.5,"bly":6.5,"hro":6.5,"let":6.5,"nch":6.5,"sin":6.5,"ppe":6.5,"ey$":6.5,"tab":6.5,"ama":6.5,"nar":6.5,"ree":6.5,"ire":6.5,"^ad":6.5,"rma":6.4,"lac":6.4,"ino":6.4,"ena":6.4,"ile":6.4,"mal":6.4,"ogy":6.4,"nin":6.4,"ple":6.4,"ema":6.4,"ult":6.4,"tom":6.4,"rad":6.4,"ise":6.4,"use":6.4,"^va":6.4,"thi":6.4,"hy$":6.4,"pri":6.4,"liz":6.4,"sse":6.4,"oll":6.4,"^ti":6.4,"adi":6.4,"hil":6.4,"tch":6.4,"bri":6.4,"sal":6.4,"roc":6.4,"ay$":6.4,"^ce":6.4,"pha":6.4,"lec":6.4,"omi":6.4,"rt$":6.4,"ice":6.4,"it$":6.4,"sit":6.4,"mit":6.4,"hic":6.4,"^el":6.4,"hen":6.4,"ond":6.4,"til":6.4,"^ab":6.4,"ot$":6.4,"eta":6.4,"arr":6.4,"tel":6.4,"^gl":6.4,"cia":6.4,"rth":6.4,"rch":6.4,"rre":6.4,"lea":6.4,"des":6.4,"cre":6.4,"tle":6.4,"ave":6.4,"tia":6.4,"nth":6.4,"net":6.4,"edi":6.4,"ood":6.4,"hon":6.4,"cle":6.4,"rab":6.4,"ee$":6.4,"qua":6.4,"sca":6.4,"^or":6.4,"ime":6.3,"^wh":6.3,"idi":6.3,"rol":6.3,"unt":6.3,"^gu":6.3,"itt":6.3,"ith":6.3,"^hi":6.3,"phe":6.3,"^sl":6.3,"eno":6.3,"^du":6.3,"ata":6.3,"pan":6.3,"eve":6.3,"oge":6.3,"nsi":6.3,"oti":6.3,"iza":6.3,"ier":6.3,"iss":6.3,"ope":6.3,"^dr":6.3,"ras":6.3,"cla":6.3,"unc":6.3,"cto":6.3,"ta$":6.3,"tti":6.3,"dro":6.3,"ibl":6.3,"bal":6.3,"she":6.3,"gin":6.3,"esc":6.3,"lor":6.3,"ong":6.3,"aci":6.3,"ola":6.3,"pe$":6.3,"hip":6.3,"war":6.3,"ord":6.3,"ke$":6.3,"^au":6.3,"am$":6.3,"ela":6.3,"omp":6.3,"^ri":6.3,"^ka":6.3,"bac":6.3,"oid":6.3,"hel":6.3,"^tu":6.3,"ese":6.3,"rie":6.3,"cke":6.3,"ase":6.3,"ul$":6.3,"sho":6.3,"^wo":6.3,"rid":6.3,"pti":6.3,"sur":6.3,"ean":6.3,"^lu":6.3,"cou":6.3,"rog":6.3,"san":6.3,"rep":6.2,"tit":6.2,"asi":6.2,"lam":6.2,"^ki":6.2,"lon":6.2,"ano":6.2,"sch":6.2,"^ni":6.2,"onc":6.2,"cer":6.2,"eth":6.2,"bur":6.2,"amp":6.2,"ash":6.2,"rri":6.2,"ien":6.2,"hou":6.2,"spi":6.2,"rio":6.2,"rai":6.2,"cop":6.2,"pic":6.2,"^fu":6.2,"orn":6.2,"alo":6.2,"nda":6.2,"thr":6.2,"il$":6.2,"rse":6.2,"air":6.2,"nto":6.2,"nst":6.2,"gre":6.2,"ake":6.2,"rem":6.2,"gic":6.2,"rag":6.2,"ban":6.2,"^em":6.2,"sup":6.2,"ncy":6.2,"ses":6.2,"^we":6.2,"ail":6.2,"ote":6.2,"isc":6.2,"hem":6.2,"scr":6.2,"emo":6.2,"usn":6.2,"fic":6.2,"^ja":6.2,"chr":6.2,"cri":6.2,"ivi":6.2,"mme":6.2,"erb":6.2,"ril":6.2,"oro":6.2,"amb":6.2,"roo":6.2,"cin":6.2,"fla":6.2,"our":6.2,"spo":6.2,"lig":6.2,"ifi":6.2,"tru":6.2,"cit":6.2,"dra":6.2,"mil":6.2,"gat":6.1,"rus":6.1,"eou":6.1,"^sy":6.1,"zat":6.1,"omo":6.1,"od$":6.1,"^hu":6.1,"ma$":6.1,"loc":6.1,"ny$":6.1,"val":6.1,"gis":6.1,"low":6.1,"tha":6.1,"tol":6.1,"^ru":6.1,"ndo":6.1,"win":6.1,"cur":6.1,"tim":6.1,"^ci":6.1,"ue$":6.1,"och":6.1,"dle":6.1,"dec":6.1,"bel":6.1,"uti":6.1,"eas":6.1,"rm$":6.1,"ip$":6.1,"rmi":6.1,"ped":6.1,"bre":6.1,"ima":6.1,"rel":6.1,"sce":6.1,"oot":6.1,"oly":6.1,"vis":6.1,"sia":6.1,"sol":6.1,"lou":6.1,"ich":6.1,"upe":6.1,"ode":6.1,"lot":6.1,"hot":6.1,"pal":6.1,"mpe":6.1,"epi":6.1,"^ou":6.1,"erg":6.1,"lum":6.1,"arm":6.1,"eco":6.1,"to$":6.1,"aut":6.1,"bro":6.1,"dit":6.1,"ila":6.1,"his":6.1,"gal":6.1,"uni":6.1,"ut$":6.1,"mas":6.1,"my$":6.1,"ept":6.1,"mul":6.1,"cas":6.1,"lus":6.0,"atr":6.0,"urg":6.0,"ott":6.0,"bla":6.0,"sma":6.0,"gan":6.0,"del":6.0,"rig":6.0,"mel":6.0,"alt":6.0,"ein":6.0,"icu":6.0,"rn$":6.0,"nom":6.0,"erl":6.0,"own":6.0,"bor":6.0,"nan":6.0,"omm":6.0,"erv":6.0,"rim":6.0,"^ju":6.0,"ld$":6.0,"aro":6.0,"ths":6.0,"nni":6.0,"ork":6.0,"ham":6.0,"sor":6.0,"tes":6.0,"opi":6.0,"ow$":6.0,"nco":6.0,"^at":6.0,"acc":6.0,"ual":6.0,"top":6.0,"oss":6.0,"rne":6.0,"ico":6.0,"rte":6.0,"nse":6.0,"cis":6.0,"sem":6.0,"rge":6.0,"cel":6.0,"eal":6.0,"dan":6.0,"ct$":6.0,"ol$":6.0,"tai":6.0,"cap":6.0,"som":6.0,"nor":6.0,"ito":6.0,"oca":6.0,"iso":6.0,"sel":6.0,"^jo":6.0,"^sw":6.0,"siv":6.0,"riz":6.0,"ht$":6.0,"amm":6.0,"dio":6.0,"clo":6.0,"gle":6.0,"gon":6.0,"ute":6.0,"cli":6.0,"try":6.0,"gar":6.0,"odi":6.0,"sid":6.0,"om$":6.0,"ssa":6.0,"enn":6.0,"rip":6.0,"eci":6.0,"old":6.0,"rk$":6.0,"don":6.0,"umb":6.0,"imi":6.0,"hyp":6.0,"exp":6.0,"een":5.9,"orp":5.9,"lem":5.9,"eed":5.9,"lab":5.9,"leg":5.9,"ext":5.9,"bat":5.9,"bin":5.9,"gro":5.9,"atu":5.9,"rdi":5.9,"spa":5.9,"mac":5.9,"^ep":5.9,"pet":5.9,"iol":5.9,"gge":5.9,"lio":5.9,"as$":5.9,"ega":5.9,"med":5.9,"vin":5.9,"opo":5.9,"mes":5.9,"hom":5.9,"pit":5.9,"lim":5.9,"bit":5.9,"ref":5.9,"ipp":5.9,"^gi":5.9,"^ke":5.9,"pli":5.9,"lie":5.9,"ull":5.9,"vit":5.9,"fra":5.9,"ign":5.9,"ors":5.9,"^ob":5.9,"rra":5.9,"ech":5.9,"erp":5.9,"nou":5.9,"rna":5.9,"itu":5.9,"ida":5.9,"boa":5.9,"eur":5.9,"elo":5.9,"emp":5.9,"flo":5.9,"het":5.9,"arb":5.9,"dal":5.9,"los":5.9,"rer":5.9,"avi":5.9,"reg":5.9,"apo":5.9,"ark":5.9,"ape":5.9,"pec":5.9,"^ir":5.9,"bul":5.9,"mou":5.9,"ook":5.9,"^es":5.9,"dem":5.9,"sci":5.9,"agg":5.9,"orr":5.8,"rif":5.8,"tif":5.8,"ede":5.8,"fy$":5.8,"fin":5.8,"nci":5.8,"^sn":5.8,"eph":5.8,"mpl":5.8,"nos":5.8,"ago":5.8,"woo":5.8,"inn":5.8,"usi":5.8,"hes":5.8,"rob":5.8,"dy$":5.8,"opp":5.8,"sic":5.8,"inf":5.8,"ule":5.8,"row":5.8,"ppi":5.8,"uth":5.8,"duc":5.8,"ur$":5.8,"fre":5.8,"ngl":5.8,"isi":5.8,"niz":5.8,"pot":5.8,"osc":5.8,"ugh":5.8,"mag":5.8,"^ag":5.8,"ank":5.8,"sil":5.8,"uto":5.8,"uck":5.8,"arg":5.8,"tee":5.8,"ict":5.8,"iva":5.8,"ndr":5.8,"uit":5.8,"ns$":5.8,"pon":5.8,"rum":5.8,"erf":5.8,"evi":5.8,"uct":5.8,"ado":5.8,"emb":5.8,"arl":5.8,"oar":5.8,"ph$":5.8,"dri":5.8,"fis":5.8,"^er":5.8,"dne":5.8,"eto":5.8,"da$":5.8,"owe":5.8,"ink":5.8,"^vo":5.8,"aba":5.8,"iga":5.8,"hoo":5.8,"bas":5.8,"rev":5.8,"ces":5.8,"cs$":5.8,"sar":5.8,"cio":5.8,"amo":5.8,"lti":5.8,"pas":5.8,"^is":5.8,"tem":5.8,"hit":5.8,"nol":5.8,"stu":5.8,"rmo":5.8,"lop":5.8,"bli":5.8,"aff":5.8,"imm":5.8,"vel":5.8,"^nu":5.8,"nab":5.7,"van":5.7,"rro":5.7,"mot":5.7,"lut":5.7,"squ":5.7,"utt":5.7,"cep":5.7,"ics":5.7,"py$":5.7,"oon":5.7,"pel":5.7,"aca":5.7,"cid":5.7,"tag":5.7,"way":5.7,"mol":5.7,"tac":5.7,"boo":5.7,"ski":5.7,"ada":5.7,"bea":5.7,"mos":5.7,"hyd":5.7,"ota":5.7,"ung":5.7,"^cy":5.7,"cos":5.7,"rme":5.7,"lag":5.7,"omb":5.7,"bio":5.7,"tam":5.7,"agi":5.7,"wom":5.7,"bon":5.7,"dom":5.7,"rni":5.7,"dge":5.7,"ony":5.7,"not":5.7,"gri":5.7,"oce":5.7,"led":5.7,"op$":5.7,"ife":5.7,"sec":5.7,"^sk":5.7,"vil":5.7,"ben":5.7,"sat":5.7,"urn":5.7,"whi":5.7,"ves":5.7,"ned":5.7,"abb":5.7,"bed":5.7,"blo":5.7,"mpa":5.7,"ume":5.7,"equ":5.7,"rsi":5.7,"ype":5.7,"llu":5.7,"ngu":5.7,"osp":5.7,"dor":5.7,"ffe":5.7,"toc":5.7,"fle":5.7,"^je":5.7,"cta":5.7,"rbo":5.7,"rib":5.7,"wer":5.7,"icr":5.7,"esp":5.7,"urr":5.7,"ece":5.7,"opa":5.7,"aus":5.7,"lip":5.7,"cam":5.7,"onf":5.7,"dar":5.7,"olu":5.7,"vol":5.7,"sso":5.7,"obi":5.7,"ctr":5.7,"ky$":5.7,"hos":5.7,"pis":5.7,"ecu":5.7,"uli":5.7,"ded":5.7,"tta":5.7,"ibi":5.7,"dat":5.7,"isa":5.7,"rst":5.7,"lay":5.7,"rce":5.7,"tea":5.7,"org":5.6,"irr":5.6,"abo":5.6,"ilo":5.6,"pul":5.6,"scu":5.6,"bol":5.6,"os$":5.6,"ike":5.6,"ude":5.6,"eca":5.6,"arn":5.6,"wat":5.6,"ydr":5.6,"^af":5.6,"nna":5.6,"lne":5.6,"ah$":5.6,"uta":5.6,"bou":5.6,"ceo":5.6,"ars":5.6,"rav":5.6,"mbe":5.6,"ify":5.6,"ava":5.6,"sla":5.6,"mus":5.6,"pur":5.6,"hee":5.6,"thy":5.6,"cru":5.6,"nac":5.6,"oin":5.6,"ro$":5.6,"eck":5.6,"asc":5.6,"ush":5.6,"ois":5.6,"ysi":5.6,"syn":5.6,"sph":5.6,"lif":5.6,"ggi":5.6,"wee":5.6,"hop":5.6,"lai":5.6,"ies":5.6,"rod":5.6,"uff":5.6,"ira":5.6,"dow":5.6,"pac":5.6,"ffi":5.6,"tas":5.6,"aco":5.6,"cut":5.6,"glo":5.6,"tog":5.6,"yst":5.6,"nk$":5.6,"hir":5.6,"eer":5.6,"^ec":5.6,"bbe":5.6,"he$":5.6,"do$":5.6,"vat":5.6,"mid":5.6,"ff$":5.6,"geo":5.6,"rta":5.6,"ken":5.6,"mmi":5.6,"oke":5.6,"ruc":5.6,"^eu":5.6,"cus":5.6,"loo":5.6,"sib":5.6,"acr":5.6,"omy":5.6,"tie":5.6,"nel":5.6,"set":5.6,"^op":5.6,"hed":5.6,"hat":5.6,"rph":5.6,"nam":5.6,"gui":5.6,"chu":5.6,"ias":5.6,"udi":5.6,"uro":5.6,"neu":5.6,"api":5.6,"ket":5.6,"gla":5.6,"cab":5.6,"ump":5.6,"off":5.6,"aft":5.6,"rba":5.6,"bus":5.6,"cum":5.6,"hri":5.6,"no$":5.6,"eng":5.6,"wal":5.6,"add":5.5,"plo":5.5,"hum":5.5,"uss":5.5,"ibe":5.5,"atc":5.5,"coc":5.5,"var":5.5,"ca$":5.5,"tua":5.5,"tou":5.5,"esh":5.5,"wn$":5.5,"fro":5.5,"dea":5.5,"cot":5.5,"rle":5.5,"oat":5.5,"gam":5.5,"nso":5.5,"mph":5.5,"eak":5.5,"eis":5.5,"rbi":5.5,"gua":5.5,"alc":5.5,"onn":5.5,"sig":5.5,"^sm":5.5,"lau":5.5,"fac":5.5,"lad":5.5,"eso":5.5,"oug":5.5,"gue":5.5,"alm":5.5,"mma":5.5,"rry":5.5,"pto":5.5,"uch":5.5,"lde":5.5,"eva":5.5,"ley":5.5,"dre":5.5,"fie":5.5,"rov":5.5,"mpo":5.5,"^ps":5.5,"itr":5.5,"ald":5.5,"nec":5.5,"iri":5.5,"aga":5.5,"uin":5.5,"ipe":5.5,"mba":5.5,"mun":5.5,"ych":5.5,"pil":5.5,"^os":5.5,"ir$":5.5,"ctu":5.5,"fri":5.5,"pie":5.5,"tos":5.5,"nsu":5.5,"aur":5.5,"cil":5.5,"run":5.5,"^my":5.5,"^oc":5.5,"lep":5.5,"lt$":5.5,"sed":5.5,"uar":5.5,"ndu":5.5,"rgi":5.5,"ool":5.5,"sim":5.5,"pra":5.5,"^ev":5.5,"^py":5.5,"rde":5.5,"hia":5.5,"eld":5.5,"uis":5.5,"mbo":5.5,"iel":5.5,"rsh":5.5,"lib":5.5,"iar":5.5,"ngi":5.5,"rcu":5.5,"def":5.5,"chl":5.5,"imo":5.5,"epa":5.5,"nag":5.5,"lys":5.5,"epe":5.5,"wel":5.5,"egr":5.5,"ged":5.5,"nea":5.5,"agn":5.5,"tig":5.5,"tec":5.5,"una":5.5,"rga":5.4,"abe":5.4,"riu":5.4,"tne":5.4,"fil":5.4,"gor":5.4,"hab":5.4,"typ":5.4,"ok$":5.4,"sy$":5.4,"eep":5.4,"via":5.4,"but":5.4,"arp":5.4,"urs":5.4,"ifo":5.4,"ige":5.4,"rli":5.4,"ais":5.4,"sea":5.4,"umm":5.4,"ebo":5.4,"uat":5.4,"roi":5.4,"noc":5.4,"tus":5.4,"fir":5.4,"raf":5.4,"uma":5.4,"tto":5.4,"erd":5.4,"igi":5.4,"roa":5.4,"tiz":5.4,"umi":5.4,"apa":5.4,"mea":5.4,"egi":5.4,"has":5.4,"gne":5.4,"mai":5.4,"soc":5.4,"isp":5.4,"iff":5.4,"rg$":5.4,"yan":5.4,"sa$":5.4,"mod":5.4,"ea$":5.4,"chy":5.4,"cks":5.4,"alk":5.4,"kle":5.4,"^ea":5.4,"aud":5.4,"pir":5.4,"erw":5.4,"lee":5.4,"zer":5.4,"mbl":5.4,"smo":5.4,"ecr":5.4,"opl":5.4,"odo":5.4,"adr":5.4,"sty":5.4,"pea":5.4,"ckl":5.4,"aki":5.4,"oom":5.4,"oba":5.4,"dde":5.4,"oco":5.4,"luc":5.4,"gia":5.4,"thu":5.4,"nif":5.4,"nct":5.4,"ebr":5.4,"flu":5.4,"gas":5.4,"eig":5.4,"riv":5.4,"cki":5.4,"iac":5.4,"ni$":5.4,"uen":5.4,"gli":5.4,"ti$":5.4,"uns":5.4,"tip":5.4,"psy":5.4,"oci":5.4,"hai":5.4,"wit":5.4,"^rh":5.4,"cte":5.4,"mbr":5.4,"eet":5.4,"gna":5.4,"agr":5.4,"li$":5.4,"ipa":5.4,"sli":5.4,"efu":5.4,"fol":5.4,"^up":5.4,"ft$":5.3,"eab":5.3,"vic":5.3,"^ae":5.3,"ap$":5.3,"^ai":5.3,"rew":5.3,"ngs":5.3,"ngo":5.3,"ocr":5.3,"syc":5.3,"div":5.3,"mpr":5.3,"eda":5.3,"far":5.3,"ovi":5.3,"iet":5.3,"iro":5.3,"nog":5.3,"sac":5.3,"nas":5.3,"efi":5.3,"ild":5.3,"bic":5.3,"lid":5.3,"tid":5.3,"smi":5.3,"rs$":5.3,"sle":5.3,"ges":5.3,"lo$":5.3,"osa":5.3,"exc":5.3,"iot":5.3,"bir":5.3,"sum":5.3,"mmo":5.3,"dam":5.3,"aly":5.3,"bia":5.3,"lik":5.3,"rso":5.3,"leo":5.3,"spr":5.3,"ulo":5.3,"lom":5.3,"tum":5.3,"edo":5.3,"io$":5.3,"dep":5.3,"iab":5.3,"dol":5.3,"dil":5.3,"ege":5.3,"eol":5.3,"lap":5.3,"ae$":5.3,"tib":5.3,"sep":5.3,"yro":5.3,"sme":5.3,"rve":5.3,"^ur":5.3,"eac":5.3,"nio":5.3,"eon":5.3,"jac":5.3,"ha$":5.3,"gel":5.3,"alu":5.3,"lun":5.3,"enu":5.3,"det":5.3,"dul":5.3,"go$":5.3,"igr":5.3,"ka$":5.3,"exi":5.3,"hei":5.3,"wea":5.3,"kil":5.3,"sk$":5.3,"bet":5.3,"ri$":5.3,"lav":5.3,"nsa":5.3,"num":5.3,"nga":5.3,"iqu":5.3,"ak$":5.3,"epr":5.3,"nve":5.3,"whe":5.3,"uln":5.3,"^ko":5.3,"sun":5.3,"lve":5.3,"be$":5.3,"oga":5.3,"nop":5.3,"foo":5.3,"irc":5.3,"rei":5.3,"rco":5.3,"ugg":5.3,"sou":5.3,"upp":5.3,"ypo":5.3,"bes":5.3,"mia":5.3,"ntu":5.3,"nie":5.3,"inu":5.3,"mbi":5.3,"exa":5.3,"fal":5.3,"sus":5.3,"ogg":5.3,"onv":5.3,"eam":5.2,"oad":5.2,"rca":5.2,"nap":5.2,"^av":5.2,"bbi":5.2,"idd":5.2,"obb":5.2,"sul":5.2,"^ed":5.2,"^kn":5.2,"acy":5.2,"cip":5.2,"ddl":5.2,"uci":5.2,"mpt":5.2,"hyl":5.2,"ius":5.2,"anu":5.2,"uil":5.2,"lev":5.2,"uan":5.2,"pyr":5.2,"une":5.2,"urb":5.2,"orc":5.2,"ios":5.2,"liv":5.2,"mog":5.2,"rar":5.2,"ova":5.2,"coa":5.2,"lex":5.2,"ngr":5.2,"tot":5.2,"rvi":5.2,"^ty":5.2,"orb":5.2,"see":5.2,"obe":5.2,"pia":5.2,"nad":5.2,"ewa":5.2,"urt":5.2,"gul":5.2,"reo":5.2,"mmu":5.2,"swa":5.2,"^ly":5.2,"im$":5.2,"rva":5.2,"neo":5.2,"fec":5.2,"mad":5.2,"oes":5.2,"eba":5.2,"ney":5.2,"swo":5.2,"put":5.2,"nds":5.2,"nsh":5.2,"reb":5.2,"occ":5.2,"eel":5.2,"^tw":5.2,"ddi":5.2,"rto":5.2,"oxi":5.2,"gno":5.2,"itc":5.2,"cir":5.2,"mak":5.2,"up$":5.2,"^et":5.2,"^il":5.2,"ego":5.2,"nen":5.2,"hie":5.2,"pod":5.2,"dig":5.2,"wan":5.2,"ewo":5.2,"phr":5.2,"hra":5.2,"pop":5.2,"hur":5.2,"hap":5.2,"ube":5.2,"unn":5.2,"wil":5.2,"hus":5.2,"lei":5.2,"cad":5.2,"co$":5.2,"aul":5.2,"die":5.2,"nca":5.2,"eus":5.2,"ody":5.2,"hag":5.2,"new":5.2,"ocu":5.2,"hys":5.2,"ttl":5.2,"aun":5.2,"ndl":5.2,"oct":5.2,"asa":5.2,"ebe":5.2,"ido":5.2,"ssn":5.2,"ird":5.2,"yll":5.2,"hne":5.2,"poi":5.2,"tet":5.2,"tun":5.2,"edu":5.2,"obs":5.2,"inv":5.2,"^ya":5.2,"acu":5.1,"bru":5.1,"oil":5.1,"get":5.1,"tow":5.1,"otr":5.1,"ac$":5.1,"mut":5.1,"tud":5.1,"hau":5.1,"aw$":5.1,"igg":5.1,"hun":5.1,"ubb":5.1,"plu":5.1,"axi":5.1,"oul":5.1,"rda":5.1,"cie":5.1,"oso":5.1,"irt":5.1,"ew$":5.1,"epo":5.1,"awa":5.1,"pid":5.1,"^id":5.1,"^ol":5.1,"ba$":5.1,"tt$":5.1,"ts$":5.1,"yle":5.1,"lte":5.1,"imb":5.1,"asm":5.1,"nig":5.1,"rla":5.1,"obl":5.1,"mp$":5.1,"sth":5.1,"aer":5.1,"sop":5.1,"gil":5.1,"oy$":5.1,"eop":5.1,"nem":5.1,"kar":5.1,"aso":5.1,"asp":5.1,"aug":5.1,"eau":5.1,"rbe":5.1,"ylo":5.1,"ga$":5.1,"bag":5.1,"ag$":5.1,"va$":5.1,"alp":5.1,"xtr":5.1,"oor":5.1,"fun":5.1,"yth":5.1,"rub":5.1,"hre":5.1,"au$":5.1,"neg":5.1,"bst":5.1,"tyl":5.1,"yte":5.1,"ycl":5.1,"mur":5.1,"swe":5.1,"sam":5.1,"ymp":5.1,"ubl":5.1,"efe":5.1,"opt":5.1,"dur":5.1,"agu":5.1,"ssu":5.1,"pun":5.1,"sai":5.1,"loi":5.1,"gh$":5.1,"ipl":5.1,"mbu":5.1,"wis":5.1,"tap":5.1,"nut":5.1,"unk":5.1,"by$":5.1,"psi":5.1,"pt$":5.1,"nim":5.1,"ccu":5.1,"rof":5.1,"gol":5.1,"dou":5.1,"yri":5.1,"ibr":5.1,"mpi":5.1,"rpe":5.1,"yme":5.1,"pap":5.1,"lob":5.1,"^dy":5.1,"^ic":5.1,"^sq":5.1,"abr":5.0,"rpo":5.0,"cau":5.0,"hob":5.0,"vir":5.0,"rke":5.0,"zin":5.0,"em$":5.0,"iph":5.0,"rtu":5.0,"ppl":5.0,"ske":5.0,"avo":5.0,"nfi":5.0,"ubs":5.0,"^wr":5.0,"ced":5.0,"pte":5.0,"apt":5.0,"fli":5.0,"rhe":5.0,"utr":5.0,"ubi":5.0,"raw":5.0,"coo":5.0,"nsp":5.0,"doc":5.0,"bot":5.0,"uce":5.0,"usa":5.0,"nym":5.0,"cry":5.0,"niu":5.0,"leb":5.0,"ipt":5.0,"rsa":5.0,"yne":5.0,"gni":5.0,"og$":5.0,"ex$":5.0,"nee":5.0,"evo":5.0,"fan":5.0,"edn":5.0,"ulu":5.0,"lov":5.0,"sab":5.0,"rci":5.0,"eut":5.0,"eff":5.0,"git":5.0,"ppo":5.0,"pes":5.0,"hec":5.0,"uou":5.0,"stl":5.0,"reh":5.0,"fur":5.0,"yma":5.0,"slo":5.0,"nny":5.0,"rdo":5.0,"tme":5.0,"abs":5.0,"tul":5.0,"ltu":5.0,"clu":5.0,"cyc":5.0,"dip":5.0,"ipo":5.0,"loa":5.0,"shn":5.0,"igo":5.0,"gly":5.0,"hod":5.0,"ppr":5.0,"ehe":5.0,"fat":5.0,"hle":5.0,"spl":5.0,"cet":5.0,"hlo":5.0,"gio":5.0,"phs":5.0,"ix$":5.0,"nai":5.0,"eru":5.0,"alg":5.0,"oof":5.0,"nke":5.0,"tli":5.0,"vor":5.0,"ox$":5.0,"rho":5.0,"hog":5.0,"ecl":5.0,"elt":5.0,"^on":5.0,"iog":5.0,"azi":5.0,"cco":5.0,"ied":5.0,"owl":5.0,"gea":5.0,"cea":5.0,"how":5.0,"had":5.0,"dog":5.0,"bis":5.0,"heo":5.0,"chn":5.0,"ncu":5.0,"was":5.0,"nfl":5.0,"sno":5.0,"hme":5.0,"cca":5.0,"nus":5.0,"leu":5.0,"aid":5.0,"teo":5.0,"lue":5.0,"fus":5.0,"ait":5.0,"exe":5.0,"wei":5.0,"hte":5.0,"fel":5.0,"cif":4.9,"now":4.9,"fen":4.9,"erh":4.9,"hma":4.9,"diu":4.9,"lma":4.9,"vid":4.9,"alv":4.9,"aya":4.9,"shr":4.9,"yer":4.9,"dev":4.9,"rut":4.9,"nfo":4.9,"blu":4.9,"oty":4.9,"nsc":4.9,"rwo":4.9,"ior":4.9,"lur":4.9,"lod":4.9,"too":4.9,"usc":4.9,"un$":4.9,"als":4.9,"nme":4.9,"uer":4.9,"adm":4.9,"dus":4.9,"kan":4.9,"ibu":4.9,"uad":4.9,"nki":4.9,"nqu":4.9,"opy":4.9,"edr":4.9,"dru":4.9,"rgo":4.9,"nfe":4.9,"fit":4.9,"oop":4.9,"noi":4.9,"dac":4.9,"nov":4.9,"icl":4.9,"mir":4.9,"cem":4.9,"esa":4.9,"gma":4.9,"lta":4.9,"vet":4.9,"iom":4.9,"opr":4.9,"got":4.9,"ebu":4.9,"tfu":4.9,"sie":4.9,"kel":4.9,"eye":4.9,"moo":4.9,"^zo":4.9,"toi":4.9,"dim":4.9,"adv":4.9,"rlo":4.9,"kne":4.9,"ltr":4.9,"tep":4.9,"sau":4.9,"doo":4.9,"uba":4.9,"vas":4.9,"^ku":4.9,"^ye":4.9,"jec":4.9,"uda":4.9,"ipi":4.9,"meg":4.9,"hth":4.9,"lyc":4.9,"aqu":4.9,"wri":4.9,"ilt":4.9,"swi":4.9,"uga":4.9,"^gy":4.9,"^ji":4.9,"cci":4.9,"poc":4.9,"hyt":4.9,"igu":4.9,"pee":4.9,"kal":4.9,"mpu":4.9,"sap":4.9,"sex":4.9,"kat":4.9,"^eq":4.9,"^kr":4.9,"alb":4.8,"efa":4.8,"pou":4.8,"nil":4.8,"nid":4.8,"ymo":4.8,"ift":4.8,"voc":4.8,"yna":4.8,"ogo":4.8,"eho":4.8,"nno":4.8,"tir":4.8,"aps":4.8,"pus":4.8,"chm":4.8,"bbl":4.8,"efo":4.8,"rud":4.8,"buc":4.8,"xpe":4.8,"^ul":4.8,"rau":4.8,"pta":4.8,"nau":4.8,"fte":4.8,"gun":4.8,"zar":4.8,"ewi":4.8,"tak":4.8,"sad":4.8,"hio":4.8,"tax":4.8,"pai":4.8,"twi":4.8,"eav":4.8,"kis":4.8,"sky":4.8,"nob":4.8,"pig":4.8,"bun":4.8,"dif":4.8,"ggl":4.8,"gus":4.8,"him":4.8,"bee":4.8,"uca":4.8,"xte":4.8,"sym":4.8,"twa":4.8,"nvi":4.8,"enz":4.8,"ely":4.8,"aye":4.8,"gur":4.8,"vul":4.8,"ncr":4.8,"poo":4.8,"sna":4.8,"goo":4.8,"nre":4.8,"bad":4.8,"aze":4.8,"olt":4.8,"ety":4.8,"yl$":4.8,"amy":4.8,"lph":4.8,"ai$":4.8,"ray":4.8,"cyt":4.8,"kee":4.8,"deb":4.8,"lk$":4.8,"vio":4.8,"ntl":4.8,"oos":4.8,"nip":4.8,"ues":4.8,"^of":4.8,"shm":4.8,"bid":4.8,"cce":4.8,"oda":4.8,"ouc":4.8,"iev":4.8,"oo$":4.8,"osm":4.8,"oan":4.8,"cup":4.8,"nul":4.8,"tz$":4.8,"cog":4.8,"gab":4.8,"eum":4.8,"uet":4.8,"box":4.8,"nli":4.8,"udd":4.8,"ibb":4.8,"lub":4.8,"obo":4.8,"uel":4.8,"gib":4.8,"^ze":4.8,"ki$":4.8,"dab":4.8,"dos":4.8,"yla":4.8,"fou":4.8,"mem":4.8,"eit":4.8,"ryo":4.8,"onr":4.8,"mop":4.8,"ivo":4.8,"emu":4.8,"edd":4.8,"gs$":4.8,"ogn":4.8,"syl":4.8,"dun":4.8,"ncl":4.8,"^ef":4.8,"idg":4.7,"oac":4.7,"rup":4.7,"bab":4.7,"abu":4.7,"dot":4.7,"nod":4.7,"ngt":4.7,"hib":4.7,"jud":4.7,"jun":4.7,"adu":4.7,"rak":4.7,"yto":4.7,"elu":4.7,"cht":4.7,"of$":4.7,"lva":4.7,"yph":4.7,"ocl":4.7,"nn$":4.7,"oya":4.7,"coi":4.7,"yra":4.7,"dst":4.7,"^yo":4.7,"kha":4.7,"etu":4.7,"kno":4.7,"fea":4.7,"tma":4.7,"aka":4.7,"mo$":4.7,"ud$":4.7,"ops":4.7,"hig":4.7,"ked":4.7,"fas":4.7,"nuc":4.7,"gem":4.7,"dli":4.7,"vie":4.7,"odd":4.7,"fes":4.7,"exo":4.7,"^za":4.7,"sei":4.7,"cac":4.7,"ax$":4.7,"gos":4.7,"gha":4.7,"rno":4.7,"glu":4.7,"ppa":4.7,"xis":4.7,"ury":4.7,"tei":4.7,"ats":4.7,"lym":4.7,"itz":4.7,"cka":4.7,"yar":4.7,"pip":4.7,"ig$":4.7,"oqu":4.7,"gru":4.7,"key":4.7,"nfa":4.7,"^zi":4.7,"esu":4.7,"els":4.7,"any":4.7,"edg":4.7,"ffl":4.7,"ewe":4.7,"oe$":4.7,"mni":4.7,"iba":4.7,"yin":4.7,"ya$":4.7,"uls":4.7,"urc":4.7,"suc":4.7,"who":4.7,"^mc":4.7,"mb$":4.7,"elm":4.7,"asu":4.7,"aha":4.7,"dir":4.7,"gou":4.7,"ab$":4.7,"cov":4.7,"ldi":4.7,"lew":4.7,"rui":4.7,"oic":4.7,"ips":4.7,"auc":4.7,"rey":4.7,"epl":4.7,"bos":4.7,"osh":4.7,"bow":4.7,"rpr":4.7,"uts":4.7,"di$":4.6,"upl":4.6,"nle":4.6,"rbu":4.6,"ocy":4.6,"raz":4.6,"lyp":4.6,"nha":4.6,"eog":4.6,"boy":4.6,"rki":4.6,"sif":4.6,"nfu":4.6,"egu":4.6,"day":4.6,"dys":4.6,"efl":4.6,"ucc":4.6,"pad":4.6,"nep":4.6,"jur":4.6,"rah":4.6,"urd":4.6,"dyn":4.6,"roe":4.6,"fe$":4.6,"ask":4.6,"miz":4.6,"lmi":4.6,"ep$":4.6,"iop":4.6,"pag":4.6,"two":4.6,"haw":4.6,"tub":4.6,"efr":4.6,"zoo":4.6,"esm":4.6,"lto":4.6,"bec":4.6,"upt":4.6,"bse":4.6,"hoc":4.6,"vab":4.6,"eor":4.6,"fia":4.6,"fid":4.6,"lme":4.6,"lca":4.6,"lsi":4.6,"ror":4.6,"sag":4.6,"sua":4.6,"tty":4.6,"hi$":4.6,"kie":4.6,"kab":4.6,"cob":4.6,"fig":4.6,"urp":4.6,"uid":4.6,"slu":4.6,"inh":4.6,"lmo":4.6,"eps":4.6,"hac":4.6,"nts":4.6,"lyt":4.6,"ks$":4.6,"dmi":4.6,"ypt":4.6,"orl":4.6,"ds$":4.6,"irl":4.6,"isl":4.6,"yon":4.6,"azo":4.6,"rrh":4.6,"ioc":4.6,"yse":4.6,"apl":4.6,"wes":4.6,"pom":4.6,"cei":4.6,"mam":4.6,"egg":4.6,"shu":4.6,"thl":4.6,"wai":4.6,"etc":4.6,"fly":4.6,"fee":4.6,"tyr":4.6,"teg":4.6,"iam":4.6,"^om":4.6,"dee":4.6,"idu":4.6,"idn":4.6,"lyn":4.6,"ps$":4.6,"coe":4.6,"sot":4.6,"nex":4.6,"niv":4.6,"iag":4.6,"twe":4.6,"tut":4.6,"zan":4.6,"ckb":4.6,"za$":4.6,"ngh":4.6,"yel":4.6,"odu":4.6,"dai":4.6,"god":4.6,"unr":4.6,"bod":4.5,"kir":4.5,"zed":4.5,"ved":4.5,"ozo":4.5,"udg":4.5,"elf":4.5,"tox":4.5,"aic":4.5,"alf":4.5,"lga":4.5,"ahs":4.5,"mig":4.5,"teu":4.5,"zon":4.5,"rug":4.5,"pse":4.5,"ync":4.5,"tla":4.5,"uge":4.5,"eek":4.5,"cav":4.5,"eoc":4.5,"izz":4.5,"cow":4.5,"ubt":4.5,"^us":4.5,"jan":4.5,"oup":4.5,"yli":4.5,"dag":4.5,"did":4.5,"ads":4.5,"fai":4.5,"chs":4.5,"ogu":4.5,"ews":4.5,"ndy":4.5,"nhe":4.5,"nbe":4.5,"ug$":4.5,"oki":4.5,"hoe":4.5,"arv":4.5,"onu":4.5,"fru":4.5,"law":4.5,"cod":4.5,"rfu":4.5,"^ox":4.5,"lco":4.5,"dum":4.5,"lbe":4.5,"iec":4.5,"irs":4.5,"bo$":4.5,"aza":4.5,"thm":4.5,"ou$":4.5,"mau":4.5,"moc":4.5,"xic":4.5,"rys":4.5,"hiz":4.5,"ucl":4.5,"hno":4.5,"rha":4.5,"rpa":4.5,"rym":4.5,"isk":4.5,"rul":4.5,"rl$":4.5,"cky":4.5,"elv":4.5,"erk":4.5,"url":4.5,"vag":4.5,"tup":4.5,"rfe":4.5,"lbo":4.5,"ams":4.5,"acl":4.5,"yce":4.5,"yco":4.5,"owa":4.5,"ik$":4.5,"so$":4.5,"mab":4.5,"ldo":4.5,"rfi":4.5,"kit":4.5,"nur":4.5,"lfi":4.5,"lel":4.5,"yn$":4.5,"nho":4.5,"hid":4.5,"gum":4.5,"yal":4.5,"zen":4.5,"rok":4.5,"ogl":4.5,"jer":4.5,"oxy":4.5,"cun":4.5,"onp":4.5,"lil":4.5,"euc":4.5,"oub":4.5,"^eg":4.5,"^ei":4.5,"gme":4.5,"heb":4.5,"ux$":4.5,"gie":4.5,"ows":4.5,"dwa":4.5,"irm":4.5,"diz":4.5,"ez$":4.5,"rty":4.5,"cai":4.5,"oud":4.5,"imu":4.5,"amu":4.5,"yti":4.5,"rp$":4.5,"chw":4.5,"ulf":4.5,"nav":4.5,"lef":4.5,"wag":4.5,"lug":4.5,"ulg":4.5,"nsm":4.5,"lst":4.4,"lch":4.4,"dop":4.4,"gir":4.4,"ptu":4.4,"epp":4.4,"liq":4.4,"enh":4.4,"ecc":4.4,"viv":4.4,"ryp":4.4,"asy":4.4,"eos":4.4,"ees":4.4,"apr":4.4,"exu":4.4,"toe":4.4,"edl":4.4,"hym":4.4,"seb":4.4,"rds":4.4,"opu":4.4,"epu":4.4,"sew":4.4,"seu":4.4,"ppy":4.4,"spu":4.4,"rsu":4.4,"may":4.4,"unf":4.4,"^od":4.4,"ho$":4.4,"bso":4.4,"hae":4.4,"deo":4.4,"jou":4.4,"fet":4.4,"rwa":4.4,"eem":4.4,"ahe":4.4,"hwa":4.4,"ilm":4.4,"rsp":4.4,"enb":4.4,"ov$":4.4,"hak":4.4,"nun":4.4,"pog":4.4,"nty":4.4,"utu":4.4,"scl":4.4,"ilb":4.4,"rly":4.4,"tau":4.4,"dua":4.4,"ulp":4.4,"ii$":4.4,"gau":4.4,"bby":4.4,"big":4.4,"gai":4.4,"aby":4.4,"uir":4.4,"pa$":4.4,"cib":4.4,"stm":4.4,"eid":4.4,"hav":4.4,"gad":4.4,"gog":4.4,"nma":4.4,"nsk":4.4,"oas":4.4,"bum":4.4,"umo":4.4,"lah":4.4,"ghe":4.4,"oft":4.4,"ebi":4.4,"nnu":4.4,"uru":4.4,"oen":4.4,"awn":4.4,"neb":4.4,"xer":4.4,"reu":4.4,"ek$":4.4,"dsm":4.4,"wic":4.4,"bug":4.4,"jam":4.4,"wha":4.4,"sui":4.4,"ots":4.4,"enl":4.4,"enf":4.4,"eup":4.4,"vac":4.4,"olk":4.4,"olv":4.4,"eil":4.4,"adj":4.4,"oit":4.4,"dve":4.4,"ady":4.4,"mec":4.4,"rpi":4.4,"si$":4.4,"iki":4.4,"rpl":4.4,"liu":4.4,"lul":4.4,"lvi":4.4,"lol":4.4,"sey":4.4,"eot":4.4,"esq":4.4,"hni":4.4,"osy":4.4,"rtl":4.4,"usp":4.4,"atl":4.4,"dib":4.4,"eom":4.4,"voi":4.4,"^az":4.4,"kst":4.4,"beg":4.4,"nev":4.4,"smu":4.4,"ob$":4.4,"uco":4.4,"sav":4.4,"eap":4.4,"rru":4.4,"tex":4.4,"unb":4.4,"xpl":4.4,"^ey":4.4,"^it":4.4,"laz":4.3,"ulc":4.3,"cag":4.3,"eag":4.3,"onl":4.3,"lth":4.3,"rqu":4.3,"loy":4.3,"ibo":4.3,"emm":4.3,"ls$":4.3,"hex":4.3,"yre":4.3,"tba":4.3,"ubr":4.3,"tob":4.3,"urv":4.3,"dry":4.3,"ndb":4.3,"arf":4.3,"eg$":4.3,"zy$":4.3,"owb":4.3,"uno":4.3,"usk":4.3,"pst":4.3,"cub":4.3,"pru":4.3,"uph":4.3,"fib":4.3,"lf$":4.3,"onm":4.3,"bib":4.3,"ymi":4.3,"apy":4.3,"upr":4.3,"dma":4.3,"tuo":4.3,"noo":4.3,"eny":4.3,"lud":4.3,"dsh":4.3,"oel":4.3,"yno":4.3,"mom":4.3,"nka":4.3,"lm$":4.3,"anz":4.3,"pht":4.3,"otl":4.3,"moi":4.3,"ssy":4.3,"tsh":4.3,"zil":4.3,"eha":4.3,"eec":4.3,"rtr":4.3,"itl":4.3,"eud":4.3,"oir":4.3,"apu":4.3,"yis":4.3,"cic":4.3,"ryl":4.3,"mi$":4.3,"rcl":4.3,"pow":4.3,"hbo":4.3,"lba":4.3,"lge":4.3,"mne":4.3,"iod":4.3,"pne":4.3,"izo":4.3,"rts":4.3,"shy":4.3,"sev":4.3,"sbu":4.3,"fau":4.3,"^aw":4.3,"ye$":4.3,"bai":4.3,"kes":4.3,"dwi":4.3,"llb":4.3,"zle":4.3,"gho":4.3,"odl":4.3,"ols":4.3,"sni":4.3,"hli":4.3,"utc":4.3,"hep":4.3,"hoa":4.3,"elp":4.3,"pay":4.3,"ubc":4.3,"^kh":4.3,"^vu":4.3,"bba":4.2,"yde":4.2,"wle":4.2,"iap":4.2,"siz":4.2,"agm":4.2,"gga":4.2,"aig":4.2,"rfa":4.2,"uvi":4.2,"dex":4.2,"mie":4.2,"gyn":4.2,"nfr":4.2,"nwa":4.2,"vig":4.2,"tav":4.2,"tod":4.2,"dly":4.2,"kho":4.2,"kli":4.2,"nik":4.2,"zzl":4.2,"oru":4.2,"ovo":4.2,"owd":4.2,"tst":4.2,"iny":4.2,"tbo":4.2,"omn":4.2,"^by":4.2,"kni":4.2,"goe":4.2,"sod":4.2,"unm":4.2,"unp":4.2,"^ny":4.2,"xia":4.2,"enr":4.2,"uzz":4.2,"aim":4.2,"ua$":4.2,"cqu":4.2,"das":4.2,"jus":4.2,"adl":4.2,"nei":4.2,"fab":4.2,"rgu":4.2,"agl":4.2,"ska":4.2,"lci":4.2,"coh":4.2,"onk":4.2,"kia":4.2,"lls":4.2,"hti":4.2,"ays":4.2,"eim":4.2,"nua":4.2,"gyr":4.2,"rmu":4.2,"ywo":4.2,"seg":4.2,"urf":4.2,"nsf":4.2,"cch":4.2,"wig":4.2,"bud":4.2,"nsl":4.2,"ets":4.2,"mud":4.2,"ohe":4.2,"wen":4.2,"pub":4.2,"urm":4.2,"pso":4.2,"seq":4.2,"nvo":4.2,"pep":4.2,"^io":4.2,"dwo":4.2,"bje":4.2,"bom":4.2,"hoi":4.2,"ckn":4.2,"afe":4.2,"xin":4.2,"rik":4.2,"ilu":4.2,"rfo":4.2,"kma":4.2,"aln":4.2,"lpa":4.2,"igm":4.2,"ckw":4.2,"rhi":4.2,"ubm":4.2,"rox":4.2,"ugu":4.2,"ggy":4.2,"ub$":4.2,"udo":4.2,"hwo":4.2,"rks":4.2,"ilk":4.2,"irk":4.2,"bog":4.2,"nwo":4.2,"hay":4.2,"hyr":4.2,"loq":4.2,"upi":4.2,"fam":4.2,"^gh":4.2,"^kl":4.2,"^ot":4.2,"^xe":4.2,"tiu":4.2,"joi":4.2,"lty":4.2,"ec$":4.2,"ael":4.2,"sir":4.2,"ffo":4.2,"gee":4.2,"rdr":4.2,"boi":4.2,"lgi":4.2,"icy":4.2,"gn$":4.2,"quo":4.2,"muc":4.2,"ys$":4.2,"mah":4.2,"bie":4.2,"ciz":4.2,"gst":4.2,"ifu":4.2,"dei":4.2,"^aq":4.2,"sas":4.2,"otu":4.2,"thw":4.2,"kla":4.2,"oer":4.2,"kwa":4.2,"wl$":4.2,"ods":4.2,"sip":4.2,"azz":4.2,"ofi":4.2,"dba":4.2,"otc":4.2,"lki":4.2,"tad":4.2,"pab":4.2,"mmy":4.2,"ipu":4.2,"suf":4.2,"olf":4.1,"aru":4.1,"umu":4.1,"lda":4.1,"myc":4.1,"gto":4.1,"ika":4.1,"rae":4.1,"ssm":4.1,"kid":4.1,"lae":4.1,"lka":4.1,"rgy":4.1,"vy$":4.1,"nkl":4.1,"tef":4.1,"zoi":4.1,"fed":4.1,"eze":4.1,"tly":4.1,"mps":4.1,"dup":4.1,"awk":4.1,"yes":4.1,"ajo":4.1,"gag":4.1,"ils":4.1,"ayo":4.1,"dau":4.1,"ef$":4.1,"eir":4.1,"ief":4.1,"ofe":4.1,"bob":4.1,"ghs":4.1,"odg":4.1,"wne":4.1,"ryn":4.1,"utl":4.1,"taf":4.1,"wol":4.1,"lso":4.1,"rue":4.1,"acq":4.1,"ifl":4.1,"mle":4.1,"mob":4.1,"xan":4.1,"gid":4.1,"lse":4.1,"lpi":4.1,"mna":4.1,"mim":4.1,"isb":4.1,"rex":4.1,"xid":4.1,"isu":4.1,"nza":4.1,"ynt":4.1,"atm":4.1,"esb":4.1,"ckh":4.1,"lak":4.1,"tok":4.1,"nba":4.1,"dew":4.1,"rwe":4.1,"pok":4.1,"jug":4.1,"dho":4.1,"inl":4.1,"icc":4.1,"hew":4.1,"oal":4.1,"inq":4.1,"luo":4.1,"fut":4.1,"env":4.1,"exh":4.1,"xpo":4.1,"gig":4.1,"^ut":4.1,"^yu":4.1,"mio":4.1,"ccl":4.1,"odr":4.1,"uac":4.1,"dhe":4.1,"pau":4.1,"tmo":4.1,"aho":4.1,"chb":4.1,"bi$":4.1,"oa$":4.1,"giv":4.1,"nae":4.1,"maz":4.1,"ndm":4.1,"ipr":4.1,"hov":4.1,"anh":4.1,"ulm":4.1,"eez":4.1,"rdu":4.1,"roy":4.1,"say":4.1,"dub":4.1,"osu":4.1,"von":4.1,"lwo":4.1,"saw":4.1,"ksh":4.1,"nju":4.1,"cys":4.1,"sbo":4.1,"eaf":4.1,"wns":4.1,"gut":4.1,"tui":4.1,"^ig":4.1,"^oa":4.1,"ev$":4.0,"nak":4.0,"zzi":4.0,"rb$":4.0,"ei$":4.0,"haf":4.0,"emn":4.0,"cae":4.0,"eic":4.0,"wed":4.0,"aty":4.0,"mst":4.0,"lax":4.0,"anl":4.0,"zym":4.0,"ko$":4.0,"hiv":4.0,"rka":4.0,"arq":4.0,"ci$":4.0,"kag":4.0,"mov":4.0,"oka":4.0,"nbo":4.0,"ttr":4.0,"uve":4.0,"ndw":4.0,"nef":4.0,"wir":4.0,"bay":4.0,"cko":4.0,"ndh":4.0,"oet":4.0,"kra":4.0,"isd":4.0,"unl":4.0,"uor":4.0,"haz":4.0,"ifa":4.0,"eei":4.0,"heu":4.0,"dda":4.0,"sog":4.0,"dju":4.0,"eo$":4.0,"oho":4.0,"zo$":4.0,"hmi":4.0,"eki":4.0,"ygo":4.0,"bry":4.0,"amn":4.0,"its":4.0,"giz":4.0,"nya":4.0,"thn":4.0,"ryt":4.0,"hev":4.0,"ubo":4.0,"obu":4.0,"aym":4.0,"dth":4.0,"npo":4.0,"arw":4.0,"af$":4.0,"hru":4.0,"hut":4.0,"kam":4.0,"stf":4.0,"oog":4.0,"owi":4.0,"raj":4.0,"hug":4.0,"dah":4.0,"isf":4.0,"^oo":4.0,"veg":4.0,"bsc":4.0,"uie":4.0,"elb":4.0,"adh":4.0,"aes":4.0,"fix":4.0,"lux":4.0,"ffr":4.0,"afr":4.0,"rgl":4.0,"rgr":4.0,"rsc":4.0,"ggr":4.0,"sue":4.0,"wav":4.0,"jar":4.0,"iad":4.0,"deu":4.0,"nla":4.0,"teb":4.0,"max":4.0,"sbe":4.0,"soi":4.0,"hua":4.0,"vou":4.0,"awl":4.0,"yca":4.0,"hfu":4.0,"tsm":4.0,"eds":4.0,"beh":4.0,"lsh":4.0,"rwi":4.0,"bif":4.0,"oze":4.0,"olm":4.0,"fug":4.0,"sef":4.0,"onj":4.0,"eod":4.0,"nro":4.0,"tsi":4.0,"^gn":4.0,"unw":4.0,"npr":4.0,"^zy":4.0,"ib$":3.9,"ms$":3.9,"iru":3.9,"dmo":3.9,"yea":3.9,"agh":3.9,"rfl":3.9,"irg":3.9,"kro":3.9,"rnu":3.9,"po$":3.9,"fon":3.9,"nzo":3.9,"nib":3.9,"lgo":3.9,"lke":3.9,"oha":3.9,"orf":3.9,"myt":3.9,"nky":3.9,"lya":3.9,"cya":3.9,"xy$":3.9,"xio":3.9,"if$":3.9,"ypi":3.9,"req":3.9,"wy$":3.9,"tah":3.9,"urk":3.9,"xen":3.9,"ayl":3.9,"nbu":3.9,"wid":3.9,"soo":3.9,"tfi":3.9,"fog":3.9,"ddy":3.9,"dca":3.9,"uic":3.9,"jor":3.9,"kri":3.9,"ebl":3.9,"stw":3.9,"yol":3.9,"nva":3.9,"xyl":3.9,"fti":3.9,"upa":3.9,"joy":3.9,"xci":3.9,"iya":3.9,"dap":3.9,"wa$":3.9,"adw":3.9,"ciu":3.9,"lha":3.9,"ims":3.9,"goa":3.9,"vsk":3.9,"gom":3.9,"ghi":3.9,"lui":3.9,"ywa":3.9,"yso":3.9,"lsa":3.9,"rf$":3.9,"umn":3.9,"zab":3.9,"orw":3.9,"xem":3.9,"fem":3.9,"gov":3.9,"phl":3.9,"eft":3.9,"rtm":3.9,"oc$":3.9,"poe":3.9,"egm":3.9,"eiv":3.9,"rya":3.9,"inm":3.9,"tu$":3.9,"aub":3.9,"aux":3.9,"xil":3.9,"vai":3.9,"ckf":3.9,"meo":3.9,"kov":3.9,"yba":3.9,"dt$":3.9,"wra":3.9,"deg":3.9,"tsu":3.9,"psa":3.9,"hry":3.9,"ngy":3.9,"web":3.9,"lds":3.9,"ruf":3.9,"hul":3.9,"gob":3.9,"dod":3.9,"inb":3.9,"lua":3.9,"soa":3.9,"obj":3.9,"^oi":3.9,"sud":3.9,"^um":3.9,"rax":3.8,"bef":3.8,"bys":3.8,"aea":3.8,"rhy":3.8,"dha":3.8,"dso":3.8,"afi":3.8,"rbr":3.8,"uas":3.8,"kim":3.8,"mei":3.8,"goi":3.8,"lhe":3.8,"loe":3.8,"sba":3.8,"yot":3.8,"axe":3.8,"rsk":3.8,"vo$":3.8,"ybo":3.8,"hok":3.8,"saf":3.8,"vad":3.8,"ckt":3.8,"eke":3.8,"bak":3.8,"lal":3.8,"rns":3.8,"ssw":3.8,"bau":3.8,"aum":3.8,"yam":3.8,"you":3.8,"oye":3.8,"shw":3.8,"onw":3.8,"cim":3.8,"hif":3.8,"hub":3.8,"ums":3.8,"iv$":3.8,"nmo":3.8,"ups":3.8,"egl":3.8,"pam":3.8,"vap":3.8,"^eb":3.8,"wre":3.8,"^pt":3.8,"nry":3.8,"bsi":3.8,"hla":3.8,"myo":3.8,"dme":3.8,"izi":3.8,"igl":3.8,"rcr":3.8,"luv":3.8,"siu":3.8,"sak":3.8,"nue":3.8,"esl":3.8,"xim":3.8,"peo":3.8,"oui":3.8,"ofa":3.8,"nub":3.8,"hyg":3.8,"wak":3.8,"enk":3.8,"eb$":3.8,"rr$":3.8,"sp$":3.8,"pno":3.8,"rix":3.8,"^ax":3.8,"kbo":3.8,"ckp":3.8,"lyr":3.8,"lho":3.8,"ybe":3.8,"rdl":3.8,"jol":3.8,"dlo":3.8,"jin":3.8,"lyb":3.8,"map":3.8,"adb":3.8,"stb":3.8,"mpy":3.8,"rbl":3.8,"pio":3.8,"olc":3.8,"toa":3.8,"jes":3.8,"isr":3.8,"sys":3.8,"xce":3.8,"xpa":3.8,"htl":3.8,"sof":3.8,"ubd":3.8,"zi$":3.7,"aeo":3.7,"xtu":3.7,"lfo":3.7,"ffa":3.7,"xat":3.7,"iz$":3.7,"doe":3.7,"lbu":3.7,"lcu":3.7,"leh":3.7,"dad":3.7,"kai":3.7,"kor":3.7,"erj":3.7,"lyz":3.7,"iko":3.7,"anj":3.7,"nsw":3.7,"roz":3.7,"pi$":3.7,"nze":3.7,"zel":3.7,"uip":3.7,"peg":3.7,"wro":3.7,"ynd":3.7,"ubu":3.7,"uk$":3.7,"civ":3.7,"kwo":3.7,"sfi":3.7,"llf":3.7,"tze":3.7,"eeb":3.7,"elg":3.7,"zza":3.7,"ieg":3.7,"enw":3.7,"ao$":3.7,"tsk":3.7,"bui":3.7,"ngb":3.7,"onb":3.7,"onh":3.7,"nri":3.7,"hts":3.7,"unh":3.7,"ffy":3.7,"miu":3.7,"seo":3.7,"mys":3.7,"mum":3.7,"yor":3.7,"dov":3.7,"xam":3.7,"jon":3.7,"thf":3.7,"joh":3.7,"vot":3.7,"xpr":3.7,"gim":3.7,"iah":3.7,"mug":3.7,"vib":3.7,"^pn":3.7,"aal":3.7,"aar":3.7,"arh":3.7,"abd":3.7,"bs$":3.7,"ym$":3.7,"cui":3.7,"mix":3.7,"ixt":3.7,"dvi":3.7,"obr":3.7,"ahm":3.7,"ids":3.7,"akh":3.7,"lbi":3.7,"lfa":3.7,"llh":3.7,"lwa":3.7,"su$":3.7,"lyg":3.7,"boc":3.7,"sfo":3.7,"mok":3.7,"dse":3.7,"ysa":3.7,"anf":3.7,"hwe":3.7,"gi$":3.7,"ply":3.7,"uke":3.7,"duo":3.7,"xua":3.7,"bah":3.7,"vey":3.7,"xon":3.7,"zyg":3.7,"jul":3.7,"rgh":3.7,"dwe":3.7,"cak":3.7,"esk":3.7,"sda":3.7,"gym":3.7,"tuf":3.7,"vei":3.7,"ulk":3.7,"pup":3.7,"ucr":3.7,"shb":3.7,"ssp":3.7,"yng":3.7,"jos":3.7,"feu":3.7,"eka":3.7,"myr":3.7,"pew":3.7,"xec":3.7,"ymb":3.7,"cym":3.7,"sfe":3.7,"uee":3.7,"pug":3.7,"fum":3.7,"ilv":3.7,"egn":3.7,"kur":3.7,"pav":3.7,"^xx":3.7,"bam":3.6,"zoa":3.6,"gap":3.6,"tew":3.6,"^ah":3.6,"irb":3.6,"wma":3.6,"iry":3.6,"aja":3.6,"^ak":3.6,"owm":3.6,"cew":3.6,"ixi":3.6,"myl":3.6,"gwa":3.6,"ui$":3.6,"eia":3.6,"uiv":3.6,"ypa":3.6,"uab":3.6,"mip":3.6,"inw":3.6,"tuc":3.6,"ypn":3.6};
    const wlScore = w => { const x = '^' + w.toLowerCase() + '$'; let t = 0, n = 0; for (let k = 0; k < x.length - 2; k++) { t += WL_T[x.substr(k, 3)] || 0; n++; } return n ? t / n : 0; };
    const PUBLISHER = /\b(publish(?:ers?|ing)|press|books|inc|ltd|llc|company|co|corp|penguin|harper(?:collins)?|random|house|oxford|cambridge|wiley|springer|pearson|mcgraw|hill|macmillan|simon|schuster|hachette|scholastic|elsevier|routledge|university|edition|editions|library|group)\b/i;
    const PARTICLE = /^(van|von|de|da|del|della|di|der|den|du|la|le|bin|ibn|al|el|mc|mac|st|ter|ten)$/;
    function cleanAuthorName(raw) {
        if (!raw) return '';
        let s = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
        // Flip "Feynman, Richard P." -> "Richard P. Feynman"
        const lf = /^([A-Z][a-zA-Z'\u2019-]+),\s*([A-Z][a-zA-Z.'\u2019\s-]{1,36})$/.exec(s);
        if (lf) s = `${lf[2].trim()} ${lf[1].trim()}`;
        s = s.replace(/^(?:by|written by|author|edited by|translated by)\s*[:\-]?\s*/i, '').trim();
        s = s.replace(/\s*(?:,|;|\(|\[|\band\b|\bet al\.?|\bph\.?d\.?|\bm\.?d\.?|\bjr\.?|\bsr\.?|\bcopyright\b|\ball rights\b).*$/i, '').trim();
        if (!s || s.length < 3 || s.length > 52) return '';
        const ws = s.split(/\s+/);
        if (ws.length < 2 || ws.length > 5) return '';
        if (ws.some(w => BAD_AUTHOR.test(w) || /\d/.test(w)) || PUBLISHER.test(s)) return '';
        if (!ws.every((w, i) => (i > 0 && i < ws.length - 1 && PARTICLE.test(w)) || /^\p{Lu}[\p{L}'\u2019.-]*$/u.test(w))) return '';
        return s;
    }

    function findBookAuthor(rawText, lines, metaAuthor, bookTitle, filename) {
        const fromMeta = cleanAuthorName(metaAuthor);
        if (fromMeta) return fromMeta;
        const headText = rawText.slice(0, 4500);
        // 1. Explicit "by Author Name" or "Author: Author Name"
        const byPatterns = [
            /(?:^|\n)[ \t]*(?:written[ \t]+)?by[ \t]+([A-Z][a-zA-Z'\u2019-]+(?:[ \t]+[A-Z]\.?){0,2}[ \t]+[A-Z][a-zA-Z'\u2019-]+(?:[ \t]+[A-Z][a-zA-Z'\u2019-]+)?)\b/m,
            /(?:^|\n)[ \t]*author[ \t]*[:\-][ \t]*([A-Z][a-zA-Z'\u2019-]+(?:[ \t]+[A-Z]\.?){0,2}[ \t]+[A-Z][a-zA-Z'\u2019-]+)\b/im,
        ];
        for (const re of byPatterns) {
            const m = re.exec(headText);
            if (m) {
                const c = cleanAuthorName(m[1]);
                if (c && (!bookTitle || c.toLowerCase() !== bookTitle.toLowerCase())) return c;
            }
        }
        // 2. Standalone author name line near the top (first 15 lines on page 1-3)
        const titleLow = (bookTitle || '').toLowerCase();
        for (const l of (lines || []).slice(0, 18)) {
            if (l.page && l.page > 3) continue;
            const t = (l.t || '').trim();
            if (!t || t.toLowerCase() === titleLow) continue;
            if (/^(chapter|part|contents|table of|preface|foreword|introduction|edition|published|copyright|isbn|all rights)/i.test(t)) continue;
            const c = cleanAuthorName(t);
            if (c) return c;
        }
        // 3. "Title - Author" in the file name, then the copyright line (publishers are rejected by cleanAuthorName)
        const fnm = /^(.{3,80}?)\s+[-\u2013\u2014]\s+(.{3,50})$/.exec(String(filename || '').replace(/\.[^.]*$/, '').replace(/_+/g, ' ').trim());
        if (fnm) { const a = cleanAuthorName(fnm[2]) || cleanAuthorName(fnm[1]); if (a) return a; }
        const cm = /(?:copyright|\u00a9|\(c\))[ \t]*(?:\u00a9|\(c\))?[ \t]*(?:19|20)\d{2}[ \t,]*(?:by[ \t]+)?([^\n.]{4,44})/i.exec(headText);
        if (cm) { const a = cleanAuthorName(cm[1]); if (a) return a; }
        return '';
    }

    function buildBookName(title, author) {
        const cleanPart = (s, maxLen) => {
            let out = String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
            out = out.replace(/^[._\-\s]+|[._\-\s]+$/g, '');
            if (out.length > maxLen) out = out.slice(0, maxLen).replace(/\s+\S*$/, '').trim();
            return out;
        };
        let t = cleanPart(title, 64);
        if (t.length > 3 && t === t.toUpperCase() && /[A-Z]{3}/.test(t)) t = t.toLowerCase().replace(/(^|[\s:(-])([a-z])/g, (m, p, c) => p + c.toUpperCase()).replace(/\b(Of|And|The|In|On|For|To|A|An|Vs)\b(?!^)/g, (m, w, o) => o ? w.toLowerCase() : w);
        const a = cleanPart(author, 44);
        if (t && a && !t.toLowerCase().includes(a.toLowerCase())) return `${t} - ${a}`;
        return t || a || '';
    }

    const CATEGORIES = [
        { id: 'book', label: 'Book', score: c => (c.ext === 'epub' ? 8 : 0) + (c.pages >= 30 ? 3.5 : c.pages >= 15 ? 1.5 : 0) + count(/\b(isbn|all rights reserved|library of congress|published by|first published|paperback|hardcover|printed in)\b/gi, c.text) * 2.5 + count(/\b(preface|foreword|prologue|epilogue|acknowledgments?|table of contents|contents)\b/gi, c.text) * 1.4 + (c.bookAuthor ? 2.5 : 0) + (has(/\bchapter\s+(?:1|i|one)\b/i, c.text) ? 1.5 : 0),
            build: c => [c.title || c.topic, c.bookAuthor], isBook: true },
        { id: 'invoice', label: 'Invoice', score: c => has(/\binvoice\b/i, c.top) * 5 + has(/\binvoice\b/i, c.text) * 1 + count(/\b(bill to|ship to|subtotal|total due|amount due|balance due|due date|payment terms|po number|vat|gst)\b/gi, c.text) * 1.2 + (c.invNo ? 1 : 0),
            build: c => ['Invoice', c.org, c.invNo, fmtDay(c.date)] },
        { id: 'receipt', label: 'Receipt', score: c => has(/\breceipt\b/i, c.top) * 5 + has(/\breceipt\b/i, c.text) + count(/\b(cashier|change due|paid by|card ending|transaction (?:id|no)|thank you for (?:your )?(?:purchase|shopping|visit))\b/gi, c.text) * 1.5,
            build: c => ['Receipt', c.org, fmtDay(c.date)] },
        { id: 'utility', label: 'Utility Bill', score: c => (c.utility ? 2 : 0) + has(/\b(bill|statement)\b/i, c.top) * 1.5 + count(/\b(kwh|units consumed|meter (?:reading|no)|billing period|amount payable|consumer (?:no|number)|due date|previous reading|current reading|tariff|account number)\b/gi, c.text) * 1.4,
            build: c => [c.utility || 'Utility', 'Bill', fmtMonth(c.date)] },
        { id: 'financial', label: 'Financial Document', score: c => count(/\b(bank statement|account number|opening balance|closing balance|payslip|pay slip|net pay|gross pay|salary|tax return|balance sheet|ledger|transactions?|withdrawal|deposit|iban|ifsc)\b/gi, c.text) * 1.3,
            build: c => [/payslip|pay slip|net pay|gross pay/i.test(c.text) ? 'Payslip' : /bank statement|opening balance|closing balance/i.test(c.text) ? 'Bank_Statement' : /tax return/i.test(c.text) ? 'Tax_Return' : 'Financial_Document', c.org, fmtMonth(c.date)] },
        { id: 'certificate', label: 'Certificate', score: c => has(/\bcertificate\b/i, c.top) * 4 + count(/\b(certify that|hereby certif\w+|awarded to|presented to|successfully completed|diploma|admission|this is to certify|in recognition of)\b/gi, c.text) * 1.8,
            build: c => [(/^(university|college|school|institute|academy)\b/i.exec(c.org || '') || [''])[0], c.titleLooksLike(/certificate|diploma|admission|award/i) ? c.title : 'Certificate'] },
        { id: 'identity', label: 'Identity Document', score: c => count(/\b(passport|driver'?s? licen[cs]e|national id(?:entity)?(?: card)?|identity card|aadhaar|social security|nationality|date of birth|place of birth|mrz|issuing authority|id number)\b/gi, c.text) * 1.7,
            // Privacy: only the document type is used. Never names, numbers or dates from an identity document.
            build: c => [/passport/i.test(c.text) ? 'Passport' : /licen[cs]e/i.test(c.text) ? 'Drivers_License' : /aadhaar/i.test(c.text) ? 'Aadhaar_Card' : /social security/i.test(c.text) ? 'Social_Security_Card' : 'Identity_Document'], privacy: true },
        { id: 'research', label: 'Research Paper', score: c => has(/\babstract\b/i, c.head) * 3 + Math.min(4, count(/\b(introduction|methodology|methods|results|discussion|conclusions?|references|related work|literature review)\b/gi, c.text)) * 1.1 + count(/\b(doi:|arxiv|et al\.|ieee|journal of|proceedings)\b/gi, c.text) * 1.6 + has(/\bkeywords?\b\s*[:\u2014-]/i, c.text) * 1.5,
            build: c => [c.title || c.topic] },
        { id: 'contract', label: 'Contract', score: c => count(/\b(agreement|contract|hereinafter|the parties|terms and conditions|witnesseth|governing law|indemnif\w+|obligations|terminat\w+|confidentiality|signed by|lessor|lessee|tenant|landlord)\b/gi, c.text) * 1.2 + has(/\b(agreement|contract|lease)\b/i, c.top) * 3,
            build: c => [c.titleLooksLike(/agreement|contract|lease|terms/i) ? c.title : (/lease/i.test(c.text) ? 'Lease_Agreement' : 'Contract'), c.org || '', fmtDay(c.date)] },
        { id: 'form', label: 'Form', score: c => has(/\b(application form|registration form|\bform\b)\b/i, c.top) * 3 + count(/\b(applicant|please (?:fill|complete|tick|print)|signature of|date of birth|office use only|\u2610|\[\s?\])\b/gi, c.text) * 1.3,
            build: c => [c.titleLooksLike(/form|application/i) ? c.title : 'Form', fmtDay(c.date)] },
        { id: 'letter', label: 'Letter', score: c => has(/(^|\n)\s*dear\b/i, c.text) * 3 + count(/\b(sincerely|yours (?:faithfully|sincerely)|best regards|kind regards|to whom it may concern)\b/gi, c.text) * 2 + has(/\b(re|subject):/i, c.top) * 1,
            build: c => ['Letter', c.subjectLine || c.org || c.person, fmtDay(c.date)] },
        { id: 'resume', label: 'Resume', score: c => has(/\b(curriculum vitae|resume|r\u00e9sum\u00e9)\b/i, c.top) * 4 + count(/\b(work experience|employment history|professional summary|skills|education|objective|references available|linkedin)\b/gi, c.text) * 1.2,
            build: c => ['Resume', c.person] },
        { id: 'presentation', label: 'Presentation', score: c => (/^(pptx?|pps[x]?|odp|key)$/.test(c.ext) ? 6 : 0) + count(/\bslide \d+\b/gi, c.text) * 1.5,
            build: c => [c.title || c.topic] },
        { id: 'report', label: 'Report', score: c => has(/\b(annual|quarterly|monthly|weekly|technical|progress|status|executive|financial|project|lab|laboratory)\s+report\b/i, c.top) * 4 + has(/\breport\b/i, c.top) * 2 + count(/\b(executive summary|findings|recommendations|methodology|key metrics|objectives|conclusion)\b/gi, c.text) * 1.1,
            build: c => [c.title && /report/i.test(c.title) ? c.title : (c.title ? c.title + ' Report' : 'Report'), fmtMonth(c.date)] },
        { id: 'educational', label: 'Educational Material', score: c => count(/\b(chapter|unit|lesson|syllabus|exercise|exercises|worksheet|assignment|textbook|exam|quiz|theorem|definition|example|questions?|learning objectives|summary|revision|notes)\b/gi, c.text) * 0.9 + (c.subject ? c.subject.score * 0.6 : 0) + (c.chapter ? 2 : 0),
            build: c => [c.subject ? c.subject.name.replace('_', ' ') : '', c.topicTitle, c.chapter ? `${c.chapter.kind}_${pad2(c.chapter.n)}` : ''] },
        { id: 'notes', label: 'Notes', score: c => count(/\b(meeting notes|minutes|agenda|action items|to-?do|lecture notes|my notes|notes on)\b/gi, c.text) * 2.5,
            build: c => [/minutes|meeting/i.test(c.text) ? 'Meeting_Notes' : 'Notes', c.title && !/^notes?$/i.test(c.title) ? c.title : c.topic, fmtDay(c.date)] },
        { id: 'data', label: 'Data Table', score: c => (/^(csv|tsv|xlsx|xlsm|xls|ods|numbers)$/.test(c.ext) ? 4 : 0),
            build: c => [c.sheetName || (c.ext === 'csv' || c.ext === 'tsv' ? c.firstLine.split(/[,;\t]/).slice(0, 4).join(' ').replace(/_/g, ' ').replace(/\bid\b/gi, '') : (c.title || c.topic)), 'Data', fmtMonth(c.date)] }
    ];
    const register = cat => { const i = CATEGORIES.findIndex(x => x.id === cat.id); if (i >= 0) CATEGORIES[i] = cat; else CATEGORIES.push(cat); };
    function detectUtility(text) {
        const t = text.slice(0, 3000).toLowerCase();
        const kinds = [['Electricity', /electric|kwh|power supply|energy/], ['Water', /\bwater\b|sewer/], ['Gas', /\bgas\b|therm/], ['Internet', /internet|broadband|fiber|fibre|wifi|data usage/], ['Mobile', /mobile|postpaid|prepaid|sim\b|airtime/], ['Phone', /telephone|landline/]];
        for (const [n, re] of kinds) if (re.test(t) && /\b(bill|statement|amount payable|due date|billing|invoice)\b/.test(t)) return n;
        return '';
    }
    function classify(ctx) {
        const nb = ctx.nb || {};
        // The small learned classifier is overconfident on generic text, so on its own it is worth less: it only gets full weight when the rules also see some evidence.
        const scored = CATEGORIES.map(c => { const rule = Math.max(0, c.score(ctx)); return { c, rule, s: rule + (nb[c.id] > 0.5 ? 6 * nb[c.id] * (rule >= 1 ? 1 : 0.45) : 0) }; }).sort((a, b) => b.s - a.s);
        const top = scored[0], second = scored[1];
        const MIN = 4;
        if (!top || top.s < MIN) return { cat: null, score: top ? top.s : 0, margin: 0, ranked: scored.slice(0, 3) };
        return { cat: top.c, score: top.s, margin: top.s - (second ? second.s : 0), ranked: scored.slice(0, 3) };
    }

    // ---------------------------------------------------------------- FilenameGenerator
    const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
    const SMALL = new Set(['of', 'and', 'the', 'in', 'on', 'for', 'to', 'a', 'an', 'vs', 'de', 'la', 'del', 'et', 'und']);
    function tidyWords(str) {
        // title-case, strip unsafe characters, keep letters in any script
        return words(String(str || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/[&]/g, ' and ')).map(w => w.replace(/^['\u2019-]+|['\u2019-]+$/g, '')).filter(Boolean);
    }
    function buildName(parts, opts = {}) {
        const maxWords = opts.maxWords || 7;
        let ws = [];
        const seen = new Set();
        for (const p of parts) {
            if (!p) continue;
            for (const w of tidyWords(p.toString().replace(/_/g, ' '))) {
                const k = w.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k); ws.push(/\d/.test(w) ? w : (SMALL.has(k) && ws.length ? k : cap(w)));
            }
        }
        // drop leading/trailing filler words
        while (ws.length && SMALL.has(ws[0].toLowerCase())) ws.shift();
        while (ws.length && SMALL.has(ws[ws.length - 1].toLowerCase())) ws.pop();
        if (ws.length > maxWords) {
            // keep the head and any trailing identifier (chapter number, date, year)
            const tail = ws.slice(-2).filter(w => /^\d/.test(w) || MONTHS.includes(w));
            ws = ws.slice(0, maxWords - tail.length).concat(tail);
        }
        let name = ws.join('_').replace(/_+/g, '_');
        if (name.length > 80) name = name.slice(0, 80).replace(/_[^_]*$/, '');
        name = name.replace(/^[._]+|[._ ]+$/g, '');
        if (RESERVED.test(name)) name += '_file';
        return name;
    }

    // ---------------------------------------------------------------- ConfidenceEvaluator
    function textQuality(text) {
        const toks = words(text.slice(0, 4000));
        if (!toks.length) return 0;
        // The vowel test only means something for Latin letters. Bengali, Hindi, Arabic, Chinese... words are judged by being real letter runs.
        const ok = toks.filter(t => t.length >= 2 && /\p{L}/u.test(t) && (!/^[\p{Script=Latin}\p{M}\p{N}'\u2019-]+$/u.test(t) || /[aeiouy\u00e0-\u00ff]/i.test(t) || t.length <= 3)).length;
        const junk = (text.match(/[^\p{L}\p{M}\p{N}\s.,;:()'"\u2019\u201c\u201d\-\/&%$\u20ac@#]/gu) || []).length;
        return Math.max(0, Math.min(1, ok / toks.length - junk / Math.max(60, text.length) * 4));
    }

    // ---------------------------------------------------------------- main entry
    // input: { text, lines?, title?, author?, filename, ext, pages?, sheetName?, ocr? }
    function analyze(input) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const ext = String(input.ext || (String(input.filename || '').split('.').pop() || '')).toLowerCase();
        const fn = analyzeFilename(input.filename || '');
        const fileTokens = new Set(fn.meaningful.flatMap(t => t.split(/\s+/)).map(x => x.toLowerCase()).filter(x => x.length > 2 && !GENERIC_DOC.has(x)));
        const lines = normaliseLines(input.lines && input.lines.length ? input.lines : (input.text || ''));
        const text = clean(input.text && input.text.length ? input.text.replace(/\r?\n/g, ' \n ') : lines.map(l => l.t).join(' \n ')).slice(0, 12000);
        const rawText = (input.text && input.text.length ? input.text : lines.map(l => l.t).join('\n')).slice(0, 12000);
        const q = textQuality(rawText);
        const reasons = [];
        const meta = clean(input.title);

        // Headings
        const h = findHeadings(lines, fileTokens, meta, input.photoSet ? Math.min(3, Math.max(1, ...lines.map(l => l.page))) : 1);
        let title = h.title;
        let titleSource = title ? (lines.some(l => l.size) ? 'heading (largest text)' : lines.some(l => l.level) ? 'document heading' : 'opening line') : '';
        if (meta && !GENERIC_FILE.test(meta) && alphaRatio(meta) > 0.6 && !/^(microsoft|untitled|document\d*|slide\d*|powerpoint|word)\b/i.test(meta) && meta.length > 3) {
            // metadata title is trusted when it also appears in the text or is clearly descriptive
            if (!title || rawText.toLowerCase().includes(meta.toLowerCase().slice(0, 20)) || h.titleScore < 3) { title = meta; titleSource = 'document metadata'; }
        }
        const head = lines.slice(0, 14).map(l => l.t).join(' \n ');
        const top = (title + ' \n ' + head).slice(0, 1200);
        const dates = findDates(rawText.slice(0, 8000));
        const date = bestDate(dates, fn.date);
        const chapter = (input.pages || 0) >= 60 ? null : findChapter(rawText, [title].concat(h.secondary).join(' '));   // a whole book has no single chapter
        const org = findOrg(lines);
        const person = input.author && alphaRatio(input.author) > 0.7 ? clean(input.author) : findPerson(rawText, lines);
        const invNo = findInvoiceNo(rawText);
        const kw = keywordScores(lines, fileTokens, [title].concat(h.secondary).join(' '));
        const subject = pickSubject(rawText, [title].concat(h.secondary).join(' '), kw.tf);
        const utility = detectUtility(rawText);
        const topic = (h.secondary[0] && !title ? h.secondary[0] : '') || kw.phrases[0] || kw.keywords.slice(0, 3).join(' ');
        const subjectLine = (/(?:^|\n)\s*(?:re|subject)\s*:\s*(.{4,70})/i.exec(rawText) || [])[1] || '';

        // topic title for educational material: the best heading that is not the subject word or a chapter marker
        const topicTitle = (() => {
            const cands = [title].concat(h.secondary).filter(Boolean).filter(x => !(subject && x.toLowerCase() === subject.name.toLowerCase().replace('_', ' ')) && !/^(chapter|unit|lesson|module|part|week|lecture)\b/i.test(x));
            return cands[0] || kw.phrases[0] || '';
        })();

        const bookAuthor = findBookAuthor(rawText, lines, input.author, title, input.filename);
        const ctx = {
            text: rawText, top, head, ext, title, titleLooksLike: re => !!title && re.test(title), date, chapter, org, person, bookAuthor, pages: input.pages || 0, invNo, utility,
            subject, topic, topicTitle, subjectLine: clean(subjectLine), sheetName: input.sheetName || '', fn, firstLine: lines.length ? lines[0].t : ''
        };
        { const T = tiny(); if (T && rawText.length > 20) { ctx.nb = T.classify(rawText.slice(0, 6000), fn.meaningful.join(' ')); } }
        const cls = classify(ctx);

        // ---- candidate names: every signal proposes one, the learned scorer ranks them
        const T = tiny();
        const hay = (rawText + ' ' + (input.filename || '') + ' ' + meta + ' ' + (input.author || '')).toLowerCase();
        const TEMPLATE = new Set(['invoice', 'receipt', 'bill', 'certificate', 'resume', 'letter', 'form', 'contract', 'report', 'notes', 'meeting', 'passport', 'drivers', 'license', 'identity', 'document', 'agreement', 'lease', 'payslip', 'bank', 'statement', 'tax', 'return', 'financial', 'data', 'utility', 'electricity', 'water', 'gas', 'internet', 'mobile', 'phone', 'chapter', 'unit', 'lesson', 'module', 'part', 'week', 'lecture', 'section', 'aadhaar', 'card', 'social', 'security', 'scan', 'file', 'general', 'photo', 'image', 'presentation']);
        // Grounding: a word may only appear if it came from the document/filename/metadata, or is a fixed template word / month / number.
        const grounded = w => /^[\d-]+$/.test(w) || MONTHS.some(m => m.toLowerCase() === w.toLowerCase()) || TEMPLATE.has(w.toLowerCase()) || hay.includes(w.toLowerCase()) || (subject && subject.name.toLowerCase().replace('_', ' ').split(' ').includes(w.toLowerCase()));
        const ground = parts => {
            let before = 0, after = 0;
            const out = parts.filter(Boolean).map(p => String(p).split(/[\s_]+/).map(w => w.split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u).filter(Boolean)).flat().filter(x => { before++; const ok = grounded(x); if (ok) after++; return ok; }).join(' ')).filter(Boolean);
            return { name: buildName(out), kept: before ? after / before : 0 };
        };
        const dateStr = date ? (date.d ? fmtDay(date) : fmtMonth(date)) : '';
        const catP = cls.cat ? Math.min(1, 0.45 + cls.score / 16 + Math.min(0.2, cls.margin / 12) + (ctx.nb && ctx.nb[cls.cat.id] > 0.5 ? 0.15 : 0)) : 0;
        const titleP = title ? T ? T.sigmoid(h.titleScore - 1.6) : Math.min(1, h.titleScore / 5) : 0;
        const kwPhrase = kw.phrases[0] || (kw.keywords.length >= 3 ? kw.keywords.slice(0, 3).join(' ') : '');
        const raw = [];
        if (cls.cat && cls.cat.id !== 'book') raw.push({ src: 'type', parts: cls.cat.build(ctx), trust: catP, kind: 1 });
        if (title) raw.push({ src: 'title', parts: [title], trust: titleP, kind: 0 });
        if (title && chapter && !new RegExp('\\b' + chapter.n + '\\b').test(title)) raw.push({ src: 'title', parts: [title, `${chapter.kind}_${pad2(chapter.n)}`], trust: titleP * 0.95, kind: 0 });
        if (fn.meaningful.length) raw.push({ src: 'file name', parts: [fn.meaningful.join(' '), dateStr], trust: Math.min(0.75, 0.35 + fn.meaningful.length * 0.12), kind: 0 });
        if (kwPhrase) raw.push({ src: 'keywords', parts: [(subject && catId0cls() === 'educational' ? subject.name.replace('_', ' ') + ' ' : '') + kwPhrase], trust: Math.min(0.55, 0.15 + kw.keywords.length * 0.03), kind: 0 });
        function catId0cls() { return cls.cat ? cls.cat.id : ''; }
        function catId0(c) { return ['invoice', 'receipt', 'utility', 'financial', 'certificate', 'contract', 'form', 'letter', 'resume', 'report', 'notes', 'research', 'educational'].includes(c.id); }

        // For books, generate the exact "Book Title - Author Name" candidate with high priority
        if (cls.cat && cls.cat.id === 'book' && (title || bookAuthor)) {
            const bn = buildBookName(title || fn.meaningful.join(' '), bookAuthor);
            if (bn) raw.unshift({ src: 'book', parts: [bn], directName: bn, trust: Math.min(0.98, Math.max(catP, titleP, 0.84) + (bookAuthor ? 0.1 : 0)), kind: 1 });
        }
        const cands = [];
        for (const r of raw) {
            let g;
            if (r.directName) {
                g = { name: r.directName, kept: 1 };
            } else {
                g = ground(r.parts);
            }
            if (!g.name || cands.some(c => c.name.toLowerCase() === g.name.toLowerCase())) continue;
            cands.push(Object.assign({ name: g.name, kept: g.kept }, r));
        }
        const contentWords = n => n.toLowerCase().split(/[\s_-]+/).filter(w => w.length > 2 && !/^\d/.test(w) && !TEMPLATE.has(w) && !MONTHS.some(m => m.toLowerCase() === w));
        for (const c of cands) {
            const ws = c.name.split(/[\s_-]+/).filter(Boolean), cw = contentWords(c.name);
            const agree = cands.filter(o => o !== c && cw.length && contentWords(o.name).filter(w => cw.includes(w)).length >= Math.ceil(cw.length / 2)).length;
            c.f = {
                grounded: c.kept, words: ws.length >= 3 && ws.length <= 7 ? 1 : ws.length === 2 || ws.length === 8 ? 0.5 : 0, spec: Math.min(1, (cw.length + (/\d{4}|January|February|March|April|May|June|July|August|September|October|November|December/.test(c.name) ? 1.5 : 0)) / 3),
                agree: Math.min(1, agree / 2), source: c.trust, hasKind: c.kind, generic: cw.length === 0 && !/\d{4}/.test(c.name) ? 1 : 0,
                dated: /\d{4}|January|February|March|April|May|June|July|August|September|October|November|December/.test(c.name) ? 1 : 0, tooLong: c.name.length > 70 ? 1 : 0
            };
            c.p = T ? T.nameProb(c.f) : Math.max(0, Math.min(1, c.trust * c.kept));
            // A name made of garbled text is worse than a plain one: judge every Latin word that is not in the file name or the document's own title.
            if (!c.book) {
                const toks = c.name.replace(/\d+/g, ' ').split(/[^A-Za-z]+/).filter(w => w.length >= 4);
                // Words the engine itself found as the organisation, person, author or reference are real names ("Acme", "Initech"), however unlike English they look.
                const own = new Set((meta + ' ' + (title || '') + ' ' + (input.author || '') + ' ' + (org || '') + ' ' + (person || '') + ' ' + (bookAuthor || '') + ' ' + (invNo || '') + ' ' + [...fileTokens].join(' ')).toLowerCase().split(/[^a-z]+/).filter(Boolean));
                if (!c.__rep) { const cnt = {}; for (const w of rawText.toLowerCase().split(/[^a-z]+/)) if (w.length >= 4) cnt[w] = (cnt[w] || 0) + 1; c.__rep = cnt; }
                for (const w in c.__rep) if (c.__rep[w] >= 3 && wlScore(w) >= 1.5) own.add(w);   // names and terms that keep coming back are real, however unusual
                const judged = toks.filter(w => !own.has(w.toLowerCase()));
                if (judged.length) { const bad = judged.filter(w => wlScore(w) < 3.9).length / judged.length; c.p *= 1 - 0.85 * bad; c.junk = bad; }
            }
        }
        cands.sort((a, b) => b.p - a.p);
        let name = cands[0] ? cands[0].name : '';
        let category = 'General Document', catId = 'general', conservative = false;
        if (cls.cat) { category = cls.cat.label; catId = cls.cat.id; }

        // ---- confidence: calibrated from the winning candidate's probability and its lead; capped by evidence quality
        const sig = [];
        if (title) sig.push(`Title from ${titleSource}`);
        if (cls.cat) sig.push(`Looks like: ${category}${ctx.nb && ctx.nb[catId] > 0.5 ? ` (${Math.round(ctx.nb[catId] * 100)}% sure)` : ''}`);
        if (subject && catId === 'educational') sig.push(`Subject: ${subject.name.replace('_', ' ')}`);
        if (chapter) sig.push(`${chapter.kind} ${chapter.n}`);
        if (date && !date.fromFile) sig.push('Date found'); else if (date && date.fromFile) sig.push('Date from file name');
        if (invNo) sig.push('Reference number found');
        if (org && ['invoice', 'receipt', 'contract', 'financial'].includes(catId)) sig.push('Organisation found');
        if (bookAuthor && catId === 'book') sig.push(`Author: ${bookAuthor}`);
        const best = cands[0], second = cands[1];
        let pTop = best ? best.p : 0;
        const lead = best ? best.p - (second ? second.p : 0) : 0;
        pTop *= (0.6 + 0.4 * Math.max(q, rawText.length < 30 ? 0 : 0.5));
        const oc = typeof input.ocrConfidence === 'number' ? input.ocrConfidence : null;
        if (oc !== null) pTop *= 0.5 + 0.5 * Math.min(1, oc / 80);
        let confidence = pTop >= 0.72 && (lead >= 0.04 || (best && best.f.agree > 0)) ? 'high' : pTop >= 0.45 ? 'medium' : 'low';
        const rank = { low: 0, medium: 1, high: 2 };
        const capAt = lvl => { if (rank[confidence] > rank[lvl]) confidence = lvl; };
        if (oc !== null && oc < 60) capAt('medium');                       // shaky OCR never earns "high"
        if (oc !== null && oc < 40) capAt('low');
        if (date && date.fromFile && ['utility', 'financial', 'invoice', 'receipt', 'certificate', 'contract'].includes(catId)) { capAt('medium'); sig.push('Date is from the file name, not the document'); }
        if (rawText.length < 25 && !fn.meaningful.length) confidence = 'low';
        if (best && best.f.generic) capAt('medium');
        let matchPct = Math.round(Math.max(0, Math.min(0.99, pTop)) * 100);
        matchPct = confidence === 'high' ? Math.max(matchPct, 72) : confidence === 'medium' ? Math.max(45, Math.min(matchPct, 79)) : Math.min(matchPct, 39);

        // ---- conservative fallback for low confidence: cleaned original name + date, or the type. Never specifics.
        if (confidence === 'low') {
            conservative = true;
            const fnTitle = fn.meaningful.length ? fn.meaningful.join(' ') : '';
            const base = cls.cat && !cls.cat.privacy ? [category.replace(/ /g, '_')] : [];
            name = buildName([fnTitle ? fnTitle : (base.length ? base[0] : (ext === 'jpg' || ext === 'jpeg' || ext === 'png' ? 'Photo' : 'Document')), dateStr]);
        }
        if (!name) { name = buildName([fn.meaningful.join(' ') || 'Document', date ? fmtDay(date) : '']); conservative = true; confidence = 'low'; }

        const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        return {
            name, confidence, category, categoryId: catId, conservative,
            title, headings: h.secondary, date, chapter, org, person: cls.cat && cls.cat.privacy ? '' : person, reference: invNo, subject: subject ? subject.name : '',
            keywords: kw.keywords.slice(0, 8), signals: sig, textQuality: Math.round(q * 100) / 100, ms: Math.round(ms * 10) / 10,
            matchPct, candidates: cands.slice(0, 4).map(c => ({ name: c.name, p: Math.round(c.p * 100), src: c.src })),
            alternatives: cands.filter(c => c.name !== name && c.p >= 0.3).slice(0, 3).map(c => c.name),
            learn: { cls: catId, privacy: !!(cls.cat && cls.cat.privacy), text: rawText.slice(0, 2500), lines: (h.ranked || []).filter(x => x.f).map(x => ({ t: x.t, f: x.f })) },
            source: titleSource ? `${titleSource[0].toUpperCase() + titleSource.slice(1)}${cls.cat ? ' + content type' : ''}` : (cls.cat ? 'Document content' : (fn.meaningful.length ? 'File name' : 'Date / content'))
        };
    }

    // ---------------------------------------------------------------- PDF text items -> positioned lines (works with pdf.js getTextContent items)
    function groupPdfItems(items, page) {
        const rows = new Map();
        for (const it of items || []) {
            if (!it.str || !it.str.trim() || !it.transform) continue;
            const size = Math.abs(it.transform[3]) || it.height || 0, y = Math.round(it.transform[5] / 2) * 2;
            const key = y + ':' + Math.round(size);
            let r = rows.get(key); if (!r) { r = { y: it.transform[5], size, x: it.transform[4], parts: [] }; rows.set(key, r); }
            r.parts.push({ x: it.transform[4], s: it.str });
        }
        return Array.from(rows.values()).sort((a, b) => b.y - a.y || a.x - b.x)
            .map(r => ({ t: clean(r.parts.sort((a, b) => a.x - b.x).map(p => p.s).join(' ')), size: Math.round(r.size * 10) / 10, y: r.y, page }))
            .filter(l => l.t);
    }

    const api = { analyze, register, analyzeFilename, findDates, groupPdfItems, buildName, textQuality, CATEGORIES };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FSIntel = api;
})(typeof window !== 'undefined' ? window : globalThis);
