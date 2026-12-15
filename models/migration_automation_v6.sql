BEGIN;
-- Persist and enforce the sequence message cap already exposed by the editor.
ALTER TABLE automation_sequences ADD COLUMN IF NOT EXISTS max_followups INT NOT NULL DEFAULT 30;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='automation_sequences_max_followups_check' AND conrelid='automation_sequences'::regclass) THEN
  ALTER TABLE automation_sequences ADD CONSTRAINT automation_sequences_max_followups_check CHECK (max_followups BETWEEN 1 AND 30);
 END IF;
END $$;
COMMIT;
