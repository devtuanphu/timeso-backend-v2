import { BadRequestException } from '@nestjs/common';
import { memoryStorage } from 'multer';

/**
 * Ảnh trong tin nhắn chat. Giống ảnh đại diện nhóm, giữ trong bộ nhớ và chỉ ghi
 * ra đĩa SAU khi đã kiểm quyền gửi và nhận ra đúng là ảnh. Nhưng KHÁC avatar
 * nhóm (công khai ở `/uploads`): ảnh chat là nội dung riêng của một nhóm, nên
 * nằm trong `./uploads-private/` (git-ignored, KHÔNG phục vụ tĩnh) và chỉ đọc
 * lại qua route có xác thực `GET /chat-groups/:id/images/:fileName`.
 */
export const CHAT_IMAGE_DIR = './uploads-private/chat-images';

/** Giới hạn kích thước ảnh chat. */
export const CHAT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Multipart field mang ảnh. */
export const CHAT_IMAGE_FIELD = 'file';

/** Nội dung mặc định khi gửi ảnh không kèm chú thích. */
export const CHAT_IMAGE_PLACEHOLDER = '[Hình ảnh]';

/** Tên tệp do route ảnh chat tạo ra (uuid + đuôi ảnh). Chặn path traversal. */
export const CHAT_IMAGE_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export const isSafeChatImageFilename = (value: unknown): value is string =>
  typeof value === 'string' && CHAT_IMAGE_FILE_PATTERN.test(value);

export const chatImageContentType = (
  fileName: string,
): 'image/jpeg' | 'image/png' | 'image/webp' => {
  if (fileName.endsWith('.png')) return 'image/png';
  if (fileName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
};

/**
 * Đường dẫn API của ảnh chat. Có tiền tố `/api` (global prefix của backend) vì
 * client dựng URL bằng resolveMediaUrl(BASE_URL + path) với BASE_URL KHÔNG kèm
 * `/api` — giống route selfie đơn ứng tuyển trả `/api/stores/...`.
 */
export const chatImageUrl = (groupId: string, fileName: string): string =>
  `/api/chat-groups/${groupId}/images/${fileName}`;

export const chatImageInvalid = () =>
  new BadRequestException({
    statusCode: 400,
    code: 'CHAT_IMAGE_INVALID',
    message: 'Ảnh phải là JPG, PNG hoặc WEBP, tối đa 10 MB.',
  });

export const chatImageCorrupt = () =>
  new BadRequestException({
    statusCode: 400,
    code: 'CHAT_IMAGE_CORRUPT',
    message: 'Ảnh bị hỏng, hãy chọn ảnh khác.',
  });

/**
 * Multer riêng cho ảnh chat: bộ nhớ, 10 MB, một tệp. Lọc mimetype chỉ là cổng
 * đầu (client tự khai), nội dung được xác nhận lại bằng magic bytes
 * (detectImageExtension) trước khi ghi.
 */
export const chatImageMulterConfig = {
  storage: memoryStorage(),
  limits: {
    fileSize: CHAT_IMAGE_MAX_BYTES,
    files: 1,
    // clientMessageId + content (caption ≤ 4000 ký tự) + headroom.
    fields: 10,
    fieldSize: 64 * 1024,
    parts: 15,
  },
  fileFilter: (
    _req: unknown,
    file: { mimetype: string },
    callback: (error: Error | null, accept: boolean) => void,
  ) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      return callback(chatImageInvalid(), false);
    }
    callback(null, true);
  },
};
