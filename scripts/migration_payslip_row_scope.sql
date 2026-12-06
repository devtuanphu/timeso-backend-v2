-- Mẫu bảng lương → "Thêm hàng" → "Áp dụng cho": hàng tự thêm chỉ áp cho một
-- số nhân viên. Chỉ THÊM cột, chạy lại được.
--
-- store_payslip_rows.employee_profile_ids  uuid[]
--   NULL      = toàn cửa hàng (mọi hàng đã có giữ nguyên như trước);
--   {a,b,...} = chỉ phiếu lương của các hồ sơ nhân viên này có hàng đó.
-- Hàng có sẵn (builtin_key khác NULL) không dùng cột này.
--
-- Thứ tự: chạy TRƯỚC khi deploy backend (entity đọc cột này mỗi lần tải mẫu
-- bảng lương).
--
-- Run: scripts/migrate.sh apply migration_payslip_row_scope.sql

\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE store_payslip_rows
  ADD COLUMN IF NOT EXISTS employee_profile_ids uuid[];

COMMENT ON COLUMN store_payslip_rows.employee_profile_ids IS
  'Hàng tự thêm chỉ áp cho các hồ sơ nhân viên này; NULL = toàn cửa hàng';

COMMIT;
