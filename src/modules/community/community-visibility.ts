import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import {
  CommunityReaction,
  REACTION_ORDER,
  REACTION_TYPES,
} from './community-enums';

/**
 * Vị ngữ hiển thị bài viết DUY NHẤT (plan F5, spec §2). Mọi truy cập bài (feed,
 * hồ sơ, tìm kiếm, chi tiết, bình luận, reaction, poll, impressions, media,
 * nguồn/embed chia sẻ) đi qua đây hoặc qua assertVisiblePost.
 *
 * Người xem thấy bài P (tác giả A) khi và chỉ khi:
 * - P chưa xoá mềm, moderation_status = 'visible';
 * - tác giả A đang ACTIVE và chưa xoá mềm;
 * - viewer == A, HOẶC (P không bị tác giả ẩn VÀ (audience public, HOẶC
 *   followers và viewer đang theo dõi A));
 * - không có chặn giữa viewer và A theo bất kỳ chiều nào (trừ khi viewer == A).
 *
 * Danh sách (feed / hồ sơ / tìm kiếm) THÊM lọc ẩn-theo-người-xem; truy cập trực
 * tiếp theo id KHÔNG (để "Hoàn tác" sau khi ẩn vẫn mở được bài).
 *
 * `active` = AccountStatus.ACTIVE literal thực của entity accounts.
 */
export function applyPostVisibility<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  viewerId: string,
  alias = 'p',
): SelectQueryBuilder<T> {
  return qb
    .andWhere(`${alias}.deleted_at IS NULL`)
    .andWhere(`${alias}.moderation_status = 'visible'`)
    .andWhere(
      `EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${alias}.author_id ` +
        `AND a.status = :cvActive AND a.deleted_at IS NULL)`,
    )
    .andWhere(
      `( ${alias}.author_id = :cvViewerId
         OR ( ${alias}.author_hidden = false
              AND ( ${alias}.audience = 'public'
                    OR ( ${alias}.audience = 'followers'
                         AND EXISTS (SELECT 1 FROM community_follows f
                               WHERE f.follower_id = :cvViewerId
                                 AND f.following_id = ${alias}.author_id) ) ) ) )`,
    )
    .andWhere(
      `NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
          (b.blocker_id = :cvViewerId AND b.blocked_id = ${alias}.author_id)
       OR (b.blocker_id = ${alias}.author_id AND b.blocked_id = :cvViewerId))`,
    )
    .setParameters({ cvViewerId: viewerId, cvActive: AccountStatus.ACTIVE });
}

/**
 * Lọc ẩn-theo-người-xem, chỉ dùng cho DANH SÁCH (không cho truy cập trực tiếp).
 */
export function applyPostHiddenFilter<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  viewerId: string,
  alias = 'p',
): SelectQueryBuilder<T> {
  return qb.andWhere(
    `NOT EXISTS (SELECT 1 FROM community_post_hides h
        WHERE h.account_id = :cvViewerId AND h.post_id = ${alias}.id)`,
    { cvViewerId: viewerId },
  );
}

/**
 * Top tối đa 3 loại reaction theo count giảm dần; hoà thì theo thứ tự cố định
 * like,heart,care,haha,wow,sad,angry (REACTION_ORDER). Bỏ qua loại lạ.
 */
export function mapTopTypes(
  rows: { type: string; count: number | string }[],
): CommunityReaction[] {
  return rows
    .filter((r): r is { type: CommunityReaction; count: number | string } =>
      (REACTION_TYPES as readonly string[]).includes(r.type),
    )
    .map((r) => ({ type: r.type, count: Number(r.count) }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return REACTION_ORDER[a.type] - REACTION_ORDER[b.type];
    })
    .slice(0, 3)
    .map((r) => r.type);
}
