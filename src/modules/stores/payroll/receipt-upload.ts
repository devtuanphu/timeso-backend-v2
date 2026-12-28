import { BadRequestException } from '@nestjs/common';
import { memoryStorage } from 'multer';

/**
 * Ảnh biên lai chuyển khoản lương: chủ cửa hàng tải lên sau khi chuyển tiền.
 * Giống ảnh chat (chat-image-upload.ts): giữ trong bộ nhớ, chỉ ghi ra đĩa SAU
 * khi đã kiểm quyền chủ và nhận ra đúng là ảnh, và nằm trong `./uploads-private/`
 * (git-ignored, KHÔNG phục vụ tĩnh). Đọc lại chỉ qua route có xác thực + chỉ chủ
 * `GET /stores/employees/payment-histories/:id/receipt`.
 *
 * Biên lai là dữ liệu nhạy cảm (có thể lộ số tài khoản, số dư): không bao giờ
 * ghi tên tệp / nội dung ra log, và URL trả về khoá theo id bản ghi (không lộ
 * tên tệp trên đĩa).
 */
export const RECEIPT_DIR = './uploads-private/salary-receipts';

/** Giới hạn kích thước ảnh biên lai. */
export const RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

/** Multipart field mang ảnh biên lai. */
export const RECEIPT_FIELD = 'file';

/** Tên tệp do route biên lai tạo ra (uuid + đuôi ảnh). Chặn path traversal. */
export const RECEIPT_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export const isSafeReceiptFilename = (value: unknown): value is string =>
  typeof value === 'string' && RECEIPT_FILE_PATTERN.test(value);

export const receiptContentType = (
  fileName: string,
): 'image/jpeg' | 'image/png' | 'image/webp' => {
  if (fileName.endsWith('.png')) return 'image/png';
  if (fileName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
};

/**
 * Đường dẫn API đọc lại biên lai của một bản ghi thanh toán. Khoá theo id bản
 * ghi (không theo tên tệp): client dựng URL bằng resolveMediaUrl(BASE_URL +
 * path) với BASE_URL KHÔNG kèm `/api`, nên phải có tiền tố `/api`.
 */
export const receiptUrl = (historyId: string): string =>
  `/api/stores/employees/payment-histories/${historyId}/receipt`;

export const receiptImageInvalid = () =>
  new BadRequestException({
    statusCode: 400,
    code: 'RECEIPT_IMAGE_INVALID',
    message: 'Ảnh biên lai phải là JPG, PNG hoặc WEBP, tối đa 10 MB.',
  });

export const receiptImageCorrupt = () =>
  new BadRequestException({
    statusCode: 400,
    code: 'RECEIPT_IMAGE_CORRUPT',
    message: 'Ảnh biên lai bị hỏng, hãy chọn ảnh khác.',
  });

/**
 * Multer riêng cho biên lai: bộ nhớ, 10 MB, một tệp. Lọc mimetype chỉ là cổng
 * đầu (client tự khai); nội dung được xác nhận lại bằng magic bytes
 * (detectImageExtension) trước khi ghi.
 */
export const receiptMulterConfig = {
  storage: memoryStorage(),
  limits: {
    fileSize: RECEIPT_MAX_BYTES,
    files: 1,
    parts: 4,
    fieldSize: 64 * 1024,
  },
  fileFilter: (
    _req: unknown,
    file: { mimetype: string },
    callback: (error: Error | null, accept: boolean) => void,
  ) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      return callback(receiptImageInvalid(), false);
    }
    callback(null, true);
  },
};
