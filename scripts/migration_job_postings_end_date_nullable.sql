-- =============================================
-- Migration: Tin tuyển dụng — cho phép end_date NULL ("Đến khi tắt")
-- =============================================
-- CHẠY TRƯỚC KHI DEPLOY CODE.
--
-- Gỡ ràng buộc NOT NULL trên `store_job_postings.end_date` để một tin có thể
-- không có ngày kết thúc ("Đến khi tắt"): end_date = NULL nghĩa là tin không bao
-- giờ hết hạn theo ngày (chỉ chủ tin đóng/tạm dừng mới kết thúc).
--
-- Thay đổi này là additive & tương thích ngược: các hàng cũ vẫn có end_date, các
-- truy vấn staff lọc theo `(end_date IS NULL OR end_date >= :today)`. Bản build
-- backend MỚI chấp nhận end_date null; bản CŨ luôn gửi một ngày nên không bị ảnh
-- hưởng. Vì ValidationPipe bật forbidNonWhitelisted, backend phải deploy TRƯỚC
-- khi app gửi end_date null — nhưng migration này chỉ nới lỏng ràng buộc nên an
-- toàn chạy trước ở mọi thứ tự.
--
-- Idempotent: DROP NOT NULL chạy lại lần hai không lỗi (pg coi là no-op).
--
-- ROLLBACK (chỉ khi cần, và CHỈ sau khi đã lấp mọi NULL):
--   UPDATE store_job_postings SET end_date = '<ngày>' WHERE end_date IS NULL;
--   ALTER TABLE store_job_postings ALTER COLUMN end_date SET NOT NULL;
-- Đặt lại NOT NULL khi còn hàng end_date NULL sẽ lỗi, nên phải UPDATE trước.
-- =============================================

BEGIN;

ALTER TABLE store_job_postings
  ALTER COLUMN end_date DROP NOT NULL;

COMMIT;
