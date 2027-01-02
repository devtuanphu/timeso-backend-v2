import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { CommunityAuthorizationService } from './community-authorization.service';
import { CommunityReaction } from './community-enums';
import { communityImageUrl } from './community-image-upload';
import { mapTopTypes } from './community-visibility';
import {
  CommunityAuthor,
  CommunityCommentDto,
  CommunityPostDto,
  CommunityReactionSummary,
  CommunityTaggedAccount,
} from './community-types';
import { CommunityComment } from './entities/community-comment.entity';
import { CommunityPost } from './entities/community-post.entity';
import { applyPostVisibility } from './community-visibility';

interface AccountInfo {
  name: string;
  avatar: string | null;
}

/**
 * Lắp ráp DTO từ hàng DB bằng tổng hợp THEO TRANG (batched) — không N+1. Mỗi
 * chỉ số (reaction, đếm bình luận, view, share, poll, trạng thái người xem, thẻ
 * tài khoản) là MỘT truy vấn grouped cho cả trang (plan F2). Thẻ tài khoản và
 * replyTo được lọc theo chặn của NGƯỜI XEM.
 */
@Injectable()
export class CommunityMapperService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authorization: CommunityAuthorizationService,
  ) {}

  /** Map một trang bài (có giải bài nhúng chia sẻ một cấp). */
  async mapPosts(
    pagePosts: CommunityPost[],
    viewerId: string,
  ): Promise<CommunityPostDto[]> {
    if (pagePosts.length === 0) return [];

    // Bài gốc được chia sẻ: chỉ nhúng nếu NGƯỜI XEM thấy được.
    const sharedIds = Array.from(
      new Set(
        pagePosts
          .filter((p) => p.kind === 'share' && p.sharedPostId)
          .map((p) => p.sharedPostId as string),
      ),
    );
    const embedPosts = sharedIds.length
      ? await this.loadVisiblePostsByIds(viewerId, sharedIds)
      : [];

    const union = new Map<string, CommunityPost>();
    for (const p of [...pagePosts, ...embedPosts]) union.set(p.id, p);

    const dtoById = await this.buildPostDtos(
      Array.from(union.values()),
      viewerId,
    );

    return pagePosts.map((p) => {
      const dto = dtoById.get(p.id) as CommunityPostDto;
      if (p.kind === 'share') {
        const embed =
          p.sharedPostId && dtoById.has(p.sharedPostId)
            ? dtoById.get(p.sharedPostId) ?? null
            : null;
        dto.sharedPost = embed
          ? { available: true, post: embed }
          : { available: false, post: null };
      } else {
        dto.sharedPost = null;
      }
      return dto;
    });
  }

  async mapPost(post: CommunityPost, viewerId: string): Promise<CommunityPostDto> {
    const [dto] = await this.mapPosts([post], viewerId);
    return dto;
  }

  private async loadVisiblePostsByIds(
    viewerId: string,
    ids: string[],
  ): Promise<CommunityPost[]> {
    const qb = this.dataSource
      .getRepository(CommunityPost)
      .createQueryBuilder('p')
      .where('p.id IN (:...ids)', { ids });
    applyPostVisibility(qb, viewerId, 'p');
    return qb.getMany();
  }

  /** Lắp DTO cho một tập bài (sharedPost để null, bên gọi tự nối). */
  private async buildPostDtos(
    posts: CommunityPost[],
    viewerId: string,
  ): Promise<Map<string, CommunityPostDto>> {
    const postIds = posts.map((p) => p.id);
    const authorIds = posts.map((p) => p.authorId);

    const [
      tagRows,
      reactionRows,
      viewerReactionRows,
      commentCountRows,
      viewRows,
      shareRows,
      mediaRows,
      pollOptionRows,
      pollVoteCountRows,
      viewerVoteRows,
      recentVoterRows,
      hideRows,
      subRows,
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT post_id, account_id FROM community_post_tags WHERE post_id = ANY($1)`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT post_id, type, count(*)::int AS count FROM community_post_reactions
         WHERE post_id = ANY($1) GROUP BY post_id, type`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT post_id, type FROM community_post_reactions
         WHERE post_id = ANY($1) AND account_id = $2`,
        [postIds, viewerId],
      ),
      this.dataSource.query(
        `SELECT c.post_id, count(*)::int AS count FROM community_comments c
         WHERE c.post_id = ANY($1) AND c.deleted_at IS NULL
           AND c.moderation_status = 'visible'
           AND (c.parent_id IS NULL OR EXISTS (
             SELECT 1 FROM community_comments p WHERE p.id = c.parent_id
               AND p.deleted_at IS NULL AND p.moderation_status = 'visible'))
         GROUP BY c.post_id`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT post_id, count(*)::int AS count FROM community_post_views
         WHERE post_id = ANY($1) GROUP BY post_id`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT shared_post_id, count(*)::int AS count FROM community_posts
         WHERE shared_post_id = ANY($1) AND deleted_at IS NULL
           AND moderation_status = 'visible' GROUP BY shared_post_id`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT id, post_id, width, height, position FROM community_post_media
         WHERE post_id = ANY($1) ORDER BY position ASC, created_at ASC`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT id, post_id, text, position FROM community_poll_options
         WHERE post_id = ANY($1) ORDER BY position ASC`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT option_id, count(*)::int AS count FROM community_poll_votes
         WHERE post_id = ANY($1) GROUP BY option_id`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT post_id, option_id FROM community_poll_votes
         WHERE post_id = ANY($1) AND account_id = $2`,
        [postIds, viewerId],
      ),
      this.dataSource.query(
        `SELECT option_id, avatar FROM (
           SELECT v.option_id, a.avatar,
             row_number() OVER (PARTITION BY v.option_id
               ORDER BY v.created_at DESC, v.id DESC) AS rn
           FROM community_poll_votes v JOIN accounts a ON a.id = v.account_id
           WHERE v.post_id = ANY($1)
         ) t WHERE rn <= 3 ORDER BY option_id, rn`,
        [postIds],
      ),
      this.dataSource.query(
        `SELECT post_id FROM community_post_hides
         WHERE account_id = $2 AND post_id = ANY($1)`,
        [postIds, viewerId],
      ),
      this.dataSource.query(
        `SELECT post_id FROM community_post_subscriptions
         WHERE account_id = $2 AND post_id = ANY($1)`,
        [postIds, viewerId],
      ),
    ]);

    const tagAccountIds = (tagRows as { account_id: string }[]).map(
      (r) => r.account_id,
    );
    const allAccountIds = Array.from(new Set([...authorIds, ...tagAccountIds]));
    const [accountInfo, ownerStores, followMap, blockSet] = await Promise.all([
      this.loadAccountInfo(allAccountIds),
      this.loadOwnerStores(allAccountIds),
      this.loadFollowMap(viewerId, authorIds),
      this.authorization.loadBlockPairSet(viewerId),
    ]);

    // Index các nhóm.
    const tagsByPost = new Map<string, string[]>();
    for (const r of tagRows as { post_id: string; account_id: string }[]) {
      const list = tagsByPost.get(r.post_id) ?? [];
      list.push(r.account_id);
      tagsByPost.set(r.post_id, list);
    }
    const reactionsByPost = this.groupReactions(reactionRows);
    const viewerReactionByPost = new Map<string, CommunityReaction>();
    for (const r of viewerReactionRows as { post_id: string; type: CommunityReaction }[]) {
      viewerReactionByPost.set(r.post_id, r.type);
    }
    const commentCountByPost = this.toCountMap(commentCountRows, 'post_id');
    const viewByPost = this.toCountMap(viewRows, 'post_id');
    const shareByPost = this.toCountMap(shareRows, 'shared_post_id');
    const mediaByPost = new Map<
      string,
      { id: string; width: number; height: number; position: number }[]
    >();
    for (const r of mediaRows as {
      id: string;
      post_id: string;
      width: number;
      height: number;
      position: number;
    }[]) {
      const list = mediaByPost.get(r.post_id) ?? [];
      list.push({ id: r.id, width: r.width, height: r.height, position: r.position });
      mediaByPost.set(r.post_id, list);
    }
    const optionsByPost = new Map<
      string,
      { id: string; text: string; position: number }[]
    >();
    for (const r of pollOptionRows as {
      id: string;
      post_id: string;
      text: string;
      position: number;
    }[]) {
      const list = optionsByPost.get(r.post_id) ?? [];
      list.push({ id: r.id, text: r.text, position: r.position });
      optionsByPost.set(r.post_id, list);
    }
    const voteCountByOption = new Map<string, number>();
    for (const r of pollVoteCountRows as { option_id: string; count: number }[]) {
      voteCountByOption.set(r.option_id, Number(r.count));
    }
    const viewerVoteByPost = new Map<string, string>();
    for (const r of viewerVoteRows as { post_id: string; option_id: string }[]) {
      viewerVoteByPost.set(r.post_id, r.option_id);
    }
    const recentAvatarsByOption = new Map<string, (string | null)[]>();
    for (const r of recentVoterRows as { option_id: string; avatar: string | null }[]) {
      const list = recentAvatarsByOption.get(r.option_id) ?? [];
      list.push(r.avatar ?? null);
      recentAvatarsByOption.set(r.option_id, list);
    }
    const hiddenPosts = new Set(
      (hideRows as { post_id: string }[]).map((r) => r.post_id),
    );
    const subscribedPosts = new Set(
      (subRows as { post_id: string }[]).map((r) => r.post_id),
    );

    const buildAuthor = (accountId: string): CommunityAuthor =>
      this.buildAuthor(
        accountId,
        viewerId,
        accountInfo,
        ownerStores,
        followMap,
      );

    const result = new Map<string, CommunityPostDto>();
    for (const post of posts) {
      const isMine = post.authorId === viewerId;
      const tagged: CommunityTaggedAccount[] = (tagsByPost.get(post.id) ?? [])
        .filter((id) => accountInfo.has(id) && !blockSet.has(id))
        .map((id) => {
          const info = accountInfo.get(id) as AccountInfo;
          return { accountId: id, name: info.name, avatar: info.avatar };
        });

      const options = optionsByPost.get(post.id) ?? [];
      const viewerVote = viewerVoteByPost.get(post.id) ?? null;
      const poll =
        post.kind === 'poll' && options.length > 0
          ? {
              options: options.map((o) => ({
                id: o.id,
                text: o.text,
                voteCount: voteCountByOption.get(o.id) ?? 0,
                viewerVoted: viewerVote === o.id,
                recentVoterAvatars: recentAvatarsByOption.get(o.id) ?? [],
              })),
              totalVotes: options.reduce(
                (sum, o) => sum + (voteCountByOption.get(o.id) ?? 0),
                0,
              ),
            }
          : null;

      result.set(post.id, {
        id: post.id,
        author: buildAuthor(post.authorId),
        content: post.content,
        audience: post.audience,
        feeling: post.feeling,
        placeName: post.placeName,
        backgroundKey: post.backgroundKey,
        taggedAccounts: tagged,
        media: (mediaByPost.get(post.id) ?? []).map((m) => ({
          id: m.id,
          url: communityImageUrl(m.id),
          width: m.width,
          height: m.height,
          order: m.position,
        })),
        poll,
        sharedPost: null,
        reactions: this.buildReactionSummary(
          reactionsByPost.get(post.id) ?? [],
          viewerReactionByPost.get(post.id) ?? null,
        ),
        commentCount: commentCountByPost.get(post.id) ?? 0,
        shareCount: shareByPost.get(post.id) ?? 0,
        viewCount: viewByPost.get(post.id) ?? 0,
        viewerHidden: hiddenPosts.has(post.id),
        viewerSubscribed: subscribedPosts.has(post.id),
        commentsDisabled: post.commentsDisabled,
        authorHidden: isMine ? post.authorHidden : false,
        notificationsMuted: isMine ? post.notificationsMuted : false,
        isMine,
        createdAt: post.createdAt.toISOString(),
      });
    }
    return result;
  }

  /** Map một trang bình luận (hoặc phản hồi). */
  async mapComments(
    comments: CommunityComment[],
    viewerId: string,
  ): Promise<CommunityCommentDto[]> {
    if (comments.length === 0) return [];
    const commentIds = comments.map((c) => c.id);
    const topLevelIds = comments
      .filter((c) => c.parentId === null)
      .map((c) => c.id);
    const accountIds = Array.from(
      new Set([
        ...comments.map((c) => c.authorId),
        ...comments
          .map((c) => c.replyToAccountId)
          .filter((id): id is string => !!id),
      ]),
    );

    const [reactionRows, viewerReactionRows, replyCountRows] =
      await Promise.all([
        this.dataSource.query(
          `SELECT comment_id, type, count(*)::int AS count
           FROM community_comment_reactions WHERE comment_id = ANY($1)
           GROUP BY comment_id, type`,
          [commentIds],
        ),
        this.dataSource.query(
          `SELECT comment_id, type FROM community_comment_reactions
           WHERE comment_id = ANY($1) AND account_id = $2`,
          [commentIds, viewerId],
        ),
        topLevelIds.length
          ? this.dataSource.query(
              `SELECT parent_id, count(*)::int AS count FROM community_comments
               WHERE parent_id = ANY($1) AND deleted_at IS NULL
                 AND moderation_status = 'visible' GROUP BY parent_id`,
              [topLevelIds],
            )
          : Promise.resolve([]),
      ]);

    const [accountInfo, ownerStores, followMap, blockSet] = await Promise.all([
      this.loadAccountInfo(accountIds),
      this.loadOwnerStores(accountIds),
      this.loadFollowMap(viewerId, accountIds),
      this.authorization.loadBlockPairSet(viewerId),
    ]);

    const reactionsByComment = new Map<string, { type: string; count: number }[]>();
    for (const r of reactionRows as {
      comment_id: string;
      type: string;
      count: number;
    }[]) {
      const list = reactionsByComment.get(r.comment_id) ?? [];
      list.push({ type: r.type, count: Number(r.count) });
      reactionsByComment.set(r.comment_id, list);
    }
    const viewerReactionByComment = new Map<string, CommunityReaction>();
    for (const r of viewerReactionRows as {
      comment_id: string;
      type: CommunityReaction;
    }[]) {
      viewerReactionByComment.set(r.comment_id, r.type);
    }
    const replyCountByComment = this.toCountMap(replyCountRows, 'parent_id');

    return comments.map((c) => {
      const replyToName =
        c.replyToAccountId &&
        accountInfo.has(c.replyToAccountId) &&
        !blockSet.has(c.replyToAccountId)
          ? (accountInfo.get(c.replyToAccountId) as AccountInfo).name
          : null;
      const replyToAccountId = replyToName ? c.replyToAccountId : null;
      return {
        id: c.id,
        postId: c.postId,
        parentId: c.parentId,
        author: this.buildAuthor(
          c.authorId,
          viewerId,
          accountInfo,
          ownerStores,
          followMap,
        ),
        replyToAccountId,
        replyToName,
        content: c.content,
        pinned: c.pinned,
        reactions: this.buildReactionSummary(
          reactionsByComment.get(c.id) ?? [],
          viewerReactionByComment.get(c.id) ?? null,
        ),
        replyCount: c.parentId === null ? replyCountByComment.get(c.id) ?? 0 : 0,
        isMine: c.authorId === viewerId,
        createdAt: c.createdAt.toISOString(),
      };
    });
  }

  /** Poll của một bài (dùng cho vote/unvote). null nếu bài không phải poll. */
  async buildPoll(
    postId: string,
    viewerId: string,
  ): Promise<import('./community-types').CommunityPoll | null> {
    const options: { id: string; text: string; position: number }[] =
      await this.dataSource.query(
        `SELECT id, text, position FROM community_poll_options
         WHERE post_id = $1 ORDER BY position ASC`,
        [postId],
      );
    if (options.length === 0) return null;
    const [countRows, viewerRows, recentRows] = await Promise.all([
      this.dataSource.query(
        `SELECT option_id, count(*)::int AS count FROM community_poll_votes
         WHERE post_id = $1 GROUP BY option_id`,
        [postId],
      ),
      this.dataSource.query(
        `SELECT option_id FROM community_poll_votes
         WHERE post_id = $1 AND account_id = $2`,
        [postId, viewerId],
      ),
      this.dataSource.query(
        `SELECT option_id, avatar FROM (
           SELECT v.option_id, a.avatar,
             row_number() OVER (PARTITION BY v.option_id
               ORDER BY v.created_at DESC, v.id DESC) AS rn
           FROM community_poll_votes v JOIN accounts a ON a.id = v.account_id
           WHERE v.post_id = $1
         ) t WHERE rn <= 3 ORDER BY option_id, rn`,
        [postId],
      ),
    ]);
    const countByOption = new Map<string, number>();
    for (const r of countRows as { option_id: string; count: number }[]) {
      countByOption.set(r.option_id, Number(r.count));
    }
    const viewerVote =
      (viewerRows as { option_id: string }[])[0]?.option_id ?? null;
    const avatarsByOption = new Map<string, (string | null)[]>();
    for (const r of recentRows as { option_id: string; avatar: string | null }[]) {
      const list = avatarsByOption.get(r.option_id) ?? [];
      list.push(r.avatar ?? null);
      avatarsByOption.set(r.option_id, list);
    }
    return {
      options: options.map((o) => ({
        id: o.id,
        text: o.text,
        voteCount: countByOption.get(o.id) ?? 0,
        viewerVoted: viewerVote === o.id,
        recentVoterAvatars: avatarsByOption.get(o.id) ?? [],
      })),
      totalVotes: options.reduce(
        (sum, o) => sum + (countByOption.get(o.id) ?? 0),
        0,
      ),
    };
  }

  /**
   * Thẻ tác giả cho một tập account (hồ sơ, danh sách chặn, tìm kiếm). Chỉ trả
   * card cho account ACTIVE còn sống; bên gọi tự xử lý id thiếu. Batched (một
   * truy vấn mỗi chỉ số cho cả tập) — không N+1.
   */
  async mapAuthorCards(
    accountIds: string[],
    viewerId: string,
  ): Promise<Map<string, CommunityAuthor>> {
    const ids = Array.from(new Set(accountIds));
    const map = new Map<string, CommunityAuthor>();
    if (ids.length === 0) return map;
    const [accountInfo, ownerStores, followMap] = await Promise.all([
      this.loadAccountInfo(ids),
      this.loadOwnerStores(ids),
      this.loadFollowMap(viewerId, ids),
    ]);
    for (const id of ids) {
      if (!accountInfo.has(id)) continue;
      map.set(
        id,
        this.buildAuthor(id, viewerId, accountInfo, ownerStores, followMap),
      );
    }
    return map;
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private async loadAccountInfo(ids: string[]): Promise<Map<string, AccountInfo>> {
    const map = new Map<string, AccountInfo>();
    if (ids.length === 0) return map;
    const rows: { id: string; full_name: string | null; avatar: string | null }[] =
      await this.dataSource.query(
        `SELECT id, full_name, avatar FROM accounts
         WHERE id = ANY($1) AND status = $2 AND deleted_at IS NULL`,
        [ids, AccountStatus.ACTIVE],
      );
    for (const r of rows) {
      map.set(r.id, {
        name: r.full_name && r.full_name.trim() ? r.full_name : 'Người dùng Timeso',
        avatar: r.avatar ?? null,
      });
    }
    return map;
  }

  private async loadOwnerStores(ids: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (ids.length === 0) return map;
    const rows: { owner_account_id: string; name: string }[] =
      await this.dataSource.query(
        `SELECT DISTINCT ON (owner_account_id) owner_account_id, name
         FROM stores WHERE owner_account_id = ANY($1) AND deleted_at IS NULL
         ORDER BY owner_account_id, created_at ASC`,
        [ids],
      );
    for (const r of rows) map.set(r.owner_account_id, r.name);
    return map;
  }

  private async loadFollowMap(
    viewerId: string,
    ids: string[],
  ): Promise<Map<string, boolean>> {
    const map = new Map<string, boolean>();
    if (ids.length === 0) return map;
    const rows: { following_id: string; notify_new_posts: boolean }[] =
      await this.dataSource.query(
        `SELECT following_id, notify_new_posts FROM community_follows
         WHERE follower_id = $1 AND following_id = ANY($2)`,
        [viewerId, ids],
      );
    for (const r of rows) map.set(r.following_id, r.notify_new_posts);
    return map;
  }

  private buildAuthor(
    accountId: string,
    viewerId: string,
    accountInfo: Map<string, AccountInfo>,
    ownerStores: Map<string, string>,
    followMap: Map<string, boolean>,
  ): CommunityAuthor {
    const info = accountInfo.get(accountId);
    const storeName = ownerStores.get(accountId);
    return {
      accountId,
      name: info?.name ?? 'Người dùng Timeso',
      avatar: info?.avatar ?? null,
      subtitle: storeName ?? 'Nhân viên',
      isOwner: !!storeName,
      isMe: accountId === viewerId,
      viewerFollows: followMap.has(accountId),
      viewerBellOn: followMap.get(accountId) ?? false,
    };
  }

  private buildReactionSummary(
    rows: { type: string; count: number }[],
    viewerReaction: CommunityReaction | null,
  ): CommunityReactionSummary {
    return {
      total: rows.reduce((sum, r) => sum + Number(r.count), 0),
      topTypes: mapTopTypes(rows),
      viewerReaction,
    };
  }

  private groupReactions(
    rows: unknown[],
  ): Map<string, { type: string; count: number }[]> {
    const map = new Map<string, { type: string; count: number }[]>();
    for (const row of rows as { post_id: string; type: string; count: number }[]) {
      const list = map.get(row.post_id) ?? [];
      list.push({ type: row.type, count: Number(row.count) });
      map.set(row.post_id, list);
    }
    return map;
  }

  private toCountMap(rows: unknown[], key: string): Map<string, number> {
    const map = new Map<string, number>();
    for (const row of rows as Record<string, unknown>[]) {
      map.set(String(row[key]), Number(row.count));
    }
    return map;
  }
}
