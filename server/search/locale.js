'use strict';
/**
 * Where and in which language a web search looks (12-23, plan new 91: a Find feed for "new sneaker releases in Japan"
 * needs Japan's pages, not whatever an engine's US default finds).
 *
 *   region     a country's two-letter code (ISO 3166-1, like jp or gb): results as people there see them
 *   language   a language's two-letter code (ISO 639-1, like ja or en): pages written in it
 *
 * Both are strict, like freshness and safe_search: an engine that cannot honour one is never asked (named, it is
 * refused), so a search for Japan never quietly mixes in another country's results. An engine says what it honours in
 * `locale`: a list, or a function of the request (SearXNG honours a region only together with a language).
 */
const { AiError } = require('../util');

const KEYS = ['region', 'language'];
const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const languages = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
// Codes Intl names that are not one country: unknown, the EU, the eurozone, the UN, outlying Oceania, and the two
// pseudo-regions of test locales (XA "Pseudo-Accents", XB "Pseudo-Bidi").
const NOT_A_COUNTRY = new Set(['ZZ', 'EU', 'EZ', 'UN', 'QO', 'XA', 'XB']);
// Intl also names retired codes after the country that replaced them (UK: United Kingdom, DD: Germany, SU: Russia), but
// an engine is sent the code itself (gl=dd, ja-UK), which it does not know: only a code that is its own current form.
const current = (code) => { try { return new Intl.Locale(`und-${code}`).region === code; } catch { return false; } };
const invalid = (m) => new AiError(422, 'ai.invalid', m);

/** The request's region and language, checked and lower-cased: { region?, language? } (absent when not asked). */
function localeOf(b) {
    const out = {};
    if (b && b.region != null) {
        const code = typeof b.region === 'string' ? b.region.trim().toUpperCase() : '';
        if (!/^[A-Z]{2}$/.test(code) || NOT_A_COUNTRY.has(code) || !regions.of(code) || !current(code)) throw invalid('region must be a country\'s two-letter code, like jp or gb');
        out.region = code.toLowerCase();
    }
    if (b && b.language != null) {
        const code = typeof b.language === 'string' ? b.language.trim().toLowerCase() : '';
        if (!/^[a-z]{2}$/.test(code) || !languages.of(code)) throw invalid('language must be a language\'s two-letter code, like ja or en');
        out.language = code;
    }
    return out;
}

/** What of the asked region and language this engine cannot honour (an empty list when it honours all of it). */
function unsupported(adapter, b) {
    const asked = KEYS.filter((k) => b && b[k]);
    if (!asked.length) return [];
    const can = typeof adapter.locale === 'function' ? adapter.locale(b) : (adapter.locale || []);
    return asked.filter((k) => !can.includes(k));
}

module.exports = { localeOf, unsupported, KEYS };
