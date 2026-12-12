-- Issue number of a maintainer-merged data correction (see .github/workflows/data-fix.yml).
-- Scans and `repair` keep the corrected fields of these accidents instead of recomputing them.
ALTER TABLE accidents ADD COLUMN corrected_by_issue INTEGER;
