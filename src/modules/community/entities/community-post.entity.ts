import { Column, Entity, Generated, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import {
  CommunityAudience,
  CommunityModerationStatus,
  CommunityPostKind,
} from '../community-enums';

/**
 * Một bài viết cộng đồng. `seq` (bigserial) là khoá sắp xếp cho con trỏ keyset
 * (created_at không đủ độ phân giải để tránh nhảy hàng — xem plan F8); không bao
 * giờ do code gán. `kind='share'` nhận ra được cả sau khi bài gốc bị xoá cứng và
 * `shared_post_id` trở thành NULL (render stub "không khả dụng").
 *
 * Cột varchar + union TS (không pg enum) để không phải ALTER TYPE khi deploy.
 * Lược đồ chuẩn là scripts/migration_community.sql (chạy ở chế độ managed, không
 * synchronize).
 */
@Entity('community_posts')
@Index('ux_community_posts_client', ['authorId', 'clientPostId'], {
  unique: true,
  where: `"client_post_id" IS NOT NULL`,
})
@Index('ix_community_posts_author_seq', ['authorId', 'seq'], {
  where: `"deleted_at" IS NULL`,
})
@Index('ix_community_posts_shared', ['sharedPostId'], {
  where: `"shared_post_id" IS NOT NULL AND "deleted_at" IS NULL`,
})
export class CommunityPost extends BaseEntity {
  @Column({ type: 'bigint', insert: false, update: false })
  @Generated('increment')
  seq: string;

  @Column({ name: 'author_id', type: 'uuid' })
  authorId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'author_id' })
  author: Account;

  @Column({ type: 'varchar', length: 8, default: 'post' })
  kind: CommunityPostKind;

  @Column({ type: 'text', default: '' })
  content: string;

  @Column({ type: 'varchar', length: 16 })
  audience: CommunityAudience;

  @Column({ type: 'varchar', length: 32, nullable: true })
  feeling: string | null;

  @Column({ name: 'place_name', type: 'varchar', length: 120, nullable: true })
  placeName: string | null;

  @Column({ name: 'background_key', type: 'varchar', length: 16, nullable: true })
  backgroundKey: string | null;

  @Column({ name: 'shared_post_id', type: 'uuid', nullable: true })
  sharedPostId: string | null;

  @Column({
    name: 'moderation_status',
    type: 'varchar',
    length: 16,
    default: 'visible',
  })
  moderationStatus: CommunityModerationStatus;

  @Column({ name: 'author_hidden', type: 'boolean', default: false })
  authorHidden: boolean;

  @Column({ name: 'comments_disabled', type: 'boolean', default: false })
  commentsDisabled: boolean;

  @Column({ name: 'notifications_muted', type: 'boolean', default: false })
  notificationsMuted: boolean;

  @Column({ name: 'client_post_id', type: 'uuid', nullable: true })
  clientPostId: string | null;
}
