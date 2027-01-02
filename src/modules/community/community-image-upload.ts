import { memoryStorage } from 'multer';
import { communityImageInvalid } from './community-errors';

/**
 * Ảnh bài cộng đồng. Giống ảnh chat: giữ trong bộ nhớ, chỉ ghi ra đĩa SAU khi
 * nhận ra đúng là ảnh (magic bytes) và đã xoá metadata (EXIF/GPS). Nằm trong
 * `./uploads-private/` (git-ignored, KHÔNG phục vụ tĩnh) và chỉ đọc lại qua
 * route có xác thực GET /community/media/:mediaId với kiểm hiển thị.
 */
export const COMMUNITY_IMAGE_DIR = './uploads-private/community-images';

/** Giới hạn kích thước mỗi ảnh. */
export const COMMUNITY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Multipart field mang ảnh. */
export const COMMUNITY_IMAGE_FIELD = 'file';

/** Tên tệp do server tạo (uuid + đuôi ảnh). Chặn path traversal. */
export const COMMUNITY_IMAGE_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export const isSafeCommunityImageFilename = (value: unknown): value is string =>
  typeof value === 'string' && COMMUNITY_IMAGE_FILE_PATTERN.test(value);

export const communityImageContentType = (
  fileName: string,
): 'image/jpeg' | 'image/png' | 'image/webp' => {
  if (fileName.endsWith('.png')) return 'image/png';
  if (fileName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
};

/**
 * Đường dẫn API của ảnh. Có tiền tố `/api` (global prefix) vì client dựng URL
 * bằng BASE_URL (không kèm `/api`) + path.
 */
export const communityImageUrl = (mediaId: string): string =>
  `/api/community/media/${mediaId}`;

/**
 * Multer riêng cho ảnh cộng đồng: bộ nhớ, 10 MB, một tệp. Có thêm field text
 * width/height (gợi ý bố cục do client khai). Lọc mimetype chỉ là cổng đầu;
 * nội dung được xác nhận lại bằng magic bytes trước khi ghi.
 */
export const communityImageMulterConfig = {
  storage: memoryStorage(),
  limits: {
    fileSize: COMMUNITY_IMAGE_MAX_BYTES,
    files: 1,
    // width + height + headroom.
    fields: 8,
    fieldSize: 1024,
    parts: 12,
  },
  fileFilter: (
    _req: unknown,
    file: { mimetype: string },
    callback: (error: Error | null, accept: boolean) => void,
  ) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      return callback(communityImageInvalid(), false);
    }
    callback(null, true);
  },
};
