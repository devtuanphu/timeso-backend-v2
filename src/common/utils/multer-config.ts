import { BadRequestException } from '@nestjs/common';
import { memoryStorage, diskStorage } from 'multer';
import { mkdirSync } from 'fs';
import { extname } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { CONTRACT_FILE_TYPES, CONTRACT_UPLOAD_DIR } from './contract-file';

export const multerConfig = {
  storage: diskStorage({
    destination: './uploads',
    filename: (req, file, callback) => {
      const uniqueSuffix = uuidv4();
      callback(null, `${uniqueSuffix}${extname(file.originalname)}`);
    },
  }),
  limits: {
    fieldSize: 100 * 1024 * 1024,
    fileSize: 100 * 1024 * 1024,
    parts: 100,
  },
  fileFilter: (req, file, callback) => {
    if (!file.originalname.match(/\.(jpg|jpeg|png|gif|pdf|doc|docx)$/)) {
      return callback(
        new Error('Only image and document files are allowed!'),
        false,
      );
    }
    callback(null, true);
  },
};

/**
 * Tệp đính kèm của nội quy / tài liệu. Đuôi tệp không phân biệt hoa thường (máy
 * ảnh và iOS hay đặt .PDF, .JPG) và báo 400 thay vì lỗi 500 của multerConfig.
 */
export const storeDocumentMulterConfig = {
  storage: multerConfig.storage,
  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 10,
    parts: 40,
  },
  fileFilter: (req, file, callback) => {
    if (!/\.(pdf|doc|docx|jpg|jpeg|png)$/i.test(file.originalname)) {
      return callback(
        new BadRequestException('Chỉ đính kèm được tệp PDF, Word hoặc ảnh'),
        false,
      );
    }
    callback(null, true);
  },
};

/**
 * Identity documents (CCCD/ID scans) are sensitive personal data and must not
 * land in `./uploads`, which `ServeStaticModule` publishes at `/uploads` with
 * no authentication. They go to a sibling directory that is not served
 * statically and are read back through an authenticated, ownership-checked
 * route instead.
 */
export const IDENTITY_UPLOAD_DIR = './uploads-private/identity';

export const identityMulterConfig = {
  storage: diskStorage({
    destination: (req, file, callback) => {
      mkdirSync(IDENTITY_UPLOAD_DIR, { recursive: true });
      callback(null, IDENTITY_UPLOAD_DIR);
    },
    filename: (req, file, callback) => {
      callback(null, `${uuidv4()}${extname(file.originalname)}`);
    },
  }),
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 2,
    parts: 20,
  },
  fileFilter: (req, file, callback) => {
    if (!['image/jpeg', 'image/png'].includes(file.mimetype)) {
      return callback(
        new Error('Only JPEG and PNG images are allowed!'),
        false,
      );
    }
    callback(null, true);
  },
};

export const IDENTITY_IMAGE_ROUTE_PREFIX = '/api/accounts/identity/image/';

/** URL under which an identity image stored in IDENTITY_UPLOAD_DIR is served. */
export const identityImageUrl = (filename: string): string =>
  `${IDENTITY_IMAGE_ROUTE_PREFIX}${filename}`;

/**
 * For multipart forms that mix ordinary uploads (avatar, contract) with
 * identity scans. Identity fields are written to IDENTITY_UPLOAD_DIR and must
 * be JPEG/PNG; every other field keeps the public `./uploads` behaviour of
 * `multerConfig`.
 */
export const mixedIdentityMulterConfig = (identityFields: readonly string[]) => ({
  storage: diskStorage({
    destination: (req, file, callback) => {
      if (identityFields.includes(file.fieldname)) {
        mkdirSync(IDENTITY_UPLOAD_DIR, { recursive: true });
        return callback(null, IDENTITY_UPLOAD_DIR);
      }
      callback(null, './uploads');
    },
    filename: (req, file, callback) => {
      callback(null, `${uuidv4()}${extname(file.originalname)}`);
    },
  }),
  limits: multerConfig.limits,
  fileFilter: (req, file, callback) => {
    if (identityFields.includes(file.fieldname)) {
      if (!['image/jpeg', 'image/png'].includes(file.mimetype)) {
        return callback(new Error('Only JPEG and PNG images are allowed!'), false);
      }
      return callback(null, true);
    }
    return multerConfig.fileFilter(req, file, callback);
  },
});

/**
 * Hỗ trợ (feedback) attachments. Images/video the owner or staff attaches to a
 * support ticket. Kept in the PUBLIC `./uploads` dir (served at `/uploads` with
 * no auth, same as today) so that timeso-staff and older owner builds keep
 * rendering them with a plain URL — see the residual-risk note in the plan.
 *
 * Unlike the generic `multerConfig` this one is strict about type and size:
 * only JPEG/PNG/MP4 (checked by BOTH mimetype and extension), ≤5MB each, ≤6
 * files, and returns a 400 (BadRequestException) instead of multer's raw 500.
 * Filenames are random uuids so an uploaded name cannot collide or traverse.
 */
const FEEDBACK_ALLOWED_MIME = ['image/jpeg', 'image/png', 'video/mp4'];
const FEEDBACK_ALLOWED_EXT = /\.(jpe?g|png|mp4)$/i;
export const FEEDBACK_MAX_FILES = 6;
export const FEEDBACK_MAX_FILE_SIZE = 5 * 1024 * 1024;

export const feedbackMulterConfig = {
  storage: diskStorage({
    destination: './uploads',
    filename: (req, file, callback) => {
      callback(null, `${uuidv4()}${extname(file.originalname).toLowerCase()}`);
    },
  }),
  limits: {
    fileSize: FEEDBACK_MAX_FILE_SIZE,
    files: FEEDBACK_MAX_FILES,
    parts: 20,
  },
  fileFilter: (req, file, callback) => {
    const mimeOk = FEEDBACK_ALLOWED_MIME.includes(file.mimetype);
    const extOk = FEEDBACK_ALLOWED_EXT.test(file.originalname);
    if (!mimeOk || !extOk) {
      return callback(
        new BadRequestException(
          'Chỉ đính kèm được ảnh JPEG/PNG hoặc video MP4',
        ),
        false,
      );
    }
    callback(null, true);
  },
};

/**
 * Ảnh tin tuyển dụng (D3). Owner-only upload; ảnh được lưu công khai trong
 * `./uploads` (phục vụ ở `/uploads`, không auth, giống feedback) nên app staff/
 * owner render bằng URL thường. Nghiêm ngặt: chỉ JPEG/PNG (kiểm cả mimetype và
 * đuôi tệp), ≤5MB/tệp, ≤5 tệp, trả 400 (BadRequestException) thay vì lỗi 500 của
 * multer. Tên tệp là uuid ngẫu nhiên nên không thể đụng độ hay vượt thư mục.
 */
const JOB_POSTING_IMAGE_ALLOWED_MIME = ['image/jpeg', 'image/png'];
const JOB_POSTING_IMAGE_ALLOWED_EXT = /\.(jpe?g|png)$/i;
export const JOB_POSTING_IMAGE_MAX_FILES = 5;
export const JOB_POSTING_IMAGE_MAX_FILE_SIZE = 5 * 1024 * 1024;

export const jobPostingImageMulterConfig = {
  storage: diskStorage({
    destination: './uploads',
    filename: (req, file, callback) => {
      callback(null, `${uuidv4()}${extname(file.originalname).toLowerCase()}`);
    },
  }),
  limits: {
    fileSize: JOB_POSTING_IMAGE_MAX_FILE_SIZE,
    files: JOB_POSTING_IMAGE_MAX_FILES,
    parts: 10,
  },
  fileFilter: (req, file, callback) => {
    const mimeOk = JOB_POSTING_IMAGE_ALLOWED_MIME.includes(file.mimetype);
    const extOk = JOB_POSTING_IMAGE_ALLOWED_EXT.test(file.originalname);
    if (!mimeOk || !extOk) {
      return callback(
        new BadRequestException('Chỉ tải được ảnh JPEG hoặc PNG'),
        false,
      );
    }
    callback(null, true);
  },
};

export const attendanceMulterConfig = {
  storage: memoryStorage(),
  limits: {
    fileSize: 1024 * 1024,
    files: 1,
    parts: 8,
  },
  fileFilter: (req, file, callback) => {
    if (!['image/jpeg', 'image/png'].includes(file.mimetype)) {
      return callback(
        new Error('Only JPEG and PNG images are allowed!'),
        false,
      );
    }
    callback(null, true);
  },
};

export const imageFileFilter = (req, file, callback) => {
  if (!file.originalname.match(/\.(jpg|jpeg|png|gif)$/)) {
    return callback(new Error('Only image files are allowed!'), false);
  }
  callback(null, true);
};

export const storage = diskStorage({
  destination: './uploads',
  filename: (req, file, callback) => {
    const name = uuidv4();
    const extension = extname(file.originalname);
    callback(null, `${name}${extension}`);
  },
});

export const contractFileMulterConfig = {
  storage: diskStorage({
    destination: (req, file, callback) => {
      mkdirSync(CONTRACT_UPLOAD_DIR, { recursive: true });
      callback(null, CONTRACT_UPLOAD_DIR);
    },
    filename: (req, file, callback) => {
      callback(null, `${uuidv4()}${extname(file.originalname).toLowerCase()}`);
    },
  }),
  limits: {
    fileSize: 20 * 1024 * 1024,
    files: 1,
    parts: 5,
  },
  fileFilter: (req, file, callback) => {
    const allowed =
      CONTRACT_FILE_TYPES[extname(file.originalname).toLowerCase()];
    if (!allowed?.includes(file.mimetype)) {
      return callback(
        new BadRequestException(
          'File hợp đồng phải là PDF, DOC, DOCX, JPG hoặc PNG',
        ),
        false,
      );
    }
    callback(null, true);
  },
};
