-- =============================================
-- Migration: tin tuyển dụng thật ("store_job_postings")
-- =============================================
-- CHẠY TRƯỚC KHI DEPLOY CODE.
--
-- Entity `JobPosting` tạo bảng store_job_postings; entity `JobApplication` thêm
-- hai cột posting_id / posting_title. Bản build mới sẽ lỗi khi đọc/ghi nếu bảng
-- hoặc cột chưa tồn tại. Bản build cũ bỏ qua bảng/cột thừa, nên chạy trước là
-- an toàn.
--
-- KHÔNG dùng pg enum cho status: thêm một giá trị enum phải ALTER TYPE (không
-- chạy được trong transaction, là bẫy thứ tự deploy — xem header của
-- migration_add_job_applications.sql). Dùng varchar + CHECK thay thế.
--
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, và
-- các ràng buộc bọc trong DO $$ IF NOT EXISTS (pg_constraint) $$. Chạy lại lần
-- hai không lỗi. Lưu ý: CREATE TABLE IF NOT EXISTS chỉ làm cho lần chạy thứ hai
-- không lỗi, KHÔNG đồng bộ một bảng đã tồn tại nhưng khác cấu trúc — kiểm tra
-- bằng các truy vấn ở cuối file.
--
-- position_id / department_id KHÔNG có khoá ngoại (snapshot, giống
-- applied_position_id của đơn ứng tuyển): đổi tên / xoá cứng một vị trí không
-- được viết lại một tin đã đăng.
-- =============================================

BEGIN;

-- 1. Bảng tin tuyển dụng.
CREATE TABLE IF NOT EXISTS store_job_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  store_id uuid NOT NULL,
  -- Chủ tạo tin, chỉ để đối soát (audit). Quyền luôn tính theo
  -- stores.owner_account_id hiện tại, không bao giờ theo cột này.
  created_by_id uuid NOT NULL,

  title varchar(200) NOT NULL,
  -- Snapshot vị trí / bộ phận (không FK).
  position_id uuid NOT NULL,
  position_name varchar(120) NOT NULL,
  department_id uuid,
  department_name varchar(80),

  quantity integer NOT NULL,
  job_type varchar(20) NOT NULL,
  salary_method varchar(20) NOT NULL,
  salary_min bigint NOT NULL,
  salary_max bigint NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  work_schedule jsonb,
  description text NOT NULL,
  min_education varchar(40),
  min_experience smallint,

  status varchar(16) NOT NULL DEFAULT 'DRAFT',
  -- Đặt lần đầu tiên tin chuyển sang PUBLISHED, sau đó giữ nguyên.
  published_at timestamptz,

  CONSTRAINT chk_job_postings_status
    CHECK (status IN ('DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED')),
  -- Xoá cửa hàng thì xoá luôn tin của nó.
  CONSTRAINT fk_job_postings_store
    FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  CONSTRAINT fk_job_postings_creator
    FOREIGN KEY (created_by_id) REFERENCES accounts(id) ON DELETE CASCADE
);

-- 2. Chỉ mục phần (partial), chỉ trên hàng còn sống.
CREATE INDEX IF NOT EXISTS idx_job_postings_store_status
  ON store_job_postings (store_id, status)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_job_postings_store_open
  ON store_job_postings (store_id)
  WHERE status = 'PUBLISHED' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_job_postings_creator
  ON store_job_postings (created_by_id)
  WHERE deleted_at IS NULL;

-- 3. Hai cột liên kết đơn ứng tuyển với tin (nullable: đơn cấp cửa hàng và đơn
--    của bản build cũ không có).
ALTER TABLE store_job_applications
  ADD COLUMN IF NOT EXISTS posting_id uuid,
  ADD COLUMN IF NOT EXISTS posting_title varchar(200);

-- 4. Khoá ngoại posting_id → store_job_postings, ON DELETE SET NULL: xoá cứng
--    một tin thì bỏ liên kết nhưng giữ đơn và snapshot posting_title. Bọc để
--    chạy lại không lỗi.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_job_applications_posting'
  ) THEN
    ALTER TABLE store_job_applications
      ADD CONSTRAINT fk_job_applications_posting
      FOREIGN KEY (posting_id) REFERENCES store_job_postings(id)
      ON DELETE SET NULL;
  END IF;
END
$$;

-- 5. Đếm ứng viên theo tin (thẻ của chủ): chỉ hàng gắn với một tin còn sống.
CREATE INDEX IF NOT EXISTS idx_job_applications_posting
  ON store_job_applications (posting_id)
  WHERE posting_id IS NOT NULL AND deleted_at IS NULL;

COMMIT;

-- =============================================
-- Kiểm tra
-- =============================================
-- Cột của store_job_postings:
-- SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
--   FROM information_schema.columns
--  WHERE table_name = 'store_job_postings'
--  ORDER BY ordinal_position;
--
-- Chỉ mục:
-- SELECT indexname FROM pg_indexes WHERE tablename = 'store_job_postings';
-- SELECT indexname FROM pg_indexes WHERE tablename = 'store_job_applications'
--   AND indexname = 'idx_job_applications_posting';
--
-- Hai cột mới trên đơn (mong đợi uuid + varchar(200), đều YES):
-- SELECT column_name, data_type, character_maximum_length, is_nullable
--   FROM information_schema.columns
--  WHERE table_name = 'store_job_applications'
--    AND column_name IN ('posting_id', 'posting_title')
--  ORDER BY column_name;

-- =============================================
-- Rollback (chỉ sau khi đã rollback code)
-- =============================================
-- BEGIN;
-- ALTER TABLE store_job_applications
--   DROP CONSTRAINT IF EXISTS fk_job_applications_posting;
-- DROP INDEX IF EXISTS idx_job_applications_posting;
-- ALTER TABLE store_job_applications
--   DROP COLUMN IF EXISTS posting_id,
--   DROP COLUMN IF EXISTS posting_title;
-- DROP TABLE IF EXISTS store_job_postings;
-- COMMIT;
