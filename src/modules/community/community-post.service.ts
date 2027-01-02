import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, QueryFailedError, Repository } from 'typeorm';
import { vnDateString } from '../../common/utils/vn-calendar';
import { AccountStatus } from '../accounts/entities/account.entity';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityMapperService } from './community-mapper.service';
import { CommunityNotificationService } from './community-notification.service';
import { decodeCursor, encodeCursor } from './community-cursor';
import { rawWriteRows } from './community-raw-result';
import {
  communityPostNotFound,
  communityRateLimited,
  communityShareNotAllowed,
  communityValidation,
} from './community-errors';
import {
  COMMUNITY_DAILY_POST_CAP,
} from './community-rate-limits';
import {
  validatePollOptions,
  validatePostComposition,
  validateShareComposition,
} from './community-validation';
import { applyPostHiddenFilter, applyPostVisibility } from './community-visibility';
import { CommunityPostDto, CommunityListPage } from './community-types';
import { CommunityPost } from './entities/community-post.entity';
import { CommunityPollOption } from './entities/community-poll-option.entity';
import { CommunityPostTag } from './entities/community-post-tag.entity';
import { CommunityPostView } from './entities/community-post-view.entity';
import { CreatePostDto } from './dto/create-post.dto';
import { SharePostDto } from './dto/share-post.dto';

export interface CreatePostResult {
  post: CommunityPostDto;
  httpStatus: 200 | 201;
}

@Injectable()
export class CommunityPostService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityPost)
    private readonly postRepo: Repository<CommunityPost>,
    private readonly authorization: CommunityAuthorizationService,
    private readonly mapper: CommunityMapperService,
    private readonly notifications: CommunityNotificationService,
  ) {}

  async getFeed(
    viewerId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityPostDto>> {
    const seq = decodeCursor(cursor);
    const qb = this.postRepo.createQueryBuilder('p');
    applyPostVisibility(qb, viewerId, 'p');
    applyPostHiddenFilter(qb, viewerId, 'p');
    if (seq) qb.andWhere('p.seq < :seq', { seq });
    qb.orderBy('p.seq', 'DESC').take(limit + 1);
    const rows = await qb.getMany();
    return this.toPage(rows, limit, viewerId);
  }

  async getPost(viewerId: string, postId: string): Promise<CommunityPostDto> {
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    // Ghi lượt xem duy nhất (bỏ qua bài của chính mình để không tự thổi view).
    if (post.authorId !== viewerId) {
      await this.dataSource
        .getRepository(CommunityPostView)
        .createQueryBuilder()
        .insert()
        .values({ postId, accountId: viewerId })
        .orIgnore()
        .execute()
        .catch(() => undefined);
    }
    return this.mapper.mapPost(post, viewerId);
  }

  async deletePost(viewerId: string, postId: string): Promise<{ ok: true }> {
    await this.authorization.assertNotBanned(viewerId);
    const post = await this.authorization.assertVisiblePost(viewerId, postId);
    if (post.authorId !== viewerId) throw communityPostNotFound();
    await this.postRepo.softDelete(postId);
    return { ok: true };
  }

  async createPost(
    viewerId: string,
    dto: CreatePostDto,
  ): Promise<CreatePostResult> {
    await this.authorization.assertNotBanned(viewerId);

    const mediaIds = dto.mediaIds ?? [];
    const pollOptions = dto.poll ? validatePollOptions(dto.poll.options) : null;
    validatePostComposition({
      content: dto.content ?? '',
      mediaCount: mediaIds.length,
      hasPoll: pollOptions !== null,
      backgroundKey: dto.backgroundKey ?? null,
      feeling: dto.feeling ?? null,
      placeName: dto.placeName ?? null,
    });

    try {
      const post = await this.dataSource.transaction(async (manager) => {
        const existing = await this.findByClientId(
          manager,
          viewerId,
          dto.clientPostId,
        );
        if (existing) return { post: existing, created: false, taggedIds: [] };

        await this.bumpDailyCap(manager, viewerId);
        const taggedIds = await this.resolveValidTags(
          manager,
          viewerId,
          dto.taggedAccountIds ?? [],
        );

        const saved = await manager.getRepository(CommunityPost).save(
          manager.getRepository(CommunityPost).create({
            authorId: viewerId,
            kind: pollOptions ? 'poll' : 'post',
            content: dto.content ?? '',
            audience: dto.audience,
            feeling: dto.feeling ?? null,
            placeName: dto.placeName ?? null,
            backgroundKey: dto.backgroundKey ?? null,
            clientPostId: dto.clientPostId,
          }),
        );

        if (mediaIds.length) {
          await this.attachMedia(manager, saved.id, viewerId, mediaIds);
        }
        if (pollOptions) {
          await manager.getRepository(CommunityPollOption).save(
            pollOptions.map((text, position) =>
              manager
                .getRepository(CommunityPollOption)
                .create({ postId: saved.id, text, position }),
            ),
          );
        }
        if (taggedIds.length) {
          await manager.getRepository(CommunityPostTag).save(
            taggedIds.map((accountId) =>
              manager
                .getRepository(CommunityPostTag)
                .create({ postId: saved.id, accountId }),
            ),
          );
        }

        const reloaded = await manager
          .getRepository(CommunityPost)
          .findOneOrFail({ where: { id: saved.id } });
        return { post: reloaded, created: true, taggedIds };
      });
      if (post.created) {
        void this.notifications.onNewPost(viewerId, post.post);
        void this.notifications.onTagged(viewerId, post.post, post.taggedIds);
      }
      return {
        post: await this.mapper.mapPost(post.post, viewerId),
        httpStatus: post.created ? 201 : 200,
      };
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const existing = await this.findByClientId(
        this.dataSource.manager,
        viewerId,
        dto.clientPostId,
      );
      if (!existing) throw error;
      return { post: await this.mapper.mapPost(existing, viewerId), httpStatus: 200 };
    }
  }

  async sharePost(
    viewerId: string,
    postId: string,
    dto: SharePostDto,
  ): Promise<CreatePostResult> {
    await this.authorization.assertNotBanned(viewerId);
    validateShareComposition(dto.content);

    // Bài đích phải khả kiến với người xem và công khai.
    const target = await this.authorization.assertVisiblePost(viewerId, postId);
    // Giải bài gốc: nếu đích là share thì theo shared_post_id MỘT lần (share luôn
    // lưu gốc). Gốc bị xoá cứng (shared_post_id NULL) → không chia sẻ được.
    let rootId = postId;
    if (target.kind === 'share') {
      if (!target.sharedPostId) throw communityShareNotAllowed();
      rootId = target.sharedPostId;
    }
    const root = await this.authorization.assertVisiblePost(viewerId, rootId);
    if (root.audience !== 'public') throw communityShareNotAllowed();

    try {
      const result = await this.dataSource.transaction(async (manager) => {
        const existing = await this.findByClientId(
          manager,
          viewerId,
          dto.clientPostId,
        );
        if (existing) return { post: existing, created: false };

        await this.bumpDailyCap(manager, viewerId);
        const saved = await manager.getRepository(CommunityPost).save(
          manager.getRepository(CommunityPost).create({
            authorId: viewerId,
            kind: 'share',
            content: dto.content ?? '',
            audience: dto.audience,
            sharedPostId: rootId,
            clientPostId: dto.clientPostId,
          }),
        );
        const reloaded = await manager
          .getRepository(CommunityPost)
          .findOneOrFail({ where: { id: saved.id } });
        return { post: reloaded, created: true };
      });
      if (result.created) {
        // Báo tác giả gốc (share) + fan-out bài mới cho người theo dõi của người chia sẻ.
        void this.notifications.onShare(viewerId, result.post, root.authorId);
        void this.notifications.onNewPost(viewerId, result.post);
      }
      return {
        post: await this.mapper.mapPost(result.post, viewerId),
        httpStatus: result.created ? 201 : 200,
      };
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const existing = await this.findByClientId(
        this.dataSource.manager,
        viewerId,
        dto.clientPostId,
      );
      if (!existing) throw error;
      return { post: await this.mapper.mapPost(existing, viewerId), httpStatus: 200 };
    }
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private async toPage(
    rows: CommunityPost[],
    limit: number,
    viewerId: string,
  ): Promise<CommunityListPage<CommunityPostDto>> {
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items = await this.mapper.mapPosts(page, viewerId);
    const nextCursor =
      hasMore && page.length > 0
        ? encodeCursor(page[page.length - 1].seq)
        : null;
    return { items, nextCursor };
  }

  private findByClientId(
    manager: EntityManager,
    authorId: string,
    clientPostId: string,
  ): Promise<CommunityPost | null> {
    // withDeleted: unique (author_id, client_post_id) không lọc deleted_at, nên
    // một bài đã xoá mềm vẫn giữ chỗ — replay phải trả lại nó, không 23505/500.
    return manager
      .getRepository(CommunityPost)
      .findOne({ where: { authorId, clientPostId }, withDeleted: true });
  }

  private async bumpDailyCap(
    manager: EntityManager,
    accountId: string,
  ): Promise<void> {
    const vnDate = vnDateString();
    const rows: { count: number }[] = await manager.query(
      `INSERT INTO community_post_daily_counts (account_id, vn_date, count)
       VALUES ($1, $2, 1)
       ON CONFLICT (account_id, vn_date)
       DO UPDATE SET count = community_post_daily_counts.count + 1
       RETURNING count`,
      [accountId, vnDate],
    );
    if (Number(rows[0]?.count) > COMMUNITY_DAILY_POST_CAP) {
      throw communityRateLimited();
    }
  }

  /**
   * Đính ảnh: MỘT câu UPDATE có điều kiện id = ANY(...) AND uploader_id = viewer
   * AND post_id IS NULL, gán position theo thứ tự client. Số hàng cập nhật < số
   * yêu cầu (ảnh người khác, đã đính, hoặc id trùng) → 400 và cuộn transaction.
   */
  private async attachMedia(
    manager: EntityManager,
    postId: string,
    viewerId: string,
    mediaIds: string[],
  ): Promise<void> {
    const params: unknown[] = [postId, viewerId];
    const tuples = mediaIds.map((id, index) => {
      params.push(id);
      return `($${params.length}::uuid, ${index})`;
    });
    const updated = rawWriteRows<{ id: string }>(
      await manager.query(
        `UPDATE community_post_media AS m
       SET post_id = $1, position = v.pos
       FROM (VALUES ${tuples.join(',')}) AS v(id, pos)
       WHERE m.id = v.id AND m.uploader_id = $2 AND m.post_id IS NULL
       RETURNING m.id`,
        params,
      ),
    );
    if (updated.length !== mediaIds.length) {
      throw communityValidation('Một số ảnh không hợp lệ hoặc đã được dùng.');
    }
  }

  private async resolveValidTags(
    manager: EntityManager,
    authorId: string,
    taggedIds: string[],
  ): Promise<string[]> {
    const unique = Array.from(new Set(taggedIds));
    if (unique.length === 0) return [];
    if (unique.includes(authorId)) {
      throw communityValidation('Không thể gắn thẻ chính mình.');
    }
    const rows: { id: string }[] = await manager.query(
      `SELECT a.id FROM accounts a
       WHERE a.id = ANY($1) AND a.status = $2 AND a.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
           (b.blocker_id = $3 AND b.blocked_id = a.id)
        OR (b.blocker_id = a.id AND b.blocked_id = $3))`,
      [unique, AccountStatus.ACTIVE, authorId],
    );
    if (rows.length !== unique.length) {
      throw communityValidation('Danh sách gắn thẻ không hợp lệ.');
    }
    return unique;
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error as QueryFailedError & { driverError?: { code?: string } })
        .driverError?.code === '23505'
    );
  }
}
