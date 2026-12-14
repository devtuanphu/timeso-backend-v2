/**
 * Shared SELECT for a "rich" employee profile row, reused by the store-detail
 * employees list and the single employee endpoint. `$1` must be bound to the
 * 30-day VN window start ('YYYY-MM-DD'); the caller appends its own filter
 * params starting at `$2` and supplies the WHERE/ORDER/LIMIT tail.
 *
 * SENSITIVE DATA DELIBERATELY EXCLUDED (AGENTS.md "Treat ... as sensitive"):
 *  - face images/embeddings and attendance selfie URLs + face match scores
 *    (attendance_logs.face_image_url/face_match_score,
 *     shift_assignments.check_in_face_url/check_out_face_url),
 *  - precise location of people (attendance_logs.checkin_latitude/longitude),
 *  - bank / finance / payment accounts (account_finance.*, store_payment_*),
 *  - national ID / CCCD documents (account_identity_documents.*),
 *  - per-person salary amounts / payslips / salary config
 *    (shift_assignments.shift_earnings, monthly payroll per person, payslip rows,
 *     store_ladder_rungs.suggested_salary),
 *  - the employee_profiles `select:false` private columns (owner_note,
 *    introduction, personal_schedule_wishes, desired_days_per_week,
 *    desired_hours_per_shift).
 * Only non-sensitive descriptive fields and aggregate 30-day counts leave here.
 * `a.avatar` (profile picture) IS allowed per the task; face-scan images are not.
 */
export const EMPLOYEE_ROW_SELECT = `
  SELECT ep.id AS "profileId", ep.account_id AS "accountId",
         a.full_name AS "fullName", a.phone AS phone, a.email AS email,
         a.gender AS gender, a.birthday AS birthday, a.avatar AS "avatarUrl",
         a.status AS "accountStatus",
         GREATEST(la.last, dev.last_seen_at) AS "lastActiveAt",
         dev.platform AS platform,
         ep.employment_status AS "employmentStatus", ep.working_status AS "workingStatus",
         et.name AS "employeeTypeName", wt.name AS "workTypeName",
         sr.name AS "storeRoleName", dp.name AS "departmentName", sk.name AS "skillName",
         ws.shift_name AS "workShiftName", ws.start_time AS "workShiftStart", ws.end_time AS "workShiftEnd",
         ep.joined_at AS "joinedAt", ep.official_start_date AS "officialStartDate",
         ep.probation_ends_at AS "probationEndsAt", ep.left_at AS "leftAt",
         tr.name AS "terminationReasonName",
         ep.work_days_per_week AS "workDaysPerWeek", ep.work_days_per_month AS "workDaysPerMonth",
         ep.fixed_days_off AS "fixedDaysOff", ep.capability_points AS "capabilityPoints",
         ep.store_id AS "storeId", st.name AS "storeName",
         COALESCE(att.c, 0)::int AS "checkIns30d", att.last AS "lastCheckInAt",
         COALESCE(sh.cnt, 0)::int AS "shiftsAssigned30d",
         COALESCE(sh.worked_minutes, 0)::int AS "workedMinutes30d",
         COALESCE(sh.late_cnt, 0)::int AS "lateCount30d",
         COALESCE(lv.c, 0)::int AS "leaveRequests30d"
    FROM employee_profiles ep
    LEFT JOIN accounts a ON a.id = ep.account_id
    LEFT JOIN stores st ON st.id = ep.store_id
    LEFT JOIN store_employee_types et ON et.id = ep.employee_type_id
    LEFT JOIN store_work_types wt ON wt.id = ep.work_type_id
    LEFT JOIN store_roles sr ON sr.id = ep.store_role_id
    LEFT JOIN store_departments dp ON dp.id = ep.department_id
    LEFT JOIN store_skills sk ON sk.id = ep.skill_id
    LEFT JOIN work_shifts ws ON ws.id = ep.work_shift_id
    LEFT JOIN employee_termination_reasons tr ON tr.id = ep.termination_reason_id
    LEFT JOIN (
      SELECT employee_profile_id, count(*) AS c, max(timestamp) AS last
        FROM attendance_logs
       WHERE type = 'CHECK_IN' AND deleted_at IS NULL AND timestamp::date >= $1::date
       GROUP BY employee_profile_id
    ) att ON att.employee_profile_id = ep.id
    LEFT JOIN (
      SELECT sa.employee_id,
             count(*) AS cnt,
             sum(sa.worked_minutes) AS worked_minutes,
             count(*) FILTER (WHERE sa.late_minutes > 0) AS late_cnt
        FROM shift_assignments sa
        JOIN shift_slots ss ON ss.id = sa.shift_slot_id
       WHERE sa.deleted_at IS NULL AND ss.deleted_at IS NULL AND ss.work_date >= $1::date
       GROUP BY sa.employee_id
    ) sh ON sh.employee_id = ep.id
    LEFT JOIN (
      SELECT employee_profile_id, count(*) AS c
        FROM employee_leave_requests
       WHERE deleted_at IS NULL AND created_at::date >= $1::date
       GROUP BY employee_profile_id
    ) lv ON lv.employee_profile_id = ep.id
    LEFT JOIN (
      SELECT account_id, max(at) AS last FROM (
        SELECT account_id, issued_at AS at FROM account_refresh_tokens WHERE account_id IS NOT NULL
        UNION ALL
        SELECT actor_account_id, (occurred_at AT TIME ZONE 'Asia/Ho_Chi_Minh') FROM activity_logs WHERE actor_account_id IS NOT NULL
        UNION ALL
        SELECT ep2.account_id, att2.timestamp FROM attendance_logs att2
          JOIN employee_profiles ep2 ON ep2.id = att2.employee_profile_id
         WHERE att2.type = 'CHECK_IN' AND att2.deleted_at IS NULL
      ) z GROUP BY account_id
    ) la ON la.account_id = ep.account_id
    LEFT JOIN (
      SELECT DISTINCT ON (user_id) user_id, platform, last_seen_at
        FROM user_devices
       WHERE user_id IS NOT NULL AND is_active = true AND deleted_at IS NULL
       ORDER BY user_id, last_seen_at DESC NULLS LAST
    ) dev ON dev.user_id = ep.account_id::text`;
