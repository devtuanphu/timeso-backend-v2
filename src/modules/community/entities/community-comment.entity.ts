import { Column, Entity, Generated, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { CommunityModerationStatus } from '../community-enums';
import { CommunityPost } from './community-post.entity';

/**
 * Bình luận hai cấp: top-level (`parentId` NULL) + phản hồi. Trả lời một phản
 * hồi vẫn gắn vào cùng top-level và ghi `replyToAccountId`. `seq` cho con trỏ
 * keyset (top-level mới nhất trước, phản hồi cũ nhất trước).
 */
@Entity('community_comments')
@Index('ux_community_comments_client', ['authorId', 'clientCommentId'], {
  unique: true,
  where: `"client_comment_id" IS NOT NULL`,
})
@Index('ux_community_comments_pin', ['postId'], {
  unique: true,
  where: `"pinned" AND "parent_id" IS NULL AND "deleted_at" IS NULL`,
})
@Index('ix_community_comments_top', ['postId', 'seq'], {
  where: `"parent_id" IS NULL AND "deleted_at" IS NULL`,
})
@Index('ix_community_comments_replies', ['parentId', 'seq'], {
  where: `"parent_id" IS NOT NULL AND "deleted_at" IS NULL`,
})
export class CommunityComment extends BaseEntity {
  @Column({ type: 'bigint', insert: false, update: false })
  @Generated('increment')
  seq: string;

  @Column({ name: 'post_id', type: 'uuid' })
  postId: string;

  @ManyToOne(() => CommunityPost, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'post_id' })
  post: CommunityPost;

  @Column({ name: 'parent_id', type: 'uuid', nullable: true })
  parentId: string | null;

  @ManyToOne(() => CommunityComment, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'parent_id' })
  parent: CommunityComment | null;

  @Column({ name: 'author_id', type: 'uuid' })
  authorId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'author_id' })
  author: Account;

  @Column({ name: 'reply_to_account_id', type: 'uuid', nullable: true })
  replyToAccountId: string | null;

  @Column({ type: 'text' })
  content: string;

  @Column({ type: 'boolean', default: false })
  pinned: boolean;

  @Column({
    name: 'moderation_status',
    type: 'varchar',
    length: 16,
    default: 'visible',
  })
  moderationStatus: CommunityModerationStatus;

  @Column({ name: 'client_comment_id', type: 'uuid', nullable: true })
  clientCommentId: string | null;
}
