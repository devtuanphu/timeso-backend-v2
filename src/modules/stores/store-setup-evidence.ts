import type { StoreApprovalSetting } from './entities/store-approval-setting.entity';
import type { StoreEmployeeType } from './entities/store-employee-type.entity';
import type { StoreLadderRung } from './entities/store-ladder-rung.entity';
import {
  PayrollRuleCategory,
  type StorePayrollRule,
} from './entities/store-payroll-rule.entity';
import {
  PayrollCalculationMethod,
  type StorePayrollSetting,
} from './entities/store-payroll-setting.entity';
import type { StoreProbationSetting } from './entities/store-probation-setting.entity';
import type { StoreShiftConfig } from './entities/store-shift-config.entity';
import type { StoreTimekeepingSetting } from './entities/store-timekeeping-setting.entity';
import type { WorkShift } from './entities/work-shift.entity';
import { CUSTOM_SHIFT_NOTE } from './custom-shift-request.utils';
import {
  DEFAULT_APPROVAL_SETTING,
  DEFAULT_BENEFIT_RULES,
  DEFAULT_BENEFIT_VALUE,
  DEFAULT_PROBATION_POLICY,
  DEFAULT_SHIFT_CONFIG,
  DEFAULT_STORE_HOURS,
  DEFAULT_TIMEKEEPING_SETTING,
  DEFAULT_TIMEKEEPING_SHIFTS,
  SEEDED_STAGE_CODES,
} from './store-setup-defaults';

/**
 * Luật thuần: dữ liệu đang có của cửa hàng có chứng tỏ CHỦ đã thiết lập không.
 *
 * "Có dòng trong bảng" không phải bằng chứng: tạo cửa hàng là hệ thống đã gieo
 * sẵn dòng phê duyệt, lương, chấm công, thử việc và ba ca mẫu. Chỉ phần KHÁC
 * với giá trị gieo mới tính.
 */

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.filter(Boolean).length === 0);

/** Decimal của pg là chuỗi ("0.00"), simple-array rỗng có thể là null / ''. */
function sameValue(stored: unknown, fallback: unknown): boolean {
  if (isEmpty(stored) || isEmpty(fallback)) {
    return isEmpty(stored) && isEmpty(fallback);
  }
  if (Array.isArray(stored) && Array.isArray(fallback)) {
    return [...stored].sort().join() === [...fallback].sort().join();
  }
  if (typeof fallback === 'number') return Number(stored) === fallback;
  return stored === fallback;
}

function differsFrom(row: object, defaults: object): boolean {
  const stored = row as Record<string, unknown>;
  return Object.entries(defaults).some(
    ([key, fallback]) => !sameValue(stored[key], fallback),
  );
}

const hhmm = (time: string | null | undefined) => (time ?? '').slice(0, 5);

export function isProbationPolicyCustomized(
  row: StoreProbationSetting,
): boolean {
  return (
    differsFrom(row, DEFAULT_PROBATION_POLICY) || !!row.enableCompletionBonus
  );
}

/**
 * Giai đoạn do chủ tạo hoặc đã sửa. Migration gieo sẵn "Thử việc" và "Chính
 * thức" cho cửa hàng cũ với created_at = updated_at; để nguyên thì chưa tính.
 */
export function isOwnerStage(
  rung: Pick<StoreLadderRung, 'createdAt' | 'updatedAt'>,
  type: Pick<StoreEmployeeType, 'code'> | null | undefined,
): boolean {
  if (!type) return false;
  if (!type.code || !SEEDED_STAGE_CODES.has(type.code)) return true;
  return (
    new Date(rung.updatedAt).getTime() > new Date(rung.createdAt).getTime()
  );
}

export function isShiftConfigCustomized(row: StoreShiftConfig): boolean {
  return (
    differsFrom(row, DEFAULT_SHIFT_CONFIG) ||
    hhmm(row.openTime) !== hhmm(DEFAULT_STORE_HOURS.openTime) ||
    hhmm(row.closeTime) !== hhmm(DEFAULT_STORE_HOURS.closeTime)
  );
}

/**
 * Quy định đi muộn / về sớm bị bỏ qua: nó được sửa ở Thiết lập tính lương, lưu
 * lương không có nghĩa là đã thiết lập ca làm & chấm công.
 */
export function isTimekeepingCustomized(row: StoreTimekeepingSetting): boolean {
  const {
    allowedLateMinutes: _late,
    allowedEarlyLeaveMinutes: _early,
    deductWorkTimeIfLate: _deduct,
    countFullTimeIfLate: _full,
    ...defaults
  } = DEFAULT_TIMEKEEPING_SETTING;
  return differsFrom(row, defaults);
}

/** Ca của chủ: không phải ba ca mẫu còn nguyên, không phải ca nhân viên đề xuất. */
export function isOwnerWorkShift(
  shift: Pick<WorkShift, 'shiftName' | 'startTime' | 'endTime' | 'note'>,
): boolean {
  if (shift.note === CUSTOM_SHIFT_NOTE) return false;
  return !DEFAULT_TIMEKEEPING_SHIFTS.some(
    (seed) =>
      seed.shiftName === shift.shiftName &&
      hhmm(seed.startTime) === hhmm(shift.startTime) &&
      hhmm(seed.endTime) === hhmm(shift.endTime),
  );
}

/**
 * `personnelWarningHours` bị bỏ qua: ô đó nằm ở màn Ca làm & chấm công, sửa nó
 * không có nghĩa là đã thiết lập phê duyệt.
 */
export function isApprovalCustomized(row: StoreApprovalSetting): boolean {
  const { personnelWarningHours: _ignored, ...defaults } =
    DEFAULT_APPROVAL_SETTING;
  return (
    differsFrom(row, defaults) || !!row.primaryApproverId || !!row.backupApproverId
  );
}

/** Lần lưu phê duyệt có đụng tới ô nào ngoài "cảnh báo thiếu người" không. */
export function touchesApprovalSetup(body: object | null | undefined): boolean {
  return Object.entries(body ?? {}).some(
    ([key, value]) => key !== 'personnelWarningHours' && value !== undefined,
  );
}

export function isPayrollSettingCustomized(row: StorePayrollSetting): boolean {
  return (
    row.calculationMethod !== PayrollCalculationMethod.FLEXIBLE ||
    !!row.priorityCalcType ||
    Number(row.priorityCalcValue) > 0 ||
    !!row.alternativeCalcType ||
    Number(row.alternativeCalcValue) > 0
  );
}

/**
 * Khoản thưởng / phạt / phúc lợi do chủ đặt. Không tính: khoản hệ thống "Ghi
 * nhận khác", thưởng / phạt kiểu cũ đang tắt (bản gieo đã bị
 * deactivate_seeded_payroll_rules.sql thu hồi), phúc lợi gieo còn nguyên.
 */
export function isOwnerPayrollRule(
  rule: Pick<
    StorePayrollRule,
    'category' | 'ruleType' | 'calcMode' | 'isActive' | 'value'
  >,
  systemRuleType: string,
): boolean {
  if (rule.ruleType === systemRuleType) return false;
  if (rule.category === PayrollRuleCategory.BENEFIT) {
    const seeded = DEFAULT_BENEFIT_RULES.some(
      (seed) => seed.ruleType === rule.ruleType,
    );
    return !seeded || Number(rule.value) !== DEFAULT_BENEFIT_VALUE;
  }
  return rule.isActive || !!rule.calcMode;
}
