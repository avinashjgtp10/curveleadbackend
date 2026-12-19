-- Removing wrongly recorded entries from the payment list WITHOUT deleting anything.
-- NOT APPLIED TO ANY DATABASE. Additive: one new table, one guard function and trigger. Run after migration_phase1_lead_payments.sql.
--
-- A payment that was recorded by mistake and then fully reversed (or a pending entry that was cancelled or failed)
-- adds nothing to what the customer paid. The list can hide it, together with its reversal, so the history reads cleanly.
--   * lead_payments is not touched: its "never deleted / amounts never change" rules stay exactly as they are, and
--     every total (v_lead_net_collected, v_person_net_collected) is still computed from ALL rows. Hiding cannot change a balance.
--   * Only an entry that nets to zero can be hidden (the guard below enforces it, whatever code calls it).
--   * Every hide and restore needs a reason and is written to financial_audit_log (append-only) by the service.
--   * Hidden rows are never deleted either: "restore" just stamps restored_at, and the entry shows again.
-- Rollback: nothing depends on this table but the list filter; it can stay, or DROP TABLE lead_payment_hidden.

CREATE TABLE IF NOT EXISTS lead_payment_hidden (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  lead_id     uuid NOT NULL,
  payment_id  uuid NOT NULL REFERENCES lead_payments(id) ON DELETE RESTRICT,
  group_id    uuid NOT NULL,                       -- the payment and its reversal are hidden (and restored) together
  reason      text NOT NULL CHECK (btrim(reason) <> ''),
  hidden_by   uuid,                                -- no foreign key: the trail must survive user changes
  hidden_at   timestamptz NOT NULL DEFAULT now(),
  restored_at timestamptz,
  restored_by uuid
);
CREATE UNIQUE INDEX IF NOT EXISTS lead_payment_hidden_active_uq ON lead_payment_hidden (payment_id) WHERE restored_at IS NULL;
CREATE INDEX IF NOT EXISTS lead_payment_hidden_lead_idx ON lead_payment_hidden (tenant_id, lead_id) WHERE restored_at IS NULL;

-- True when the entry adds nothing to what the customer paid, so hiding it cannot hide real money:
--   * a cancelled or failed entry (it never counted), or
--   * a completed payment that has a completed reversal and no refund (the reversal takes back all of it), or
--   * the completed reversal of such a payment.
CREATE OR REPLACE FUNCTION lead_payment_nets_to_zero(entry_id uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE e record; p record;
BEGIN
  SELECT * INTO e FROM lead_payments WHERE id = entry_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF e.status IN ('cancelled', 'failed') THEN RETURN true; END IF;
  IF e.kind = 'reversal' AND e.status = 'completed' THEN
    SELECT * INTO p FROM lead_payments WHERE id = e.parent_id;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSIF e.kind = 'payment' AND e.status = 'completed' THEN
    p := e;
  ELSE
    RETURN false;
  END IF;
  RETURN p.kind = 'payment' AND p.status = 'completed'
     AND NOT EXISTS (SELECT 1 FROM lead_payments r WHERE r.parent_id = p.id AND r.kind = 'refund' AND r.status IN ('pending', 'completed'))
     AND COALESCE((SELECT SUM(r.amount) FROM lead_payments r WHERE r.parent_id = p.id AND r.kind = 'reversal' AND r.status = 'completed'), 0) = p.amount;
END $$;

CREATE OR REPLACE FUNCTION lead_payment_hidden_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'lead_payment_hidden rows are never deleted; restore the entry instead' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT lead_payment_nets_to_zero(NEW.payment_id) THEN
      RAISE EXCEPTION 'NOT_REMOVABLE: only a payment that was fully reversed (with its reversal), or a cancelled or failed entry, can be removed from the list' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.lead_id <> OLD.lead_id OR NEW.payment_id <> OLD.payment_id
     OR NEW.group_id <> OLD.group_id OR NEW.reason <> OLD.reason OR NEW.hidden_at <> OLD.hidden_at OR NEW.hidden_by IS DISTINCT FROM OLD.hidden_by
     OR OLD.restored_at IS NOT NULL THEN
    RAISE EXCEPTION 'IMMUTABLE: a removal record can only be restored, once' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS lead_payment_hidden_guard_trigger ON lead_payment_hidden;
CREATE TRIGGER lead_payment_hidden_guard_trigger BEFORE INSERT OR UPDATE OR DELETE ON lead_payment_hidden
  FOR EACH ROW EXECUTE FUNCTION lead_payment_hidden_guard();
