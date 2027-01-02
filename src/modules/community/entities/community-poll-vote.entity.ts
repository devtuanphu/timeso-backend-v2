import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityPost } from './community-post.entity';
import { CommunityPollOption } from './community-poll-option.entity';

/**
 * Phiếu bầu poll. Một phiếu mỗi (post, account) — bầu đơn chọn; đổi phương án là
 * upsert trên UNIQUE (post_id, account_id); huỷ là xoá cứng.
 */
@Entity('community_poll_votes')
@Index('uq_community_poll_votes', ['postId', 'accountId'], { unique: true })
@Index('ix_community_poll_votes_option', ['optionId'])
export class CommunityPollVote extends BaseEntity {
  @Column({ name: 'post_id', type: 'uuid' })
  postId: string;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost;

  @Column({ name: 'option_id', type: 'uuid' })
  optionId: string;

  @ManyToOne(() => CommunityPollOption, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'option_id' })
  option: CommunityPollOption;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;
}
