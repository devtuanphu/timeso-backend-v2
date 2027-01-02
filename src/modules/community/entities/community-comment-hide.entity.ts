import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityComment } from './community-comment.entity';

/** Ẩn bình luận theo người xem ("Ẩn bình luận"). Hàng join — xoá cứng. */
@Entity('community_comment_hides')
@Index('uq_community_comment_hides', ['accountId', 'commentId'], {
  unique: true,
})
export class CommunityCommentHide extends BaseEntity {
  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  @Column({ name: 'comment_id', type: 'uuid' })
  commentId: string;

  @ManyToOne(() => CommunityComment, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'comment_id' })
  comment: CommunityComment;
}
