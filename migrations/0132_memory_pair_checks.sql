-- phase: expand
-- Memory: the near pairs (cosine CONFLICT_MIN to SAME_MEANING) the store's job had the cheap model judge and found
-- not to conflict. A pair is judged again only when one of its notes changed since (its updated_at moved), so the
-- job's model budget goes to pairs nobody has judged yet. `a_id` is the smaller id of the two. Ids and times only,
-- never a note's text; the rows go with the account (server/account-data.js).
CREATE TABLE IF NOT EXISTS memory_pair_checks (
    owner text COLLATE "C" NOT NULL,
    a_id text COLLATE "C" NOT NULL,
    b_id text COLLATE "C" NOT NULL,
    a_updated_at text COLLATE "C" NOT NULL,
    b_updated_at text COLLATE "C" NOT NULL,
    checked_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (owner, a_id, b_id)
);
