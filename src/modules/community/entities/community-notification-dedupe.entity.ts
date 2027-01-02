import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';

/**
 * Chống trùng thông báo: mỗi (recipient, kind, actor, target) phát tối đa một
 * lần nên bật/tắt một reaction không spam. Các endpoint ghi bảng này thuộc run
 * notification sau; bảng tồn tại từ run này.
 */
@Entity('community_notification_dedupe')
@Index(
  'uq_community_notification_dedupe',
  ['recipientId', 'kind', 'actorId', 'targetId'],
  { unique: true },
)
export class CommunityNotificationDedupe extends BaseEntity {
  @Column({ name: 'recipient_id', type: 'uuid' })
  recipientId: string;

  @Column({ type: 'varchar', length: 40 })
  kind: string;

  @Column({ name: 'actor_id', type: 'uuid' })
  actorId: string;

  @Column({ name: 'target_id', type: 'uuid' })
  targetId: string;
}
