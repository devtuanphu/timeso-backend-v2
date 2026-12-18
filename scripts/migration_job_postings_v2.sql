-- =============================================
-- Migration: Tuyển dụng v2 — trường mới cho tin tuyển dụng & đơn ứng tuyển
-- =============================================
-- CHẠY TRƯỚC KHI DEPLOY CODE.
--
-- Bổ sung các cột tuỳ chọn (nullable) cho `store_job_postings` (tuổi, giới tính,
-- ngành nghề, ảnh, câu hỏi riêng, lịch phỏng vấn) và cột `answers` cho
-- `store_job_applications`. Mọi thay đổi đều additive: bản build cũ bỏ qua cột
-- thừa, nên chạy trước là an toàn. ValidationPipe bật forbidNonWhitelisted →
-- backend phải deploy TRƯỚC app gửi trường mới.
--
-- Giờ phỏng vấn (interview_schedule) lưu dạng jsonb giờ VN, KHÔNG timestamptz:
-- đây là dữ liệu hiển thị, không phải mốc thời gian tuyệt đối.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS và ràng buộc bọc trong DO $$ IF NOT
-- EXISTS (pg_constraint) $$ — chạy lại lần hai không lỗi.
--
-- Lưu ý local docker PG (55433): bootstrap `synchronize` tạo được các CỘT nhưng
-- KHÔNG tạo CHECK chk_job_postings_age. Chạy file này lên 55433 trước khi test
-- để có đủ ràng buộc.
-- =============================================

BEGIN;

-- 1. Các cột mới trên tin tuyển dụng (tất cả nullable).
ALTER TABLE store_job_postings
  ADD COLUMN IF NOT EXISTS age_min smallint,
  ADD COLUMN IF NOT EXISTS age_max smallint,
  ADD COLUMN IF NOT EXISTS genders jsonb,
  ADD COLUMN IF NOT EXISTS industry varchar(40),
  ADD COLUMN IF NOT EXISTS images jsonb,
  ADD COLUMN IF NOT EXISTS custom_questions jsonb,
  ADD COLUMN IF NOT EXISTS interview_schedule jsonb;

-- 2. Ràng buộc cặp tuổi: hoặc cùng NULL ("Không yêu cầu"), hoặc cả hai trong
--    15..70 với min <= max. Service cũng kiểm (assertAgePair) nhưng CHECK là
--    lớp bảo vệ bền ở DB. Bọc để chạy lại không lỗi.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_job_postings_age'
  ) THEN
    ALTER TABLE store_job_postings
      ADD CONSTRAINT chk_job_postings_age CHECK (
        (age_min IS NULL AND age_max IS NULL)
        OR (
          age_min BETWEEN 15 AND 70
          AND age_max BETWEEN 15 AND 70
          AND age_min <= age_max
        )
      );
  END IF;
END
$$;

-- 3. Câu trả lời câu hỏi riêng theo đơn ứng tuyển (nullable: đơn cấp cửa hàng,
--    tin không có câu hỏi, và bản build staff cũ không gửi).
ALTER TABLE store_job_applications
  ADD COLUMN IF NOT EXISTS answers jsonb;

COMMIT;

-- =============================================
-- Kiểm tra
-- =============================================
-- Bảy cột mới trên tin (mong đợi đều YES nullable):
-- SELECT column_name, data_type, character_maximum_length, is_nullable
--   FROM information_schema.columns
--  WHERE table_name = 'store_job_postings'
--    AND column_name IN (
--      'age_min', 'age_max', 'genders', 'industry',
--      'images', 'custom_questions', 'interview_schedule'
--    )
--  ORDER BY column_name;
--
-- Ràng buộc tuổi:
-- SELECT conname FROM pg_constraint WHERE conname = 'chk_job_postings_age';
--
-- Cột answers trên đơn (mong đợi jsonb, YES):
-- SELECT column_name, data_type, is_nullable
--   FROM information_schema.columns
--  WHERE table_name = 'store_job_applications'
--    AND column_name = 'answers';

-- =============================================
-- Rollback (chỉ sau khi đã rollback code)
-- =============================================
-- BEGIN;
-- ALTER TABLE store_job_postings
--   DROP CONSTRAINT IF EXISTS chk_job_postings_age;
-- ALTER TABLE store_job_postings
--   DROP COLUMN IF EXISTS age_min,
--   DROP COLUMN IF EXISTS age_max,
--   DROP COLUMN IF EXISTS genders,
--   DROP COLUMN IF EXISTS industry,
--   DROP COLUMN IF EXISTS images,
--   DROP COLUMN IF EXISTS custom_questions,
--   DROP COLUMN IF EXISTS interview_schedule;
-- ALTER TABLE store_job_applications
--   DROP COLUMN IF EXISTS answers;
-- COMMIT;
