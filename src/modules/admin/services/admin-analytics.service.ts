import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { vnDateString } from '../../../common/utils/vn-calendar';
import {
  eventsCteBody,
  vnDateMinus,
  vnDay,
} from './analytics-sql.util';

/**
 * Read-only product analytics for the admin console. Every query is a bounded
 * aggregate (COUNT / SUM / GROUP BY over a small windowed set) with no per-row
 * payload — safe on the live DB. No sensitive data leaves these queries: only
 * counts, dates, platform strings and app-version strings.
 *
 * "Active user" is an approximation — the apps do not record sessions — built
 * from three signals (see analytics-sql.util.eventsCteBody). Responses carry
 * `approximation: true` so the UI can disclose it.
 */
@Injectable()
export class AdminAnalyticsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private range(days: number) {
    const to = vnDateString(new Date());
    const from = vnDateMinus(to, days - 1);
    return { days, from, to };
  }

  async traffic(days: number) {
    const { from, to } = this.range(days);

    // KPI window must reach back two 30-day windows for mauPrev.
    const kpiLo = vnDateMinus(to, 59);
    const prevDay = vnDateMinus(to, 1);
    const wauFrom = vnDateMinus(to, 6);
    const mauFrom = vnDateMinus(to, 29);
    const mauPrevTo = vnDateMinus(to, 30);

    const [dailyRows, kpiRow, platformRows, versionRows, hourlyRows] =
      await Promise.all([
        this.dataSource.query(
          `WITH events AS (${eventsCteBody('$1', '$2')}),
                days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d)
           SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                  count(DISTINCT e.account_id)::int AS "activeUsers",
                  count(DISTINCT e.account_id) FILTER (WHERE e.segment = 'owner')::int AS "ownerActive",
                  count(DISTINCT e.account_id) FILTER (WHERE e.segment = 'staff')::int AS "staffActive",
                  count(*) FILTER (WHERE e.source = 'login')::int AS logins,
                  count(*) FILTER (WHERE e.source = 'checkin')::int AS "checkIns"
             FROM days
             LEFT JOIN events e ON e.d = days.d
            GROUP BY days.d
            ORDER BY days.d`,
          [from, to],
        ),
        this.dataSource.query(
          `WITH events AS (${eventsCteBody('$1', '$2')})
           SELECT
             count(DISTINCT account_id) FILTER (WHERE d = $3::date)::int AS dau,
             count(DISTINCT account_id) FILTER (WHERE d = $4::date)::int AS "dauPrev",
             count(DISTINCT account_id) FILTER (WHERE d BETWEEN $5::date AND $3::date)::int AS wau,
             count(DISTINCT account_id) FILTER (WHERE d BETWEEN $6::date AND $3::date)::int AS mau,
             count(DISTINCT account_id) FILTER (WHERE d BETWEEN $1::date AND $7::date)::int AS "mauPrev",
             count(DISTINCT account_id) FILTER (WHERE d = $3::date AND segment = 'owner')::int AS "ownerDau",
             count(DISTINCT account_id) FILTER (WHERE d BETWEEN $6::date AND $3::date AND segment = 'owner')::int AS "ownerMau",
             count(DISTINCT account_id) FILTER (WHERE d = $3::date AND segment = 'staff')::int AS "staffDau",
             count(DISTINCT account_id) FILTER (WHERE d BETWEEN $6::date AND $3::date AND segment = 'staff')::int AS "staffMau"
           FROM events`,
          [kpiLo, to, to, prevDay, wauFrom, mauFrom, mauPrevTo],
        ),
        this.dataSource.query(
          `SELECT platform, count(*)::int AS devices
             FROM user_devices
            WHERE is_active = true AND deleted_at IS NULL
            GROUP BY platform
            ORDER BY devices DESC`,
        ),
        this.dataSource.query(
          `SELECT platform, COALESCE(app_version, '—') AS "appVersion", count(*)::int AS devices
             FROM user_devices
            WHERE is_active = true AND deleted_at IS NULL
            GROUP BY platform, app_version
            ORDER BY devices DESC
            LIMIT 10`,
        ),
        this.dataSource.query(
          `WITH events AS (${eventsCteBody('$1', '$2')}),
                hours AS (SELECT generate_series(0, 23) AS hour)
           SELECT hours.hour AS hour, count(e.*)::int AS events
             FROM hours
             LEFT JOIN events e ON e.hr = hours.hour
            GROUP BY hours.hour
            ORDER BY hours.hour`,
          [from, to],
        ),
      ]);

    const k = kpiRow[0] ?? {};
    const mau = k.mau ?? 0;
    const stickiness = mau > 0 ? (k.dau ?? 0) / mau : 0;

    return {
      range: { days, from, to },
      approximation: true,
      kpis: {
        dau: k.dau ?? 0,
        wau: k.wau ?? 0,
        mau,
        stickiness,
        dauPrev: k.dauPrev ?? 0,
        mauPrev: k.mauPrev ?? 0,
      },
      byApp: {
        owner: { dau: k.ownerDau ?? 0, mau: k.ownerMau ?? 0 },
        staff: { dau: k.staffDau ?? 0, mau: k.staffMau ?? 0 },
      },
      daily: dailyRows,
      platforms: platformRows,
      appVersions: versionRows,
      hourly: hourlyRows,
    };
  }

  async growth(days: number) {
    const { from, to } = this.range(days);
    const prevFrom = vnDateMinus(from, days);
    const prevTo = vnDateMinus(from, 1);
    const active7From = vnDateMinus(to, 6);
    const active30From = vnDateMinus(to, 29);

    const [
      dailyRows,
      cumulativeRows,
      totalsRow,
      compareRow,
      storeHealthRow,
      storeSizeRows,
      accountStatusRow,
      rolesRow,
    ] = await Promise.all([
      this.dataSource.query(
        `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
              na AS (SELECT created_at::date AS d, count(*) AS c FROM accounts
                      WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date GROUP BY 1),
              ns AS (SELECT created_at::date AS d, count(*) AS c FROM stores
                      WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date GROUP BY 1),
              ne AS (SELECT created_at::date AS d, count(*) AS c FROM employee_profiles
                      WHERE deleted_at IS NULL AND employment_status <> 'pending'
                        AND created_at::date BETWEEN $1::date AND $2::date GROUP BY 1),
              ci AS (SELECT timestamp::date AS d, count(*) AS c FROM attendance_logs
                      WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date BETWEEN $1::date AND $2::date GROUP BY 1),
              ap AS (SELECT created_at::date AS d, count(*) AS c FROM store_job_applications
                      WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date GROUP BY 1)
         SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                COALESCE(na.c, 0)::int AS "newAccounts",
                COALESCE(ns.c, 0)::int AS "newStores",
                COALESCE(ne.c, 0)::int AS "newEmployees",
                COALESCE(ci.c, 0)::int AS "checkIns",
                COALESCE(ap.c, 0)::int AS applications
           FROM days
           LEFT JOIN na ON na.d = days.d
           LEFT JOIN ns ON ns.d = days.d
           LEFT JOIN ne ON ne.d = days.d
           LEFT JOIN ci ON ci.d = days.d
           LEFT JOIN ap ON ap.d = days.d
          ORDER BY days.d`,
        [from, to],
      ),
      this.dataSource.query(
        `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
              acc AS (SELECT created_at::date AS d, count(*) AS c FROM accounts WHERE deleted_at IS NULL GROUP BY 1),
              sto AS (SELECT created_at::date AS d, count(*) AS c FROM stores WHERE deleted_at IS NULL GROUP BY 1)
         SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                (SELECT COALESCE(SUM(c), 0) FROM acc WHERE acc.d <= days.d)::int AS accounts,
                (SELECT COALESCE(SUM(c), 0) FROM sto WHERE sto.d <= days.d)::int AS stores
           FROM days
          ORDER BY days.d`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT
           (SELECT count(*) FROM accounts WHERE deleted_at IS NULL)::int AS accounts,
           (SELECT count(*) FROM stores WHERE deleted_at IS NULL)::int AS stores,
           (SELECT count(DISTINCT owner_account_id) FROM stores WHERE deleted_at IS NULL)::int AS owners,
           (SELECT count(*) FROM employee_profiles
             WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL)::int AS "employedStaff"`,
      ),
      this.dataSource.query(
        `SELECT
           (SELECT count(*) FROM accounts WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date)::int AS "accCur",
           (SELECT count(*) FROM accounts WHERE deleted_at IS NULL AND created_at::date BETWEEN $3::date AND $4::date)::int AS "accPrev",
           (SELECT count(*) FROM stores WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date)::int AS "stoCur",
           (SELECT count(*) FROM stores WHERE deleted_at IS NULL AND created_at::date BETWEEN $3::date AND $4::date)::int AS "stoPrev",
           (SELECT count(*) FROM attendance_logs WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date BETWEEN $1::date AND $2::date)::int AS "ciCur",
           (SELECT count(*) FROM attendance_logs WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date BETWEEN $3::date AND $4::date)::int AS "ciPrev",
           (SELECT count(*) FROM store_job_applications WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date)::int AS "apCur",
           (SELECT count(*) FROM store_job_applications WHERE deleted_at IS NULL AND created_at::date BETWEEN $3::date AND $4::date)::int AS "apPrev"`,
        [from, to, prevFrom, prevTo],
      ),
      this.dataSource.query(
        `WITH la AS (
           SELECT store_id, max(d) AS md FROM (
             SELECT store_id, ${vnDay('occurred_at')} AS d FROM activity_logs
             UNION ALL
             SELECT store_id, timestamp::date FROM attendance_logs WHERE type = 'CHECK_IN' AND deleted_at IS NULL
           ) x GROUP BY store_id
         )
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE la.md >= $1::date)::int AS "active7d",
                count(*) FILTER (WHERE la.md >= $2::date)::int AS "active30d"
           FROM stores s
           LEFT JOIN la ON la.store_id = s.id
          WHERE s.deleted_at IS NULL`,
        [active7From, active30From],
      ),
      this.dataSource.query(
        `WITH ec AS (
           SELECT store_id, count(*) AS c FROM employee_profiles
            WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL
            GROUP BY store_id
         ),
         b AS (
           SELECT CASE
                    WHEN COALESCE(ec.c, 0) = 0 THEN '0'
                    WHEN ec.c <= 5 THEN '1-5'
                    WHEN ec.c <= 15 THEN '6-15'
                    WHEN ec.c <= 30 THEN '16-30'
                    ELSE '30+'
                  END AS bucket
             FROM stores s
             LEFT JOIN ec ON ec.store_id = s.id
            WHERE s.deleted_at IS NULL
         )
         SELECT bucket, count(*)::int AS stores FROM b GROUP BY bucket`,
      ),
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE status = 'active')::int AS active,
           count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
           count(*) FILTER (WHERE status = 'unverified')::int AS unverified
         FROM accounts WHERE deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `WITH o AS (SELECT DISTINCT owner_account_id AS id FROM stores WHERE deleted_at IS NULL),
              st AS (SELECT DISTINCT account_id AS id FROM employee_profiles
                      WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL),
              t AS (
                SELECT a.id,
                       (a.id IN (SELECT id FROM o)) AS "isO",
                       (a.id IN (SELECT id FROM st)) AS "isS"
                  FROM accounts a WHERE a.deleted_at IS NULL
              )
         SELECT
           count(*) FILTER (WHERE "isO" AND NOT "isS")::int AS "ownersOnly",
           count(*) FILTER (WHERE "isS" AND NOT "isO")::int AS "staffOnly",
           count(*) FILTER (WHERE "isO" AND "isS")::int AS both,
           count(*) FILTER (WHERE NOT "isO" AND NOT "isS")::int AS neither
         FROM t`,
      ),
    ]);

    const c = compareRow[0] ?? {};
    const health = storeHealthRow[0] ?? { total: 0, active7d: 0, active30d: 0 };
    const sizeOrder = ['0', '1-5', '6-15', '16-30', '30+'];
    const sizeMap = new Map<string, number>(
      storeSizeRows.map((r: { bucket: string; stores: number }) => [r.bucket, r.stores]),
    );

    return {
      range: { days, from, to },
      daily: dailyRows,
      cumulative: cumulativeRows,
      totals: totalsRow[0] ?? { accounts: 0, stores: 0, owners: 0, employedStaff: 0 },
      periodCompare: {
        newAccounts: { current: c.accCur ?? 0, previous: c.accPrev ?? 0 },
        newStores: { current: c.stoCur ?? 0, previous: c.stoPrev ?? 0 },
        checkIns: { current: c.ciCur ?? 0, previous: c.ciPrev ?? 0 },
        applications: { current: c.apCur ?? 0, previous: c.apPrev ?? 0 },
      },
      storeHealth: {
        active7d: health.active7d,
        active30d: health.active30d,
        dormant: Math.max(0, health.total - health.active30d),
        total: health.total,
      },
      storeSize: sizeOrder.map((bucket) => ({ bucket, stores: sizeMap.get(bucket) ?? 0 })),
      accountStatus: accountStatusRow[0] ?? { active: 0, blocked: 0, unverified: 0 },
      roles: rolesRow[0] ?? { ownersOnly: 0, staffOnly: 0, both: 0, neither: 0 },
    };
  }
}
