'use strict';
const { requestFor, query, web } = require('../transport');
// OpenAlex (12-04, search's `category: "research"`, the owner's ask to match Exa): an open catalog of 250M+ scholarly
// works (papers, preprints, books, datasets) with their abstracts, dates, citations and links. Free, no key, CC0 data.
// Only a research search asks it (manual_only): auto never sends a general question to a paper index.
// The abstract comes as an inverted index (word → positions); its first words are the snippet.
function abstractOf(inv, max = 400) {
    if (!inv || typeof inv !== 'object') return '';
    const words = [];
    for (const [w, at] of Object.entries(inv)) for (const i of Array.isArray(at) ? at : []) if (Number.isInteger(i) && i >= 0 && i < 600) words[i] = w;
    return words.filter(Boolean).join(' ').slice(0, max);
}
const linkOf = (r) => (r.doi ? String(r.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, 'https://doi.org/')
    : (r.primary_location && r.primary_location.landing_page_url) || r.id || null);
module.exports = {
    id: 'openalex', byok: false, manual_only: true,
    kinds: ['web'], hosts: ['api.openalex.org'],
    class: 'independent_index',
    source: 'https://docs.openalex.org/how-to-use-the-api/api-overview',
    pricing_note: 'Free: OpenAlex\'s public API (CC0 data); used for research searches only.',
    freshness: [],
    filters: {},
    async search(b, { fetchImpl }) {
        const out = await requestFor(this.hosts, fetchImpl)(query('https://api.openalex.org/works', {
            search: String(b.q).slice(0, 300), 'per-page': Math.max(1, Math.min(b.limit || 10, 25)),
            select: 'id,doi,title,display_name,publication_date,primary_location,abstract_inverted_index,cited_by_count,authorships',
        }));
        const rows = Array.isArray(out.results) ? out.results : [];
        return rows.filter((r) => r && (r.title || r.display_name) && linkOf(r)).map((r) => {
            const authors = (Array.isArray(r.authorships) ? r.authorships : []).slice(0, 3).map((a) => a && a.author && a.author.display_name).filter(Boolean);
            const by = authors.length ? `${authors.join(', ')}${r.authorships.length > 3 ? ' et al.' : ''}.` : '';
            const cites = Number.isFinite(r.cited_by_count) ? `Cited by ${r.cited_by_count}.` : '';
            const abstract = abstractOf(r.abstract_inverted_index);
            return web({ title: String(r.title || r.display_name), url: linkOf(r) }, abstract || [by, cites].filter(Boolean).join(' '), r.publication_date || null);
        });
    },
    _abstractOf: abstractOf,
};
