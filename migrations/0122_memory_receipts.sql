-- phase: expand
-- Memory (plan item 240): the receipt of a reviewed import or a settled conflict, written in the same transaction as
-- the change itself. When the answer is lost after the commit, the same request sent again gets this receipt back
-- instead of a refusal from a store that has moved. `body` holds counts and item ids, never a text. Every query is
-- scoped by `owner`; the rows are kept for seven days and go with the account.
CREATE TABLE IF NOT EXISTS memory_receipts (
    owner text COLLATE "C" NOT NULL,
    id text COLLATE "C" NOT NULL,                           -- import:<sha256> | settle:<sha256>
    kind text COLLATE "C" NOT NULL,                         -- import | settle
    body text COLLATE "C" NOT NULL,                         -- JSON: counts and ids, never a text
    created_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (owner, id)
);
CREATE INDEX IF NOT EXISTS memory_receipts_owner_created ON memory_receipts (owner, created_at);
