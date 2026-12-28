-- phase: expand
-- An account deletion keeps a private GPU rent's row (its Billing hold and the seconds it ran are money records) but
-- erases who rented it: server/account-data.js sets the subject to NULL and marks the rent stopping, so the reconciler
-- gives the GPU back and Billing settles the hold. 0042 declared the subject NOT NULL, which refused that erase.
-- Expand only: older releases never write a NULL subject, and every read by subject simply finds no erased row.
ALTER TABLE own_endpoints ALTER COLUMN subject DROP NOT NULL;
