-- phase: expand
-- "You start it, your Vibes pay" (12-11, the owner: AI inside our own products; server/spend-consents.js): a person lets one
-- first-party service spend their Vibes on AI once their free allowance is spent, or when the service asks for a paid
-- run, at most task_cap_nano a run. Off is no row; only the person writes it (/api/v1/me/spend). Expand only.
CREATE TABLE IF NOT EXISTS spend_consents (
    subject        text COLLATE "C" NOT NULL,           -- usr_<ULID>
    service        text COLLATE "C" NOT NULL,           -- codes, actor, chat …
    task_cap_nano  bigint NOT NULL CHECK (task_cap_nano > 0),
    created_at     timestamptz NOT NULL,
    updated_at     timestamptz NOT NULL,
    PRIMARY KEY (subject, service)
);
