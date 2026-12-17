-- Durable per-device push attempts. Run once against the CurveLead database.
ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS push_claimed_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS push_notification_deliveries (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  notification_id UUID NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  platform VARCHAR(10),
  ticket_id TEXT,
  status VARCHAR(24) NOT NULL CHECK (status IN ('receipt_pending', 'delivered', 'retryable', 'permanent_failure')),
  ticket_error TEXT,
  receipt_error TEXT,
  ticket_response JSONB,
  receipt_response JSONB,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  next_retry_at TIMESTAMP,
  sent_at TIMESTAMP NOT NULL DEFAULT NOW(),
  receipt_checked_at TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE (notification_id, token)
);

CREATE INDEX IF NOT EXISTS idx_push_delivery_pending_receipts
  ON push_notification_deliveries(sent_at) WHERE status = 'receipt_pending';
CREATE INDEX IF NOT EXISTS idx_push_delivery_retryable
  ON push_notification_deliveries(notification_id) WHERE status = 'retryable';
