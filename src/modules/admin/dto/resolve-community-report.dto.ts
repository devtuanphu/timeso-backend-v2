import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const COMMUNITY_RESOLVE_ACTIONS = [
  'dismiss',
  'remove_content',
  'ban_account',
] as const;

export type CommunityResolveAction = (typeof COMMUNITY_RESOLVE_ACTIONS)[number];

/** Xử lý báo cáo: bỏ qua / gỡ nội dung / cấm tài khoản + ghi chú tuỳ chọn. */
export class ResolveCommunityReportDto {
  @IsIn(COMMUNITY_RESOLVE_ACTIONS)
  action: CommunityResolveAction;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
