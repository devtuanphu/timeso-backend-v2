-- =============================================
-- Migration: Onboarding setup progress + app settings
-- Created: 2026-12-21
-- Idempotent: safe to run more than once.
--
-- Two unrelated-but-small tables introduced by the owner onboarding feature:
--   1. store_setup_steps — one row per (store, setup step) marked done the
--      first time the owner saves that section. Append-only from the app's
--      point of view; the read endpoint derives progress from the rows present.
--   2. app_settings — a tiny global key/value store. First key is
--      'support_zalo_phone', edited by a SUPER_ADMIN in the admin console and
--      read by the owner app to power its "Hỗ trợ" (Zalo) button.
--
-- No CREATE INDEX CONCURRENTLY here (both tables are new and empty), so this
-- file is safe to run inside or outside a transaction.
-- =============================================

-- 1. Per-store onboarding progress.
CREATE TABLE IF NOT EXISTS store_setup_steps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    step VARCHAR(32) NOT NULL,
    completed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_store_setup_steps_store_step UNIQUE (store_id, step),
    CONSTRAINT chk_store_setup_steps_step CHECK (
        step IN (
            'probation_evaluation',
            'promotion_ladder',
            'shift_attendance',
            'approval',
            'payroll'
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_store_setup_steps_store
    ON store_setup_steps (store_id);

-- 2. Global app settings (single-row-per-key).
CREATE TABLE IF NOT EXISTS app_settings (
    key VARCHAR(64) PRIMARY KEY,
    value TEXT,
    updated_by_admin_id UUID,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- =============================================
-- Rollback Script (if needed)
-- =============================================
-- DROP TABLE IF EXISTS store_setup_steps;
-- DROP TABLE IF EXISTS app_settings;
