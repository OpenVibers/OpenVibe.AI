-- phase: expand
-- "Stop at $X a day" on a person's own key (change list 14): the time zone their day is counted in (a row saved
-- before this has none and counts the UTC day), and the day its 80 percent notice was given (once a day).
ALTER TABLE subject_credentials ADD COLUMN budget_tz text;
ALTER TABLE subject_credentials ADD COLUMN limit_notice_day text;
