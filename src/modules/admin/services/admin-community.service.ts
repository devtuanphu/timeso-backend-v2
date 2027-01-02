import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import {
  CommunityReportsQueryDto,
} from '../dto/community-reports-query.dto';
import {
  CommunityResolveAction,
  ResolveCommunityReportDto,
} from '../dto/resolve-community-report.dto';

const ACTION_TO_STATUS: Record<CommunityResolveAction, string> = {
  dismiss: 'dismissed',
  remove_content: 'content_removed',
  ban_account: 'account_banned',
};

/**
 * Kiểm duyệt cộng đồng cho admin console (spec D15, amendment A16). Dùng raw SQL
 * tham số hoá qua DataSource (như admin-recruitment.service) nên AdminModule
 * không phải import CommunityModule. Admin được xem nội dung bài/bình luận nhưng
 * KHÔNG bao giờ lộ số điện thoại / email.
 */
@Injectable()
export class AdminCommunityService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async listReports(query: CommunityReportsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = [];
    if (query.status) {
      params.push(query.status);
      where.push(`r.status = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const countRows = await this.dataSource.query(
      `SELECT count(*)::int AS total FROM community_reports r ${whereSql}`,
      params,
    );
    const total = countRows[0]?.total ?? 0;

    const rows = await this.dataSource.query(
      `SELECT r.id, r.created_at, r.reporter_id, r.target_type, r.target_id,
              r.target_account_id, r.reason, r.note, r.status, r.resolved_by,
              r.resolved_at, r.admin_note,
              reporter.full_name AS reporter_name,
              target_acc.full_name AS target_account_name
       FROM community_reports r
       LEFT JOIN accounts reporter ON reporter.id = r.reporter_id
       LEFT JOIN accounts target_acc ON target_acc.id = r.target_account_id
       ${whereSql}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit],
    );

    return {
      items: rows.map((r: any) => this.mapReportRow(r)),
      total,
      page,
      limit,
    };
  }

  async reportDetail(reportId: string) {
    const rows = await this.dataSource.query(
      `SELECT r.id, r.created_at, r.reporter_id, r.target_type, r.target_id,
              r.target_account_id, r.reason, r.note, r.status, r.resolved_by,
              r.resolved_at, r.admin_note,
              reporter.full_name AS reporter_name,
              target_acc.full_name AS target_account_name
       FROM community_reports r
       LEFT JOIN accounts reporter ON reporter.id = r.reporter_id
       LEFT JOIN accounts target_acc ON target_acc.id = r.target_account_id
       WHERE r.id = $1`,
      [reportId],
    );
    if (!rows.length) throw new NotFoundException('COMMUNITY_REPORT_NOT_FOUND');
    const report = rows[0];

    const snapshot = await this.loadSnapshot(
      report.target_type,
      report.target_id,
      report.target_account_id,
    );
    return { ...this.mapReportRow(report), target: snapshot };
  }

  async resolve(
    reportId: string,
    dto: ResolveCommunityReportDto,
    admin: AuthenticatedAdmin,
  ) {
    const outcome = ACTION_TO_STATUS[dto.action];
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const rows = await manager.query(
        `SELECT id, target_type, target_id, target_account_id, status
         FROM community_reports WHERE id = $1 FOR UPDATE`,
        [reportId],
      );
      if (!rows.length) {
        throw new NotFoundException('COMMUNITY_REPORT_NOT_FOUND');
      }
      const report = rows[0];
      if (report.status !== 'open') {
        throw new ConflictException('COMMUNITY_REPORT_ALREADY_RESOLVED');
      }

      if (dto.action === 'remove_content') {
        if (report.target_type === 'post') {
          await manager.query(
            `UPDATE community_posts SET moderation_status = 'removed', updated_at = now()
             WHERE id = $1`,
            [report.target_id],
          );
        } else if (report.target_type === 'comment') {
          await manager.query(
            `UPDATE community_comments SET moderation_status = 'removed', updated_at = now()
             WHERE id = $1`,
            [report.target_id],
          );
        } else {
          throw new BadRequestException('COMMUNITY_REMOVE_CONTENT_INVALID_TARGET');
        }
      } else if (dto.action === 'ban_account') {
        if (!report.target_account_id) {
          throw new BadRequestException('COMMUNITY_BAN_TARGET_UNKNOWN');
        }
        await manager.query(
          `INSERT INTO community_bans
             (id, created_at, updated_at, account_id, reason, banned_by)
           VALUES (gen_random_uuid(), now(), now(), $1, $2, $3)
           ON CONFLICT (account_id) WHERE deleted_at IS NULL DO NOTHING`,
          [report.target_account_id, dto.note ?? null, admin.adminId],
        );
      }

      // Đóng mọi báo cáo MỞ cùng target (gồm chính báo cáo này) với cùng kết quả.
      await manager.query(
        `UPDATE community_reports
           SET status = $1, resolved_by = $2, resolved_at = now(),
               admin_note = $3, updated_at = now()
         WHERE target_type = $4 AND target_id = $5 AND status = 'open'`,
        [outcome, admin.adminId, dto.note ?? null, report.target_type, report.target_id],
      );

      return { status: outcome };
    });
  }

  async unban(accountId: string, admin: AuthenticatedAdmin) {
    // Gỡ ban = xoá mềm ban còn hiệu lực. Idempotent: không có ban → vẫn trả false.
    void admin;
    await this.dataSource.query(
      `UPDATE community_bans SET deleted_at = now(), updated_at = now()
       WHERE account_id = $1 AND deleted_at IS NULL`,
      [accountId],
    );
    return { banned: false };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private mapReportRow(r: any) {
    return {
      id: r.id,
      createdAt: r.created_at,
      targetType: r.target_type,
      targetId: r.target_id,
      targetAccountId: r.target_account_id ?? null,
      targetAccountName: r.target_account_name ?? null,
      reporter: r.reporter_id
        ? { id: r.reporter_id, name: r.reporter_name ?? null }
        : null,
      reason: r.reason,
      note: r.note ?? null,
      status: r.status,
      resolvedBy: r.resolved_by ?? null,
      resolvedAt: r.resolved_at ?? null,
      adminNote: r.admin_note ?? null,
    };
  }

  private async loadSnapshot(
    targetType: string,
    targetId: string,
    targetAccountId: string | null,
  ) {
    if (targetType === 'post') {
      const rows = await this.dataSource.query(
        `SELECT p.id, p.content, p.audience, p.moderation_status, p.author_id,
                a.full_name AS author_name
         FROM community_posts p
         LEFT JOIN accounts a ON a.id = p.author_id
         WHERE p.id = $1`,
        [targetId],
      );
      if (!rows.length) return { type: 'post', available: false };
      const p = rows[0];
      const media = await this.dataSource.query(
        `SELECT id FROM community_post_media WHERE post_id = $1 ORDER BY position ASC`,
        [targetId],
      );
      return {
        type: 'post',
        available: true,
        content: p.content,
        audience: p.audience,
        moderationStatus: p.moderation_status,
        author: { id: p.author_id, name: p.author_name ?? null },
        mediaIds: media.map((m: any) => m.id),
      };
    }
    if (targetType === 'comment') {
      const rows = await this.dataSource.query(
        `SELECT c.id, c.content, c.moderation_status, c.author_id,
                a.full_name AS author_name
         FROM community_comments c
         LEFT JOIN accounts a ON a.id = c.author_id
         WHERE c.id = $1`,
        [targetId],
      );
      if (!rows.length) return { type: 'comment', available: false };
      const c = rows[0];
      return {
        type: 'comment',
        available: true,
        content: c.content,
        moderationStatus: c.moderation_status,
        author: { id: c.author_id, name: c.author_name ?? null },
      };
    }
    // account
    const accId = targetAccountId ?? targetId;
    const rows = await this.dataSource.query(
      `SELECT a.id, a.full_name,
              EXISTS(SELECT 1 FROM community_bans b
                WHERE b.account_id = a.id AND b.deleted_at IS NULL) AS banned
       FROM accounts a WHERE a.id = $1`,
      [accId],
    );
    if (!rows.length) return { type: 'account', available: false };
    return {
      type: 'account',
      available: true,
      account: { id: rows[0].id, name: rows[0].full_name ?? null },
      banned: rows[0].banned === true,
    };
  }
}
