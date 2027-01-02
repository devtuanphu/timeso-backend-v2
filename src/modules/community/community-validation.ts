import {
  communityPollInvalid,
  communityPostEmpty,
  communityValidation,
} from './community-errors';
import { isBackgroundKey, isFeeling } from './community-enums';

export const MAX_CONTENT_LENGTH = 5000;
export const MAX_PLACE_NAME_LENGTH = 120;
export const MAX_MEDIA_PER_POST = 10;
export const MAX_TAGS_PER_POST = 10;
export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 6;
export const POLL_OPTION_MAX_LENGTH = 80;

export interface PostCompositionInput {
  content: string;
  mediaCount: number;
  hasPoll: boolean;
  backgroundKey?: string | null;
  feeling?: string | null;
  placeName?: string | null;
}

/**
 * Luật soạn bài (D21 + loại trừ lẫn nhau poll/nền/ảnh). Ném lỗi có kiểu:
 * - nội dung > 5000 → VALIDATION
 * - rỗng (không content, không ảnh, không poll) → POST_EMPTY
 * - poll kèm ảnh HOẶC nền → POLL_INVALID
 * - nền kèm ảnh → VALIDATION
 * - feeling / backgroundKey không thuộc danh sách → VALIDATION
 * - placeName quá dài → VALIDATION
 * (Bài chia sẻ dùng validateShareComposition riêng.)
 */
export function validatePostComposition(input: PostCompositionInput): void {
  const content = input.content ?? '';
  if (content.length > MAX_CONTENT_LENGTH) {
    throw communityValidation('Nội dung bài viết tối đa 5000 ký tự.');
  }

  const hasBackground =
    input.backgroundKey !== undefined && input.backgroundKey !== null;
  const hasImages = input.mediaCount > 0;

  if (hasImages && input.mediaCount > MAX_MEDIA_PER_POST) {
    throw communityValidation('Mỗi bài tối đa 10 ảnh.');
  }

  if (input.hasPoll && (hasImages || hasBackground)) {
    throw communityPollInvalid(
      'Bài thăm dò ý kiến không được kèm ảnh hoặc màu nền.',
    );
  }
  if (hasBackground && hasImages) {
    throw communityValidation('Bài có màu nền không được kèm ảnh.');
  }
  if (hasBackground && !isBackgroundKey(input.backgroundKey)) {
    throw communityValidation('Màu nền không hợp lệ.');
  }
  if (
    input.feeling !== undefined &&
    input.feeling !== null &&
    !isFeeling(input.feeling)
  ) {
    throw communityValidation('Cảm xúc không hợp lệ.');
  }
  if (
    input.placeName !== undefined &&
    input.placeName !== null &&
    input.placeName.length > MAX_PLACE_NAME_LENGTH
  ) {
    throw communityValidation('Vị trí tối đa 120 ký tự.');
  }

  const nonEmpty = content.trim().length > 0 || hasImages || input.hasPoll;
  if (!nonEmpty) {
    throw communityPostEmpty();
  }
}

/**
 * Chuẩn hoá + kiểm phương án poll: 2..6 phương án, mỗi phương án sau khi cắt
 * khoảng trắng dài 1..80. Trả lại mảng đã cắt (giữ thứ tự). Ném POLL_INVALID.
 */
export function validatePollOptions(options: unknown): string[] {
  if (!Array.isArray(options)) {
    throw communityPollInvalid('Thăm dò ý kiến phải có danh sách phương án.');
  }
  if (options.length < POLL_MIN_OPTIONS || options.length > POLL_MAX_OPTIONS) {
    throw communityPollInvalid('Thăm dò ý kiến cần 2 đến 6 phương án.');
  }
  const trimmed = options.map((opt) => {
    if (typeof opt !== 'string') {
      throw communityPollInvalid('Phương án không hợp lệ.');
    }
    const value = opt.trim();
    if (value.length < 1 || value.length > POLL_OPTION_MAX_LENGTH) {
      throw communityPollInvalid('Mỗi phương án dài 1 đến 80 ký tự.');
    }
    return value;
  });
  return trimmed;
}

/** Nội dung bài chia sẻ: caption tuỳ chọn ≤ 5000; không ảnh/poll/nền. */
export function validateShareComposition(content: string | undefined): void {
  if (typeof content === 'string' && content.length > MAX_CONTENT_LENGTH) {
    throw communityValidation('Nội dung chia sẻ tối đa 5000 ký tự.');
  }
}
