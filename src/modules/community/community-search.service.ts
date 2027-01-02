import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AccountStatus } from '../accounts/entities/account.entity';
import { CommunityMapperService } from './community-mapper.service';
import { decodeCursor, encodeCursor } from './community-cursor';
import { communityValidation } from './community-errors';
import { applyPostHiddenFilter, applyPostVisibility } from './community-visibility';
import {
  CommunityAuthor,
  CommunityListPage,
  CommunityPostDto,
} from './community-types';
import { CommunityPost } from './entities/community-post.entity';

/** Escape %, _, \ do người dùng gõ để khớp theo nghĩa đen (cùng cách notifications.service). */
export function escapeCommunityLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const ACCOUNT_SEARCH_LIMIT = 30;
const ACCOUNT_Q_MIN = 2;
const ACCOUNT_Q_MAX = 50;
const POST_Q_MIN = 2;
const POST_Q_MAX = 100;

/**
 * Tìm kiếm (contract "Search" + plan F8). Tài khoản: KHÔNG con trỏ, ≤ 30, q rỗng
 * → 30 tài khoản theo dõi gần nhất; q hợp lệ → khớp tên không phân biệt hoa
 * thường với %, _, \ được escape. Bài: q 2..100, ILIKE escape trên content, vị
 * ngữ hiển thị + lọc ẩn theo người xem, con trỏ keyset seq.
 */
@Injectable()
export class CommunitySearchService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CommunityPost)
    private readonly postRepo: Repository<CommunityPost>,
    private readonly mapper: CommunityMapperService,
  ) {}

  async searchAccounts(
    viewerId: string,
    rawQ: string | undefined,
  ): Promise<CommunityListPage<CommunityAuthor>> {
    const q = (rawQ ?? '').trim();

    let ids: string[];
    if (q.length === 0) {
      // Mặc định tag-picker: 30 tài khoản theo dõi gần nhất (ACTIVE, không chặn).
      const rows: { following_id: string }[] = await this.dataSource.query(
        `SELECT f.following_id FROM community_follows f
         JOIN accounts a ON a.id = f.following_id
           AND a.status = $2 AND a.deleted_at IS NULL
         WHERE f.follower_id = $1
           AND NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
                (b.blocker_id = $1 AND b.blocked_id = f.following_id)
             OR (b.blocker_id = f.following_id AND b.blocked_id = $1))
         ORDER BY f.created_at DESC, f.id DESC
         LIMIT $3`,
        [viewerId, AccountStatus.ACTIVE, ACCOUNT_SEARCH_LIMIT],
      );
      ids = rows.map((r) => r.following_id);
    } else {
      if (q.length < ACCOUNT_Q_MIN || q.length > ACCOUNT_Q_MAX) {
        throw communityValidation('Từ khoá tìm kiếm phải dài 2 đến 50 ký tự.');
      }
      const pattern = `%${this.escapeLike(q)}%`;
      const rows: { id: string }[] = await this.dataSource.query(
        `SELECT a.id FROM accounts a
         WHERE a.status = $2 AND a.deleted_at IS NULL AND a.id <> $1
           AND a.full_name ILIKE $3 ESCAPE '\\'
           AND NOT EXISTS (SELECT 1 FROM community_blocks b WHERE
                (b.blocker_id = $1 AND b.blocked_id = a.id)
             OR (b.blocker_id = a.id AND b.blocked_id = $1))
         ORDER BY a.full_name ASC, a.id ASC
         LIMIT $4`,
        [viewerId, AccountStatus.ACTIVE, pattern, ACCOUNT_SEARCH_LIMIT],
      );
      ids = rows.map((r) => r.id);
    }

    const cards = await this.mapper.mapAuthorCards(ids, viewerId);
    const items = ids
      .map((id) => cards.get(id))
      .filter((c): c is CommunityAuthor => !!c);
    return { items, nextCursor: null };
  }

  async searchPosts(
    viewerId: string,
    rawQ: string | undefined,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommunityListPage<CommunityPostDto>> {
    const q = (rawQ ?? '').trim();
    if (q.length < POST_Q_MIN || q.length > POST_Q_MAX) {
      throw communityValidation('Từ khoá tìm kiếm phải dài 2 đến 100 ký tự.');
    }
    const seq = decodeCursor(cursor);
    const pattern = `%${this.escapeLike(q)}%`;
    const qb = this.postRepo
      .createQueryBuilder('p')
      .where(`p.content ILIKE :csPattern ESCAPE '\\'`, { csPattern: pattern });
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

  /** Escape %, _, \ do người dùng gõ để khớp theo nghĩa đen (cùng cách notifications.service). */
  private escapeLike(raw: string): string {
    return escapeCommunityLike(raw);
  }
}
