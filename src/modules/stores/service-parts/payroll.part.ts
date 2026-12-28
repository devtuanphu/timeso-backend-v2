import {
  DEFAULT_BENEFIT_RULES,
  DEFAULT_BENEFIT_VALUE,
} from '../store-setup-defaults';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { RequestApproverType } from '../entities/store-request-approver.entity';
import { redactDecisionReasons } from '../approver-list-views';
import {
  Between,
  In,
  IsNull,
  MoreThan,
  MoreThanOrEqual,
  LessThanOrEqual,
  Not,
  EntityManager,
  Repository,
} from 'typeorm';
import { isUUID } from 'class-validator';
import {
  CreateEmployeeSalaryDto,
  UpdateEmployeeSalaryDto,
} from '../dto/employee-salary-write.dto';
import {
  CreateEmployeePaymentHistoryDto,
  UpdateEmployeePaymentHistoryDto,
} from '../dto/employee-payment-history.dto';
import { join, resolve, isAbsolute } from 'path';
import { mkdir, writeFile, unlink, access } from 'fs/promises';
import { randomUUID } from 'crypto';
import * as QRCode from 'qrcode';
import { formatVnNumber } from '../../../common/utils/money';
import { buildVietQrPayload } from '../payroll/vietqr';
import { resolveBankBin } from '../payroll/napas-banks';
import {
  RECEIPT_DIR,
  isSafeReceiptFilename,
  receiptContentType,
  receiptUrl,
  receiptImageCorrupt,
  receiptImageInvalid,
} from '../payroll/receipt-upload';
import {
  detectImageExtension,
  stripImageMetadata,
} from '../../chat-groups/group-avatar-upload';
import {
  SalaryAdjustment,
  AdjustmentType,
  SalaryChangeType,
} from '../entities/salary-adjustment.entity';
import { EmployeePaymentHistory } from '../entities/employee-payment-history.entity';
import { StorePaymentAccount } from '../entities/store-payment-account.entity';
import { StoreStatus } from '../entities/store.entity';
import {
  EmployeeProfile,
  EmploymentStatus,
} from '../entities/employee-profile.entity';
import {
  EmployeeContract,
  PaymentType,
} from '../entities/employee-contract.entity';
import { MonthlyPayroll } from '../entities/monthly-payroll.entity';
import { StoreProbationSetting } from '../entities/store-probation-setting.entity';
import {
  PayslipBuiltinRow,
  PayslipRowSign,
  PayslipRowUnit,
  StorePayslipRow,
} from '../entities/store-payslip-row.entity';
import {
  countedPayslipDeductions,
  isBuiltinRemoved,
  PAYSLIP_BUILTIN_DEFAULT_LABELS,
  payslipExtraTotals,
  payslipRowUnitOf,
  payslipRowsForEmployee,
  payslipRowsSnapshot,
  readPayslipRowsSnapshot,
  type PayslipRowsSnapshot,
} from '../payslip-rows.utils';
import { SavePayslipRowsDto } from '../dto/payslip-rows.dto';
import { SalaryConfig, ConfigStatus } from '../entities/salary-config.entity';
import {
  EmployeeSalary,
  PaymentStatus,
} from '../entities/employee-salary.entity';
import { EmployeeSalarySuspension } from '../entities/employee-salary-suspension.entity';
import { FeedbackStatus } from '../entities/feedback.entity';
import { EmployeeMonthlySummary } from '../entities/employee-monthly-summary.entity';
import {
  EmployeeLeaveRequest,
  LeaveRequestStatus,
} from '../entities/employee-leave-request.entity';
import {
  currentStintContracts,
  currentStintSql,
  stintFloor,
  stintStartVnDate,
} from '../employment-stint.utils';
import {
  ShiftAssignment,
  ShiftAssignmentStatus,
} from '../entities/shift-management.entity';
import {
  CreateStorePayrollPaymentDto,
  UpdateStorePayrollPaymentDto,
  PayrollMonthlySummaryResponseDto,
} from '../dto/store-response.dto';
import { UpdatePayrollSettingDto } from '../dto/store-payroll-setting.dto';
import { leaveCoversShift } from '../leave-coverage.utils';
import {
  SalaryAdvanceRequest,
  AdvanceRequestStatus,
} from '../entities/salary-advance-request.entity';
import { PayrollCalculationMethod } from '../entities/store-payroll-setting.entity';
import {
  StorePayrollRule,
  PayrollRuleCategory,
  PayrollCalcType,
  PayrollRuleCalcMode,
  PayrollRuleCode,
  MANUAL_PAYROLL_RULE_CODES,
  BONUS_PAYROLL_RULE_CODES,
  FINE_PAYROLL_RULE_CODES,
  legacyRuleCodeOf,
} from '../entities/store-payroll-rule.entity';
import { CreatePayrollRecordDto, CreatePayrollWaiverDto } from '../dto/payroll-record.dto';

/**
 * Khoản nhận "số tiền riêng của lần này" (employee_payroll_records.amount):
 * khoản "Tuỳ chọn" (chủ nhập số tiền mỗi lần) và khoản tính số tiền cố định
 * mỗi lần (làm sai quy định, hư hao / bể vỡ, thưởng nóng…). Khoản tính theo
 * giờ / ca / bậc / mốc thì số lượng mới có nghĩa, một số tiền riêng ở đó sẽ
 * làm lệch bậc / mốc.
 */
const acceptsRecordAmount = (rule: Pick<StorePayrollRule, 'calcConfig'> | null | undefined) => {
  const config = rule?.calcConfig as Record<string, unknown> | null | undefined;
  return (
    config?.kind === 'MANUAL_AMOUNT' ||
    (config?.kind === 'FIXED' && (config.unit ?? 'OCCURRENCE') === 'OCCURRENCE')
  );
};

/** Hư hao / bể vỡ (đền): mỗi lần ghi nhận phải có lý do (Note 14). */
const DAMAGE_REASON_REQUIRED = 'Hư hao/ bể vỡ (đền) cần ghi lý do';

/** Đơn giá tối đa của hàng tự thêm theo ngày công / giờ làm / ca. */
const PAYSLIP_ROW_UNIT_PRICE_MAX = 10_000_000;

/** Mã khoản tự thêm, dạng chuỗi (code của rule là string, không phải enum). */
const CUSTOM_RULE_CODE: string = PayrollRuleCode.CUSTOM;

/**
 * Khoản hệ thống "Ghi nhận khác": chủ ghi nhận một khoản thưởng / phạt không
 * gắn với khoản có sẵn nào (sheet "Ghi nhận thưởng / vi phạm", chip mặc định).
 * Backend tự tạo / dùng lại một khoản cho mỗi chiều (thưởng / phạt) của cửa
 * hàng. `ruleType` mang dấu nhận biết (sentinel): KHÔNG hiện ở màn Thiết lập
 * tính lương và KHÔNG bị xoá khi lưu thiết lập (xem getPayrollSetting /
 * syncPayrollRulesV2) — không cần migration vì chỉ dùng cột ruleType sẵn có.
 */
export const OTHER_RECORD_RULE_TYPE = 'SYSTEM_OTHER_RECORD';
const OTHER_RECORD_RULE_NAME = 'Ghi nhận khác';

/** Khoản "Ghi nhận khác" là khoản hệ thống (ẩn khỏi Thiết lập tính lương). */
export const isSystemOtherRecordRule = (
  rule: Pick<StorePayrollRule, 'ruleType'> | null | undefined,
): boolean => rule?.ruleType === OTHER_RECORD_RULE_TYPE;

/**
 * Cách tính v2 gần đúng của một cấu hình v3, ghi kèm vào calc_mode / value /
 * threshold: app cũ (v2) chỉ hiển thị được chừng đó, còn tiền luôn tính theo
 * calc_config. Không bao giờ dùng để tính lương.
 */
function fallbackCalcModeOf(config: RuleCalcConfig, code: string): {
  calcMode: string;
  value: number;
  threshold: number | null;
} {
  const amount = Number(config.amount) || 0;
  const raw = ((): { calcMode: string; value: number; threshold: number | null } => {
    switch (config.kind) {
      case 'UNIT_PRICE':
        if (config.unit === 'HOUR') return { calcMode: 'AMOUNT_PER_HOUR', value: amount, threshold: null };
        if (config.unit === 'MINUTE') {
          return { calcMode: 'AMOUNT_PER_HOUR', value: amount * 60, threshold: null };
        }
        return { calcMode: 'AMOUNT_PER_SHIFT', value: amount, threshold: null };
      case 'SALARY_COEF':
        return {
          calcMode: config.base === 'DAILY' ? 'COEF_PER_SHIFT' : 'COEF_PER_HOUR',
          // v2 đọc hệ số tăng ca / ca đêm là phần trả thêm.
          value: salaryCoefExtra(code, Number(config.coef) || 0),
          threshold: null,
        };
      case 'PERCENT':
        return { calcMode: 'COEF_PER_SHIFT', value: (Number(config.percent) || 0) / 100, threshold: null };
      case 'SALARY_BLOCK':
        return { calcMode: 'COEF_PER_SHIFT', value: Number(config.dayFraction) || 0, threshold: null };
      case 'TIERED': {
        const first = config.tiers?.[0];
        return first?.dayFraction
          ? { calcMode: 'COEF_PER_SHIFT', value: Number(first.dayFraction), threshold: null }
          : { calcMode: 'AMOUNT_PER_SHIFT', value: Number(first?.amount) || 0, threshold: null };
      }
      case 'MILESTONE':
        return {
          calcMode: config.metric === 'WORKED_HOURS' ? 'MILESTONE_HOURS' : 'MILESTONE_SHIFTS',
          value: amount,
          threshold: Math.max(1, Number(config.threshold) || 0),
        };
      case 'MANUAL_AMOUNT':
        // v2 chỉ hiển thị (không bao giờ tính tiền): số tiền mỗi lần do chủ nhập
        // nên không có số cố định — lấy mức tối thiểu 10.000đ làm số đại diện,
        // tránh fallback mặc định ra value=1.
        return { calcMode: 'AMOUNT_PER_SHIFT', value: 10_000, threshold: null };
      default:
        // FIXED / PROGRESSIVE
        return { calcMode: 'AMOUNT_PER_SHIFT', value: amount, threshold: null };
    }
  })();
  // App v2 chặn lưu cả màn khi một khoản đang bật có số ≤ 0 (và hệ số > 100):
  // số gần đúng luôn nằm trong khoảng nó chấp nhận.
  const coef = raw.calcMode.startsWith('COEF_');
  const value = coef
    ? Math.min(100, Math.max(0.01, Math.round(raw.value * 100) / 100))
    : Math.min(100_000_000, Math.max(1, Math.round(raw.value)));
  return { ...raw, value };
}

/**
 * Đổi một khoản SANG cách tính "Tuỳ chọn": các lần đã ghi nhận trong cửa sổ
 * của phiên bản Tuỳ chọn mới mà CHƯA có số tiền riêng (amount NULL) sẽ bị tính
 * 0đ (Tuỳ chọn chỉ cộng các lần có amount) — mất tiền âm thầm. Giữ nguyên tiền
 * bằng cách chuyển số của cách tính cũ vào amount:
 * - FIXED / UNIT_PRICE (tiền mỗi lần = amount × số lượng, xem evaluateRuleConfig)
 *   → amount = round(amount cũ × số lượng), số lượng về 1; bỏ qua lần ≤ 0.
 * - Cách tính cũ khác (hệ số / % / khối lương / luỹ tiến / bậc / mốc) không quy
 *   ra một số cố định mỗi lần → chặn, yêu cầu chủ xoá các lần đó trước.
 * `windowStart` do nơi gọi quyết định: sửa tại chỗ = đầu tháng (phiên bản phủ
 * cả tháng); tạo phiên bản mới = hôm nay (chỉ các lần từ hôm nay thuộc cửa sổ
 * Tuỳ chọn). Chạy trong cùng transaction lưu thiết lập; recompute sau đó giữ
 * tiền y hệt vì các lần này giờ có amount = số cũ.
 */
export async function backfillRecordsIntoManualAmount(
  manager: EntityManager,
  storeId: string,
  lineage: string,
  oldConfig: RuleCalcConfig | null,
  name: string,
  windowStart: string,
  endExclusive: string,
): Promise<void> {
  const versions = await manager.getRepository(StorePayrollRule).find({
    where: [
      { storeId, id: lineage },
      { storeId, lineageId: lineage },
    ],
    withDeleted: true,
    select: ['id'],
  });
  const versionIds = versions.map((version) => version.id);
  if (!versionIds.length) return;
  const recordRepo = manager.getRepository(EmployeePayrollRecord);
  const records = await recordRepo
    .createQueryBuilder('r')
    .where('r.storeId = :storeId', { storeId })
    .andWhere('r.ruleId IN (:...versionIds)', { versionIds })
    .andWhere('r.amount IS NULL')
    .andWhere('r.workDate >= :start', { start: windowStart })
    .andWhere('r.workDate < :end', { end: endExclusive })
    .getMany();
  if (!records.length) return;
  const oldKind = oldConfig?.kind;
  if (oldKind !== 'FIXED' && oldKind !== 'UNIT_PRICE') {
    throw new BadRequestException(
      `Khoản "${name}" đã có ${records.length} lần ghi nhận trong tháng tính theo cách cũ. Xoá các lần đó trước khi đổi sang cách tính Tuỳ chọn.`,
    );
  }
  const oldAmount = Math.round(Number(oldConfig?.amount) || 0);
  for (const record of records) {
    const value = Math.round(oldAmount * (Number(record.quantity) || 0));
    if (value <= 0) continue;
    await recordRepo.update({ id: record.id }, { amount: value, quantity: 1 });
  }
}

/** Một dòng thưởng / vi phạm vừa đổi so với lần tính trước. */
export interface PayrollAdjustmentChange {
  kind: 'BONUS' | 'FINE';
  label: string;
  /** Chênh lệch (đồng, dương): số tiền vừa phát sinh thêm hoặc bớt đi. */
  delta: number;
  /** Tổng của dòng trong tháng sau lần tính này. */
  total: number;
  /**
   * Tổng cả tháng của chiều này sau lần tính, khớp ô "Thưởng" / "Vi phạm" của
   * app: thưởng = thưởng theo khoản + dòng cộng của mẫu phiếu; vi phạm = phạt
   * + khấu trừ khác + dòng trừ của mẫu phiếu (không gồm ứng lương).
   */
  monthTotal: number;
}

type AdjustmentSnapshot = Record<
  string,
  { amount: number; label: string; kind: 'BONUS' | 'FINE'; count?: number }
>;

/**
 * Dòng thưởng / vi phạm thật sự được tính vào phiếu: mẫu phiếu bỏ hàng
 * "Thưởng" / "Khấu trừ" thì tổng tương ứng là 0 — không báo khoản không tính.
 */
const effectiveAdjustmentLines = (
  lines: PayslipAdjustmentLine[],
  payslip: Pick<PayslipComputation, 'bonus' | 'penalty'>,
) =>
  lines.filter((line) => (line.kind === 'BONUS' ? payslip.bonus : payslip.penalty) !== 0);

/** Khoá ổn định của một dòng (nhãn có thể đổi theo số giờ). */
const adjustmentKey = (line: PayslipAdjustmentLine) =>
  `${line.kind}:${line.ruleId ?? line.ruleType}`;

const vnMoney = (value: number) => Math.round(value).toLocaleString('vi-VN');
import {
  StorePayrollIncrementRule,
  IncrementRuleType,
} from '../entities/store-payroll-increment-rule.entity';
import { StoreShiftConfig } from '../entities/store-shift-config.entity';
import { ACTIVITY_ACTIONS, toActivityDate } from '../activity-log.summary';
import { calculateShiftEarnings } from '../shift-earnings.utils';
import { countWorkingDaysInMonth } from '../working-days.utils';
import {
  computeNetFromIncome,
  computePayslip,
  computeRuleAdjustmentBreakdown,
  isPeriodLevelRule,
  ruleVersionOnDate,
  payrollRulePricingChanged,
  sumAllowances,
  PayslipAdjustmentLine,
  type PayrollWaiverFacts,
  computePayslipTotals,
  MonthlyAttendanceFacts,
  PayrollAssignmentFact,
  PayslipComputation,
  pickDayOwnerAssignmentIds,
  summarizeMonthlyAttendance,
  computeStintSplitEarnedBase,
  describeEarnedBase,
  describePayslipTotals,
  EarnedBreakdown,
  payRatesOf,
  dayPayOf,
  rulesApplyingTo,
  scheduledMinutesByDate,
} from '../payroll-calculation.utils';
import { effectiveWindowOf } from '../attendance-time.utils';
import { creditedWorkedMinutes, resolveAttendanceRules } from '../attendance-rules';
import {
  effectiveLateEarlyPolicy,
  timekeepingColumnsOf,
  withPolicyGrace,
  type LateEarlyPolicy,
} from '../late-early-policy';
import { StoreTimekeepingSetting } from '../entities/store-timekeeping-setting.entity';
import { lockStoreShiftAvailability } from '../shift-availability-lock';
import { resolveWorkedTimeMode, shiftStartKey } from '../worked-time-rules';
import { StoreWageRate } from '../entities/store-wage-rate.entity';
import { WorkShift } from '../entities/work-shift.entity';
import { StoreRole } from '../entities/store-role.entity';
import { SaveWageRatesDto } from '../dto/wage-rates.dto';
import {
  minuteOfDay,
  wageEarnedOf,
  wageIntervalOf,
  wageRateForShift,
  wageRuleOf,
  wageRulesApply,
  wageUnitOf,
  type WageRateRule,
} from '../wage-rates.utils';
import { EmployeePayrollRecord } from '../entities/employee-payroll-record.entity';
import {
  EmployeePayrollWaiver,
  PayrollWaiverKind,
} from '../entities/employee-payroll-waiver.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import {
  NotificationPriority,
  NotificationType,
} from '../../notifications/entities/notification.entity';
import type { NotificationsService } from '../../notifications/notifications.service';
import {
  normalizeRuleCalcConfig,
  manualAmountKindAllowed,
  manualAmountError,
  salaryCoefExtra,
  type RuleCalcConfig,
  type RuleOccurrence,
} from '../payroll-rule-config.utils';
import {
  parseVnMonthInput,
  shiftVnMonth,
  toMonthMarker,
  vnDateString,
  vnMiddayInstant,
  VnMonth,
  vnMonthFromParts,
  vnMonthOf,
  vnMonthOfDateString,
} from '../../../common/utils/vn-calendar';
import { formatVnMoney } from '../../../common/utils/money';
import * as ExcelJS from 'exceljs';
import {
  pickDefined,
  monthlyPayrollLockKey,
  SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES,
  isShiftEligibleEmploymentStatus,
} from './shared';
import type { StoresService } from '../stores.service';

/** Payslip fields `POST/PUT employee-salaries` may write (see the DTO). */
const EMPLOYEE_SALARY_CLIENT_FIELDS = [
  'monthlyPayrollId',
  'baseSalary',
  'paymentType',
  'earnedBaseSalary',
  'allowances',
  'bonus',
  'penalty',
  'workingDays',
  'workingHours',
  'unauthorizedLeaveDays',
  'advancePayment',
  'otherDeductions',
  'totalIncome',
  'totalDeductions',
  'netSalary',
  'notes',
] as const;

export interface RateAdjustmentRow {
  /** date column; may arrive as Date or 'YYYY-MM-DD' */
  effectiveMonth: Date | string;
  createdAt: Date | string;
  newSalary: number | string;
  previousSalary: number | string;
}

/** First-of-month ISO key ('YYYY-MM-DD') for lexicographic month compare. */
const rateMonthKey = (value: Date | string): string => {
  if (value instanceof Date) {
    const y = value.getUTCFullYear();
    const m = `${value.getUTCMonth() + 1}`.padStart(2, '0');
    return `${y}-${m}-01`;
  }
  // 'YYYY-MM-DD...' — first 7 chars are 'YYYY-MM'; normalise to first-of-month.
  return `${String(value).slice(0, 7)}-01`;
};

/**
 * Rate for a month X (item 8 money bug):
 *  1. newSalary of the latest adjustment with effectiveMonth <= X
 *     (ordered: latest effectiveMonth, then latest createdAt); else
 *  2. previousSalary of the earliest adjustment with effectiveMonth > X
 *     (ordered: earliest effectiveMonth, earliest createdAt); else
 *  3. the contract's salary amount.
 * `adjustment` is returned non-null only for an exact-month match (latest
 * createdAt), independent of which branch set the rate, so the one caller that
 * writes the adjustment back to the contract keeps its exact prior behaviour.
 */
export function selectRateForMonth<T extends RateAdjustmentRow>(
  adjustments: T[],
  monthKey: string,
  contractSalary: number,
): { rate: number; adjustment: T | null } {
  const rows = (adjustments ?? []).map((a) => ({
    row: a,
    key: rateMonthKey(a.effectiveMonth),
    created: new Date(a.createdAt).getTime(),
  }));

  const cmp = (
    a: { key: string; created: number },
    b: { key: string; created: number },
  ): number => (a.key === b.key ? a.created - b.created : a.key < b.key ? -1 : 1);

  const le = rows.filter((r) => r.key <= monthKey).sort(cmp);
  const gt = rows.filter((r) => r.key > monthKey).sort(cmp);

  let rate: number;
  if (le.length > 0) {
    rate = Number(le[le.length - 1].row.newSalary);
  } else if (gt.length > 0) {
    rate = Number(gt[0].row.previousSalary);
  } else {
    rate = contractSalary;
  }

  // Exact-month adjustment (latest createdAt), regardless of branch above.
  const exact = rows
    .filter((r) => r.key === monthKey)
    .sort(cmp)
    .map((r) => r.row);
  const adjustment = exact.length > 0 ? exact[exact.length - 1] : null;

  return {
    rate: Number.isFinite(rate) ? rate : 0,
    adjustment,
  };
}

/**
 * Bộ nhớ đệm trong phạm vi MỘT request để `estimateShiftCost` không chạy N× các
 * truy vấn hợp đồng / đơn giá / ngày công khi tính cho cả một danh sách yêu cầu.
 * Chỉ sống trong một lần gọi HTTP (tạo mới ở mỗi handler), không chia sẻ toàn cục.
 */
export interface EstimateCostCache {
  /** profileId → hợp đồng đang hiệu lực (null = không có / không tìm thấy profile). */
  profiles: Map<string, { contract: EmployeeContract | null } | null>;
  /** `${profileId}:${monthKey}` → đơn giá hợp đồng của tháng. */
  rates: Map<string, number>;
  /** `${storeId}:${monthKey}` → số ngày công chuẩn của tháng. */
  workingDays: Map<string, number>;
}

export const createEstimateCostCache = (): EstimateCostCache => ({
  profiles: new Map(),
  rates: new Map(),
  workingDays: new Map(),
});

/**
 * StoresPayrollPart: payroll methods of StoresService, split out of stores.service.ts.
 * They still live on StoresService.prototype (applyClassParts), so DI, callers
 * and routes are unchanged; `this` is the StoresService instance.
 */
export class StoresPayrollPart {
  async createDefaultPayrollSetting(this: StoresService, storeId: string) {
    const setting = this.payrollSettingRepository.create({
      storeId,
      calculationMethod: PayrollCalculationMethod.FLEXIBLE,
    });
    const savedSetting = await this.payrollSettingRepository.save(setting);

    // 1. Default rules: benefits only. Bonus and fine rules are no longer
    // seeded — they were paid/charged before the owner ever configured them
    // (a 200.000đ "Thưởng chuyên cần" on an empty month). Owners add their own
    // bonus/fine rules in the payroll settings.
    // scripts/deactivate_seeded_payroll_rules.sql retires the untouched
    // copies already seeded for existing stores.
    const defaultRules = DEFAULT_BENEFIT_RULES.map((rule) => ({
      ...rule,
      category: PayrollRuleCategory.BENEFIT,
      calcType: PayrollCalcType.AMOUNT,
      value: DEFAULT_BENEFIT_VALUE,
    }));

    for (const rule of defaultRules) {
      await this.payrollRuleRepository.save(
        this.payrollRuleRepository.create({ ...rule, storeId }),
      );
    }

    // 2. Create Default Increment Rules
    const defaultIncrementRules = [
      {
        type: IncrementRuleType.PERIODIC,
        conditionType: 'DATE',
        conditionValue: '01/06',
        calcType: PayrollCalcType.PERCENTAGE,
        value: 5,
      },
      {
        type: IncrementRuleType.SENIORITY,
        conditionType: 'DAYS',
        conditionValue: '180',
        calcType: PayrollCalcType.PERCENTAGE,
        value: 5,
      },
      {
        type: IncrementRuleType.SENIORITY,
        conditionType: 'DAYS',
        conditionValue: '360',
        calcType: PayrollCalcType.AMOUNT,
        value: 300000,
      },
    ];

    for (const incRule of defaultIncrementRules) {
      await this.payrollIncrementRuleRepository.save(
        this.payrollIncrementRuleRepository.create({ ...incRule, storeId }),
      );
    }

    return savedSetting;
  }

  // --- Payroll Settings ---
  /**
   * `rulesVersion: 2` (màn thiết lập mới): mọi khoản thưởng / vi phạm chưa xoá,
   * kể cả khoản đang tắt, cùng các cột v2. Không có (app cũ): như trước, chỉ
   * khoản cũ đang bật — app cũ không biết đọc cách tính v2 (hệ số sẽ bị hiểu
   * là số tiền).
   */
  async getPayrollSetting(
    this: StoresService,
    storeId: string,
    options: { rulesVersion?: number } = {},
  ) {
    let setting = await this.payrollSettingRepository.findOne({
      where: { storeId },
    });
    if (!setting) {
      setting = this.payrollSettingRepository.create({
        storeId,
        calculationMethod: PayrollCalculationMethod.FLEXIBLE,
      });
      await this.payrollSettingRepository.save(setting);
    }

    const v2 = (options.rulesVersion ?? 0) >= 2;
    const rules = (
      await this.payrollRuleRepository.find({
        where: v2 ? { storeId } : { storeId, isActive: true },
        order: { createdAt: 'ASC' },
      })
    ).filter(
      (rule) =>
        // Khoản hệ thống "Ghi nhận khác": không hiện ở màn Thiết lập tính lương
        // (chủ không sửa / xoá trực tiếp; nó được quản lý qua sheet ghi nhận).
        !isSystemOtherRecordRule(rule) && (v2 || !rule.calcMode),
    );
    await this.dropGoneScopeIds(rules);
    const incrementRules = await this.payrollIncrementRuleRepository.find({
      where: { storeId, isActive: true },
    });
    const roles = await this.roleRepository.find({
      where: { storeId, isActive: true },
    });

    const fines = rules.filter((r) => r.category === PayrollRuleCategory.FINE);
    const timekeeping = v2
      ? await this.timekeepingSettingRepository.findOne({ where: { storeId } })
      : null;

    return {
      ...setting,
      bonuses: rules.filter((r) => r.category === PayrollRuleCategory.BONUS),
      fines,
      ...(v2 ? { lateEarly: effectiveLateEarlyPolicy(timekeeping, fines) } : {}),
      benefits: rules.filter((r) => r.category === PayrollRuleCategory.BENEFIT),
      incrementRules,
      roles,
    };
  }

  /**
   * Phần chấm công của quy định đi muộn / về sớm. Cùng khoá với
   * upsertTimekeepingSetting: nó đọc cả dòng rồi ghi lại, chạy chen vào thì
   * trả số cũ đè lên số vừa lưu.
   */
  async saveLateEarlyPolicy(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    policy: LateEarlyPolicy,
  ): Promise<void> {
    await lockStoreShiftAvailability(manager, storeId);
    const { setting } = await this.ensureDefaultTimekeepingSetting(
      manager,
      storeId,
    );
    await manager.update(
      StoreTimekeepingSetting,
      { id: setting.id },
      timekeepingColumnsOf(policy),
    );
  }

  async upsertPayrollSetting(
    this: StoresService,
    storeId: string,
    body: UpdatePayrollSettingDto,
  ) {
    const { lateEarly } = body;
    const data: UpdatePayrollSettingDto =
      lateEarly && body.fines
        ? { ...body, fines: withPolicyGrace(body.fines, lateEarly) }
        : body;
    // 1. Update main setting
    let setting = await this.payrollSettingRepository.findOne({
      where: { storeId },
    });
    const mainData = {
      calculationMethod: data.calculationMethod as PayrollCalculationMethod,
      priorityCalcType: data.priorityCalcType,
      priorityCalcValue: data.priorityCalcValue,
      alternativeCalcType: data.alternativeCalcType,
      alternativeCalcValue: data.alternativeCalcValue,
    };

    if (setting) {
      Object.assign(setting, mainData);
    } else {
      setting = this.payrollSettingRepository.create({ ...mainData, storeId });
    }
    await this.payrollSettingRepository.save(setting);

    // 2. Sync Rules (Bonuses, Fines, Benefits). One writer per store: two
    // saves at once would both insert a missing rule (and pay it twice).
    const rulesChanged = await this.dataSource.transaction(async (manager) => {
      // Cùng transaction với khoản phạt: không bao giờ chỉ lưu một nửa. Đứng
      // trước khoá payroll-rules: luồng khác lấy khoá ca làm rồi mới tới khoá
      // này, ngược thứ tự thì hai bên chờ nhau.
      if (lateEarly) await this.saveLateEarlyPolicy(manager, storeId, lateEarly);
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `payroll-rules:${storeId}`,
      ]);
      return data.rulesVersion === 2 || data.rulesVersion === 3
        ? this.syncPayrollRulesV2(manager, storeId, data)
        : this.syncPayrollRulesLegacy(manager, storeId, data);
    });

    // 3. Sync Increment Rules
    if (data.incrementRules) {
      const currentIncRules = await this.payrollIncrementRuleRepository.find({
        where: { storeId },
      });
      const incToSave: StorePayrollIncrementRule[] = [];

      for (const incData of data.incrementRules) {
        let incRule: StorePayrollIncrementRule | undefined;

        if (incData.id) {
          incRule = currentIncRules.find((r) => r.id === incData.id);
        } else {
          incRule = currentIncRules.find(
            (r) =>
              r.type === (incData.type as IncrementRuleType) &&
              r.conditionType === incData.conditionType &&
              r.conditionValue === incData.conditionValue,
          );
        }

        const payload = {
          ...incData,
          type: incData.type as IncrementRuleType,
          calcType: incData.calcType as PayrollCalcType,
          storeId,
        };

        if (incRule) {
          Object.assign(incRule, payload);
        } else {
          incRule = this.payrollIncrementRuleRepository.create(payload);
        }
        incToSave.push(incRule);
      }

      const incomingIncIds = incToSave.map((r) => r.id).filter((id) => !!id);
      const incToRemoveIds = currentIncRules
        .filter((r) => !incomingIncIds.includes(r.id))
        .map((r) => r.id);

      if (incToRemoveIds.length > 0) {
        await this.payrollIncrementRuleRepository.delete({
          id: In(incToRemoveIds),
        });
      }
      if (incToSave.length > 0) {
        await this.payrollIncrementRuleRepository.save(incToSave);
      }
    }

    // 4. Update Role coefficients/allowances
    if (data.roles) {
      for (const roleData of data.roles) {
        await this.roleRepository.update(roleData.id, {
          coefficient: roleData.coefficient,
          allowance: roleData.allowance,
        });
      }
    }

    // Khoản thưởng / vi phạm đổi: phiếu lương tháng này (chưa chốt) tính lại
    // ngay, như khi lưu mẫu bảng lương.
    let recalculationFailed = false;
    if (rulesChanged) {
      const payroll = await this.dataSource
        .getRepository(MonthlyPayroll)
        .findOne({ where: { storeId, month: toMonthMarker(vnMonthOf()) } });
      if (payroll) {
        try {
          await this.recalculatePayroll(storeId);
        } catch (error) {
          recalculationFailed = true;
          this.logger?.warn(
            `Payroll rules saved but recalculation failed for ${storeId}: ${String(error)}`,
          );
        }
      }
    }
    const saved = await this.getPayrollSetting(storeId, {
      rulesVersion: data.rulesVersion,
    });
    return recalculationFailed ? { ...saved, recalculationFailed } : saved;
  }

  /**
   * "Làm thêm giờ: lương theo giờ/ca x [1,5] lần" ở Thiết lập ca làm & chấm
   * công: chính là hệ số của khoản thưởng "Tăng ca" (Thiết lập tính lương),
   * để chỉ có một nơi tính tiền tăng ca. Sửa qua đúng đường phiên bản khoản:
   * áp dụng từ hôm nay, lần tăng ca trước đó vẫn tính theo hệ số cũ; phiếu
   * lương tháng này (chưa chốt) tính lại như khi lưu thiết lập tính lương.
   */
  async updateOvertimeCoefficient(
    this: StoresService,
    storeId: string,
    coef: number,
  ): Promise<{ ruleId: string; coef: number; recalculationFailed?: boolean }> {
    const saved = await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `payroll-rules:${storeId}`,
      ]);
      const repo = manager.getRepository(StorePayrollRule);
      const rule = await repo.findOne({
        where: {
          storeId,
          category: PayrollRuleCategory.BONUS,
          code: PayrollRuleCode.OVERTIME,
          isActive: true,
          validTo: IsNull(),
        },
        order: { createdAt: 'DESC' },
      });
      if (!rule) {
        throw new BadRequestException(
          'Chưa bật khoản thưởng "Tăng ca" ở Thiết lập tính lương',
        );
      }
      // Khoản v2 (calc_mode COEF_PER_HOUR, chưa có calc_config): quy đổi đúng
      // tiền như app chủ (configFromV2) — v2 đọc `value` là phần trả THÊM,
      // v3 đọc hệ số là mức trả của giờ, nên hệ số v3 = value + 1.
      const current: Record<string, unknown> | null =
        (rule.calcConfig as Record<string, unknown> | null) ??
        (rule.calcMode === 'COEF_PER_HOUR'
          ? {
              kind: 'SALARY_COEF',
              coef: Math.round((Number(rule.value) + 1) * 100) / 100,
              base: 'HOURLY',
            }
          : null);
      if (!current || current.kind !== 'SALARY_COEF') {
        throw new BadRequestException(
          'Khoản "Tăng ca" đang tính theo cách khác (không nhân hệ số lương). Hãy sửa ở Thiết lập tính lương.',
        );
      }
      const config = normalizeRuleCalcConfig({ ...current, coef }, rule.name);
      if (typeof config === 'string') throw new BadRequestException(config);
      if (rule.calcConfig && Number(current.coef) === Number(config.coef)) {
        return { rule, changed: false, coef: Number(config.coef) };
      }
      // Kèm cách tính v2 gần đúng như khi lưu thiết lập tính lương, để app cũ
      // vẫn thấy đúng một khoản v2.
      const fallback = fallbackCalcModeOf(config, PayrollRuleCode.OVERTIME);
      const next = await this.nextPayrollRuleVersion(
        repo,
        rule,
        {
          calcConfig: config as unknown as Record<string, unknown>,
          calcMode: fallback.calcMode as PayrollRuleCalcMode,
          value: fallback.value,
          threshold: fallback.threshold,
        },
        vnDateString(),
      );
      return { rule: await repo.save(next), changed: true, coef: Number(config.coef) };
    });
    let recalculationFailed = false;
    if (saved.changed) {
      const payroll = await this.dataSource
        .getRepository(MonthlyPayroll)
        .findOne({ where: { storeId, month: toMonthMarker(vnMonthOf()) } });
      if (payroll) {
        try {
          await this.recalculatePayroll(storeId);
        } catch (error) {
          recalculationFailed = true;
          this.logger?.warn(
            `Overtime coefficient saved but recalculation failed for ${storeId}: ${String(error)}`,
          );
        }
      }
    }
    return {
      ruleId: saved.rule.id,
      coef: saved.coef,
      ...(recalculationFailed ? { recalculationFailed } : {}),
    };
  }

  /**
   * App cũ: chỉ trong phạm vi khoản cũ ĐANG BẬT (calc_mode null) — đúng những
   * gì nó đọc được. Khoản v2 và khoản đang tắt không bao giờ bị nó sửa / xoá.
   */
  async syncPayrollRulesLegacy(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    data: UpdatePayrollSettingDto,
  ): Promise<boolean> {
    const repo = manager.getRepository(StorePayrollRule);
    const incomingRules = [
      ...(data.bonuses || []).map((r) => ({ ...r, category: PayrollRuleCategory.BONUS })),
      ...(data.fines || []).map((r) => ({ ...r, category: PayrollRuleCategory.FINE })),
      ...(data.benefits || []).map((r) => ({ ...r, category: PayrollRuleCategory.BENEFIT })),
    ];
    const currentRules = (await repo.find({ where: { storeId, isActive: true } })).filter(
      (rule) => !rule.calcMode,
    );
    // Khoản v2 đang bật (app cũ không thấy): app cũ thêm dòng cùng loại (vd.
    // một khoản phạt đi muộn nữa) sẽ phạt / thưởng hai lần — bỏ qua dòng đó.
    const activeV2 = (await repo.find({ where: { storeId, isActive: true } })).filter(
      (rule) => !!rule.calcMode,
    );
    const rulesToSave: StorePayrollRule[] = [];
    const kept = new Set<string>();
    const today = vnDateString();
    for (const ruleData of incomingRules) {
      const legacyCode = legacyRuleCodeOf(ruleData.ruleType);
      if (
        !ruleData.id &&
        legacyCode !== CUSTOM_RULE_CODE &&
        activeV2.some((r) => r.category === ruleData.category && r.code === legacyCode)
      ) {
        continue;
      }
      const rule = ruleData.id
        ? currentRules.find((r) => r.id === ruleData.id)
        : currentRules.find(
            (r) =>
              r.name === ruleData.name &&
              r.category === ruleData.category &&
              r.ruleType === ruleData.ruleType,
          );
      const payload = {
        name: ruleData.name,
        ruleType: ruleData.ruleType,
        calcType: ruleData.calcType as PayrollCalcType,
        value: ruleData.value,
        category: ruleData.category,
        storeId,
      };
      if (rule) {
        kept.add(rule.id);
        rulesToSave.push(await this.nextPayrollRuleVersion(repo, rule, payload, today));
      } else {
        rulesToSave.push(repo.create({ ...payload, validFrom: today }));
      }
    }
    // Trước đây xoá hẳn: lần phát sinh trước khi bỏ khoản mất luôn tiền.
    // Giờ như màn thiết lập mới: hết hạn từ hôm nay + xoá mềm.
    await this.retirePayrollRules(
      repo,
      currentRules.filter((r) => !kept.has(r.id)),
      today,
    );
    if (rulesToSave.length) await repo.save(rulesToSave);
    return true;
  }

  /**
   * Hồ sơ nhân viên kèm quan hệ, kể cả khi người đó đã nghỉ (hồ sơ xoá mềm).
   * Người đang làm đọc y như trước; chỉ khi không thấy mới đọc `withDeleted` —
   * mà `withDeleted` bỏ lọc xoá mềm cho MỌI bảng join, nên hợp đồng đã xoá
   * được loại lại bằng tay.
   */
  async findProfileIncludingRemoved(
    this: StoresService,
    profileId: string,
    relations: string[],
  ): Promise<EmployeeProfile | null> {
    const active = await this.profileRepository.findOne({
      where: { id: profileId },
      relations,
    });
    if (active) return active;
    const removed = await this.profileRepository.findOne({
      where: { id: profileId },
      relations,
      withDeleted: true,
    });
    if (removed?.contracts) {
      removed.contracts = removed.contracts.filter((contract) => !contract.deletedAt);
    }
    return removed;
  }

  /**
   * Bỏ khỏi phạm vi áp dụng (chỉ trong dữ liệu trả về) id của hồ sơ đã xoá
   * vĩnh viễn: app không có tên để hiện và chủ không bỏ chọn được. Khoản chỉ
   * còn những người đó thì trả về đang tắt — nó không áp dụng cho ai, còn
   * phạm vi rỗng lại nghĩa là toàn cửa hàng.
   */
  async dropGoneScopeIds(this: StoresService, rules: StorePayrollRule[]) {
    const ids = [...new Set(rules.flatMap((rule) => rule.employeeProfileIds ?? []))];
    if (!ids.length) return;
    const found = await this.profileRepository.find({
      where: { id: In(ids) },
      select: ['id'],
      withDeleted: true,
    });
    const existing = new Set(found.map((profile) => profile.id));
    for (const rule of rules) {
      if (!rule.employeeProfileIds?.length) continue;
      const kept = rule.employeeProfileIds.filter((id) => existing.has(id));
      if (kept.length === rule.employeeProfileIds.length) continue;
      rule.employeeProfileIds = kept.length ? kept : null;
      if (!kept.length) rule.isActive = false;
    }
  }

  /**
   * Màn thiết lập mới gửi đủ danh sách (cả khoản đang tắt). Khoản có sẵn (mã
   * khác CUSTOM) mỗi loại chỉ một dòng: dòng cũ cùng mã được sửa tại chỗ thành
   * v2 thay vì thêm dòng thứ hai (trả hai lần). Khoản không còn trong danh sách
   * xoá mềm, để ghi nhận cũ và phiếu lương đã chốt vẫn đọc được tên.
   */
  async syncPayrollRulesV2(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    data: UpdatePayrollSettingDto,
  ): Promise<boolean> {
    const repo = manager.getRepository(StorePayrollRule);
    const incoming = [
      ...(data.bonuses || []).map((r) => ({ ...r, category: PayrollRuleCategory.BONUS })),
      ...(data.fines || []).map((r) => ({ ...r, category: PayrollRuleCategory.FINE })),
      ...(data.benefits || []).map((r) => ({ ...r, category: PayrollRuleCategory.BENEFIT })),
    ];
    // Chỉ đối chiếu nhóm có trong body: thiếu mảng phúc lợi không được xoá hết
    // phúc lợi.
    const present = new Set<string>(
      [
        data.bonuses !== undefined ? PayrollRuleCategory.BONUS : null,
        data.fines !== undefined ? PayrollRuleCategory.FINE : null,
        data.benefits !== undefined ? PayrollRuleCategory.BENEFIT : null,
      ].filter((c): c is PayrollRuleCategory => c !== null),
    );
    const seenPresets = new Set<string>();
    const v3 = data.rulesVersion === 3;
    const configs = new Map<(typeof incoming)[number], RuleCalcConfig>();
    for (const r of incoming) {
      if (r.category === PayrollRuleCategory.BENEFIT) continue;
      const code = r.code || PayrollRuleCode.CUSTOM;
      const allowed =
        r.category === PayrollRuleCategory.BONUS
          ? BONUS_PAYROLL_RULE_CODES
          : FINE_PAYROLL_RULE_CODES;
      if (!allowed.has(code)) {
        throw new BadRequestException(`Khoản "${r.name}" không thuộc nhóm này`);
      }
      // Trùng chỉ tính giữa các khoản đang bật (dòng cũ đã tắt cùng loại vẫn
      // được giữ lại).
      if (code !== CUSTOM_RULE_CODE && r.isActive !== false) {
        const key = `${r.category}:${code}`;
        if (seenPresets.has(key)) {
          throw new BadRequestException(`Khoản "${r.name}" bị trùng`);
        }
        seenPresets.add(key);
      }
      if (v3 && r.calcConfig) {
        const config = normalizeRuleCalcConfig(r.calcConfig, r.name);
        // Khoản đang tắt nhập dở không chặn việc lưu: chỉ không giữ cấu hình.
        if (typeof config === 'string') {
          if (r.isActive !== false) throw new BadRequestException(config);
        } else if (config.kind === 'MANUAL_AMOUNT' && !manualAmountKindAllowed(code, r.category)) {
          // Cách tính "Tuỳ chọn" chỉ cho khoản phạt tay (làm sai quy định / hư
          // hao / tự thêm). Khoản khác đang bật mà chọn Tuỳ chọn → chặn; khoản
          // tắt thì bỏ cấu hình (không set), như nhánh "nhập dở" ở trên.
          if (r.isActive !== false) {
            throw new BadRequestException(`Khoản "${r.name}" không dùng cách tính Tuỳ chọn được`);
          }
        } else {
          configs.set(r, config);
        }
        continue;
      }
      if (r.calcMode) {
        const coef = String(r.calcMode).startsWith('COEF_');
        if (coef && r.value > 100) {
          throw new BadRequestException(`Hệ số của "${r.name}" tối đa là 100`);
        }
        if (!coef && r.value > 100_000_000) {
          throw new BadRequestException(`Số tiền của "${r.name}" quá lớn`);
        }
        if (String(r.calcMode).startsWith('MILESTONE_') && !(Number(r.threshold) > 0)) {
          throw new BadRequestException(`Hãy nhập mốc giờ / ca cho "${r.name}"`);
        }
      }
    }

    // Phạm vi áp dụng (v3): chỉ nhân viên của chính cửa hàng này.
    const scopeIds = v3
      ? [...new Set(incoming.flatMap((r) => r.employeeProfileIds ?? []))]
      : [];
    // Hồ sơ đã xoá vĩnh viễn không còn dòng nào: id của nó nằm lại trong phạm
    // vi khoản cũ (cột uuid[] không có khoá ngoại) và app gửi lại nguyên phạm
    // vi mỗi lần lưu, nên bỏ qua id đó thay vì chặn cả lần lưu. Id của cửa
    // hàng khác vẫn bị chặn.
    let goneIds = new Set<string>();
    if (scopeIds.length) {
      const found = await manager
        .getRepository(EmployeeProfile)
        .find({ where: { id: In(scopeIds) }, select: ['id', 'storeId'], withDeleted: true });
      if (found.some((profile) => profile.storeId !== storeId)) {
        throw new BadRequestException('Có nhân viên trong phạm vi áp dụng không thuộc cửa hàng');
      }
      const existing = new Set(found.map((profile) => profile.id));
      goneIds = new Set(scopeIds.filter((id) => !existing.has(id)));
    }
    // Khoản hệ thống "Ghi nhận khác" không nằm trong danh sách màn Thiết lập,
    // nên app không gửi lại: loại khỏi `current` để không bị đối chiếu (khớp
    // nhầm) và không bị retire ở toRemove bên dưới — nó tồn tại độc lập.
    const current = (await repo.find({ where: { storeId } })).filter(
      (rule) => !isSystemOtherRecordRule(rule),
    );
    const used = new Set<string>();
    const toSave: StorePayrollRule[] = [];
    const today = vnDateString();
    const month = vnMonthOf();
    for (const r of incoming) {
      const code =
        r.category === PayrollRuleCategory.BENEFIT ? null : r.code || PayrollRuleCode.CUSTOM;
      const free = (rule: StorePayrollRule) => !used.has(rule.id);
      const rule =
        (r.id && current.find((x) => x.id === r.id && free(x))) ||
        (!r.id && code && code !== CUSTOM_RULE_CODE
          ? current.find((x) => free(x) && x.category === r.category && x.code === code)
          : undefined) ||
        (!r.id
          ? current.find(
              (x) =>
                free(x) &&
                !x.calcMode &&
                x.name === r.name &&
                x.category === r.category &&
                x.ruleType === r.ruleType,
            )
          : undefined) ||
        undefined;
      const config = configs.get(r) ?? null;
      // v3: calc_mode / value / threshold mang cách tính gần đúng của config,
      // để app cũ (v2) vẫn thấy một khoản v2 và không coi là khoản cũ.
      const fallback = config ? fallbackCalcModeOf(config, code ?? CUSTOM_RULE_CODE) : null;
      const calcMode = fallback?.calcMode ?? r.calcMode ?? null;
      const value = fallback ? fallback.value : r.value;
      const threshold = fallback ? fallback.threshold : (r.threshold ?? null);
      const scope =
        v3 && r.employeeProfileIds !== undefined
          ? [...new Set(r.employeeProfileIds ?? [])].filter((id) => !goneIds.has(id))
          : null;
      // Phạm vi chỉ còn người đã xoá vĩnh viễn: tắt khoản, vì phạm vi rỗng là
      // toàn cửa hàng và khoản riêng không được nới thành khoản chung.
      const scopeEmptied = !!scope && !scope.length && !!r.employeeProfileIds?.length;
      // App v2 lưu lại: giữ config khi khoản không đổi cách tính; đổi thì
      // khoản theo cách tính v2 mới chọn (bỏ config).
      const keepConfig =
        !v3 &&
        !!rule?.calcConfig &&
        rule.calcMode === calcMode &&
        Number(rule.value) === Number(value) &&
        Number(rule.threshold ?? 0) === Number(threshold ?? 0);
      const payload: Partial<StorePayrollRule> = {
        storeId,
        category: r.category,
        name: r.name.trim(),
        ruleType: r.ruleType || code || 'CUSTOM',
        calcType: (r.calcType as PayrollCalcType) || PayrollCalcType.AMOUNT,
        value,
        isActive: r.isActive !== false && !scopeEmptied,
        isCustom: code === PayrollRuleCode.CUSTOM,
        code,
        calcMode,
        threshold,
        description: r.description?.trim() || null,
        calcConfig: config
          ? (config as unknown as Record<string, unknown>)
          : keepConfig
            ? rule!.calcConfig
            : null,
        // Phạm vi: chỉ đổi khi body gửi trường này ([] = toàn cửa hàng). Thiếu
        // trường (app v2, và bản v3 đầu tiên — build 28 — chưa có phạm vi) thì
        // giữ phạm vi đang có: xoá đi sẽ biến khoản riêng thành khoản chung.
        employeeProfileIds: scope
          ? scope.length
            ? scope
            : null
          : (rule?.employeeProfileIds ?? null),
      };
      if (rule) {
        // Đổi khoản SANG cách tính "Tuỳ chọn": giữ tiền của các lần đã ghi nhận
        // trong cửa sổ phiên bản mới (xem backfillRecordsIntoManualAmount). Sửa
        // tại chỗ (khoản tạo hôm nay) phủ cả tháng; tạo phiên bản mới chỉ phủ từ
        // hôm nay. Trong transaction lưu thiết lập nên throw sẽ rollback.
        const oldConfig = rule.calcConfig as RuleCalcConfig | null;
        if (config?.kind === 'MANUAL_AMOUNT' && oldConfig?.kind !== 'MANUAL_AMOUNT') {
          const since = rule.validFrom
            ? String(rule.validFrom).slice(0, 10)
            : rule.createdAt
              ? vnDateString(new Date(rule.createdAt))
              : today;
          const windowStart = since >= today ? month.key : today;
          await backfillRecordsIntoManualAmount(
            manager,
            storeId,
            rule.lineageId || rule.id,
            oldConfig,
            r.name,
            windowStart,
            month.endExclusiveDate,
          );
        }
        used.add(rule.id);
        toSave.push(await this.nextPayrollRuleVersion(repo, rule, payload, today));
      } else {
        toSave.push(repo.create({ ...payload, validFrom: today }));
      }
    }
    const toRemove = current.filter((x) => !used.has(x.id) && present.has(x.category));
    await this.retirePayrollRules(repo, toRemove, today);
    if (toSave.length) await repo.save(toSave);
    return true;
  }

  /**
   * Khoản `rule` sửa thành `payload`. Đổi phần ảnh hưởng tiền của một khoản
   * đã áp dụng trước hôm nay: dòng cũ hết hạn từ hôm nay (valid_to + xoá mềm)
   * và trả về dòng mới cùng khoản (lineage_id), áp dụng từ hôm nay — lần phát
   * sinh trước đó vẫn tính theo cách cũ. Chỉ đổi tên / mô tả, hoặc khoản mới
   * có từ hôm nay: sửa tại chỗ như trước.
   */
  async nextPayrollRuleVersion(
    this: StoresService,
    repo: Repository<StorePayrollRule>,
    rule: StorePayrollRule,
    payload: Partial<StorePayrollRule>,
    today: string,
  ): Promise<StorePayrollRule> {
    const since =
      rule.validFrom ? String(rule.validFrom).slice(0, 10) : rule.createdAt ? vnDateString(new Date(rule.createdAt)) : today;
    if (!payrollRulePricingChanged(rule, payload) || since >= today) {
      return Object.assign(rule, payload);
    }
    await repo.update({ id: rule.id }, { validTo: today });
    await repo.softDelete({ id: rule.id });
    // Dòng mới mang đủ cột của dòng cũ (mã khoản, mô tả, cấu hình, phạm vi…)
    // rồi mới tới phần sửa: payload của app cũ chỉ có tên / loại / mức, thiếu
    // `code` thì app mới thêm khoản cùng mã sẽ thành hai dòng, phạt hai lần.
    const {
      id: _id,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      deletedAt: _deletedAt,
      ...columns
    } = rule as StorePayrollRule & { deletedAt?: Date | null };
    return repo.create({
      ...columns,
      ...payload,
      lineageId: rule.lineageId || rule.id,
      validFrom: today,
      validTo: null,
    });
  }

  /**
   * Bỏ các khoản: khoản đã áp dụng trước hôm nay thì hết hạn từ hôm nay
   * (lần phát sinh trước đó vẫn được tính), rồi xoá mềm như trước.
   */
  async retirePayrollRules(
    this: StoresService,
    repo: Repository<StorePayrollRule>,
    rules: StorePayrollRule[],
    today: string,
  ): Promise<void> {
    if (!rules.length) return;
    const applied = rules.filter((rule) => {
      const since = rule.validFrom
        ? String(rule.validFrom).slice(0, 10)
        : rule.createdAt
          ? vnDateString(new Date(rule.createdAt))
          : today;
      return since < today;
    });
    if (applied.length) {
      await repo.update({ id: In(applied.map((rule) => rule.id)) }, { validTo: today });
    }
    await repo.softDelete({ id: In(rules.map((rule) => rule.id)) });
  }

  // --- Ghi nhận thưởng / vi phạm thủ công (employee_payroll_records) ---

  async listPayrollRecords(
    this: StoresService,
    profileId: string,
    monthKey?: string,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: profileId },
      withDeleted: true,
    });
    if (!profile) throw new NotFoundException('Không tìm thấy nhân viên');
    const month =
      (monthKey && /^\d{4}-\d{2}$/.test(monthKey)
        ? vnMonthOfDateString(`${monthKey}-01`)
        : null) ?? vnMonthOf(new Date());
    const rows = await this.dataSource.getRepository(EmployeePayrollRecord).find({
      where: {
        employeeProfileId: profileId,
        workDate: Between(month.key, month.lastDate),
      },
      relations: ['rule'],
      withDeleted: false,
      order: { workDate: 'DESC', createdAt: 'DESC' },
    });
    // Ghi nhận trỏ vào phiên bản khoản đã hết hạn (xoá mềm): quan hệ `rule`
    // không nạp dòng đó, nạp lại để vẫn có tên / cách tính / đơn vị.
    const missing = [
      ...new Set(rows.filter((r) => r.ruleId && !r.rule).map((r) => r.ruleId as string)),
    ];
    const expired = missing.length
      ? new Map(
          (
            await this.payrollRuleRepository.find({
              where: { id: In(missing) },
              withDeleted: true,
            })
          ).map((rule) => [rule.id, rule]),
        )
      : new Map<string, StorePayrollRule>();
    return rows.map((r) => ({
      id: r.id,
      ruleId: r.ruleId,
      ruleName: (r.rule ?? expired.get(r.ruleId as string))?.name || r.ruleName,
      code: (r.rule ?? expired.get(r.ruleId as string))?.code ?? null,
      category: r.category,
      calcMode: (r.rule ?? expired.get(r.ruleId as string))?.calcMode ?? null,
      calcConfig: (r.rule ?? expired.get(r.ruleId as string))?.calcConfig ?? null,
      workDate: String(r.workDate).slice(0, 10),
      quantity: Number(r.quantity),
      amount: r.amount != null && Number(r.amount) > 0 ? Number(r.amount) : null,
      note: r.note,
      createdAt: r.createdAt,
    }));
  }

  /** Phiếu lương tháng đó của nhân viên đã duyệt / đã trả thì không đổi được. */
  async assertPayslipOpen(
    this: StoresService,
    employeeProfileId: string,
    workDate: string,
    // Callers inside a transaction holding a lock must pass their manager so
    // this read stays on the transaction connection and never contends for a
    // new pooled one (deadlock risk); other callers keep the default pool.
    manager?: EntityManager,
  ) {
    const month = vnMonthOfDateString(workDate);
    if (!month) throw new BadRequestException('Ngày không hợp lệ');
    const repository = manager
      ? manager.getRepository(EmployeeSalary)
      : this.employeeSalaryRepository;
    const payslip = await repository.findOne({
      where: { employeeProfileId, month: toMonthMarker(month) },
    });
    if (payslip && this.isProtectedPayslip(payslip)) {
      throw new ConflictException({
        code: 'PAYSLIP_FINALIZED',
        message: 'Phiếu lương tháng này đã chốt, không ghi nhận thêm được',
      });
    }
  }

  /**
   * Khoản hệ thống "Ghi nhận khác" của một chiều (thưởng / phạt) cho cửa hàng:
   * tìm khoản đang có (theo dấu `ruleType`), không có thì tạo mới. Idempotent và
   * an toàn khi nhiều request đồng thời: chạy trong transaction, khoá advisory
   * trên cùng khoá với upsertPayrollSetting (`payroll-rules:<storeId>`) nên hai
   * lần ghi nhận "Ghi nhận khác" cùng lúc không tạo hai khoản trùng (và không
   * đua với lúc chủ lưu Thiết lập tính lương).
   *
   * Cách tính:
   * - Phạt: `MANUAL_AMOUNT` (chủ nhập số tiền mỗi lần — createPayrollRecord bắt
   *   buộc nhập qua manualAmountError).
   * - Thưởng: `FIXED` mỗi lần (OCCURRENCE), mức 0đ; nhận số tiền riêng của từng
   *   lần (acceptsRecordAmount) và createPayrollRecord bắt buộc nhập số tiền.
   * Cả hai được định giá đúng số chủ nhập qua pricedRecordsOf (ghi nhận có
   * amount), nên vào adjustmentBreakdown và tổng thưởng / phạt như mọi ghi nhận.
   */
  async findOrCreateOtherRecordRule(
    this: StoresService,
    storeId: string,
    category: 'bonus' | 'fine',
  ): Promise<StorePayrollRule> {
    const ruleCategory =
      category === 'fine' ? PayrollRuleCategory.FINE : PayrollRuleCategory.BONUS;
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `payroll-rules:${storeId}`,
      ]);
      const repo = manager.getRepository(StorePayrollRule);
      const existing = await repo.findOne({
        where: {
          storeId,
          ruleType: OTHER_RECORD_RULE_TYPE,
          category: ruleCategory,
          isActive: true,
        },
        order: { createdAt: 'DESC' },
      });
      if (existing) return existing;
      const config: RuleCalcConfig =
        category === 'fine'
          ? { kind: 'MANUAL_AMOUNT', unit: 'OCCURRENCE' }
          : { kind: 'FIXED', amount: 0, unit: 'OCCURRENCE' };
      const fallback = fallbackCalcModeOf(config, PayrollRuleCode.CUSTOM);
      const today = vnDateString();
      return repo.save(
        repo.create({
          storeId,
          category: ruleCategory,
          name: OTHER_RECORD_RULE_NAME,
          ruleType: OTHER_RECORD_RULE_TYPE,
          calcType: PayrollCalcType.AMOUNT,
          value: fallback.value,
          isActive: true,
          isCustom: true,
          code: PayrollRuleCode.CUSTOM,
          calcMode: fallback.calcMode,
          threshold: fallback.threshold,
          calcConfig: config as unknown as Record<string, unknown>,
          validFrom: today,
        }),
      );
    });
  }

  async createPayrollRecord(
    this: StoresService,
    profileId: string,
    dto: CreatePayrollRecordDto,
    ownerAccountId: string,
  ) {
    const profile = await this.profileRepository.findOne({ where: { id: profileId } });
    if (!profile?.storeId || !isShiftEligibleEmploymentStatus(profile.employmentStatus)) {
      throw new NotFoundException('Không tìm thấy nhân viên đang làm');
    }
    // Đúng một trong hai: khoản có sẵn (ruleId) HOẶC "Ghi nhận khác"
    // (otherCategory). Có cả hai = request mơ hồ; không có = thiếu dữ liệu.
    if (!!dto.ruleId === !!dto.otherCategory) {
      throw new BadRequestException(
        'Cần đúng một trong "ruleId" hoặc "otherCategory"',
      );
    }
    let rule = dto.otherCategory
      ? await this.findOrCreateOtherRecordRule(profile.storeId, dto.otherCategory)
      : await this.payrollRuleRepository.findOne({
          where: { id: dto.ruleId, storeId: profile.storeId },
        });
    if (!rule) {
      // App còn giữ id của phiên bản đã hết hạn (khoản vừa được sửa): ghi nhận
      // vào phiên bản đang áp dụng của cùng khoản.
      const stale = await this.payrollRuleRepository.findOne({
        where: { id: dto.ruleId, storeId: profile.storeId },
        withDeleted: true,
      });
      if (stale?.validTo) {
        rule = await this.payrollRuleRepository.findOne({
          where: { storeId: profile.storeId, lineageId: stale.lineageId || stale.id },
          order: { createdAt: 'DESC' },
        });
      }
    }
    const revenueBased =
      rule?.calcConfig?.kind === 'PERCENT' && rule.calcConfig.base === 'REVENUE';
    if (
      !rule ||
      !rule.isActive ||
      !rule.calcMode ||
      // Theo % doanh số tháng: tự tính từ đơn hàng, ghi nhận tay không có tác dụng.
      revenueBased ||
      !MANUAL_PAYROLL_RULE_CODES.has(rule.code ?? '') ||
      (rule.category !== PayrollRuleCategory.BONUS &&
        rule.category !== PayrollRuleCategory.FINE)
    ) {
      throw new BadRequestException('Khoản này không ghi nhận thủ công được');
    }
    // Khoản chỉ áp dụng cho một số nhân viên: không ghi nhận cho người khác.
    if (rule.employeeProfileIds?.length && !rule.employeeProfileIds.includes(profile.id)) {
      throw new BadRequestException('Khoản này không áp dụng cho nhân viên này');
    }
    const workDate = dto.workDate;
    // Chỉ ngày có thật trong tháng này, không sau hôm nay: tháng trước tính lại
    // theo hợp đồng / khoản hiện tại sẽ làm đổi lương cũ; ngày tương lai tạo
    // bảng lương tháng sau.
    const parsed = new Date(`${workDate}T00:00:00Z`);
    const today = vnDateString();
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== workDate ||
      workDate.slice(0, 7) !== today.slice(0, 7) ||
      workDate > today
    ) {
      throw new BadRequestException('Chỉ ghi nhận được cho một ngày từ đầu tháng này đến hôm nay');
    }
    // Phiếu lương định giá một lần ghi nhận theo PHIÊN BẢN của khoản áp dụng
    // cho CHÍNH ngày ghi nhận (cửa sổ [validFrom, validTo)), không theo ruleId
    // của bản ghi. Vì vậy phải định giá số tiền theo phiên bản của ngày đó: ghi
    // nhận lùi ngày vào cửa sổ của một phiên bản "Tuỳ chọn" cũ (khoản nay đã đổi
    // sang cách khác) vẫn phải lưu số tiền, nếu không khoản đó tính 0đ.
    const currentConfig = normalizeRuleCalcConfig(rule.calcConfig, rule.name);
    const currentIsManual = typeof currentConfig !== 'string' && currentConfig.kind === 'MANUAL_AMOUNT';
    let dateConfig = currentConfig;
    if (workDate < today) {
      const lineage = rule.lineageId || rule.id;
      const versions = await this.payrollRuleRepository.find({
        where: [
          { storeId: profile.storeId, id: lineage },
          { storeId: profile.storeId, lineageId: lineage },
        ],
        withDeleted: true,
      });
      const onDate = ruleVersionOnDate(versions, workDate);
      if (onDate) dateConfig = normalizeRuleCalcConfig(onDate.calcConfig, onDate.name);
    }
    const dateIsManual = typeof dateConfig !== 'string' && dateConfig.kind === 'MANUAL_AMOUNT';

    if (dto.amount != null && !acceptsRecordAmount(rule) && !dateIsManual) {
      // Số tiền riêng chỉ cho khoản nhận amount (Tuỳ chọn / FIXED mỗi lần) HOẶC
      // ngày rơi vào cửa sổ "Tuỳ chọn" cũ (ghi đè, vẫn tính đúng số đó).
      throw new BadRequestException(
        'Khoản này tính theo số lượng, không nhập số tiền riêng cho từng lần được',
      );
    }
    // Khoản hiện tại "Tuỳ chọn", hoặc khoản hệ thống "Ghi nhận khác" (cả chiều
    // thưởng lẫn phạt): chủ BẮT BUỘC nhập số tiền mỗi lần, số đó phải là số
    // nguyên dương (manualAmountError). Thiếu / sai → 400 câu báo chung.
    if (currentIsManual || isSystemOtherRecordRule(rule)) {
      const amountError = manualAmountError(dto.amount);
      if (amountError) throw new BadRequestException(amountError);
    }
    if (rule.code === PayrollRuleCode.DAMAGE && !dto.note?.trim()) {
      throw new BadRequestException(DAMAGE_REASON_REQUIRED);
    }
    await this.assertPayslipOpen(profile.id, workDate);
    // Số tiền của một lần "Tuỳ chọn" (hoặc số tiền riêng client gửi) là tiền của
    // CẢ lần → số lượng luôn 1. Lưu đúng một lần lúc ghi nhận; recompute đọc lại.
    let storedAmount: number | null;
    let storedQuantity: number;
    if (currentIsManual || dto.amount != null) {
      // Khoản Tuỳ chọn hiện tại (đã kiểm ở trên) hoặc client gửi số tiền riêng
      // (kể cả ghi nhận lùi vào cửa sổ Tuỳ chọn cũ): lưu đúng số đó, số lượng 1.
      storedAmount = Math.round(Number(dto.amount));
      storedQuantity = 1;
    } else if (dateIsManual) {
      // Ghi nhận lùi vào cửa sổ "Tuỳ chọn" cũ nhưng client KHÔNG gửi số tiền:
      // định giá theo cách tính HIỆN TẠI để đúng số chủ nhìn thấy. FIXED /
      // UNIT_PRICE = số tiền × số lượng; cách khác không ra số cố định → chặn.
      const currentKind = typeof currentConfig === 'string' ? null : currentConfig.kind;
      if (currentKind === 'FIXED' || currentKind === 'UNIT_PRICE') {
        const quantity = Math.round(Number(dto.quantity) * 100) / 100;
        const unitAmount = typeof currentConfig === 'string' ? 0 : Number(currentConfig.amount) || 0;
        // Mức 0đ: lưu null (CHECK amount > 0 của bảng), lần đó vẫn tính 0đ.
        const amount = Math.round(unitAmount * quantity);
        storedAmount = amount > 0 ? amount : null;
        storedQuantity = 1;
      } else {
        throw new BadRequestException('Ngày này khoản tính theo số tiền tuỳ chọn, hãy nhập số tiền');
      }
    } else {
      storedAmount = null;
      storedQuantity = Math.round(Number(dto.quantity) * 100) / 100;
    }
    const repo = this.dataSource.getRepository(EmployeePayrollRecord);
    const saved = await repo.save(
      repo.create({
        storeId: profile.storeId,
        employeeProfileId: profile.id,
        ruleId: rule.id,
        ruleName: rule.name,
        category: rule.category,
        workDate,
        quantity: storedQuantity,
        amount: storedAmount,
        note: dto.note?.trim() || null,
        createdByAccountId: ownerAccountId,
      }),
    );
    await this.recomputeEmployeePayslipForWorkDate({
      employeeProfileId: profile.id,
      storeId: profile.storeId,
      workDate,
    });
    // Trả thêm số tiền đã lưu (additive): app chủ dùng để hiện lại; app cũ bỏ
    // qua trường này.
    return { id: saved.id, amount: storedAmount };
  }

  /**
   * Sửa một lần ghi nhận thưởng / vi phạm (popup Thưởng / Phạt ở sao kê lương
   * của app chủ). Cùng luật với ghi nhận mới: ngày trong tháng này tới hôm
   * nay, phiếu lương chưa chốt; khoản giữ nguyên. Phiếu lương tính lại ngay.
   */
  async updatePayrollRecord(
    this: StoresService,
    recordId: string,
    dto: {
      workDate?: string;
      quantity?: number;
      amount?: number | null;
      note?: string | null;
    },
  ) {
    const repo = this.dataSource.getRepository(EmployeePayrollRecord);
    const record = await repo.findOne({ where: { id: recordId } });
    if (!record) throw new NotFoundException('Không tìm thấy ghi nhận');
    const before = String(record.workDate).slice(0, 10);
    await this.assertPayslipOpen(record.employeeProfileId, before);
    // Nạp khoản của bản ghi MỘT lần (kể cả phiên bản đã hết hạn) để biết kiểu
    // tính và kiểm hư hao, tránh truy vấn lại. Khoản "Tuỳ chọn": số tiền do chủ
    // nhập, có thể sửa nhưng phải là bội 10.000đ và không được xoá về trống.
    const rule = record.ruleId
      ? await this.payrollRuleRepository.findOne({
          where: { id: record.ruleId },
          withDeleted: true,
        })
      : null;
    const isManual = (rule?.calcConfig as RuleCalcConfig | null | undefined)?.kind === 'MANUAL_AMOUNT';
    const changes: {
      workDate?: string;
      quantity?: number;
      amount?: number | null;
      note?: string | null;
    } = {};
    if (dto.workDate !== undefined && dto.workDate !== before) {
      const parsed = new Date(`${dto.workDate}T00:00:00Z`);
      const today = vnDateString();
      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== dto.workDate ||
        dto.workDate.slice(0, 7) !== today.slice(0, 7) ||
        dto.workDate > today
      ) {
        throw new BadRequestException('Chỉ ghi nhận được cho một ngày từ đầu tháng này đến hôm nay');
      }
      await this.assertPayslipOpen(record.employeeProfileId, dto.workDate);
      changes.workDate = dto.workDate;
    }
    // Khoản "Tuỳ chọn": số lượng do app chủ (kể cả bản cũ) gửi kèm {quantity:1}
    // khi chỉ sửa ghi chú — bỏ qua hoàn toàn vì tiền không theo số lượng.
    if (dto.quantity !== undefined && !isManual) {
      changes.quantity = Math.round(Number(dto.quantity) * 100) / 100;
    }
    if (dto.amount != null) {
      if (isManual) {
        // Tuỳ chọn: sửa số tiền được, số nguyên dương (manualAmountError).
        const amountError = manualAmountError(dto.amount);
        if (amountError) throw new BadRequestException(amountError);
      } else if (!acceptsRecordAmount(rule)) {
        throw new BadRequestException(
          'Khoản này tính theo số lượng, không nhập số tiền riêng cho từng lần được',
        );
      }
      changes.amount = Math.round(Number(dto.amount));
      // Tiền của cả lần đó: số lượng về 1 (không nhân thêm).
      changes.quantity = 1;
    } else if (dto.amount === null) {
      // Tuỳ chọn: không cho xoá số tiền (sẽ đưa phạt về 0đ).
      if (isManual) {
        throw new BadRequestException('Khoản Tuỳ chọn cần có số tiền');
      }
      changes.amount = null;
    } else if (dto.quantity !== undefined && record.amount != null && !isManual) {
      // App chủ bản cũ chỉ biết số lượng: sửa số lượng của lần đang có số tiền
      // riêng thì bỏ số tiền riêng, để tiền theo đúng số lượng nó hiển thị.
      // Không áp cho khoản Tuỳ chọn (số tiền phải giữ nguyên).
      changes.amount = null;
    }
    if (dto.note !== undefined) changes.note = dto.note?.trim() || null;
    // Hư hao / bể vỡ: không xoá trắng lý do của lần đã ghi.
    if (changes.note === null && dto.note !== undefined && rule?.code === PayrollRuleCode.DAMAGE) {
      throw new BadRequestException(DAMAGE_REASON_REQUIRED);
    }
    if (!Object.keys(changes).length) return { id: record.id };
    await repo.update({ id: record.id }, changes as any);
    const after = changes.workDate ? String(changes.workDate) : before;
    await this.recomputeEmployeePayslipForWorkDate({
      employeeProfileId: record.employeeProfileId,
      storeId: record.storeId,
      workDate: after,
    });
    if (after.slice(0, 7) !== before.slice(0, 7)) {
      await this.recomputeEmployeePayslipForWorkDate({
        employeeProfileId: record.employeeProfileId,
        storeId: record.storeId,
        workDate: before,
      });
    }
    return { id: record.id };
  }

  async deletePayrollRecord(this: StoresService, recordId: string) {
    const repo = this.dataSource.getRepository(EmployeePayrollRecord);
    const record = await repo.findOne({ where: { id: recordId } });
    if (!record) throw new NotFoundException('Không tìm thấy ghi nhận');
    const workDate = String(record.workDate).slice(0, 10);
    await this.assertPayslipOpen(record.employeeProfileId, workDate);
    await repo.softDelete({ id: record.id });
    await this.recomputeEmployeePayslipForWorkDate({
      employeeProfileId: record.employeeProfileId,
      storeId: record.storeId,
      workDate,
    });
    return { deleted: true };
  }

  // Helper method to create or update monthly summary
  async createOrUpdateMonthlySummary(
    this: StoresService,
    employeeProfileId: string,
    baseSalary: number = 0,
    month?: Date,
    manager?: EntityManager,
  ) {
    // Default is the current Vietnam month, not the server clock's month.
    const targetMonth = month || toMonthMarker(vnMonthOf());

    const repository = manager
      ? manager.getRepository(EmployeeMonthlySummary)
      : this.monthlySummaryRepository;
    const existing = await repository.findOne({
      where: { employeeProfileId, month: targetMonth },
    });

    if (existing) {
      return existing;
    }

    const summary = repository.create({
      employeeProfileId,
      month: targetMonth,
      baseSalary,
      estimatedSalary: 0, // Sẽ được tính sau khi nhân viên checkin
    });

    return repository.save(summary);
  }

  // Monthly Payroll management
  async createPayroll(
    this: StoresService,
    storeId: string,
    data: Partial<MonthlyPayroll>,
  ) {
    const payroll = this.payrollRepository.create({
      ...this.creatableRow(this.payrollRepository, data),
      storeId,
    });
    return this.payrollRepository.save(payroll);
  }

  async getPayrolls(this: StoresService, storeId: string) {
    return this.payrollRepository.find({
      where: { storeId },
      order: { month: 'DESC' },
    });
  }

  async getPayrollById(this: StoresService, id: string) {
    return this.payrollRepository.findOne({ where: { id } });
  }

  async getPayrollByMonth(
    this: StoresService,
    storeId: string,
    date: Date | string,
  ) {
    return this.payrollRepository.findOne({
      where: { storeId, month: this.parsePayrollMonthMarker(date) },
    });
  }

  async updatePayroll(
    this: StoresService,
    id: string,
    data: Partial<MonthlyPayroll>,
  ) {
    await this.payrollRepository.update(id, data);
    return this.payrollRepository.findOne({ where: { id } });
  }

  async deletePayroll(this: StoresService, id: string) {
    // Deleting a payroll cascades to its payslips. Advances recorded against
    // those payslips are money records and must never be removed with them
    // (the FK is ON DELETE NO ACTION, so the database would refuse anyway).
    // Soft-deleted payslips and advance requests still hold the foreign key,
    // so they count: missing them turned the 409 into a 23503 500.
    const advances = await this.salaryAdvanceRequestRepository
      .createQueryBuilder('request')
      .withDeleted()
      .innerJoin('request.employeeSalary', 'salary')
      .where('salary.monthlyPayrollId = :payrollId', { payrollId: id })
      .getCount();
    if (advances > 0) {
      throw new ConflictException(
        'Không thể xoá phiếu lương đã có yêu cầu ứng lương',
      );
    }
    await this.payrollRepository.delete(id);
    return { message: 'Payroll deleted successfully' };
  }

  /**
   * Find or create the MonthlyPayroll scaffold row for a store+month.
   * Shared by payroll generation/recalculation, onboarding and the
   * real-time salary update on check-out, so every write path is guaranteed
   * a MonthlyPayroll to attach EmployeeSalary rows to (fixes orphaned
   * EmployeeSalary.monthlyPayrollId when check-out happens before the
   * monthly cron/generate endpoint has ever run for that month).
   *
   * Takes a per-(store, month) advisory lock that is held until the caller's
   * transaction ends, which serializes every payslip writer for that month.
   */
  async findOrCreateMonthlyPayroll(
    this: StoresService,
    storeId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<MonthlyPayroll> {
    if (!manager) {
      return this.dataSource.transaction((transactionManager) =>
        this.findOrCreateMonthlyPayroll(storeId, month, transactionManager),
      );
    }
    // Key format must stay `<year>-<unpadded month>` (e.g. 2026-9), as before
    // the Vietnam-month refactor: during a rolling deploy old and new
    // instances must contend on the same lock.
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [monthlyPayrollLockKey(storeId, month)],
    );
    const monthMarker = toMonthMarker(month);
    const repo = manager.getRepository(MonthlyPayroll);
    let payroll = await repo.findOne({
      where: { storeId, month: monthMarker },
    });
    if (payroll) return payroll;

    payroll = repo.create({
      storeId,
      month: monthMarker,
      estimatedPayment: 0,
      salaryFund: 0,
      totalBonus: 0,
      totalPenalty: 0,
      totalOvertime: 0,
      totalPendingApproval: 0,
      totalApproved: 0,
      isFinalized: false,
    });
    return repo.save(payroll);
  }

  /**
   * Month argument of the generate/recalculate entry points: a raw API string
   * ('YYYY-MM-DD', 'YYYY-MM', 'MM/YYYY', ISO datetime) or an instant. Omitted
   * means the current Vietnam month.
   */
  resolveMonthArg(this: StoresService, date?: Date | string | null): VnMonth {
    if (date === undefined || date === null || date === '') return vnMonthOf();
    return this.parsePayrollMonth(date);
  }

  /**
   * Month parameter of the payroll read/write endpoints ('MM/YYYY', 'YYYY-MM',
   * 'YYYY-MM-DD', ISO datetime or Date), as a Vietnam month.
   */
  parsePayrollMonth(
    this: StoresService,
    input: string | Date | null | undefined,
  ): VnMonth {
    const month = parseVnMonthInput(input);
    if (!month) throw new BadRequestException('Tháng không hợp lệ');
    return month;
  }

  parsePayrollMonthMarker(
    this: StoresService,
    input: string | Date | null | undefined,
  ): Date {
    return toMonthMarker(this.parsePayrollMonth(input));
  }

  /**
   * Generates (or regenerates) the payroll for a store and month. Idempotent:
   * payslips are updated in place and never deleted, so salary advances
   * recorded against them survive. APPROVED and PAID payslips are only linked
   * to the payroll, never recomputed.
   */
  async createMonthlyPayrollForStore(
    this: StoresService,
    storeId: string,
    date?: Date | string,
  ) {
    return this.rebuildStorePayrollForMonth(
      storeId,
      this.resolveMonthArg(date),
    );
  }

  /**
   * Recalculates the payroll for a store and month from attendance, updating
   * PENDING/REJECTED payslips in place. Same routine as generation: it never
   * deletes payslips, so approved advances are preserved and re-applied.
   */
  async recalculatePayroll(
    this: StoresService,
    storeId: string,
    date?: Date | string,
  ) {
    return this.rebuildStorePayrollForMonth(
      storeId,
      this.resolveMonthArg(date),
    );
  }

  async rebuildStorePayrollForMonth(
    this: StoresService,
    storeId: string,
    month: VnMonth,
  ): Promise<MonthlyPayroll> {
    return this.dataSource.transaction(async (manager) => {
      // Takes the per-(store, month) advisory lock for the whole rebuild.
      const payroll = await this.findOrCreateMonthlyPayroll(
        storeId,
        month,
        manager,
      );
      const rules = await this.loadPayrollRulesForMonth(storeId, month, manager);
      const standardWorkingDays = await this.getStandardWorkingDays(
        storeId,
        month,
        manager,
      );
      // One template for the whole rebuild (not one query per employee).
      const payslipTemplate = await this.loadPayslipTemplate(storeId, manager);
      // Everyone who can work shifts is paid: active and probation staff.
      // ON_LEAVE staff are still skipped, as before: they are not rostered,
      // and a payslip they already have is left as it is (not rebuilt).
      const employees = await manager.getRepository(EmployeeProfile).find({
        where: {
          storeId,
          employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
        },
        relations: ['contracts'],
      });

      const counts = { protected: 0, updated: 0, inserted: 0 };
      const now = new Date();
      for (const employee of employees) {
        const existing = await this.lockEmployeePayslip(
          manager,
          employee.id,
          month,
        );
        if (existing && this.isProtectedPayslip(existing)) {
          counts[
            await this.upsertEmployeePayslip(manager, {
              employeeProfileId: employee.id,
              month,
              monthlyPayrollId: payroll.id,
              payslip: null,
              allowances: null,
              existing,
            })
          ] += 1;
          continue;
        }

        const contract = employee.contracts?.find((c) => c.isActive) ?? null;
        let payslip: PayslipComputation | null = null;
        let rebuiltLines: PayslipAdjustmentLine[] = [];
        if (contract) {
          const { rate, adjustment } = await this.resolveRateForMonth(
            employee.id,
            contract,
            month,
            manager,
          );
          if (adjustment) {
            // Existing behaviour: an adjustment for the month is written back
            // to the active contract when payroll is generated.
            await manager
              .getRepository(EmployeeContract)
              .update(contract.id, { salaryAmount: rate });
          }
          const composed = await this.computeEmployeePayslip({
            manager,
            employeeProfileId: employee.id,
            storeId,
            month,
            contract,
            rate,
            rules,
            standardWorkingDays,
            existingSalaryId: existing?.id ?? null,
            otherDeductions: existing?.otherDeductions,
            now,
            stint: employee,
            payslipRows: payslipTemplate,
          });
          payslip = composed.payslip;
          rebuiltLines = effectiveAdjustmentLines(
            computeRuleAdjustmentBreakdown(
              composed.rules,
              composed.facts,
              composed.payslip.earnedBaseSalary,
            ),
            composed.payslip,
          );
        }

        counts[
          await this.upsertEmployeePayslip(manager, {
            employeeProfileId: employee.id,
            month,
            monthlyPayrollId: payroll.id,
            payslip,
            allowances: contract?.allowances ?? null,
            existing,
          })
        ] += 1;
        // Tính lại cả cửa hàng (chủ đổi thiết lập / mẫu phiếu): chỉ cập nhật
        // ảnh chụp, không báo — không phải nhân viên vừa phát sinh khoản nào.
        if (payslip) {
          await this.recordAdjustmentSnapshot(manager, employee.id, month, rebuiltLines);
        }
      }

      const totals = await this.refreshMonthlyPayrollTotals(
        manager,
        payroll.id,
      );
      // Counts only: per-employee amounts are not log material.
      this.logger.log(
        `[Payroll] store=${storeId} month=${month.label} employees=${employees.length} protected=${counts.protected} updated=${counts.updated} inserted=${counts.inserted}`,
      );
      return Object.assign(payroll, totals);
    });
  }

  isProtectedPayslip(
    this: StoresService,
    salary: Pick<EmployeeSalary, 'paymentStatus'>,
  ) {
    return (
      salary.paymentStatus === PaymentStatus.APPROVED ||
      salary.paymentStatus === PaymentStatus.PAID
    );
  }

  /**
   * Locks the employee's payslip row for the month, including a soft-deleted
   * one (it still occupies the unique (employee, month) key).
   */
  async lockEmployeePayslip(
    this: StoresService,
    manager: EntityManager,
    employeeProfileId: string,
    month: VnMonth,
  ): Promise<EmployeeSalary | null> {
    return manager.getRepository(EmployeeSalary).findOne({
      where: { employeeProfileId, month: toMonthMarker(month) },
      withDeleted: true,
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * The single payslip writer for generation, recalculation and check-out.
   *
   * Invariants: never deletes a payslip; never changes paymentStatus,
   * approvedAt or paidAt; APPROVED/PAID payslips are only linked to the
   * payroll. `advancePayment` is always re-derived from the APPROVED salary
   * advance requests, under the row lock, so it cannot be lost or doubled.
   *
   * `payslip: null` writes a zero payslip (employee without an active
   * contract) that still deducts approved advances.
   */
  async upsertEmployeePayslip(
    this: StoresService,
    manager: EntityManager,
    input: {
      employeeProfileId: string;
      month: VnMonth;
      monthlyPayrollId: string;
      payslip: PayslipComputation | null;
      allowances: Record<string, number> | null;
      /** Row already loaded under lock by the caller; omitted = load it here. */
      existing?: EmployeeSalary | null;
    },
  ): Promise<'protected' | 'updated' | 'inserted'> {
    const repository = manager.getRepository(EmployeeSalary);
    const existing =
      input.existing !== undefined
        ? input.existing
        : await this.lockEmployeePayslip(
            manager,
            input.employeeProfileId,
            input.month,
          );

    if (existing && this.isProtectedPayslip(existing)) {
      if (!existing.monthlyPayrollId) {
        await repository.update(existing.id, {
          monthlyPayrollId: input.monthlyPayrollId,
        });
      }
      return 'protected';
    }

    const advancePayment = await this.sumApprovedAdvances(
      existing?.id,
      manager,
    );
    // The owner's entered "khấu trừ khác" stays stored; the payslip takes it
    // unless the store's template removed the "Khấu trừ" row.
    const otherDeductions = Math.round(Number(existing?.otherDeductions) || 0);
    const payslip = input.payslip;
    const template = payslip?.payslipRows ?? null;
    const extras = payslipExtraTotals(template);
    const totals = computePayslipTotals({
      earnedBase: payslip?.earnedBaseSalary ?? 0,
      allowancesTotal: payslip?.allowancesTotal ?? 0,
      bonus: payslip?.bonus ?? 0,
      penalty: payslip?.penalty ?? 0,
      advancePayment,
      otherDeductions: isBuiltinRemoved(template, PayslipBuiltinRow.DEDUCTION)
        ? 0
        : otherDeductions,
      extraIncome: extras.additions,
      extraDeductions: extras.deductions,
    });

    const payload: Partial<EmployeeSalary> = {
      monthlyPayrollId: input.monthlyPayrollId,
      baseSalary: payslip?.baseSalary ?? 0,
      paymentType: payslip?.paymentType ?? PaymentType.MONTH,
      earnedBaseSalary: payslip?.earnedBaseSalary ?? 0,
      allowances: input.allowances ?? {},
      bonus: payslip?.bonus ?? 0,
      penalty: payslip?.penalty ?? 0,
      workingDays: payslip?.workingDays ?? 0,
      workingHours: payslip?.workingHours ?? 0,
      unauthorizedLeaveDays: payslip?.unauthorizedLeaveDays ?? 0,
      advancePayment: Math.round(advancePayment),
      otherDeductions,
      payslipRows: template,
      ...totals,
    };

    if (existing) {
      await repository.update(existing.id, payload);
      if (existing.deletedAt) await repository.restore(existing.id);
      return 'updated';
    }

    await repository.save(
      repository.create({
        ...payload,
        employeeProfileId: input.employeeProfileId,
        month: toMonthMarker(input.month),
      }),
    );
    return 'inserted';
  }

  /**
   * Payroll totals from the payslips actually linked to it (including rows of
   * employees who have since left), recomputed with SQL SUM.
   */
  async refreshMonthlyPayrollTotals(
    this: StoresService,
    manager: EntityManager,
    payrollId: string,
  ): Promise<{
    estimatedPayment: number;
    totalBonus: number;
    totalPenalty: number;
    totalPendingApproval: number;
  }> {
    // Dự chi (và bản sao totalPendingApproval) BỎ phiếu đang tạm ngưng VÀ được
    // đánh dấu trừ khỏi tổng (exclude_from_total). Thưởng / phạt vẫn tính đủ.
    const raw = await manager
      .getRepository(EmployeeSalary)
      .createQueryBuilder('salary')
      .select(
        `COALESCE(SUM(salary.netSalary) FILTER (WHERE salary.id NOT IN (
            SELECT s.employee_salary_id FROM employee_salary_suspensions s
             WHERE s.resumed_at IS NULL AND s.deleted_at IS NULL
               AND s.exclude_from_total = true)), 0)`,
        'estimatedPayment',
      )
      .addSelect('COALESCE(SUM(salary.bonus), 0)', 'totalBonus')
      .addSelect('COALESCE(SUM(salary.penalty), 0)', 'totalPenalty')
      .where('salary.monthlyPayrollId = :payrollId', { payrollId })
      .getRawOne<{
        estimatedPayment: string;
        totalBonus: string;
        totalPenalty: string;
      }>();
    const totals = {
      estimatedPayment: Number(raw?.estimatedPayment || 0),
      totalBonus: Number(raw?.totalBonus || 0),
      totalPenalty: Number(raw?.totalPenalty || 0),
      totalPendingApproval: Number(raw?.estimatedPayment || 0),
    };
    await manager.getRepository(MonthlyPayroll).update(payrollId, totals);
    return totals;
  }

  /**
   * An employee's shift assignments whose slot work date is in the Vietnam
   * month, bound as 'YYYY-MM-DD' strings so the window never depends on the
   * server timezone.
   */
  async loadMonthlyAssignments(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<PayrollAssignmentFact[]> {
    const repository = manager
      ? manager.getRepository(ShiftAssignment)
      : this.shiftAssignmentRepository;
    const assignments = await repository
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      // Template times: a slot without its own start / end uses them (the
      // effective window of the v2 overtime / night / absent minutes).
      .leftJoinAndSelect('slot.workShift', 'slotWorkShift')
      .innerJoin('slot.cycle', 'cycle')
      .where('sa.employeeId = :employeeProfileId', { employeeProfileId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('slot.workDate >= :monthStart', { monthStart: month.key })
      .andWhere('slot.workDate < :monthEnd', {
        monthEnd: month.endExclusiveDate,
      })
      .getMany();

    // Approved leave for the month, read on the same manager as the
    // attendance so both come from one snapshot under the payroll lock. A
    // shift covered by it (full-day leave types, or a timed leave attached to
    // that exact shift) is authorized leave and never counts as an absence.
    const leaveRepository = manager
      ? manager.getRepository(EmployeeLeaveRequest)
      : this.leaveRequestRepository;
    const approvedLeaves = assignments.length
      ? ((await leaveRepository.find({
          where: {
            employeeProfileId,
            status: LeaveRequestStatus.APPROVED,
            startDate: LessThanOrEqual(month.lastDate),
            endDate: MoreThanOrEqual(month.key),
          },
          take: 500,
        })) ?? [])
      : [];

    return assignments.map((a) => {
      const workDate = String(a.shiftSlot?.workDate ?? '').slice(0, 10);
      const window = effectiveWindowOf(a);
      return {
        id: a.id,
        workDate,
        workShiftId: a.shiftSlot?.workShiftId ?? null,
        shiftSlotId: a.shiftSlotId ?? a.shiftSlot?.id ?? null,
        shiftStartTime: a.shiftSlot?.startTime || a.shiftSlot?.workShift?.startTime || null,
        status: a.status,
        attendanceStatus: a.attendanceStatus ?? null,
        checkInTime: a.checkInTime ?? null,
        checkOutTime: a.checkOutTime ?? null,
        windowStart: window.start,
        windowEnd: window.end,
        workedMinutes: a.workedMinutes ?? null,
        lateMinutes: a.lateMinutes ?? null,
        earlyMinutes: a.earlyMinutes ?? null,
        shiftEarnings: a.shiftEarnings ?? null,
        leaveCovered:
          workDate !== '' &&
          approvedLeaves.some((leave) =>
            leaveCoversShift(leave, workDate, a.id),
          ),
      };
    });
  }

  /**
   * Standard working days for a store in a Vietnam month, from its configured
   * weekly days off. Falls back to calendar days when the store has no shift
   * config (never returns 0).
   */
  async getStandardWorkingDays(
    this: StoresService,
    storeId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<number> {
    const repository = manager
      ? manager.getRepository(StoreShiftConfig)
      : this.shiftConfigRepository;
    const config = await repository.findOne({
      where: { storeId },
      select: ['id', 'daysOff'],
    });
    return countWorkingDaysInMonth(
      month.year,
      month.monthIndex,
      config?.daysOff,
    );
  }

  /**
   * The contract rate for a month: the latest SalaryAdjustment effective that
   * month, else the contract's salary amount.
   */
  async resolveRateForMonth(
    this: StoresService,
    employeeProfileId: string,
    contract: EmployeeContract,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<{ rate: number; adjustment: SalaryAdjustment | null }> {
    const repository = manager
      ? manager.getRepository(SalaryAdjustment)
      : this.salaryAdjustmentRepository;
    let rows = await repository.find({
      where: { employeeProfileId },
      order: { effectiveMonth: 'ASC', createdAt: 'ASC' },
    });
    // Bound adjustments to the active contract so a stale pre-renewal
    // adjustment cannot override a renewed contract's salaryAmount.
    const startKey = contract.startDate
      ? (parseVnMonthInput(contract.startDate)?.key ?? null)
      : null;
    if (startKey) {
      rows = rows.filter((r) => rateMonthKey(r.effectiveMonth) >= startKey);
    }
    const { rate, adjustment } = selectRateForMonth(
      rows,
      month.key,
      Number(contract.salaryAmount),
    );
    return {
      rate: Number.isFinite(rate) ? rate : 0,
      adjustment: adjustment ?? null,
    };
  }

  // --- Payslip template ("Thiết lập tính lương" → bảng lương nhân viên) ---

  /** The store's payslip template (no stored rows: the default payslip). */
  async loadPayslipTemplate(
    this: StoresService,
    storeId: string,
    manager?: EntityManager,
  ): Promise<PayslipRowsSnapshot | null> {
    // Unit-test doubles may have no manager / repository for this table.
    const repository = (manager ?? this.dataSource?.manager)?.getRepository?.(
      StorePayslipRow,
    );
    if (!repository?.find) return null;
    const rows = await repository.find({
      where: { storeId },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
    return rows?.length ? payslipRowsSnapshot(rows) : null;
  }

  /**
   * Phụ cấp of a stored payslip: its allowances, or 0 when the template it
   * was computed with removed the row (the stored jsonb keeps the contract's).
   */
  storedAllowancesTotal(this: StoresService, row: EmployeeSalary): number {
    return isBuiltinRemoved(
      readPayslipRowsSnapshot(row.payslipRows),
      PayslipBuiltinRow.ALLOWANCE,
    )
      ? 0
      : sumAllowances(row.allowances);
  }

  /** Stored figures of rows the payslip's template removed, zeroed. */
  removedPayslipFigures(this: StoresService, row: EmployeeSalary) {
    const snapshot = readPayslipRowsSnapshot(row.payslipRows);
    return {
      ...(isBuiltinRemoved(snapshot, PayslipBuiltinRow.ALLOWANCE)
        ? { allowances: {} }
        : {}),
      ...(isBuiltinRemoved(snapshot, PayslipBuiltinRow.DEDUCTION)
        ? { otherDeductions: 0 }
        : {}),
    };
  }

  /** A payslip's stored snapshot as the apps read it (default when none). */
  payslipRowsOf(this: StoresService, value: unknown): PayslipRowsSnapshot {
    return readPayslipRowsSnapshot(value) ?? payslipRowsSnapshot([]);
  }

  async getPayslipRows(
    this: StoresService,
    storeId: string,
  ): Promise<PayslipRowsSnapshot> {
    return (await this.loadPayslipTemplate(storeId)) ?? payslipRowsSnapshot([]);
  }

  /**
   * Replaces the store's payslip template. Built-in rows: a label (renamed)
   * or `removed`; extra lines: label, PLUS / MINUS and an amount. The current
   * month's stored payslips are then recomputed with it (when that month's
   * payroll exists; the live salary screen always reads the template).
   * Finalized / approved payslips keep their own snapshot.
   */
  async savePayslipRows(
    this: StoresService,
    storeId: string,
    body: SavePayslipRowsDto,
  ): Promise<PayslipRowsSnapshot & { recalculationFailed?: boolean }> {
    const builtins = body?.builtins ?? {};
    const items = Array.isArray(body?.items) ? body.items : [];
    // Hàng theo ngày công / giờ / ca: đơn giá × số lượng tháng phải còn nằm
    // trong cột tiền của phiếu lương (numeric(12,2)), không thì tính lại lương
    // cả cửa hàng hỏng.
    for (const item of items) {
      if (
        payslipRowUnitOf(item.unit) !== PayslipRowUnit.MONTH &&
        Number(item.amount) > PAYSLIP_ROW_UNIT_PRICE_MAX
      ) {
        throw new BadRequestException(
          `Đơn giá của "${String(item.label).trim()}" tối đa ${PAYSLIP_ROW_UNIT_PRICE_MAX.toLocaleString('vi-VN')}đ`,
        );
      }
    }
    await this.dataSource.transaction(async (manager) => {
      // Saves of one store run one after the other: two concurrent
      // delete-then-insert would otherwise both insert their extra lines
      // (and pay them twice).
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `payslip-rows:${storeId}`,
      ]);
      const repository = manager.getRepository(StorePayslipRow);
      // App chủ bản cũ không gửi `unit`: hàng cùng tên + dấu giữ cách tính
      // đang lưu, không bị lặng lẽ đổi thành "cố định / tháng".
      const previousRows = (await repository.find({ where: { storeId } }))
        .filter((row) => row.builtinKey == null && row.isActive !== false);
      const previousUnits = previousRows.map((row) => ({
        key: `${row.sign}:${String(row.label ?? '').trim()}`,
        unit: payslipRowUnitOf(row.unit),
      }));
      // "Áp dụng cho" không gửi (app chủ bản cũ): giữ phạm vi đang lưu của hàng
      // cùng tên + dấu, không lặng lẽ mở hàng riêng ra cho cả cửa hàng.
      const previousScopes = previousRows.map((row) => ({
        key: `${row.sign}:${String(row.label ?? '').trim()}`,
        ids: Array.isArray(row.employeeProfileIds) && row.employeeProfileIds.length
          ? row.employeeProfileIds
          : null,
      }));
      // Chỉ nhận hồ sơ của chính cửa hàng này.
      const requestedIds = [
        ...new Set(items.flatMap((item) => (Array.isArray(item.employeeProfileIds) ? item.employeeProfileIds : []))),
      ];
      const storeProfileIds = new Set(
        requestedIds.length
          ? (
              await manager.getRepository(EmployeeProfile).find({
                where: { id: In(requestedIds), storeId },
                select: ['id'],
                withDeleted: true,
              })
            ).map((profile) => profile.id)
          : [],
      );
      const scopeFor = (item: (typeof items)[number]): string[] | null => {
        if (item.employeeProfileIds === undefined) {
          const key = `${item.sign === PayslipRowSign.MINUS ? PayslipRowSign.MINUS : PayslipRowSign.PLUS}:${String(item.label).trim()}`;
          const index = previousScopes.findIndex((row) => row.key === key);
          return index < 0 ? null : previousScopes.splice(index, 1)[0].ids;
        }
        const ids = (item.employeeProfileIds ?? []).filter((id) => storeProfileIds.has(id));
        if ((item.employeeProfileIds ?? []).length && !ids.length) {
          throw new BadRequestException(
            `"${String(item.label).trim()}": nhân viên được chọn không thuộc cửa hàng`,
          );
        }
        return ids.length ? [...new Set(ids)] : null;
      };
      const unitFor = (item: (typeof items)[number]): PayslipRowUnit => {
        if (item.unit) return payslipRowUnitOf(item.unit);
        const key = `${item.sign === PayslipRowSign.MINUS ? PayslipRowSign.MINUS : PayslipRowSign.PLUS}:${String(item.label).trim()}`;
        const index = previousUnits.findIndex((row) => row.key === key);
        if (index < 0) return PayslipRowUnit.MONTH;
        return previousUnits.splice(index, 1)[0].unit;
      };
      await repository.delete({ storeId });
      const rows: Partial<StorePayslipRow>[] = [];
      for (const key of Object.values(PayslipBuiltinRow)) {
        const builtin = builtins[key];
        if (!builtin) continue;
        const label = String(builtin.label ?? '').trim();
        const isDefault =
          !label || label === PAYSLIP_BUILTIN_DEFAULT_LABELS[key];
        if (!builtin.removed && isDefault) continue;
        rows.push({
          storeId,
          builtinKey: key,
          label: label || PAYSLIP_BUILTIN_DEFAULT_LABELS[key],
          sign:
            key === PayslipBuiltinRow.DEDUCTION
              ? PayslipRowSign.MINUS
              : PayslipRowSign.PLUS,
          amount: 0,
          sortOrder: 0,
          isActive: !builtin.removed,
        });
      }
      items.forEach((item, index) => {
        rows.push({
          storeId,
          builtinKey: null,
          label: String(item.label).trim(),
          sign:
            item.sign === PayslipRowSign.MINUS
              ? PayslipRowSign.MINUS
              : PayslipRowSign.PLUS,
          amount: Math.round(Number(item.amount) || 0),
          unit: unitFor(item),
          employeeProfileIds: scopeFor(item),
          sortOrder: index + 1,
          isActive: true,
        });
      });
      if (rows.length)
        await repository.save(rows.map((row) => repository.create(row)));
    });

    const month = vnMonthOf();
    const payroll = await this.dataSource
      .getRepository(MonthlyPayroll)
      .findOne({ where: { storeId, month: toMonthMarker(month) } });
    let recalculationFailed = false;
    if (payroll) {
      try {
        await this.recalculatePayroll(storeId);
      } catch (error) {
        recalculationFailed = true;
        this.logger?.warn(
          `Payslip template saved but recalculation failed for ${storeId}: ${String(error)}`,
        );
      }
    }
    const saved = await this.getPayslipRows(storeId);
    // The app tells the owner: this month's stored payslips still show the
    // previous template until the next recalculation.
    return recalculationFailed ? { ...saved, recalculationFailed } : saved;
  }

  /**
   * Đơn giá lương theo ca / vị trí / khung giờ của cửa hàng, kèm các ca và vị
   * trí đang dùng để app chọn.
   */
  async getWageRates(this: StoresService, storeId: string) {
    const [rates, shifts, roles] = await Promise.all([
      this.dataSource.getRepository(StoreWageRate).find({
        where: { storeId },
        order: { sortOrder: 'ASC', createdAt: 'ASC' },
      }),
      this.dataSource.getRepository(WorkShift).find({
        where: { storeId, isActive: true },
        order: { startTime: 'ASC' },
      }),
      this.dataSource.getRepository(StoreRole).find({
        where: { storeId, isActive: true },
        order: { name: 'ASC' },
      }),
    ]);
    return {
      rates: rates.map((r) => ({ id: r.id, ...wageRuleOf(r), name: r.name ?? null })),
      shifts: shifts.map((s) => ({
        id: s.id,
        name: s.shiftName,
        startTime: String(s.startTime ?? '').slice(0, 5),
        endTime: String(s.endTime ?? '').slice(0, 5),
      })),
      roles: roles.map((r) => ({ id: r.id, name: r.name })),
    };
  }

  /**
   * Thay cả danh sách đơn giá, rồi tính lại phiếu lương tháng này (chưa chốt)
   * như khi lưu mẫu bảng lương. Phiếu đã chốt / đã duyệt giữ nguyên.
   */
  async saveWageRates(this: StoresService, storeId: string, body: SaveWageRatesDto) {
    const input = Array.isArray(body?.rates) ? body.rates : [];
    const rates = input.map((rate, index) => {
      const label = `Đơn giá ${index + 1}`;
      const unit = rate.unit === 'SHIFT' ? 'SHIFT' : 'HOUR';
      const workShiftIds = Array.from(new Set(rate.workShiftIds ?? []));
      const roleIds = Array.from(new Set(rate.roleIds ?? []));
      const timeFrom = rate.timeFrom ?? null;
      const timeTo = rate.timeTo ?? null;
      if ((timeFrom == null) !== (timeTo == null)) {
        throw new BadRequestException(`${label}: khung giờ cần cả giờ bắt đầu và giờ kết thúc`);
      }
      if (timeFrom != null && minuteOfDay(timeFrom) === minuteOfDay(timeTo)) {
        throw new BadRequestException(`${label}: giờ bắt đầu và kết thúc khung giờ trùng nhau`);
      }
      if (timeFrom != null && unit === 'SHIFT') {
        throw new BadRequestException(`${label}: đơn giá theo ca không đặt khung giờ`);
      }
      // Đơn giá không điều kiện sẽ thay lương hợp đồng của MỌI nhân viên
      // cùng hình thức — chủ muốn vậy thì sửa hợp đồng, không đặt ở đây.
      if (!workShiftIds.length && !roleIds.length && timeFrom == null) {
        throw new BadRequestException(
          `${label}: chọn ít nhất một điều kiện — ca, vị trí hoặc khung giờ`,
        );
      }
      return {
        name: String(rate.name ?? '').trim() || null,
        unit: unit as 'HOUR' | 'SHIFT',
        amount: Math.round(Number(rate.amount)),
        workShiftIds,
        roleIds,
        timeFrom,
        timeTo,
      };
    });
    // Hai đơn giá cùng điều kiện thì đơn giá nào áp là tuỳ số tiền — chủ không
    // đoán được, nên không cho lưu.
    const keys = new Set<string>();
    for (const rate of rates) {
      const key = [
        rate.unit,
        [...rate.workShiftIds].sort().join(','),
        [...rate.roleIds].sort().join(','),
        rate.timeFrom ?? '',
        rate.timeTo ?? '',
      ].join('|');
      if (keys.has(key)) {
        throw new BadRequestException('Có hai đơn giá trùng hết điều kiện, hãy gộp lại');
      }
      keys.add(key);
    }

    await this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `wage-rates:${storeId}`,
      ]);
      // Chỉ nhận ca / vị trí của chính cửa hàng (kể cả đã xoá, để đơn giá cũ
      // còn trỏ tới chúng vẫn lưu lại được).
      const shiftIds = Array.from(new Set(rates.flatMap((r) => r.workShiftIds)));
      const roleIds = Array.from(new Set(rates.flatMap((r) => r.roleIds)));
      if (shiftIds.length) {
        const owned = await manager.getRepository(WorkShift).count({
          where: { storeId, id: In(shiftIds) },
          withDeleted: true,
        });
        if (owned !== shiftIds.length) {
          throw new BadRequestException('Có ca không thuộc cửa hàng này');
        }
      }
      if (roleIds.length) {
        const owned = await manager.getRepository(StoreRole).count({
          where: { storeId, id: In(roleIds) },
          withDeleted: true,
        });
        if (owned !== roleIds.length) {
          throw new BadRequestException('Có vị trí không thuộc cửa hàng này');
        }
      }
      const repository = manager.getRepository(StoreWageRate);
      await repository.delete({ storeId });
      if (rates.length) {
        await repository.save(
          rates.map((rate, index) =>
            repository.create({ storeId, ...rate, sortOrder: index }),
          ),
        );
      }
    });

    const payroll = await this.dataSource
      .getRepository(MonthlyPayroll)
      .findOne({ where: { storeId, month: toMonthMarker(vnMonthOf()) } });
    let recalculationFailed = false;
    // Số tiền từng ca đã lưu lúc ra ca (lịch của chủ, thẻ thu nhập của nhân
    // viên đọc số này) phải theo đơn giá mới, không thì lệch phiếu lương.
    try {
      await this.repriceStoredShiftEarnings(storeId, vnMonthOf());
    } catch (error) {
      recalculationFailed = true;
      this.logger?.warn(
        `Wage rates saved but shift earnings repricing failed for ${storeId}: ${String(error)}`,
      );
    }
    if (payroll) {
      try {
        await this.recalculatePayroll(storeId);
      } catch (error) {
        recalculationFailed = true;
        this.logger?.warn(
          `Wage rates saved but recalculation failed for ${storeId}: ${String(error)}`,
        );
      }
    }
    const saved = await this.getWageRates(storeId);
    return recalculationFailed ? { ...saved, recalculationFailed } : saved;
  }

  /**
   * Tính lại `shiftEarnings` đã lưu của các ca đã làm trong tháng, cho nhân
   * viên lương giờ / lương ca, theo đơn giá hiện tại — đúng phép tính lúc ra
   * ca (processCheckoutPayroll). Ca của lượt làm trước (tái tuyển trong
   * tháng) giữ số đã lưu, như computeStintSplitEarnedBase.
   */
  async repriceStoredShiftEarnings(
    this: StoresService,
    storeId: string,
    month: VnMonth,
    // Chỉ một nhân viên (điều chỉnh lương của người đó); bỏ trống = cả cửa hàng.
    employeeProfileId?: string,
  ): Promise<number> {
    const query = this.dataSource
      .getRepository(ShiftAssignment)
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'slotWorkShift')
      .innerJoin('slot.cycle', 'cycle')
      .leftJoinAndSelect('sa.employee', 'employee')
      .leftJoinAndSelect('employee.contracts', 'contract')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('sa.status = :status', { status: ShiftAssignmentStatus.COMPLETED })
      .andWhere('sa.shiftEarnings IS NOT NULL')
      .andWhere('slot.workDate >= :monthStart', { monthStart: month.key })
      .andWhere('slot.workDate < :monthEnd', { monthEnd: month.endExclusiveDate });
    if (employeeProfileId) {
      query.andWhere('sa.employeeId = :employeeProfileId', { employeeProfileId });
    }
    const rows = await query.getMany();
    const byEmployee = new Map<string, ShiftAssignment[]>();
    for (const row of rows) {
      const list = byEmployee.get(row.employeeId) ?? [];
      list.push(row);
      byEmployee.set(row.employeeId, list);
    }
    let changed = 0;
    for (const [employeeId, list] of byEmployee) {
      const employee = list[0].employee;
      const contract = employee?.contracts?.find((c) => c.isActive) ?? null;
      // Lương ngày / tuần / tháng không dùng đơn giá: số đã lưu giữ nguyên.
      if (!contract || !wageUnitOf(contract.paymentType)) continue;
      const { rate } = await this.resolveRateForMonth(employeeId, contract, month);
      const wage = await this.loadWagePricing(storeId, employeeId, contract.paymentType);
      const stintStart = stintStartVnDate(employee?.joinedAt);
      for (const a of list) {
        const workDate = String(a.shiftSlot?.workDate ?? '').slice(0, 10);
        if (stintStart && workDate && workDate < stintStart) continue;
        const window = effectiveWindowOf(a);
        const shiftRate = wage
          ? wageRateForShift({
              rules: wage.rules,
              unit: wage.unit,
              fallbackRate: Number(rate) || 0,
              shift: {
                workShiftId: a.shiftSlot?.workShiftId ?? null,
                roleId: wage.roleId,
                ...wageIntervalOf({
                  checkInTime: a.checkInTime,
                  checkOutTime: a.checkOutTime,
                  windowStart: window.start,
                  windowEnd: window.end,
                  workedMinutes: a.workedMinutes,
                }),
              },
            })
          : Number(rate) || 0;
        const amount = calculateShiftEarnings({
          paymentType: contract.paymentType,
          baseSalary: shiftRate,
          hours: Number(a.workedMinutes || 0) / 60,
          referenceDate: workDate ? vnMiddayInstant(workDate) : new Date(),
        });
        if (amount != null && Number(a.shiftEarnings) !== amount) {
          await this.dataSource
            .getRepository(ShiftAssignment)
            .update(a.id, { shiftEarnings: amount });
          changed += 1;
        }
      }
    }
    return changed;
  }

  /**
   * Đơn giá áp cho một nhân viên: null khi hình thức trả lương không dùng đơn
   * giá (ngày / tuần / tháng) hoặc cửa hàng chưa đặt đơn giá cho đơn vị đó —
   * khi đó lương tính y như trước.
   */
  async loadWagePricing(
    this: StoresService,
    storeId: string,
    employeeProfileId: string,
    paymentType: PaymentType | string | null | undefined,
    manager?: EntityManager,
  ): Promise<{ rules: WageRateRule[]; roleId: string | null; unit: 'HOUR' | 'SHIFT' } | null> {
    const unit = wageUnitOf(paymentType);
    if (!unit) return null;
    const em = manager ?? this.dataSource.manager;
    const rows = await em.getRepository(StoreWageRate).find({ where: { storeId, unit } });
    if (!rows.length) return null;
    const profile = await em.getRepository(EmployeeProfile).findOne({
      where: { id: employeeProfileId },
      select: ['id', 'storeRoleId'],
    });
    return { rules: rows.map(wageRuleOf), roleId: profile?.storeRoleId ?? null, unit };
  }

  /**
   * Đơn giá (đồng / giờ bình quân, hoặc đồng / ca) của MỘT ca cho các số tiền
   * hiển thị theo ca (ước tính khi đăng ký, tiền đang chạy, lịch của chủ, số
   * lưu lúc ra ca). Không có đơn giá nào áp: `contractRate`.
   */
  async wageRateOfShift(
    this: StoresService,
    p: {
      storeId: string;
      employeeProfileId: string;
      paymentType: PaymentType | string | null | undefined;
      contractRate: number;
      workShiftId: string | null | undefined;
      from: Date | string | null | undefined;
      to: Date | string | null | undefined;
      manager?: EntityManager;
    },
  ): Promise<number> {
    const pricing = await this.loadWagePricing(
      p.storeId,
      p.employeeProfileId,
      p.paymentType,
      p.manager,
    ).catch(() => null);
    if (!pricing) return Number(p.contractRate) || 0;
    return wageRateForShift({
      rules: pricing.rules,
      unit: pricing.unit,
      fallbackRate: Number(p.contractRate) || 0,
      shift: {
        workShiftId: p.workShiftId ?? null,
        roleId: pricing.roleId,
        from: p.from ?? null,
        to: p.to ?? null,
      },
    });
  }

  /**
   * Dự kiến chi phí (đồng) của MỘT ca để hiển thị ở danh sách phê duyệt của chủ —
   * cùng chuỗi công thức với lương ca đang chạy ở attendance.part.ts
   * (resolveRateForMonth → wageRateOfShift → HOUR: đơn giá × giờ; còn lại:
   * calculateShiftEarnings). Chỉ đọc, không ghi, KHÔNG log số tiền. Mọi lỗi đều
   * nuốt về `null` để không bao giờ làm vỡ danh sách; thiếu hợp đồng cũng trả
   * `null`. Truyền `cache` (createEstimateCostCache) khi tính cho cả danh sách để
   * không lặp truy vấn theo từng dòng.
   *
   * `hourlyOnly`: dùng cho tăng ca — chỉ ước tính được theo đơn giá giờ, nên với
   * hợp đồng KHÔNG trả theo giờ sẽ trả `null` thay vì bịa một con số (phần phụ
   * trội theo hệ số tăng ca nằm trong bộ luật lương v3, không có helper thuần để
   * lấy riêng hệ số mà không chạy cả engine).
   */
  async estimateShiftCost(
    this: StoresService,
    input: {
      employeeProfileId?: string | null;
      storeId: string;
      workShiftId?: string | null;
      workDate?: string | null;
      start?: Date | string | null;
      end?: Date | string | null;
      /** Giờ tính trực tiếp (ưu tiên hơn start/end), dùng cho tăng ca. */
      hours?: number | null;
      hourlyOnly?: boolean;
    },
    cache?: EstimateCostCache,
  ): Promise<number | null> {
    try {
      const profileId = input.employeeProfileId;
      if (!profileId || !input.storeId) return null;
      const workDate = String(input.workDate ?? '').slice(0, 10);
      const month =
        (workDate ? vnMonthOfDateString(workDate) : null) ?? vnMonthOf(new Date());

      // 1) Hợp đồng đang hiệu lực của nhân viên (đệm theo profile).
      let profileEntry = cache?.profiles.get(profileId);
      if (profileEntry === undefined) {
        const profile = await this.profileRepository.findOne({
          where: { id: profileId, storeId: input.storeId },
          relations: ['contracts'],
        });
        profileEntry = profile
          ? { contract: profile.contracts?.find((c) => c.isActive) ?? null }
          : null;
        cache?.profiles.set(profileId, profileEntry);
      }
      const contract = profileEntry?.contract ?? null;
      if (!contract) return null;

      // 2) Đơn giá hợp đồng theo tháng (đệm theo profile + tháng).
      const rateKey = `${profileId}:${month.key}`;
      let contractRate = cache?.rates.get(rateKey);
      if (contractRate === undefined) {
        const resolved = await this.resolveRateForMonth(
          profileId,
          contract,
          month,
        );
        contractRate = Number(resolved.rate) || 0;
        cache?.rates.set(rateKey, contractRate);
      }

      // 3) Đơn giá theo ca / vị trí / khung giờ (rơi về đơn giá hợp đồng nếu
      //    không khớp luật đơn giá nào).
      const rate = await this.wageRateOfShift({
        storeId: input.storeId,
        employeeProfileId: profileId,
        paymentType: contract.paymentType,
        contractRate,
        workShiftId: input.workShiftId ?? null,
        from: input.start ?? null,
        to: input.end ?? null,
      });

      const startDate = input.start ? new Date(input.start) : null;
      const endDate = input.end ? new Date(input.end) : null;
      const hours = Number.isFinite(Number(input.hours))
        ? Number(input.hours)
        : startDate &&
            endDate &&
            !Number.isNaN(startDate.getTime()) &&
            !Number.isNaN(endDate.getTime())
          ? (endDate.getTime() - startDate.getTime()) / 3_600_000
          : 0;

      if (contract.paymentType === PaymentType.HOUR) {
        const perHour = Number(rate) || 0;
        if (perHour <= 0 || hours <= 0) return 0;
        return Math.round(perHour * hours);
      }
      // Tăng ca trên hợp đồng không trả theo giờ: không ước tính được một cách
      // thuần — trả null (UI hiện "—").
      if (input.hourlyOnly) return null;

      const workingDaysKey = `${input.storeId}:${month.key}`;
      let workingDays = cache?.workingDays.get(workingDaysKey);
      if (workingDays === undefined) {
        workingDays = await this.getStandardWorkingDays(input.storeId, month);
        cache?.workingDays.set(workingDaysKey, workingDays);
      }
      return (
        calculateShiftEarnings({
          paymentType: contract.paymentType,
          baseSalary: Number(rate) || 0,
          hours,
          referenceDate: workDate ? vnMiddayInstant(workDate) : new Date(),
          workingDaysInMonth: workingDays,
        }) ?? null
      );
    } catch {
      // Danh sách phê duyệt vẫn hiển thị; chỉ con số tiền về null.
      return null;
    }
  }

  /**
   * The single payslip composer used by generation, recalculation, check-out
   * and the live estimate. Read-only: it performs no writes.
   */
  /**
   * Khoản thưởng / vi phạm để tính phiếu lương tháng `month`: các khoản đang
   * bật, kèm phiên bản cũ đã hết hạn trong (hoặc sau) tháng đó — để lần phát
   * sinh trước ngày chủ sửa vẫn tính theo cách cũ (migration_payroll_rule_versions).
   * Phiên bản cũ là dòng xoá mềm có valid_to; khoản xoá trước khi có phiên bản
   * (valid_to null) vẫn bị bỏ như trước.
   */
  async loadPayrollRulesForMonth(
    this: StoresService,
    storeId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<StorePayrollRule[]> {
    const repo = manager
      ? manager.getRepository(StorePayrollRule)
      : this.payrollRuleRepository;
    const rules = await repo.find({
      where: [
        { storeId, isActive: true, deletedAt: IsNull() },
        { storeId, isActive: true, validTo: MoreThan(month.key) },
      ],
      withDeleted: true,
      order: { createdAt: 'ASC' },
    });
    return (rules ?? []).filter((rule) => {
      // Mock / dòng cũ: xoá mềm không có valid_to thì bỏ như trước.
      if (rule.deletedAt && !rule.validTo) return false;
      const from = rule.validFrom ? String(rule.validFrom).slice(0, 10) : null;
      return !from || from < month.endExclusiveDate;
    });
  }

  /**
   * Credit shifts under way (CONFIRMED with a check-in, not yet checked out)
   * into the monthly attendance facts of the LIVE estimate only. Each such
   * shift becomes a COMPLETED-like fact whose workedMinutes is credited up to
   * `now`, capped at the shift end — the SAME helpers and cap as getAccruedPay
   * (the owner attendance "accrued pay" screen), so the salary screen and the
   * attendance screen agree. Checked-out shifts are untouched (no double count:
   * once COMPLETED with stored workedMinutes they are already summarized), as
   * are APPROVED / absent shifts.
   *
   * Read-only: never persists. Returns a new array; the input is not mutated.
   * Used from the estimate path of composeLivePayslip; stored recompute and
   * finalized payslips never call it, so stored figures never change.
   */
  async creditInProgressFacts(
    this: StoresService,
    storeId: string,
    employeeProfileId: string,
    assignments: PayrollAssignmentFact[],
    now: Date,
  ): Promise<PayrollAssignmentFact[]> {
    const inProgress = assignments.filter(
      (a) =>
        a.status === ShiftAssignmentStatus.CONFIRMED &&
        !!a.checkInTime &&
        !a.checkOutTime,
    );
    if (!inProgress.length) return assignments;
    const rules = resolveAttendanceRules(
      await this.timekeepingSettingRepository
        .findOne({ where: { storeId } })
        .catch(() => null),
    );
    const workedTimeRules = await this.loadWorkedTimeRules(storeId);
    const nowMs = now.getTime();
    const credited = new Map<string, PayrollAssignmentFact>();
    for (const a of inProgress) {
      const start = a.windowStart ? new Date(a.windowStart) : null;
      const end = a.windowEnd ? new Date(a.windowEnd) : null;
      const mode = resolveWorkedTimeMode(
        workedTimeRules,
        employeeProfileId,
        shiftStartKey(a.workDate, a.shiftStartTime) ?? '',
      );
      // Approved overtime extends the paid end past the shift end, exactly as
      // getAccruedPay reads it (per-row; the in-progress set is small).
      const paidUntil = await this.approvedOvertimeEnd(a.id, end, {
        shiftSlotId: a.shiftSlotId ?? null,
        employeeId: employeeProfileId,
      });
      const workedMinutes = creditedWorkedMinutes({
        start,
        // null while now < the shift end: never credit time not yet reached.
        end: end && nowMs >= end.getTime() ? end : null,
        checkIn: new Date(a.checkInTime as Date),
        checkOut: now,
        rules,
        storedLateMinutes: a.lateMinutes,
        paidUntil,
        mode,
        capAtPaidEnd: true,
      });
      credited.set(a.id, {
        ...a,
        // Treated as COMPLETED for the summary so the day counts and the hours
        // / earned base include it; workedMinutes is the credited estimate.
        status: ShiftAssignmentStatus.COMPLETED,
        workedMinutes,
        checkOutTime: now,
      });
    }
    return assignments.map((a) => credited.get(a.id) ?? a);
  }

  async computeEmployeePayslip(
    this: StoresService,
    p: {
      manager?: EntityManager;
      employeeProfileId: string;
      storeId: string;
      month: VnMonth;
      contract: EmployeeContract | null;
      rate: number;
      rules: StorePayrollRule[];
      standardWorkingDays: number;
      existingSalaryId?: string | null;
      otherDeductions?: number | null;
      now?: Date;
      /**
       * Live estimate only: credit shifts under way up to this instant (see
       * creditInProgressFacts). Omitted on stored recompute / finalized paths,
       * so those never change.
       */
      creditInProgressAsOf?: Date;
      /** The store's payslip template, when the caller already loaded it. */
      payslipRows?: PayslipRowsSnapshot | null;
      /**
       * The employee's current stint (`joinedAt`) and contracts. When the month
       * also holds shifts of a previous stint (a same-month rehire), those keep
       * the pay stored at their check-out; see computeStintSplitEarnedBase.
       * Omitted or a null `joinedAt` (legacy rows): one contract for the month.
       */
      stint?: {
        joinedAt?: Date | null;
        contracts?: EmployeeContract[] | null;
      };
    },
  ): Promise<{
    facts: MonthlyAttendanceFacts;
    assignments: PayrollAssignmentFact[];
    payslip: PayslipComputation;
    /** The rules that apply to this employee (scope filtered). */
    rules: StorePayrollRule[];
    /**
     * Earned base of the current stint only, when the month also holds a
     * previous stint's shifts (same-month rehire); null otherwise.
     */
    currentStintEarned: number | null;
    /**
     * Đơn giá bình quân thực trả (đồng / giờ hoặc / ca) khi ca nào đó khớp
     * đơn giá theo ca / vị trí / khung giờ; null = lương hợp đồng.
     */
    wageRate: number | null;
  }> {
    const loaded = await this.loadMonthlyAssignments(
      p.employeeProfileId,
      p.storeId,
      p.month,
      p.manager,
    );
    // Live estimate: credit shifts under way up to now (capped at the shift
    // end, same as the owner attendance screen). Stored recompute / finalized
    // paths omit `creditInProgressAsOf`, so their assignments are unchanged.
    const assignments = p.creditInProgressAsOf
      ? await this.creditInProgressFacts(
          p.storeId,
          p.employeeProfileId,
          loaded,
          p.creditInProgressAsOf,
        )
      : loaded;
    const todayVn = vnDateString(p.now ?? new Date());
    const facts = summarizeMonthlyAttendance(assignments, todayVn);
    facts.monthComplete = todayVn >= p.month.endExclusiveDate;
    // Kỳ của phiếu: phiên bản khoản (sửa giữa tháng) chỉ tính trên những lần
    // phát sinh trong thời gian nó có hiệu lực (ruleRawLines).
    facts.periodStart = p.month.key;
    facts.periodEndExclusive = p.month.endExclusiveDate;
    // Đơn giá theo ca / vị trí / khung giờ (lương giờ, lương ca): mỗi ca đã
    // làm được định giá riêng. Null = cửa hàng chưa đặt đơn giá cho hình thức
    // này, lương tính y như trước.
    const wage = p.contract
      ? await this.loadWagePricing(
          p.storeId,
          p.employeeProfileId,
          p.contract.paymentType,
          p.manager,
        )
      : null;
    const wagePrice = wage
      ? (rows: PayrollAssignmentFact[]) =>
          wageEarnedOf({
            rules: wage.rules,
            unit: wage.unit,
            fallbackRate: p.rate,
            shifts: rows
              .filter((a) => a.status === ShiftAssignmentStatus.COMPLETED)
              .map((a) => ({
                workShiftId: a.workShiftId ?? null,
                roleId: wage.roleId,
                ...wageIntervalOf(a),
                workedMinutes: Number(a.workedMinutes) || 0,
              })),
          })
      : null;
    // Lương giờ / ca của khoản hệ số ("x giờ lương"): đơn giá bình quân thực
    // trả trong tháng khi có đơn giá, không thì lương hợp đồng.
    let pricedRate = p.rate;
    // Đơn giá bình quân thực trả, khi có ca khớp đơn giá; null = lương hợp
    // đồng (không đơn giá nào khớp thì giữ đúng p.rate, không lệch làm tròn).
    let wageRate: number | null = null;
    const wageMatched =
      !!wage &&
      wageRulesApply(
        wage.rules,
        wage.unit,
        assignments
          .filter((a) => a.status === ShiftAssignmentStatus.COMPLETED)
          .map((a) => ({ workShiftId: a.workShiftId ?? null, roleId: wage.roleId })),
      );
    if (wagePrice && wageMatched) {
      const earnedAll = wagePrice(assignments);
      if (wage?.unit === 'HOUR' && facts.workedMinutes > 0) {
        pricedRate = (earnedAll * 60) / facts.workedMinutes;
      } else if (wage?.unit === 'SHIFT' && facts.completedShifts > 0) {
        pricedRate = earnedAll / facts.completedShifts;
      }
      wageRate = pricedRate;
    }
    // Phạm vi áp dụng: khoản riêng của nhân viên khác không tính cho người này.
    const rules = rulesApplyingTo(p.rules, p.employeeProfileId);
    // v2 rules: the month's manual records ("ghi nhận") per rule, and the
    // employee's own pay per hour / shift for coefficient rules.
    if (p.contract && rules.some((rule) => rule.calcMode)) {
      const records = await this.loadPayrollRecordOccurrences(
        p.employeeProfileId,
        p.month,
        p.manager,
      );
      // "Giờ của ca hôm đó" của một ghi nhận: ca theo lịch ngày được ghi nhận;
      // ngày không có ca thì một ca trung bình của tháng.
      const byDate = scheduledMinutesByDate(assignments);
      const avgShift =
        facts.completedShifts > 0 && facts.workedMinutes > 0
          ? facts.workedMinutes / facts.completedShifts
          : 480;
      for (const list of Object.values(records)) {
        for (const o of list) o.shiftMinutes = byDate[o.date] || avgShift;
      }
      facts.recordOccurrences = records;
      facts.ruleQuantities = Object.fromEntries(
        Object.entries(records).map(([ruleId, list]) => [
          ruleId,
          list.reduce((sum, o) => sum + o.quantity, 0),
        ]),
      );
      if (rules.some((rule) => rule.calcConfig?.base === 'REVENUE')) {
        facts.revenue = await this.sumEmployeeMonthlyRevenue(
          p.employeeProfileId,
          p.storeId,
          p.month,
          p.manager,
        );
      }
      facts.payRates = payRatesOf({
        paymentType: p.contract.paymentType,
        rate: pricedRate,
        standardWorkingDays: p.standardWorkingDays,
        facts,
      });
      // "x ngày lương" = lương của chính ngày phát sinh (ca mỗi ngày khác nhau).
      facts.dayPay = dayPayOf({
        paymentType: p.contract.paymentType,
        rates: facts.payRates,
        assignments,
      });
    }
    // Khoản chủ đã xoá (miễn) trong tháng: chỉ khi có khoản để tính.
    if (p.contract && rules.length) {
      facts.waivers = await this.loadPayrollWaivers(p.employeeProfileId, p.month, p.manager);
    }
    facts.stageCompletion = await this.loadStageCompletion(
      p.employeeProfileId,
      p.storeId,
      p.month,
      stintFloor(p.stint?.joinedAt),
      p.manager,
    );
    const advancePayment = await this.sumApprovedAdvances(
      p.existingSalaryId,
      p.manager,
    );
    // Same-month rehire: the previous stint's shifts keep their old pricing,
    // the current stint's shifts are priced with the current contract. Bonus
    // and fine rules still read the whole month's facts.
    const floor = stintFloor(p.stint?.joinedAt);
    const priorContract = floor
      ? ((p.stint?.contracts ?? [])
          .filter(
            (c) =>
              !c.isActive &&
              c.createdAt &&
              new Date(c.createdAt).getTime() < floor.getTime(),
          )
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0] ?? null)
      : null;
    const split = computeStintSplitEarnedBase({
      assignments,
      stintStartDate: stintStartVnDate(p.stint?.joinedAt),
      todayVn,
      current: {
        paymentType: p.contract?.paymentType ?? null,
        rate: p.contract ? p.rate : 0,
      },
      prior: priorContract
        ? {
            paymentType: priorContract.paymentType,
            rate: Number(priorContract.salaryAmount) || 0,
          }
        : null,
      standardWorkingDays: p.standardWorkingDays,
      calendarDays: p.month.calendarDays,
      priceCurrent: wagePrice,
    });
    const payslip = computePayslip({
      earnedBaseSalary:
        split?.earnedBase ?? (wagePrice ? wagePrice(assignments) : null),
      paymentType: p.contract?.paymentType ?? null,
      rate: p.contract ? p.rate : 0,
      allowances: p.contract?.allowances ?? null,
      rules: p.contract ? rules : [],
      facts,
      standardWorkingDays: p.standardWorkingDays,
      calendarDays: p.month.calendarDays,
      advancePayment,
      otherDeductions: Number(p.otherDeductions) || 0,
      // Like the bonus / fine rules, the template only applies with a contract:
      // without one the stored payslip is a zero payslip (upsertEmployeePayslip).
      // "Áp dụng cho": hàng tự thêm chỉ cho một số nhân viên thì bỏ ở phiếu
      // của người khác.
      payslipRows: !p.contract
        ? null
        : payslipRowsForEmployee(
            p.payslipRows !== undefined
              ? p.payslipRows
              : await this.loadPayslipTemplate(p.storeId, p.manager),
            p.employeeProfileId,
          ),
    });
    return {
      facts,
      assignments,
      payslip,
      rules: p.contract ? rules : [],
      currentStintEarned: split?.currentStintEarned ?? null,
      wageRate,
    };
  }

  /**
   * Ghi ảnh chụp các dòng thưởng / vi phạm của phiếu lương tháng và trả về
   * các dòng vừa đổi so với lần trước. Gọi trong transaction đang giữ khoá
   * phiếu, ngay sau khi ghi phiếu. Phiếu đã chốt: không làm gì. Phiếu có từ
   * trước khi có tính năng (ảnh chụp NULL) chỉ ghi mốc, không trả thay đổi.
   */
  async recordAdjustmentSnapshot(
    this: StoresService,
    manager: EntityManager,
    employeeProfileId: string,
    month: VnMonth,
    lines: PayslipAdjustmentLine[],
  ): Promise<PayrollAdjustmentChange[]> {
    // Phần phụ (chỉ phục vụ thông báo): lỗi ở đây không được làm hỏng phiếu
    // lương vừa ghi trong cùng transaction — savepoint riêng, lỗi thì bỏ qua.
    const savepoint = 'payroll_adjustment_snapshot';
    try {
      await manager.query(`SAVEPOINT ${savepoint}`);
      const repo = manager.getRepository(EmployeeSalary);
      const row = await repo.findOne({
        where: { employeeProfileId, month: toMonthMarker(month) },
        withDeleted: true,
      });
      const changes: PayrollAdjustmentChange[] = [];
      if (row && !this.isProtectedPayslip(row)) {
        const next: AdjustmentSnapshot = {};
        for (const line of lines) {
          next[adjustmentKey(line)] = {
            amount: line.amount,
            label: line.label,
            kind: line.kind,
            count: line.count,
          };
        }
        const prev = row.adjustmentSnapshot as AdjustmentSnapshot | null;
        await repo.update(row.id, { adjustmentSnapshot: next });
        // `row` vừa được upsertEmployeePayslip ghi trong cùng transaction nên đã
        // là số mới; tính như app (describePayslipTotals / payslipBonusTotal).
        const counted = countedPayslipDeductions(row);
        const monthTotals = {
          FINE: counted.penalty + counted.otherDeductions + counted.extraDeductions,
          BONUS:
            Math.round(Number(row.bonus) || 0) +
            payslipExtraTotals(readPayslipRowsSnapshot(row.payslipRows)).additions,
        };
        if (prev) {
          for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
            const before = prev[key];
            const after = next[key];
            const delta = (after?.amount ?? 0) - (Number(before?.amount) || 0);
            if (delta === 0) continue;
            // Chỉ báo khi có lần phát sinh mới / bớt (dòng mới, dòng mất, số
            // lần hoặc số giờ trong nhãn đổi). Số tiền trôi theo lương giờ
            // trung bình của tháng sau mỗi ca, hay ±1đ làm tròn: không báo.
            const occurrenceChanged =
              !before ||
              !after ||
              before.count !== after.count ||
              before.label !== after.label;
            if (!occurrenceChanged) continue;
            const ref = after ?? before!;
            changes.push({
              kind: ref.kind,
              label: ref.label,
              delta,
              total: after?.amount ?? 0,
              monthTotal: monthTotals[ref.kind],
            });
          }
        }
      }
      await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
      return changes;
    } catch (error) {
      try {
        await manager.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch {
        // Không có savepoint (vd. manager giả trong test): không còn gì để huỷ.
      }
      this.logger?.warn(
        `[PayrollNotify] snapshot skipped for ${employeeProfileId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /**
   * Báo nhân viên và chủ từng dòng thưởng / vi phạm vừa đổi (đi muộn vừa ghi
   * nhận, nghỉ không phép vừa bị đánh dấu, chủ vừa ghi nhận thưởng…). Gọi
   * sau khi commit. Lỗi gửi chỉ ghi log: phiếu lương đã đúng.
   */
  async notifyAdjustmentChanges(
    this: StoresService,
    input: {
      employeeProfileId: string;
      storeId: string;
      month: VnMonth;
      workDate?: string | null;
      changes: PayrollAdjustmentChange[];
    },
  ): Promise<void> {
    if (!input.changes.length) return;
    try {
      const profile = await this.profileRepository.findOne({
        where: { id: input.employeeProfileId },
        relations: ['account'],
      });
      const store = await this.storeRepository.findOne({ where: { id: input.storeId } });
      const day = input.workDate
        ? `${input.workDate.slice(8, 10)}/${input.workDate.slice(5, 7)}`
        : null;
      const name = profile?.account?.fullName || 'Nhân viên';
      for (const change of input.changes) {
        const fine = change.kind === 'FINE';
        const head = fine ? 'Vi phạm' : 'Thưởng';
        const sign = fine ? '−' : '+';
        const added = change.delta > 0;
        const amount = `${added ? sign : fine ? '+' : '−'}${vnMoney(Math.abs(change.delta))}đ`;
        const money = (value: number) => (value ? `${sign}${vnMoney(value)}đ` : '0đ');
        // Tổng cả tháng của chiều này (khớp ô Thưởng / Vi phạm trong app), kèm
        // tổng riêng của khoản vừa đổi. Trước đây chỉ có tổng của khoản nhưng
        // ghi "Tạm tính tháng" nên đọc như tổng vi phạm cả tháng.
        const content =
          `${added ? '' : 'Điều chỉnh '}${amount}${day ? ` · ngày ${day}` : ''}. ` +
          `Tổng ${fine ? 'vi phạm' : 'thưởng'} tháng ${input.month.month}: ${money(change.monthTotal)} ` +
          `(${change.label}: ${money(change.total)}).`;
        const metadata = {
          type: 'PAYROLL_ADJUSTMENT',
          employeeProfileId: input.employeeProfileId,
          month: input.month.label,
          ...(input.workDate ? { workDate: input.workDate } : {}),
        };
        const send = async (data: Parameters<NotificationsService['create']>[0]) => {
          try {
            await this.notificationsService.create(data);
          } catch (error) {
            // Một thông báo lỗi không chặn các thông báo còn lại (không log số tiền).
            this.logger.warn(
              `[PayrollNotify] send failed for ${input.employeeProfileId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        };
        if (profile?.accountId) {
          await send({
            accountId: profile.accountId,
            storeId: input.storeId,
            title: `${head}: ${change.label}`,
            content,
            type: NotificationType.SYSTEM,
            priority: NotificationPriority.NORMAL,
            actionUrl: '/(salary)',
            metadata,
          });
        }
        if (store?.ownerAccountId && store.ownerAccountId !== profile?.accountId) {
          await send({
            accountId: store.ownerAccountId,
            storeId: input.storeId,
            title: `${name} · ${head}: ${change.label}`,
            content,
            type: NotificationType.SYSTEM,
            priority: NotificationPriority.NORMAL,
            actionUrl: `/(employee)/${input.employeeProfileId}`,
            metadata,
          });
        }
      }
    } catch (error) {
      // Không ghi số tiền vào log.
      this.logger.warn(
        `[PayrollNotify] failed for ${input.employeeProfileId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Các lần ghi nhận trong tháng của nhân viên, theo từng khoản. */
  async loadPayrollRecordOccurrences(
    this: StoresService,
    employeeProfileId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<Record<string, RuleOccurrence[]>> {
    const rows: Array<{
      id: string;
      ruleId: string;
      workDate: string;
      quantity: string;
      amount: string | null;
      note: string | null;
    }> =
      await (manager ?? this.dataSource.manager)
        .getRepository(EmployeePayrollRecord)
        .createQueryBuilder('r')
        .select('r.id', 'id')
        .addSelect('r.ruleId', 'ruleId')
        .addSelect(`to_char(r.workDate, 'YYYY-MM-DD')`, 'workDate')
        .addSelect('r.quantity', 'quantity')
        .addSelect('r.amount', 'amount')
        .addSelect('r.note', 'note')
        .where('r.employeeProfileId = :employeeProfileId', { employeeProfileId })
        .andWhere('r.ruleId IS NOT NULL')
        .andWhere('r.workDate >= :start', { start: month.key })
        .andWhere('r.workDate < :end', { end: month.endExclusiveDate })
        .getRawMany();
    const out: Record<string, RuleOccurrence[]> = {};
    for (const row of rows) {
      const quantity = Number(row.quantity) || 0;
      if (!(quantity > 0)) continue;
      const amount = row.amount == null ? null : Number(row.amount);
      (out[row.ruleId] ??= []).push({
        date: String(row.workDate).slice(0, 10),
        minutes: 0,
        quantity,
        ...(row.id ? { recordId: String(row.id) } : {}),
        ...(amount != null && amount > 0 ? { amount } : {}),
        ...(row.note ? { note: String(row.note).slice(0, 300) } : {}),
      });
    }
    return out;
  }

  /**
   * Những lần / dòng thưởng / vi phạm chủ đã xoá khỏi lương tháng (popup chi
   * tiết ở sao kê lương). RECORD không có ở đây: ghi nhận đó đã xoá mềm.
   */
  async loadPayrollWaivers(
    this: StoresService,
    employeeProfileId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<PayrollWaiverFacts | undefined> {
    const rows = await (manager ?? this.dataSource.manager)
      .getRepository(EmployeePayrollWaiver)
      .find({
        where: {
          employeeProfileId,
          periodStart: month.key,
          kind: In([PayrollWaiverKind.OCCURRENCE, PayrollWaiverKind.LINE]),
        },
        select: ['kind', 'ruleLineageId', 'assignmentId'],
      });
    if (!rows?.length) return undefined;
    const occurrences: Record<string, string[]> = {};
    const lines: string[] = [];
    for (const row of rows) {
      if (row.kind === PayrollWaiverKind.LINE) lines.push(row.ruleLineageId);
      else if (row.assignmentId) (occurrences[row.ruleLineageId] ??= []).push(row.assignmentId);
    }
    return { occurrences, lines };
  }

  /**
   * Chủ xoá một khoản thưởng / vi phạm của nhân viên, kèm lý do (popup "Chi
   * tiết thưởng / vi phạm" của sao kê lương):
   * - `recordId`: ghi nhận tay — xoá mềm ghi nhận đó, giữ lý do;
   * - `assignmentId`: một lần của khoản tự động (đi muộn ca đó…) — bỏ lần đó;
   * - không có cả hai: cả dòng của khoản trong tháng (khoản tính cả tháng).
   * Tháng này hoặc tháng đã qua, miễn phiếu lương tháng đó chưa chốt (như
   * sửa / xoá ghi nhận tay); phiếu lương tháng đó tính lại ngay. Gửi lại cùng một lần: không thêm dòng, trả lần đã có.
   */
  async createPayrollWaiver(
    this: StoresService,
    profileId: string,
    dto: CreatePayrollWaiverDto,
    ownerAccountId: string,
  ) {
    const reason = String(dto.reason ?? '').trim();
    if (!reason) throw new BadRequestException('Hãy nhập lý do xoá');
    // Như ghi nhận tay: chỉ người đang làm — phiếu của người đã nghỉ không
    // được tính lại (recomputeEmployeePayslipForWorkDate bỏ qua), xoá ở đây
    // sẽ làm màn lương và phiếu đã lưu lệch nhau.
    const profile = await this.profileRepository.findOne({ where: { id: profileId } });
    if (!profile?.storeId || !isShiftEligibleEmploymentStatus(profile.employmentStatus)) {
      throw new NotFoundException('Không tìm thấy nhân viên đang làm');
    }
    const month = /^\d{4}-\d{2}$/.test(dto.month ?? '')
      ? vnMonthOfDateString(`${dto.month}-01`)
      : null;
    // Tháng đã qua cũng xoá được (chủ rà phạt cuối tháng / đầu tháng sau),
    // miễn phiếu lương tháng đó chưa chốt — assertPayslipOpen ngay dưới.
    // Tháng sau tháng này thì chưa có gì để xoá.
    if (!month || month.key > vnMonthOf().key) {
      throw new BadRequestException('Không xoá được khoản của tháng chưa tới');
    }
    await this.assertPayslipOpen(profile.id, month.key);
    const repo = this.dataSource.getRepository(EmployeePayrollWaiver);
    const common = {
      storeId: profile.storeId,
      employeeProfileId: profile.id,
      periodStart: month.key,
      reason: reason.slice(0, 300),
      createdByAccountId: ownerAccountId,
    };
    let workDate: string = month.key;
    if (dto.recordId) {
      // Ghi nhận tay: khoản đọc từ chính ghi nhận (có thể đã bị xoá hẳn —
      // rule_id NULL — vẫn xoá được như trước).
      const record = await this.dataSource
        .getRepository(EmployeePayrollRecord)
        .findOne({ where: { id: dto.recordId }, withDeleted: true });
      if (!record || record.employeeProfileId !== profile.id) {
        throw new NotFoundException('Không tìm thấy ghi nhận');
      }
      // Gửi lại sau khi đã xoá (mạng chập chờn): coi như đã xoá.
      if (record.deletedAt) {
        const done = await repo.findOne({
          where: { recordId: record.id, kind: PayrollWaiverKind.RECORD },
        });
        if (done) return { deleted: true };
        throw new NotFoundException('Không tìm thấy ghi nhận');
      }
      workDate = String(record.workDate).slice(0, 10);
      if (workDate < month.key || workDate >= month.endExclusiveDate) {
        throw new BadRequestException('Ghi nhận không thuộc tháng này');
      }
      const recordRule = record.ruleId
        ? await this.payrollRuleRepository.findOne({
            where: { id: record.ruleId },
            withDeleted: true,
          })
        : null;
      const fresh = await this.dataSource.transaction(async (manager) => {
        // Khoá ghi nhận: hai lần bấm cùng lúc chỉ một lần xoá, lần kia
        // thấy ghi nhận đã xoá và trả "đã xoá" (không 500 vì trùng khoá).
        const locked = await manager
          .getRepository(EmployeePayrollRecord)
          .createQueryBuilder('r')
          .setLock('pessimistic_write')
          .where('r.id = :id', { id: record.id })
          .andWhere('r.deletedAt IS NULL')
          .getOne();
        if (!locked) return false;
        const waivers = manager.getRepository(EmployeePayrollWaiver);
        await waivers.save(
          waivers.create({
            ...common,
            category: record.category,
            ruleLineageId: recordRule?.lineageId || record.ruleId || record.id,
            ruleName: record.ruleName || recordRule?.name || '',
            kind: PayrollWaiverKind.RECORD,
            recordId: record.id,
            workDate,
          }),
        );
        await manager.getRepository(EmployeePayrollRecord).softDelete({ id: record.id });
        return true;
      });
      if (!fresh) return { deleted: true };
      await this.recomputeEmployeePayslipForWorkDate({
        employeeProfileId: profile.id,
        storeId: profile.storeId,
        workDate,
      });
      return { deleted: true };
    }
    const rule = dto.ruleId
      ? await this.payrollRuleRepository.findOne({
          where: { id: dto.ruleId, storeId: profile.storeId },
          withDeleted: true,
        })
      : null;
    if (
      !rule ||
      (rule.category !== PayrollRuleCategory.BONUS && rule.category !== PayrollRuleCategory.FINE)
    ) {
      throw new BadRequestException('Không tìm thấy khoản thưởng / vi phạm');
    }
    // Cả dòng chỉ với khoản tính cả tháng (mốc, % lương tháng, thưởng tháng
    // kiểu cũ…). Khoản tính theo từng lần phải xoá từng lần: xoá cả dòng sẽ
    // nuốt luôn những lần phát sinh sau (đi muộn ngày mai, ghi nhận thêm).
    if (!dto.assignmentId && !isPeriodLevelRule(rule)) {
      throw new BadRequestException('Khoản này xoá theo từng lần, hãy chọn lần cần xoá');
    }
    const lineage = rule.lineageId || rule.id;
    const base = {
      ...common,
      category: rule.category,
      ruleLineageId: lineage,
      ruleName: rule.name,
    };
    if (dto.assignmentId) {
      const assignment = await this.shiftAssignmentRepository.findOne({
        where: { id: dto.assignmentId, employeeId: profile.id },
        relations: ['shiftSlot'],
        withDeleted: true,
      });
      workDate = String(assignment?.shiftSlot?.workDate ?? '').slice(0, 10);
      if (!assignment || workDate < month.key || workDate >= month.endExclusiveDate) {
        throw new BadRequestException('Không tìm thấy ca của lần này trong tháng');
      }
      const existing = await repo.findOne({
        where: {
          employeeProfileId: profile.id,
          ruleLineageId: lineage,
          assignmentId: assignment.id,
          kind: PayrollWaiverKind.OCCURRENCE,
        },
      });
      if (existing) return { deleted: true };
      await this.savePayrollWaiverOnce(
        repo,
        repo.create({
          ...base,
          kind: PayrollWaiverKind.OCCURRENCE,
          assignmentId: assignment.id,
          workDate,
        }),
      );
    } else {
      const existing = await repo.findOne({
        where: {
          employeeProfileId: profile.id,
          ruleLineageId: lineage,
          periodStart: month.key,
          kind: PayrollWaiverKind.LINE,
        },
      });
      if (existing) return { deleted: true };
      await this.savePayrollWaiverOnce(
        repo,
        repo.create({ ...base, kind: PayrollWaiverKind.LINE }),
      );
    }
    await this.recomputeEmployeePayslipForWorkDate({
      employeeProfileId: profile.id,
      storeId: profile.storeId,
      workDate,
    });
    return { deleted: true };
  }

  /** Lưu một lần xoá; trùng (bấm hai lần cùng lúc) thì coi như đã xoá. */
  async savePayrollWaiverOnce(
    this: StoresService,
    repo: Repository<EmployeePayrollWaiver>,
    row: EmployeePayrollWaiver,
  ) {
    try {
      await repo.save(row);
    } catch (error: any) {
      if (error?.code !== '23505') throw error;
    }
  }

  /**
   * Doanh số tháng của nhân viên (Thưởng doanh số "Theo % doanh số tháng"):
   * tổng tiền các đơn HOÀN THÀNH của cửa hàng gắn với nhân viên, tạo trong
   * tháng (giờ VN).
   */
  async sumEmployeeMonthlyRevenue(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    month: VnMonth,
    manager?: EntityManager,
  ): Promise<number> {
    const row: { total?: string } | undefined = await (manager ?? this.dataSource.manager)
      .getRepository(Order)
      .createQueryBuilder('o')
      .select('COALESCE(SUM(o."totalAmount"), 0)', 'total')
      .where('o.store_id = :storeId', { storeId })
      .andWhere('o.employee_id = :employeeProfileId', { employeeProfileId })
      .andWhere('o.status = :completed', { completed: OrderStatus.COMPLETED })
      .andWhere('o.created_at >= :start AND o.created_at < :end', {
        start: new Date(`${month.key}T00:00:00+07:00`),
        end: new Date(`${month.endExclusiveDate}T00:00:00+07:00`),
      })
      .getRawOne();
    return Number(row?.total) || 0;
  }

  /**
   * Thưởng hoàn thành giai đoạn: chỉ khi cửa hàng bật chính sách, đếm những
   * lần nhân viên được duyệt lên giai đoạn kế trong tháng (giờ VN) của đợt
   * làm hiện tại. Chỉ tính bước đi qua advance() — có ảnh chụp điều kiện và
   * xuất phát từ một giai đoạn; chủ sửa tay giai đoạn ở hồ sơ hay xếp giai
   * đoạn đầu lúc tuyển không phải "hoàn thành".
   */
  async loadStageCompletion(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    month: VnMonth,
    floor: Date | null,
    manager?: EntityManager,
  ): Promise<{ count: number; amount: number } | undefined> {
    // Deadlock fix: the probation read must run on the same connection as the
    // career-events query below. Inside a payroll-lock transaction the default
    // repository (this.probationSettingRepository) reaches for a NEW pooled
    // connection; with the pool exhausted by the transactions queued on the
    // advisory lock, the lock holder then waits forever for a connection.
    const db = manager ?? this.dataSource.manager;
    const setting = await db.getRepository(StoreProbationSetting).findOne({
      where: { storeId, isActive: true },
    });
    const amount = setting?.enableCompletionBonus
      ? Number(setting.completionBonus) || 0
      : 0;
    if (amount <= 0) return undefined;
    const start = new Date(`${month.key}T00:00:00+07:00`);
    const from = floor && floor.getTime() > start.getTime() ? floor : start;
    const rows: Array<{ count: string }> = await db.query(
      `SELECT COUNT(*) AS count
         FROM employee_career_events e
         JOIN store_ladders l ON l.id = e.ladder_id
        WHERE e.employee_profile_id = $1
          AND l.dimension = 'employment_type'
          AND e.from_rung_id IS NOT NULL
          AND e.criteria_snapshot IS NOT NULL
          AND e.deleted_at IS NULL
          AND e.effective_at >= $2 AND e.effective_at < $3`,
      [employeeProfileId, from, new Date(`${month.endExclusiveDate}T00:00:00+07:00`)],
    );
    const count = Number(rows[0]?.count) || 0;
    return count > 0 ? { count, amount } : undefined;
  }

  // --- Store Payroll Payment History ---

  async createPaymentHistory(
    this: StoresService,
    storeId: string,
    data: CreateStorePayrollPaymentDto,
  ) {
    const payment = this.paymentHistoryRepository.create({
      ...data,
      storeId,
      month: this.parsePayrollMonthMarker(data.month), // First of the VN month
      paymentDate: data.paymentDate ? new Date(data.paymentDate) : new Date(),
    });
    return this.paymentHistoryRepository.save(payment);
  }

  async getPaymentHistories(this: StoresService, storeId: string) {
    return this.paymentHistoryRepository.find({
      where: { storeId },
      order: { paymentDate: 'DESC' },
    });
  }

  async updatePaymentHistory(
    this: StoresService,
    id: string,
    data: UpdateStorePayrollPaymentDto,
  ) {
    const payment = await this.paymentHistoryRepository.findOne({
      where: { id },
    });
    if (!payment)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');

    Object.assign(payment, data);
    return this.paymentHistoryRepository.save(payment);
  }

  async deletePaymentHistory(this: StoresService, id: string) {
    const payment = await this.paymentHistoryRepository.findOne({
      where: { id },
    });
    if (!payment)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');

    return this.paymentHistoryRepository.remove(payment);
  }

  async getPayrollSummary(
    this: StoresService,
    storeId: string,
    dateStr: string,
    ownerAccountId: string,
  ): Promise<PayrollMonthlySummaryResponseDto> {
    const authorizedStore = await this.assertOwnerStoreAccess(
      storeId,
      ownerAccountId,
    );
    const vnMonth = this.parsePayrollMonth(dateStr);
    const currentMonth = toMonthMarker(vnMonth);
    const prevMonth = toMonthMarker(shiftVnMonth(vnMonth, -1));

    // 1. Fetch current and previous payroll records
    const [currentPayroll, previousPayroll] = await Promise.all([
      this.payrollRepository.findOne({
        where: { storeId, month: currentMonth },
      }),
      this.payrollRepository.findOne({ where: { storeId, month: prevMonth } }),
    ]);

    // 1b. Tính salaryFundTotalStore (tổng tất cả stores cùng owner)
    let salaryFundTotalStore = 0;
    let estimatedPaymentTotalStore = 0;
    try {
      const allOwnerStores = await this.storeRepository.find({
        where: {
          ownerAccountId: authorizedStore.ownerAccountId,
          status: StoreStatus.ACTIVE,
        },
      });
      const storeIds = allOwnerStores.map((s) => s.id);
      const allPayrolls = storeIds.length
        ? await this.payrollRepository.find({
            where: { storeId: In(storeIds), month: currentMonth },
          })
        : [];
      salaryFundTotalStore = allPayrolls.reduce(
        (sum, p) => sum + Number(p.salaryFund || 0),
        0,
      );
      estimatedPaymentTotalStore = allPayrolls.reduce(
        (sum, p) => sum + Number(p.estimatedPayment || 0),
        0,
      );
    } catch (e) {
      console.warn(
        '[getPayrollSummary] Error calculating salaryFundTotalStore:',
        e,
      );
    }

    // 2. Fetch payment history for current month
    const paymentHistory = await this.paymentHistoryRepository.find({
      where: { storeId, month: currentMonth },
      order: { paymentDate: 'DESC' },
    });

    const calculateChange = (current: number, previous: number) => {
      if (!previous || previous === 0) return current > 0 ? 100 : 0;
      return parseFloat((((current - previous) / previous) * 100).toFixed(2));
    };

    const getSummaryValue = (current: number, previous: number) => ({
      value: current || 0,
      changePercent: calculateChange(current || 0, previous || 0),
    });

    // 3. Count approved and pending salaries. Phiếu đang tạm ngưng KHÔNG tính
    // vào "cần duyệt" (totalPendingApproval) — nó được tách sang `suspended`.
    const totalApproved = await this.employeeSalaryRepository.count({
      where: {
        monthlyPayroll: { storeId, month: currentMonth },
        paymentStatus: In([PaymentStatus.APPROVED, PaymentStatus.PAID]),
      },
    });

    let totalPendingApproval = 0;
    let suspended = { count: 0, excludedAmount: 0 };
    if (currentPayroll) {
      totalPendingApproval = await this.employeeSalaryRepository
        .createQueryBuilder('salary')
        .where('salary.monthlyPayrollId = :pid', { pid: currentPayroll.id })
        .andWhere('salary.paymentStatus = :pending', {
          pending: PaymentStatus.PENDING,
        })
        .andWhere(
          `NOT EXISTS (SELECT 1 FROM employee_salary_suspensions s
             WHERE s.employee_salary_id = salary.id
               AND s.resumed_at IS NULL AND s.deleted_at IS NULL)`,
        )
        .getCount();

      const suspendedRaw = await this.employeeSalaryRepository
        .createQueryBuilder('salary')
        .innerJoin(
          'employee_salary_suspensions',
          's',
          's.employee_salary_id = salary.id AND s.resumed_at IS NULL AND s.deleted_at IS NULL',
        )
        .where('salary.monthlyPayrollId = :pid', { pid: currentPayroll.id })
        .select('COUNT(*)', 'count')
        .addSelect(
          `COALESCE(SUM(salary.netSalary) FILTER (WHERE s.exclude_from_total = true), 0)`,
          'excludedAmount',
        )
        .getRawOne<{ count: string; excludedAmount: string }>();
      suspended = {
        count: Number(suspendedRaw?.count || 0),
        excludedAmount: Number(suspendedRaw?.excludedAmount || 0),
      };
    }

    return {
      estimatedPayment: Number(currentPayroll?.estimatedPayment || 0),
      totalBonus: getSummaryValue(
        Number(currentPayroll?.totalBonus),
        Number(previousPayroll?.totalBonus),
      ),
      totalPenalty: getSummaryValue(
        Number(currentPayroll?.totalPenalty),
        Number(previousPayroll?.totalPenalty),
      ),
      totalOvertime: getSummaryValue(
        Number(currentPayroll?.totalOvertime),
        Number(previousPayroll?.totalOvertime),
      ),
      totalApproved,
      totalPendingApproval,
      suspended,
      salaryFund: Number(currentPayroll?.salaryFund || 0),
      salaryFundTotalStore,
      estimatedPaymentTotalStore,
      paymentHistory,
    };
  }

  async getPayrollDetailsList(
    this: StoresService,
    storeId: string,
    monthStr: string,
  ) {
    const targetMonth = this.parsePayrollMonthMarker(monthStr);

    const payroll = await this.payrollRepository.findOne({
      where: { storeId, month: targetMonth },
    });

    if (!payroll) {
      return { bonuses: [], penalties: [], overtimes: [] };
    }

    const salaries = await this.employeeSalaryRepository.find({
      where: { monthlyPayrollId: payroll.id },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'employeeProfile.employeeType',
        'employeeProfile.department',
        'employeeProfile.storeRole',
      ],
    });

    if (salaries.length === 0) {
      return { bonuses: [], penalties: [], overtimes: [] };
    }

    const summaries = await this.monthlySummaryRepository.find({
      where: {
        employeeProfileId: In(salaries.map((s) => s.employeeProfileId)),
        month: targetMonth,
      },
    });

    const summaryMap = new Map();
    summaries.forEach((s) => summaryMap.set(s.employeeProfileId, s));

    const bonuses: any[] = [];
    const penalties: any[] = [];
    const overtimes: any[] = [];

    salaries.forEach((salary) => {
      const profile = salary.employeeProfile;
      const summary = summaryMap.get(salary.employeeProfileId);

      const baseInfo = {
        id: profile?.id,
        name:
          (profile?.account as any)?.fullName ||
          (profile?.account as any)?.name ||
          'Unknown',
        position: profile?.storeRole?.name || '',
        type: profile?.employeeType?.name || '',
        avatar:
          (profile?.account as any)?.avatarUrl ||
          (profile?.account as any)?.avatar ||
          '',
      };

      if (Number(salary.penalty) > 0) {
        const reasons: string[] = [];
        if (summary) {
          if (summary.lateArrivalsCount > 0)
            reasons.push(`Muộn ${summary.lateArrivalsCount} lần`);
          if (summary.earlyDeparturesCount > 0)
            reasons.push(`Về sớm ${summary.earlyDeparturesCount} lần`);
          if (summary.unauthorizedLeavesCount > 0)
            reasons.push(`Nghỉ KP ${summary.unauthorizedLeavesCount} lần`);
          if (summary.forgotClockOutCount > 0)
            reasons.push(`Quên Check-out ${summary.forgotClockOutCount} lần`);
          if (summary.absentCount > 0)
            reasons.push(`Vắng ${summary.absentCount} ca`);
        }
        penalties.push({
          ...baseInfo,
          penaltyReason:
            reasons.length > 0 ? reasons.join(', ') : 'Vi phạm quy định',
          penaltyAmount: Number(salary.penalty),
        });
      }

      if (Number(salary.bonus) > 0) {
        bonuses.push({
          ...baseInfo,
          bonusReason: 'Thưởng chuyên cần / Thưởng chung',
          bonusAmount: Number(salary.bonus),
        });
      }

      if (summary && summary.extraShiftsCount > 0) {
        overtimes.push({
          ...baseInfo,
          overtimeReason: `Làm thêm ${summary.extraShiftsCount} ca`,
          overtimeAmount: Number(summary.overtimePay || 0),
        });
      }
    });

    return { bonuses, penalties, overtimes };
  }

  async downloadPayrollReport(
    this: StoresService,
    storeId: string,
    monthStr: string,
  ) {
    const workbook = new ExcelJS.Workbook();

    const targetMonth = this.parsePayrollMonthMarker(monthStr);

    const payroll = await this.payrollRepository.findOne({
      where: { storeId, month: targetMonth },
    });

    if (!payroll) {
      throw new BadRequestException('Chưa có thông tin dữ liệu cho tháng này');
    }

    const salaries = await this.employeeSalaryRepository.find({
      where: { monthlyPayrollId: payroll.id },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'employeeProfile.employeeType',
        'employeeProfile.department',
        'employeeProfile.storeRole',
      ],
    });

    if (salaries.length === 0) {
      throw new BadRequestException(
        'Bảng lương tháng này chưa có nhân viên nào',
      );
    }

    const ws1 = workbook.addWorksheet('Ghi chú bảng lương');
    ws1.columns = [
      { header: 'STT', key: 'stt', width: 5 },
      { header: 'Tên nhân viên', key: 'name', width: 25 },
      { header: 'Vị trí', key: 'role', width: 20 },
      { header: 'Lương cơ bản', key: 'base', width: 15 },
      { header: 'Thưởng', key: 'bonus', width: 15 },
      { header: 'Khấu trừ (Phạt/Ứng)', key: 'deductions', width: 22 },
      { header: 'Tổng thu nhập', key: 'income', width: 15 },
      { header: 'Thực lãnh', key: 'net', width: 15 },
    ];

    ws1.getRow(1).font = { bold: true };
    salaries.forEach((salary, idx) => {
      const profile = salary.employeeProfile;
      ws1.addRow({
        stt: idx + 1,
        name:
          (profile?.account as any)?.fullName ||
          (profile?.account as any)?.name ||
          'Unknown',
        role: profile?.storeRole?.name || '',
        base: Number(salary.baseSalary || 0),
        bonus: Number(salary.bonus || 0),
        deductions: Number(salary.totalDeductions || salary.penalty || 0),
        income: Number(salary.totalIncome || 0),
        net: Number(salary.netSalary || 0),
      });
    });

    for (let i = 2; i <= salaries.length + 1; i++) {
      ['base', 'bonus', 'deductions', 'income', 'net'].forEach((col) => {
        const cell = ws1.getRow(i).getCell(col);
        if (cell.value) {
          cell.numFmt = '#,##0';
        }
      });
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async updateSalaryFund(
    this: StoresService,
    storeId: string,
    dateStr: string,
    salaryFund: number,
    userId?: string,
  ) {
    if (!dateStr)
      throw new BadRequestException('Vui lòng cung cấp ngày tháng (date)');

    const month = this.parsePayrollMonthMarker(dateStr);

    let payroll = await this.payrollRepository.findOne({
      where: { storeId, month },
    });

    const oldValue = payroll ? Number(payroll.salaryFund) : 0;
    const isNew = !payroll;

    if (!payroll) {
      payroll = this.payrollRepository.create({
        storeId,
        month,
        salaryFund,
      });
    } else {
      payroll.salaryFund = salaryFund;
    }

    const savedPayroll = await this.payrollRepository.save(payroll);

    if (oldValue !== salaryFund) {
      const history = this.salaryFundHistoryRepository.create({
        storeId,
        month,
        oldValue,
        newValue: salaryFund,
        reason: isNew ? 'Khởi tạo quỹ lương' : 'Cập nhật quỹ lương',
        changedBy: userId,
      });
      await this.salaryFundHistoryRepository.save(history);
    }

    return savedPayroll;
  }

  /**
   * Lấy tổng quỹ lương và dự kiến cần trả của TẤT CẢ stores theo tháng.
   * Tự động tạo MonthlyPayroll nếu chưa có.
   */
  async getMonthlySalaryFund(
    this: StoresService,
    ownerAccountId: string,
    dateStr: string,
  ) {
    console.log(
      `[getMonthlySalaryFund] owner=${ownerAccountId}, dateStr=${dateStr}`,
    );

    const month = this.parsePayrollMonthMarker(dateStr);

    // Lấy tất cả stores của owner
    const stores = await this.storeRepository.find({
      where: { ownerAccountId, status: StoreStatus.ACTIVE },
    });

    console.log(`[getMonthlySalaryFund] found ${stores.length} stores`);

    if (stores.length === 0) {
      return {
        totalBudget: 0,
        totalExpectedPayroll: 0,
        totalRemainingBudget: 0,
        month: dateStr,
        storeCount: 0,
        stores: [],
      };
    }

    const storePayrolls: any[] = [];
    let totalBudget = 0;
    let totalExpectedPayroll = 0;

    for (const store of stores) {
      let payroll = await this.payrollRepository.findOne({
        where: { storeId: store.id, month },
      });

      // Auto-create MonthlyPayroll nếu chưa có (với salaryFund = 0)
      if (!payroll) {
        payroll = this.payrollRepository.create({
          storeId: store.id,
          month,
          salaryFund: 0,
          estimatedPayment: 0,
          totalBonus: 0,
          totalPenalty: 0,
          totalOvertime: 0,
          totalPendingApproval: 0,
          totalApproved: 0,
        });
        payroll = await this.payrollRepository.save(payroll);
      }

      const salaryFund = Number(payroll.salaryFund || 0);
      const estimatedPayment = Number(payroll.estimatedPayment || 0);
      const remainingBudget = salaryFund - estimatedPayment;

      totalBudget += salaryFund;
      totalExpectedPayroll += estimatedPayment;

      storePayrolls.push({
        storeId: store.id,
        storeName: store.name,
        salaryFund,
        estimatedPayment,
        remainingBudget,
      });
    }

    return {
      totalBudget,
      totalExpectedPayroll,
      totalRemainingBudget: totalBudget - totalExpectedPayroll,
      month: dateStr,
      storeCount: stores.length,
      stores: storePayrolls,
    };
  }

  async getSalaryFundHistory(
    this: StoresService,
    storeId: string,
    dateStr?: string,
  ) {
    const query = this.salaryFundHistoryRepository
      .createQueryBuilder('history')
      .where('history.storeId = :storeId', { storeId })
      .orderBy('history.createdAt', 'DESC');

    if (dateStr) {
      const monthDate = this.parsePayrollMonthMarker(dateStr);
      query.andWhere('history.month = :month', { month: monthDate });
    }

    return query.getMany();
  }

  async createMonthlyPayrollsForAllStores(this: StoresService, date?: Date) {
    const stores = await this.storeRepository.find({
      where: { status: StoreStatus.ACTIVE },
    });

    // Vietnam months: the cron fires at 00:10 VN on the 1st, which is still
    // the previous day on a UTC host.
    const currentMonth = vnMonthOf(date ?? new Date());
    // The previous month has just ended — run one reconciliation pass so any
    // shifts checked out late (or attendance corrected after month-end) are
    // folded in. Safe: the rebuild never touches APPROVED/PAID payslips and
    // never deletes, so this can never clobber a payment or an advance.
    const previousMonth = shiftVnMonth(currentMonth, -1);

    const results: MonthlyPayroll[] = [];
    for (const store of stores) {
      try {
        await this.rebuildStorePayrollForMonth(store.id, previousMonth);
        // Scaffold the new month so real-time check-out updates have a
        // MonthlyPayroll to attach to right away.
        const payroll = await this.rebuildStorePayrollForMonth(
          store.id,
          currentMonth,
        );
        results.push(payroll);
      } catch (error) {
        console.error(
          `Failed to create monthly payroll for store ${store.id}:`,
          error,
        );
      }
    }

    return results;
  }

  async createMonthlySummariesForAllEmployees(
    this: StoresService,
    date?: Date,
  ) {
    // Vietnam month of the given instant (default now), as a month marker.
    const targetMonth = toMonthMarker(vnMonthOf(date ?? new Date()));

    // Get all active employees across all stores
    const employees = await this.profileRepository.find({
      where: { employmentStatus: EmploymentStatus.ACTIVE },
      relations: ['contracts'],
    });

    const results: EmployeeMonthlySummary[] = [];
    for (const employee of employees) {
      try {
        // Get latest contract to determine base salary
        const latestContract = employee.contracts?.sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )[0];

        const baseSalary = latestContract?.salaryAmount || 0;

        const summary = await this.createOrUpdateMonthlySummary(
          employee.id,
          baseSalary,
          targetMonth,
        );
        results.push(summary);
      } catch (error) {
        console.error(
          `Failed to create monthly summary for employee ${employee.id}:`,
          error,
        );
      }
    }

    return results;
  }

  // Salary Config management
  async createSalaryConfig(
    this: StoresService,
    ownerAccountId: string,
    data: Partial<SalaryConfig>,
  ) {
    const config = this.salaryConfigRepository.create({
      ...data,
      ownerAccountId,
    });
    return this.salaryConfigRepository.save(config);
  }

  async changeSalaryConfigStatus(
    this: StoresService,
    id: string,
    status: ConfigStatus,
  ) {
    const config = await this.salaryConfigRepository.findOne({ where: { id } });
    if (!config) throw new NotFoundException('Cấu hình không tồn tại');

    config.status = status;
    return this.salaryConfigRepository.save(config);
  }

  async getSalaryConfigsByStore(this: StoresService, storeId: string) {
    const configs = await this.salaryConfigRepository
      .createQueryBuilder('config')
      .where('"config"."storeIds"::jsonb ? :storeId', { storeId })
      .orderBy('config.createdAt', 'DESC')
      .getMany();

    // Map storeIds to full Store objects
    const configsWithStores = await Promise.all(
      configs.map(async (config) => {
        if (config.storeIds && config.storeIds.length > 0) {
          const stores = await this.storeRepository.find({
            where: { id: In(config.storeIds) },
            select: ['id', 'name', 'addressLine', 'phone'],
          });
          return { ...config, stores };
        }
        return { ...config, stores: [] };
      }),
    );

    return configsWithStores;
  }

  async getSalaryConfigs(this: StoresService, ownerAccountId: string) {
    return this.salaryConfigRepository.find({
      where: { ownerAccountId },
      order: { createdAt: 'DESC' },
    });
  }

  async getSalaryConfigById(this: StoresService, id: string) {
    return this.salaryConfigRepository.findOne({ where: { id } });
  }

  async updateSalaryConfig(
    this: StoresService,
    id: string,
    data: Partial<SalaryConfig>,
  ) {
    await this.salaryConfigRepository.update(id, data);
    return this.salaryConfigRepository.findOne({ where: { id } });
  }

  async deleteSalaryConfig(this: StoresService, id: string) {
    await this.salaryConfigRepository.softDelete(id);
    return { message: 'Xóa cấu hình lương thành công' };
  }

  // Employee Salary management
  /**
   * Phiếu lương tháng hiện tại khi nhận một nhân viên vào cửa hàng.
   *
   * Mỗi nhân viên chỉ được một phiếu cho mỗi tháng (unique employee_profile_id
   * + month). Xoá nhân viên khỏi cửa hàng chỉ xoá mềm hồ sơ và giữ nguyên
   * phiếu lương, nên nhận lại người đó trong cùng tháng sẽ đụng ràng buộc:
   * INSERT hỏng và cả giao dịch thêm nhân viên bị huỷ. Vì vậy dùng lại phiếu
   * đã có thay vì tạo phiếu thứ hai.
   *
   * Phiếu đã duyệt hoặc đã thanh toán là số tiền chủ đã chốt: không ghi đè.
   */
  async upsertInitialEmployeeSalary(
    this: StoresService,
    manager: EntityManager,
    data: {
      employeeProfileId: string;
      month: Date;
      monthlyPayrollId: string;
      baseSalary: number;
      paymentType?: PaymentType;
    },
  ): Promise<'inserted' | 'updated' | 'locked'> {
    // Same-month rehire: the single (profile, month) payslip is reused. While
    // it is PENDING/REJECTED, rebuild and checkout compute it from all of that
    // month's assignments: the earlier stint's shifts keep the pay stored at
    // their check-out (their old contract), and the new stint's shifts are
    // priced with the new contract (computeStintSplitEarnedBase). An APPROVED/PAID payslip is never
    // rewritten ('locked'): the new stint's shifts that month are then not
    // added automatically, which the rehire response reports as
    // `rehire.currentMonthPayslipLocked`.
    const repository = manager.getRepository(EmployeeSalary);
    const existing = await repository.findOne({
      where: {
        employeeProfileId: data.employeeProfileId,
        month: data.month,
      },
      // Phiếu của hồ sơ đã xoá mềm vẫn chiếm chỗ trong ràng buộc duy nhất.
      withDeleted: true,
    });

    if (!existing) {
      await repository.save(
        repository.create({
          ...data,
          workingHours: 0,
          earnedBaseSalary: 0,
        }),
      );
      return 'inserted';
    }

    if (
      existing.paymentStatus === PaymentStatus.APPROVED ||
      existing.paymentStatus === PaymentStatus.PAID
    ) {
      // Vẫn gắn vào bảng lương tháng đang mở nếu phiếu chưa thuộc bảng nào,
      // để nó không biến mất khỏi bảng lương của chủ.
      if (!existing.monthlyPayrollId) {
        await repository.update(existing.id, {
          monthlyPayrollId: data.monthlyPayrollId,
        });
      }
      if (existing.deletedAt) await repository.restore(existing.id);
      return 'locked';
    }

    await repository.update(existing.id, {
      monthlyPayrollId: data.monthlyPayrollId,
      baseSalary: data.baseSalary,
      ...(data.paymentType ? { paymentType: data.paymentType } : {}),
    });
    if (existing.deletedAt) await repository.restore(existing.id);
    return 'updated';
  }

  async createEmployeeSalary(
    this: StoresService,
    data: Partial<EmployeeSalary>,
    manager?: EntityManager,
  ) {
    const repository = manager
      ? manager.getRepository(EmployeeSalary)
      : this.employeeSalaryRepository;
    const salary = repository.create(data);
    return repository.save(salary);
  }

  /** Store of an employee profile, soft-deleted included (404 if none). */
  async profileStoreId(
    this: StoresService,
    employeeProfileId: string,
  ): Promise<string> {
    const profile =
      typeof employeeProfileId === 'string' && isUUID(employeeProfileId)
        ? await this.profileRepository.findOne({
            where: { id: employeeProfileId },
            select: ['id', 'storeId'],
            withDeleted: true,
          })
        : null;
    if (!profile?.storeId) {
      throw new NotFoundException('Không tìm thấy hồ sơ nhân viên');
    }
    return profile.storeId;
  }

  /**
   * `POST employee-salaries`: a manual payslip. Only whitelisted fields are
   * written, and the payroll it joins must be in the employee's store (the
   * guard proves the caller owns the employee's store).
   */
  async createEmployeeSalaryForStore(
    this: StoresService,
    dto: CreateEmployeeSalaryDto,
  ) {
    const storeId = await this.profileStoreId(dto.employeeProfileId);
    const month = parseVnMonthInput(dto.month);
    if (!month) throw new BadRequestException('Tháng lương không hợp lệ');
    await this.assertRowsInStore(storeId, [
      {
        repository: this.payrollRepository,
        id: dto.monthlyPayrollId,
        label: 'Bảng lương',
      },
    ]);
    try {
      return await this.createEmployeeSalary({
        ...(pickDefined(
          dto,
          EMPLOYEE_SALARY_CLIENT_FIELDS,
        ) as Partial<EmployeeSalary>),
        employeeProfileId: dto.employeeProfileId,
        month: toMonthMarker(month),
      });
    } catch (error: any) {
      if (error?.code === '23505' || error?.driverError?.code === '23505') {
        throw new ConflictException('Nhân viên đã có phiếu lương tháng này');
      }
      throw error;
    }
  }

  async getEmployeeSalaries(
    this: StoresService,
    employeeProfileId: string,
    month?: string,
    // Owner-only opt-in (route query `includeInProgress=true`): credit shifts
    // under way into the live estimate. Staff never sends it, so the staff
    // payslip stays "completed only" and its client-side in-progress add-on
    // (SalaryScreen / SalaryCard) does not double count.
    includeInProgress = false,
  ) {
    const where: any = { employeeProfileId };
    let vnMonth: VnMonth | null = null;
    if (month) {
      // Accepts 'YYYY-MM' and the staff app's 'MM/YYYY'. The old split('-')
      // turned 'MM/YYYY' into an Invalid Date and a database error.
      vnMonth = parseVnMonthInput(month);
      if (!vnMonth) throw new BadRequestException('Tháng không hợp lệ');
      where.month = toMonthMarker(vnMonth);
    }
    const rows = await this.employeeSalaryRepository.find({
      where,
      order: { month: 'DESC' },
      // The staff payslip screen renders the employee's name, position and
      // employment type. Loading only `employeeProfile` left all three
      // undefined, so the screen showed "---" for every one of them.
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'employeeProfile.storeRole',
        'employeeProfile.employeeType',
        'employeeProfile.department',
        'monthlyPayroll',
      ],
    });
    if (!vnMonth) return rows;
    // One month = at most one payslip. Only the current VN month is shown
    // live; a past month keeps what was stored (never repriced with today's
    // contract, rate or rules).
    const selectedMonth = vnMonth;
    const isCurrentMonth = selectedMonth.key === vnMonthOf().key;
    if (!rows.length) {
      // No payslip row yet (e.g. the first days of the month, before any
      // check-out): the same live estimate as the Home card, so the salary
      // screen is not empty while Home shows a number. Never written.
      if (!isCurrentMonth) return [];
      const estimate = await this.buildEstimatePayslipRow(
        employeeProfileId,
        selectedMonth,
        includeInProgress,
      );
      return estimate ? [estimate] : [];
    }
    return Promise.all(
      rows.map((row) =>
        this.presentPayslipForMonth(
          row,
          selectedMonth,
          isCurrentMonth,
          includeInProgress,
        ),
      ),
    );
  }

  /**
   * A payslip as the salary screen shows it for one month.
   *
   * - Current VN month, not finalized (PENDING/REJECTED): the figures are
   *   recomputed live with the same composer as the Home estimate and
   *   recalculation, so both screens agree (for example an absence fine
   *   applied before the payslip is next rewritten). Read-only: nothing is
   *   written; `isEstimate: true`.
   * - APPROVED/PAID, or any month before the current VN month: the stored
   *   figures, `isEstimate: false`.
   *
   * `adjustmentBreakdown` lists the automatic bonus/fine lines; it is null
   * when it cannot be shown to add up to the payslip's bonus and penalty.
   * `allowancesTotal` is the sum of the returned `allowances`, which always
   * add up with earnedBaseSalary + bonus to totalIncome.
   */
  async presentPayslipForMonth(
    this: StoresService,
    row: EmployeeSalary,
    month: VnMonth,
    isCurrentMonth = true,
    // Owner-only: credit shifts under way (see getEmployeeSalaries). Default
    // false keeps the staff payslip "completed only".
    includeInProgress = false,
  ): Promise<
    EmployeeSalary & {
      isEstimate: boolean;
      isFinalized: boolean;
      allowancesTotal: number;
      adjustmentBreakdown: PayslipAdjustmentLine[] | null;
      earnedBreakdown: EarnedBreakdown | null;
      incomeAfterAdvance: number;
      deductionsExcludingAdvance: number;
      isNetClamped: boolean;
    }
  > {
    const isFinalized = this.isProtectedPayslip(row);
    const storeId = row.employeeProfile?.storeId;
    if (!storeId) {
      return Object.assign(row, {
        isEstimate: false,
        isFinalized,
        allowancesTotal: this.storedAllowancesTotal(row),
        adjustmentBreakdown: null,
        // No store: the attendance behind the stored amount cannot be read.
        earnedBreakdown: this.storedEarnedBreakdown(row, month, null),
        ...describePayslipTotals(row),
        payslipRows: this.payslipRowsOf(row.payslipRows),
      });
    }
    const live = await this.composeLivePayslip(
      row.employeeProfileId,
      storeId,
      month,
      row,
      undefined,
      // Credit shifts under way only when the owner opted in AND this is the
      // live estimate branch. Finalized / past months show stored figures; its
      // adjustmentBreakdown is checked against stored bonus / penalty — crediting
      // there would break that check (breakdown → null) and is meaningless for a
      // closed month.
      includeInProgress && !isFinalized && isCurrentMonth,
    );
    if (isFinalized || !isCurrentMonth) {
      const lines = computeRuleAdjustmentBreakdown(
        live.rules,
        live.facts,
        Number(row.earnedBaseSalary) || 0,
      );
      const sum = (kind: 'BONUS' | 'FINE') =>
        lines
          .filter((line) => line.kind === kind)
          .reduce((total, line) => total + line.amount, 0);
      const consistent =
        sum('BONUS') === Math.round(Number(row.bonus) || 0) &&
        sum('FINE') === Math.round(Number(row.penalty) || 0);
      return Object.assign(row, {
        isEstimate: false,
        isFinalized,
        allowancesTotal: this.storedAllowancesTotal(row),
        adjustmentBreakdown: consistent ? lines : null,
        earnedBreakdown: this.storedEarnedBreakdown(row, month, live),
        ...describePayslipTotals(row),
        payslipRows: this.payslipRowsOf(row.payslipRows),
      });
    }
    const payslip = live.payslip;
    return Object.assign(row, this.livePayslipFields(live), {
      isEstimate: true,
      isFinalized: false,
      allowancesTotal: payslip.allowancesTotal,
    });
  }

  /**
   * `earnedBreakdown` of a stored payslip (finalized, or a past month): its
   * stored earnedBaseSalary, baseSalary and paymentType described with the
   * live attendance facts. When those facts no longer give back the stored
   * amount (rate or attendance changed since, store unknown) `reproducible`
   * is false and `quantity`/`workedMinutes` are null: today's attendance is
   * never shown next to an amount it did not produce. Null when the stored
   * payment type is missing or unknown, or nothing was priced (no rate and
   * no amount).
   */
  storedEarnedBreakdown(
    this: StoresService,
    row: EmployeeSalary,
    month: VnMonth,
    live: Awaited<ReturnType<StoresService['composeLivePayslip']>> | null,
  ): EarnedBreakdown | null {
    const knownTypes = Object.values(PaymentType) as string[];
    if (!row.paymentType || !knownTypes.includes(row.paymentType)) return null;
    const rate = Number(row.baseSalary);
    const amount = Number(row.earnedBaseSalary);
    // Nothing priced: no rate and no earned amount.
    if (!(rate > 0) && !(amount > 0)) return null;
    // Đơn giá theo ca / vị trí / khung giờ: hiện đơn giá bình quân thực trả,
    // không phải lương hợp đồng, và không hiện công thức "đơn giá × số lượng".
    const wageRate = live?.wageRate ?? null;
    const breakdown = describeEarnedBase({
      paymentType: row.paymentType,
      rate: wageRate != null ? Math.round(wageRate) : row.baseSalary,
      facts: live?.facts ?? null,
      standardWorkingDays: live?.standardWorkingDays ?? 0,
      calendarDays: month.calendarDays,
      amount: row.earnedBaseSalary,
      mixedRates: (live?.mixedRates ?? false) || wageRate != null,
    });
    return breakdown.reproducible
      ? breakdown
      : { ...breakdown, quantity: null, workedMinutes: null };
  }

  /** `earnedBreakdown` of a live payslip; null with no contract or no rate. */
  liveEarnedBreakdown(
    this: StoresService,
    live: Awaited<ReturnType<StoresService['composeLivePayslip']>>,
  ): EarnedBreakdown | null {
    const payslip = live.payslip;
    if (!live.contract) return null;
    if (!(payslip.baseSalary > 0) && payslip.earnedBaseSalary === 0) {
      return null;
    }
    return describeEarnedBase({
      paymentType: payslip.paymentType,
      rate: live.wageRate != null ? Math.round(live.wageRate) : payslip.baseSalary,
      facts: live.facts,
      standardWorkingDays: live.standardWorkingDays,
      calendarDays: live.calendarDays,
      amount: payslip.earnedBaseSalary,
      // Nhiều đơn giá trong tháng: số lượng × đơn giá bình quân không ra
      // đúng từng đồng, nên app không hiện công thức.
      mixedRates: live.mixedRates || live.wageRate != null,
    });
  }

  /** The money/attendance fields of a live payslip, as the screen reads them. */
  livePayslipFields(
    this: StoresService,
    live: Awaited<ReturnType<StoresService['composeLivePayslip']>>,
  ) {
    const payslip = live.payslip;
    return {
      baseSalary: payslip.baseSalary,
      paymentType: payslip.paymentType,
      earnedBaseSalary: payslip.earnedBaseSalary,
      // The allowances the live income was computed from (the contract's),
      // not the stored jsonb, so Phụ cấp + earned + bonus = totalIncome.
      // (none when the store's template removed "Phụ cấp").
      allowances: (isBuiltinRemoved(
        payslip.payslipRows,
        PayslipBuiltinRow.ALLOWANCE,
      )
        ? {}
        : (live.contract?.allowances ?? {})) as Record<string, number>,
      bonus: payslip.bonus,
      penalty: payslip.penalty,
      workingDays: payslip.workingDays,
      workingHours: payslip.workingHours,
      unauthorizedLeaveDays: payslip.unauthorizedLeaveDays,
      advancePayment: payslip.advancePayment,
      otherDeductions: payslip.otherDeductions,
      totalIncome: payslip.totalIncome,
      totalDeductions: payslip.totalDeductions,
      netSalary: payslip.netSalary,
      adjustmentBreakdown: computeRuleAdjustmentBreakdown(
        live.rules,
        live.facts,
        payslip.earnedBaseSalary,
      ),
      earnedBreakdown: this.liveEarnedBreakdown(live),
      ...describePayslipTotals(payslip),
      payslipRows: this.payslipRowsOf(payslip.payslipRows),
    };
  }

  /**
   * A not-yet-stored payslip for the current month, built by the live
   * composer (`id: null`, `isEstimate: true`). Read-only.
   */
  async buildEstimatePayslipRow(
    this: StoresService,
    employeeProfileId: string,
    month: VnMonth,
    // Owner-only opt-in (see getEmployeeSalaries); default false = completed only.
    includeInProgress = false,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: employeeProfileId },
      relations: ['account', 'storeRole', 'employeeType'],
    });
    if (!profile?.storeId) return null;
    const live = await this.composeLivePayslip(
      employeeProfileId,
      profile.storeId,
      month,
      null,
      undefined,
      includeInProgress,
    );
    return {
      id: null,
      employeeProfileId,
      employeeProfile: profile,
      monthlyPayrollId: null,
      monthlyPayroll: null,
      month: toMonthMarker(month),
      paymentStatus: PaymentStatus.PENDING,
      approvedBy: null,
      approvedAt: null,
      paidAt: null,
      notes: null,
      ...this.livePayslipFields(live),
      isEstimate: true,
      isFinalized: false,
      allowancesTotal: live.payslip.allowancesTotal,
    };
  }

  /**
   * The live payslip for a month from the active contract and attendance —
   * the one composer behind the Home estimate and the salary screen. Reads
   * only.
   */
  async composeLivePayslip(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    month: VnMonth,
    existing: Pick<EmployeeSalary, 'id' | 'otherDeductions'> | null,
    standardWorkingDaysInput?: number,
    // Live estimate of the current, unfinalized month: credit shifts under way
    // up to now (Số ngày / Số giờ / Thực lãnh include the shift in progress).
    // Default FALSE: the staff app already adds the in-progress shift on top of
    // this estimate client-side (SalaryScreen / SalaryCard), so crediting here
    // for staff would double count. Only the owner's payslip screen opts in
    // (getEmployeeSalaries(..., includeInProgress=true)); getEstimatedSalary and
    // every other caller stay "completed only".
    creditInProgress = false,
  ) {
    const standardWorkingDays =
      standardWorkingDaysInput ??
      (await this.getStandardWorkingDays(storeId, month));
    const profile = await this.profileRepository.findOne({
      where: { id: employeeProfileId },
      relations: ['contracts'],
    });
    const activeContract = profile?.contracts?.find((c) => c.isActive) ?? null;
    const rate = activeContract
      ? (
          await this.resolveRateForMonth(
            employeeProfileId,
            activeContract,
            month,
          )
        ).rate
      : 0;
    const rules = activeContract
      ? await this.loadPayrollRulesForMonth(storeId, month)
      : [];
    const composed = await this.computeEmployeePayslip({
      employeeProfileId,
      storeId,
      month,
      contract: activeContract,
      rate,
      rules,
      standardWorkingDays,
      existingSalaryId: existing?.id ?? null,
      otherDeductions: existing?.otherDeductions,
      stint: profile ?? undefined,
      // Credit shifts under way only for the live estimate (see the param doc).
      ...(creditInProgress ? { creditInProgressAsOf: new Date() } : {}),
    });
    const { facts, payslip, currentStintEarned } = composed;
    return {
      facts,
      payslip,
      // Chỉ khoản áp dụng cho nhân viên này (dòng chi tiết khớp tổng).
      rules: composed.rules,
      standardWorkingDays,
      calendarDays: month.calendarDays,
      // Same-month rehire: the earned base was priced per stint.
      mixedRates: currentStintEarned != null,
      contract: activeContract,
      wageRate: composed.wageRate,
    };
  }

  async getEmployeeSalaryById(this: StoresService, id: string) {
    return this.employeeSalaryRepository.findOne({
      where: { id },
      relations: ['employeeProfile', 'monthlyPayroll'],
    });
  }

  /**
   * One payslip for a viewer: 404 when it does not exist, then the same
   * owner-or-self check as the other salary reads.
   */
  async getEmployeeSalaryByIdForViewer(
    this: StoresService,
    id: string,
    accountId: string,
  ) {
    const row = await this.getEmployeeSalaryById(id);
    if (!row) throw new NotFoundException('Không tìm thấy phiếu lương');
    await this.assertEmployeeSalaryAccess(row.employeeProfileId, accountId);
    return row;
  }

  /**
   * Live "lương tạm tính" for the employee Home screen.
   *
   * The finalized EmployeeSalary record only exists after the monthly payroll
   * is generated (typically month-end), so mid-month it returns nothing — which
   * is why the Home card showed empty. This computes an on-the-fly estimate from
   * the active contract + current-month attendance, mirroring the payroll
   * generation logic. If a finalized salary record already exists, that value
   * takes precedence.
   */
  async getEstimatedSalary(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    monthStr?: string,
  ): Promise<{
    estimatedSalary: number;
    earnedBaseSalary: number;
    completedShifts: number;
    workingHours: number;
    daysWorked: number;
    standardWorkingDays: number;
    isFinalized: boolean;
    month: string;
    /** The shift under way (live estimate only): see inProgressShiftEstimate. */
    inProgress?: Awaited<ReturnType<StoresService['inProgressShiftEstimate']>>;
  }> {
    const month = parseVnMonthInput(monthStr) ?? vnMonthOf();
    const standardWorkingDays = await this.getStandardWorkingDays(
      storeId,
      month,
    );

    // Chỉ lấy số lưu khi phiếu lương đã chốt (duyệt / đã trả). Phiếu chờ duyệt
    // được tạo ngay lúc nhận nhân viên với thực lãnh 0, nên trước đây Home hiện
    // 0 hoặc số của lần check-out gần nhất thay vì số tạm tính hiện tại.
    const existing = await this.employeeSalaryRepository.findOne({
      where: { employeeProfileId, month: toMonthMarker(month) },
    });
    // A finalized payslip, or any stored payslip of a month before the
    // current VN month, is shown as stored (never repriced with today's
    // contract): only the current month is estimated live.
    const isCurrentMonth = month.key === vnMonthOf().key;
    if (existing && (this.isProtectedPayslip(existing) || !isCurrentMonth)) {
      const facts = summarizeMonthlyAttendance(
        await this.loadMonthlyAssignments(employeeProfileId, storeId, month),
        vnDateString(),
      );
      return {
        estimatedSalary: Number(existing.netSalary) || 0,
        earnedBaseSalary: Number(existing.earnedBaseSalary) || 0,
        completedShifts: facts.completedShifts,
        workingHours: facts.workingHours,
        daysWorked: facts.daysWorked,
        standardWorkingDays,
        isFinalized: this.isProtectedPayslip(existing),
        month: month.label,
      };
    }

    // Otherwise the live estimate, from the same composer as the payslip so
    // the Home card shows exactly what generating the payslip would store
    // (and what the salary screen shows for a month not yet finalized).
    const { facts, payslip } = await this.composeLivePayslip(
      employeeProfileId,
      storeId,
      month,
      existing ?? null,
      standardWorkingDays,
    );

    // Counted live by the app on top of the estimate (completed shifts only).
    const inProgress = isCurrentMonth
      ? await this.inProgressShiftEstimate(
          employeeProfileId,
          storeId,
          month,
        ).catch(() => null)
      : null;

    return {
      estimatedSalary: payslip.netSalary,
      earnedBaseSalary: payslip.earnedBaseSalary,
      completedShifts: facts.completedShifts,
      workingHours: facts.workingHours,
      daysWorked: facts.daysWorked,
      standardWorkingDays,
      isFinalized: false,
      month: month.label,
      inProgress,
    };
  }

  async getEmployeeSalariesByStore(
    this: StoresService,
    storeId: string,
    monthStr: string,
    filterType?: string,
  ) {
    const targetMonth = this.parsePayrollMonthMarker(monthStr);

    // 1. Find the MonthlyPayroll for this store and month
    const payroll = await this.payrollRepository.findOne({
      where: { storeId, month: targetMonth },
    });

    if (!payroll) {
      return {
        salaries: [],
        typeCounts: [],
      };
    }

    // 2. Find all employee salaries linked to this payroll.
    const loaded = await this.employeeSalaryRepository.find({
      where: { monthlyPayrollId: payroll.id },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'employeeProfile.employeeType',
        'employeeProfile.department',
        'employeeProfile.storeRole',
      ],
      order: {
        employeeProfile: {
          account: {
            fullName: 'ASC',
          },
        },
      },
    });
    // Người đã nghỉ (hồ sơ xoá mềm) vẫn có phiếu của những ngày còn làm, có
    // thể còn tiền chưa trả: quan hệ ở trên ra null nên trước đây hiện "N/A".
    // Nạp riêng những hồ sơ đó (kể cả đã xoá) để hiện đúng tên; người đang
    // làm vẫn đọc như cũ (withDeleted bỏ lọc xoá mềm cho mọi bảng join).
    const missingIds = [
      ...new Set(
        loaded
          .filter((salary) => !salary.employeeProfile)
          .map((salary) => salary.employeeProfileId),
      ),
    ];
    if (missingIds.length) {
      const removed = await this.profileRepository.find({
        where: { id: In(missingIds) },
        relations: ['account', 'employeeType', 'department', 'storeRole'],
        withDeleted: true,
      });
      const byId = new Map(removed.map((profile) => [profile.id, profile]));
      for (const salary of loaded) {
        if (!salary.employeeProfile) {
          salary.employeeProfile = byId.get(salary.employeeProfileId) as any;
        }
      }
    }
    // Phiếu của người đã nghỉ mà không còn gì (không công, không tiền, chưa
    // trả) chỉ làm rối danh sách; phiếu còn số liệu thì giữ để chủ trả nốt.
    const allSalaries = loaded
      .map((salary) =>
        Object.assign(salary, {
          isFormerEmployee: !!salary.employeeProfile?.deletedAt,
        }),
      )
      .filter(
        (salary) =>
          !salary.isFormerEmployee ||
          !!salary.paidAt ||
          [
            salary.netSalary,
            salary.totalIncome,
            salary.totalDeductions,
            salary.workingHours,
            salary.workingDays,
          ].some((value) => Number(value) !== 0),
      );

    // 3. Aggregate counts by Employee Type
    const typeMap = new Map<string, number>();
    let totalCount = 0;

    allSalaries.forEach((salary) => {
      totalCount++;
      const typeName = salary.employeeProfile?.employeeType?.name || 'Unknown';
      typeMap.set(typeName, (typeMap.get(typeName) || 0) + 1);
    });

    const typeCounts = [{ name: 'All', count: totalCount }];

    typeMap.forEach((count, name) => {
      typeCounts.push({ name, count });
    });

    // 4. Filter salaries if type is specified
    let filteredSalaries = allSalaries;
    if (filterType && filterType !== 'All') {
      filteredSalaries = allSalaries.filter((salary) => {
        const typeName =
          salary.employeeProfile?.employeeType?.name || 'Unknown';
        return typeName === filterType;
      });
    }

    // 5. Gắn lần tạm ngưng đang hiệu lực (chủ xem danh sách phiếu lương).
    const salaryIds = filteredSalaries.map((salary) => salary.id);
    const suspensions = salaryIds.length
      ? await this.dataSource.getRepository(EmployeeSalarySuspension).find({
          where: { employeeSalaryId: In(salaryIds), resumedAt: IsNull() },
        })
      : [];
    const suspensionBySalaryId = new Map(
      suspensions.map((s) => [s.employeeSalaryId, s]),
    );
    const salariesWithSuspension = filteredSalaries.map((salary) =>
      Object.assign(salary, {
        suspension: this.suspensionView(
          suspensionBySalaryId.get(salary.id) ?? null,
        ),
      }),
    );

    return {
      salaries: salariesWithSuspension,
      typeCounts,
    };
  }

  async updateEmployeeSalary(
    this: StoresService,
    id: string,
    data: UpdateEmployeeSalaryDto,
  ) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id },
      select: ['id', 'employeeProfileId'],
    });
    if (!salary) throw new NotFoundException('Không tìm thấy phiếu lương');
    // A payslip may only join a payroll of its own employee's store.
    const storeId = await this.profileStoreId(salary.employeeProfileId);
    await this.assertRowsInStore(storeId, [
      {
        repository: this.payrollRepository,
        id: data?.monthlyPayrollId,
        label: 'Bảng lương',
      },
    ]);
    const changes = pickDefined(
      data,
      EMPLOYEE_SALARY_CLIENT_FIELDS,
    ) as Partial<EmployeeSalary>;
    if (Object.keys(changes).length > 0) {
      await this.employeeSalaryRepository.update(id, changes);
    }
    return this.employeeSalaryRepository.findOne({
      where: { id },
      relations: ['employeeProfile', 'monthlyPayroll'],
    });
  }

  async deleteEmployeeSalary(this: StoresService, id: string) {
    // Advances recorded against a payslip are money records; refuse rather
    // than delete them with it (the FK is ON DELETE NO ACTION).
    // Soft-deleted advance requests still hold the foreign key.
    const advances = await this.salaryAdvanceRequestRepository.count({
      where: { employeeSalaryId: id },
      withDeleted: true,
    });
    if (advances > 0) {
      throw new ConflictException(
        'Không thể xoá phiếu lương đã có yêu cầu ứng lương',
      );
    }
    await this.employeeSalaryRepository.delete(id);
    return { message: 'Employee salary deleted successfully' };
  }

  // Salary Advance Request management
  async createSalaryAdvanceRequest(
    this: StoresService,
    employeeProfileId: string,
    data: {
      employeeSalaryId?: string;
      requestedAmount: number;
      requestReason?: string;
    },
    actorAccountId?: string,
  ) {
    // 1. Lấy thông tin phiếu lương. The staff app sends no payslip id: the
    // advance is on this month's payslip (written at each check-out). An
    // undefined id used to match an arbitrary payslip and fail.
    const employeeSalary = data.employeeSalaryId
      ? await this.employeeSalaryRepository.findOne({
          where: { id: data.employeeSalaryId },
          relations: ['employeeProfile'],
        })
      : await this.employeeSalaryRepository.findOne({
          where: {
            employeeProfileId,
            month: toMonthMarker(vnMonthOf()),
          } as any,
          relations: ['employeeProfile'],
        });

    if (!employeeSalary) {
      throw new NotFoundException(
        data.employeeSalaryId
          ? 'Không tìm thấy phiếu lương'
          : 'Chưa có lương tháng này để ứng. Vui lòng thử lại sau khi làm ca đầu tiên trong tháng.',
      );
    }

    if (employeeSalary.employeeProfileId !== employeeProfileId) {
      throw new BadRequestException('Phiếu lương không thuộc về nhân viên này');
    }

    // 2. Tính tổng số tiền đã ứng (bao gồm cả pending và approved)
    const existingAdvances = await this.salaryAdvanceRequestRepository.find({
      where: {
        employeeSalaryId: employeeSalary.id,
        status: In([
          AdvanceRequestStatus.PENDING,
          AdvanceRequestStatus.APPROVED,
        ]),
      },
    });

    const totalAdvanced = existingAdvances.reduce((sum, adv) => {
      const amount =
        adv.status === AdvanceRequestStatus.APPROVED
          ? adv.approvedAmount || adv.requestedAmount
          : adv.requestedAmount;
      return sum + Number(amount);
    }, 0);

    const totalAfterRequest = totalAdvanced + Number(data.requestedAmount);

    // 3. Kiểm tra điều kiện: Tổng tiền ứng không được vượt quá netSalary
    if (totalAfterRequest > Number(employeeSalary.netSalary)) {
      throw new BadRequestException(
        `Tổng số tiền ứng (${totalAfterRequest.toLocaleString()}đ) vượt quá lương thực nhận (${Number(employeeSalary.netSalary).toLocaleString()}đ)`,
      );
    }

    // 4. Tạo yêu cầu ứng lương
    const request = this.salaryAdvanceRequestRepository.create({
      employeeProfileId,
      employeeSalaryId: employeeSalary.id,
      requestedAmount: data.requestedAmount,
      requestReason: data.requestReason,
      status: AdvanceRequestStatus.PENDING,
      requestedAt: new Date(),
    });

    const saved = await this.salaryAdvanceRequestRepository.save(request);
    // Month only: amounts and the reason never go into the activity log.
    await this.logActivity(null, {
      storeId: employeeSalary.employeeProfile?.storeId ?? null,
      actorAccountId: actorAccountId ?? null,
      subjectEmployeeProfileId: employeeProfileId,
      action: ACTIVITY_ACTIONS.SALARY_ADVANCE_CREATED,
      resourceType: 'salary_advance',
      resourceId: saved.id,
      params: { month: this.activityMonth(employeeSalary.month) },
      idempotencyKey: `${ACTIVITY_ACTIONS.SALARY_ADVANCE_CREATED}:${saved.id}`,
    });
    const storeId = employeeSalary.employeeProfile?.storeId;
    if (storeId) {
      void this.notifyOwnerOfRequest({
        storeId,
        employeeProfileId,
        kind: 'SALARY_ADVANCE',
        requestId: saved.id,
        amount: Number(saved.requestedAmount),
        reason: saved.requestReason ?? null,
        actorAccountId: actorAccountId ?? null,
      });
    }
    return saved;
  }

  /** A payslip month marker → `YYYY-MM` (VN calendar). */
  activityMonth(this: StoresService, month: Date | string | null | undefined) {
    return toActivityDate(month ?? null)?.slice(0, 7);
  }

  async getSalaryAdvanceRequests(
    this: StoresService,
    filters: {
      storeId?: string;
      employeeProfileId?: string;
      status?: AdvanceRequestStatus;
      month?: Date;
    },
  ) {
    const queryBuilder = this.salaryAdvanceRequestRepository
      .createQueryBuilder('request')
      .leftJoinAndSelect('request.employeeProfile', 'profile')
      .leftJoinAndSelect('profile.account', 'account')
      .leftJoinAndSelect('profile.storeRole', 'storeRole')
      .leftJoinAndSelect('profile.employeeType', 'employeeType')
      .leftJoinAndSelect('request.employeeSalary', 'salary')
      .leftJoinAndSelect('request.reviewedBy', 'reviewer')
      .orderBy('request.requestedAt', 'DESC');

    if (filters.storeId) {
      queryBuilder.andWhere('profile.storeId = :storeId', {
        storeId: filters.storeId,
      });
    }

    if (filters.employeeProfileId) {
      queryBuilder.andWhere('request.employeeProfileId = :employeeProfileId', {
        employeeProfileId: filters.employeeProfileId,
      });
    }

    if (filters.status) {
      queryBuilder.andWhere('request.status = :status', {
        status: filters.status,
      });
    }

    if (filters.month) {
      queryBuilder.andWhere('salary.month = :month', { month: filters.month });
    }

    // A rehired employee's advance requests from the previous stint are
    // kept (payroll history) but not listed.
    queryBuilder.andWhere(currentStintSql('profile', 'request.requested_at'));

    const requests = await queryBuilder.getMany();

    // Map to include UI specific fields
    return Promise.all(
      requests.map(async (request) => {
        // Tính tổng tiền đã ứng được DUYỆT cho phiếu lương này (không tính request hiện tại)
        const approvedAdvances = await this.salaryAdvanceRequestRepository.find(
          {
            where: {
              employeeSalaryId: request.employeeSalaryId,
              status: AdvanceRequestStatus.APPROVED,
              id: Not(request.id),
            },
          },
        );

        const totalApproved = approvedAdvances.reduce((sum, adv) => {
          return sum + Number(adv.approvedAmount || adv.requestedAmount);
        }, 0);
        const approvedCountBefore = approvedAdvances.length;

        const requestMonth = String(
          new Date(request.employeeSalary.month).getMonth() + 1,
        ).padStart(2, '0');

        // Thông báo TRUNG LẬP (không còn ngụ ý "cấn trừ qua tháng sau"): chỉ nêu
        // đã ứng bao nhiêu lần trong tháng và tổng tiền. Giữ nguyên tên trường
        // `warningMessage` (string | null) để app chủ/app staff cũ không vỡ.
        const warningMessage: string | null =
          approvedCountBefore > 0
            ? `Đã ứng ${approvedCountBefore} lần trong tháng ${requestMonth} · tổng ${formatVnNumber(totalApproved, 0)}₫`
            : null;

        return {
          ...request,
          employeeInfo: {
            fullName: request.employeeProfile.account?.fullName,
            avatar: request.employeeProfile.account?.avatar,
            employeeCode: `NV${request.employeeProfile.id.slice(0, 4)}`, // Giả lập mã NV
            roleName: request.employeeProfile.storeRole?.name,
            employeeTypeName: request.employeeProfile.employeeType?.name,
          },
          warningMessage,
          approvedCountBefore,
          totalApprovedBefore: totalApproved,
        };
      }),
    );
  }

  async reviewSalaryAdvanceRequest(
    this: StoresService,
    requestId: string,
    reviewerId: string,
    data: {
      status: AdvanceRequestStatus;
      approvedAmount?: number;
      reviewNote?: string;
      paymentMethod?: string;
      paymentReference?: string;
    },
  ) {
    const request = await this.salaryAdvanceRequestRepository.findOne({
      where: { id: requestId },
      relations: ['employeeSalary'],
    });

    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu ứng lương');
    }

    // Owner or scoped SALARY_ADVANCE approver. This route was guard-only before
    // (StoreResourceAccessGuard + @StoreOwnerOnly); the decorator is removed, so
    // the owner-or-approver decision now lives here. Resolve the store from the
    // target employee's profile (the same hop the route guard uses).
    const advanceTarget = await this.profileRepository.findOne({
      where: { id: request.employeeProfileId },
      select: ['id', 'storeId'],
      withDeleted: true,
    });
    const advanceStoreId = advanceTarget?.storeId ?? '';
    let advanceAsOwner = true;
    let advanceCanViewReasons = true;
    if (this.approverScopeService) {
      ({ asOwner: advanceAsOwner, canViewReasons: advanceCanViewReasons } =
        await this.approverScopeService.assertCanApprove(
          reviewerId,
          advanceStoreId,
          RequestApproverType.SALARY_ADVANCE,
          request.employeeProfileId,
        ));
    } else {
      // H1: fail-closed when the collaborator is absent (unit doubles) — the
      // route has no @StoreOwnerOnly() any more, so NEVER allow a non-owner.
      await this.assertOwnerStoreAccess(advanceStoreId, reviewerId);
    }

    if (request.status !== AdvanceRequestStatus.PENDING) {
      throw new BadRequestException('Yêu cầu này đã được xử lý');
    }

    let approvedAmount = 0;
    if (data.status === AdvanceRequestStatus.APPROVED) {
      // `||` treated a deliberate 0 as "not supplied" and granted the full
      // request. `??` distinguishes "omitted" from "approved for nothing".
      approvedAmount = Number(data.approvedAmount ?? request.requestedAmount);
      // R5/A6: the approved amount is strictly within (0, requestedAmount].
      // Reject NaN / Infinity / string garbage and 0 before the transaction.
      if (!Number.isFinite(approvedAmount) || approvedAmount <= 0) {
        throw new BadRequestException({
          code: 'SALARY_ADVANCE_AMOUNT_INVALID',
          message: 'Số tiền duyệt phải lớn hơn 0.',
        });
      }
      if (approvedAmount > Number(request.requestedAmount)) {
        throw new BadRequestException({
          code: 'SALARY_ADVANCE_AMOUNT_INVALID',
          message: 'Số tiền duyệt không được vượt số tiền xin ứng.',
        });
      }
    }
    // A6: rejecting a salary advance requires a non-empty note. Backend is
    // authoritative (the staff app already sends a reason on reject).
    if (
      data.status === AdvanceRequestStatus.REJECTED &&
      !String(data.reviewNote ?? '').trim()
    ) {
      throw new BadRequestException({
        code: 'SALARY_ADVANCE_REJECT_NOTE_REQUIRED',
        message: 'Vui lòng nhập lý do từ chối.',
      });
    }

    // One transaction with the payslip row locked, so a concurrent payroll
    // recalculation or a second review cannot interleave. `advancePayment` is
    // re-derived from the APPROVED requests (the source of truth) instead of
    // being incremented, so it can be neither lost nor doubled.
    const saved = await this.dataSource.transaction(async (manager) => {
      const requestRepository = manager.getRepository(SalaryAdvanceRequest);
      const salaryRepository = manager.getRepository(EmployeeSalary);

      const lockedSalary = request.employeeSalaryId
        ? await salaryRepository.findOne({
            where: { id: request.employeeSalaryId },
            lock: { mode: 'pessimistic_write' },
          })
        : null;
      const current = await requestRepository.findOne({
        where: { id: requestId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!current) {
        throw new NotFoundException('Không tìm thấy yêu cầu ứng lương');
      }
      if (current.status !== AdvanceRequestStatus.PENDING) {
        throw new BadRequestException('Yêu cầu này đã được xử lý');
      }
      // H3: re-validate the scoped approver inside the locked section (owner
      // path returns true without an extra read).
      if (
        !(await this.stillOwnerOrScopedApprover(
          advanceAsOwner,
          reviewerId,
          advanceStoreId,
          RequestApproverType.SALARY_ADVANCE,
          request.employeeProfileId,
        ))
      ) {
        throw new ForbiddenException('Bạn không có quyền duyệt yêu cầu này');
      }

      const payslip = lockedSalary ?? request.employeeSalary;
      if (data.status === AdvanceRequestStatus.APPROVED) {
        if (!payslip) {
          throw new NotFoundException('Không tìm thấy phiếu lương');
        }
        // Kiểm tra lại điều kiện
        const totalAdvanced = await this.calculateTotalAdvanced(
          request.employeeSalaryId,
          requestId,
        );
        const totalAfterApproval = totalAdvanced + approvedAmount;

        if (totalAfterApproval > Number(payslip.netSalary)) {
          throw new BadRequestException(
            `Tổng tiền ứng sau khi duyệt (${totalAfterApproval.toLocaleString()}đ) vượt quá lương thực nhận`,
          );
        }
        request.approvedAmount = approvedAmount;
      }

      // Cập nhật trạng thái request
      request.status = data.status;
      request.reviewedAt = new Date();
      request.reviewedByAccountId = reviewerId;
      if (data.reviewNote) request.reviewNote = data.reviewNote;
      if (data.paymentMethod) request.paymentMethod = data.paymentMethod;
      if (data.paymentReference) {
        request.paymentReference = data.paymentReference;
      }
      const saved = await requestRepository.save(request);

      const reviewAction =
        data.status === AdvanceRequestStatus.APPROVED
          ? ACTIVITY_ACTIONS.SALARY_ADVANCE_APPROVED
          : data.status === AdvanceRequestStatus.REJECTED
            ? ACTIVITY_ACTIONS.SALARY_ADVANCE_REJECTED
            : null;
      if (reviewAction) {
        await this.logActivity(manager, {
          actorAccountId: reviewerId,
          subjectEmployeeProfileId: request.employeeProfileId,
          action: reviewAction,
          resourceType: 'salary_advance',
          resourceId: requestId,
          params: { month: this.activityMonth(payslip?.month) },
          idempotencyKey: `${reviewAction}:${requestId}`,
        });
      }

      if (data.status === AdvanceRequestStatus.APPROVED && payslip) {
        const advancePayment = await this.sumApprovedAdvances(
          request.employeeSalaryId,
          manager,
        );
        // Stored income, penalty, other deductions and the template's
        // MINUS lines are kept; net is floored at 0 like every other
        // net-salary computation.
        const counted = countedPayslipDeductions(payslip);
        const totals = computeNetFromIncome({
          totalIncome: Number(payslip.totalIncome) || 0,
          penalty: counted.penalty,
          advancePayment,
          otherDeductions: counted.otherDeductions,
          extraDeductions: counted.extraDeductions,
        });
        await salaryRepository.update(request.employeeSalaryId, {
          advancePayment: Math.round(advancePayment),
          totalDeductions: totals.totalDeductions,
          netSalary: totals.netSalary,
        });
      }

      return saved;
    });
    // A1: a scoped approver without can_view_reasons must see neither the
    // employee's free-text requestReason nor the loaded payslip (net salary).
    // The owner response is unchanged.
    return redactDecisionReasons(
      saved,
      { asOwner: advanceAsOwner, canViewReasons: advanceCanViewReasons },
      ['requestReason', 'employeeSalary'],
    );
  }

  /** Only the employee who filed the advance request may cancel it. */
  async cancelSalaryAdvanceRequest(
    this: StoresService,
    requestId: string,
    accountId: string,
  ) {
    if (!accountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const request = await this.salaryAdvanceRequestRepository.findOne({
      where: { id: requestId },
    });

    if (!request) {
      throw new NotFoundException('Không tìm thấy yêu cầu ứng lương');
    }

    const requester = await this.profileRepository.findOne({
      where: { id: request.employeeProfileId },
      select: ['id', 'accountId'],
      withDeleted: true,
    });
    if (!requester || requester.accountId !== accountId) {
      // Same answer as a missing request: do not confirm foreign ids exist.
      throw new NotFoundException('Không tìm thấy yêu cầu ứng lương');
    }

    if (request.status !== AdvanceRequestStatus.PENDING) {
      throw new BadRequestException('Chỉ có thể hủy yêu cầu đang chờ duyệt');
    }

    // Conditional on PENDING (and on the verified requester): saving the
    // whole entity read above could overwrite a concurrent approval with
    // CANCELLED and silently drop the payslip deduction.
    const result = await this.salaryAdvanceRequestRepository.update(
      {
        id: request.id,
        status: AdvanceRequestStatus.PENDING,
        employeeProfileId: requester.id,
      },
      { status: AdvanceRequestStatus.CANCELLED },
    );
    if (!result.affected) {
      throw new BadRequestException('Chỉ có thể hủy yêu cầu đang chờ duyệt');
    }
    request.status = AdvanceRequestStatus.CANCELLED;
    await this.logActivity(null, {
      actorAccountId: accountId,
      subjectEmployeeProfileId: requester.id,
      action: ACTIVITY_ACTIONS.SALARY_ADVANCE_CANCELLED,
      resourceType: 'salary_advance',
      resourceId: request.id,
      idempotencyKey: `${ACTIVITY_ACTIONS.SALARY_ADVANCE_CANCELLED}:${request.id}`,
    });
    return request;
  }

  /**
   * Advances already granted against a payslip.
   *
   * Distinct from `calculateTotalAdvanced`, which also counts PENDING requests
   * because it answers "how much is committed" for the approval cap. Only
   * APPROVED money has actually left the business, so only that is deducted.
   */
  async sumApprovedAdvances(
    this: StoresService,
    employeeSalaryId: string | undefined | null,
    manager?: EntityManager,
  ): Promise<number> {
    if (!employeeSalaryId) return 0;
    const repository = manager
      ? manager.getRepository(SalaryAdvanceRequest)
      : this.salaryAdvanceRequestRepository;
    const approved = await repository.find({
      where: {
        employeeSalaryId,
        status: AdvanceRequestStatus.APPROVED,
      },
      select: ['approvedAmount', 'requestedAmount'],
    });
    return approved.reduce(
      (sum, request) =>
        sum + Number(request.approvedAmount ?? request.requestedAmount ?? 0),
      0,
    );
  }

  async calculateTotalAdvanced(
    this: StoresService,
    employeeSalaryId: string,
    excludeRequestId?: string,
  ) {
    const queryBuilder = this.salaryAdvanceRequestRepository
      .createQueryBuilder('request')
      .where('request.employeeSalaryId = :employeeSalaryId', {
        employeeSalaryId,
      })
      .andWhere('request.status IN (:...statuses)', {
        statuses: [AdvanceRequestStatus.PENDING, AdvanceRequestStatus.APPROVED],
      });

    if (excludeRequestId) {
      queryBuilder.andWhere('request.id != :excludeRequestId', {
        excludeRequestId,
      });
    }

    const requests = await queryBuilder.getMany();

    return requests.reduce((sum, req) => {
      const amount =
        req.status === AdvanceRequestStatus.APPROVED
          ? req.approvedAmount || req.requestedAmount
          : req.requestedAmount;
      return sum + Number(amount);
    }, 0);
  }

  // Salary Adjustment Logic
  async createSalaryAdjustment(
    this: StoresService,
    createdByAccountId: string,
    data: any,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: data.employeeProfileId },
      relations: ['contracts'],
    });

    if (!profile) {
      throw new NotFoundException('Không tìm thấy hồ sơ nhân viên');
    }
    // Changing pay is store administration: only the owner of the employee's
    // store may do it (the route addresses no store, so no guard can).
    await this.assertOwnerStoreAccess(profile.storeId, createdByAccountId);

    // Lấy hợp đồng đang hiệu lực (active)
    const activeContract = profile.contracts?.find((c) => c.isActive);
    if (!activeContract) {
      throw new BadRequestException(
        'Nhân viên hiện không có hợp đồng lao động nào đang hiệu lực',
      );
    }

    // Kiểm tra tháng hiệu lực (Không cho phép tháng quá khứ). So sánh theo
    // tháng Việt Nam: `new Date('YYYY-MM-01')` (nửa đêm UTC) không bao giờ
    // bằng mốc tháng giờ địa phương trên máy chủ +07.
    const effective = parseVnMonthInput(data.effectiveMonth);
    if (!effective) {
      throw new BadRequestException('Tháng hiệu lực không hợp lệ');
    }
    const current = vnMonthOf();
    const effectiveMonth = toMonthMarker(effective);

    if (effective.key < current.key) {
      throw new BadRequestException(
        'Không thể điều chỉnh lương cho các tháng trong quá khứ',
      );
    }

    const previousSalary = Number(activeContract.salaryAmount);
    let adjustmentAmount = 0;

    // Tính toán số tiền điều chỉnh
    if (data.changeType === SalaryChangeType.PERCENTAGE) {
      adjustmentAmount = previousSalary * (Number(data.amountValue) / 100);
    } else {
      adjustmentAmount = Number(data.amountValue);
    }

    let newSalary = previousSalary;
    if (data.adjustmentType === AdjustmentType.INCREASE) {
      newSalary = previousSalary + adjustmentAmount;
    } else {
      newSalary = previousSalary - adjustmentAmount;
    }

    // Lấy lý do từ bảng reasons nếu có
    let reasonText = data.reasonText || '';
    if (data.reasonId) {
      const reason = await this.salaryAdjustmentReasonRepository.findOne({
        where: { id: data.reasonId, storeId: profile.storeId },
      });
      if (!reason) {
        throw new BadRequestException(
          'Lý do điều chỉnh không thuộc cửa hàng này',
        );
      }
      reasonText = reason.name;
    }

    // Giảm quá mức hiện tại: lương âm / 0đ sẽ làm lương các ca của tháng về 0.
    if (!Number.isFinite(newSalary) || newSalary <= 0) {
      throw new BadRequestException('Mức lương sau điều chỉnh phải lớn hơn 0đ');
    }

    // 1. Tạo bản ghi lịch sử điều chỉnh
    const adjustment = this.salaryAdjustmentRepository.create({
      ...data,
      previousSalary,
      adjustmentAmount,
      newSalary,
      createdByAccountId,
      effectiveMonth,
      reasonText,
      paymentType: activeContract.paymentType,
    });

    const savedAdjustment =
      await this.salaryAdjustmentRepository.save(adjustment);
    // Direction and month only — never the amounts or the reason.
    const savedAdjustmentId = (savedAdjustment as unknown as { id?: string })
      ?.id;
    await this.logActivity(null, {
      storeId: profile.storeId,
      actorAccountId: createdByAccountId,
      subjectEmployeeProfileId: profile.id,
      action: ACTIVITY_ACTIONS.SALARY_ADJUSTMENT_CREATED,
      resourceType: 'salary_adjustment',
      resourceId: savedAdjustmentId ?? null,
      params: {
        direction:
          data.adjustmentType === AdjustmentType.INCREASE
            ? 'increase'
            : 'decrease',
        month: effective.label,
      },
      idempotencyKey: savedAdjustmentId
        ? `${ACTIVITY_ACTIONS.SALARY_ADJUSTMENT_CREATED}:${savedAdjustmentId}`
        : null,
    });

    // 2. Hiệu lực ngay tháng hiện tại -> cập nhật hợp đồng, rồi tính lại
    //    phiếu lương tháng này theo mức mới (resolveRateForMonth đọc điều
    //    chỉnh vừa lưu). Trước đây chỉ ghi baseSalary của phiếu: "Lương theo
    //    giờ" đổi nhưng thực lãnh giữ số tính theo mức cũ, và phiếu đã duyệt /
    //    đã trả cũng bị ghi đè. recomputeEmployeePayslipForWorkDate dùng cùng
    //    khoá với ra ca và bỏ qua phiếu đã chốt. Tháng sau: cron ngày 1 dựng
    //    lại phiếu tháng đó (resolveRateForMonth thấy điều chỉnh) — không
    //    tính lại ở đây.
    let recalculationFailed = false;
    if (effective.key === current.key) {
      await this.contractRepository.update(activeContract.id, {
        salaryAmount: newSalary,
      } as any);
      try {
        const outcome = await this.recomputeEmployeePayslipForWorkDate({
          employeeProfileId: profile.id,
          storeId: profile.storeId,
          workDate: current.key,
        });
        // Tiền từng ca hiển thị (lịch, thu nhập nhân viên) theo mức mới — chỉ
        // khi phiếu vừa được tính lại. Phiếu đã chốt ('protected') hoặc không
        // tính lại ('skipped': nhân viên nghỉ dài hạn…) thì ca giữ số cũ để
        // khớp với phiếu.
        if (outcome === 'updated' || outcome === 'inserted') {
          await this.repriceStoredShiftEarnings(profile.storeId, current, profile.id);
        }
      } catch (error) {
        // Điều chỉnh đã lưu; lần ra ca / cron sau sẽ tính lại. Báo cho app
        // (trường thêm) thay vì trả lỗi như thể chưa lưu.
        recalculationFailed = true;
        this.logger?.warn(
          `Salary adjustment saved but payslip recompute failed for ${profile.id}: ${String(error)}`,
        );
      }
    }
    return recalculationFailed
      ? Object.assign(savedAdjustment, { recalculationFailed })
      : savedAdjustment;
  }

  /**
   * Floor of a profile's current employment stint (see
   * employment-stint.utils); null for a legacy or unknown profile, which
   * means "do not filter".
   */
  async currentStintFloorOf(
    this: StoresService,
    profileId: string,
  ): Promise<Date | null> {
    const profile = await this.profileRepository.findOne({
      where: { id: profileId },
      select: ['id', 'joinedAt'],
    });
    return stintFloor(profile?.joinedAt);
  }

  async getSalaryAdjustments(this: StoresService, employeeProfileId: string) {
    const floor = await this.currentStintFloorOf(employeeProfileId);
    return this.salaryAdjustmentRepository.find({
      where: {
        employeeProfileId,
        ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
      },
      relations: ['createdBy', 'reasonDetail'],
      order: { effectiveMonth: 'DESC', createdAt: 'DESC' },
    });
  }

  // Salary Adjustment Reasons
  async createSalaryAdjustmentReason(
    this: StoresService,
    storeId: string,
    name: string,
  ) {
    const reason = this.salaryAdjustmentReasonRepository.create({
      storeId,
      name,
      isActive: true,
    });
    return this.salaryAdjustmentReasonRepository.save(reason);
  }

  async getSalaryAdjustmentReasons(this: StoresService, storeId: string) {
    return this.salaryAdjustmentReasonRepository.find({
      where: { storeId, isActive: true },
      order: { name: 'ASC' },
    });
  }

  // Employee Payment History (Individual)
  /** Bank snapshot for a payment row, from an account of `storeId`. */
  async paymentAccountSnapshot(
    this: StoresService,
    storeId: string,
    paymentAccountId: string | undefined,
  ): Promise<string | undefined> {
    if (!paymentAccountId) return undefined;
    await this.assertRowsInStore(storeId, [
      {
        repository: this.storePaymentAccountRepository,
        id: paymentAccountId,
        label: 'Tài khoản thanh toán',
      },
    ]);
    const account = await this.storePaymentAccountRepository.findOne({
      where: { id: paymentAccountId, storeId },
    });
    return account
      ? `${account.bankName} - ****${String(account.accountNumber ?? '').slice(-4)}`
      : undefined;
  }

  /**
   * View công khai của một hàng lịch sử thanh toán. LUÔN loại bỏ 3 cột nội bộ
   * (previousPaymentStatus, receiptFilename, employeeSalaryId) — chúng không
   * bao giờ được lọt ra client. `hasReceipt` / `receiptUrl` CHỈ lộ cho người
   * xem là chủ cửa hàng (route đọc biên lai là owner-only); nhân viên và màn
   * lịch sử lương của app staff không nhận hai trường này. Dùng một chỗ duy
   * nhất để mọi nơi trả `EmployeePaymentHistory` đều strip giống nhau.
   */
  paymentHistoryView(
    this: StoresService,
    row: EmployeePaymentHistory,
    opts: { viewerIsOwner: boolean },
  ): Record<string, unknown> {
    const {
      previousPaymentStatus: _prev,
      receiptFilename,
      employeeSalaryId: _salaryId,
      ...rest
    } = row as EmployeePaymentHistory & Record<string, unknown>;
    const view: Record<string, unknown> = { ...rest };
    if (opts.viewerIsOwner) {
      view.hasReceipt = !!receiptFilename;
      view.receiptUrl = receiptFilename ? receiptUrl(row.id) : null;
    }
    return view;
  }

  /**
   * Dựng thông tin chuyển khoản + mã QR VietQR cho E1 (trả lương) / E3 (ứng
   * lương). addInfo không dấu "Luong thang MM YYYY" / "Ung luong thang MM YYYY"
   * (banking app hay làm hỏng dấu, EMVCo đo độ dài theo byte). Không tải được
   * QR thì trả `qrUnavailableReason` để popup vẫn mở ở chế độ rút gọn. KHÔNG
   * log số tài khoản / số tiền / payload.
   */
  async buildTransferInfo(
    this: StoresService,
    params: {
      amount: number;
      salaryMonth: Date | string | null;
      recipientName: string | null;
      bankName: string | null;
      accountNumber: string | null;
      purpose: 'SALARY' | 'ADVANCE';
    },
  ): Promise<{
    amount: number;
    salaryMonth: string | null;
    recipientName: string | null;
    bankName: string | null;
    bankCode: string | null;
    accountNumber: string | null;
    transferContent: string;
    qrDataUrl: string | null;
    qrUnavailableReason: 'NO_BANK_INFO' | 'NO_BANK_BIN' | null;
  }> {
    const amount = Math.round(Number(params.amount) || 0);

    // Tháng lương dạng chuỗi 'YYYY-MM-DD' (cột 'date' của TypeORM trả chuỗi),
    // hoặc Date — tách MM / YYYY độc lập locale (không toLocaleString).
    const monthStr =
      typeof params.salaryMonth === 'string'
        ? params.salaryMonth
        : params.salaryMonth instanceof Date
          ? params.salaryMonth.toISOString().slice(0, 10)
          : '';
    const [yyyy = '', mm = ''] = monthStr.split('-');
    const monthYear = mm && yyyy ? `${mm} ${yyyy}` : '';
    const transferContent =
      params.purpose === 'ADVANCE'
        ? `Ung luong thang ${monthYear}`.trim()
        : `Luong thang ${monthYear}`.trim();

    // Số tài khoản/thẻ NAPAS tối đa 19 ký tự; 34 (độ dài IBAN) là trần an toàn.
    const MAX_QR_ACCOUNT_LENGTH = 34;
    const sanitizedAccount = (params.accountNumber ?? '').replace(
      /[^A-Za-z0-9]/g,
      '',
    );
    const resolved = params.bankName ? resolveBankBin(params.bankName) : null;

    let qrDataUrl: string | null = null;
    let qrUnavailableReason: 'NO_BANK_INFO' | 'NO_BANK_BIN' | null = null;
    if (!params.bankName || !sanitizedAccount) {
      qrUnavailableReason = 'NO_BANK_INFO';
    } else if (!resolved || sanitizedAccount.length > MAX_QR_ACCOUNT_LENGTH) {
      // Không ra BIN, hoặc số tài khoản dài bất thường (cột là text tự do):
      // trường độ dài của EMVCo chỉ có 2 chữ số, quá dài sẽ ra QR sai cấu trúc
      // mà app ngân hàng không đọc được — thà không có QR.
      qrUnavailableReason = 'NO_BANK_BIN';
    } else {
      const payload = buildVietQrPayload({
        bin: resolved.bin,
        accountNumber: sanitizedAccount,
        amountVnd: amount,
        addInfo: transferContent,
      });
      qrDataUrl = await QRCode.toDataURL(payload, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 480,
      });
    }

    return {
      amount,
      salaryMonth: monthStr || null,
      recipientName: params.recipientName ?? null,
      bankName: params.bankName ?? null,
      bankCode: resolved?.code ?? null,
      accountNumber: params.accountNumber ?? null,
      transferContent,
      qrDataUrl,
      qrUnavailableReason,
    };
  }

  /** E1: thông tin chuyển khoản trả lương cho một phiếu (amount = netSalary). */
  async getSalaryTransferInfo(this: StoresService, salaryId: string) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id: salaryId },
      relations: ['employeeProfile', 'employeeProfile.account'],
    });
    if (!salary) throw new NotFoundException('Không tìm thấy phiếu lương');
    const account = salary.employeeProfile?.account;
    const finance = account
      ? await this.financeRepository.findOne({
          where: { accountId: account.id },
        })
      : null;
    return this.buildTransferInfo({
      amount: Number(salary.netSalary),
      salaryMonth: salary.month,
      recipientName: account?.fullName ?? null,
      bankName: finance?.bankName ?? null,
      accountNumber: finance?.bankNumber ?? null,
      purpose: 'SALARY',
    });
  }

  /** E3: thông tin chuyển khoản ứng lương (chỉ khi đã duyệt; amount = approved). */
  async getAdvanceTransferInfo(this: StoresService, requestId: string) {
    const request = await this.salaryAdvanceRequestRepository.findOne({
      where: { id: requestId },
      relations: ['employeeProfile', 'employeeProfile.account', 'employeeSalary'],
    });
    if (!request)
      throw new NotFoundException('Không tìm thấy yêu cầu ứng lương');
    if (request.status !== AdvanceRequestStatus.APPROVED) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ADVANCE_NOT_APPROVED',
        message: 'Yêu cầu ứng lương chưa được duyệt',
      });
    }
    const account = request.employeeProfile?.account;
    const finance = account
      ? await this.financeRepository.findOne({
          where: { accountId: account.id },
        })
      : null;
    return this.buildTransferInfo({
      amount: Number(request.approvedAmount ?? request.requestedAmount),
      salaryMonth: request.employeeSalary?.month ?? null,
      recipientName: account?.fullName ?? null,
      bankName: finance?.bankName ?? null,
      accountNumber: finance?.bankNumber ?? null,
      purpose: 'ADVANCE',
    });
  }

  /**
   * E2: hoàn tác một lần trả lương trong vòng 30 phút. Khoá phiếu lương
   * FOR UPDATE, rồi tìm ĐÚNG hàng lịch sử do `payEmployeeSalary` tạo
   * (employee_salary_id + previous_payment_status NOT NULL) — không "hàng mới
   * nhất của tháng", vì có thể có hàng tạo tay. Khôi phục trạng thái cũ bằng
   * UPDATE có điều kiện "đang = Đã thanh toán" (0 dòng → 409), xoá cứng hàng
   * lịch sử, rồi xoá tệp biên lai best-effort SAU commit. Phiếu đang tạm ngưng
   * không ảnh hưởng (không chặn hoàn tác).
   */
  async undoPayEmployeeSalary(
    this: StoresService,
    salaryId: string,
    actorAccountId?: string,
  ) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id: salaryId },
      relations: ['monthlyPayroll'],
    });
    if (!salary) throw new NotFoundException('Không tìm thấy phiếu lương');
    // Bảng lương tháng có thể đã bị xoá sau khi phiếu được trả: báo 404 thay
    // vì đọc `.storeId` của null (500).
    const payrollStoreId = salary.monthlyPayroll?.storeId;
    if (!payrollStoreId) {
      throw new NotFoundException('Không tìm thấy bảng lương của phiếu này');
    }
    const store = await this.storeRepository.findOne({
      where: { id: payrollStoreId },
      select: ['id'],
    });
    if (!store) throw new NotFoundException('Không tìm thấy cửa hàng');

    const THIRTY_MINUTES_MS = 30 * 60 * 1000;
    let removedReceiptFilename: string | null = null;
    let undoneHistoryId = '';
    let restoredStatus: PaymentStatus = PaymentStatus.PENDING;

    await this.dataSource.transaction(async (manager) => {
      const locked = await manager.getRepository(EmployeeSalary).findOne({
        where: { id: salary.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('Không tìm thấy phiếu lương');
      if (locked.paymentStatus !== PaymentStatus.PAID) {
        throw new ConflictException({
          statusCode: 409,
          code: 'PAY_NOT_PAID',
          message: 'Phiếu lương chưa ở trạng thái đã thanh toán',
        });
      }
      const history = await manager
        .getRepository(EmployeePaymentHistory)
        .findOne({
          where: {
            employeeSalaryId: salary.id,
            previousPaymentStatus: Not(IsNull()),
          },
          order: { paymentDate: 'DESC' },
        });
      if (!history) {
        throw new ConflictException({
          statusCode: 409,
          code: 'PAY_UNDO_UNAVAILABLE',
          message: 'Không tìm thấy lần trả lương để hoàn tác',
        });
      }
      const paidAt = locked.paidAt ? new Date(locked.paidAt) : null;
      if (!paidAt || Date.now() - paidAt.getTime() > THIRTY_MINUTES_MS) {
        throw new ConflictException({
          statusCode: 409,
          code: 'PAY_UNDO_EXPIRED',
          message: 'Đã quá thời gian cho phép hoàn tác (30 phút)',
        });
      }
      const prev = history.previousPaymentStatus as PaymentStatus;
      const claimed = await manager
        .createQueryBuilder()
        .update(EmployeeSalary)
        .set({ paymentStatus: prev, paidAt: null })
        .where('id = :id', { id: salary.id })
        .andWhere('payment_status = :paid', { paid: PaymentStatus.PAID })
        .execute();
      if (!claimed.affected) {
        throw new ConflictException({
          statusCode: 409,
          code: 'PAY_UNDO_UNAVAILABLE',
          message: 'Không thể hoàn tác (trạng thái phiếu lương đã đổi)',
        });
      }
      removedReceiptFilename = history.receiptFilename ?? null;
      undoneHistoryId = history.id;
      restoredStatus = prev;
      await manager.getRepository(EmployeePaymentHistory).remove(history);
    });

    // Xoá tệp biên lai mồ côi SAU khi commit (best-effort; không chặn luồng).
    if (removedReceiptFilename && isSafeReceiptFilename(removedReceiptFilename)) {
      await unlink(resolve(join(RECEIPT_DIR, removedReceiptFilename))).catch(
        () => undefined,
      );
    }

    await this.logActivity(null, {
      storeId: store.id,
      actorAccountId: actorAccountId ?? null,
      subjectEmployeeProfileId: salary.employeeProfileId,
      action: ACTIVITY_ACTIONS.PAYSLIP_PAY_UNDONE,
      resourceType: 'payslip',
      resourceId: salary.id,
      params: { month: this.activityMonth(salary.month) },
      idempotencyKey: `${ACTIVITY_ACTIONS.PAYSLIP_PAY_UNDONE}:${undoneHistoryId}`,
    });

    return {
      message: 'Đã hoàn tác thanh toán lương',
      paymentStatus: restoredStatus,
    };
  }

  /**
   * E4: đính ảnh biên lai vào một bản ghi thanh toán. Giữ trong bộ nhớ, nhận ra
   * đúng là ảnh (magic bytes) + bỏ metadata (EXIF/GPS) trước khi ghi ra
   * ./uploads-private. Thay ảnh cũ thì xoá tệp cũ best-effort sau khi lưu.
   */
  async attachPaymentReceipt(
    this: StoresService,
    historyId: string,
    buffer: Buffer,
  ) {
    const history = await this.employeePaymentHistoryRepository.findOne({
      where: { id: historyId },
    });
    if (!history)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');

    const extension = detectImageExtension(buffer);
    if (!extension) throw receiptImageInvalid();
    let clean: Buffer;
    try {
      clean = stripImageMetadata(buffer, extension);
    } catch {
      throw receiptImageCorrupt();
    }

    const fileName = `${randomUUID()}${extension}`;
    await mkdir(RECEIPT_DIR, { recursive: true });
    await writeFile(join(RECEIPT_DIR, fileName), clean);

    const previous = history.receiptFilename;
    history.receiptFilename = fileName;
    try {
      await this.employeePaymentHistoryRepository.save(history);
    } catch (error) {
      await unlink(join(RECEIPT_DIR, fileName)).catch(() => undefined);
      throw error;
    }
    if (previous && isSafeReceiptFilename(previous)) {
      await unlink(resolve(join(RECEIPT_DIR, previous))).catch(() => undefined);
    }
    return { hasReceipt: true, receiptUrl: receiptUrl(history.id) };
  }

  /** E5: đường dẫn tệp biên lai để phục vụ (có chặn path traversal). */
  async resolvePaymentReceipt(
    this: StoresService,
    historyId: string,
  ): Promise<{ absolutePath: string; contentType: string }> {
    const history = await this.employeePaymentHistoryRepository.findOne({
      where: { id: historyId },
      select: ['id', 'receiptFilename'],
    });
    if (
      !history ||
      !history.receiptFilename ||
      !isSafeReceiptFilename(history.receiptFilename)
    ) {
      throw new NotFoundException('Không tìm thấy biên lai');
    }
    const baseDir = resolve(RECEIPT_DIR);
    const absolutePath = resolve(join(baseDir, history.receiptFilename));
    if (
      !isAbsolute(absolutePath) ||
      (absolutePath !== baseDir && !absolutePath.startsWith(baseDir + '/'))
    ) {
      throw new NotFoundException('Không tìm thấy biên lai');
    }
    try {
      await access(absolutePath);
    } catch {
      throw new NotFoundException('Không tìm thấy biên lai');
    }
    return {
      absolutePath,
      contentType: receiptContentType(history.receiptFilename),
    };
  }

  /** E6: ghi chú sau thanh toán (rỗng → null). Route riêng, chỉ sửa notes. */
  async updatePaymentHistoryNote(
    this: StoresService,
    historyId: string,
    notes: string,
  ) {
    const history = await this.employeePaymentHistoryRepository.findOne({
      where: { id: historyId },
    });
    if (!history)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');
    const trimmed = typeof notes === 'string' ? notes.trim() : '';
    history.notes = trimmed.length ? trimmed : (null as unknown as string);
    await this.employeePaymentHistoryRepository.save(history);
    return { id: history.id, notes: history.notes };
  }

  // Employee Payment History (Individual)
  async createEmployeePaymentHistory(
    this: StoresService,
    dto: CreateEmployeePaymentHistoryDto,
  ) {
    // The store is the employee's; a different body storeId is refused.
    const storeId = await this.profileStoreId(dto.employeeProfileId);
    if (dto.storeId && dto.storeId !== storeId) {
      throw new BadRequestException('Nhân viên không thuộc cửa hàng này');
    }
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'name'],
    });
    const payment = this.employeePaymentHistoryRepository.create({
      ...pickDefined(dto, [
        'amount',
        'paymentMethod',
        'referenceNumber',
        'paymentAccountId',
        'notes',
      ] as const),
      employeeProfileId: dto.employeeProfileId,
      paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : undefined,
      salaryMonth: new Date(dto.salaryMonth),
      storeId,
      storeName: store?.name,
      paymentAccountInfo: await this.paymentAccountSnapshot(
        storeId,
        dto.paymentAccountId,
      ),
    } as Partial<EmployeePaymentHistory>);
    const saved = await this.employeePaymentHistoryRepository.save(payment);
    // Route chỉ chủ: strip 3 cột nội bộ (A6). Hàng tạo tay nên chúng là null.
    return this.paymentHistoryView(saved, { viewerIsOwner: true });
  }

  async getEmployeePaymentHistories(
    this: StoresService,
    employeeProfileId: string,
  ) {
    const rows = await this.employeePaymentHistoryRepository.find({
      where: { employeeProfileId },
      order: { paymentDate: 'DESC' },
      relations: ['store'],
    });
    // Strip 3 cột nội bộ ở MỌI nơi trả EmployeePaymentHistory (A16). List này
    // không gắn danh tính người xem → coi như không phải chủ: không kèm
    // hasReceipt/receiptUrl (biên lai xem qua màn chi tiết lương).
    return rows.map((row) =>
      this.paymentHistoryView(row, { viewerIsOwner: false }),
    );
  }

  async getEmployeeSalaryHistory(
    this: StoresService,
    profileId: string,
    page = 1,
    limit = 10,
  ) {
    const floor = await this.currentStintFloorOf(profileId);
    const [data, total] =
      await this.employeePaymentHistoryRepository.findAndCount({
        where: {
          employeeProfileId: profileId,
          ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
        },
        order: { paymentDate: 'DESC' },
        relations: ['store'],
        skip: (page - 1) * limit,
        take: limit,
      });
    // Route này app staff gọi được: strip cột nội bộ, KHÔNG lộ hasReceipt/
    // receiptUrl cho người xem không phải chủ (A16).
    return {
      data: data.map((row) =>
        this.paymentHistoryView(row, { viewerIsOwner: false }),
      ),
      total,
      page,
      limit,
    };
  }

  async updateEmployeePaymentHistory(
    this: StoresService,
    id: string,
    data: UpdateEmployeePaymentHistoryDto,
  ) {
    const payment = await this.employeePaymentHistoryRepository.findOne({
      where: { id },
    });
    if (!payment)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');

    // Whitelisted fields only; `id`, the employee and the store never move.
    const { paymentDate, salaryMonth, paymentAccountId } = data ?? {};
    for (const field of [
      'amount',
      'paymentMethod',
      'referenceNumber',
      'notes',
    ] as const) {
      if (data?.[field] !== undefined) {
        (payment as unknown as Record<string, unknown>)[field] = data[field];
      }
    }
    if (paymentDate !== undefined) payment.paymentDate = new Date(paymentDate);
    if (salaryMonth !== undefined) payment.salaryMonth = new Date(salaryMonth);
    if (paymentAccountId !== undefined) {
      payment.paymentAccountInfo = (await this.paymentAccountSnapshot(
        payment.storeId,
        paymentAccountId,
      )) as string;
      payment.paymentAccountId = paymentAccountId;
    }
    const saved = await this.employeePaymentHistoryRepository.save(payment);
    // Route chỉ chủ: strip 3 cột nội bộ (A6).
    return this.paymentHistoryView(saved, { viewerIsOwner: true });
  }

  async deleteEmployeePaymentHistory(this: StoresService, id: string) {
    const payment = await this.employeePaymentHistoryRepository.findOne({
      where: { id },
    });
    if (!payment)
      throw new NotFoundException('Không tìm thấy lịch sử thanh toán');

    // Giữ tên tệp trước khi xoá hàng: sau khi hàng mất thì không còn gì trỏ tới
    // ảnh biên lai (ảnh chụp app ngân hàng của chủ) — không dọn ở đây là tệp
    // nằm lại trên đĩa mãi mãi. Dọn SAU khi xoá hàng, best-effort như hoàn tác.
    const receiptFilename = payment.receiptFilename;
    const removed = await this.employeePaymentHistoryRepository.remove(payment);
    if (receiptFilename && isSafeReceiptFilename(receiptFilename)) {
      await unlink(resolve(join(RECEIPT_DIR, receiptFilename))).catch(
        () => undefined,
      );
    }
    // Route chỉ chủ: strip 3 cột nội bộ (A6) khỏi bản ghi vừa xoá trả về.
    return this.paymentHistoryView(removed, { viewerIsOwner: true });
  }

  // Store Payment Accounts
  async createStorePaymentAccount(
    this: StoresService,
    data: Partial<StorePaymentAccount>,
  ) {
    if (data.isDefault) {
      await this.storePaymentAccountRepository.update(
        { storeId: data.storeId },
        { isDefault: false },
      );
    }
    const account = this.storePaymentAccountRepository.create(data);
    return this.storePaymentAccountRepository.save(account);
  }

  async getStorePaymentAccounts(this: StoresService, storeId: string) {
    const accounts = await this.storePaymentAccountRepository.find({
      where: { storeId, isActive: true },
      order: { isDefault: 'DESC', createdAt: 'ASC' },
    });

    return accounts.map((acc) => ({
      id: acc.id,
      bankName: acc.bankName,
      accountHolderName: acc.accountHolderName,
      accountNumberMasked:
        acc.accountNumber.length > 4
          ? `****${acc.accountNumber.slice(-4)}`
          : acc.accountNumber,
      isDefault: acc.isDefault,
    }));
  }

  async updateStorePaymentAccount(
    this: StoresService,
    id: string,
    data: Partial<StorePaymentAccount>,
  ) {
    const account = await this.storePaymentAccountRepository.findOne({
      where: { id },
    });
    if (!account)
      throw new NotFoundException('Không tìm thấy tài khoản thanh toán');

    if (data.isDefault) {
      await this.storePaymentAccountRepository.update(
        { storeId: account.storeId },
        { isDefault: false },
      );
    }

    Object.assign(account, data);
    return this.storePaymentAccountRepository.save(account);
  }

  async deleteStorePaymentAccount(this: StoresService, id: string) {
    const account = await this.storePaymentAccountRepository.findOne({
      where: { id },
    });
    if (!account)
      throw new NotFoundException('Không tìm thấy tài khoản thanh toán');

    return this.storePaymentAccountRepository.remove(account);
  }

  async payEmployeeSalary(
    this: StoresService,
    salaryId: string,
    data: {
      paymentAccountId: string;
      paymentMethod?: string;
      referenceNumber?: string;
      notes?: string;
    },
    actorAccountId?: string,
  ) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id: salaryId },
      relations: ['employeeProfile', 'monthlyPayroll'],
    });

    if (!salary) {
      throw new NotFoundException('Không tìm thấy phiếu lương');
    }

    if (salary.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException(
        'Phiếu lương này đã được thanh toán trước đó',
      );
    }

    const store = await this.storeRepository.findOne({
      where: { id: salary.monthlyPayroll.storeId },
    });
    if (!store) {
      throw new NotFoundException('Không tìm thấy cửa hàng');
    }

    // 1. Tài khoản ngân hàng phải của chính cửa hàng trả lương: trước đây chỉ
    // tìm theo id, nên tên ngân hàng + 4 số cuối của cửa hàng khác lọt vào
    // lịch sử trả lương.
    const account = await this.storePaymentAccountRepository.findOne({
      where: { id: data.paymentAccountId, storeId: store.id },
    });

    if (!account) {
      throw new NotFoundException(
        'Không tìm thấy tài khoản thanh toán của cửa hàng',
      );
    }

    // 2–3. Đánh dấu đã trả và ghi lịch sử trong một transaction. Câu UPDATE có
    // điều kiện "chưa trả" là chốt: hai lần bấm cùng lúc đều qua được bước
    // kiểm ở trên, nhưng chỉ một lần đổi được trạng thái — lần còn lại dừng
    // trước khi ghi lịch sử (trước đây ghi hai lần trả).
    const paidAt = new Date();
    const paymentHistory = await this.dataSource.transaction(async (manager) => {
      // Khoá hàng phiếu lương FOR UPDATE rồi mới đọc trạng thái tạm ngưng ở một
      // câu riêng: NOT EXISTS lồng trong UPDATE sẽ dùng ảnh chụp cũ, nên một
      // lần tạm ngưng chạy song song có thể lọt. Khoá hàng cũng chốt chống bấm
      // trả hai lần (lần sau chờ, đọc lại thấy đã trả).
      const locked = await manager.getRepository(EmployeeSalary).findOne({
        where: { id: salary.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) {
        throw new NotFoundException('Không tìm thấy phiếu lương');
      }
      if (locked.paymentStatus === PaymentStatus.PAID) {
        throw new BadRequestException(
          'Phiếu lương này đã được thanh toán trước đó',
        );
      }
      const suspension = await manager
        .getRepository(EmployeeSalarySuspension)
        .findOne({
          where: { employeeSalaryId: salary.id, resumedAt: IsNull() },
        });
      if (suspension) {
        throw new ConflictException({
          code: 'SALARY_SUSPENDED',
          message:
            'Phiếu lương đang tạm ngưng thanh toán. Hãy mở lại trước khi trả lương.',
        });
      }
      const claimed = await manager
        .createQueryBuilder()
        .update(EmployeeSalary)
        .set({
          paymentStatus: PaymentStatus.PAID,
          paidAt,
          notes: data.notes || locked.notes,
        })
        .where('id = :id', { id: salary.id })
        .andWhere('payment_status <> :paid', { paid: PaymentStatus.PAID })
        .execute();
      if (!claimed.affected) {
        throw new BadRequestException(
          'Phiếu lương này đã được thanh toán trước đó',
        );
      }
      const history = manager.getRepository(EmployeePaymentHistory).create({
        employeeProfileId: salary.employeeProfileId,
        storeId: store.id,
        storeName: store.name,
        // Số tiền đọc DƯỚI khoá, không phải bản đọc trước đó (phiếu có thể vừa
        // được tính lại ở giữa).
        amount: locked.netSalary,
        salaryMonth: salary.month,
        paymentDate: paidAt,
        paymentMethod: data.paymentMethod || 'Chuyển khoản',
        referenceNumber: data.referenceNumber,
        paymentAccountId: account.id,
        paymentAccountInfo: `${account.bankName} - ****${account.accountNumber.slice(-4)}`,
        notes: data.notes,
        // Ghi trạng thái cũ + phiếu lương để hoàn tác đúng hàng này (A4).
        previousPaymentStatus: locked.paymentStatus,
        employeeSalaryId: salary.id,
      });
      return manager.getRepository(EmployeePaymentHistory).save(history);
    });

    await this.logActivity(null, {
      storeId: store.id,
      actorAccountId: actorAccountId ?? null,
      subjectEmployeeProfileId: salary.employeeProfileId,
      action: ACTIVITY_ACTIONS.PAYSLIP_PAID,
      resourceType: 'payslip',
      resourceId: salary.id,
      params: { month: this.activityMonth(salary.month) },
      // Khoá idempotency theo id HÀNG LỊCH SỬ (mỗi lần trả tạo hàng mới), không
      // theo id phiếu: sau hoàn tác + trả lại, lần trả mới vẫn ghi được một mục
      // nhật ký riêng (trước đây khoá theo phiếu sẽ bị gộp mất).
      idempotencyKey: `${ACTIVITY_ACTIONS.PAYSLIP_PAID}:${paymentHistory.id}`,
    });

    return {
      message: 'Thanh toán lương thành công',
      // Strip 3 cột nội bộ; chủ trả lương → kèm hasReceipt/receiptUrl. Vẫn giữ
      // id / amount / paymentDate cho popup thành công (A6).
      paymentHistory: this.paymentHistoryView(paymentHistory, {
        viewerIsOwner: true,
      }),
    };
  }

  /** View công khai của một lần tạm ngưng (không lộ suspended_by / id). */
  suspensionView(
    this: StoresService,
    suspension: EmployeeSalarySuspension | null,
  ): { reason: string; excludeFromTotal: boolean; suspendedAt: string } | null {
    if (!suspension) return null;
    const at =
      suspension.suspendedAt instanceof Date
        ? suspension.suspendedAt
        : new Date(suspension.suspendedAt);
    return {
      reason: suspension.reason,
      excludeFromTotal: !!suspension.excludeFromTotal,
      suspendedAt: at.toISOString(),
    };
  }

  /** Lần tạm ngưng đang hiệu lực của một phiếu (chưa mở lại, chưa xoá mềm). */
  async loadActiveSuspension(
    this: StoresService,
    salaryId: string,
    manager?: EntityManager,
  ): Promise<EmployeeSalarySuspension | null> {
    const repo = (manager ?? this.dataSource.manager).getRepository(
      EmployeeSalarySuspension,
    );
    return repo.findOne({
      where: { employeeSalaryId: salaryId, resumedAt: IsNull() },
    });
  }

  /** VnMonth của mốc tháng (date column 'YYYY-MM-01' đọc về local-midnight). */
  private vnMonthOfPayslip(this: StoresService, month: Date): VnMonth {
    const d = month instanceof Date ? month : new Date(month);
    const vn = vnMonthFromParts(d.getFullYear(), d.getMonth() + 1);
    if (!vn) throw new BadRequestException('Tháng lương không hợp lệ');
    return vn;
  }

  /**
   * Tạm ngưng thanh toán MỘT phiếu lương. Phiếu đã trả (PAID) không ngưng được
   * (400). Đang ngưng sẵn thì trả lại lần ngưng hiện tại, không thêm hàng thứ
   * hai. Thứ tự khoá KHỚP recompute/rebuild/checkout: khoá tháng (advisory, qua
   * findOrCreateMonthlyPayroll) TRƯỚC, rồi FOR UPDATE hàng phiếu, rồi mới đọc
   * trạng thái tạm ngưng ở câu riêng. Có đổi tổng tháng nên gọi
   * refreshMonthlyPayrollTotals trong cùng transaction.
   */
  async suspendEmployeeSalary(
    this: StoresService,
    salaryId: string,
    data: { reason: string; excludeFromTotal?: boolean },
    actorAccountId?: string,
  ) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id: salaryId },
      relations: ['monthlyPayroll'],
    });
    if (!salary) throw new NotFoundException('Không tìm thấy phiếu lương');
    if (salary.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException(
        'Phiếu lương đã thanh toán, không thể tạm ngưng',
      );
    }
    const storeId = salary.monthlyPayroll.storeId;
    const month = this.vnMonthOfPayslip(salary.month);

    const { suspension, created } = await this.dataSource.transaction(
      async (manager) => {
        const payroll = await this.findOrCreateMonthlyPayroll(
          storeId,
          month,
          manager,
        );
        const locked = await manager.getRepository(EmployeeSalary).findOne({
          where: { id: salaryId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) throw new NotFoundException('Không tìm thấy phiếu lương');
        if (locked.paymentStatus === PaymentStatus.PAID) {
          throw new BadRequestException(
            'Phiếu lương đã thanh toán, không thể tạm ngưng',
          );
        }
        const existing = await manager
          .getRepository(EmployeeSalarySuspension)
          .findOne({ where: { employeeSalaryId: salaryId, resumedAt: IsNull() } });
        if (existing) {
          // Đang ngưng sẵn: trả lại lần hiện tại, không thêm hàng thứ hai.
          return { suspension: existing, created: false };
        }
        const repo = manager.getRepository(EmployeeSalarySuspension);
        const saved = await repo.save(
          repo.create({
            employeeSalaryId: salaryId,
            storeId,
            reason: data.reason,
            excludeFromTotal: !!data.excludeFromTotal,
            suspendedBy: actorAccountId ?? null,
          }),
        );
        await this.refreshMonthlyPayrollTotals(manager, payroll.id);
        return { suspension: saved, created: true };
      },
    );

    if (created) {
      // Sau commit, không đẩy push cho nhân viên; không kèm lý do (nhạy cảm).
      await this.logActivity(null, {
        storeId,
        actorAccountId: actorAccountId ?? null,
        subjectEmployeeProfileId: salary.employeeProfileId,
        action: ACTIVITY_ACTIONS.PAYSLIP_SUSPENDED,
        resourceType: 'payslip',
        resourceId: salary.id,
        params: { month: this.activityMonth(salary.month) },
      });
    }

    return { suspension: this.suspensionView(suspension) };
  }

  /**
   * Mở lại thanh toán một phiếu đang tạm ngưng. Không đang ngưng → trả null.
   * Cùng thứ tự khoá như suspend. Trả về { suspension: null } (sau khi mở lại
   * không còn lần ngưng nào đang hiệu lực).
   */
  async resumeEmployeeSalary(
    this: StoresService,
    salaryId: string,
    actorAccountId?: string,
  ) {
    const salary = await this.employeeSalaryRepository.findOne({
      where: { id: salaryId },
      relations: ['monthlyPayroll'],
    });
    if (!salary) throw new NotFoundException('Không tìm thấy phiếu lương');
    const storeId = salary.monthlyPayroll.storeId;
    const month = this.vnMonthOfPayslip(salary.month);

    const resumed = await this.dataSource.transaction(async (manager) => {
      const payroll = await this.findOrCreateMonthlyPayroll(
        storeId,
        month,
        manager,
      );
      const locked = await manager.getRepository(EmployeeSalary).findOne({
        where: { id: salaryId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('Không tìm thấy phiếu lương');
      const existing = await manager
        .getRepository(EmployeeSalarySuspension)
        .findOne({ where: { employeeSalaryId: salaryId, resumedAt: IsNull() } });
      if (!existing) return false;
      existing.resumedAt = new Date();
      existing.resumedBy = actorAccountId ?? null;
      await manager.getRepository(EmployeeSalarySuspension).save(existing);
      await this.refreshMonthlyPayrollTotals(manager, payroll.id);
      return true;
    });

    if (resumed) {
      await this.logActivity(null, {
        storeId,
        actorAccountId: actorAccountId ?? null,
        subjectEmployeeProfileId: salary.employeeProfileId,
        action: ACTIVITY_ACTIONS.PAYSLIP_RESUMED,
        resourceType: 'payslip',
        resourceId: salary.id,
        params: { month: this.activityMonth(salary.month) },
      });
    }

    return { suspension: null };
  }

  async getEmployeeSalaryDetailByMonth(
    this: StoresService,
    employeeProfileId: string,
    monthStr: string,
    /** Account của người xem: chỉ chủ cửa hàng mới thấy `suspension`. */
    viewerAccountId?: string,
  ) {
    const parsedMonth = parseVnMonthInput(monthStr);
    if (!parsedMonth) throw new BadRequestException('Tháng không hợp lệ');
    const monthStart = toMonthMarker(parsedMonth);

    // Người đã nghỉ vẫn có phiếu cần xem / trả (quyền đã kiểm ở controller).
    const profile = await this.findProfileIncludingRemoved(employeeProfileId, [
      'account',
      'storeRole',
      'employeeType',
      'contracts',
      'workShift',
    ]);

    if (!profile) {
      throw new NotFoundException('Không tìm thấy hồ sơ nhân viên');
    }

    // 1. Lấy phiếu lương của tháng yêu cầu
    const salaryRecord = await this.employeeSalaryRepository.findOne({
      where: { employeeProfileId, month: monthStart },
      relations: ['monthlyPayroll'],
    });

    if (!salaryRecord) {
      throw new NotFoundException(
        `Không tìm thấy phiếu lương cho tháng ${monthStart.getMonth() + 1}/${monthStart.getFullYear()}`,
      );
    }

    // 2. Lấy hợp đồng đang hiệu lực (chỉ trong đợt làm việc hiện tại)
    const floor = stintFloor(profile.joinedAt);
    const activeContract = currentStintContracts(profile.contracts, floor).find(
      (c) => c.isActive,
    );

    // Tính số ngày còn lại của hợp đồng
    let daysRemaining: number | null = null;
    const now = new Date();
    if (activeContract?.endDate) {
      const end = new Date(activeContract.endDate);
      const diffTime = end.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    // 3. Lấy lịch sử thanh toán (Mới tạo ở bước trước)
    const paymentHistory = await this.employeePaymentHistoryRepository.find({
      where: {
        employeeProfileId,
        ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
      },
      order: { paymentDate: 'DESC' },
    });

    // Format trạng thái
    const monthLabel = monthStart.getMonth() + 1;
    let payrollStatusText = `${salaryRecord.paymentStatus} tháng ${monthLabel}`;
    if (salaryRecord.paymentStatus === PaymentStatus.PENDING) {
      payrollStatusText = `Chưa chi trả lương tháng ${monthLabel}`;
    }

    // Quyền chủ xác định tường minh từ account người xem (không suy từ guard).
    // Chỉ khi có người xem mới tra cửa hàng (giữ nguyên hành vi cũ: nhân viên
    // tự xem không chạm storeRepository).
    let viewerIsOwner = false;
    let store: {
      id: string;
      name: string;
      ownerAccountId: string;
    } | null = null;
    if (viewerAccountId) {
      store = await this.storeRepository.findOne({
        where: { id: profile.storeId },
        select: ['id', 'name', 'ownerAccountId'],
      });
      viewerIsOwner = !!store && store.ownerAccountId === viewerAccountId;
    }

    // 3b. Lịch sử ứng lương ĐÃ DUYỆT (cùng đợt làm việc với paymentHistory) để
    // app chủ trộn chung dòng thời gian. Là phần mở rộng CHỈ cho chủ (giống
    // hasReceipt/suspension): nhân viên tự xem dùng route salary-history riêng,
    // không nhận field này — nên nhánh ứng lương chỉ chạy cho chủ.
    let advanceHistory: {
      id: string;
      amount: number;
      salaryMonth: Date | null;
      approvedAt: Date | null;
      storeName: string | null;
    }[] = [];
    if (viewerIsOwner) {
      const approvedAdvances = await this.salaryAdvanceRequestRepository.find({
        where: {
          employeeProfileId,
          status: AdvanceRequestStatus.APPROVED,
          ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
        },
        relations: ['employeeSalary'],
        order: { reviewedAt: 'DESC' },
      });
      advanceHistory = approvedAdvances.map((a) => ({
        id: a.id,
        amount: Number(a.approvedAmount ?? a.requestedAmount),
        salaryMonth: a.employeeSalary?.month ?? null,
        approvedAt: a.reviewedAt ?? null,
        storeName: store?.name ?? null,
      }));
    }

    // Lý do tạm ngưng là dữ liệu nhạy cảm: chỉ gắn `suspension` cho chủ.
    const suspension = viewerIsOwner
      ? this.suspensionView(await this.loadActiveSuspension(salaryRecord.id))
      : undefined;

    return {
      employeeInfo: {
        fullName: profile.account?.fullName,
        avatar: profile.account?.avatar,
        employeeCode: profile.id.split('-')[0], // Lấy chuỗi đầu tiên của UUID
      },
      jobDetails: {
        roleStore: profile.storeRole?.name,
        typeStore: profile.employeeType?.name,
        shiftName: profile.workShift?.shiftName, // <--- Thêm Tên ca
        joinedAt: profile.joinedAt,
      },
      payrollStatus: payrollStatusText,
      daysRemaining: daysRemaining,
      currentSalary: {
        value: activeContract?.salaryAmount || 0,
        method: activeContract?.paymentType,
      },
      // Đổ toàn bộ dữ liệu từ EmployeeSalary
      ...salaryRecord,
      // A row the store's template removed is not paid / taken: its stored
      // figures (the contract's allowances, the owner's other deductions)
      // are not listed as if they were.
      ...this.removedPayslipFigures(salaryRecord),
      // Lịch sử thanh toán: strip cột nội bộ; chỉ chủ nhận hasReceipt/receiptUrl.
      paymentHistory: paymentHistory.map((row) =>
        this.paymentHistoryView(row, { viewerIsOwner }),
      ),
      // Lịch sử ứng lương đã duyệt (để FE trộn dòng thời gian).
      advanceHistory,
      // Chỉ chủ: chi tiết lần tạm ngưng (null nếu không có). Nhân viên không có.
      ...(viewerIsOwner ? { suspension } : {}),
    };
  }

  async getEmployeeSalaryOverview(
    this: StoresService,
    employeeProfileId: string,
  ) {
    // Người đã nghỉ vẫn có phiếu cần xem / trả (quyền đã kiểm ở controller).
    const profile = await this.findProfileIncludingRemoved(employeeProfileId, [
      'account',
      'storeRole',
      'employeeType',
      'contracts',
    ]);

    if (!profile) {
      throw new NotFoundException('Không tìm thấy hồ sơ nhân viên');
    }

    // Xác định ngày bắt đầu của tháng hiện tại (tháng Việt Nam)
    const now = new Date();
    const currentMonthStart = toMonthMarker(vnMonthOf(now));

    // 1. Tìm hợp đồng đang hiệu lực (chỉ trong đợt làm việc hiện tại)
    const floor = stintFloor(profile.joinedAt);
    const activeContract = currentStintContracts(profile.contracts, floor).find(
      (c) => c.isActive,
    );

    // 2. Lấy trạng thái trả lương tháng hiện tại
    const currentSalary = await this.employeeSalaryRepository.findOne({
      where: {
        employeeProfileId: profile.id,
        month: currentMonthStart,
      },
    });

    // 3. Lấy lịch sử điều chỉnh lương (đợt làm việc hiện tại)
    const adjustmentHistory = await this.salaryAdjustmentRepository.find({
      where: {
        employeeProfileId: profile.id,
        ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
      },
      relations: ['createdBy'],
      order: { effectiveMonth: 'DESC', createdAt: 'DESC' },
    });

    // Tính số ngày còn lại của hợp đồng
    let daysRemaining: number | null = null;
    if (activeContract?.endDate) {
      const end = new Date(activeContract.endDate);
      const diffTime = end.getTime() - now.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    // Format trạng thái trả lương
    let payrollStatusText = 'Chưa tạo phiếu lương';
    if (currentSalary) {
      const monthLabel = currentMonthStart.getMonth() + 1;
      payrollStatusText = `${currentSalary.paymentStatus} tháng ${monthLabel}`;
      if (currentSalary.paymentStatus === PaymentStatus.PENDING) {
        payrollStatusText = `Chưa chi trả lương tháng ${monthLabel}`;
      }
    }

    return {
      id: profile.id,
      employeeInfo: {
        fullName: profile.account?.fullName,
        avatar: profile.account?.avatar,
        employeeCode: profile.id.split('-')[0],
      },
      jobDetails: {
        roleStore: profile.storeRole?.name,
        typeStore: profile.employeeType?.name,
        joinedAt: profile.joinedAt,
      },
      contractDetails: {
        id: activeContract?.id,
        expiryDate: activeContract?.endDate,
        daysRemaining: daysRemaining,
        currentSalary: {
          value: activeContract?.salaryAmount || 0,
          method: activeContract?.paymentType,
        },
        allowances: activeContract?.allowances || {},
      },
      payrollStatus: payrollStatusText,
      salaryAdjustments: {
        latest: adjustmentHistory[0] || null,
        history: adjustmentHistory,
      },
    };
  }

  async updateEmployeeSalaryStructure(
    this: StoresService,
    employeeProfileId: string,
    data: { salaryAmount?: number; allowances?: Record<string, number> },
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: employeeProfileId },
      relations: ['contracts'],
    });

    if (!profile) {
      throw new NotFoundException('Không tìm thấy hồ sơ nhân viên');
    }

    const activeContract = profile.contracts?.find((c) => c.isActive);
    if (!activeContract) {
      throw new BadRequestException(
        'Nhân viên không có hợp đồng lao động đang hoạt động',
      );
    }

    const updateData: any = {};
    if (data.salaryAmount !== undefined) {
      updateData.salaryAmount = data.salaryAmount;
    }
    if (data.allowances !== undefined) {
      updateData.allowances = data.allowances;
    }

    await this.contractRepository.update(activeContract.id, updateData);

    // Nếu cập nhật trong tháng này, cần kiểm tra và cập nhật phiếu lương tháng này nếu đã tạo
    const currentMonth = toMonthMarker(vnMonthOf());

    const currentSalary = await this.employeeSalaryRepository.findOne({
      where: { employeeProfileId, month: currentMonth },
    });

    if (currentSalary) {
      const salaryUpdate: any = {};
      if (data.salaryAmount !== undefined)
        salaryUpdate.baseSalary = data.salaryAmount;
      if (data.allowances !== undefined)
        salaryUpdate.allowances = data.allowances;

      await this.employeeSalaryRepository.update(
        currentSalary.id,
        salaryUpdate,
      );
    }

    return { message: 'Cập nhật bảng lương thành công' };
  }

  async getEmployeesSalaryOverview(this: StoresService, storeId: string) {
    const profiles = await this.profileRepository.find({
      where: { storeId },
      relations: ['account', 'storeRole', 'employeeType', 'contracts'],
      order: { joinedAt: 'DESC' },
    });

    // Xác định ngày bắt đầu của tháng hiện tại (tháng Việt Nam)
    const currentMonthStart = toMonthMarker(vnMonthOf());

    return Promise.all(
      profiles.map(async (profile) => {
        // 1. Tìm hợp đồng đang hiệu lực (chỉ trong đợt làm việc hiện tại)
        const floor = stintFloor(profile.joinedAt);
        const activeContract = currentStintContracts(
          profile.contracts,
          floor,
        ).find((c) => c.isActive);

        // 2. Lấy trạng thái trả lương tháng hiện tại
        const currentSalary = await this.employeeSalaryRepository.findOne({
          where: {
            employeeProfileId: profile.id,
            month: currentMonthStart,
          },
        });

        // 3. Lấy lịch sử điều chỉnh lương (đợt làm việc hiện tại)
        const adjustmentHistory = await this.salaryAdjustmentRepository.find({
          where: {
            employeeProfileId: profile.id,
            ...(floor ? { createdAt: MoreThanOrEqual(floor) } : {}),
          },
          relations: ['createdBy'],
          order: { effectiveMonth: 'DESC', createdAt: 'DESC' },
        });

        return {
          id: profile.id,
          employeeInfo: {
            fullName: profile.account?.fullName,
            avatar: profile.account?.avatar,
            employeeCode: profile.id.split('-')[0],
          },
          jobDetails: {
            roleStore: profile.storeRole?.name,
            typeStore: profile.employeeType?.name,
            joinedAt: profile.joinedAt,
          },
          contractDetails: {
            expiryDate: activeContract?.endDate,
            currentSalary: {
              value: activeContract?.salaryAmount || 0,
              method: activeContract?.paymentType,
            },
          },
          payrollStatus: currentSalary?.paymentStatus || 'Chưa tạo phiếu',
          salaryAdjustments: {
            latest: adjustmentHistory[0] || null,
            history: adjustmentHistory,
          },
        };
      }),
    );
  }

  /**
   * Recomputes one employee's payslip for the Vietnam month of `workDate`
   * after an attendance change without a check-out (a shift marked ABSENT at
   * its end). Same lock, composer and single writer as recalculation and
   * check-out: never deletes a payslip, APPROVED/PAID payslips stay as they
   * are, advances are re-derived under the row lock. Idempotent.
   */
  async recomputeEmployeePayslipForWorkDate(
    this: StoresService,
    input: {
      employeeProfileId: string;
      storeId: string;
      workDate: string;
    },
  ): Promise<'protected' | 'updated' | 'inserted' | 'skipped'> {
    const month = vnMonthOfDateString(input.workDate);
    if (!month) return 'skipped';
    const employee = await this.profileRepository.findOne({
      where: { id: input.employeeProfileId, storeId: input.storeId },
      relations: ['contracts'],
    });
    // Same population as a store recalculation: rostered staff only.
    if (
      !employee ||
      !isShiftEligibleEmploymentStatus(employee.employmentStatus)
    ) {
      return 'skipped';
    }
    let changes: PayrollAdjustmentChange[] = [];
    const outcome = await this.dataSource.transaction(async (manager) => {
      const payroll = await this.findOrCreateMonthlyPayroll(
        input.storeId,
        month,
        manager,
      );
      const existing = await this.lockEmployeePayslip(
        manager,
        employee.id,
        month,
      );
      const contract = employee.contracts?.find((c) => c.isActive) ?? null;
      let payslip: PayslipComputation | null = null;
      let lines: PayslipAdjustmentLine[] = [];
      if (contract && !(existing && this.isProtectedPayslip(existing))) {
        const { rate } = await this.resolveRateForMonth(
          employee.id,
          contract,
          month,
          manager,
        );
        const rules = await this.loadPayrollRulesForMonth(input.storeId, month, manager);
        const standardWorkingDays = await this.getStandardWorkingDays(
          input.storeId,
          month,
          manager,
        );
        let composedRules: StorePayrollRule[] = [];
        let composedFacts: MonthlyAttendanceFacts | null = null;
        ({ payslip, rules: composedRules, facts: composedFacts } = await this.computeEmployeePayslip({
          manager,
          employeeProfileId: employee.id,
          storeId: input.storeId,
          month,
          contract,
          rate,
          rules,
          standardWorkingDays,
          existingSalaryId: existing?.id ?? null,
          otherDeductions: existing?.otherDeductions,
          now: new Date(),
          stint: employee,
        }));
        lines = effectiveAdjustmentLines(
          computeRuleAdjustmentBreakdown(composedRules, composedFacts, payslip.earnedBaseSalary),
          payslip,
        );
      }
      const outcome = await this.upsertEmployeePayslip(manager, {
        employeeProfileId: employee.id,
        month,
        monthlyPayrollId: payroll.id,
        payslip,
        allowances: contract?.allowances ?? null,
        existing,
      });
      await this.refreshMonthlyPayrollTotals(manager, payroll.id);
      // Khoản thưởng / vi phạm vừa đổi (nghỉ không phép vừa đánh dấu, đi muộn
      // lúc chấm công vào, chủ vừa ghi nhận…): báo ngay sau khi commit.
      changes = payslip
        ? await this.recordAdjustmentSnapshot(manager, employee.id, month, lines)
        : [];
      return outcome;
    });
    await this.notifyAdjustmentChanges({
      employeeProfileId: employee.id,
      storeId: input.storeId,
      month,
      workDate: input.workDate,
      changes,
    });
    // Ca vừa bị đánh dấu nghỉ không phép: bảng tổng hợp của màn nhân viên
    // cũng phải đổi ngay (không đợi lần chấm công ra kế tiếp).
    await this.refreshEmployeeMonthlySummary(employee.id, month).catch((error) =>
      this.logger.error(
        `[MonthlySummary] refresh after recompute failed for ${employee.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
    return outcome;
  }

  /**
   * Chấm công vào: tính lại phiếu lương tháng của ca ngay (đi muộn bị trừ và
   * báo ngay, không đợi chấm công ra).
   */
  async recomputePayslipOfAssignment(
    this: StoresService,
    assignmentId: string,
  ): Promise<void> {
    const assignment = await this.shiftAssignmentRepository.findOne({
      where: { id: assignmentId },
      relations: ['shiftSlot', 'shiftSlot.cycle'],
    });
    const storeId = assignment?.shiftSlot?.cycle?.storeId;
    const workDate =
      typeof assignment?.shiftSlot?.workDate === 'string'
        ? assignment.shiftSlot.workDate.slice(0, 10)
        : null;
    if (!assignment?.employeeId || !storeId || !workDate) {
      await this.refreshMonthlySummaryOfAssignment(assignmentId);
      return;
    }
    const outcome = await this.recomputeEmployeePayslipForWorkDate({
      employeeProfileId: assignment.employeeId,
      storeId,
      workDate,
    });
    // Không tính phiếu (vd. hồ sơ không còn trong danh sách xếp ca): bảng tổng
    // hợp của màn nhân viên vẫn phải đổi như trước khi có bước này.
    if (outcome === 'skipped') await this.refreshMonthlySummaryOfAssignment(assignmentId);
  }

  /** Bảng tổng hợp tháng của người làm lượt ca này (tháng của ngày làm). */
  async refreshMonthlySummaryOfAssignment(
    this: StoresService,
    assignmentId: string,
  ): Promise<void> {
    const assignment = await this.shiftAssignmentRepository.findOne({
      where: { id: assignmentId },
      relations: ['shiftSlot'],
    });
    if (!assignment?.employeeId) return;
    const workDate =
      typeof assignment.shiftSlot?.workDate === 'string'
        ? assignment.shiftSlot.workDate.slice(0, 10)
        : null;
    await this.refreshEmployeeMonthlySummary(
      assignment.employeeId,
      vnMonthOfDateString(workDate) ?? vnMonthOf(new Date()),
    );
  }

  /**
   * Prices a completed shift's work date and the employee's month payslip,
   * then refreshes the employee's monthly summary.
   *
   * With `options.manager` it only prices, inside the caller's transaction
   * (which must already hold the month lock), so a worked-time recompute
   * updates minutes, per-shift pay and payslip atomically. It then touches no
   * other connection: the caller refreshes the summary after commit with a
   * plain call.
   */
  async processCheckoutPayroll(
    this: StoresService,
    assignmentId: string,
    options: { manager?: EntityManager } = {},
  ): Promise<void> {
    const outer = options.manager;
    const assignment = await (
      outer
        ? outer.getRepository(ShiftAssignment)
        : this.shiftAssignmentRepository
    ).findOne({
      where: { id: assignmentId },
      relations: [
        'shiftSlot',
        'shiftSlot.cycle',
        // Giờ của ca mẫu: cửa sổ ca cho đơn giá theo khung giờ.
        'shiftSlot.workShift',
        'employee',
        'employee.contracts',
      ],
    });

    if (
      !assignment ||
      assignment.status !== ShiftAssignmentStatus.COMPLETED ||
      !assignment.checkOutTime
    ) {
      this.logger.warn(
        `[CheckoutPayroll] Skipping incomplete assignment ${assignmentId}`,
      );
      return;
    }

    const storeId = assignment.shiftSlot?.cycle?.storeId;
    if (!storeId) {
      this.logger.warn(
        `[CheckoutPayroll] Assignment ${assignmentId} has no store`,
      );
      return;
    }

    const checkoutTime = new Date(assignment.checkOutTime);
    const workDate =
      typeof assignment.shiftSlot?.workDate === 'string'
        ? assignment.shiftSlot.workDate.slice(0, 10)
        : null;
    // The payslip month is the Vietnam month of the shift's work date, the
    // same window the attendance query uses. An overnight shift on the 31st
    // that checks out on the 1st belongs to the month it started in.
    const month = vnMonthOfDateString(workDate) ?? vnMonthOf(checkoutTime);
    const activeContract =
      assignment.employee?.contracts?.find((contract) => contract.isActive) ??
      null;

    // The payslip and its inputs (rate, rules, working days, attendance) are
    // read by `composeCheckoutPayslip`. With a contract that runs inside the
    // payslip transaction, after the per-(store, month) advisory lock taken by
    // findOrCreateMonthlyPayroll, so a stale checkout job cannot overwrite a
    // payslip written by a newer one or by a recalculation.
    const composeCheckoutPayslip = async (manager?: EntityManager) => {
      const standardWorkingDays = await this.getStandardWorkingDays(
        storeId,
        month,
        manager,
      );
      const rate = activeContract
        ? (
            await this.resolveRateForMonth(
              assignment.employeeId,
              activeContract,
              month,
              manager,
            )
          ).rate
        : 0;
      const payrollRules = activeContract
        ? await this.loadPayrollRulesForMonth(storeId, month, manager)
        : [];
      // Read-only: facts and the month's payslip from the shared composer.
      const composed = await this.computeEmployeePayslip({
        manager,
        employeeProfileId: assignment.employeeId,
        storeId,
        month,
        contract: activeContract,
        rate,
        rules: payrollRules,
        standardWorkingDays,
        now: new Date(),
        stint: assignment.employee ?? undefined,
      });
      return { ...composed, rate, standardWorkingDays };
    };

    let facts: MonthlyAttendanceFacts;
    let payslip: PayslipComputation;
    let monthAssignments: PayrollAssignmentFact[];
    let currentStintEarned: number | null | undefined;
    let checkoutChanges: PayrollAdjustmentChange[] = [];
    // Nothing to price without a contract; the summary is the caller's.
    if (outer && !activeContract) return;
    if (!activeContract) {
      ({
        facts,
        payslip,
        assignments: monthAssignments,
        currentStintEarned,
      } = await composeCheckoutPayslip());
    } else {
      // Same writer and lock as generation/recalculation, so a checkout job
      // and a recalculation for the same store and month serialize.
      ({
        facts,
        payslip,
        assignments: monthAssignments,
        currentStintEarned,
      } = await (async () => {
        const priceInTransaction = async (manager: EntityManager) => {
          const payroll = await this.findOrCreateMonthlyPayroll(
            storeId,
            month,
            manager,
          );
          const composed = await composeCheckoutPayslip(manager);
          const { assignments, rate, standardWorkingDays } = composed;

          // Per-shift display figures for every completed shift on this work
          // date. A monthly salary is paid per distinct day, so only the day's
          // owner shift carries the day rate. Recomputing the whole day makes
          // the result independent of the order checkout jobs run in, and
          // idempotent.
          const owners = pickDayOwnerAssignmentIds(assignments);
          const loadedIds = new Set(assignments.map((a) => a.id));
          const targets: PayrollAssignmentFact[] = assignments.filter(
            (a) =>
              a.status === ShiftAssignmentStatus.COMPLETED &&
              workDate !== null &&
              a.workDate === workDate,
          );
          // A shift of a previous stint (before a same-month rehire) keeps the
          // figure priced with its own contract; the new contract never
          // reprices it (see computeStintSplitEarnedBase).
          const stintStart = stintStartVnDate(assignment.employee?.joinedAt);
          if (stintStart && workDate !== null && workDate < stintStart) {
            targets.length = 0;
          } else if (!loadedIds.has(assignment.id)) {
            const window = effectiveWindowOf(assignment);
            targets.push({
              id: assignment.id,
              workDate: workDate ?? '',
              workShiftId: assignment.shiftSlot?.workShiftId ?? null,
              status: assignment.status,
              checkInTime: assignment.checkInTime ?? null,
              checkOutTime: assignment.checkOutTime ?? null,
              windowStart: window.start,
              windowEnd: window.end,
              workedMinutes: assignment.workedMinutes,
              shiftEarnings: assignment.shiftEarnings,
            });
          }

          // Đơn giá theo ca / vị trí / khung giờ: số lưu của ca dùng đúng đơn
          // giá phiếu lương dùng cho ca đó.
          const wage = await this.loadWagePricing(
            storeId,
            assignment.employeeId,
            activeContract.paymentType,
            manager,
          );
          for (const target of targets) {
            const shiftRate = wage
              ? wageRateForShift({
                  rules: wage.rules,
                  unit: wage.unit,
                  fallbackRate: rate,
                  shift: {
                    workShiftId: target.workShiftId ?? null,
                    roleId: wage.roleId,
                    ...wageIntervalOf(target),
                  },
                })
              : rate;
            // Shared with the shift-estimate path. A null result means no rule
            // covers this payment type; the stored figure is then left
            // untouched.
            const shiftEarnings = calculateShiftEarnings({
              paymentType: activeContract.paymentType,
              baseSalary: shiftRate,
              hours: Number(target.workedMinutes || 0) / 60,
              referenceDate: workDate
                ? vnMiddayInstant(workDate)
                : checkoutTime,
              workingDaysInMonth: standardWorkingDays,
              countsAsWorkedDay:
                owners.has(target.id) || !loadedIds.has(target.id),
            });
            const previous =
              target.shiftEarnings == null
                ? null
                : Number(target.shiftEarnings);
            if (shiftEarnings != null && previous !== shiftEarnings) {
              await manager.getRepository(ShiftAssignment).update(target.id, {
                shiftEarnings,
              });
            }
          }

          await this.upsertEmployeePayslip(manager, {
            employeeProfileId: assignment.employeeId,
            month,
            monthlyPayrollId: payroll.id,
            payslip: composed.payslip,
            allowances: activeContract.allowances ?? null,
          });
          await this.refreshMonthlyPayrollTotals(manager, payroll.id);
          // Trong transaction của người gọi (outer) thì không ghi ảnh chụp: thông
          // báo chỉ gửi được sau commit, lần tính kế tiếp sẽ báo phần chênh.
          if (!outer) {
            checkoutChanges = await this.recordAdjustmentSnapshot(
              manager,
              assignment.employeeId,
              month,
              effectiveAdjustmentLines(
                computeRuleAdjustmentBreakdown(
                  composed.rules,
                  composed.facts,
                  composed.payslip.earnedBaseSalary,
                ),
                composed.payslip,
              ),
            );
          }
          return composed;
        };
        return outer
          ? priceInTransaction(outer)
          : this.dataSource.transaction(priceInTransaction);
      })());
    }
    if (outer) return;

    // Tăng ca / ca đêm / về sớm / quên chấm công… của ca vừa kết thúc.
    await this.notifyAdjustmentChanges({
      employeeProfileId: assignment.employeeId,
      storeId,
      month,
      workDate,
      changes: checkoutChanges,
    });

    await this.writeEmployeeMonthlySummary({
      employeeProfileId: assignment.employeeId,
      joinedAt: assignment.employee?.joinedAt ?? null,
      month,
      facts,
      monthAssignments,
      earnedBaseSalary: payslip.earnedBaseSalary,
      currentStintEarned,
      activeContract,
    });
  }

  /**
   * Bảng tổng hợp tháng của danh sách nhân viên (ca / đi trễ / về sớm / nghỉ
   * không phép / lương tạm tính) tính lại từ chấm công hiện tại, không đụng
   * phiếu lương. Trước đây chỉ job sau chấm công RA ghi bảng này, nên ngay
   * sau chấm công VÀO hay khi ca bị đánh dấu nghỉ không phép, màn nhân viên
   * của chủ vẫn hiện số cũ.
   */
  async refreshEmployeeMonthlySummary(
    this: StoresService,
    employeeProfileId: string,
    month?: VnMonth | null,
  ): Promise<void> {
    const employee = await this.profileRepository.findOne({
      where: { id: employeeProfileId },
      relations: ['contracts'],
    });
    if (!employee?.storeId) return;
    const targetMonth = month ?? vnMonthOf(new Date());
    const activeContract =
      employee.contracts?.find((contract) => contract.isActive) ?? null;
    const standardWorkingDays = await this.getStandardWorkingDays(
      employee.storeId,
      targetMonth,
    );
    const rate = activeContract
      ? (await this.resolveRateForMonth(employee.id, activeContract, targetMonth))
          .rate
      : 0;
    const rules = activeContract
      ? await this.loadPayrollRulesForMonth(employee.storeId, targetMonth)
      : [];
    const composed = await this.computeEmployeePayslip({
      employeeProfileId: employee.id,
      storeId: employee.storeId,
      month: targetMonth,
      contract: activeContract,
      rate,
      rules,
      standardWorkingDays,
      now: new Date(),
      stint: employee,
    });
    await this.writeEmployeeMonthlySummary({
      employeeProfileId: employee.id,
      joinedAt: employee.joinedAt ?? null,
      month: targetMonth,
      facts: composed.facts,
      monthAssignments: composed.assignments,
      earnedBaseSalary: composed.payslip.earnedBaseSalary,
      currentStintEarned: composed.currentStintEarned,
      activeContract,
    });
  }

  private async writeEmployeeMonthlySummary(
    this: StoresService,
    p: {
      employeeProfileId: string;
      joinedAt: Date | null;
      month: VnMonth;
      facts: MonthlyAttendanceFacts;
      monthAssignments: PayrollAssignmentFact[];
      earnedBaseSalary: number;
      currentStintEarned: number | null | undefined;
      activeContract: EmployeeContract | null;
    },
  ): Promise<void> {
    const { facts, monthAssignments, month, activeContract } = p;

    // The payslip above keeps every assignment of the month, so a same-month
    // rehire is paid for both stints, each at its own contract's pricing. The display summary below covers only
    // the current stint (from the VN date of `joinedAt`). Known edge: a shift
    // worked earlier on the rehire day itself is counted in the new stint.
    const since = stintStartVnDate(p.joinedAt);
    const stintFacts = since
      ? summarizeMonthlyAttendance(
          monthAssignments.filter(
            (a) => String(a.workDate).slice(0, 10) >= since,
          ),
          vnDateString(),
        )
      : facts;

    const cumulativeQuery = this.shiftAssignmentRepository
      .createQueryBuilder('assignment')
      .select('COUNT(assignment.id)', 'completedShifts')
      .addSelect('COALESCE(SUM(assignment.workedMinutes), 0)', 'workedMinutes')
      .where('assignment.employeeId = :employeeId', {
        employeeId: p.employeeProfileId,
      })
      .andWhere('assignment.status = :status', {
        status: ShiftAssignmentStatus.COMPLETED,
      });
    if (since) {
      cumulativeQuery.innerJoin(
        'assignment.shiftSlot',
        'slot',
        'slot.workDate >= :since',
        { since },
      );
    }
    const cumulative = await cumulativeQuery.getRawOne<{
      completedShifts: string;
      workedMinutes: string;
    }>();

    const onTimeArrivalsCount = Math.max(
      0,
      stintFacts.completedShifts - stintFacts.lateCount,
    );
    const performanceScore = stintFacts.completedShifts
      ? Math.round((onTimeArrivalsCount / stintFacts.completedShifts) * 100)
      : 0;
    await this.monthlySummaryRepository.upsert(
      {
        employeeProfileId: p.employeeProfileId,
        month: toMonthMarker(month),
        totalShifts: stintFacts.totalAssignedShifts,
        completedShifts: stintFacts.completedShifts,
        monthlyWorkHours: stintFacts.workingHours,
        lateArrivalsCount: stintFacts.lateCount,
        onTimeArrivalsCount,
        earlyDeparturesCount: stintFacts.earlyCount,
        unauthorizedLeavesCount: stintFacts.absentCount,
        // After a same-month rehire the payslip pays both stints, but the
        // employee list shows what the current stint earned.
        estimatedSalary: p.currentStintEarned ?? p.earnedBaseSalary,
        baseSalary: Number(activeContract?.salaryAmount) || 0,
        performanceScore,
        totalCompletedShifts: Number(cumulative?.completedShifts || 0),
        totalWorkHours: Number(cumulative?.workedMinutes || 0) / 60,
      },
      ['employeeProfileId', 'month'],
    );
  }

  /**
   * `employeeProfileId`, when given, limits the history to that employee —
   * used for non-owner callers, who may only see their own rows.
   */
  async getBonusHistory(
    this: StoresService,
    storeId: string,
    month?: string,
    employeeProfileId?: string,
  ) {
    const query = this.salaryAdjustmentRepository
      .createQueryBuilder('sa')
      .innerJoinAndSelect('sa.employeeProfile', 'ep')
      .leftJoinAndSelect('ep.account', 'acc')
      .leftJoinAndSelect('ep.storeRole', 'role')
      .leftJoinAndSelect('ep.employeeType', 'etype')
      .where('ep.storeId = :storeId', { storeId })
      .andWhere('sa.adjustmentType = :type', { type: AdjustmentType.INCREASE })
      .orderBy('sa.createdAt', 'DESC');

    if (employeeProfileId) {
      query.andWhere('ep.id = :employeeProfileId', { employeeProfileId });
    }

    if (month) {
      query.andWhere("TO_CHAR(sa.effective_month, 'MM/YYYY') = :month", {
        month,
      });
    }

    const adjustments = await query.take(50).getMany();

    // Group by date
    const grouped: Record<string, any[]> = {};
    for (const adj of adjustments) {
      const dateKey = new Date(adj.createdAt).toLocaleDateString('vi-VN');
      if (!grouped[dateKey]) grouped[dateKey] = [];
      grouped[dateKey].push({
        id: adj.id,
        employeeName: (adj.employeeProfile as any)?.account?.name || '',
        position: (adj.employeeProfile as any)?.storeRole?.name || '',
        employmentType: (adj.employeeProfile as any)?.employeeType?.name || '',
        performance: adj.reasonText || '',
        bonusAmount: `+${formatVnMoney(Number(adj.adjustmentAmount), 'vnđ')}`,
      });
    }

    return Object.entries(grouped).map(([date, records]) => ({
      date,
      records,
    }));
  }

  /**
   * `employeeProfileId`, when given, limits the history to that employee —
   * used for non-owner callers, who may only see their own rows.
   */
  async getPenaltyHistory(
    this: StoresService,
    storeId: string,
    month?: string,
    employeeProfileId?: string,
  ) {
    const query = this.salaryAdjustmentRepository
      .createQueryBuilder('sa')
      .innerJoinAndSelect('sa.employeeProfile', 'ep')
      .leftJoinAndSelect('ep.account', 'acc2')
      .leftJoinAndSelect('ep.storeRole', 'role2')
      .leftJoinAndSelect('ep.employeeType', 'etype2')
      .where('ep.storeId = :storeId', { storeId })
      .andWhere('sa.adjustmentType = :type', { type: AdjustmentType.DECREASE })
      .orderBy('sa.createdAt', 'DESC');

    if (employeeProfileId) {
      query.andWhere('ep.id = :employeeProfileId', { employeeProfileId });
    }

    if (month) {
      query.andWhere("TO_CHAR(sa.effective_month, 'MM/YYYY') = :month", {
        month,
      });
    }

    const adjustments = await query.take(50).getMany();

    // Group by date
    const grouped: Record<string, any[]> = {};
    for (const adj of adjustments) {
      const dateKey = new Date(adj.createdAt).toLocaleDateString('vi-VN');
      if (!grouped[dateKey]) grouped[dateKey] = [];
      grouped[dateKey].push({
        id: adj.id,
        employeeName: (adj.employeeProfile as any)?.account?.name || '',
        position: (adj.employeeProfile as any)?.storeRole?.name || '',
        employmentType: (adj.employeeProfile as any)?.employeeType?.name || '',
        reason: adj.reasonText || '',
        penaltyAmount: `-${formatVnMoney(Number(adj.adjustmentAmount), 'vnđ')}`,
      });
    }

    return Object.entries(grouped).map(([date, records]) => ({
      date,
      records,
    }));
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SALARY INQUIRIES
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  /**
   * Nhân viên gửi câu hỏi về lương tới quản lý.
   * Tái dụng bảng Feedback để lưu trữ, type = 'SALARY_INQUIRY'.
   */
  async createSalaryInquiry(
    this: StoresService,
    profileId: string,
    question: string,
    month?: string,
    actorAccountId?: string,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: profileId },
      relations: ['account'],
    });
    if (!profile) throw new NotFoundException('Không tìm thấy nhân viên');

    const feedbackData = this.feedbackRepository.create({
      employeeProfileId: profileId,
      storeId: profile.storeId,
      accountId: profile.accountId,
      content: month ? `[Tháng ${month}] ${question}` : question,
      categories: ['SALARY_INQUIRY'],
      status: FeedbackStatus.PENDING,
    });
    const saved = await this.feedbackRepository.save(feedbackData);
    if (profile.storeId) {
      void this.notifyOwnerOfRequest({
        storeId: profile.storeId,
        employeeProfileId: profileId,
        kind: 'SALARY_INQUIRY',
        requestId: saved.id,
        question: saved.content,
        actorAccountId: actorAccountId ?? null,
      });
    }

    return {
      id: saved.id,
      message:
        'Câu hỏi của bạn đã được gửi thành công. Quản lý sẽ phản hồi trong thời gian sớm nhất.',
      status: 'PENDING',
      createdAt: saved.createdAt,
    };
  }

  /**
   * Lấy danh sách câu hỏi lương của nhân viên.
   */
  async getSalaryInquiries(this: StoresService, profileId: string) {
    const feedbacks = await this.feedbackRepository.find({
      where: { employeeProfileId: profileId },
      order: { createdAt: 'DESC' },
    });
    // Filter to just salary inquiries
    const inquiries = feedbacks.filter((f) =>
      f.categories?.includes('SALARY_INQUIRY'),
    );
    return inquiries.map((f) => ({
      id: f.id,
      question: f.content,
      status: f.status,
      reply: f.adminNote || null,
      createdAt: f.createdAt,
    }));
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SALARY SLIP DATA
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  /**
   * Lấy dữ liệu phiếu lương cho nhân viên theo tháng.
   * Format tháng: "MM/YYYY".
   */
  async getSalarySlipData(
    this: StoresService,
    profileId: string,
    month: string,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: profileId },
      relations: ['account', 'storeRole'],
    });
    if (!profile) throw new NotFoundException('Không tìm thấy nhân viên');

    // Fetch salary record for this month
    const salary = await this.getEmployeeSalaries(profileId, month);
    const salaryRecord = Array.isArray(salary) ? salary[0] : salary;

    if (!salaryRecord) {
      return {
        message: 'Chưa có phiếu lương cho tháng này. Vui lòng liên hệ quản lý.',
        profileId,
        month,
        employeeName: profile.account?.fullName || 'N/A',
        position: profile.storeRole?.name || 'N/A',
        data: null,
      };
    }

    return {
      profileId,
      month,
      employeeName: profile.account?.fullName || 'N/A',
      position: profile.storeRole?.name || 'N/A',
      workingDays: salaryRecord.workingDays,
      workingHours: salaryRecord.workingHours,
      baseSalary: salaryRecord.baseSalary,
      bonus: salaryRecord.bonus,
      penalty: salaryRecord.penalty,
      advancePayment: salaryRecord.advancePayment,
      totalIncome: salaryRecord.totalIncome,
      totalDeductions: salaryRecord.totalDeductions,
      netSalary: salaryRecord.netSalary,
      paymentStatus: salaryRecord.paymentStatus,
      paidAt: salaryRecord.paidAt,
      generatedAt: new Date().toISOString(),
    };
  }
}
