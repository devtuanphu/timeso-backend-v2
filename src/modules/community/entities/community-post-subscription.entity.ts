import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityPost } from './community-post.entity';

/** Theo dõi bình luận của một bài ("Nhận thông báo về bài viết này"). */
@Entity('community_post_subscriptions')
@Index('uq_community_post_subscriptions', ['accountId', 'postId'], {
  unique: true,
})
@Index('ix_community_post_subscriptions_post', ['postId'])
export class CommunityPostSubscription extends BaseEntity {
  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  @Column({ name: 'post_id', type: 'uuid' })
  postId: string;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost;
}
