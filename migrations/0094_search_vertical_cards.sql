-- phase: expand
-- Search's categories (12-04, server/search/extras.js) ask three free vertical indexes: OpenAlex (research papers),
-- Hacker News through Algolia (tech news) and NIST's NVD (security advisories). Each its own rate card, version 1,
-- active, free. Older releases ignore cards for engines they do not have.
INSERT INTO search_rate_cards (id, engine, version, unit, price, ceiling, currency, "included", source_url, read_on, status, reviewed_by, created_at) VALUES
('src_openalex_request_v1', 'openalex', 1, 'request', '0', '0', 'USD', NULL, 'https://docs.openalex.org/how-to-use-the-api/api-overview', '2026-12-04', 'active', 'seed', '2026-12-04T00:00:00.000Z'),
('src_hackernews_request_v1', 'hackernews', 1, 'request', '0', '0', 'USD', NULL, 'https://hn.algolia.com/api', '2026-12-04', 'active', 'seed', '2026-12-04T00:00:00.000Z'),
('src_nvd_request_v1', 'nvd', 1, 'request', '0', '0', 'USD', NULL, 'https://nvd.nist.gov/developers/vulnerabilities', '2026-12-04', 'active', 'seed', '2026-12-04T00:00:00.000Z')
ON CONFLICT DO NOTHING;
