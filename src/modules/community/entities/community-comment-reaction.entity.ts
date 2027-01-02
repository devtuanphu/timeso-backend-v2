import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityReaction } from '../community-enums';
import { CommunityComment } from './community-comment.entity';

/** Cảm xúc bình luận: một hàng mỗi (comment, account). */
@Entity('community_comment_reactions')
@Index('uq_community_comment_reactions', ['commentId', 'accountId'], {
  unique: true,
})
@Index('ix_community_comment_reactions_type', ['commentId', 'type'])
export class CommunityCommentReaction extends BaseEntity {
  @Column({ name: 'comment_id', type: 'uuid' })
  commentId: string;

  @ManyToOne(() => CommunityComment, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'comment_id' })
  comment: CommunityComment;

  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  @Column({ type: 'varchar', length: 8 })
  type: CommunityReaction;
}
