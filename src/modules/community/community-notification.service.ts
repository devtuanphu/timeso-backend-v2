import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import {
  NotificationType,
} from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { CommunityNotificationKind } from './community-enums';
import { applyPostVisibility } from './community-visibility';
import { CommunityComment } from './entities/community-comment.entity';
import { CommunityPost } from './entities/community-post.entity';

/** Trần fan-out bài mới: tối đa 300 người nhận có bật chuông, xử lý theo lô 20. */
export const COMMUNITY_NEW_POST_FANOUT_CAP = 300;
export const COMMUNITY_NEW_POST_FANOUT_CHUNK = 20;

const FALLBACK_ACTOR_NAME = 'Người dùng Timeso';

export interface CommunityNotificationIds {
  postId?: string;
  commentId?: string;
  accountId?: string;
}

export interface BuiltCommunityNotification {
  title: string;
  content: string;
  actionUrl: string;
  metadata: Record<string, string>;
}

/** Văn bản GENERIC theo kind — chỉ chèn TÊN người thực hiện, không bao giờ nội dung. */
const NOTIFICATION_TEXT: Record<CommunityNotificationKind, string> = {
  community_reaction_post: '{actor} đã bày tỏ cảm xúc về bài viết của bạn.',
  community_comment_post: '{actor} đã bình luận về bài viết của bạn.',
  community_reply_comment: '{actor} đã trả lời bình luận của bạn.',
  community_reaction_comment: '{actor} đã bày tỏ cảm xúc về bình luận của bạn.',
  community_follow: '{actor} đã bắt đầu theo dõi bạn.',
  community_tagged: '{actor} đã gắn thẻ bạn trong một bài viết.',
  community_share: '{actor} đã chia sẻ bài viết của bạn.',
  community_new_post: '{actor} vừa đăng bài viết mới.',
  community_subscribed_comment:
    '{actor} đã bình luận về bài viết bạn đang theo dõi.',
};

/**
 * Dựng title/content/actionUrl/metadata của một thông báo cộng đồng (thuần, kiểm
 * được không cần DB). actionUrl dùng scheme `community:` (KHÔNG có `/` đầu) nên
 * các build cũ bỏ qua (safeInternalRoute chỉ nhận đường dẫn bắt đầu bằng `/`),
 * build mới tự phân tích. Title luôn `Cộng đồng`; content chỉ chèn tên người
 * thực hiện. metadata chỉ mang id dạng UUID thô.
 */
export function buildCommunityNotification(
  kind: CommunityNotificationKind,
  actorName: string,
  ids: CommunityNotificationIds,
): BuiltCommunityNotification {
  const name = actorName && actorName.trim() ? actorName : FALLBACK_ACTOR_NAME;
  const content = NOTIFICATION_TEXT[kind].replace('{actor}', name);

  let actionUrl: string;
  switch (kind) {
    case 'community_follow':
      actionUrl = `community:profile:${ids.accountId ?? ''}`;
      break;
    case 'community_reply_comment':
    case 'community_reaction_comment':
      actionUrl = `community:post:${ids.postId ?? ''}#c:${ids.commentId ?? ''}`;
      break;
    default:
      actionUrl = `community:post:${ids.postId ?? ''}`;
      break;
  }

  const metadata: Record<string, string> = { kind };
  if (ids.postId) metadata.postId = ids.postId;
  if (ids.commentId) metadata.commentId = ids.commentId;
  if (ids.accountId) metadata.accountId = ids.accountId;

  return { title: 'Cộng đồng', content, actionUrl, metadata };
}

export interface CommentRecipientFlags {
  /** Người nhận là tài khoản mà bình luận này trả lời. */
  repliedTo: boolean;
  /** Người nhận là tác giả bài viết. */
  ownsPost: boolean;
  /** Người nhận đang theo dõi bài viết. */
  subscribed: boolean;
}

/**
 * Một sự kiện bình luận → mỗi người nhận tối đa MỘT thông báo, ưu tiên
 * reply_comment > comment_post > subscribed_comment. null nếu không vai trò nào.
 */
export function pickCommentEventKind(
  flags: CommentRecipientFlags,
): CommunityNotificationKind | null {
  if (flags.repliedTo) return 'community_reply_comment';
  if (flags.ownsPost) return 'community_comment_post';
  if (flags.subscribed) return 'community_subscribed_comment';
  return null;
}

/**
 * Lập kế hoạch fan-out bài mới: cắt còn `cap` người nhận (giữ thứ tự = follow
 * gần đây nhất trước), chia thành các lô `chunk`. Giữ nguyên thứ tự đầu vào.
 */
export function planNewPostFanout(
  ids: string[],
  cap: number,
  chunk: number,
): string[][] {
  const capped = ids.slice(0, Math.max(0, cap));
  const size = Math.max(1, chunk);
  const chunks: string[][] = [];
  for (let i = 0; i < capped.length; i += size) {
    chunks.push(capped.slice(i, i + size));
  }
  return chunks;
}

const COMMENT_KIND_PRIORITY: Record<string, number> = {
  community_reply_comment: 3,
  community_comment_post: 2,
  community_subscribed_comment: 1,
};

interface DispatchArgs {
  kind: CommunityNotificationKind;
  recipientId: string;
  actorId: string;
  /** Khoá dedupe (post id / comment id / account id tuỳ kind — plan F7). */
  targetId: string;
  ids: CommunityNotificationIds;
  /** Bài liên quan: dùng để kiểm người nhận còn thấy bài + kiểm mute. */
  postId?: string;
  actorName?: string;
}

/**
 * Điều phối thông báo cộng đồng (plan F7, spec D16). Gọi SAU khi transaction ghi
 * đã commit, LUÔN tách rời request (bên gọi dùng `void this.notif.onX(...)`); mỗi
 * phương thức công khai tự nuốt mọi lỗi nên không bao giờ ném ngược hay cuộn lại
 * thao tác người dùng (AC10). Log chỉ mang tên lỗi — không id, không nội dung.
 */
@Injectable()
export class CommunityNotificationService {
  private readonly logger = new Logger(CommunityNotificationService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  /** Thêm reaction vào bài của người khác (KHÔNG phát khi gỡ reaction). */
  async onPostReaction(actorId: string, post: CommunityPost): Promise<void> {
    try {
      await this.dispatchOne({
        kind: 'community_reaction_post',
        recipientId: post.authorId,
        actorId,
        targetId: post.id,
        ids: { postId: post.id },
        postId: post.id,
      });
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Thêm reaction vào bình luận của người khác (KHÔNG phát khi gỡ). */
  async onCommentReaction(
    actorId: string,
    comment: CommunityComment,
  ): Promise<void> {
    try {
      await this.dispatchOne({
        kind: 'community_reaction_comment',
        recipientId: comment.authorId,
        actorId,
        targetId: comment.id,
        ids: { postId: comment.postId, commentId: comment.id },
        postId: comment.postId,
      });
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Một bình luận mới → tác giả bài / người được trả lời / người theo dõi. */
  async onComment(
    actorId: string,
    post: CommunityPost,
    comment: CommunityComment,
  ): Promise<void> {
    try {
      const actorName = await this.loadActorName(actorId);
      const recipients = new Map<string, CommunityNotificationKind>();
      const consider = (id: string, kind: CommunityNotificationKind): void => {
        const current = recipients.get(id);
        if (
          !current ||
          COMMENT_KIND_PRIORITY[kind] > COMMENT_KIND_PRIORITY[current]
        ) {
          recipients.set(id, kind);
        }
      };

      if (comment.parentId && comment.replyToAccountId) {
        consider(comment.replyToAccountId, 'community_reply_comment');
      }
      consider(post.authorId, 'community_comment_post');
      // Giới hạn fan-out người theo dõi bài giống new-post (cap 300), thứ tự
      // tất định (đăng ký cũ nhất trước). Tác giả bài và người được trả lời đã
      // được "consider" phía trên nên luôn được xét bất kể cap này.
      const subs: { account_id: string }[] = await this.dataSource.query(
        `SELECT account_id FROM community_post_subscriptions WHERE post_id = $1
         ORDER BY created_at ASC, id ASC
         LIMIT $2`,
        [post.id, COMMUNITY_NEW_POST_FANOUT_CAP],
      );
      for (const s of subs) consider(s.account_id, 'community_subscribed_comment');

      for (const [recipientId, kind] of recipients) {
        await this.dispatchOne({
          kind,
          recipientId,
          actorId,
          targetId: comment.id,
          ids: { postId: post.id, commentId: comment.id },
          postId: post.id,
          actorName,
        });
      }
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Gắn thẻ trong một bài viết mới tạo. */
  async onTagged(
    actorId: string,
    post: CommunityPost,
    taggedIds: string[],
  ): Promise<void> {
    try {
      if (!taggedIds.length) return;
      const actorName = await this.loadActorName(actorId);
      for (const recipientId of taggedIds) {
        await this.dispatchOne({
          kind: 'community_tagged',
          recipientId,
          actorId,
          targetId: post.id,
          ids: { postId: post.id },
          postId: post.id,
          actorName,
        });
      }
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Bài gốc bị chia sẻ: báo tác giả gốc. target = bài CHIA SẺ mới. */
  async onShare(
    actorId: string,
    sharePost: CommunityPost,
    originalAuthorId: string,
  ): Promise<void> {
    try {
      await this.dispatchOne({
        kind: 'community_share',
        recipientId: originalAuthorId,
        actorId,
        targetId: sharePost.id,
        ids: { postId: sharePost.id },
        postId: sharePost.id,
      });
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Bài mới: fan-out tới người theo dõi có bật chuông (cap 300, lô 20). */
  async onNewPost(actorId: string, post: CommunityPost): Promise<void> {
    try {
      const actorName = await this.loadActorName(actorId);
      const rows: { follower_id: string }[] = await this.dataSource.query(
        `SELECT f.follower_id FROM community_follows f
         WHERE f.following_id = $1 AND f.notify_new_posts = true
         ORDER BY f.created_at DESC, f.id DESC
         LIMIT $2`,
        [actorId, COMMUNITY_NEW_POST_FANOUT_CAP],
      );
      const chunks = planNewPostFanout(
        rows.map((r) => r.follower_id),
        COMMUNITY_NEW_POST_FANOUT_CAP,
        COMMUNITY_NEW_POST_FANOUT_CHUNK,
      );
      for (const chunk of chunks) {
        for (const recipientId of chunk) {
          await this.dispatchOne({
            kind: 'community_new_post',
            recipientId,
            actorId,
            targetId: post.id,
            ids: { postId: post.id },
            postId: post.id,
            actorName,
          });
        }
      }
    } catch (err) {
      this.swallow(err);
    }
  }

  /** Người theo dõi mới. target = tài khoản được theo dõi. */
  async onFollow(actorId: string, recipientId: string): Promise<void> {
    try {
      await this.dispatchOne({
        kind: 'community_follow',
        recipientId,
        actorId,
        // Dedupe vẫn theo (recipient=followee, actor=follower) → một thông báo
        // cho mỗi cặp follower→followee kể cả sau unfollow/refollow.
        targetId: recipientId,
        // actionUrl/metadata trỏ tới hồ sơ NGƯỜI THEO DÕI (actor), theo contract.
        ids: { accountId: actorId },
      });
    } catch (err) {
      this.swallow(err);
    }
  }

  // ─── core ───────────────────────────────────────────────────────────────

  private async dispatchOne(args: DispatchArgs): Promise<void> {
    try {
      const { kind, recipientId, actorId, targetId } = args;
      if (recipientId === actorId) return;

      const rel: { active: boolean; blocked: boolean }[] =
        await this.dataSource.query(
          `SELECT
             EXISTS(SELECT 1 FROM accounts a
               WHERE a.id = $1 AND a.status = $2 AND a.deleted_at IS NULL) AS active,
             EXISTS(SELECT 1 FROM community_blocks b WHERE
                  (b.blocker_id = $1 AND b.blocked_id = $3)
               OR (b.blocker_id = $3 AND b.blocked_id = $1)) AS blocked`,
          [recipientId, AccountStatus.ACTIVE, actorId],
        );
      if (!rel[0]?.active || rel[0]?.blocked) return;

      if (args.postId) {
        const qb = this.dataSource
          .getRepository(CommunityPost)
          .createQueryBuilder('p')
          .where('p.id = :cnPostId', { cnPostId: args.postId });
        applyPostVisibility(qb, recipientId, 'p');
        const post = await qb.getOne();
        if (!post) return; // người nhận hiện không còn thấy bài → không báo
        if (post.notificationsMuted && recipientId === post.authorId) return;
      }

      const inserted: { id: string }[] = await this.dataSource.query(
        `INSERT INTO community_notification_dedupe
           (id, created_at, updated_at, recipient_id, kind, actor_id, target_id)
         VALUES (gen_random_uuid(), now(), now(), $1, $2, $3, $4)
         ON CONFLICT (recipient_id, kind, actor_id, target_id) DO NOTHING
         RETURNING id`,
        [recipientId, kind, actorId, targetId],
      );
      if (!inserted.length) return; // đã phát trước đó

      const actorName = args.actorName ?? (await this.loadActorName(actorId));
      const built = buildCommunityNotification(kind, actorName, args.ids);
      await this.notifications.create({
        accountId: recipientId,
        storeId: null as unknown as string,
        type: NotificationType.SYSTEM,
        title: built.title,
        content: built.content,
        actionUrl: built.actionUrl,
        metadata: built.metadata,
      });
    } catch (err) {
      this.swallow(err);
    }
  }

  private async loadActorName(actorId: string): Promise<string> {
    const rows: { full_name: string | null }[] = await this.dataSource.query(
      `SELECT full_name FROM accounts WHERE id = $1`,
      [actorId],
    );
    const name = rows[0]?.full_name;
    return name && name.trim() ? name : FALLBACK_ACTOR_NAME;
  }

  private swallow(err: unknown): void {
    this.logger.warn(
      `community notification dispatch failed: ${
        err instanceof Error ? err.name : 'unknown'
      }`,
    );
  }
}
