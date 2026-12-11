import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { PaginationQueryDto } from '../dto/pagination-query.dto';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import { likeContains } from './ilike.util';
import { vnDateString, vnMonthOf } from '../../../common/utils/vn-calendar';

const STORE_STATUSES = ['active', 'inactive'];

@Injectable()
export class AdminStoresService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async list(query: PaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = ['s.deleted_at IS NULL'];

    if (query.search) {
      params.push(likeContains(query.search));
      where.push(`s.name ILIKE $${params.length} ESCAPE '\\'`);
    }
    if (query.status && STORE_STATUSES.includes(query.status)) {
      params.push(query.status);
      where.push(`s.status = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c FROM stores s WHERE ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.status, s.created_at AS "createdAt",
              o.full_name AS "ownerName", o.phone AS "ownerPhone",
              COALESCE(e.cnt, 0)::int AS "employedCount"
         FROM stores s
         LEFT JOIN accounts o ON o.id = s.owner_account_id
         LEFT JOIN (
           SELECT store_id, count(*) AS cnt FROM employee_profiles
           WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL
           GROUP BY store_id
         ) e ON e.store_id = s.id
        WHERE ${whereSql}
        ORDER BY s.created_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }

  async detail(id: string) {
    const storeRows = await this.dataSource.query(
      `SELECT s.id, s.name, s.status, s.created_at AS "createdAt",
              s.city, s.ward, s.address_line AS "addressLine", s.phone,
              o.id AS "ownerId", o.full_name AS "ownerName", o.phone AS "ownerPhone",
              o.email AS "ownerEmail", o.status AS "ownerStatus"
         FROM stores s
         LEFT JOIN accounts o ON o.id = s.owner_account_id
        WHERE s.id = $1 AND s.deleted_at IS NULL`,
      [id],
    );
    if (!storeRows.length) {
      throw new NotFoundException('STORE_NOT_FOUND');
    }
    const s = storeRows[0];

    const now = new Date();
    const vnToday = vnDateString(now);
    const windowStart = new Date(`${vnToday}T00:00:00+07:00`);
    windowStart.setDate(windowStart.getDate() - 29);
    const monthKey = vnMonthOf(now).key;

    const [countsRow, attendanceRow, payrollRow, employees] = await Promise.all([
      this.dataSource.query(
        `SELECT
           (SELECT count(*)::int FROM employee_profiles
              WHERE store_id = $1 AND employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL) AS employed,
           (SELECT count(*)::int FROM store_job_applications
              WHERE store_id = $1 AND status = 'PENDING' AND deleted_at IS NULL) AS "pendingApplications",
           (SELECT count(*)::int FROM store_job_postings
              WHERE store_id = $1 AND status = 'PUBLISHED' AND deleted_at IS NULL) AS "publishedPostings"`,
        [id],
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS "checkIns",
                count(DISTINCT employee_profile_id)::int AS "distinctStaff"
           FROM attendance_logs
          WHERE store_id = $1 AND type = 'CHECK_IN' AND timestamp >= $2`,
        [id, windowStart],
      ),
      this.dataSource.query(
        `SELECT COALESCE(estimated_payment, 0)::float8 AS "estimatedTotal"
           FROM monthly_payrolls WHERE store_id = $1 AND month = $2::date AND deleted_at IS NULL`,
        [id, monthKey],
      ),
      this.dataSource.query(
        `SELECT ep.id AS "profileId", ep.account_id AS "accountId",
                a.full_name AS "fullName", a.phone AS phone,
                ep.employment_status AS "employmentStatus", ep.joined_at AS "joinedAt"
           FROM employee_profiles ep
           LEFT JOIN accounts a ON a.id = ep.account_id
          WHERE ep.store_id = $1
            AND ep.employment_status IN ('active','probation','on_leave')
            AND ep.deleted_at IS NULL
          ORDER BY ep.created_at DESC
          LIMIT 200`,
        [id],
      ),
    ]);

    const counts = countsRow[0] ?? {
      employed: 0,
      pendingApplications: 0,
      publishedPostings: 0,
    };

    return {
      store: {
        id: s.id,
        name: s.name,
        status: s.status,
        createdAt: s.createdAt,
        phone: s.phone ?? null,
        address: { city: s.city ?? null, ward: s.ward ?? null, addressLine: s.addressLine ?? null },
        owner: s.ownerId
          ? {
              id: s.ownerId,
              fullName: s.ownerName ?? null,
              phone: s.ownerPhone ?? null,
              email: s.ownerEmail ?? null,
              status: s.ownerStatus,
            }
          : null,
      },
      counts,
      attendance30d: {
        checkIns: attendanceRow[0]?.checkIns ?? 0,
        distinctStaff: attendanceRow[0]?.distinctStaff ?? 0,
      },
      payrollCurrentMonth: {
        month: vnMonthOf(now).label,
        estimatedTotal: payrollRow[0]?.estimatedTotal ?? 0,
      },
      employees,
    };
  }

  async setStatus(
    id: string,
    targetStatus: 'active' | 'inactive',
    admin: AuthenticatedAdmin,
  ) {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const rows = await manager.query(
        `SELECT id, status FROM stores WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      if (!rows.length) {
        throw new NotFoundException('STORE_NOT_FOUND');
      }
      const current: string = rows[0].status;
      if (current === targetStatus) {
        return { id, status: current, changed: false };
      }
      await manager.query(`UPDATE stores SET status = $1 WHERE id = $2`, [
        targetStatus,
        id,
      ]);
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: targetStatus === 'inactive' ? 'store.pause' : 'store.resume',
        targetType: 'store',
        targetId: id,
        details: { from: current, to: targetStatus },
      });
      return { id, status: targetStatus, changed: true };
    });
  }
}
