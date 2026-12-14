import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ScopedPaginationQueryDto } from '../dto/scoped-pagination-query.dto';
import { likeContains } from './ilike.util';
import { vnDateString } from '../../../common/utils/vn-calendar';
import { vnDateMinus, vnDay } from './analytics-sql.util';
import { EMPLOYEE_ROW_SELECT } from './employee-detail.sql';

const EMPLOYMENT_STATUSES = [
  'active',
  'probation',
  'on_leave',
  'terminated',
  'pending',
];

@Injectable()
export class AdminEmployeesService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async list(query: ScopedPaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const windowStart = vnDateMinus(vnDateString(new Date()), 29);

    // $1 is always the 30-day window start for the attendance subquery.
    const params: unknown[] = [windowStart];
    const where: string[] = ['ep.deleted_at IS NULL'];

    if (query.search) {
      params.push(likeContains(query.search));
      const p = `$${params.length}`;
      where.push(`(a.full_name ILIKE ${p} ESCAPE '\\' OR a.phone ILIKE ${p} ESCAPE '\\')`);
    }
    if (query.status && EMPLOYMENT_STATUSES.includes(query.status)) {
      params.push(query.status);
      where.push(`ep.employment_status = $${params.length}`);
    }
    if (query.storeId) {
      params.push(query.storeId);
      where.push(`ep.store_id = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c
         FROM employee_profiles ep
         LEFT JOIN accounts a ON a.id = ep.account_id
        WHERE $1::date IS NOT NULL AND ${whereSql}`, // $1 = window start, bound for the row query; pg rejects unused params
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT ep.id AS "profileId", ep.account_id AS "accountId",
              a.full_name AS "fullName", a.phone AS phone,
              ep.store_id AS "storeId", st.name AS "storeName",
              ep.employment_status AS "employmentStatus",
              ep.joined_at AS "joinedAt", ep.created_at AS "createdAt",
              COALESCE(ci.c, 0)::int AS "checkIns30d", ci.last AS "lastCheckInAt"
         FROM employee_profiles ep
         LEFT JOIN accounts a ON a.id = ep.account_id
         LEFT JOIN stores st ON st.id = ep.store_id
         LEFT JOIN (
           SELECT employee_profile_id, count(*) AS c, max(timestamp) AS last
             FROM attendance_logs
            WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date >= $1::date
            GROUP BY employee_profile_id
         ) ci ON ci.employee_profile_id = ep.id
        WHERE ${whereSql}
        ORDER BY ep.created_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }

  async stats() {
    const to = vnDateString(new Date());
    const from90 = vnDateMinus(to, 89);
    const from30 = vnDateMinus(to, 29);

    const [byStatusRow, joinedRows, topStoresRows, attendanceRow] =
      await Promise.all([
        this.dataSource.query(
          `SELECT
             count(*) FILTER (WHERE employment_status = 'active')::int AS active,
             count(*) FILTER (WHERE employment_status = 'probation')::int AS probation,
             count(*) FILTER (WHERE employment_status = 'on_leave')::int AS on_leave,
             count(*) FILTER (WHERE employment_status = 'terminated')::int AS terminated,
             count(*) FILTER (WHERE employment_status = 'pending')::int AS pending
           FROM employee_profiles WHERE deleted_at IS NULL`,
        ),
        this.dataSource.query(
          `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
                j AS (SELECT created_at::date AS d, count(*) AS c FROM employee_profiles
                       WHERE deleted_at IS NULL AND employment_status <> 'pending'
                         AND created_at::date BETWEEN $1::date AND $2::date GROUP BY 1),
                r AS (SELECT ${vnDay('occurred_at')} AS d, count(*) AS c FROM activity_logs
                       WHERE action = 'employee.removed'
                         AND ${vnDay('occurred_at')} BETWEEN $1::date AND $2::date GROUP BY 1)
           SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                  COALESCE(j.c, 0)::int AS joined,
                  COALESCE(r.c, 0)::int AS removed
             FROM days
             LEFT JOIN j ON j.d = days.d
             LEFT JOIN r ON r.d = days.d
            ORDER BY days.d`,
          [from90, to],
        ),
        this.dataSource.query(
          `SELECT ep.store_id AS "storeId", st.name AS "storeName", count(*)::int AS employed
             FROM employee_profiles ep
             LEFT JOIN stores st ON st.id = ep.store_id
            WHERE ep.employment_status IN ('active','probation','on_leave') AND ep.deleted_at IS NULL
            GROUP BY ep.store_id, st.name
            ORDER BY employed DESC
            LIMIT 8`,
        ),
        this.dataSource.query(
          `SELECT count(*)::int AS "checkIns",
                  count(DISTINCT employee_profile_id)::int AS "distinctStaff"
             FROM attendance_logs
            WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date >= $1::date`,
          [from30],
        ),
      ]);

    const att = attendanceRow[0] ?? { checkIns: 0, distinctStaff: 0 };
    return {
      byStatus: byStatusRow[0] ?? {
        active: 0,
        probation: 0,
        on_leave: 0,
        terminated: 0,
        pending: 0,
      },
      joinedDaily90: joinedRows,
      topStores: topStoresRows,
      attendance30d: {
        checkIns: att.checkIns,
        distinctStaff: att.distinctStaff,
        avgPerDay: Math.round((att.checkIns / 30) * 10) / 10,
      },
    };
  }

  /**
   * One employee profile with the same rich (non-sensitive) fields as the store
   * roster, plus recent history. Attendance/shift history never carries selfie
   * URLs, face scores or GPS (see employee-detail.sql); activity never carries
   * `params`; career events expose only the action kind + date.
   */
  async detail(profileId: string) {
    const to = vnDateString(new Date());
    const windowStart = vnDateMinus(to, 29);

    const rows = await this.dataSource.query(
      `${EMPLOYEE_ROW_SELECT}
        WHERE ep.id = $2 AND ep.deleted_at IS NULL
        LIMIT 1`,
      [windowStart, profileId],
    );
    if (!rows.length) {
      throw new NotFoundException('EMPLOYEE_NOT_FOUND');
    }
    const employee = rows[0];

    const [attendanceRows, upcomingRows, activityRows, careerRows] =
      await Promise.all([
        this.dataSource.query(
          `SELECT al.id, al.timestamp AS "at", al.type, ws.shift_name AS "shiftName"
             FROM attendance_logs al
             LEFT JOIN shift_assignments sa ON sa.id = al.shift_assignment_id
             LEFT JOIN shift_slots ss ON ss.id = sa.shift_slot_id
             LEFT JOIN work_shifts ws ON ws.id = ss.work_shift_id
            WHERE al.employee_profile_id = $1 AND al.deleted_at IS NULL
            ORDER BY al.timestamp DESC
            LIMIT 20`,
          [profileId],
        ),
        this.dataSource.query(
          `SELECT sa.id, ss.work_date AS "workDate", ss.start_time AS "startTime",
                  ss.end_time AS "endTime", ws.shift_name AS "shiftName", sa.status
             FROM shift_assignments sa
             JOIN shift_slots ss ON ss.id = sa.shift_slot_id
             LEFT JOIN work_shifts ws ON ws.id = ss.work_shift_id
            WHERE sa.employee_id = $1 AND sa.deleted_at IS NULL AND ss.deleted_at IS NULL
              AND ss.work_date >= $2::date
            ORDER BY ss.work_date ASC, ss.start_time ASC NULLS LAST
            LIMIT 10`,
          [profileId, to],
        ),
        this.dataSource.query(
          `SELECT al.id, al.occurred_at AS "occurredAt", al.action,
                  al.actor_role AS "actorRole", a.full_name AS "actorName"
             FROM activity_logs al
             LEFT JOIN accounts a ON a.id = al.actor_account_id
            WHERE al.subject_employee_profile_id = $1
            ORDER BY al.occurred_at DESC
            LIMIT 20`,
          [profileId],
        ),
        this.dataSource.query(
          // employee_career_events has no "kind" column: the step's subject
          // (department / position / skill, NULL for legacy ladder steps) is
          // the meaningful label. Never select criteria_snapshot / note.
          `SELECT id, COALESCE(subject_type, 'ladder') AS action, effective_at AS "effectiveAt", subject_type AS "subjectType"
             FROM employee_career_events
            WHERE employee_profile_id = $1 AND deleted_at IS NULL
            ORDER BY effective_at DESC
            LIMIT 20`,
          [profileId],
        ),
      ]);

    return {
      employee,
      store: { id: employee.storeId, name: employee.storeName },
      attendance: attendanceRows,
      upcomingShifts: upcomingRows,
      activity: activityRows,
      careerEvents: careerRows,
    };
  }
}
