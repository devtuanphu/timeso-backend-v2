import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';

/**
 * Theo dõi. `notifyNewPosts` (chuông hồ sơ) mặc định FALSE: theo dõi không bật
 * thông báo bài mới cho tới khi người dùng bật chuông. Hàng join — xoá cứng.
 */
@Entity('community_follows')
@Index('uq_community_follows', ['followerId', 'followingId'], { unique: true })
@Index('ix_community_follows_following', ['followingId'])
export class CommunityFollow extends BaseEntity {
  @Column({ name: 'follower_id', type: 'uuid' })
  followerId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'follower_id' })
  follower: Account;

  @Column({ name: 'following_id', type: 'uuid' })
  followingId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'following_id' })
  following: Account;

  @Column({ name: 'notify_new_posts', type: 'boolean', default: false })
  notifyNewPosts: boolean;
}
