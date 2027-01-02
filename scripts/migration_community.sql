-- =============================================
-- Migration: Cộng đồng ("community") — toàn bộ lược đồ
-- =============================================
-- CHẠY TRƯỚC KHI DEPLOY CODE.
--
-- Các entity dưới src/modules/community tạo các bảng community_*. Bản build mới
-- sẽ lỗi khi đọc/ghi nếu bảng chưa tồn tại; bản build cũ bỏ qua bảng thừa, nên
-- chạy trước là an toàn (rollout thuần cộng thêm — không sửa bảng nào đang có).
--
-- KHÔNG dùng pg enum cho bất kỳ cột trạng thái nào: thêm một giá trị enum phải
-- ALTER TYPE (không chạy được trong transaction, là bẫy thứ tự deploy — xem
-- header của migration_add_job_applications.sql). Dùng varchar + CHECK thay thế.
--
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS. Chạy lại lần hai không lỗi. Lưu
-- ý: CREATE TABLE IF NOT EXISTS chỉ làm cho lần chạy thứ hai không lỗi, KHÔNG
-- đồng bộ một bảng đã tồn tại nhưng khác cấu trúc — kiểm tra bằng các truy vấn ở
-- cuối file.
--
-- Mọi *_id tới accounts là ON DELETE CASCADE (xoá tài khoản thì xoá dấu vết cộng
-- đồng của họ). Hàng toggle/join (reaction, vote, follow, block, hide, subscribe,
-- view, tag) XOÁ CỨNG; chỉ post/comment/media/ban mới có deleted_at (xoá mềm).
-- =============================================

BEGIN;

-- 1. Bài viết. seq bigserial UNIQUE phục vụ con trỏ keyset (created_at không đủ
--    độ phân giải để tránh nhảy hàng). kind giữ 'share' nhận ra được cả sau khi
--    bài gốc bị xoá cứng và shared_post_id trở thành NULL (render stub).
CREATE TABLE IF NOT EXISTS community_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  seq bigserial NOT NULL,
  author_id uuid NOT NULL,
  kind varchar(8) NOT NULL DEFAULT 'post',
  content text NOT NULL DEFAULT '',
  audience varchar(16) NOT NULL,
  feeling varchar(32),
  place_name varchar(120),
  background_key varchar(16),
  shared_post_id uuid,
  moderation_status varchar(16) NOT NULL DEFAULT 'visible',
  author_hidden boolean NOT NULL DEFAULT false,
  comments_disabled boolean NOT NULL DEFAULT false,
  notifications_muted boolean NOT NULL DEFAULT false,
  client_post_id uuid,

  CONSTRAINT uq_community_posts_seq UNIQUE (seq),
  CONSTRAINT chk_community_posts_kind
    CHECK (kind IN ('post', 'poll', 'share')),
  CONSTRAINT chk_community_posts_content
    CHECK (char_length(content) <= 5000),
  CONSTRAINT chk_community_posts_audience
    CHECK (audience IN ('public', 'followers', 'private')),
  CONSTRAINT chk_community_posts_moderation
    CHECK (moderation_status IN ('visible', 'removed')),
  CONSTRAINT fk_community_posts_author
    FOREIGN KEY (author_id) REFERENCES accounts(id) ON DELETE CASCADE,
  -- Xoá cứng bài gốc chỉ gỡ liên kết của share; share vẫn sống (kind='share').
  CONSTRAINT fk_community_posts_shared
    FOREIGN KEY (shared_post_id) REFERENCES community_posts(id) ON DELETE SET NULL
);

-- Chống trùng clientPostId mỗi tác giả (idempotency tạo bài / chia sẻ).
CREATE UNIQUE INDEX IF NOT EXISTS ux_community_posts_client
  ON community_posts (author_id, client_post_id)
  WHERE client_post_id IS NOT NULL;
-- Feed toàn cục quét lùi theo seq bằng chính chỉ mục của uq_community_posts_seq
-- (không tạo thêm chỉ mục thứ hai trên cùng cột).
-- Trang hồ sơ: bài của một tác giả, mới nhất trước, chỉ hàng sống.
CREATE INDEX IF NOT EXISTS ix_community_posts_author_seq
  ON community_posts (author_id, seq DESC)
  WHERE deleted_at IS NULL;
-- Đếm lượt chia sẻ của một bài gốc.
CREATE INDEX IF NOT EXISTS ix_community_posts_shared
  ON community_posts (shared_post_id)
  WHERE shared_post_id IS NOT NULL AND deleted_at IS NULL;

-- 2. Ảnh của bài. post_id NULL = ảnh đã tải lên nhưng chưa đính vào bài nào.
--    width/height là gợi ý bố cục do client khai (server không có thư viện ảnh);
--    luôn kiểm phạm vi, không bao giờ tin cho mục đích an ninh.
CREATE TABLE IF NOT EXISTS community_post_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid,
  uploader_id uuid NOT NULL,
  file_name varchar(64) NOT NULL,
  width int NOT NULL,
  height int NOT NULL,
  size_bytes int NOT NULL,
  position smallint NOT NULL DEFAULT 0,

  CONSTRAINT uq_community_post_media_file UNIQUE (file_name),
  CONSTRAINT chk_community_post_media_width CHECK (width BETWEEN 1 AND 20000),
  CONSTRAINT chk_community_post_media_height CHECK (height BETWEEN 1 AND 20000),
  CONSTRAINT fk_community_post_media_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_media_uploader
    FOREIGN KEY (uploader_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_post_media_post
  ON community_post_media (post_id, position)
  WHERE post_id IS NOT NULL;
-- Dọn / đếm ảnh mồ côi của một người tải lên (A5).
CREATE INDEX IF NOT EXISTS ix_community_post_media_pending
  ON community_post_media (uploader_id, created_at)
  WHERE post_id IS NULL;

-- 3. Gắn thẻ tài khoản trong bài.
CREATE TABLE IF NOT EXISTS community_post_tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid NOT NULL,
  account_id uuid NOT NULL,

  CONSTRAINT uq_community_post_tags UNIQUE (post_id, account_id),
  CONSTRAINT fk_community_post_tags_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_tags_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_post_tags_account
  ON community_post_tags (account_id);

-- 4. Phương án thăm dò ý kiến (poll).
CREATE TABLE IF NOT EXISTS community_poll_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid NOT NULL,
  text varchar(80) NOT NULL,
  position smallint NOT NULL,

  CONSTRAINT uq_community_poll_options UNIQUE (post_id, position),
  CONSTRAINT fk_community_poll_options_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

-- 5. Phiếu bầu poll. Một phiếu mỗi (post, account) — bầu đơn chọn, đổi/huỷ được.
CREATE TABLE IF NOT EXISTS community_poll_votes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid NOT NULL,
  option_id uuid NOT NULL,
  account_id uuid NOT NULL,

  CONSTRAINT uq_community_poll_votes UNIQUE (post_id, account_id),
  CONSTRAINT fk_community_poll_votes_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_poll_votes_option
    FOREIGN KEY (option_id) REFERENCES community_poll_options(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_poll_votes_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_poll_votes_option
  ON community_poll_votes (option_id);

-- 6. Bình luận. Hai cấp: top-level (parent_id NULL) + phản hồi. seq cho con trỏ.
CREATE TABLE IF NOT EXISTS community_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  seq bigserial NOT NULL,
  post_id uuid NOT NULL,
  parent_id uuid,
  author_id uuid NOT NULL,
  reply_to_account_id uuid,
  content text NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  moderation_status varchar(16) NOT NULL DEFAULT 'visible',
  client_comment_id uuid,

  CONSTRAINT uq_community_comments_seq UNIQUE (seq),
  CONSTRAINT chk_community_comments_content
    CHECK (char_length(content) BETWEEN 1 AND 2000),
  CONSTRAINT chk_community_comments_moderation
    CHECK (moderation_status IN ('visible', 'removed')),
  CONSTRAINT fk_community_comments_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_comments_parent
    FOREIGN KEY (parent_id) REFERENCES community_comments(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_comments_author
    FOREIGN KEY (author_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_comments_reply_to
    FOREIGN KEY (reply_to_account_id) REFERENCES accounts(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_community_comments_client
  ON community_comments (author_id, client_comment_id)
  WHERE client_comment_id IS NOT NULL;
-- Tối đa một bình luận ghim mỗi bài (top-level, còn sống).
CREATE UNIQUE INDEX IF NOT EXISTS ux_community_comments_pin
  ON community_comments (post_id)
  WHERE pinned AND parent_id IS NULL AND deleted_at IS NULL;
-- Luồng top-level: mới nhất trước.
CREATE INDEX IF NOT EXISTS ix_community_comments_top
  ON community_comments (post_id, seq DESC)
  WHERE parent_id IS NULL AND deleted_at IS NULL;
-- Phản hồi: cũ nhất trước.
CREATE INDEX IF NOT EXISTS ix_community_comments_replies
  ON community_comments (parent_id, seq)
  WHERE parent_id IS NOT NULL AND deleted_at IS NULL;

-- 7. Cảm xúc bài viết (một hàng mỗi (post, account); PUT đổi loại, DELETE gỡ).
CREATE TABLE IF NOT EXISTS community_post_reactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid NOT NULL,
  account_id uuid NOT NULL,
  type varchar(8) NOT NULL,

  CONSTRAINT uq_community_post_reactions UNIQUE (post_id, account_id),
  CONSTRAINT chk_community_post_reactions_type
    CHECK (type IN ('like', 'heart', 'care', 'haha', 'wow', 'sad', 'angry')),
  CONSTRAINT fk_community_post_reactions_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_reactions_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_post_reactions_type
  ON community_post_reactions (post_id, type);

-- 8. Cảm xúc bình luận.
CREATE TABLE IF NOT EXISTS community_comment_reactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  comment_id uuid NOT NULL,
  account_id uuid NOT NULL,
  type varchar(8) NOT NULL,

  CONSTRAINT uq_community_comment_reactions UNIQUE (comment_id, account_id),
  CONSTRAINT chk_community_comment_reactions_type
    CHECK (type IN ('like', 'heart', 'care', 'haha', 'wow', 'sad', 'angry')),
  CONSTRAINT fk_community_comment_reactions_comment
    FOREIGN KEY (comment_id) REFERENCES community_comments(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_comment_reactions_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_comment_reactions_type
  ON community_comment_reactions (comment_id, type);

-- 9. Theo dõi. notify_new_posts (chuông) mặc định FALSE (A7).
CREATE TABLE IF NOT EXISTS community_follows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  follower_id uuid NOT NULL,
  following_id uuid NOT NULL,
  notify_new_posts boolean NOT NULL DEFAULT false,

  CONSTRAINT uq_community_follows UNIQUE (follower_id, following_id),
  CONSTRAINT chk_community_follows_self CHECK (follower_id <> following_id),
  CONSTRAINT fk_community_follows_follower
    FOREIGN KEY (follower_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_follows_following
    FOREIGN KEY (following_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_follows_following
  ON community_follows (following_id);

-- 10. Chặn (hai chiều). seq cho con trỏ danh sách đã chặn.
CREATE TABLE IF NOT EXISTS community_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  seq bigserial NOT NULL,
  blocker_id uuid NOT NULL,
  blocked_id uuid NOT NULL,

  CONSTRAINT uq_community_blocks_seq UNIQUE (seq),
  CONSTRAINT uq_community_blocks UNIQUE (blocker_id, blocked_id),
  CONSTRAINT chk_community_blocks_self CHECK (blocker_id <> blocked_id),
  CONSTRAINT fk_community_blocks_blocker
    FOREIGN KEY (blocker_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_blocks_blocked
    FOREIGN KEY (blocked_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_blocks_blocked
  ON community_blocks (blocked_id, blocker_id);

-- 11. Ẩn bài theo người xem (per-viewer).
CREATE TABLE IF NOT EXISTS community_post_hides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  account_id uuid NOT NULL,
  post_id uuid NOT NULL,

  CONSTRAINT uq_community_post_hides UNIQUE (account_id, post_id),
  CONSTRAINT fk_community_post_hides_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_hides_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

-- 12. Ẩn bình luận theo người xem.
CREATE TABLE IF NOT EXISTS community_comment_hides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  account_id uuid NOT NULL,
  comment_id uuid NOT NULL,

  CONSTRAINT uq_community_comment_hides UNIQUE (account_id, comment_id),
  CONSTRAINT fk_community_comment_hides_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_comment_hides_comment
    FOREIGN KEY (comment_id) REFERENCES community_comments(id) ON DELETE CASCADE
);

-- 13. Theo dõi bình luận của một bài (subscribe).
CREATE TABLE IF NOT EXISTS community_post_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  account_id uuid NOT NULL,
  post_id uuid NOT NULL,

  CONSTRAINT uq_community_post_subscriptions UNIQUE (account_id, post_id),
  CONSTRAINT fk_community_post_subscriptions_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_subscriptions_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_community_post_subscriptions_post
  ON community_post_subscriptions (post_id);

-- 14. Lượt xem (một hàng mỗi (post, account)).
CREATE TABLE IF NOT EXISTS community_post_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  post_id uuid NOT NULL,
  account_id uuid NOT NULL,

  CONSTRAINT uq_community_post_views UNIQUE (post_id, account_id),
  CONSTRAINT fk_community_post_views_post
    FOREIGN KEY (post_id) REFERENCES community_posts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_post_views_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

-- 15. Báo cáo. Một báo cáo mở mỗi (reporter, target_type, target_id).
CREATE TABLE IF NOT EXISTS community_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  reporter_id uuid NOT NULL,
  target_type varchar(8) NOT NULL,
  target_id uuid NOT NULL,
  target_account_id uuid,
  reason varchar(16) NOT NULL,
  note varchar(500),
  status varchar(16) NOT NULL DEFAULT 'open',
  resolved_by uuid,
  resolved_at timestamptz,
  admin_note varchar(500),

  CONSTRAINT chk_community_reports_target_type
    CHECK (target_type IN ('post', 'comment', 'account')),
  CONSTRAINT chk_community_reports_reason
    CHECK (reason IN ('spam', 'harassment', 'hate', 'nudity',
                      'violence', 'scam', 'false_info', 'other')),
  CONSTRAINT chk_community_reports_status
    CHECK (status IN ('open', 'dismissed', 'content_removed', 'account_banned')),
  CONSTRAINT fk_community_reports_reporter
    FOREIGN KEY (reporter_id) REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_community_reports_open
  ON community_reports (reporter_id, target_type, target_id)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS ix_community_reports_status
  ON community_reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_community_reports_target
  ON community_reports (target_type, target_id);

-- 16. Cấm tài khoản (ban). Gỡ ban = xoá mềm (deleted_at).
CREATE TABLE IF NOT EXISTS community_bans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  account_id uuid NOT NULL,
  reason varchar(500),
  banned_by uuid,

  CONSTRAINT fk_community_bans_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

-- Tối đa một ban còn hiệu lực mỗi tài khoản.
CREATE UNIQUE INDEX IF NOT EXISTS ux_community_bans_active
  ON community_bans (account_id)
  WHERE deleted_at IS NULL;

-- 17. Hạn mức đăng bài theo ngày (VN). PK (account_id, vn_date), không id/mốc thời gian.
--     Hạn mức là MỘT câu lệnh nguyên tử trong transaction tạo bài:
--       INSERT ... VALUES (:a, :d, 1)
--       ON CONFLICT (account_id, vn_date)
--       DO UPDATE SET count = community_post_daily_counts.count + 1
--       RETURNING count;
--     count > CAP (50) → ném 429 (transaction cuộn lại phần tăng). Khoá hàng
--     tuần tự hoá các lượt tạo đồng thời, sống qua restart.
CREATE TABLE IF NOT EXISTS community_post_daily_counts (
  account_id uuid NOT NULL,
  vn_date date NOT NULL,
  count int NOT NULL DEFAULT 0,

  CONSTRAINT pk_community_post_daily_counts PRIMARY KEY (account_id, vn_date),
  CONSTRAINT fk_community_post_daily_counts_account
    FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
);

-- 18. Chống trùng thông báo: (recipient, kind, actor, target) tối đa một lần.
CREATE TABLE IF NOT EXISTS community_notification_dedupe (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,

  recipient_id uuid NOT NULL,
  kind varchar(40) NOT NULL,
  actor_id uuid NOT NULL,
  target_id uuid NOT NULL,

  CONSTRAINT uq_community_notification_dedupe
    UNIQUE (recipient_id, kind, actor_id, target_id),
  CONSTRAINT fk_community_notification_dedupe_recipient
    FOREIGN KEY (recipient_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_community_notification_dedupe_actor
    FOREIGN KEY (actor_id) REFERENCES accounts(id) ON DELETE CASCADE
);

COMMIT;

-- =============================================
-- Kiểm tra
-- =============================================
-- Danh sách bảng cộng đồng (mong đợi 18):
-- SELECT table_name FROM information_schema.tables
--  WHERE table_schema = 'public' AND table_name LIKE 'community_%'
--  ORDER BY table_name;
--
-- Cột của community_posts:
-- SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
--   FROM information_schema.columns
--  WHERE table_name = 'community_posts'
--  ORDER BY ordinal_position;
--
-- CHECK constraints:
-- SELECT conname, pg_get_constraintdef(oid)
--   FROM pg_constraint
--  WHERE conrelid::regclass::text LIKE 'community_%' AND contype = 'c'
--  ORDER BY conname;
--
-- Chỉ mục:
-- SELECT tablename, indexname FROM pg_indexes
--  WHERE tablename LIKE 'community_%' ORDER BY tablename, indexname;
--
-- Sanity số hàng (mong đợi 0 trên DB mới):
-- SELECT
--   (SELECT count(*) FROM community_posts) AS posts,
--   (SELECT count(*) FROM community_comments) AS comments,
--   (SELECT count(*) FROM community_post_reactions) AS post_reactions;

-- =============================================
-- Rollback (chỉ sau khi đã rollback code) — thứ tự ngược phụ thuộc
-- =============================================
-- BEGIN;
-- DROP TABLE IF EXISTS community_notification_dedupe CASCADE;
-- DROP TABLE IF EXISTS community_post_daily_counts CASCADE;
-- DROP TABLE IF EXISTS community_bans CASCADE;
-- DROP TABLE IF EXISTS community_reports CASCADE;
-- DROP TABLE IF EXISTS community_post_views CASCADE;
-- DROP TABLE IF EXISTS community_post_subscriptions CASCADE;
-- DROP TABLE IF EXISTS community_comment_hides CASCADE;
-- DROP TABLE IF EXISTS community_post_hides CASCADE;
-- DROP TABLE IF EXISTS community_blocks CASCADE;
-- DROP TABLE IF EXISTS community_follows CASCADE;
-- DROP TABLE IF EXISTS community_comment_reactions CASCADE;
-- DROP TABLE IF EXISTS community_post_reactions CASCADE;
-- DROP TABLE IF EXISTS community_comments CASCADE;
-- DROP TABLE IF EXISTS community_poll_votes CASCADE;
-- DROP TABLE IF EXISTS community_poll_options CASCADE;
-- DROP TABLE IF EXISTS community_post_tags CASCADE;
-- DROP TABLE IF EXISTS community_post_media CASCADE;
-- DROP TABLE IF EXISTS community_posts CASCADE;
-- COMMIT;
