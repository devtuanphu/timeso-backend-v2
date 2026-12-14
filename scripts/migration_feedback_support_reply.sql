\set ON_ERROR_STOP on

-- Feedback (Hỗ trợ) admin reply support.
--
-- Additive + nullable only: the existing staff/owner feedback GET + leaderboard
-- and the current POST keep working unchanged. Adds the columns the admin
-- console writes when it replies to a support ticket, plus an ON DELETE SET NULL
-- FK to admin_accounts so a deleted admin leaves the reply text intact.
--
-- Managed schema (DATABASE_SCHEMA_MODE=managed, synchronize off): apply this by
-- hand on prod BEFORE deploying the backend. Do NOT run against production from
-- tooling. Local timeso_local (docker) uses bootstrap/synchronize and creates
-- the columns from the entity automatically.

-- Expand phase: add the nullable columns without scanning existing rows.
BEGIN;

ALTER TABLE feedbacks
  ADD COLUMN IF NOT EXISTS reply_text text,
  ADD COLUMN IF NOT EXISTS replied_by_admin_id uuid,
  ADD COLUMN IF NOT EXISTS replied_at timestamptz;

COMMIT;

-- Constraint phase: FK to admin_accounts, idempotent.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_feedback_replied_admin'
      AND conrelid = 'feedbacks'::regclass
  ) THEN
    ALTER TABLE feedbacks
      ADD CONSTRAINT fk_feedback_replied_admin
      FOREIGN KEY (replied_by_admin_id)
      REFERENCES admin_accounts(id)
      ON DELETE SET NULL;
  END IF;
END
$$;

COMMIT;

-- ─────────────────────────────────────────────────────────────────────────────
-- DOWN (manual rollback; run only to undo the migration):
--
-- BEGIN;
-- ALTER TABLE feedbacks DROP CONSTRAINT IF EXISTS fk_feedback_replied_admin;
-- ALTER TABLE feedbacks
--   DROP COLUMN IF EXISTS replied_at,
--   DROP COLUMN IF EXISTS replied_by_admin_id,
--   DROP COLUMN IF EXISTS reply_text;
-- COMMIT;
