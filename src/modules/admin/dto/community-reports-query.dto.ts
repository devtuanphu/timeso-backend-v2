import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const COMMUNITY_REPORT_STATUSES = [
  'open',
  'dismissed',
  'content_removed',
  'account_banned',
] as const;

/** Danh sách báo cáo cộng đồng: lọc trạng thái + phân trang offset (limit ≤ 50). */
export class CommunityReportsQueryDto {
  @IsOptional()
  @IsIn(COMMUNITY_REPORT_STATUSES)
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 20;
}
