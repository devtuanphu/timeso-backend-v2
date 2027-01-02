import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityReportReason } from './community-enums';
import { communityAccountNotFound, communityValidation } from './community-errors';
import { ReportDto } from './dto/report.dto';

/**
 * Báo cáo bài / bình luận / tài khoản (contract "Reports", spec D14). Một báo
 * cáo MỞ mỗi (reporter, target) nhờ partial unique index; trùng → { reported:
 * true } không tạo hàng thứ hai (bắt 23505 NGOÀI transaction). Báo cáo bài/bình
 * luận cũng ẩn nội dung đó cho người báo trong cùng transaction.
 */
@Injectable()
export class CommunityReportService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authorization: CommunityAuthorizationService,
  ) {}

  async reportPost(
    viewerId: string,
    postId: string,
    dto: ReportDto,
  ): Promise<{ reported: true }> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.insertReport(
          manager,
          viewerId,
          'post',
          postId,
          post.authorId,
          dto,
        );
        await this.hidePost(manager, viewerId, postId);
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      await this.hidePost(this.dataSource.manager, viewerId, postId);
    }
    return { reported: true };
  }

  async reportComment(
    viewerId: string,
    commentId: string,
    dto: ReportDto,
  ): Promise<{ reported: true }> {
    await this.authorization.assertNotBanned(viewerId);
    const { comment } = await this.authorization.assertVisibleComment(
      viewerId,
      commentId,
    );
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.insertReport(
          manager,
          viewerId,
          'comment',
          commentId,
          comment.authorId,
          dto,
        );
        await this.hideComment(manager, viewerId, commentId);
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      await this.hideComment(this.dataSource.manager, viewerId, commentId);
    }
    return { reported: true };
  }

  async reportAccount(
    viewerId: string,
    accountId: string,
    dto: ReportDto,
  ): Promise<{ reported: true }> {
    if (accountId === viewerId) {
      throw communityValidation('Không thể báo cáo chính mình.');
    }
    await this.authorization.assertNotBanned(viewerId);
    const ok = await this.authorization.isAccountInteractable(
      viewerId,
      accountId,
    );
    if (!ok) throw communityAccountNotFound();
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.insertReport(
          manager,
          viewerId,
          'account',
          accountId,
          accountId,
          dto,
        );
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
    }
    return { reported: true };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private insertReport(
    manager: EntityManager,
    reporterId: string,
    targetType: 'post' | 'comment' | 'account',
    targetId: string,
    targetAccountId: string | null,
    dto: ReportDto,
  ): Promise<unknown> {
    return manager.query(
      `INSERT INTO community_reports
         (id, created_at, updated_at, reporter_id, target_type, target_id,
          target_account_id, reason, note, status)
       VALUES (gen_random_uuid(), now(), now(), $1, $2, $3, $4, $5, $6, 'open')`,
      [
        reporterId,
        targetType,
        targetId,
        targetAccountId,
        dto.reason as CommunityReportReason,
        dto.note ?? null,
      ],
    );
  }

  private hidePost(
    manager: EntityManager,
    accountId: string,
    postId: string,
  ): Promise<unknown> {
    return manager.query(
      `INSERT INTO community_post_hides
         (id, created_at, updated_at, account_id, post_id)
       VALUES (gen_random_uuid(), now(), now(), $1, $2)
       ON CONFLICT (account_id, post_id) DO NOTHING`,
      [accountId, postId],
    );
  }

  private hideComment(
    manager: EntityManager,
    accountId: string,
    commentId: string,
  ): Promise<unknown> {
    return manager.query(
      `INSERT INTO community_comment_hides
         (id, created_at, updated_at, account_id, comment_id)
       VALUES (gen_random_uuid(), now(), now(), $1, $2)
       ON CONFLICT (account_id, comment_id) DO NOTHING`,
      [accountId, commentId],
    );
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error as QueryFailedError & { driverError?: { code?: string } })
        .driverError?.code === '23505'
    );
  }
}
