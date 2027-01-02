import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityReaction } from '../community-enums';
import { CommunityPost } from './community-post.entity';

/** Cảm xúc bài viết: một hàng mỗi (post, account). PUT đổi loại, DELETE gỡ. */
@Entity('community_post_reactions')
@Index('uq_community_post_reactions', ['postId', 'accountId'], { unique: true })
@Index('ix_community_post_reactions_type', ['postId', 'type'])
export class CommunityPostReaction extends BaseEntity {
  @Column({ name: 'post_id', type: 'uuid' })
  postId: string;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  @Column({ type: 'varchar', length: 8 })
  type: CommunityReaction;
}
