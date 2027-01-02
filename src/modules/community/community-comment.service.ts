import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  QueryFailedError,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityMapperService } from './community-mapper.service';
import { CommunityNotificationService } from './community-notification.service';
import { decodeCursor, encodeCursor } from './community-cursor';
import {
  communityCommentNotFound,
  communityCommentsDisabled,
  communityValidation,
} from './community-errors';
import { CommunityCommentDto, CommunityListPage } from './community-types';
import { CommunityComment } from './entities/community-comment.entity';
import { CommunityCommentHide } from './entities/community-comment-hide.entity';
import { CreateCommentDto } from './dto/create-comment.dto';

export interface CreateCommentResult {
  comment: CommunityCommentDto;
  httpStatus: 200 | 201;
}

@Injectable()
export class CommunityCommentService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityComment)
    private readonly commentRepo: Repository<CommunityComment>,
    private readonly authorization: CommunityAuthorizationService,
    private readonly mapper: CommunityMapperService,
    private readonly notifications: CommunityNotificationService,
  ) {}

  /** Bình luận top-level: ghim trước (chỉ trang đầu), rồi mới nhất trước. */
  async listComments(
    viewerId: string,
    postId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityCommentDto>> {
    await this.authorization.assertVisiblePost(viewerId, postId);
    const seq = decodeCursor(cursor);

    const pinned = await this.buildVisibleComments(viewerId)
      .andWhere('c.post_id = :postId', { postId })
      .andWhere('c.parent_id IS NULL')
      .andWhere('c.pinned = true')
      .getOne();

    const qb = this.buildVisibleComments(viewerId)
      .andWhere('c.post_id = :postId', { postId })
      .andWhere('c.parent_id IS NULL');
    if (pinned) qb.andWhere('c.id != :pinnedId', { pinnedId: pinned.id });
    if (seq) qb.andWhere('c.seq < :seq', { seq });
    qb.orderBy('c.seq', 'DESC').take(limit + 1);
    const rows = await qb.getMany();

    const hasMore = rows.length > limit;
    const streamed = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      hasMore && streamed.length > 0
        ? encodeCursor(streamed[streamed.length - 1].seq)
        : null;

    // Ghim chỉ đứng đầu TRANG ĐẦU (không có cursor).
    const ordered = !seq && pinned ? [pinned, ...streamed] : streamed;
    const items = await this.mapper.mapComments(ordered, viewerId);
    return { items, nextCursor };
  }

  /** Phản hồi của một bình luận top-level: cũ nhất trước. */
  async listReplies(
    viewerId: string,
    commentId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityCommentDto>> {
    await this.authorization.assertVisibleComment(viewerId, commentId);
    const seq = decodeCursor(cursor);
    const qb = this.buildVisibleComments(viewerId)
      .andWhere('c.parent_id = :commentId', { commentId });
    if (seq) qb.andWhere('c.seq > :seq', { seq });
    qb.orderBy('c.seq', 'ASC').take(limit + 1);
    const rows = await qb.getMany();

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      hasMore && page.length > 0
        ? encodeCursor(page[page.length - 1].seq)
        : null;
    const items = await this.mapper.mapComments(page, viewerId);
    return { items, nextCursor };
  }

  async createComment(
    viewerId: string,
    postId: string,
    dto: CreateCommentDto,
  ): Promise<CreateCommentResult> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    if (post.commentsDisabled && post.authorId !== viewerId) {
      throw communityCommentsDisabled();
    }

    // Giải cha top-level + người được trả lời (D6: trả lời một phản hồi vẫn gắn
    // vào cùng top-level).
    let parentId: string | null = null;
    let replyToAccountId: string | null = null;
    if (dto.parentId) {
      const parent = await this.commentRepo.findOne({
        where: { id: dto.parentId },
      });
      if (
        !parent ||
        parent.postId !== postId ||
        parent.moderationStatus !== 'visible'
      ) {
        throw communityCommentNotFound();
      }
      parentId = parent.parentId ?? parent.id;
      replyToAccountId = await this.resolveReplyTo(
        dto.replyToAccountId,
        parentId,
        parent.authorId,
      );
    }

    try {
      const result = await this.dataSource.transaction(async (manager) => {
        const existing = await this.findByClientId(
          manager,
          viewerId,
          dto.clientCommentId,
        );
        if (existing) return { comment: existing, created: false };

        const saved = await manager.getRepository(CommunityComment).save(
          manager.getRepository(CommunityComment).create({
            postId,
            parentId,
            authorId: viewerId,
            replyToAccountId,
            content: dto.content,
            clientCommentId: dto.clientCommentId,
          }),
        );
        const reloaded = await manager
          .getRepository(CommunityComment)
          .findOneOrFail({ where: { id: saved.id } });
        return { comment: reloaded, created: true };
      });
      const [mapped] = await this.mapper.mapComments(
        [result.comment],
        viewerId,
      );
      // Chỉ phát thông báo cho bình luận MỚI (replay không phát lại).
      if (result.created) {
        void this.notifications.onComment(viewerId, post, result.comment);
      }
      return { comment: mapped, httpStatus: result.created ? 201 : 200 };
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const existing = await this.findByClientId(
        this.dataSource.manager,
        viewerId,
        dto.clientCommentId,
      );
      if (!existing) throw error;
      const [mapped] = await this.mapper.mapComments([existing], viewerId);
      return { comment: mapped, httpStatus: 200 };
    }
  }

  /** Xoá mềm: tác giả bình luận HOẶC tác giả bài. */
  async deleteComment(
    viewerId: string,
    commentId: string,
  ): Promise<{ ok: true }> {
    await this.authorization.assertNotBanned(viewerId);
    const { comment, post } = await this.authorization.assertVisibleComment(
      viewerId,
      commentId,
    );
    if (comment.authorId !== viewerId && post.authorId !== viewerId) {
      throw communityCommentNotFound();
    }
    await this.commentRepo.softDelete(commentId);
    return { ok: true };
  }

  /** Ghim/bỏ ghim (chỉ tác giả bài, chỉ top-level, tối đa một ghim mỗi bài). */
  async setPin(
    viewerId: string,
    commentId: string,
    pinned: boolean,
  ): Promise<{ pinned: boolean }> {
    await this.authorization.assertNotBanned(viewerId);
    const { comment, post } = await this.authorization.assertVisibleComment(
      viewerId,
      commentId,
    );
    if (post.authorId !== viewerId) throw communityCommentNotFound();
    if (comment.parentId !== null) {
      throw communityValidation('Chỉ ghim được bình luận gốc.');
    }
    if (pinned) {
      await this.dataSource.transaction(async (manager) => {
        await manager
          .getRepository(CommunityComment)
          .createQueryBuilder()
          .update()
          .set({ pinned: false })
          .where('post_id = :postId', { postId: post.id })
          .andWhere('pinned = true')
          .andWhere('parent_id IS NULL')
          .andWhere('deleted_at IS NULL')
          .execute();
        await manager
          .getRepository(CommunityComment)
          .update({ id: commentId }, { pinned: true });
      });
      return { pinned: true };
    }
    await this.commentRepo.update({ id: commentId }, { pinned: false });
    return { pinned: false };
  }

  /** Ẩn/bỏ ẩn bình luận theo người xem. */
  async setHide(
    viewerId: string,
    commentId: string,
    hidden: boolean,
  ): Promise<{ viewerHidden: boolean }> {
    await this.authorization.assertNotBanned(viewerId);
    if (hidden) {
      await this.authorization.assertVisibleComment(viewerId, commentId);
      await this.dataSource
        .getRepository(CommunityCommentHide)
        .createQueryBuilder()
        .insert()
        .values({ accountId: viewerId, commentId })
        .orIgnore()
        .execute();
      return { viewerHidden: true };
    }
    await this.dataSource
      .getRepository(CommunityCommentHide)
      .delete({ accountId: viewerId, commentId });
    return { viewerHidden: false };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  /**
   * Điều kiện bình luận khả kiến với người xem dùng chung cho mọi danh sách:
   * còn sống, moderation visible, tác giả ACTIVE & không chặn với người xem,
   * chưa bị người xem ẩn.
   */
  private buildVisibleComments(
    viewerId: string,
  ): SelectQueryBuilder<CommunityComment> {
    return this.commentRepo
      .createQueryBuilder('c')
      .where('c.deleted_at IS NULL')
      .andWhere(`c.moderation_status = 'visible'`)
      .andWhere(
        `EXISTS (SELECT 1 FROM accounts a WHERE a.id = c.author_id
           AND a.status = :ccActive AND a.deleted_at IS NULL)`,
        { ccActive: AccountStatus.ACTIVE },
      )
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
            (b.blocker_id = :ccViewer AND b.blocked_id = c.author_id)
         OR (b.blocker_id = c.author_id AND b.blocked_id = :ccViewer))`,
        { ccViewer: viewerId },
      )
      .andWhere(
        `NOT EXISTS (SELECT 1 FROM community_comment_hides h
            WHERE h.account_id = :ccViewer AND h.comment_id = c.id)`,
        { ccViewer: viewerId },
      );
  }

  /**
   * Người được trả lời. Chỉ chấp nhận `requested` do client gửi khi đó là tác
   * giả của một bình luận CÒN SỐNG trong CÙNG thread (bình luận gốc có id =
   * `threadTopId`, hoặc một phản hồi của nó) và tài khoản đó đang ACTIVE —
   * nếu không, lặng lẽ quay về tác giả của bình luận `parentId` (mặc định; null
   * nếu tác giả đó không ACTIVE). Chặn việc gán một người tuỳ ý làm mục tiêu trả
   * lời và nhận thông báo "đã trả lời bình luận của bạn".
   */
  private async resolveReplyTo(
    requested: string | undefined,
    threadTopId: string,
    parentAuthorId: string,
  ): Promise<string | null> {
    if (requested && requested !== parentAuthorId) {
      const ok: { ok: boolean }[] = await this.dataSource.query(
        `SELECT EXISTS(
           SELECT 1 FROM community_comments c
           JOIN accounts a ON a.id = c.author_id
             AND a.status = $3 AND a.deleted_at IS NULL
           WHERE c.author_id = $1
             AND c.deleted_at IS NULL
             AND c.moderation_status = 'visible'
             AND (c.id = $2 OR c.parent_id = $2)
         ) AS ok`,
        [requested, threadTopId, AccountStatus.ACTIVE],
      );
      if (ok[0]?.ok) return requested;
    }
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT id FROM accounts WHERE id = $1 AND status = $2 AND deleted_at IS NULL`,
      [parentAuthorId, AccountStatus.ACTIVE],
    );
    return rows.length ? parentAuthorId : null;
  }

  private findByClientId(
    manager: EntityManager,
    authorId: string,
    clientCommentId: string,
  ): Promise<CommunityComment | null> {
    return manager
      .getRepository(CommunityComment)
      .findOne({ where: { authorId, clientCommentId }, withDeleted: true });
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error as QueryFailedError & { driverError?: { code?: string } })
        .driverError?.code === '23505'
    );
  }
}
