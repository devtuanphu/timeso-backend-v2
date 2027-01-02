import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityNotificationService } from './community-notification.service';
import { CommunityReaction } from './community-enums';
import { mapTopTypes } from './community-visibility';
import { CommunityReactionSummary } from './community-types';

/**
 * Cảm xúc bài / bình luận. Idempotent upsert trên UNIQUE (target, account): PUT
 * = INSERT ... ON CONFLICT DO UPDATE SET type (đổi loại nguyên tử); DELETE = xoá
 * nếu có. Tổng hợp đọc SAU khi ghi, từ chính các hàng ràng buộc → không trôi.
 */
@Injectable()
export class CommunityReactionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authorization: CommunityAuthorizationService,
    private readonly notifications: CommunityNotificationService,
  ) {}

  async setPostReaction(
    viewerId: string,
    postId: string,
    type: CommunityReaction,
  ): Promise<{ reactions: CommunityReactionSummary }> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    await this.dataSource.query(
      `INSERT INTO community_post_reactions
         (id, created_at, updated_at, post_id, account_id, type)
       VALUES (gen_random_uuid(), now(), now(), $1, $2, $3)
       ON CONFLICT (post_id, account_id)
       DO UPDATE SET type = EXCLUDED.type, updated_at = now()`,
      [postId, viewerId, type],
    );
    // Phát thông báo khi THÊM reaction (dedupe chống spam bật/tắt).
    void this.notifications.onPostReaction(viewerId, post);
    return { reactions: await this.postReactionSummary(postId, viewerId) };
  }

  async removePostReaction(
    viewerId: string,
    postId: string,
  ): Promise<{ reactions: CommunityReactionSummary }> {
    await this.authorization.assertNotBanned(viewerId);
    await this.authorization.assertVisiblePost(viewerId, postId);
    await this.dataSource.query(
      `DELETE FROM community_post_reactions
       WHERE post_id = $1 AND account_id = $2`,
      [postId, viewerId],
    );
    return { reactions: await this.postReactionSummary(postId, viewerId) };
  }

  async setCommentReaction(
    viewerId: string,
    commentId: string,
    type: CommunityReaction,
  ): Promise<{ reactions: CommunityReactionSummary }> {
    await this.authorization.assertNotBanned(viewerId);
    const { comment } = await this.authorization.assertVisibleComment(
      viewerId,
      commentId,
    );
    await this.dataSource.query(
      `INSERT INTO community_comment_reactions
         (id, created_at, updated_at, comment_id, account_id, type)
       VALUES (gen_random_uuid(), now(), now(), $1, $2, $3)
       ON CONFLICT (comment_id, account_id)
       DO UPDATE SET type = EXCLUDED.type, updated_at = now()`,
      [commentId, viewerId, type],
    );
    void this.notifications.onCommentReaction(viewerId, comment);
    return { reactions: await this.commentReactionSummary(commentId, viewerId) };
  }

  async removeCommentReaction(
    viewerId: string,
    commentId: string,
  ): Promise<{ reactions: CommunityReactionSummary }> {
    await this.authorization.assertNotBanned(viewerId);
    await this.authorization.assertVisibleComment(viewerId, commentId);
    await this.dataSource.query(
      `DELETE FROM community_comment_reactions
       WHERE comment_id = $1 AND account_id = $2`,
      [commentId, viewerId],
    );
    return { reactions: await this.commentReactionSummary(commentId, viewerId) };
  }

  private async postReactionSummary(
    postId: string,
    viewerId: string,
  ): Promise<CommunityReactionSummary> {
    return this.summary(
      'community_post_reactions',
      'post_id',
      postId,
      viewerId,
    );
  }

  private async commentReactionSummary(
    commentId: string,
    viewerId: string,
  ): Promise<CommunityReactionSummary> {
    return this.summary(
      'community_comment_reactions',
      'comment_id',
      commentId,
      viewerId,
    );
  }

  private async summary(
    table: string,
    column: string,
    targetId: string,
    viewerId: string,
  ): Promise<CommunityReactionSummary> {
    const grouped: { type: string; count: number }[] = await this.dataSource.query(
      `SELECT type, count(*)::int AS count FROM ${table}
       WHERE ${column} = $1 GROUP BY type`,
      [targetId],
    );
    const viewerRows: { type: CommunityReaction }[] = await this.dataSource.query(
      `SELECT type FROM ${table} WHERE ${column} = $1 AND account_id = $2`,
      [targetId, viewerId],
    );
    return {
      total: grouped.reduce((sum, r) => sum + Number(r.count), 0),
      topTypes: mapTopTypes(grouped),
      viewerReaction: viewerRows[0]?.type ?? null,
    };
  }
}
