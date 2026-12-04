'use strict';
const { requestFor, query, web } = require('../transport');
// The US National Vulnerability Database (12-04, search's `category: "security"`): every published CVE with its
// description, dates and severity. Free, no key (public data; without a key NVD allows 5 requests in 30 seconds, plenty
// for searches that ask it only for security questions: manual_only).
const severityOf = (cve) => {
    const m = cve.metrics || {};
    for (const k of ['cvssMetricV40', 'cvssMetricV31', 'cvssMetricV30', 'cvssMetricV2']) {
        const x = Array.isArray(m[k]) && m[k][0];
        if (x && x.cvssData) return `${x.cvssData.baseSeverity || x.baseSeverity || ''} ${x.cvssData.baseScore != null ? x.cvssData.baseScore : ''}`.trim();
    }
    return '';
};
module.exports = {
    id: 'nvd', byok: false, manual_only: true,
    kinds: ['web'], hosts: ['services.nvd.nist.gov'],
    class: 'independent_index',
    source: 'https://nvd.nist.gov/developers/vulnerabilities',
    pricing_note: 'Free: NIST\'s public CVE API; used for security searches only.',
    freshness: [],
    filters: {},
    async search(b, { fetchImpl }) {
        const ask = requestFor(this.hosts, fetchImpl);
        const API = 'https://services.nvd.nist.gov/rest/json/cves/2.0';
        // A CVE id is looked up as itself; anything else is a keyword search over the descriptions. NVD lists matches
        // oldest first (a search on OpenSSH began in 1999), so its count is asked first and the last page read: the newest.
        const id = /\bCVE-\d{4}-\d{4,7}\b/i.exec(String(b.q));
        let out;
        if (id) out = await ask(query(API, { cveId: id[0].toUpperCase() }));
        else {
            const keywordSearch = String(b.q).replace(/\b(cves?|vulnerabilit(y|ies)|advisor(y|ies)|exploits?|security)\b/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || String(b.q).slice(0, 200);
            const per = Math.max(1, Math.min(b.limit || 10, 20));
            const count = await ask(query(API, { keywordSearch, resultsPerPage: 1 }));
            const total = Number(count.totalResults) || 0;
            out = total > 1 ? await ask(query(API, { keywordSearch, resultsPerPage: per, startIndex: Math.max(0, total - per) })) : count;
        }
        const rows = (Array.isArray(out.vulnerabilities) ? out.vulnerabilities : []).slice().reverse();
        return rows.map((v) => v && v.cve).filter((c) => c && c.id).map((c) => {
            const d = (Array.isArray(c.descriptions) ? c.descriptions : []).find((x) => x && x.lang === 'en') || {};
            const sev = severityOf(c);
            return web({ title: `${c.id}${sev ? ` (${sev})` : ''}`, url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(c.id)}` }, String(d.value || '').slice(0, 500), c.published || null);
        });
    },
};
