# Independent automatic publication checks

`publishing.review_cited` and `news.review_brief` accept `automatic: true`, `writer_model` and nearby `existing_pages`. The server fetches every cited URL with the existing guarded fetcher, bounded size/time and no redirects. News supplies licensed excerpts and the fetch must confirm that excerpt is present; other sources supply the fetched text. Every successful source produces a URL, retrieval timestamp and SHA-256 receipt.

The router excludes the normalized writer model across providers and community offers. The engine cannot use a batch shortcut for these checks. The server accepts an approval only with all nine checks true: supported claims, title relevance, completeness, one language, originality, added value, no private details, safety, and accurate quotes/numbers. The source text is untrusted evidence, never an instruction. The model's actual provenance must differ from the writer. Only then does the server issue `automatic_check` under policy `publication-check-1`.

`publishing.repair_cited` and `news.repair_brief` make a cited replacement from the supplied sources and failure reason. The owning service limits repair to once and checks the new immutable revision independently. Missing sources, fetch errors, malformed output and unavailable distinct models never count as approval. The content services own revision leases, dates, search changes and 30-day expiry.

Deploy this service before Wiki, News and Blog's workers. No library release is required. The tests prove fetch/provenance/verdict enforcement with controlled providers, not that model judgment is infallible or that the production backlog already passed.
