'use strict';
const { requestFor, query, decodeImage } = require('../transport');

// TinEye's own reverse-image index: an image URL or a multipart upload in, its matches and the pages that
// carry them out. It is a reverse_image operation, never a keyword search, and it is explicit selection only.
module.exports = {
    id: 'tineye', byok: true, manual_only: true,
    kinds: ['reverse_image'], key_env: 'SEARCH_TINEYE_KEY', hosts: ['api.tineye.com'], freshness: [],
    class: 'reverse_image',
    source: 'https://api.tineye.com/python/docs/',
    pricing_note: 'Example bundle: $200 per 5,000 searches. Verify the current bundle before use.',
    uploads: true,
    filters: {},
    async reverse(b, { fetchImpl, key }) {
        const get = requestFor(this.hosts, fetchImpl);
        let out;
        if (b.image) {
            const { buffer, mime, extension } = decodeImage(b.image);
            const boundary = '----openvibe' + Date.now().toString(16) + Math.random().toString(16).slice(2);
            const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image_upload"; filename="image.${extension}"\r\nContent-Type: ${mime}\r\n\r\n`);
            const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
            out = await get('https://api.tineye.com/rest/search/', {
                method: 'POST',
                headers: { 'x-api-key': key, 'content-type': `multipart/form-data; boundary=${boundary}` },
                body: Buffer.concat([head, buffer, tail]),
            });
        } else {
            out = await get(query('https://api.tineye.com/rest/search/', {
                image_url: b.image_url, limit: Math.min(b.limit, 100), sort: 'score', order: 'desc',
            }), { headers: { 'x-api-key': key } });
        }
        const matches = out.results?.matches || [];
        return {
            rows: matches.slice(0, b.limit).map((m, i) => {
                const backlinks = Array.isArray(m.backlinks) ? m.backlinks : [];
                const pages = backlinks.map((x) => ({
                    page: safePage(x.backlink), image: safePage(x.url), crawled: x.crawl_date || null,
                })).filter((x) => x.page || x.image).slice(0, 10);
                const first = pages[0] || null;
                const image = safePage(m.image_url);
                return {
                    title: `${m.domain || 'Match'}${m.score != null ? ` · ${Math.round(Number(m.score))}% match` : ''}`,
                    url: image || (first && (first.image || first.page)) || null,
                    snippet: pages.map((x) => x.page).filter(Boolean).join(' · '),
                    published: first && first.crawled ? String(first.crawled) : null,
                    thumbnail: image,
                    width: Number.isFinite(Number(m.width)) ? Number(m.width) : null,
                    height: Number.isFinite(Number(m.height)) ? Number(m.height) : null,
                    source_page: (first && first.page) || (m.domain ? `https://${m.domain}` : null),
                    license: null, license_url: null, author: null, attribution: null,
                    upstream: 'tineye',
                    upstream_rank: i + 1,
                    reverse_image: true,
                    match_score: m.score == null ? null : Number(m.score),
                    backlinks: pages,
                };
            }),
        };
    },
};

function safePage(value) {
    try {
        const u = new URL(String(value));
        return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.href : null;
    } catch { return null; }
}
