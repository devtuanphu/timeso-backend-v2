/**
 * Shared SQL fragments for the admin analytics endpoints.
 *
 * Timezone contract (verified against the live schema):
 * - `activity_logs.occurred_at`, `store_job_postings.*_at`,
 *   `store_job_applications.reviewed_at` are `timestamptz` (absolute instants).
 *   Their Vietnam calendar day is `(col AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`.
 * - `accounts.created_at`, `stores.created_at`, `employee_profiles.created_at`,
 *   `attendance_logs.timestamp`, `account_refresh_tokens.issued_at`,
 *   `user_devices.last_seen_at` are `timestamp` (no zone). Every one is written
 *   and read as Vietnam wall-clock in this deployment — the existing
 *   admin-stats queries already compare them directly against VN `NOW()` — so
 *   their Vietnam calendar day is just `col::date` (a date cast never applies a
 *   zone). Do NOT wrap these in `AT TIME ZONE`; that would re-interpret an
 *   already-local value and shift it by seven hours.
 */

export const VN_TZ = 'Asia/Ho_Chi_Minh';

/** Vietnam calendar date of a `timestamptz` column. */
export const vnDay = (col: string): string =>
  `(${col} AT TIME ZONE '${VN_TZ}')::date`;

/** Vietnam wall-clock (naive) instant of a `timestamptz` column. */
export const vnLocal = (col: string): string =>
  `(${col} AT TIME ZONE '${VN_TZ}')`;

/** Vietnam calendar date of a naive `timestamp` column. */
export const vnDayNaive = (col: string): string => `${col}::date`;

/**
 * The `events(account_id, d, hr, source, segment)` CTE body (without the
 * leading `events AS`). One row per activity signal used to approximate
 * sessions: app logins/refreshes, business actions, and check-ins. `lo`/`hi`
 * are SQL placeholders (e.g. `'$1'`, `'$2'`) bound to 'YYYY-MM-DD' VN dates;
 * only rows whose VN day falls in [lo, hi] are emitted.
 *
 *   segment: 'owner' | 'staff' | null
 *   source:  'login' | 'activity' | 'checkin'
 */
export const eventsCteBody = (lo: string, hi: string): string => `
  SELECT rt.account_id AS account_id,
         rt.issued_at::date AS d,
         EXTRACT(HOUR FROM rt.issued_at)::int AS hr,
         'login'::text AS source,
         CASE rt.app_type
           WHEN 'OWNER_APP' THEN 'owner'
           WHEN 'EMPLOYEE_APP' THEN 'staff'
         END AS segment
    FROM account_refresh_tokens rt
   WHERE rt.account_id IS NOT NULL
     AND rt.issued_at::date BETWEEN ${lo}::date AND ${hi}::date
  UNION ALL
  SELECT al.actor_account_id,
         ${vnDay('al.occurred_at')},
         EXTRACT(HOUR FROM ${vnLocal('al.occurred_at')})::int,
         'activity'::text,
         CASE al.actor_role WHEN 'owner' THEN 'owner' WHEN 'staff' THEN 'staff' END
    FROM activity_logs al
   WHERE al.actor_account_id IS NOT NULL
     AND ${vnDay('al.occurred_at')} BETWEEN ${lo}::date AND ${hi}::date
  UNION ALL
  SELECT ep.account_id,
         att.timestamp::date,
         EXTRACT(HOUR FROM att.timestamp)::int,
         'checkin'::text,
         'staff'::text
    FROM attendance_logs att
    JOIN employee_profiles ep ON ep.id = att.employee_profile_id
   WHERE att.type = 'CHECK_IN'
     AND att.deleted_at IS NULL
     AND att.timestamp::date BETWEEN ${lo}::date AND ${hi}::date
`;

/** Subtract `days` from a 'YYYY-MM-DD' VN date, returning 'YYYY-MM-DD'. */
export const vnDateMinus = (baseVnDate: string, days: number): string => {
  const d = new Date(`${baseVnDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
};
