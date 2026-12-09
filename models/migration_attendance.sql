-- ============================================
-- Staff attendance - run once in pgAdmin on the curvelead database
-- ============================================

CREATE TABLE IF NOT EXISTS attendance (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_date  DATE NOT NULL,              -- calendar day in the workspace timezone
  check_in   TIMESTAMPTZ,
  check_out  TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, work_date)
);

CREATE INDEX IF NOT EXISTS idx_attendance_tenant_date ON attendance(tenant_id, work_date);

-- 0 = Sunday ... 6 = Saturday; NULL = no weekly off
ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_off_day SMALLINT CHECK (weekly_off_day BETWEEN 0 AND 6);
