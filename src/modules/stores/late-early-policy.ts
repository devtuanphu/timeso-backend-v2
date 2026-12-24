import { ALLOWED_LATE_MINUTES_MAX } from './dto/store-timekeeping-setting.dto';
import { resolveAttendanceRules } from './attendance-rules';
import type { AttendanceRuleSettings } from './attendance-rules';

/**
 * Quy định đi muộn / về sớm của cửa hàng, sửa ở MỘT nơi: "Các khoản vi phạm"
 * (Thiết lập tính lương).
 *
 * Trước đây số phút miễn trừ có hai ô: `allowed_late_minutes` (chấm công: có
 * ghi nhận trễ không) và `calcConfig.graceMinutes` của khoản phạt (có trừ tiền
 * không). Hai lớp lọc vẫn còn vì chấm công và phiếu lương đọc hai chỗ khác
 * nhau, nhưng nay luôn được ghi cùng một số.
 */
export interface LateEarlyPolicy {
  allowedLateMinutes: number;
  allowedEarlyLeaveMinutes: number;
  /** false = tính đủ công dù đi muộn / về sớm. */
  deductWorkTime: boolean;
}

interface FineRule {
  code?: string | null;
  isActive?: boolean;
  calcConfig?: Record<string, unknown> | null;
}

/**
 * Quy định đang có hiệu lực. Cửa hàng còn hai số khác nhau (chưa lưu lại từ
 * khi gộp): lấy số LỚN hơn, vì hai lớp lọc nối tiếp nhau nên đó đúng là số
 * phút không bị phạt hiện nay. Khoản đang tắt không phạt ai: bỏ qua số của nó.
 */
export function effectiveLateEarlyPolicy(
  setting: AttendanceRuleSettings | null | undefined,
  fines: FineRule[],
): LateEarlyPolicy {
  const rules = resolveAttendanceRules(setting);
  const merged = (code: 'LATE' | 'EARLY', attendanceMinutes: number) => {
    const fine = fines.find((r) => r.code === code && r.isActive !== false);
    const fineMinutes = Number(fine?.calcConfig?.graceMinutes) || 0;
    return Math.min(
      ALLOWED_LATE_MINUTES_MAX,
      Math.max(attendanceMinutes, Math.round(fineMinutes)),
    );
  };
  return {
    allowedLateMinutes: merged('LATE', rules.graceMinutes),
    allowedEarlyLeaveMinutes: merged('EARLY', rules.earlyGraceMinutes),
    deductWorkTime: !rules.creditLateEarly,
  };
}

/** Khoản phạt đi muộn / về sớm mang đúng số phút miễn trừ của quy định. */
export function withPolicyGrace<T extends FineRule>(
  fines: T[],
  policy: LateEarlyPolicy,
): T[] {
  const minutesOf: Record<string, number> = {
    LATE: policy.allowedLateMinutes,
    EARLY: policy.allowedEarlyLeaveMinutes,
  };
  return fines.map((rule) =>
    rule.calcConfig && rule.code && rule.code in minutesOf
      ? {
          ...rule,
          calcConfig: { ...rule.calcConfig, graceMinutes: minutesOf[rule.code] },
        }
      : rule,
  );
}

/** Các cột chấm công của quy định (hai cờ cũ trái nghĩa nhau, ghi cả hai). */
export const timekeepingColumnsOf = (policy: LateEarlyPolicy) => ({
  allowedLateMinutes: policy.allowedLateMinutes,
  allowedEarlyLeaveMinutes: policy.allowedEarlyLeaveMinutes,
  deductWorkTimeIfLate: policy.deductWorkTime,
  countFullTimeIfLate: !policy.deductWorkTime,
});
