-- =============================================
-- Migration: Admin Console (operator console)
-- Created: 2026-12-11
-- Idempotent: safe to run more than once.
--
-- IMPORTANT: this file MUST NOT be wrapped in a single transaction. Section 3
-- builds its indexes with CREATE INDEX CONCURRENTLY on large existing tables
-- (accounts, stores, employee_profiles) so the build does not take an
-- ACCESS EXCLUSIVE lock and block live reads/writes; CONCURRENTLY is rejected
-- by Postgres inside a transaction block. Run it with autocommit, i.e. via
-- scripts/migrate.sh apply (psql -f, no --single-transaction / no -1) or
--   docker exec -i timeso-local-pg psql -U postgres -d timeso_local -f -
-- never with psql -1 or inside BEGIN/COMMIT.
--
-- Retry note: if a CONCURRENTLY build is interrupted it can leave an INVALID
-- index behind. IF NOT EXISTS will then skip it instead of rebuilding, so the
-- index stays unusable. Find and drop invalid ones before re-running:
--   SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
--    WHERE NOT i.indisvalid;
--   DROP INDEX CONCURRENTLY <relname>;   -- then re-run this migration
-- =============================================

-- 1. Admin accounts (fully separate from `accounts`: owners/staff).
CREATE TABLE IF NOT EXISTS admin_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(255),
    role VARCHAR(20) NOT NULL DEFAULT 'VIEWER',
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    last_login_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE,

    CONSTRAINT chk_admin_role CHECK (role IN ('SUPER_ADMIN', 'VIEWER')),
    CONSTRAINT chk_admin_status CHECK (status IN ('active', 'disabled'))
);

-- Set on password reset; the admin JWT strategy rejects tokens issued before
-- it, so a reset ends every live session of that admin (tokens are access-only,
-- 8h, with no refresh table to revoke). Separate ADD COLUMN keeps the file
-- idempotent for DBs that already ran the first version of this migration.
ALTER TABLE admin_accounts ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP WITH TIME ZONE;

-- Case-insensitive unique email among live rows (avoids the citext extension).
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_accounts_email_lower
    ON admin_accounts (lower(email)) WHERE deleted_at IS NULL;

-- 2. Admin audit log (append-only; one row per admin write).
CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id UUID NOT NULL REFERENCES admin_accounts(id) ON DELETE RESTRICT,
    action VARCHAR(60) NOT NULL,
    target_type VARCHAR(40) NOT NULL,
    target_id VARCHAR(64),
    details JSONB,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at
    ON admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_admin
    ON admin_audit_logs (admin_id, created_at DESC);

-- 3. Helper indexes for dashboard aggregates (created only if absent).
-- CONCURRENTLY because these sit on large live tables; see header for the
-- no-transaction requirement and the INVALID-index retry procedure.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_accounts_status ON accounts (status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stores_status ON stores (status);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_stores_owner ON stores (owner_account_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_emp_profiles_store_empstatus
    ON employee_profiles (store_id, employment_status);
