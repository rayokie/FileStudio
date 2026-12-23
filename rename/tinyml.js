'use strict';
// FileStudio TinyML: a very small learning engine that lives in the browser. ~10 KB, no download, no network, no GPU.
//  1) DocClassifier  - multinomial Naive Bayes over hashed words/word-pairs. Starts from a built-in knowledge seed (multi-language
//                      keywords), then keeps learning from the names you accept or edit. Gives calibrated probabilities.
//  2) TitleRanker    - logistic regression over 18 layout/text features of every line (size, position, case, length, repeats...).
//                      Weights start from sensible values and are nudged by online gradient steps when you correct a name.
//  3) NameScorer     - logistic model that scores whole filename candidates (grounded? specific? agreed by several signals?).
// Privacy: learning only stores hashed word counts and 18 numbers. No text, no names, never from identity documents.
(function (root) {
    const BUCKETS = 32768, LS = 'fs-tiny-v1';
    const sigmoid = x => 1 / (1 + Math.exp(-x));
    const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % BUCKETS; };
    const tok = s => (String(s).toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []);

    // ------------------------------------------------------------------ 1) Naive Bayes document classifier
    // word:weight pairs; "a_b" is a word pair. Weight = how many pseudo-documents of that class contain it.
    const SEED = {
        invoice: 'invoice:9 tax_invoice:6 bill_to:6 ship_to:4 subtotal:6 total_due:6 amount_due:6 balance_due:5 due_date:5 payment_terms:5 po_number:4 qty:4 quantity:3 unit_price:5 vat:4 gst:4 factura:8 facture:8 rechnung:8 fattura:8 fatura:8 net_30:3 remit_to:4 invoice_no:6 invoice_number:6',
        receipt: 'receipt:9 cashier:6 change_due:5 paid_by:4 card_ending:4 transaction:3 thank_you_for_your_purchase:5 thank_you_for_shopping:5 visa:2 mastercard:2 cash:2 tendered:4 store:2 pos:2 recibo:7 ticket:2 quittung:6 recu:5',
        utility: 'kwh:8 units_consumed:7 meter_reading:7 billing_period:6 amount_payable:6 consumer_number:6 previous_reading:7 current_reading:7 tariff:5 electricity:6 water:3 gas:3 broadband:4 postpaid:4 prepaid:3 account_number:3 usage:3 bill:4 due_date:3 late_fee:4 connection:2 sanitation:3 energy_charges:5',
        financial: 'bank_statement:9 account_number:4 opening_balance:7 closing_balance:7 payslip:9 pay_slip:9 net_pay:7 gross_pay:7 salary:5 tax_return:8 balance_sheet:8 ledger:6 withdrawal:5 deposit:4 iban:5 ifsc:5 swift:4 credit:2 debit:2 income:3 earnings:3 deductions:5 form_16:5 w2:5 1099:5',
        certificate: 'certificate:9 certify:7 hereby_certifies:8 awarded_to:7 presented_to:6 successfully_completed:7 diploma:7 admission:3 in_recognition_of:6 this_is_to_certify:8 completion:4 achievement:4 degree:3 congratulations:2 zertifikat:7 certificado:7 certificat:7',
        identity: 'passport:9 driver:3 licence:6 license:5 national_identity:7 identity_card:8 aadhaar:9 social_security:8 nationality:6 date_of_birth:5 place_of_birth:6 mrz:5 issuing_authority:6 id_number:5 surname:4 given_names:5 expiry:4 date_of_expiry:6 pasaporte:7 reisepass:7',
        research: 'abstract:8 introduction:4 methodology:6 methods:3 results:3 discussion:3 conclusion:3 references:4 related_work:6 literature_review:7 doi:7 arxiv:8 et_al:6 ieee:6 journal:5 proceedings:5 keywords:5 hypothesis:4 dataset:4 experiment:4 figure:2 university:2 corresponding_author:6',
        contract: 'agreement:8 contract:8 hereinafter:8 the_parties:7 terms_and_conditions:6 witnesseth:7 governing_law:7 indemnify:6 obligations:4 termination:5 confidentiality:5 signed_by:4 lessor:7 lessee:7 tenant:5 landlord:6 clause:5 whereas:6 party:3 jurisdiction:5 arbitration:5 contrato:7 vertrag:7 contrat:7 lease:5 rent:2',
        form: 'application_form:9 registration_form:9 form:4 applicant:6 please_fill:6 please_complete:5 tick:3 signature_of:5 date_of_birth:3 office_use_only:8 declaration:4 checkbox:3 enrol:3 enrollment:4 form_no:5 solicitud:5 antrag:6 formulaire:6',
        letter: 'dear:8 sincerely:8 yours_faithfully:8 yours_sincerely:8 best_regards:6 kind_regards:6 to_whom_it_may_concern:9 regards:3 subject:3 sir:3 madam:4 enclosed:3 attached:2 respectfully:5 estimado:5 sehr_geehrte:7 cher:4',
        resume: 'resume:9 curriculum_vitae:9 cv:5 work_experience:8 employment_history:7 professional_summary:8 skills:5 education:4 objective:4 references_available:6 linkedin:6 internship:4 responsibilities:5 achievements:4 languages:2 certifications:3 projects:2',
        report: 'report:7 executive_summary:8 findings:6 recommendations:6 methodology:3 key_metrics:6 objectives:4 conclusion:3 quarterly:5 annual:5 monthly:3 progress:3 status:3 analysis:3 overview:3 kpi:5 stakeholders:4 prepared_by:5 lab_report:6',
        educational: 'chapter:7 unit:4 lesson:6 syllabus:8 exercise:6 exercises:6 worksheet:8 assignment:6 textbook:7 exam:5 quiz:6 theorem:5 definition:3 example:3 questions:4 learning_objectives:8 summary:2 revision:5 homework:6 class:2 grade:3 ncert:7 curriculum:5 solutions:3 mcq:5 numerical:4 lecture:5 course:4 semester:4 marks:4',
        notes: 'meeting_notes:9 minutes:6 agenda:7 action_items:9 todo:5 lecture_notes:8 my_notes:7 notes:4 attendees:6 discussed:4 next_steps:6 reminder:3 brainstorm:5 journal:2',
        book: 'isbn:10 all_rights_reserved:9 published_by:9 library_of_congress:9 copyright:6 preface:8 foreword:8 prologue:8 epilogue:8 table_of_contents:7 acknowledgments:7 edition:6 paperback:7 hardcover:7 publisher:7 chapter:4 contents:4 printed_in:7 introduction:3 author:4'
    };
    function seedModel() {
        const m = { classes: {}, prior: {} };
        for (const [c, spec] of Object.entries(SEED)) {
            const cnt = new Float32Array(BUCKETS); let tot = 0;
            for (const it of spec.split(' ')) { const [w, wt] = it.split(':'); const k = hash(w.replace(/_/g, ' ')); cnt[k] += +wt; tot += +wt; }
            m.classes[c] = { cnt, tot }; m.prior[c] = 1;
        }
        m.classes.general = { cnt: new Float32Array(BUCKETS), tot: 0 }; m.prior.general = 2.5;   // "none of the above" is a real option
        return m;
    }
    let NB = seedModel();
    const docTokens = (text, n = 700) => {
        const t = tok(text).slice(0, n), out = [];
        for (let i = 0; i < t.length; i++) {
            const early = i < 40 ? 2 : 1;
            out.push([hash(t[i]), early]);
            if (i) out.push([hash(t[i - 1] + ' ' + t[i]), early]);
        }
        return out;
    };
    // Returns { id: probability } over all classes incl. "general". Length-tempered so long documents are not over-confident.
    function classify(text, hint) {
        const toks = docTokens(text + ' ' + (hint || ''));
        const ids = Object.keys(NB.classes), logp = {};
        const T = Math.max(1, Math.sqrt(toks.length / 60));
        for (const c of ids) {
            const m = NB.classes[c];
            let s = Math.log(NB.prior[c]);
            // Evidence = how strongly each word belongs to this class. Unseen words add nothing, so long documents are not punished.
            for (const [k, w] of toks) { const n = m.cnt[k]; if (n > 0) s += w * Math.log(1 + n / 0.25); }
            logp[c] = s / T;
        }
        const mx = Math.max(...ids.map(c => logp[c])); let z = 0; const p = {};
        for (const c of ids) { p[c] = Math.exp(logp[c] - mx); z += p[c]; }
        for (const c of ids) p[c] /= z;
        return p;
    }

    // ------------------------------------------------------------------ 2) Title ranker (logistic regression)
    const FEATS = ['bias', 'size3', 'posLin', 'level', 'caps', 'allCaps', 'wordsOk', 'oneWord', 'sentenceEnd', 'commaLong', 'inFile', 'page2', 'repeats', 'digits', 'sentenceLike', 'nextSmaller', 'meta', 'shortLine'];
    const W0 = [-1.6, 5, 1, 1, 0.8, 0.6, 0.8, -0.3, -2, -1, 0.9, -1.5, -1.2, -2, -1, 0.6, 1.4, -0.5];
    let W = W0.slice();
    function lineFeatures(l, c) {
        const t = l.t, w = c.words(t), n = w.length || 1;
        const caps = w.filter(x => /^\p{Lu}/u.test(x)).length / n;
        const digits = (t.match(/\d/g) || []).length / Math.max(1, t.length);
        const f = new Array(FEATS.length).fill(0);
        f[0] = 1;
        f[1] = c.maxSize > 0 && l.size > 0 ? Math.pow(l.size / c.maxSize, 3) : 0;
        f[2] = c.maxSize > 0 && l.size > 0 ? 0 : Math.max(0, 2.6 - l.idx * 0.18);
        f[3] = l.level ? [0, 4, 3, 1.5, 1][Math.min(l.level, 4)] : 0;
        f[4] = caps >= 0.6 && n >= 2 ? 1 : 0;
        f[5] = t === t.toUpperCase() && n <= 9 && /\p{L}{3}/u.test(t) ? 1 : 0;
        f[6] = n >= 2 && n <= 9 ? 1 : 0;
        f[7] = n === 1 ? 1 : 0;
        f[8] = /[.!?]$/.test(t) && n > 6 ? 1 : 0;
        f[9] = /,/.test(t) && n > 7 ? 1 : 0;
        f[10] = c.fileTokens.size && w.some(x => c.fileTokens.has(x.toLowerCase())) ? 1 : 0;
        f[11] = l.page > 1 ? 1 : 0;
        f[12] = c.repeatCount && c.repeatCount(t) > 1 ? 1 : 0;           // same line again later = running header, not a title
        f[13] = digits > 0.25 ? 1 : 0;
        f[14] = n >= 13 ? 1 : 0;
        f[15] = c.nextSize && l.size > 0 && c.nextSize(l) > 0 && l.size - c.nextSize(l) > 1 ? 1 : 0;
        f[16] = c.meta && t.toLowerCase().includes(c.meta.toLowerCase().slice(0, 18)) ? 1 : 0;
        f[17] = t.length < 6 ? 1 : 0;
        return f;
    }
    const dot = (w, f) => { let s = 0; for (let i = 0; i < f.length; i++) s += w[i] * f[i]; return s; };
    const titleLogit = f => dot(W, f);                                      // > 0  means "more likely a title than not"

    // ------------------------------------------------------------------ 3) Name scorer (logistic regression over candidates)
    const NW = { bias: -4.4, grounded: 1.6, words: 0.8, spec: 1.0, agree: 0.8, source: 2.6, hasKind: 0.9, generic: -2.0, dated: 0.6, tooLong: -1.2 };
    function nameProb(f) {
        let z = NW.bias;
        for (const k in NW) if (k !== 'bias' && f[k] != null) z += NW[k] * f[k];
        return sigmoid(z);
    }

    // ------------------------------------------------------------------ learning + persistence
    function save() {
        try {
            const learned = {};
            for (const c of Object.keys(NB.classes)) { const L = NB.classes[c].learned; if (L && Object.keys(L).length) learned[c] = L; }
            localStorage.setItem(LS, JSON.stringify({ v: 1, W: W.map(x => Math.round(x * 1000) / 1000), learned, docs: stats.docs, edits: stats.edits }));
        } catch {}
    }
    const stats = { docs: 0, edits: 0 };
    function load() {
        try {
            const d = JSON.parse(localStorage.getItem(LS) || 'null');
            if (!d || d.v !== 1) return;
            if (Array.isArray(d.W) && d.W.length === W.length && d.W.every(Number.isFinite)) W = d.W;
            stats.docs = d.docs | 0; stats.edits = d.edits | 0;
            for (const [c, L] of Object.entries(d.learned || {})) {
                const m = NB.classes[c]; if (!m) continue; m.learned = {};
                for (const [k, v] of Object.entries(L)) { m.cnt[+k] += v; m.tot += v; m.learned[k] = v; }
            }
        } catch {}
    }
    // The person accepted (or typed) a final name for a document of class `cls`: remember its words under that class.
    function learnClass(cls, text) {
        const m = NB.classes[cls]; if (!m || !text) return;
        const seen = {}; for (const [k] of docTokens(text, 300)) seen[k] = (seen[k] || 0) + 1;
        const top = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 60);
        m.learned = m.learned || {};
        for (const [k] of top) { m.cnt[+k] += 1; m.tot += 1; m.learned[k] = (m.learned[k] || 0) + 1; }
        // keep the stored copy small: at most 1500 learned buckets per class
        const ks = Object.keys(m.learned); if (ks.length > 1500) for (const k of ks.slice(0, ks.length - 1500)) { m.cnt[+k] -= m.learned[k]; m.tot -= m.learned[k]; delete m.learned[k]; }
        stats.docs++; save();
    }
    // One online logistic step: chosen line = positive example, the other top lines = negatives.
    function learnTitle(chosenF, otherFs) {
        const lr = 0.12;
        const step = (f, y) => { const p = sigmoid(dot(W, f) * 0.6); const g = (y - p) * lr; for (let i = 1; i < W.length; i++) W[i] = Math.max(-8, Math.min(9, W[i] + g * f[i])); W[0] += g; };
        step(chosenF, 1); otherFs.slice(0, 3).forEach(f => step(f, 0));
        stats.edits++; save();
    }
    function reset() { NB = seedModel(); W = W0.slice(); stats.docs = stats.edits = 0; try { localStorage.removeItem(LS); } catch {} }
    load();

    const api = { classify, lineFeatures, titleLogit, nameProb, learnClass, learnTitle, reset, stats, FEATS, hash, sigmoid, version: 1 };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.FSTiny = api;
})(typeof window !== 'undefined' ? window : globalThis);
