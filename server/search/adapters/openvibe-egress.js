'use strict';
/**
 * OpenVibe's own page reader (free): one public page as text, through the guarded fetch (public addresses only, checked
 * at connect time, 8 MB cap).
 *
 * 11-20 on production: most standard searches read no page at all. The reader sent no User-Agent (Wikipedia refuses
 * those), treated every redirect as a failure (the guarded fetch follows none), could not read an http:// result, and
 * each page that refused it tripped the breaker of the whole reader for a minute, so one picky site switched page
 * reading off for every search. Now:
 *   - it names itself (OpenVibeReader, with the page it is for);
 *   - http:// is read as https://, and up to 4 redirects are followed, each hop through the guarded fetch again (so a
 *     redirect can never lead it inside the network);
 *   - a page that refuses (a status, a redirect loop, a page too large) fails that read only: the error carries
 *     `target`, which the breaker does not count. A failure of the reader itself (the network, a timeout) still does.
 */
const { guardedFetch } = require('../../providers/guarded-fetch');

const UA = 'Mozilla/5.0 (compatible; OpenVibeReader/1.0; +https://openvibe.exchange/search)';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 4;
const pageRefused = (message) => Object.assign(new Error(message), { target: true, unbilled: true });
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ' };
const decode = (s) => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return ENTITY[e.toLowerCase()] != null ? ENTITY[e.toLowerCase()] : m;
});
const attr = (tag, name) => { const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag); return m ? decode(m[2] != null ? m[2] : m[3] != null ? m[3] : m[4]) : null; };
const absolute = (href, base) => { try { const u = new URL(String(href).trim(), base); return /^https?:$/.test(u.protocol) && !u.username ? (u.hash = '', u.href) : null; } catch { return null; } };
/**
 * What a page says of itself (12-04, for /v1/contents): its title, when it was published, its links (address and
 * words) and its pictures, from the HTML the reader already has. Bounded: 200 links, 60 pictures.
 */
function pageMeta(html, base) {
    const head = html.slice(0, 200000);
    const metaOf = (re) => { for (const m of head.matchAll(/<meta\b[^>]*>/gi)) if (re.test(m[0])) { const c = attr(m[0], 'content'); if (c) return c.trim(); } return null; };
    const title = metaOf(/(property|name)\s*=\s*["']?og:title/i) || (/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1] || null;
    const ld = /"datePublished"\s*:\s*"([^"]{8,40})"/.exec(head);
    const time = /<time\b[^>]*\bdatetime\s*=\s*["']([^"']{8,40})["']/i.exec(head);
    const publishedRaw = metaOf(/(property|name|itemprop)\s*=\s*["']?(article:published_time|datePublished|date|pubdate|publish-date|og:published_time)["'\s>]/i) || (ld && ld[1]) || (time && time[1]) || null;
    const published = publishedRaw && Number.isFinite(Date.parse(publishedRaw)) ? publishedRaw : null;
    const links = [], seen = new Set();
    for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]{0,600}?)<\/a>/gi)) {
        if (links.length >= 200) break;
        const href = attr(m[1], 'href');
        const u = href && !/^(javascript|mailto|tel|data):/i.test(href) ? absolute(href, base) : null;
        if (!u || seen.has(u)) continue;
        seen.add(u);
        links.push({ url: u, text: decode(m[2].replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 120) });
    }
    const images = [], pics = new Set();
    const og = metaOf(/(property|name)\s*=\s*["']?og:image["'\s>]/i);
    for (const src of [og, ...[...html.matchAll(/<img\b[^>]*>/gi)].map((m) => attr(m[0], 'src') || attr(m[0], 'data-src'))]) {
        if (images.length >= 60) break;
        const u = src && !/^data:/i.test(src) ? absolute(src, base) : null;
        if (u && !pics.has(u)) { pics.add(u); images.push(u); }
    }
    return { title: title ? decode(title).replace(/\s+/g, ' ').trim().slice(0, 300) : null, published, links, images };
}

/** The page's URL as the reader asks for it: https, never credentials. */
function httpsOf(raw) {
    let u;
    try { u = new URL(String(raw)); } catch { return null; }
    if (u.protocol === 'http:') u.protocol = 'https:';
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u;
}

module.exports = {
    id: 'openvibe-egress', kinds: ['fetch'], class: 'page_reader', byok: false,
    source: 'https://openvibe.exchange', freshness: [],
    async read(b, { fetchImpl = guardedFetch }) {
        let url = httpsOf(b.url);
        if (!url) throw pageRefused('The page is not a public web address');
        const signal = AbortSignal.timeout(10000);
        for (let hop = 0; ; hop++) {
            let r;
            try {
                r = await fetchImpl(url.href, { signal, redirect: 'manual', headers: { accept: 'text/html,text/plain;q=0.9,*/*;q=0.5', 'accept-language': 'en;q=0.9,*;q=0.5', 'user-agent': UA } });
            } catch (err) {
                // The guard refusing an address, or a page past the size cap, is the page's doing; anything else is the reader's.
                if (err && (err.code === 'EADDRNOTPUBLIC' || err.code === 'EBADSTATUS' || /too large/.test(err.message || ''))) throw pageRefused(err.message);
                throw err;
            }
            if (REDIRECTS.has(r.status)) {
                const to = r.headers.get('location');
                if (!to || hop >= MAX_HOPS) throw pageRefused(hop >= MAX_HOPS ? 'The page redirected too many times' : 'The page redirected nowhere');
                url = httpsOf(new URL(to, url).href);
                if (!url) throw pageRefused('The page redirected off the public web');
                continue;
            }
            if (!r.ok) throw pageRefused(`The page answered ${r.status}`);
            const type = (r.headers.get('content-type') || '').toLowerCase();
            if (type && !/text\/|html|xml|json/.test(type)) throw pageRefused('The page is not text');
            const html = await r.text();
            const meta = pageMeta(html, url.href);
            return {
                title: meta.title, published: meta.published, links: meta.links, images: meta.images,
                text: html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
                    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
                    .replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n'),
                cost: 0,
                url: url.href,
            };
        }
    },
    _test: { httpsOf, UA, pageMeta },
};
