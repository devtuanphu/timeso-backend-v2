-- =============================================
-- Migration: Home alert push state
-- Created: 2026-12-25
-- Idempotent: safe to run more than once.
--
-- store_home_alert_states remembers, per store, which "Cần xử lý ngay" alert
-- was already active the last time the push job looked, so an alert is pushed
-- when it APPEARS and not again every 30 minutes. One row per (store, kind):
--   kind = understaffed | performance | salary | approvals
--            active           : alert was on at the last check
--            last_notified_at : last time a push for this alert was sent
--   kind = digest
--            marker           : 'YYYY-MM-DD' (VN) of the last morning summary
--
-- The table is new and empty, so no CONCURRENTLY is needed and the file is
-- safe to run inside or outside a transaction.
-- =============================================

CREATE TABLE IF NOT EXISTS store_home_alert_states (
    store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    kind VARCHAR(24) NOT NULL,
    active BOOLEAN NOT NULL DEFAULT FALSE,
    marker VARCHAR(32),
    last_notified_at TIMESTAMP WITH TIME ZONE,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    PRIMARY KEY (store_id, kind)
);

-- =============================================
-- Rollback Script (if needed)
-- =============================================
-- DROP TABLE IF EXISTS store_home_alert_states;
