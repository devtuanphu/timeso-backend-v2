import { Column, Entity, Generated, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';

/**
 * Chặn (một chiều lưu, hiệu lực hai chiều khi tra). `seq` cho con trỏ danh sách
 * đã chặn. Hàng join — xoá cứng.
 */
@Entity('community_blocks')
@Index('uq_community_blocks', ['blockerId', 'blockedId'], { unique: true })
@Index('ix_community_blocks_blocked', ['blockedId', 'blockerId'])
export class CommunityBlock extends BaseEntity {
  @Column({ type: 'bigint', insert: false, update: false })
  @Generated('increment')
  seq: string;

  @Column({ name: 'blocker_id', type: 'uuid' })
  blockerId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'blocker_id' })
  blocker: Account;

  @Column({ name: 'blocked_id', type: 'uuid' })
  blockedId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'blocked_id' })
  blocked: Account;
}
