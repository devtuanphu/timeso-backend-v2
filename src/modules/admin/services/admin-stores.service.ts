import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { StoreQueryDto } from '../dto/store-query.dto';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import { likeContains } from './ilike.util';
import { vnDateString, vnMonthOf } from '../../../common/utils/vn-calendar';
import { vnDateMinus, vnLocal } from './analytics-sql.util';
import { EMPLOYEE_ROW_SELECT } from './employee-detail.sql';

const STORE_STATUSES = ['active', 'inactive'];
const STORE_SORT_SQL: Record<string, string> = {
  newest: 's.created_at DESC',
  employees: '"employedCount" DESC, s.created_at DESC',
  activity: '"lastActivityAt" DESC NULLS LAST, s.created_at DESC',
};

@Injectable()
export class AdminStoresService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async list(query: StoreQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const windowStart = vnDateMinus(vnDateString(new Date()), 29);

    // $1 is always the 30-day window start for the check-in/activity subqueries.
    const params: unknown[] = [windowStart];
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
    const orderSql = STORE_SORT_SQL[query.sort ?? 'newest'] ?? STORE_SORT_SQL.newest;

    const totalRow = await this.dataSource.query(
      // $1 (window start) is bound for the row query; reference it here too so
      // the shared params array binds cleanly (pg rejects unused parameters).
      `SELECT count(*)::int AS c FROM stores s WHERE $1::date IS NOT NULL AND ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT s.id, s.name, s.status, s.created_at AS "createdAt",
              o.full_name AS "ownerName", o.phone AS "ownerPhone",
              COALESCE(e.cnt, 0)::int AS "employedCount",
              COALESCE(ci.cnt, 0)::int AS "checkIns30d",
              COALESCE(op.cnt, 0)::int AS "openPostings",
              COALESCE(pa.cnt, 0)::int AS "pendingApplications",
              la.last AS "lastActivityAt"
         FROM stores s
         LEFT JOIN accounts o ON o.id = s.owner_account_id
         LEFT JOIN (
           SELECT store_id, count(*) AS cnt FROM employee_profiles
           WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL
           GROUP BY store_id
         ) e ON e.store_id = s.id
         LEFT JOIN (
           SELECT store_id, count(*) AS cnt FROM attendance_logs
           WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date >= $1::date
           GROUP BY store_id
         ) ci ON ci.store_id = s.id
         LEFT JOIN (
           SELECT store_id, count(*) AS cnt FROM store_job_postings
           WHERE status = 'PUBLISHED' AND deleted_at IS NULL
           GROUP BY store_id
         ) op ON op.store_id = s.id
         LEFT JOIN (
           SELECT store_id, count(*) AS cnt FROM store_job_applications
           WHERE status = 'PENDING' AND deleted_at IS NULL
           GROUP BY store_id
         ) pa ON pa.store_id = s.id
         LEFT JOIN (
           SELECT store_id, max(at) AS last FROM (
             SELECT store_id, ${vnLocal('occurred_at')} AS at FROM activity_logs
             UNION ALL
             SELECT store_id, timestamp AS at FROM attendance_logs WHERE type = 'CHECK_IN' AND deleted_at IS NULL
           ) z GROUP BY store_id
         ) la ON la.store_id = s.id
        WHERE ${whereSql}
        ORDER BY ${orderSql}
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }

  async detail(id: string) {
    // Every store column is surfaced EXCEPT `qr_code`: that value is the store's
    // check-in secret (a face/QR attendance kiosk trusts it), so it must never
    // leave the backend — expose only `hasQrCode`.
    const storeRows = await this.dataSource.query(
      `SELECT s.id, s.name, s.status, s.created_at AS "createdAt", s.updated_at AS "updatedAt",
              s.avatar_url AS "avatarUrl", s.city, s.ward, s.address_line AS "addressLine",
              s.phone, s.email, s.industry, s.tax_code AS "taxCode",
              s.employee_range_label AS "employeeRangeLabel", s.years_active_label AS "yearsActiveLabel",
              s.latitude, s.longitude, (s.qr_code IS NOT NULL) AS "hasQrCode",
              s.owner_account_id AS "ownerId", o.full_name AS "ownerName", o.phone AS "ownerPhone",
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
    // One naive VN-date window (inclusive 30 calendar days) shared by the
    // attendance30d totals and the daily30 series, so the headline number equals
    // the sum of the chart. `timestamp` is naive VN wall-clock, so compare by
    // `::date` against the same string bound rather than an instant.
    const windowStartDate = vnDateMinus(vnToday, 29);
    const next7End = vnDateMinus(vnToday, -6); // today .. today+6

    const [
      countsRow,
      attendanceRow,
      payrollRow,
      employees,
      daily30Rows,
      employeesByStatusRow,
      recruitmentRow,
      recentActivityRows,
      lastActivityRow,
      ownerActiveRow,
      departmentsRows,
      rolesRows,
      employeeTypesRows,
      workTypesRows,
      workShiftsRows,
      skillsRows,
      payroll6Rows,
      shiftCountsRow,
      postingsListRows,
    ] = await Promise.all([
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
          WHERE store_id = $1 AND type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date >= $2::date`,
        [id, windowStartDate],
      ),
      this.dataSource.query(
        `SELECT COALESCE(estimated_payment, 0)::float8 AS "estimatedTotal"
           FROM monthly_payrolls WHERE store_id = $1 AND month = $2::date AND deleted_at IS NULL`,
        [id, vnMonthOf(now).key],
      ),
      // ALL employees of the store (every status incl. pending/terminated),
      // capped at 500 — stores are small, so this returns the full roster.
      this.dataSource.query(
        `${EMPLOYEE_ROW_SELECT}
          WHERE ep.store_id = $2 AND ep.deleted_at IS NULL
          ORDER BY ep.created_at DESC
          LIMIT 500`,
        [windowStartDate, id],
      ),
      this.dataSource.query(
        `WITH days AS (SELECT generate_series($2::date, $3::date, interval '1 day')::date AS d),
              a AS (SELECT timestamp::date AS d,
                           count(*) AS c,
                           count(DISTINCT employee_profile_id) AS staff
                      FROM attendance_logs
                     WHERE store_id = $1 AND type = 'CHECK_IN' AND deleted_at IS NULL
                       AND timestamp::date BETWEEN $2::date AND $3::date
                     GROUP BY 1)
         SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                COALESCE(a.c, 0)::int AS "checkIns",
                COALESCE(a.staff, 0)::int AS "activeStaff"
           FROM days
           LEFT JOIN a ON a.d = days.d
          ORDER BY days.d`,
        [id, windowStartDate, vnToday],
      ),
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE employment_status = 'active')::int AS active,
           count(*) FILTER (WHERE employment_status = 'probation')::int AS probation,
           count(*) FILTER (WHERE employment_status = 'on_leave')::int AS on_leave,
           count(*) FILTER (WHERE employment_status = 'terminated')::int AS terminated,
           count(*) FILTER (WHERE employment_status = 'pending')::int AS pending
         FROM employee_profiles WHERE store_id = $1 AND deleted_at IS NULL`,
        [id],
      ),
      this.dataSource.query(
        `SELECT
           (SELECT count(*)::int FROM store_job_postings WHERE store_id = $1 AND status = 'PUBLISHED' AND deleted_at IS NULL) AS "postingsPublished",
           (SELECT count(*)::int FROM store_job_postings WHERE store_id = $1 AND status <> 'PUBLISHED' AND deleted_at IS NULL) AS "postingsOther",
           (SELECT count(*)::int FROM store_job_applications WHERE store_id = $1 AND status = 'PENDING' AND deleted_at IS NULL) AS "appsPending",
           (SELECT count(*)::int FROM store_job_applications WHERE store_id = $1 AND status = 'ACCEPTED' AND deleted_at IS NULL) AS "appsAccepted",
           (SELECT count(*)::int FROM store_job_applications WHERE store_id = $1 AND status = 'REJECTED' AND deleted_at IS NULL) AS "appsRejected"`,
        [id],
      ),
      this.dataSource.query(
        `SELECT al.id, al.occurred_at AS "occurredAt", al.action,
                al.actor_role AS "actorRole", a.full_name AS "actorName"
           FROM activity_logs al
           LEFT JOIN accounts a ON a.id = al.actor_account_id
          WHERE al.store_id = $1
          ORDER BY al.occurred_at DESC
          LIMIT 15`,
        [id],
      ),
      this.dataSource.query(
        `SELECT max(at) AS last FROM (
           SELECT ${vnLocal('occurred_at')} AS at FROM activity_logs WHERE store_id = $1
           UNION ALL
           SELECT timestamp AS at FROM attendance_logs WHERE store_id = $1 AND type = 'CHECK_IN' AND deleted_at IS NULL
         ) z`,
        [id],
      ),
      // Owner "last active" (approximation) over the same signal set used for
      // accounts; null-safe when the store has no owner row.
      s.ownerId
        ? this.dataSource.query(
            `SELECT max(at) AS last FROM (
               SELECT issued_at AS at FROM account_refresh_tokens WHERE account_id = $1
               UNION ALL
               SELECT (occurred_at AT TIME ZONE 'Asia/Ho_Chi_Minh') FROM activity_logs WHERE actor_account_id = $1
               UNION ALL
               SELECT att.timestamp FROM attendance_logs att
                 JOIN employee_profiles ep ON ep.id = att.employee_profile_id
                WHERE ep.account_id = $1 AND att.type = 'CHECK_IN' AND att.deleted_at IS NULL
             ) z`,
            [s.ownerId],
          )
        : Promise.resolve([{ last: null }]),
      this.dataSource.query(
        `SELECT d.id, d.name, COUNT(ep.id)::int AS employed
           FROM store_departments d
           LEFT JOIN employee_profiles ep ON ep.department_id = d.id AND ep.deleted_at IS NULL
          WHERE d.store_id = $1 AND d.deleted_at IS NULL
          GROUP BY d.id, d.name ORDER BY d.name`,
        [id],
      ),
      this.dataSource.query(
        `SELECT r.id, r.name, COUNT(ep.id)::int AS employed
           FROM store_roles r
           LEFT JOIN employee_profiles ep ON ep.store_role_id = r.id AND ep.deleted_at IS NULL
          WHERE r.store_id = $1 AND r.deleted_at IS NULL
          GROUP BY r.id, r.name ORDER BY r.name`,
        [id],
      ),
      this.dataSource.query(
        `SELECT t.id, t.name, COUNT(ep.id)::int AS employed
           FROM store_employee_types t
           LEFT JOIN employee_profiles ep ON ep.employee_type_id = t.id AND ep.deleted_at IS NULL
          WHERE t.store_id = $1 AND t.deleted_at IS NULL
          GROUP BY t.id, t.name ORDER BY t.name`,
        [id],
      ),
      this.dataSource.query(
        `SELECT w.id, w.name, COUNT(ep.id)::int AS employed
           FROM store_work_types w
           LEFT JOIN employee_profiles ep ON ep.work_type_id = w.id AND ep.deleted_at IS NULL
          WHERE w.store_id = $1 AND w.deleted_at IS NULL
          GROUP BY w.id, w.name ORDER BY w.name`,
        [id],
      ),
      this.dataSource.query(
        `SELECT ws.id, ws.shift_name AS name, ws.start_time AS "startTime", ws.end_time AS "endTime",
                COUNT(ep.id)::int AS employed
           FROM work_shifts ws
           LEFT JOIN employee_profiles ep ON ep.work_shift_id = ws.id AND ep.deleted_at IS NULL
          WHERE ws.store_id = $1 AND ws.deleted_at IS NULL
          GROUP BY ws.id, ws.shift_name, ws.start_time, ws.end_time ORDER BY ws.start_time NULLS LAST`,
        [id],
      ),
      this.dataSource.query(
        `SELECT sk.id, sk.name, COUNT(ep.id)::int AS employed
           FROM store_skills sk
           LEFT JOIN employee_profiles ep ON ep.skill_id = sk.id AND ep.deleted_at IS NULL
          WHERE sk.store_id = $1 AND sk.deleted_at IS NULL
          GROUP BY sk.id, sk.name ORDER BY sk.name`,
        [id],
      ),
      // Aggregate monthly estimated payroll for the last 6 calendar months
      // (store-level total only, never per person).
      this.dataSource.query(
        `SELECT to_char(month, 'YYYY-MM') AS month, COALESCE(estimated_payment, 0)::float8 AS "estimatedTotal"
           FROM monthly_payrolls
          WHERE store_id = $1 AND deleted_at IS NULL
            AND month >= (date_trunc('month', $2::date) - interval '5 months')::date
          ORDER BY month`,
        [id, vnToday],
      ),
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE ss.work_date BETWEEN $2::date AND $3::date)::int AS "next7Days",
           count(*) FILTER (WHERE ss.work_date BETWEEN $4::date AND $5::date)::int AS "last30Days"
           FROM shift_assignments sa
           JOIN shift_slots ss ON ss.id = sa.shift_slot_id
           JOIN employee_profiles ep ON ep.id = sa.employee_id
          WHERE ep.store_id = $1 AND sa.deleted_at IS NULL AND ss.deleted_at IS NULL`,
        [id, vnToday, next7End, windowStartDate, vnToday],
      ),
      this.dataSource.query(
        `SELECT p.id, p.title, p.position_name AS "positionName", p.status, p.quantity,
                p.published_at AS "publishedAt", p.created_at AS "createdAt",
                COALESCE(ap.total, 0)::int AS "appTotal",
                COALESCE(ap.pending, 0)::int AS "appPending",
                COALESCE(ap.accepted, 0)::int AS "appAccepted"
           FROM store_job_postings p
           LEFT JOIN (
             SELECT posting_id, count(*) AS total,
                    count(*) FILTER (WHERE status = 'PENDING') AS pending,
                    count(*) FILTER (WHERE status = 'ACCEPTED') AS accepted
               FROM store_job_applications
              WHERE posting_id IS NOT NULL AND deleted_at IS NULL
              GROUP BY posting_id
           ) ap ON ap.posting_id = p.id
          WHERE p.store_id = $1 AND p.deleted_at IS NULL
          ORDER BY p.created_at DESC
          LIMIT 50`,
        [id],
      ),
    ]);

    const counts = countsRow[0] ?? {
      employed: 0,
      pendingApplications: 0,
      publishedPostings: 0,
    };
    const rec = recruitmentRow[0] ?? {
      postingsPublished: 0,
      postingsOther: 0,
      appsPending: 0,
      appsAccepted: 0,
      appsRejected: 0,
    };

    return {
      store: {
        id: s.id,
        name: s.name,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt ?? null,
        avatarUrl: s.avatarUrl ?? null,
        phone: s.phone ?? null,
        email: s.email ?? null,
        industry: s.industry ?? null,
        taxCode: s.taxCode ?? null,
        employeeRangeLabel: s.employeeRangeLabel ?? null,
        yearsActiveLabel: s.yearsActiveLabel ?? null,
        latitude: s.latitude ?? null,
        longitude: s.longitude ?? null,
        hasQrCode: Boolean(s.hasQrCode),
        address: { city: s.city ?? null, ward: s.ward ?? null, addressLine: s.addressLine ?? null },
        owner: s.ownerId
          ? {
              id: s.ownerId,
              fullName: s.ownerName ?? null,
              phone: s.ownerPhone ?? null,
              email: s.ownerEmail ?? null,
              status: s.ownerStatus,
              lastActiveAt: ownerActiveRow[0]?.last ?? null,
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
      payroll6Months: payroll6Rows,
      shifts: {
        next7Days: shiftCountsRow[0]?.next7Days ?? 0,
        last30Days: shiftCountsRow[0]?.last30Days ?? 0,
      },
      structure: {
        departments: departmentsRows,
        roles: rolesRows,
        employeeTypes: employeeTypesRows,
        workTypes: workTypesRows,
        workShifts: workShiftsRows,
        skills: skillsRows,
      },
      employees,
      employeesCapped: employees.length >= 500,
      daily30: daily30Rows,
      employeesByStatus: employeesByStatusRow[0] ?? {
        active: 0,
        probation: 0,
        on_leave: 0,
        terminated: 0,
        pending: 0,
      },
      recruitment: {
        postings: { published: rec.postingsPublished, other: rec.postingsOther },
        applications: {
          pending: rec.appsPending,
          accepted: rec.appsAccepted,
          rejected: rec.appsRejected,
        },
        postingsList: postingsListRows.map((p: Record<string, unknown>) => ({
          id: p.id,
          title: p.title,
          positionName: p.positionName,
          status: p.status,
          quantity: p.quantity,
          publishedAt: p.publishedAt,
          createdAt: p.createdAt,
          applications: { total: p.appTotal, pending: p.appPending, accepted: p.appAccepted },
        })),
      },
      recentActivity: recentActivityRows,
      lastActivityAt: lastActivityRow[0]?.last ?? null,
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
