import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import {
  CommunityReportReason,
  CommunityReportStatus,
  CommunityReportTargetType,
} from '../community-enums';

/**
 * Báo cáo nội dung / tài khoản. Một báo cáo MỞ mỗi (reporter, target_type,
 * target_id). `targetAccountId` chụp tác giả / tài khoản bị báo cáo tại thời
 * điểm báo cáo (để admin ban đúng người kể cả khi nội dung bị xoá sau đó). Các
 * endpoint tạo/ xử lý báo cáo thuộc run sau; bảng tồn tại từ run này.
 */
@Entity('community_reports')
@Index('ux_community_reports_open', ['reporterId', 'targetType', 'targetId'], {
  unique: true,
  where: `"status" = 'open'`,
})
@Index('ix_community_reports_status', ['status', 'createdAt'])
@Index('ix_community_reports_target', ['targetType', 'targetId'])
export class CommunityReport extends BaseEntity {
  @Column({ name: 'reporter_id', type: 'uuid' })
  reporterId: string;

  @Column({ name: 'target_type', type: 'varchar', length: 8 })
  targetType: CommunityReportTargetType;

  @Column({ name: 'target_id', type: 'uuid' })
  targetId: string;

  @Column({ name: 'target_account_id', type: 'uuid', nullable: true })
  targetAccountId: string | null;

  @Column({ type: 'varchar', length: 16 })
  reason: CommunityReportReason;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ type: 'varchar', length: 16, default: 'open' })
  status: CommunityReportStatus;

  @Column({ name: 'resolved_by', type: 'uuid', nullable: true })
  resolvedBy: string | null;

  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;

  @Column({ name: 'admin_note', type: 'varchar', length: 500, nullable: true })
  adminNote: string | null;
}
