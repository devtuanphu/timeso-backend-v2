import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import { likeContains } from './ilike.util';
import { FeedbackQueryDto, ReplyFeedbackDto } from '../dto/feedback-query.dto';
import { FeedbackStatus } from '../../stores/entities/feedback.entity';

/**
 * Admin console view of Hỗ trợ (feedback) tickets. Read with raw SQL (same
 * pattern as the other admin services) so this module keeps its small
 * forFeature set. Attachments are plain public /uploads URLs (see plan
 * amendment #4), served to <img> directly.
 */
@Injectable()
export class AdminFeedbackService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  private splitArray(raw: string | null): string[] {
    if (!raw) return [];
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  private mapRow(r: any) {
    return {
      id: r.id,
      createdAt: r.created_at,
      status: r.status as FeedbackStatus,
      categories: this.splitArray(r.categories),
      content: r.content ?? null,
      attachments: this.splitArray(r.attachments),
      submitter: r.account_id
        ? {
            id: r.account_id,
            fullName: r.account_full_name ?? null,
            phone: r.account_phone ?? null,
          }
        : null,
      store: r.store_id
        ? { id: r.store_id, name: r.store_name ?? null }
        : null,
      reply: r.reply_text
        ? {
            text: r.reply_text,
            repliedAt: r.replied_at,
            repliedBy: r.replied_by_admin_id
              ? {
                  id: r.replied_by_admin_id,
                  fullName: r.admin_full_name ?? null,
                }
              : null,
          }
        : null,
    };
  }

  async list(query: FeedbackQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = ['f.deleted_at IS NULL'];

    if (query.status) {
      params.push(query.status);
      where.push(`f.status = $${params.length}`);
    }
    if (query.search) {
      params.push(likeContains(query.search));
      const p = `$${params.length}`;
      where.push(
        `(f.content ILIKE ${p} ESCAPE '\\' OR acc.full_name ILIKE ${p} ESCAPE '\\' OR acc.phone ILIKE ${p} ESCAPE '\\' OR s.name ILIKE ${p} ESCAPE '\\')`,
      );
    }
    const whereSql = where.join(' AND ');

    const baseJoin = `
      FROM feedbacks f
      LEFT JOIN accounts acc ON acc.id::text = f.account_id
      LEFT JOIN stores s ON s.id = f.store_id
      LEFT JOIN admin_accounts adm ON adm.id = f.replied_by_admin_id
      WHERE ${whereSql}`;

    const countRows = await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM feedbacks f
       LEFT JOIN accounts acc ON acc.id::text = f.account_id
       LEFT JOIN stores s ON s.id = f.store_id
       WHERE ${whereSql}`,
      params,
    );
    const total = countRows[0]?.total ?? 0;

    const rows = await this.dataSource.query(
      `SELECT f.id, f.created_at, f.status, f.categories, f.content, f.attachments,
              f.reply_text, f.replied_at, f.replied_by_admin_id,
              f.account_id, acc.full_name AS account_full_name, acc.phone AS account_phone,
              f.store_id, s.name AS store_name,
              adm.full_name AS admin_full_name
       ${baseJoin}
       ORDER BY f.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit],
    );

    // KPI counts over the whole table (not the filtered page).
    const kpiRows = await this.dataSource.query(
      `SELECT f.status, COUNT(*)::int AS c FROM feedbacks f
       WHERE f.deleted_at IS NULL GROUP BY f.status`,
    );
    const counts: Record<string, number> = {
      pending: 0,
      reviewed: 0,
      resolved: 0,
    };
    for (const kr of kpiRows) counts[kr.status] = kr.c;

    return {
      items: rows.map((r: any) => this.mapRow(r)),
      total,
      page,
      limit,
      counts,
    };
  }

  async detail(id: string) {
    const rows = await this.dataSource.query(
      `SELECT f.id, f.created_at, f.status, f.categories, f.content, f.attachments,
              f.reply_text, f.replied_at, f.replied_by_admin_id,
              f.account_id, acc.full_name AS account_full_name, acc.phone AS account_phone,
              f.store_id, s.name AS store_name,
              adm.full_name AS admin_full_name
       FROM feedbacks f
       LEFT JOIN accounts acc ON acc.id::text = f.account_id
       LEFT JOIN stores s ON s.id = f.store_id
       LEFT JOIN admin_accounts adm ON adm.id = f.replied_by_admin_id
       WHERE f.id = $1 AND f.deleted_at IS NULL`,
      [id],
    );
    if (!rows.length) throw new NotFoundException('FEEDBACK_NOT_FOUND');
    return this.mapRow(rows[0]);
  }

  async reply(id: string, dto: ReplyFeedbackDto, admin: AuthenticatedAdmin) {
    const status = dto.status ?? FeedbackStatus.RESOLVED;
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const rows = await manager.query(
        `SELECT id, status FROM feedbacks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      if (!rows.length) throw new NotFoundException('FEEDBACK_NOT_FOUND');
      await manager.query(
        `UPDATE feedbacks
           SET reply_text = $1, replied_by_admin_id = $2, replied_at = now(), status = $3
         WHERE id = $4`,
        [dto.replyText, admin.adminId, status, id],
      );
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'feedback.reply',
        targetType: 'feedback',
        targetId: id,
        details: { status, from: rows[0].status },
      });
      return { id, status, replied: true };
    });
  }
}
