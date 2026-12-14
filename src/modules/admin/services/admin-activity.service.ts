import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ActivityQueryDto } from '../dto/activity-query.dto';
import { vnDateString } from '../../../common/utils/vn-calendar';
import { vnDateMinus, vnDay } from './analytics-sql.util';

/**
 * Read-only view over `activity_logs` (store business actions). `params` is
 * NEVER returned — it may hold display data we do not need and must not widen
 * the admin surface. The table has no `deleted_at` (append-only), so no soft
 * delete filter applies.
 */
@Injectable()
export class AdminActivityService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async list(query: ActivityQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = [];

    if (query.storeId) {
      params.push(query.storeId);
      where.push(`al.store_id = $${params.length}`);
    }
    if (query.actorRole) {
      params.push(query.actorRole);
      where.push(`al.actor_role = $${params.length}`);
    }
    if (query.action) {
      params.push(query.action);
      where.push(`al.action = $${params.length}`);
    }
    if (query.from) {
      params.push(query.from);
      where.push(`${vnDay('al.occurred_at')} >= $${params.length}::date`);
    }
    if (query.to) {
      params.push(query.to);
      where.push(`${vnDay('al.occurred_at')} <= $${params.length}::date`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c FROM activity_logs al ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT al.id, al.occurred_at AS "occurredAt", al.action,
              al.resource_type AS "resourceType", al.actor_role AS "actorRole",
              a.full_name AS "actorName",
              al.store_id AS "storeId", st.name AS "storeName"
         FROM activity_logs al
         LEFT JOIN accounts a ON a.id = al.actor_account_id
         LEFT JOIN stores st ON st.id = al.store_id
         ${whereSql}
        ORDER BY al.occurred_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }

  async stats(days: number) {
    const to = vnDateString(new Date());
    const from = vnDateMinus(to, days - 1);

    const [dailyRows, topActionRows] = await Promise.all([
      this.dataSource.query(
        `WITH days AS (SELECT generate_series($1::date, $2::date, interval '1 day')::date AS d),
              a AS (SELECT ${vnDay('occurred_at')} AS d,
                           count(*) FILTER (WHERE actor_role = 'owner') AS owner,
                           count(*) FILTER (WHERE actor_role = 'staff') AS staff,
                           count(*) FILTER (WHERE actor_role = 'system') AS system
                      FROM activity_logs
                     WHERE ${vnDay('occurred_at')} BETWEEN $1::date AND $2::date
                     GROUP BY 1)
         SELECT to_char(days.d, 'YYYY-MM-DD') AS date,
                COALESCE(a.owner, 0)::int AS owner,
                COALESCE(a.staff, 0)::int AS staff,
                COALESCE(a.system, 0)::int AS system
           FROM days
           LEFT JOIN a ON a.d = days.d
          ORDER BY days.d`,
        [from, to],
      ),
      this.dataSource.query(
        `SELECT action, count(*)::int AS count
           FROM activity_logs
          WHERE ${vnDay('occurred_at')} BETWEEN $1::date AND $2::date
          GROUP BY action
          ORDER BY count DESC
          LIMIT 10`,
        [from, to],
      ),
    ]);

    return { range: { days, from, to }, daily: dailyRows, topActions: topActionRows };
  }
}
