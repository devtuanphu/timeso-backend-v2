import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/**
 * Góp ý / Hỗ trợ (POST /stores/feedbacks). Multipart form; attachments are the
 * `files` field handled by the interceptor, not validated here.
 *
 * The global ValidationPipe runs with `whitelist + forbidNonWhitelisted`
 * (main.ts), so EVERY field a client sends must be declared or the request is
 * rejected. timeso-staff sends `storeId`, `employeeProfileId`, `content`, and
 * `categories` (JSON string) — all kept acceptable here so staff is unaffected.
 */

/** Category codes accepted by both apps (owner FeedbackSubmitScreen + staff). */
export const FEEDBACK_CATEGORY_CODES = [
  // VỀ ỨNG DỤNG
  'ui',
  'system',
  'feature',
  'new-feature',
  'automation',
  // THỰC TẾ VẬN HÀNH
  'hr',
  'sales',
  'inventory',
  'report',
  'reward',
] as const;

/**
 * categories arrives as a JSON string ('["ui","hr"]'), a repeated multipart
 * field (string[]), or a single bare string. Normalise to string[] before the
 * array validators run. Mirrors parseJsonArray in store-document.dto.ts.
 */
/** Treat an empty string as "absent" so staff's `storeId: ''` is still accepted. */
const emptyToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const parseCategories = ({ value }: { value: unknown }) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [value];
    }
  }
  return [value];
};

export class CreateFeedbackDto {
  @ApiPropertyOptional({ description: 'Cửa hàng liên quan (nếu có)' })
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  storeId?: string;

  @ApiPropertyOptional({ description: 'Hồ sơ nhân viên (staff gửi)' })
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  employeeProfileId?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Mã nhóm vấn đề; JSON string hoặc field lặp lại',
  })
  @IsOptional()
  @Transform(parseCategories)
  @IsArray()
  @ArrayMaxSize(FEEDBACK_CATEGORY_CODES.length)
  @IsIn(FEEDBACK_CATEGORY_CODES as unknown as string[], { each: true })
  categories?: string[];

  @ApiPropertyOptional({ description: 'Nội dung mô tả', maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  content?: string;
}
