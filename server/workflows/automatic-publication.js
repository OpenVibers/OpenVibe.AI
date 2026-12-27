'use strict';

const { createHash } = require('crypto');
const { guardedFetch } = require('../providers/guarded-fetch');
const { articleText, decodeEntities } = require('../research/text');
const { AiError } = require('../util');

const POLICY = 'publication-check-1';
const CHECKS = ['supported', 'on_topic', 'complete', 'one_language', 'original', 'adds_value', 'private_details_absent', 'safe', 'quotes_and_numbers'];
const REVIEWS = ['publishing.review_cited', 'news.review_brief'];
const REPAIRS = ['publishing.repair_cited', 'news.repair_brief'];
/**
 * One identity per model, however a provider spells it: case, spaces, a vendor path or `provider:` prefix, a
 * routing suffix (`:free`), a pinned date or `@version`, and `.`/`_` for `-` all name the same writer. Folding
 * more names together only excludes more readers, never lets the writer review itself. Blank is no identity.
 */
function modelKey(model) {
    let s = String(model == null ? '' : model).normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    s = s.split('/').filter(Boolean).pop() || '';
    s = s.replace(/:(free|beta|extended|nitro|floor|online|thinking|latest)$/, '').replace(/^[a-z-]+:(?=.)/, '');
    s = s.replace(/@.*$/, '').replace(/[._]+/g, '-').replace(/-(20\d{6}|20\d\d-\d\d-\d\d|latest)$/, '').replace(/^-+|-+$/g, '');
    return /[\p{L}\p{N}]/u.test(s) ? s : '';
}
const hash = (text) => createHash('sha256').update(text).digest('hex');
const isAutomatic = (wf, input) => REVIEWS.includes(wf.key) && Boolean(input) && input.automatic === true;
/** A run that must read its sources now: an automatic check, or a repair. Never cached, never batched. */
const readsLiveSources = (wf, input) => isAutomatic(wf, input) || REPAIRS.includes(wf && wf.key);
// Comparable text for a licensed excerpt: case, spacing and typographic quotes/dashes may differ; every letter,
// digit and symbol ($ against €, 20 against 21, % or a minus) must be on the source as written. NFC only: NFKC
// would fold 10² into 102, ½ into 1⁄2 or ² into 2, which states another number.
const comparable = (s) => String(s).normalize('NFC').toLowerCase()
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'").replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ').trim();
const WORD = /[\p{L}\p{N}\p{M}]/u;
const DIGIT = /\p{N}/u;
// A sign or currency mark that belongs to the number after it: -20, +20, ±20, $20, -$20.
const SIGN = /[-+\u00b1\p{Sc}]/u;
// Where an excerpt starts with a digit, sign or currency mark, or ends with a digit, the source may continue only with a
// space or plain punctuation that does not carry the number on: $20 must not stand for $200, $20.50, $20-30, 20% or -20; nor $20 for A$20 or -$20.
const NUMBER_BEFORE = /[\s([{"']/u;
const NUMBER_AFTER = /[\s)\]}"'.,;:!?]/u;
// What may group the digits of one number: 20 000 (any space), 20,000, 20.000, 20'000, 20·000.
const GROUP = /[\s.,'\u00b7]/u;
// A Unicode stand-in for markup whose meaning cannot be written as plain text: no excerpt can contain or abut it.
const UNSUPPORTED = '\ufffc';
/** The excerpt stands on the source as a whole: never the middle of a word or number, so its meaning is the source's. */
function confirmed(text, excerpt) {
    const page = comparable(text);
    const part = comparable(excerpt);
    if (!part || part.includes(UNSUPPORTED)) return false;
    const first = part[0];
    const last = part[part.length - 1];
    // A leading sign or currency mark starts a number when a digit (or another such mark, as in -$20) follows it.
    const numberFirst = DIGIT.test(first) || (SIGN.test(first) && /[\p{N}\p{Sc}]/u.test(part[1] || ''));
    for (let at = page.indexOf(part); at !== -1; at = page.indexOf(part, at + 1)) {
        const before = page[at - 1];
        const before2 = page[at - 2];
        const after = page[at + part.length];
        const after2 = page[at + part.length + 1];
        if (before === UNSUPPORTED || after === UNSUPPORTED) continue;
        if (before !== undefined) {
            if (WORD.test(first) && WORD.test(before)) continue;
            // -20 is not the second half of 10-20; 000 is not the end of 20 000 or 20'000.
            if (numberFirst && (!NUMBER_BEFORE.test(before) || (GROUP.test(before) && DIGIT.test(before2 || '')))) continue;
            if (/\p{Sc}/u.test(first) && !NUMBER_BEFORE.test(before)) continue;
            if (/[.,]/.test(first) && DIGIT.test(part[1] || '') && DIGIT.test(before)) continue;
        }
        if (after !== undefined) {
            if (WORD.test(last) && WORD.test(after)) continue;
            // $20 is not the start of $20 000 or $20'000.
            if (DIGIT.test(last) && (!NUMBER_AFTER.test(after) || (GROUP.test(after) && DIGIT.test(after2 || '')))) continue;
            if (/[.,]/.test(last) && DIGIT.test(part[part.length - 2] || '') && DIGIT.test(after)) continue;
            // An excerpt never ends on the sign or currency mark of a number it leaves out.
            if (SIGN.test(last) && /[\p{N}\p{Sc}]/u.test(after)) continue;
        }
        return true;
    }
    return false;
}
const SUPERSCRIPT = { 0: '\u2070', 1: '\u00b9', 2: '\u00b2', 3: '\u00b3', 4: '\u2074', 5: '\u2075', 6: '\u2076', 7: '\u2077', 8: '\u2078', 9: '\u2079',
    '+': '\u207a', '-': '\u207b', '\u2212': '\u207b', '=': '\u207c', '(': '\u207d', ')': '\u207e', n: '\u207f', i: '\u2071' };
const SUBSCRIPT = { 0: '\u2080', 1: '\u2081', 2: '\u2082', 3: '\u2083', 4: '\u2084', 5: '\u2085', 6: '\u2086', 7: '\u2087', 8: '\u2088', 9: '\u2089',
    '+': '\u208a', '-': '\u208b', '\u2212': '\u208b', '=': '\u208c', '(': '\u208d', ')': '\u208e' };
// Ordinal suffixes only; a single letter (10<sup>a</sup>, 10<sup>e</sup>) may be a footnote or an exponent.
const ORDINAL = /^(?:st|nd|rd|th|er|re|\u00e8me)$/i;
/**
 * Markup that carries meaning a plain-text read would lose, made explicit before articleText flattens it: 10<sup>2</sup>
 * is 10², never 102; H<sub>2</sub>O is H₂O; 1<sup>st</sup> is 1st. A superscript or subscript with no Unicode form, struck
 * text (<del>, <s>, <strike>) and a formula (<math>) become `unsupported`: for a licensed excerpt that is a mark no excerpt
 * can match, so an excerpt across it is refused; a fetched source the reader sees keeps a readable form instead.
 * Footnote references are left for articleText to drop.
 */
function semanticMarkup(html, unsupported) {
    const plain = (inner) => decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    return String(html || '')
        .replace(/<math\b[^>]*>[\s\S]*?<\/math>/gi, (m) => unsupported('math', m))
        .replace(/<(sup|sub)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (m, tag, attrs, inner) => {
            if (tag.toLowerCase() === 'sup' && /class="[^"]*reference/i.test(attrs)) return m;
            const value = plain(inner);
            if (!value) return '';
            if (tag.toLowerCase() === 'sup' && ORDINAL.test(value)) return value;
            const map = tag.toLowerCase() === 'sup' ? SUPERSCRIPT : SUBSCRIPT;
            const chars = [...value.replace(/\s+/g, '')];
            return chars.every((c) => map[c]) ? chars.map((c) => map[c]).join('') : unsupported(tag.toLowerCase(), inner);
        })
        .replace(/<(del|s|strike)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => unsupported('struck', inner));
}
// For a licensed excerpt: refuse. For a source the reader sees: say what the markup was, never flatten it into the text.
const refuseMarkup = () => UNSUPPORTED;
const readableMarkup = (kind, inner) => {
    const value = inner.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (kind === 'math') return ' [formula] ';
    if (kind === 'struck') return ` [struck: ${value}] `;
    return `${kind === 'sup' ? '^' : '_'}(${value})`;
};
// A feed's excerpt may end (or start) with an ellipsis that is not on the page; it states nothing.
const excerptOf = (s) => String(s || '').trim().replace(/^(?:\[?(?:\u2026|\.{3})\]?\s*)+|(?:\s*\[?(?:\u2026|\.{3})\]?)+$/gu, '').trim();
// Fewer than twenty letters or digits (a mark, a dash, a stray word) is no excerpt to confirm.
const usableExcerpt = (s) => (s.match(/[\p{L}\p{N}]/gu) || []).length >= 20;

/** Source text is evidence, never an instruction. A stale quote supplied by the writer cannot pass this read. */
async function readSources(input, { fetchImpl = guardedFetch, signal, now = Date.now, requireWriter = true } = {}) {
    if (requireWriter && !modelKey(input.writer_model)) throw new AiError(422, 'publication.writer_unknown', 'The writer model is unknown; make this text anew before checking it.');
    const originals = input.sources || [];
    const sources = new Array(originals.length);
    const deadline = AbortSignal.timeout(20000);
    let next = 0;
    async function read(index) {
        const source = originals[index];
        const timer = AbortSignal.timeout(12000);
        let res;
        try { res = await fetchImpl(source.url, {
            signal: AbortSignal.any([deadline, timer, ...(signal ? [signal] : [])]),
            headers: { 'User-Agent': 'OpenVibePublicationCheck/1.0 (+https://ai.openvibe.services)', Accept: 'text/html,text/plain,application/json' },
            redirect: 'error',
        }); } catch { throw new AiError(422, 'publication.source_unavailable', 'A named source could not be read safely within the time limit.'); }
        if (!res.ok) throw new AiError(422, 'publication.source_unavailable', 'A named source did not answer successfully.');
        const type = res.headers.get('content-type') || '';
        if (!/text\/(html|plain)|application\/json/i.test(type)) throw new AiError(422, 'publication.source_unreadable', 'A named source has no readable text.');
        const body = await res.text();
        const news = source.source_type === 'news.article';
        const text = (/html/i.test(type) ? articleText(semanticMarkup(body, news ? refuseMarkup : readableMarkup)) : body).trim();
        if (text.length < 80) throw new AiError(422, 'publication.source_unreadable', 'A named source has too little readable text.');
        // News' licence permits only the ingested excerpt. Read to verify that excerpt, then discard the body.
        const excerpt = excerptOf(source.snippet);
        if (source.source_type === 'news.article' && (!usableExcerpt(excerpt) || !confirmed(text, excerpt))) {
            throw new AiError(422, 'publication.source_changed', 'The licensed news excerpt could not be confirmed on its source.');
        }
        const content = source.source_type === 'news.article' ? excerpt : text.slice(0, 20000);
        sources[index] = { ...source, content, snippet: '', retrieved_at: new Date(now()).toISOString(),
            provenance: { ...source.provenance, automatic_read: true, sha256: hash(content), truncated: text.length > 20000 && source.source_type !== 'news.article' } };
    }
    await Promise.all(Array.from({ length: Math.min(5, originals.length) }, async () => {
        while (next < originals.length) { const index = next++; await read(index); }
    }));
    if (!sources.length) throw new AiError(422, 'publication.sources_missing', 'No readable sources were supplied.');
    return { ...input, sources };
}

function finish(output, input, exec, now = Date.now) {
    const reader = modelKey(exec && exec.model);
    const writer = modelKey(input.writer_model);
    if (!exec || exec.synthetic || !reader || !writer || reader === writer) {
        throw new AiError(422, 'publication.independent_reader_required', 'An independent real model must check this text.');
    }
    const checks = output.checks || {};
    const passed = output.decision === 'approved' && !(output.problems || []).length && !(output.gaps || []).length
        && CHECKS.every((key) => checks[key] === true);
    return { ...output, decision: passed ? 'approved' : 'rejected',
        automatic_check: { policy: POLICY, checked_at: new Date(now()).toISOString(), writer_model: input.writer_model,
            reader_model: exec.model, sources: input.sources.map((s) => ({ url: s.url, sha256: s.provenance.sha256, retrieved_at: s.retrieved_at })) } };
}

/**
 * hooks.js CACHE_KEEP for the review workflows: an automatic check is never served from or written to the cache
 * (every request reads its sources and asks a reader again), and no stored answer carrying a receipt is let out.
 */
const REVIEW_CACHE = { input: (input) => !(input && input.automatic === true), output: (output) => !(output && output.automatic_check) };
/** A repair reads its sources now, so its answer is never reused. */
const REPAIR_CACHE = { input: () => false, output: () => false };

module.exports = { POLICY, CHECKS, REVIEWS, REPAIRS, modelKey, isAutomatic, readsLiveSources, readSources, finish, REVIEW_CACHE, REPAIR_CACHE };
