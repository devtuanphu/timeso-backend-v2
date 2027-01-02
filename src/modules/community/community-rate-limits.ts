/**
 * Hạn mức HTTP theo tài khoản của cộng đồng (plan F-rate-limit), cửa sổ trượt
 * trong bộ nhớ (chấp nhận được với một tiến trình pm2 duy nhất). Hạn mức đăng
 * bài theo ngày là DB-backed (community_post_daily_counts) nên sống qua restart.
 */
export const COMMUNITY_HTTP_LIMITS = {
  // feed / list / read-profile / comments / replies
  list: { max: 120, windowMs: 60_000 },
  // GET ảnh (một trang feed nạp nhiều ảnh) — A15
  media: { max: 600, windowMs: 60_000 },
  // reaction / vote / subscribe / hide toggles
  toggle: { max: 60, windowMs: 60_000 },
  // follow / block
  social: { max: 30, windowMs: 60_000 },
  // tạo bình luận
  comment: { max: 30, windowMs: 60_000 },
  // tải ảnh lên
  upload: { max: 30, windowMs: 60_000 },
  // tạo bài / chia sẻ (+ hạn mức ngày DB-backed)
  post: { max: 15, windowMs: 60_000 },
  // báo cáo
  report: { max: 10, windowMs: 60_000 },
  // impressions
  impressions: { max: 60, windowMs: 60_000 },
  // tìm kiếm
  search: { max: 60, windowMs: 60_000 },
} as const;

export type CommunityHttpRoute = keyof typeof COMMUNITY_HTTP_LIMITS;

/** Hạn mức số bài mỗi ngày (VN) mỗi tài khoản. */
export const COMMUNITY_DAILY_POST_CAP = 50;

/** Số ảnh mồ côi (chưa đính bài) tối đa mỗi tài khoản trước khi chặn upload (A5). */
export const COMMUNITY_MAX_PENDING_UPLOADS = 20;

/** Ảnh mồ côi quá hạn này (ms) được dọn cơ hội trước mỗi upload (A5). */
export const COMMUNITY_PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

// Hạn mức IP chỉ là lưới an toàn thô mức tiến trình; account quota là chính.
export const COMMUNITY_HTTP_IP_ACCOUNT_CAPACITY = 256;
