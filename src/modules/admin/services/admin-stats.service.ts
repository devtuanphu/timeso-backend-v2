import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { vnDateString, vnMonthOf } from '../../../common/utils/vn-calendar';

/**
 * Dashboard aggregates. Every query is a constant-time COUNT/SUM/GROUP BY with
 * no per-row payload and no N+1 — safe to run on the live DB.
 */
@Injectable()
export class AdminStatsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async overview() {
    const now = new Date();
    const vnToday = vnDateString(now);
    const dayStart = new Date(`${vnToday}T00:00:00+07:00`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const monthKey = vnMonthOf(now).key; // 'YYYY-MM-01'

    const [
      accountRows,
      storeRows,
      ownersRow,
      staffRow,
      pendingAppsRow,
      openPostingsRow,
      checkInsRow,
      shiftAssignmentsRow,
      newAccountsRow,
      newStoresRow,
      payrollRow,
    ] = await Promise.all([
      this.dataSource.query(
        `SELECT status, count(*)::int AS c FROM accounts WHERE deleted_at IS NULL GROUP BY status`,
      ),
      this.dataSource.query(
        `SELECT status, count(*)::int AS c FROM stores WHERE deleted_at IS NULL GROUP BY status`,
      ),
      this.dataSource.query(
        `SELECT count(DISTINCT owner_account_id)::int AS c FROM stores WHERE deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS c FROM employee_profiles
         WHERE employment_status IN ('active','probation','on_leave') AND deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS c FROM store_job_applications WHERE status = 'PENDING' AND deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS c FROM store_job_postings WHERE status = 'PUBLISHED' AND deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS c FROM attendance_logs
         WHERE type = 'CHECK_IN' AND timestamp >= $1 AND timestamp < $2`,
        [dayStart, dayEnd],
      ),
      this.dataSource.query(
        `SELECT count(*)::int AS c FROM shift_assignments sa
         JOIN shift_slots ss ON ss.id = sa.shift_slot_id
         WHERE ss.work_date = $1 AND sa.deleted_at IS NULL`,
        [vnToday],
      ),
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int  AS d7,
           count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS d30
         FROM accounts WHERE deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT
           count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int  AS d7,
           count(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days')::int AS d30
         FROM stores WHERE deleted_at IS NULL`,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(estimated_payment), 0)::float8 AS total
         FROM monthly_payrolls WHERE month = $1::date AND deleted_at IS NULL`,
        [monthKey],
      ),
    ]);

    const accounts = this.bucketStatus(accountRows, [
      'active',
      'blocked',
      'unverified',
    ]);
    const stores = this.bucketStatus(storeRows, ['active', 'inactive']);

    return {
      accounts: {
        total: accounts.total,
        active: accounts.active ?? 0,
        blocked: accounts.blocked ?? 0,
        unverified: accounts.unverified ?? 0,
      },
      stores: {
        total: stores.total,
        active: stores.active ?? 0,
        inactive: stores.inactive ?? 0,
      },
      owners: ownersRow[0]?.c ?? 0,
      employedStaff: staffRow[0]?.c ?? 0,
      pendingApplications: pendingAppsRow[0]?.c ?? 0,
      openJobPostings: openPostingsRow[0]?.c ?? 0,
      checkInsToday: checkInsRow[0]?.c ?? 0,
      shiftAssignmentsToday: shiftAssignmentsRow[0]?.c ?? 0,
      newAccounts: { last7Days: newAccountsRow[0]?.d7 ?? 0, last30Days: newAccountsRow[0]?.d30 ?? 0 },
      newStores: { last7Days: newStoresRow[0]?.d7 ?? 0, last30Days: newStoresRow[0]?.d30 ?? 0 },
      payrollCurrentMonth: { month: vnMonthOf(now).label, estimatedTotal: payrollRow[0]?.total ?? 0 },
    };
  }

  private bucketStatus(
    rows: Array<{ status: string; c: number }>,
    keys: string[],
  ): Record<string, number> {
    const out: Record<string, number> = { total: 0 };
    for (const k of keys) out[k] = 0;
    for (const r of rows) {
      out[r.status] = r.c;
      out.total += r.c;
    }
    return out;
  }
}
