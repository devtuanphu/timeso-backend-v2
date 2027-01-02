/**
 * Các tập giá trị cố định của Cộng đồng. Bản sao byte-identical của phần
 * enumerations trong contract.md; hai app giữ cùng danh sách trong
 * src/shared/community/. Server chỉ lưu/kiểm theo KHOÁ (key), không lưu nhãn.
 */

export const AUDIENCES = ['public', 'followers', 'private'] as const;
export type CommunityAudience = (typeof AUDIENCES)[number];

export const REACTION_TYPES = [
  'like',
  'heart',
  'care',
  'haha',
  'wow',
  'sad',
  'angry',
] as const;
export type CommunityReaction = (typeof REACTION_TYPES)[number];

export const MODERATION_STATUSES = ['visible', 'removed'] as const;
export type CommunityModerationStatus = (typeof MODERATION_STATUSES)[number];

export const POST_KINDS = ['post', 'poll', 'share'] as const;
export type CommunityPostKind = (typeof POST_KINDS)[number];

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'hate',
  'nudity',
  'violence',
  'scam',
  'false_info',
  'other',
] as const;
export type CommunityReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_TARGET_TYPES = ['post', 'comment', 'account'] as const;
export type CommunityReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_STATUSES = [
  'open',
  'dismissed',
  'content_removed',
  'account_banned',
] as const;
export type CommunityReportStatus = (typeof REPORT_STATUSES)[number];

/** Cảm xúc/Hoạt động: key → emoji + nhãn tiếng Việt (20 mục). */
export const FEELINGS: Record<string, { emoji: string; label: string }> = {
  happy: { emoji: '😊', label: 'Hạnh phúc' },
  loved: { emoji: '🥰', label: 'Được yêu thương' },
  excited: { emoji: '🤩', label: 'Phấn khích' },
  grateful: { emoji: '🙏', label: 'Biết ơn' },
  blessed: { emoji: '😇', label: 'Mãn nguyện' },
  sad: { emoji: '😢', label: 'Buồn' },
  tired: { emoji: '😪', label: 'Mệt mỏi' },
  angry: { emoji: '😡', label: 'Tức giận' },
  bored: { emoji: '😑', label: 'Chán' },
  sick: { emoji: '🤒', label: 'Không khỏe' },
  celebrating: { emoji: '🎉', label: 'Đang ăn mừng' },
  relaxed: { emoji: '😌', label: 'Thư giãn' },
  in_love: { emoji: '❤️', label: 'Đang yêu' },
  emotional: { emoji: '🥹', label: 'Xúc động' },
  cool: { emoji: '😎', label: 'Ngầu' },
  thoughtful: { emoji: '🤔', label: 'Đang suy nghĩ' },
  sleepy: { emoji: '🥱', label: 'Buồn ngủ' },
  hungry: { emoji: '😋', label: 'Đang đói' },
  motivated: { emoji: '💪', label: 'Đầy động lực' },
  proud: { emoji: '😁', label: 'Tự hào' },
};
export const FEELING_KEYS = Object.keys(FEELINGS);

/** Màu nền cho bài chỉ-chữ: key → hex (không có key 'none'). */
export const BACKGROUND_KEYS = [
  'blue',
  'teal',
  'green',
  'purple',
  'pink',
  'orange',
  'red',
  'dark',
  'sunset',
] as const;
export type CommunityBackgroundKey = (typeof BACKGROUND_KEYS)[number];

/** metadata.kind của thông báo cộng đồng. */
export const NOTIFICATION_KINDS = [
  'community_reaction_post',
  'community_comment_post',
  'community_reply_comment',
  'community_reaction_comment',
  'community_follow',
  'community_tagged',
  'community_share',
  'community_new_post',
  'community_subscribed_comment',
] as const;
export type CommunityNotificationKind = (typeof NOTIFICATION_KINDS)[number];

export function isAudience(x: unknown): x is CommunityAudience {
  return typeof x === 'string' && (AUDIENCES as readonly string[]).includes(x);
}

export function isReaction(x: unknown): x is CommunityReaction {
  return (
    typeof x === 'string' && (REACTION_TYPES as readonly string[]).includes(x)
  );
}

export function isFeeling(x: unknown): x is string {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(FEELINGS, x);
}

export function isBackgroundKey(x: unknown): x is CommunityBackgroundKey {
  return (
    typeof x === 'string' && (BACKGROUND_KEYS as readonly string[]).includes(x)
  );
}

export function isReportReason(x: unknown): x is CommunityReportReason {
  return (
    typeof x === 'string' && (REPORT_REASONS as readonly string[]).includes(x)
  );
}

/**
 * Thứ tự ưu tiên cố định của reaction, dùng để phá hoà khi đếm topTypes:
 * count desc, hoà thì theo thứ tự này.
 */
export const REACTION_ORDER: Record<CommunityReaction, number> =
  REACTION_TYPES.reduce(
    (acc, type, index) => {
      acc[type] = index;
      return acc;
    },
    {} as Record<CommunityReaction, number>,
  );
