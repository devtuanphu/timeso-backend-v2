-- =============================================
-- Migration: "Tạm ngưng thanh toán" phiếu lương (employee_salary_suspensions)
-- =============================================
-- Chủ cửa hàng tạm hoãn trả MỘT phiếu lương, có thể mở lại. Lịch sử được giữ:
-- mỗi lần ngưng là một hàng; mở lại ghi resumed_at thay vì xoá. Một phiếu chỉ
-- có tối đa một lần ngưng đang hiệu lực — partial unique index bên dưới.
--
-- Thứ tự: chạy TRƯỚC khi deploy backend (entity đọc bảng này ở các route lương).
-- Idempotent: chạy lại được (IF NOT EXISTS cho bảng và mọi index).
--
-- Run: scripts/migrate.sh apply migration_salary_suspension.sql

\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS employee_salary_suspensions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    employee_salary_id UUID NOT NULL,
    store_id UUID NOT NULL,
    reason TEXT NOT NULL,
    exclude_from_total BOOLEAN NOT NULL DEFAULT false,
    suspended_by UUID,
    suspended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resumed_by UUID,
    resumed_at TIMESTAMPTZ,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    deleted_at TIMESTAMP WITH TIME ZONE,

    CONSTRAINT fk_salary_suspension_salary FOREIGN KEY (employee_salary_id)
        REFERENCES employee_salaries(id) ON DELETE CASCADE,
    CONSTRAINT fk_salary_suspension_store FOREIGN KEY (store_id)
        REFERENCES stores(id) ON DELETE CASCADE,
    CONSTRAINT fk_salary_suspension_suspender FOREIGN KEY (suspended_by)
        REFERENCES accounts(id) ON DELETE SET NULL,
    CONSTRAINT fk_salary_suspension_resumer FOREIGN KEY (resumed_by)
        REFERENCES accounts(id) ON DELETE SET NULL
);

-- Tối đa MỘT lần ngưng đang hiệu lực mỗi phiếu (chưa mở lại, chưa xoá mềm).
CREATE UNIQUE INDEX IF NOT EXISTS ux_salary_suspension_active
    ON employee_salary_suspensions (employee_salary_id)
    WHERE resumed_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_salary_suspension_store
    ON employee_salary_suspensions (store_id);

CREATE INDEX IF NOT EXISTS idx_salary_suspension_salary
    ON employee_salary_suspensions (employee_salary_id);

COMMIT;
