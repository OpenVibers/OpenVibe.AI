'use strict';
const { requestFor, query, web } = require('../transport');
module.exports = {
    id: 'brave', byok: true,
    kinds: ['web'], key_env: 'SEARCH_BRAVE_KEY', hosts: ['api.search.brave.com'],
    // Brave answers a refused key 422 with this code, as its key check reads it (pool-providers.js refused_code).
    refused_codes: ['SUBSCRIPTION_TOKEN_INVALID'],
    class: 'independent_index',
    source: 'https://api-dashboard.search.brave.com/app/plans', freshness: ['day', 'month', 'year'],
    async search(b, { fetchImpl, key }) {
        const out = await requestFor(this.hosts, fetchImpl)(query('https://api.search.brave.com/res/v1/web/search', { q: b.q, count: Math.min(b.limit, 20), freshness: { day: 'pd', month: 'pm', year: 'py' }[b.freshness] }), { headers: { 'x-subscription-token': key } });
        return (out.web?.results || []).map(r => web(r, r.description, r.page_age));
    },
};
