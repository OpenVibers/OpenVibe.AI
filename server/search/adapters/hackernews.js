'use strict';
const { requestFor, query, since, web } = require('../transport');
// Hacker News, through Algolia's public HN Search API (12-04, search's `category: "tech_news"`): what the technical
// community linked and discussed, with points and comments. Free, no key. Only a tech-news search asks it (manual_only).
// A story without a link of its own (Ask HN, Show HN text) is its discussion page.
const strip = (html) => String(html || '').replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d{1,7});/g, (m, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
module.exports = {
    id: 'hackernews', byok: false, manual_only: true,
    kinds: ['web'], hosts: ['hn.algolia.com'],
    class: 'independent_index',
    source: 'https://hn.algolia.com/api',
    pricing_note: 'Free: Algolia\'s public Hacker News Search API; used for tech news searches only.',
    freshness: ['day', 'month', 'year'],
    filters: {},
    async search(b, { fetchImpl, now }) {
        const after = b.freshness ? Math.floor(Date.parse(since(b.freshness, now())) / 1000) : null;
        const out = await requestFor(this.hosts, fetchImpl)(query('https://hn.algolia.com/api/v1/search', {
            query: String(b.q).slice(0, 300), tags: 'story', hitsPerPage: Math.max(1, Math.min(b.limit || 10, 30)),
            ...(after ? { numericFilters: `created_at_i>${after}` } : {}),
        }));
        const hits = Array.isArray(out.hits) ? out.hits : [];
        return hits.filter((h) => h && h.title && h.objectID).map((h) => {
            const discussion = `https://news.ycombinator.com/item?id=${encodeURIComponent(h.objectID)}`;
            const talk = `${Number(h.points) || 0} points, ${Number(h.num_comments) || 0} comments on Hacker News`;
            const text = strip(h.story_text).slice(0, 300);
            return web({ title: String(h.title), url: h.url || discussion }, text ? `${text} (${talk})` : talk, h.created_at || null);
        });
    },
};
