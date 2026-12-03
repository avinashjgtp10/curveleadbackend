-- ============================================
-- Lead timezone - run once in pgAdmin on the curvelead database
-- Optional place fields used to work out the lead's own timezone (timestamps stay in UTC).
-- ============================================
ALTER TABLE leads ADD COLUMN IF NOT EXISTS timezone VARCHAR(64);   -- explicit IANA zone, e.g. America/Chicago
ALTER TABLE leads ADD COLUMN IF NOT EXISTS state    VARCHAR(100);  -- state / province / region
ALTER TABLE leads ADD COLUMN IF NOT EXISTS country  VARCHAR(2);    -- ISO 3166-1 alpha-2, e.g. US
