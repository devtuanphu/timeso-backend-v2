-- =============================================
-- Migration: Tin tuyển dụng — lương có thể bỏ trống + thêm "Bằng cấp, chứng chỉ"
-- =============================================
-- CHẠY TRƯỚC KHI DEPLOY CODE.
--
-- 1) Gỡ NOT NULL trên `store_job_postings.salary_min` và `salary_max` để một tin
--    có thể không ghi lương: cả hai NULL = "Thoả thuận", chỉ min = "Từ X", chỉ
--    max = "Đến X". Dịch vụ chỉ so sánh max >= min khi CẢ HAI cùng có giá trị.
-- 2) Thêm cột `certificates` (varchar 500, NULL) cho dòng "Bằng cấp, chứng chỉ".
--    Entity SELECT cột này, nên migration phải chạy TRƯỚC khi deploy backend;
--    nếu không, mọi truy vấn tin tuyển dụng sẽ lỗi "column does not exist".
--
-- Thay đổi additive & tương thích ngược: hàng cũ vẫn còn lương, cột mới mặc định
-- NULL. Bản app CŨ luôn gửi đủ salary_min/salary_max nên không bị ảnh hưởng; bản
-- MỚI mới gửi lương rỗng / certificates. Vì ValidationPipe bật
-- forbidNonWhitelisted, backend phải deploy TRƯỚC khi app gửi các giá trị mới —
-- nhưng migration này chỉ nới lỏng ràng buộc + thêm cột nên an toàn chạy trước.
--
-- Idempotent: DROP NOT NULL chạy lại lần hai không lỗi (pg coi là no-op);
-- ADD COLUMN IF NOT EXISTS bỏ qua khi cột đã có.
--
-- ROLLBACK (chỉ khi cần, và CHỈ sau khi đã lấp mọi NULL lương):
--   UPDATE store_job_postings SET salary_min = 0 WHERE salary_min IS NULL;
--   UPDATE store_job_postings SET salary_max = 0 WHERE salary_max IS NULL;
--   ALTER TABLE store_job_postings ALTER COLUMN salary_min SET NOT NULL;
--   ALTER TABLE store_job_postings ALTER COLUMN salary_max SET NOT NULL;
--   ALTER TABLE store_job_postings DROP COLUMN IF EXISTS certificates;
-- Đặt lại NOT NULL khi còn hàng lương NULL sẽ lỗi, nên phải UPDATE trước.
-- =============================================

BEGIN;

ALTER TABLE store_job_postings
  ALTER COLUMN salary_min DROP NOT NULL,
  ALTER COLUMN salary_max DROP NOT NULL;

ALTER TABLE store_job_postings
  ADD COLUMN IF NOT EXISTS certificates varchar(500);

COMMIT;
