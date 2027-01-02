import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import {
  communityBanned,
  communityCommentNotFound,
  communityPostNotFound,
} from './community-errors';
import { applyPostVisibility } from './community-visibility';
import { CommunityBan } from './entities/community-ban.entity';
import { CommunityComment } from './entities/community-comment.entity';
import { CommunityPost } from './entities/community-post.entity';

/**
 * Cổng phân quyền cộng đồng dùng chung: kiểm ban, nạp tập chặn của người xem, và
 * khẳng định một bài / bình luận "khả kiến" với người xem (qua vị ngữ F5). Bài
 * vô hình luôn trả 404 COMMUNITY_POST_NOT_FOUND (không rò tồn tại).
 */
@Injectable()
export class CommunityAuthorizationService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityBan)
    private readonly banRepo: Repository<CommunityBan>,
    @InjectRepository(CommunityPost)
    private readonly postRepo: Repository<CommunityPost>,
    @InjectRepository(CommunityComment)
    private readonly commentRepo: Repository<CommunityComment>,
  ) {}

  /** 403 COMMUNITY_BANNED nếu tài khoản còn một ban hiệu lực (deleted_at NULL). */
  async assertNotBanned(accountId: string): Promise<void> {
    const banned = await this.banRepo.exists({ where: { accountId } });
    if (banned) throw communityBanned();
  }

  /**
   * Tập account_id có quan hệ chặn với người xem theo BẤT KỲ chiều nào. Dùng để
   * lọc tagged / replyTo trong mapper.
   */
  async loadBlockPairSet(viewerId: string): Promise<Set<string>> {
    const rows: { id: string }[] = await this.dataSource.query(
      `SELECT blocked_id AS id FROM community_blocks WHERE blocker_id = $1
       UNION
       SELECT blocker_id AS id FROM community_blocks WHERE blocked_id = $1`,
      [viewerId],
    );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Bài khả kiến với người xem (vị ngữ F5, KHÔNG áp bộ lọc ẩn-theo-người-xem để
   * "Hoàn tác" vẫn mở được). Trả entity bài; 404 nếu không thấy.
   */
  async assertVisiblePost(
    viewerId: string,
    postId: string,
    manager?: EntityManager,
  ): Promise<CommunityPost> {
    const repo = manager ? manager.getRepository(CommunityPost) : this.postRepo;
    const qb = repo.createQueryBuilder('p').where('p.id = :postId', { postId });
    applyPostVisibility(qb, viewerId, 'p');
    const post = await qb.getOne();
    if (!post) throw communityPostNotFound();
    return post;
  }

  /**
   * Bình luận khả kiến: bài chứa nó khả kiến; bình luận chưa xoá mềm, moderation
   * visible; tác giả ACTIVE và không chặn với người xem; nếu là phản hồi thì
   * top-level cha còn sống. Trả entity bình luận; 404 nếu không thấy.
   */
  async assertVisibleComment(
    viewerId: string,
    commentId: string,
    manager?: EntityManager,
  ): Promise<{ comment: CommunityComment; post: CommunityPost }> {
    const repo = manager
      ? manager.getRepository(CommunityComment)
      : this.commentRepo;
    const comment = await repo.findOne({ where: { id: commentId } });
    if (!comment || comment.moderationStatus !== 'visible') {
      throw communityCommentNotFound();
    }
    // Bài chứa nó phải khả kiến (ném 404 POST nếu không — nhưng với bình luận ta
    // chuẩn hoá về COMMENT_NOT_FOUND để không rò tồn tại bài).
    let post: CommunityPost;
    try {
      post = await this.assertVisiblePost(viewerId, comment.postId, manager);
    } catch {
      throw communityCommentNotFound();
    }
    // Tác giả bình luận: ACTIVE + không chặn với người xem (trừ khi là chính họ).
    if (comment.authorId !== viewerId) {
      const ok = await this.isAccountInteractable(
        viewerId,
        comment.authorId,
        manager,
      );
      if (!ok) throw communityCommentNotFound();
    }
    // Phản hồi: top-level cha phải còn sống + visible.
    if (comment.parentId) {
      const parent = await repo.findOne({ where: { id: comment.parentId } });
      if (!parent || parent.moderationStatus !== 'visible') {
        throw communityCommentNotFound();
      }
    }
    return { comment, post };
  }

  /** target ACTIVE, chưa xoá mềm, không chặn với viewer theo chiều nào. */
  async isAccountInteractable(
    viewerId: string,
    targetId: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const runner = manager ?? this.dataSource.manager;
    const rows: { ok: boolean }[] = await runner.query(
      `SELECT (
         EXISTS (SELECT 1 FROM accounts a
                   WHERE a.id = $2 AND a.status = $3 AND a.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
               (b.blocker_id = $1 AND b.blocked_id = $2)
            OR (b.blocker_id = $2 AND b.blocked_id = $1))
       ) AS ok`,
      [viewerId, targetId, AccountStatus.ACTIVE],
    );
    return rows[0]?.ok === true;
  }
}
