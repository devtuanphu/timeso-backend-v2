import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';

/**
 * Cấm tài khoản khỏi mọi thao tác GHI của cộng đồng (đọc vẫn được). Gỡ ban =
 * xoá mềm (deletedAt). Tối đa một ban còn hiệu lực mỗi tài khoản (partial
 * UNIQUE WHERE deleted_at IS NULL). Các endpoint tạo ban thuộc run admin sau;
 * CommunityModule chỉ ĐỌC bảng này để `assertNotBanned`.
 */
@Entity('community_bans')
@Index('ux_community_bans_active', ['accountId'], {
  unique: true,
  where: `"deleted_at" IS NULL`,
})
export class CommunityBan extends BaseEntity {
  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  @Column({ type: 'varchar', length: 500, nullable: true })
  reason: string | null;

  @Column({ name: 'banned_by', type: 'uuid', nullable: true })
  bannedBy: string | null;
}
