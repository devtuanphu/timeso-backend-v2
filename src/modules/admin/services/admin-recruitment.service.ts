import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { PaginationQueryDto } from '../dto/pagination-query.dto';
import { ScopedPaginationQueryDto } from '../dto/scoped-pagination-query.dto';
import { likeContains } from './ilike.util';
import { vnDateString } from '../../../common/utils/vn-calendar';
import { vnDateMinus, vnDay } from './analytics-sql.util';

const POSTING_STATUSES = ['DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED'];
const APPLICATION_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'];

@Injectable()
export class AdminRecruitmentService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async stats(days: number) {
    const to = vnDateString(new Date());
    const from = vnDateMinus(to, days - 1);

    const [funnelRow, decisionRow, postingsRow, dailyRows, byStoreRows, sourceRow] =
      await Promise.all([
        this.dataSource.query(
          `SELECT
             count(*)::int AS applied,
             count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
             count(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted,
             count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected,
             count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled
           FROM store_job_applications
          WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date`,
          [from, to],
        ),
        this.dataSource.query(
          // created_at is naive VN wall-clock; reviewed_at is timestamptz. Make
          // created_at an absolute instant (interpret it in VN) before the diff,
          // else Postgres casts it in the session zone and skews the hours.
          `SELECT COALESCE(
                    avg(EXTRACT(EPOCH FROM (reviewed_at - (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh'))) / 3600.0)
                    FILTER (WHERE reviewed_at IS NOT NULL), 0)::float8 AS "avgDecisionHours"
           FROM store_job_applications
          WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date`,
          [from, to],
        ),
        this.dataSource.query(
          `SELECT
             count(*) FILTER (WHERE status = 'DRAFT')::int AS draft,
             count(*) FILTER (WHERE status = 'PUBLISHED')::int AS published,
             count(*) FILTER (WHERE status = 'PAUSED')::int AS paused,
             count(*) FILTER (WHERE status = 'CLOSED')::int AS closed
           FROM store_job_postings WHERE deleted_at IS NULL`,
        ),
        this.dataSource.query(
          `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
                a AS (SELECT created_at::date AS d,
                             count(*) AS applications,
                             count(*) FILTER (WHERE status = 'ACCEPTED') AS accepted,
                             count(*) FILTER (WHERE status = 'REJECTED') AS rejected
                        FROM store_job_applications
                       WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date
                       GROUP BY 1)
           SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                  COALESCE(a.applications, 0)::int AS applications,
                  COALESCE(a.accepted, 0)::int AS accepted,
                  COALESCE(a.rejected, 0)::int AS rejected
             FROM days
             LEFT JOIN a ON a.d = days.d
            ORDER BY days.d`,
          [from, to],
        ),
        this.dataSource.query(
          `SELECT ja.store_id AS "storeId", st.name AS "storeName",
                  count(*)::int AS applications,
                  count(*) FILTER (WHERE ja.status = 'ACCEPTED')::int AS accepted
             FROM store_job_applications ja
             LEFT JOIN stores st ON st.id = ja.store_id
            WHERE ja.deleted_at IS NULL AND ja.created_at::date BETWEEN $1::date AND $2::date
            GROUP BY ja.store_id, st.name
            ORDER BY applications DESC
            LIMIT 8`,
          [from, to],
        ),
        this.dataSource.query(
          `SELECT
             count(*) FILTER (WHERE posting_id IS NOT NULL)::int AS "withPosting",
             count(*) FILTER (WHERE posting_id IS NULL)::int AS "storeLevel"
           FROM store_job_applications
          WHERE deleted_at IS NULL AND created_at::date BETWEEN $1::date AND $2::date`,
          [from, to],
        ),
      ]);

    const f = funnelRow[0] ?? {
      applied: 0,
      pending: 0,
      accepted: 0,
      rejected: 0,
      cancelled: 0,
    };
    const decided = f.accepted + f.rejected;

    return {
      range: { days, from, to },
      funnel: f,
      acceptanceRate: decided > 0 ? f.accepted / decided : 0,
      // Keep full precision: the UI formats minutes/hours/days, and rounding to
      // one decimal here would show a 6-minute decision as 0.1h → "0".
      avgDecisionHours: decisionRow[0]?.avgDecisionHours ?? 0,
      postings: postingsRow[0] ?? { draft: 0, published: 0, paused: 0, closed: 0 },
      daily: dailyRows,
      byStore: byStoreRows,
      source: sourceRow[0] ?? { withPosting: 0, storeLevel: 0 },
    };
  }

  async postings(query: PaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = ['p.deleted_at IS NULL'];

    if (query.search) {
      params.push(likeContains(query.search));
      const p = `$${params.length}`;
      where.push(
        `(p.title ILIKE ${p} ESCAPE '\\' OR p.position_name ILIKE ${p} ESCAPE '\\' OR st.name ILIKE ${p} ESCAPE '\\')`,
      );
    }
    if (query.status && POSTING_STATUSES.includes(query.status)) {
      params.push(query.status);
      where.push(`p.status = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c
         FROM store_job_postings p
         LEFT JOIN stores st ON st.id = p.store_id
        WHERE ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT p.id, p.title, p.position_name AS "positionName",
              p.store_id AS "storeId", st.name AS "storeName",
              p.status, p.quantity, p.job_type AS "jobType",
              p.salary_min::float8 AS "salaryMin", p.salary_max::float8 AS "salaryMax",
              p.salary_method AS "salaryMethod",
              p.published_at AS "publishedAt", p.created_at AS "createdAt",
              COALESCE(ap.total, 0)::int AS "appTotal",
              COALESCE(ap.pending, 0)::int AS "appPending",
              COALESCE(ap.accepted, 0)::int AS "appAccepted",
              COALESCE(ap.rejected, 0)::int AS "appRejected"
         FROM store_job_postings p
         LEFT JOIN stores st ON st.id = p.store_id
         LEFT JOIN (
           SELECT posting_id,
                  count(*) AS total,
                  count(*) FILTER (WHERE status = 'PENDING') AS pending,
                  count(*) FILTER (WHERE status = 'ACCEPTED') AS accepted,
                  count(*) FILTER (WHERE status = 'REJECTED') AS rejected
             FROM store_job_applications
            WHERE posting_id IS NOT NULL AND deleted_at IS NULL
            GROUP BY posting_id
         ) ap ON ap.posting_id = p.id
        WHERE ${whereSql}
        ORDER BY p.created_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    const items = rows.map(
      (r: Record<string, unknown>) => ({
        id: r.id,
        title: r.title,
        positionName: r.positionName,
        storeId: r.storeId,
        storeName: r.storeName,
        status: r.status,
        quantity: r.quantity,
        jobType: r.jobType,
        salaryMin: r.salaryMin,
        salaryMax: r.salaryMax,
        salaryMethod: r.salaryMethod,
        publishedAt: r.publishedAt,
        createdAt: r.createdAt,
        applications: {
          total: r.appTotal,
          pending: r.appPending,
          accepted: r.appAccepted,
          rejected: r.appRejected,
        },
      }),
    );

    return { items, total, page, limit };
  }

  async applications(query: ScopedPaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = ['ja.deleted_at IS NULL'];

    if (query.search) {
      params.push(likeContains(query.search));
      const p = `$${params.length}`;
      where.push(
        `(ja.full_name ILIKE ${p} ESCAPE '\\' OR st.name ILIKE ${p} ESCAPE '\\' OR ja.posting_title ILIKE ${p} ESCAPE '\\')`,
      );
    }
    if (query.status && APPLICATION_STATUSES.includes(query.status)) {
      params.push(query.status);
      where.push(`ja.status = $${params.length}`);
    }
    if (query.storeId) {
      params.push(query.storeId);
      where.push(`ja.store_id = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c
         FROM store_job_applications ja
         LEFT JOIN stores st ON st.id = ja.store_id
        WHERE ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT ja.id, ja.store_id AS "storeId", st.name AS "storeName",
              ja.posting_id AS "postingId", ja.posting_title AS "postingTitle",
              ja.full_name AS "applicantName",
              -- Contact cleared by the retention job: never surface a stale phone.
              CASE WHEN ja.contact_redacted_at IS NULL THEN ja.phone ELSE NULL END AS "applicantPhone",
              ja.status, ja.created_at AS "createdAt", ja.reviewed_at AS "reviewedAt"
         FROM store_job_applications ja
         LEFT JOIN stores st ON st.id = ja.store_id
        WHERE ${whereSql}
        ORDER BY ja.created_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }
}
