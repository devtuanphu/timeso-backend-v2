-- Note 2: hoàn tác thanh toán lương + biên lai chuyển khoản.
--
-- Thêm 3 cột NULL vào employee_payment_histories:
--   previous_payment_status — trạng thái phiếu lương ngay trước lần trả này,
--     để hoàn tác khôi phục đúng trạng thái cũ (NULL = không hoàn tác được).
--   receipt_filename        — tên tệp ảnh biên lai trong ./uploads-private.
--   employee_salary_id      — phiếu lương (employee_salaries.id) mà lần trả
--     này ứng với; hoàn tác tìm đúng hàng theo cột này.
--
-- Không FK trên employee_salary_id: cố ý không ràng buộc xoá phiếu lương (khớp
-- với lịch sử trả lương vốn giữ lại khi phiếu/nhân viên bị xoá). Chỉ thêm cột
-- NULL + một index phần (partial) → an toàn, chạy lại được, không backfill.
--
-- Payment đã tạo TRƯỚC khi deploy có previous_payment_status = NULL nên không
-- hoàn tác được (chấp nhận theo kế hoạch rollout).
--
-- Thứ tự: chạy TRƯỚC khi deploy backend (synchronize đã tắt ngoài bootstrap;
-- entity đọc/ghi các cột này ngay khi deploy). Run:
--   scripts/migrate.sh apply migration_note2_payslip_pay_undo.sql

\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE employee_payment_histories
  ADD COLUMN IF NOT EXISTS previous_payment_status varchar,
  ADD COLUMN IF NOT EXISTS receipt_filename varchar,
  ADD COLUMN IF NOT EXISTS employee_salary_id uuid;

COMMENT ON COLUMN employee_payment_histories.previous_payment_status IS
  'Trạng thái phiếu lương ngay trước lần trả này; dùng để hoàn tác (NULL = không hoàn tác được)';
COMMENT ON COLUMN employee_payment_histories.receipt_filename IS
  'Tên tệp ảnh biên lai trong ./uploads-private/salary-receipts (nội bộ, không trả ra API)';
COMMENT ON COLUMN employee_payment_histories.employee_salary_id IS
  'Phiếu lương (employee_salaries.id) mà lần trả này ứng với; hoàn tác tìm hàng theo cột này';

-- Hoàn tác đọc hàng theo (employee_salary_id, previous_payment_status NOT NULL);
-- chỉ index các hàng do payEmployeeSalary tạo ra.
CREATE INDEX IF NOT EXISTS idx_payment_histories_employee_salary_id
  ON employee_payment_histories (employee_salary_id)
  WHERE employee_salary_id IS NOT NULL;

COMMIT;
