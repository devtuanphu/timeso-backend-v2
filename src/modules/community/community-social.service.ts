import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityMapperService } from './community-mapper.service';
import { CommunityNotificationService } from './community-notification.service';
import { decodeCursor, encodeCursor } from './community-cursor';
import { rawWriteRows } from './community-raw-result';
import {
  communityAccountNotFound,
  communityBlockedTarget,
  communityValidation,
} from './community-errors';
import { applyPostHiddenFilter, applyPostVisibility } from './community-visibility';
import {
  CommunityAuthor,
  CommunityListPage,
  CommunityPostDto,
  CommunityProfile,
} from './community-types';
import { CommunityPost } from './entities/community-post.entity';

interface TargetRelation {
  active: boolean;
  viewerBlocked: boolean; // người xem đã chặn target
  targetBlocked: boolean; // target đã chặn người xem
}

/**
 * Hồ sơ + follow/chuông + block/unblock + danh sách đã chặn (contract "Profiles"
 * / "Follow / block"). Luật chặn không bao giờ lộ chặn của người khác: target
 * chặn người xem → 404; người xem chặn target → 409.
 */
@Injectable()
export class CommunitySocialService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityPost)
    private readonly postRepo: Repository<CommunityPost>,
    private readonly authorization: CommunityAuthorizationService,
    private readonly mapper: CommunityMapperService,
    private readonly notifications: CommunityNotificationService,
  ) {}

  async getMyProfile(viewerId: string): Promise<CommunityProfile> {
    return this.getProfile(viewerId, viewerId);
  }

  async getProfile(
    viewerId: string,
    accountId: string,
  ): Promise<CommunityProfile> {
    const isMe = accountId === viewerId;
    if (!isMe) {
      const ok = await this.authorization.isAccountInteractable(
        viewerId,
        accountId,
      );
      if (!ok) throw communityAccountNotFound();
    }
    const cards = await this.mapper.mapAuthorCards([accountId], viewerId);
    const author = cards.get(accountId);
    if (!author) throw communityAccountNotFound();

    const [posts, followers, following] = await Promise.all([
      this.countVisiblePosts(viewerId, accountId),
      this.countFollowers(accountId),
      this.countFollowing(accountId),
    ]);
    return { author, counts: { posts, followers, following }, isMe };
  }

  async getAccountPosts(
    viewerId: string,
    accountId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityPostDto>> {
    if (accountId !== viewerId) {
      const ok = await this.authorization.isAccountInteractable(
        viewerId,
        accountId,
      );
      if (!ok) throw communityAccountNotFound();
    }
    const seq = decodeCursor(cursor);
    const qb = this.postRepo
      .createQueryBuilder('p')
      .where('p.author_id = :authorId', { authorId: accountId });
    applyPostVisibility(qb, viewerId, 'p');
    applyPostHiddenFilter(qb, viewerId, 'p');
    if (seq) qb.andWhere('p.seq < :seq', { seq });
    qb.orderBy('p.seq', 'DESC').take(limit + 1);
    const rows = await qb.getMany();

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = await this.mapper.mapPosts(page, viewerId);
    const nextCursor =
      hasMore && page.length > 0 ? encodeCursor(page[page.length - 1].seq) : null;
    return { items, nextCursor };
  }

  async follow(
    viewerId: string,
    accountId: string,
    notifyNewPosts: boolean | undefined,
  ): Promise<{ viewerFollows: true; viewerBellOn: boolean }> {
    if (accountId === viewerId) {
      throw communityValidation('Không thể tự theo dõi chính mình.');
    }
    await this.authorization.assertNotBanned(viewerId);
    await this.assertFollowable(viewerId, accountId);

    const bellDefault = notifyNewPosts === true;
    const provided = notifyNewPosts !== undefined;
    const rows: { notify_new_posts: boolean; inserted: boolean }[] =
      await this.dataSource.query(
        `INSERT INTO community_follows
           (id, created_at, updated_at, follower_id, following_id, notify_new_posts)
         VALUES (gen_random_uuid(), now(), now(), $1, $2, $3)
         ON CONFLICT (follower_id, following_id)
         DO UPDATE SET
           notify_new_posts = CASE WHEN $4 THEN EXCLUDED.notify_new_posts
                                   ELSE community_follows.notify_new_posts END,
           updated_at = now()
         RETURNING notify_new_posts, (xmax = 0) AS inserted`,
        [viewerId, accountId, bellDefault, provided],
      );
    if (rows[0]?.inserted) void this.notifications.onFollow(viewerId, accountId);
    return { viewerFollows: true, viewerBellOn: rows[0]?.notify_new_posts === true };
  }

  async unfollow(
    viewerId: string,
    accountId: string,
  ): Promise<{ viewerFollows: false }> {
    await this.authorization.assertNotBanned(viewerId);
    await this.dataSource.query(
      `DELETE FROM community_follows WHERE follower_id = $1 AND following_id = $2`,
      [viewerId, accountId],
    );
    return { viewerFollows: false };
  }

  async setBell(
    viewerId: string,
    accountId: string,
    on: boolean,
  ): Promise<{ viewerFollows: boolean; viewerBellOn: boolean }> {
    if (accountId === viewerId) {
      throw communityValidation('Không thể bật chuông cho chính mình.');
    }
    await this.authorization.assertNotBanned(viewerId);

    if (on) {
      await this.assertFollowable(viewerId, accountId);
      const rows: { inserted: boolean }[] = await this.dataSource.query(
        `INSERT INTO community_follows
           (id, created_at, updated_at, follower_id, following_id, notify_new_posts)
         VALUES (gen_random_uuid(), now(), now(), $1, $2, true)
         ON CONFLICT (follower_id, following_id)
         DO UPDATE SET notify_new_posts = true, updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [viewerId, accountId],
      );
      if (rows[0]?.inserted) void this.notifications.onFollow(viewerId, accountId);
      return { viewerFollows: true, viewerBellOn: true };
    }

    // Tắt chuông: nếu đang theo dõi thì set false; nếu chưa theo dõi là no-op.
    const rows = rawWriteRows<{ following_id: string }>(
      await this.dataSource.query(
        `UPDATE community_follows SET notify_new_posts = false, updated_at = now()
       WHERE follower_id = $1 AND following_id = $2
       RETURNING following_id`,
        [viewerId, accountId],
      ),
    );
    if (!rows.length) return { viewerFollows: false, viewerBellOn: false };
    return { viewerFollows: true, viewerBellOn: false };
  }

  async block(
    viewerId: string,
    accountId: string,
  ): Promise<{ blocked: true }> {
    if (accountId === viewerId) {
      throw communityValidation('Không thể tự chặn chính mình.');
    }
    await this.authorization.assertNotBanned(viewerId);
    const exists: { ok: boolean }[] = await this.dataSource.query(
      `SELECT EXISTS(SELECT 1 FROM accounts WHERE id = $1 AND deleted_at IS NULL) AS ok`,
      [accountId],
    );
    if (!exists[0]?.ok) throw communityAccountNotFound();

    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO community_blocks
           (id, created_at, updated_at, blocker_id, blocked_id)
         VALUES (gen_random_uuid(), now(), now(), $1, $2)
         ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
        [viewerId, accountId],
      );
      await manager.query(
        `DELETE FROM community_follows WHERE
           (follower_id = $1 AND following_id = $2)
        OR (follower_id = $2 AND following_id = $1)`,
        [viewerId, accountId],
      );
    });
    return { blocked: true };
  }

  async unblock(
    viewerId: string,
    accountId: string,
  ): Promise<{ blocked: false }> {
    await this.authorization.assertNotBanned(viewerId);
    await this.dataSource.query(
      `DELETE FROM community_blocks WHERE blocker_id = $1 AND blocked_id = $2`,
      [viewerId, accountId],
    );
    return { blocked: false };
  }

  async getBlocked(
    viewerId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityAuthor>> {
    const seq = decodeCursor(cursor);
    const params: unknown[] = [viewerId];
    let where = 'blocker_id = $1';
    if (seq) {
      params.push(seq);
      where += ` AND seq < $${params.length}`;
    }
    params.push(limit + 1);
    const rows: { blocked_id: string; seq: string }[] = await this.dataSource.query(
      `SELECT blocked_id, seq FROM community_blocks
       WHERE ${where} ORDER BY seq DESC LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const cards = await this.mapper.mapAuthorCards(
      page.map((r) => r.blocked_id),
      viewerId,
    );
    const items = page.map(
      (r) => cards.get(r.blocked_id) ?? this.fallbackCard(r.blocked_id),
    );
    const nextCursor =
      hasMore && page.length > 0 ? encodeCursor(page[page.length - 1].seq) : null;
    return { items, nextCursor };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  /**
   * Target phải theo dõi được: ACTIVE, không bị chính người xem chặn (→ 409 để
   * tự bỏ chặn), không chặn ngược người xem (→ 404, không lộ chặn của người khác).
   */
  private async assertFollowable(
    viewerId: string,
    accountId: string,
  ): Promise<void> {
    const rel = await this.loadRelation(viewerId, accountId);
    if (rel.viewerBlocked) throw communityBlockedTarget();
    if (!rel.active || rel.targetBlocked) throw communityAccountNotFound();
  }

  private async loadRelation(
    viewerId: string,
    accountId: string,
  ): Promise<TargetRelation> {
    const rows: {
      active: boolean;
      viewer_blocked: boolean;
      target_blocked: boolean;
    }[] = await this.dataSource.query(
      `SELECT
         EXISTS(SELECT 1 FROM accounts a
           WHERE a.id = $2 AND a.status = $3 AND a.deleted_at IS NULL) AS active,
         EXISTS(SELECT 1 FROM community_blocks b
           WHERE b.blocker_id = $1 AND b.blocked_id = $2) AS viewer_blocked,
         EXISTS(SELECT 1 FROM community_blocks b
           WHERE b.blocker_id = $2 AND b.blocked_id = $1) AS target_blocked`,
      [viewerId, accountId, AccountStatus.ACTIVE],
    );
    return {
      active: rows[0]?.active === true,
      viewerBlocked: rows[0]?.viewer_blocked === true,
      targetBlocked: rows[0]?.target_blocked === true,
    };
  }

  private async countVisiblePosts(
    viewerId: string,
    accountId: string,
  ): Promise<number> {
    const qb = this.postRepo
      .createQueryBuilder('p')
      .where('p.author_id = :authorId', { authorId: accountId });
    applyPostVisibility(qb, viewerId, 'p');
    applyPostHiddenFilter(qb, viewerId, 'p');
    return qb.getCount();
  }

  private async countFollowers(accountId: string): Promise<number> {
    const rows: { count: number }[] = await this.dataSource.query(
      `SELECT count(*)::int AS count FROM community_follows f
       JOIN accounts a ON a.id = f.follower_id
         AND a.status = $2 AND a.deleted_at IS NULL
       WHERE f.following_id = $1`,
      [accountId, AccountStatus.ACTIVE],
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async countFollowing(accountId: string): Promise<number> {
    const rows: { count: number }[] = await this.dataSource.query(
      `SELECT count(*)::int AS count FROM community_follows f
       JOIN accounts a ON a.id = f.following_id
         AND a.status = $2 AND a.deleted_at IS NULL
       WHERE f.follower_id = $1`,
      [accountId, AccountStatus.ACTIVE],
    );
    return Number(rows[0]?.count ?? 0);
  }

  private fallbackCard(accountId: string): CommunityAuthor {
    return {
      accountId,
      name: 'Người dùng Timeso',
      avatar: null,
      subtitle: 'Nhân viên',
      isOwner: false,
      isMe: false,
      viewerFollows: false,
      viewerBellOn: false,
    };
  }
}
