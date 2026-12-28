-- phase: expand
-- The fingerprint (SHA-256, never the key) of the provider key that was current when an outcome was last checked
-- against it (server/providers/index.js claimCurrentKey). A circuit write, the reset of another key's circuits and
-- an owner alert happen only while this row names the key the call was sent with, in the same statement: an outcome
-- of a key replaced while it waited cannot remove, overwrite or alert on the new key's rows, whatever the clock says.
-- A provider without a row has had no outcome checked since this migration; its first outcome writes it.
CREATE TABLE IF NOT EXISTS provider_key_current (
    provider_key TEXT PRIMARY KEY,
    key_stamp TEXT
);
