import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CommunityReportReason, REPORT_REASONS } from '../community-enums';

/** Báo cáo bài / bình luận / tài khoản. Lý do trong danh sách cố định + ghi chú ≤ 500. */
export class ReportDto {
  @IsIn(REPORT_REASONS)
  reason: CommunityReportReason;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
