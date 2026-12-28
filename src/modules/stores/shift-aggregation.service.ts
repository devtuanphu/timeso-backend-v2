import { ForbiddenException, Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import {
  AUTHORIZED_ABSENCE_LEAVE_TYPES,
  leaveCoversShift,
} from './leave-coverage.utils';
import {
  BonusWorkRequest,
  BonusWorkRequestStatus,
} from './entities/bonus-work-request.entity';
import {
  shiftRequestEffects,
  type ShiftRequestEffects,
  type ShiftRequestInfo,
} from './shift-request-info.utils';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, MoreThan, MoreThanOrEqual, Not, ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import { ACTIVITY_ACTIONS } from './activity-log.summary';
import {
  decodeRequestCursor,
  encodeRequestCursor,
  parseRequestLimit,
  type RequestCursor,
  type RequestHistoryItem,
  type RequestHistoryResult,
  type RequestStatus,
} from './dto/request-history-item.dto';
import {
  ShiftSlot,
  ShiftAssignment,
  ShiftAssignmentStatus,
  ShiftSwapStatus,
  AttendanceStatus,
  WorkCycle,
  WorkCycleStatus,
} from './entities/shift-management.entity';
import { WorkShift } from './entities/work-shift.entity';
import {
  EMPLOYED_STATUSES,
  EmployeeProfile,
  EmploymentStatus,
} from './entities/employee-profile.entity';
import {
  EmployeeLeaveRequest,
  LeaveRequestStatus,
  LeaveType,
} from './entities/employee-leave-request.entity';
import {
  StorePayrollRule,
  PayrollRuleCategory,
  PayrollCalcType,
  PayrollRuleCode,
} from './entities/store-payroll-rule.entity';
import { Store } from './entities/store.entity';
import { AttendanceLog, AttendanceLogType } from './entities/attendance-log.entity';
import { ShiftChangeRequest, ShiftChangeRequestStatus } from './entities/shift-change-request.entity';
import {
  StoreShiftConfig,
  WeekDay,
} from './entities/store-shift-config.entity';
import { calculateShiftEarnings } from './shift-earnings.utils';
import { countWorkingDaysInMonth } from './working-days.utils';
import {
  toMonthMarker,
  vnDateString,
  vnMiddayInstant,
  vnMonthOf,
  vnMonthOfDateString,
} from '../../common/utils/vn-calendar';
import { MonthlyPayroll } from './entities/monthly-payroll.entity';
import { SalaryAdjustment } from './entities/salary-adjustment.entity';
import {
  pickDayOwnerAssignmentIds,
  rulesApplyingTo,
  shiftExtraMinutes,
} from './payroll-calculation.utils';
import { estimateShiftOvertimePay } from './shift-overtime-pay.utils';
import { stintFloor, stintStartVnDate } from './employment-stint.utils';
import {
  computeAttendanceDeltas,
  effectiveWindowOf,
  formatDurationVi,
  resolveShiftBoundaries,
} from './attendance-time.utils';


// ── Helper Maps ────────────────────────────────────────────────────────────────

const DAY_FULL_VI: Record<string, string> = {
  MONDAY: 'Thứ 2',
  TUESDAY: 'Thứ 3',
  WEDNESDAY: 'Thứ 4',
  THURSDAY: 'Thứ 5',
  FRIDAY: 'Thứ 6',
  SATURDAY: 'Thứ 7',
  SUNDAY: 'Chủ Nhật',
};

const DAY_SHORT_VI: Record<string, string> = {
  MONDAY: 'T2',
  TUESDAY: 'T3',
  WEDNESDAY: 'T4',
  THURSDAY: 'T5',
  FRIDAY: 'T6',
  SATURDAY: 'T7',
  SUNDAY: 'CN',
};

// ── Enums ────────────────────────────────────────────────────────────────────

export enum StaffingStatus {
  SUFFICIENT = 'sufficient',
  INSUFFICIENT = 'insufficient',
  SERIOUS = 'serious',
}

export enum ShiftStatus {
  PENDING = 'pending',
  ONGOING = 'ongoing',
  FINISHED = 'finished',
  CANCELLED = 'cancelled',
}

const MAX_SHIFT_FILTER_CANDIDATES = 5000;
const MAX_SUGGESTION_CANDIDATES = 5000;
const MAX_SUGGESTION_SLOTS = 200;
const MAX_SCORED_SUGGESTION_CANDIDATES = 100;

// ── Response DTOs ─────────────────────────────────────────────────────────────

export interface ShiftSlotResponse {
  id: string;
  workDate: string;
  dayOfWeek: string;
  dayOfWeekVi: string;
  startTime: string;
  endTime: string;
  shiftName: string;
  shiftType: string;
  colorCode: string | null;
  maxStaff: number | null;
  requiredCount: number | null;
  assignedCount: number;
  insufficientCount: number;
  insufficientRatio: number;
  staffingStatus: StaffingStatus;
  totalSalary: number;
  location: string | null;
  note: string | null;
  status: ShiftStatus;
  employees: ShiftSlotEmployee[];
  cycleId: string;
}

export interface ShiftSlotEmployee {
  id: string;
  name: string;
  avatar: string | null;
  role: string | null;
  checkInTime: string | null;
  checkOutTime: string | null;
  status: 'on_time' | 'late' | 'absent' | 'on_break' | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  workedMinutes: number | null;
  salary: number | null;
  /**
   * Estimated overtime pay of this one shift, the way the monthly payslip pays
   * overtime (hourly base + the store's OVERTIME bonus rules). Null when the
   * shift has no approved overtime request, the employee is on leave, or there
   * is no active contract / rate. See estimateShiftOvertimePay.
   */
  overtimeSalary: number | null;
  assignmentId: string;
  /** Original registration state, kept separate from attendance status. */
  assignmentStatus?: ShiftAssignmentStatus;
  /** "HH:mm" start / end in force after an approved late arrival / early leave. */
  effectiveStartTime?: string | null;
  effectiveEndTime?: string | null;
  /** "HH:mm" end of the approved overtime. */
  overtimeEndTime?: string | null;
  /** An approved absence covers the shift (not worked): nothing planned. */
  onLeave?: boolean;
  /** Approved requests that change the shift (the calendar's "!" popup). */
  requests?: ShiftRequestInfo[];
}

/**
 * Home chủ — thẻ "Vận hành & Hiệu suất" (GET shifts/operations-summary).
 * Tỉ lệ là phần trăm 0..100 (1 chữ số thập phân), null khi chưa có mẫu.
 */
export interface OperationsSummaryResponse {
  from: string;
  to: string;
  /** Lượt đã kết thúc có nhân viên tự chấm công ra / tổng lượt đã kết thúc (đã duyệt, không nghỉ phép). */
  taskCompletionRate: number | null;
  completedShifts: number;
  dueShifts: number;
  /** Lượt có late_minutes > 0 (đã trừ mức cho phép) / lượt có chấm công vào. */
  lateRate: number | null;
  lateShifts: number;
  attendedShifts: number;
  /** Giờ làm ngoài giờ ca: vào sớm + ra muộn (giờ, 1 chữ số thập phân). */
  offPlanHours: number;
  earlyArrivalHours: number;
  overtimeHours: number;
}

/**
 * Một lượt (nhân viên × ca) đã phân loại, dùng CHUNG cho thẻ "Vận hành &
 * Hiệu suất" (operations-summary) và popup chi tiết của nó (operations-details).
 * Cùng một nguồn nên số trên thẻ và số dòng popup không bao giờ lệch. Đã loại
 * các lượt nghỉ phép đã duyệt (như thẻ bỏ qua chúng). Giờ ngoài kế hoạch chỉ
 * tính cho lượt có chấm công vào — đúng quy tắc của thẻ.
 */
interface OperationShiftRow {
  assignmentId: string;
  employeeProfileId: string;
  workDate: string;
  shiftName: string;
  startTime: string;
  endTime: string;
  checkInTime: string | null;
  checkOutTime: string | null;
  ended: boolean;
  completed: boolean;
  autoCheckedOut: boolean;
  attended: boolean;
  late: boolean;
  lateMinutes: number;
  earlyArrivalMinutes: number;
  overtimeMinutes: number;
}

/**
 * Home chủ — popup chi tiết của thẻ "Vận hành & Hiệu suất" (GET
 * shifts/operations-details). Mỗi dòng là một lượt (nhân viên × ca) đã duyệt,
 * không nghỉ phép — tổng/đếm các dòng bằng đúng số trên thẻ operations-summary.
 */
export interface OperationsDetailItem {
  assignmentId: string;
  employeeProfileId: string;
  fullName: string;
  avatar: string | null;
  /** Mã NV hiển thị, cùng định dạng thẻ nhân viên của app chủ (NV-XXXX). */
  employeeCode: string;
  departmentName: string | null;
  roleName: string | null;
  /** 'YYYY-MM-DD' ngày làm của ca. */
  workDate: string;
  shiftName: string;
  /** "HH:mm" giờ vào / ra hiệu lực (sau khi duyệt đi trễ / về sớm). */
  startTime: string;
  endTime: string;
  /** ISO thời điểm chấm công vào / ra, null khi chưa có. */
  checkInTime: string | null;
  checkOutTime: string | null;
  /** Ca đã hết giờ (theo giờ hiệu lực) hoặc đã chấm ra. */
  ended: boolean;
  /** Ca đã hết giờ và nhân viên tự chấm ra (ca hệ thống tự đóng không tính). */
  completed: boolean;
  autoCheckedOut: boolean;
  /** Có chấm công vào. */
  attended: boolean;
  /** late_minutes > 0 (đã trừ mức cho phép). */
  late: boolean;
  lateMinutes: number;
  earlyArrivalMinutes: number;
  overtimeMinutes: number;
}

export interface OperationsDetailsResponse {
  from: string;
  to: string;
  items: OperationsDetailItem[];
}

/**
 * Home chủ — popup "Biến động nhân sự" (GET staff-movements). joined = người
 * có joined_at trong kỳ, left = người có left_at (hoặc deleted_at) trong kỳ,
 * tính theo ngày lịch Việt Nam (bao cả hai đầu). Bỏ hồ sơ PENDING.
 */
export interface StaffMovementItem {
  employeeProfileId: string;
  fullName: string;
  avatar: string | null;
  employeeCode: string;
  departmentName: string | null;
  roleName: string | null;
  employeeTypeName: string | null;
  /** ISO thời điểm vào / nghỉ (giờ Việt Nam, +07:00). */
  at: string;
}

export interface StaffMovementsResponse {
  from: string;
  to: string;
  joined: StaffMovementItem[];
  left: StaffMovementItem[];
}

/**
 * Home chủ — thẻ "Cần xử lý ngay" (GET :storeId/home-alerts). Mỗi cảnh báo là
 * null khi không kích hoạt; `count` = số cảnh báo khác null. Shape ổn định +
 * additive để owner app cũ không vỡ khi thêm trường.
 */
export interface HomeAlertUnderstaffed {
  /** 'YYYY-MM-DD' VN của ca thiếu gần nhất chưa kết thúc. */
  date: string;
  startTime: string;
  endTime: string;
  /** Số nhân viên còn thiếu của ca gần nhất. */
  missingCount: number;
  /** Tổng số ca thiếu trong 7 ngày tới (trước: 24h). */
  totalUnderstaffedSlots: number;
}

export interface HomeAlertPerformance {
  /** Điểm phần trăm (pp) giảm so với tuần trước, 1 chữ số thập phân. */
  dropPct: number;
  currentRate: number | null;
  previousRate: number | null;
}

export interface HomeAlertSalary {
  /** % vượt quỹ lương = (dự chi − quỹ) / quỹ × 100, làm tròn. */
  overPct: number;
  estimatedPayment: number;
  salaryFund: number;
}

/** Quỹ lương đã dùng ≥ 90% (additive — `salary` cũ chỉ bật khi vượt quỹ). */
export interface HomeAlertSalaryUsage {
  /** Dự chi / quỹ × 100, làm tròn. */
  usedPct: number;
  /** true khi dự chi ≥ quỹ (đạt/vượt 100%). */
  overBudget: boolean;
  /** max(0, usedPct − 100). */
  overPct: number;
  estimatedPayment: number;
  salaryFund: number;
}

export interface HomeAlertsResponse {
  /**
   * Số cảnh báo khác null trong understaffed/performance/salary. GIỮ nghĩa cũ
   * cho owner app ≤ 18.0.46 (nó ẩn thẻ khi count = 0 và chỉ vẽ 3 cột này).
   */
  count: number;
  understaffed: HomeAlertUnderstaffed | null;
  performance: HomeAlertPerformance | null;
  /** Chỉ khi dự chi > quỹ (nghĩa cũ, overPct luôn > 0). */
  salary: HomeAlertSalary | null;
  /** Bật từ 90% quỹ. App mới dùng trường này thay `salary`. */
  salaryUsage: HomeAlertSalaryUsage | null;
  /** Số yêu cầu chờ duyệt — cùng định nghĩa `pending` của approvals/stats. */
  pendingApprovals: number;
  /** understaffed + performance + salaryUsage (khác null) + pendingApprovals. */
  totalCount: number;
}

export interface ShiftSummaryResponse {
  totalSalary: number;
  salaryChange: number;
  totalEmployees: number;
  totalRequiredEmployees: number | null;
  employeeChange: number;
  /** Whole-people change vs the previous period (B2): current − prev. */
  employeeDelta: number;
  totalHours: number;
  hoursChange: number;
  totalShifts: number;
  totalLeaveEmployees: number;
  /** Số nhân viên có lương ước tính > 0 trong kỳ (additive). */
  paidEmployees: number;
  /**
   * Số liệu kỳ liền trước cùng độ dài (additive) — Home chủ vẽ hàng ▲/▼
   * chênh lệch tuyệt đối (Figma 837:2: "▲ 5 nv", "▲ 1 ca", "▲ 3h", "▲ 250k").
   */
  previous: {
    totalEmployees: number;
    totalShifts: number;
    totalHours: number;
    totalSalary: number;
    paidEmployees: number;
  };
}

export interface MonthSummaryResponse {
  sufficientShifts: number;
  insufficientShifts: number;
  insufficientDetail: {
    types: string[];
    weekdays: string[];
  };
  seriousInsufficientShifts: number;
  seriousInsufficientDetail: {
    types: string[];
    weekdays: string[];
  };
  totalSalary: number;
  totalHours: number;
}

export interface ShiftSuggestion {
  shiftSlotId: string;
  dayLabel: string;
  shiftType: string;
  employee: {
    id: string;
    name: string;
    code: string;
  };
  matchPercent: number;
  reason: string;
  reasonSub: string | null;
}

export interface EmployeeScheduleDay {
  date: string;
  dateNumber: number;
  dayName: string;
  isToday: boolean;
  /**
   * Có đơn nghỉ phép đã duyệt phủ ngày này. App dùng để phân biệt "Nghỉ phép"
   * với một ngày đơn giản là không có ca — trước đây app không có cách nào
   * biết, nên ghi "Nghỉ phép" cho mọi ngày trống.
   */
  isOnLeave: boolean;
  shifts: {
    /** The slot id (kept for released apps). */
    id: string;
    /** The shift assignment id, for leave/late/early requests. */
    assignmentId: string;
    /** Same as `id`; explicit for new clients. */
    slotId: string;
    type: string;
    shiftName: string;
    startTime: string;
    endTime: string;
    hours: number | null;
    /**
     * Exact minutes behind `hours` (which is rounded to 0.1 h): worked minutes
     * for a completed shift, scheduled minutes otherwise, 0 when absent or on
     * leave without a check-in.
     */
    minutes: number;
    salary: number;
    status: string;
    location: string | null;
    /**
     * Kết quả chấm công (ON_TIME/LATE/EARLY/LATE_AND_EARLY/ABSENT/
     * FORGOT_CHECKOUT); null khi chưa có. ABSENT = nghỉ không phép.
     */
    attendanceStatus: string | null;
    /** Ca được phủ bởi đơn nghỉ cả ngày đã duyệt (nghỉ có phép). */
    onLeave: boolean;
    /**
     * Pay this shift earned, as payroll pays it: COMPLETED shifts only (the
     * stored per-shift figure, or — until the check-out payroll job stored it
     * — the same formula from worked hours, with the MONTH one-shift-per-day
     * rule). null for any shift not completed.
     */
    earnedSalary: number | null;
    /** COMPLETED but the stored figure is not written yet (earnedSalary is computed). */
    earningsPending: boolean;
    /** Approved, never checked in, and ended (or marked ABSENT): nghỉ không phép. */
    isAbsent: boolean;
    /**
     * Short Vietnamese attendance text for the calendar: 'Đúng giờ',
     * 'Đi trễ', 'Về sớm', 'Đi trễ · Về sớm', 'Quên chấm công ra',
     * 'Nghỉ không phép', 'Nghỉ phép', 'Đang làm việc'; null when nothing
     * happened yet (upcoming shift).
     */
    attendanceLabel: string | null;
  }[];
  /** Sum of the day's earnedSalary (completed shifts only), whole VND. */
  earnedTotal: number;
}

export interface EmployeeScheduleGridResponse {
  employee: {
    id: string;
    name: string;
    code: string;
    position: string;
    employmentType: string;
    avatar: string | null;
  };
  schedule: EmployeeScheduleDay[];
  summary: {
    /** Hours of the range: worked for completed, scheduled for upcoming; absent/leave excluded. */
    totalHoursPerWeek: number;
    /** Exact minutes behind totalHoursPerWeek (sum of each shift's `minutes`, no rounding). */
    totalMinutes: number;
    /** Actual worked minutes of completed shifts in the range (no scheduled time), exact. */
    workedMinutes: number;
    /** Distinct days with a shift that is not absent and not on leave. */
    daysPerWeek: number;
    /** Sum of `salary`: earned for completed, estimate for upcoming; absent/leave excluded. */
    salaryPerWeek: number;
    /** Sum of earnedSalary: what payroll pays for the range so far. */
    earnedPerWeek: number;
  };
}

export interface ShiftDetailResponse extends ShiftSlotResponse {
  shiftName: string;
  date: string;
  dayOfWeekVi: string;
  cycleName: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  todos?: {
    id: string;
    type: string;
    title: string;
    count: number;
    role: string;
  }[];
  aiSuggestions?: {
    id: string;
    dayLabel: string;
    shiftType: string;
    employeeName: string;
    employeeCode: string;
    employeeAvatar: string;
    matchPercent: number;
    reason: string;
    reasonSub?: string | null;
  }[];
  estimatedTotalSalary?: number;
  salaryChangePercent?: number;
  estimatedTotalHours?: number;
  hoursChangePercent?: number;
}

// ── Service ───────────────────────────────────────────────────────────────────

/**
 * Activity feed times as `HH:mm`: Postgres `time` columns come back as
 * `HH:mm:ss`, which the activity strings (timeRange / currentShift /
 * requestedShift) used to show verbatim.
 */
export const activityHHmm = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value);
  const match = /^(\d{1,2}):(\d{2})/.exec(text);
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : text;
};

/** "HH:mm" from a time column value, or null when there is none. */
export const requestHHmm = (value: unknown): string | null => {
  const formatted = activityHHmm(value);
  return formatted === '' ? null : formatted;
};

/** "YYYY-MM-DD" from a date column value, or null when there is none. */
export const requestDateString = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  return String(value).slice(0, 10);
};

/**
 * Global order of the merged request list: created_at DESC then id DESC, both
 * truncated to the millisecond so the JS side matches the SQL keyset exactly.
 */
export const compareRequestItems = (
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number => {
  const am = new Date(a.createdAt).getTime();
  const bm = new Date(b.createdAt).getTime();
  if (am !== bm) return bm - am;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
};

/**
 * Minutes early in / late out of an attendance against the shift in force
 * (an approved late arrival or early leave moves it); none when its times
 * cannot be read.
 */
const attendanceDeltasOf = (sa: ShiftAssignment) => {
  try {
    const { start, end } = effectiveWindowOf(sa);
    return computeAttendanceDeltas({
      start,
      end,
      checkIn: sa.checkInTime ? new Date(sa.checkInTime) : null,
      checkOut: sa.checkOutTime ? new Date(sa.checkOutTime) : null,
      autoCheckedOut: !!(sa.isAutoCheckout || sa.autoCheckoutReason),
    });
  } catch {
    return null;
  }
};

/**
 * The hours an approved late arrival / early leave / overtime put in force —
 * only when one did: an untouched shift keeps the slot's own (0.1 h) hours,
 * so the same shift costs the same on every screen.
 */
const changedPlannedHours = (
  effect: ShiftRequestEffects | undefined,
): number | undefined =>
  effect &&
  !effect.onLeave &&
  (effect.effectiveStartTime || effect.effectiveEndTime || effect.overtimeEndTime)
    ? effect.plannedHours
    : undefined;

/**
 * Change in the number of employees with a shift between the current period
 * and the previous one (B2): a whole-people delta, not a percent. Positive =
 * more people this period, negative = fewer.
 */
export const computeEmployeeDelta = (current: number, prev: number): number =>
  Math.round((Number(current) || 0) - (Number(prev) || 0));

/**
 * Mã nhân viên hiển thị, cùng định dạng thẻ nhân viên của app chủ
 * ("NV-XXXX" — 4 ký tự đầu của id, viết hoa). Backend không có cột mã riêng.
 */
export const formatEmployeeCode = (profileId: string): string =>
  profileId ? `NV-${String(profileId).slice(0, 4).toUpperCase()}` : '';

/**
 * Mốc VN mộc 'YYYY-MM-DD 00:00:00' của NGÀY LIỀN SAU `date` ('YYYY-MM-DD'), để
 * so kiểu nửa mở `>= from 00:00 AND < (to+1) 00:00` (bao trọn ngày `to`). Dựng
 * qua Date.UTC + getUTC* nên không lệch theo vùng giờ máy chủ.
 */
export const vnDayAfterMarker = (date: string): string => {
  const [year, month, day] = String(date).slice(0, 10).split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())} 00:00:00`;
};

import { StoreWageRate } from './entities/store-wage-rate.entity';
import {
  wageIntervalOf,
  wageRateForShift,
  wageRuleOf,
  wageUnitOf,
  type WageRateRule,
} from './wage-rates.utils';
@Injectable()
export class ShiftAggregationService {
  constructor(
    @InjectRepository(ShiftSlot)
    private readonly shiftSlotRepo: Repository<ShiftSlot>,
    @InjectRepository(ShiftAssignment)
    private readonly shiftAssignmentRepo: Repository<ShiftAssignment>,
    @InjectRepository(WorkShift)
    private readonly workShiftRepo: Repository<WorkShift>,
    @InjectRepository(WorkCycle)
    private readonly workCycleRepo: Repository<WorkCycle>,
    @InjectRepository(EmployeeProfile)
    private readonly employeeProfileRepo: Repository<EmployeeProfile>,
    @InjectRepository(EmployeeLeaveRequest)
    private readonly leaveRequestRepo: Repository<EmployeeLeaveRequest>,
    @InjectRepository(Store)
    private readonly storeRepo: Repository<Store>,
    @InjectRepository(AttendanceLog)
    private readonly attendanceLogRepo: Repository<AttendanceLog>,
    @InjectRepository(ShiftChangeRequest)
    private readonly shiftChangeRequestRepo: Repository<ShiftChangeRequest>,
    @InjectRepository(StorePayrollRule)
    private readonly payrollRuleRepo: Repository<StorePayrollRule>,
    @InjectRepository(StoreShiftConfig)
    private readonly shiftConfigRepo: Repository<StoreShiftConfig>,
    @InjectRepository(SalaryAdjustment)
    private readonly salaryAdjustmentRepo?: Repository<SalaryAdjustment>,
    @InjectRepository(BonusWorkRequest)
    private readonly bonusWorkRequestRepo?: Repository<BonusWorkRequest>,
    @InjectRepository(StoreWageRate)
    private readonly wageRateRepo?: Repository<StoreWageRate>,
    @InjectRepository(MonthlyPayroll)
    private readonly monthlyPayrollRepo?: Repository<MonthlyPayroll>,
  ) { }

  // ── 1. List Shift Slots ────────────────────────────────────────────────────

  async getShiftSlots(params: {
    storeId: string;
    ownerAccountId: string;
    from?: string;
    to?: string;
    type?: string;
    staffingStatus?: StaffingStatus;
    page?: number;
    limit?: number;
  }): Promise<{
  data: ShiftSlotResponse[];
    meta: { total: number; page: number; limit: number; truncated: boolean; hasMore: boolean };
  }> {
    const {
      storeId,
      from,
      to,
      type,
      staffingStatus,
      page = 1,
      limit = 50,
    } = params;

    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.validateDateRange(from, to);
    if ((from && !to) || (!from && to)) {
      throw new BadRequestException('Cần cung cấp cả ngày bắt đầu và ngày kết thúc');
    }
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new BadRequestException('Phân trang không hợp lệ');
    }
    if (staffingStatus && !Object.values(StaffingStatus).includes(staffingStatus)) {
      throw new BadRequestException('Trạng thái nhân sự không hợp lệ');
    }
    if (type && !['morning', 'noon', 'evening'].includes(type)) {
      throw new BadRequestException('Loại ca không hợp lệ');
    }

    const qb = this.shiftSlotRepo
      .createQueryBuilder('slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoinAndSelect('slot.assignments', 'sa')
      .leftJoinAndSelect('sa.employee', 'emp')
      .leftJoinAndSelect('emp.contracts', 'contract', 'contract.isActive = true')
      .leftJoinAndSelect('emp.account', 'account')
      .leftJoinAndSelect('emp.storeRole', 'role')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      // Exclude slots from manually-stopped or draft cycles. When a new cycle
      // is created the previous one is STOPPED, but its slots remain in the DB —
      // including them here caused duplicate shifts (2 ca sáng / trưa / tối).
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      });

    if (from) qb.andWhere('slot.workDate >= :from', { from });
    if (to) qb.andWhere('slot.workDate <= :to', { to });

    const rules = await this.loadActivePayrollRules(storeId);
    const overtimeRules = await this.loadOvertimeRuleVersions(storeId, from);
    const daysOff = await this.loadDaysOff(storeId);
    const wageRules = await this.loadWageRules(storeId);
    // Derived staffing/type filters require hydrated slot data. Bound the
    // hydration workload and reject larger ranges instead of silently omitting
    // slots after an arbitrary cap.
    const batchQb = qb
      .orderBy('slot.workDate', 'ASC')
      .addOrderBy('ws.startTime', 'ASC')
      .addOrderBy('slot.id', 'ASC');
    const rawSlots = await batchQb.take(MAX_SHIFT_FILTER_CANDIDATES).getMany();
    if (rawSlots.length === MAX_SHIFT_FILTER_CANDIDATES) {
      // Derived filters currently require hydrated entities. Refuse a larger
      // workload instead of silently dropping slots after an arbitrary cap.
      const probe = await qb
        .skip(MAX_SHIFT_FILTER_CANDIDATES)
        .take(1)
        .getMany();
      if (probe.length > 0) {
        throw new BadRequestException(
          `Khoảng thời gian có quá nhiều ca (tối đa ${MAX_SHIFT_FILTER_CANDIDATES}). Vui lòng thu hẹp khoảng ngày`,
        );
      }
    }
    const leavesByEmployee = await this.loadApprovedLeavesForSlots(rawSlots);
    const effects = await this.loadShiftRequestEffects(
      storeId,
      rawSlots.flatMap((slot) =>
        (slot.assignments || [])
          .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
          .map((assignment) => ({ assignment, slot })),
      ),
    );
    const slots = rawSlots
      .map((slot) =>
        this.mapSlotToResponse(
          slot,
          rules,
          daysOff,
          leavesByEmployee,
          effects,
          wageRules,
          overtimeRules,
        ),
      )
      .filter((s) => !staffingStatus || s.staffingStatus === staffingStatus)
      .filter((s) => !type || s.shiftType === type);

    const total = slots.length;
    const paged = slots.slice((page - 1) * limit, page * limit);

    return {
      data: paged,
      meta: { total, page, limit, truncated: false, hasMore: page * limit < total },
    };
  }

  // ── 2. Chi tiết 1 ca ──────────────────────────────────────────────────────

  async getShiftDetail(params: {
    storeId: string;
    shiftSlotId: string;
    ownerAccountId: string;
  }): Promise<ShiftDetailResponse | null> {
    const { storeId, shiftSlotId } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);

    const slot = await this.shiftSlotRepo
      .createQueryBuilder('slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoinAndSelect('slot.assignments', 'sa')
      .leftJoinAndSelect('sa.employee', 'emp')
      .leftJoinAndSelect('emp.contracts', 'contract', 'contract.isActive = true')
      .leftJoinAndSelect('emp.account', 'account')
      .leftJoinAndSelect('emp.storeRole', 'role')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.id = :shiftSlotId', { shiftSlotId })
      .getOne();

    if (!slot) return null;

    const rules = await this.loadActivePayrollRules(storeId);
    const overtimeRules = await this.loadOvertimeRuleVersions(
      storeId,
      String(slot.workDate ?? '').slice(0, 10) || undefined,
    );
    const daysOff = await this.loadDaysOff(storeId);
    const wageRules = await this.loadWageRules(storeId);
    // Same approved-request effects as the calendar (onLeave, "!", hours).
    const effects = await this.loadShiftRequestEffects(
      storeId,
      (slot.assignments || [])
        .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
        .map((assignment) => ({ assignment, slot })),
    );
    const response = this.mapSlotToResponse(
      slot,
      rules,
      daysOff,
      await this.loadApprovedLeavesForSlots([slot]),
      effects,
      wageRules,
      overtimeRules,
    ) as ShiftDetailResponse;
    response.shiftName = slot.workShift?.shiftName || 'Ca làm việc';
    response.date = this.formatDateVn(slot.workDate);
    response.dayOfWeekVi =
      DAY_FULL_VI[slot.dayOfWeek || ''] || slot.dayOfWeek || '';
    response.cycleName = (slot as any).cycle?.name || null;
    response.createdAt = slot.createdAt?.toISOString();
    response.updatedAt = slot.updatedAt?.toISOString();

    const yesterday = new Date(new Date(slot.workDate).getTime() - 86400000).toISOString().split('T')[0];
    const [currentDaySummary, prevDaySummary] = await Promise.all([
      this.calcSummary(storeId, slot.workDate, slot.workDate),
      this.calcSummary(storeId, yesterday, yesterday),
    ]);

    response.estimatedTotalSalary = response.totalSalary;
    response.salaryChangePercent = prevDaySummary.totalSalary > 0 
      ? Math.round(((currentDaySummary.totalSalary - prevDaySummary.totalSalary) / prevDaySummary.totalSalary) * 100)
      : 0;
    
    const startTimeStr = slot.startTime || slot.workShift?.startTime || '00:00:00';
    const endTimeStr = slot.endTime || slot.workShift?.endTime || '00:00:00';
    const startMs = new Date(`1970-01-01T${startTimeStr}Z`).getTime();
    let endMs = new Date(`1970-01-01T${endTimeStr}Z`).getTime();
    if (endMs < startMs) endMs += 24 * 60 * 60 * 1000;
    const durationHours = (endMs - startMs) / 3600000;
    const activeAssignments = (slot.assignments || []).filter(
      (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
    );

    // Giờ ước tính cùng tập với calcSummary (bỏ đơn chờ duyệt), để khớp hoursChangePercent.
    const scheduledCount = activeAssignments.filter(
      (a) => a.status !== ShiftAssignmentStatus.PENDING,
    ).length;
    response.estimatedTotalHours = Math.round(durationHours * scheduledCount * 10) / 10;
    response.hoursChangePercent = prevDaySummary.totalHours > 0
      ? Math.round(((currentDaySummary.totalHours - prevDaySummary.totalHours) / prevDaySummary.totalHours) * 100)
      : 0;

    const daySlots = await this.getShiftSlots({ storeId, ownerAccountId: params.ownerAccountId, from: slot.workDate, to: slot.workDate, limit: 100 });
    
    response.todos = daySlots.data
      .filter((s) => s.insufficientCount > 0)
      .map((s) => ({
        id: s.id,
        type: this.inferShiftType(s.shiftName || '', s.startTime || ''),
        title: `Bổ sung ${s.shiftName.toLowerCase()} ${s.startTime} - ${s.endTime}`,
        count: s.insufficientCount,
        role: 'nhân viên',
      }));

    const aiSugRaw = await this.getShiftSuggestions({ storeId, ownerAccountId: params.ownerAccountId, from: slot.workDate, to: slot.workDate, limit: 5 });
    response.aiSuggestions = aiSugRaw.map((s) => {
      const relatedSlot = daySlots.data.find(d => d.id === s.shiftSlotId);
      const timeRange = relatedSlot ? `${relatedSlot.startTime} - ${relatedSlot.endTime}` : '';
      const shiftTitle = relatedSlot?.shiftName || (s.shiftType === 'morning' ? 'Ca sáng' : s.shiftType === 'noon' ? 'Ca trưa' : 'Ca tối');
      
      return {
        id: `${s.shiftSlotId}-${s.employee.id}`,
        dayLabel: s.dayLabel,
        shiftType: s.shiftType,
        employeeName: s.employee.name,
        employeeCode: s.employee.code,
        employeeAvatar: '',
        matchPercent: s.matchPercent,
        reason: s.reason,
        reasonSub: s.reasonSub,
      };
    });

    return response;
  }

  // ── 3. Stats Summary ──────────────────────────────────────────────────────

  async getShiftSummary(params: {
    storeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
  }): Promise<ShiftSummaryResponse> {
    const { storeId, from, to } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.requireDateRange(from, to);
    const prevPeriod = this.getPreviousPeriod(from, to);

    const [current, prev] = await Promise.all([
      this.calcSummary(storeId, from, to),
      this.calcSummary(storeId, prevPeriod.from, prevPeriod.to),
    ]);

    const salaryChange =
      prev.totalSalary > 0
        ? Math.round(
          ((current.totalSalary - prev.totalSalary) / prev.totalSalary) *
          1000,
        ) / 10
        : 0;
    const employeeChange =
      prev.totalEmployees > 0
        ? Math.round(
          ((current.totalEmployees - prev.totalEmployees) /
            prev.totalEmployees) *
          1000,
        ) / 10
        : 0;
    const hoursChange =
      prev.totalHours > 0
        ? Math.round(
          ((current.totalHours - prev.totalHours) / prev.totalHours) * 1000,
        ) / 10
        : 0;

    return {
      totalSalary: current.totalSalary,
      salaryChange,
      totalEmployees: current.totalEmployees,
      totalRequiredEmployees: current.totalRequiredEmployees,
      employeeChange,
      employeeDelta: computeEmployeeDelta(
        current.totalEmployees,
        prev.totalEmployees,
      ),
      totalHours: Math.round(current.totalHours * 10) / 10,
      hoursChange,
      totalShifts: current.totalShifts,
      totalLeaveEmployees: current.totalLeaveEmployees,
      paidEmployees: current.paidEmployees,
      previous: {
        totalEmployees: prev.totalEmployees,
        totalShifts: prev.totalShifts,
        totalHours: Math.round(prev.totalHours * 10) / 10,
        totalSalary: prev.totalSalary,
        paidEmployees: prev.paidEmployees,
      },
    };
  }

  // ── 3b. Operations summary (Home chủ — Vận hành & Hiệu suất) ────────────

  /**
   * Chỉ đọc. Chu kỳ ACTIVE/EXPIRED như shifts/summary nhưng chỉ lượt đã duyệt
   * (APPROVED/CONFIRMED/COMPLETED — bỏ chờ duyệt, từ chối, huỷ) và bỏ ca nghỉ
   * phép đã duyệt. Đếm theo LƯỢT (nhân viên × ca), khác totalShifts (theo ca).
   * - Hoàn thành: lượt đã hết giờ (theo giờ hiệu lực) mà nhân viên tự chấm
   *   công ra; ca hệ thống tự đóng (quên chấm ra) không tính.
   * - Đi trễ: lượt có chấm công vào mà late_minutes > 0 (đã trừ mức cho phép).
   * - Ngoài kế hoạch: phút vào sớm + phút ra sau giờ kết thúc (tự ra ca do
   *   quên chấm không tính), như lịch sử giờ ca (computeAttendanceDeltas).
   */
  async getOperationsSummary(params: {
    storeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
    now?: Date;
  }): Promise<OperationsSummaryResponse> {
    const { storeId, from, to } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.requireDateRange(from, to);
    const now = params.now ?? new Date();

    // Cùng nguồn với popup chi tiết (operations-details): tổng/đếm các dòng
    // bằng đúng số ở đây, nên thẻ và popup không bao giờ lệch.
    const rows = await this.collectOperationShifts({ storeId, from, to, now });

    let dueShifts = 0;
    let completedShifts = 0;
    let attendedShifts = 0;
    let lateShifts = 0;
    let earlyArrivalMinutes = 0;
    let overtimeMinutes = 0;
    for (const r of rows) {
      if (r.ended) {
        dueShifts += 1;
        // Hệ thống tự đóng ca (quên chấm ra) không tính là hoàn thành.
        if (r.completed) completedShifts += 1;
      }
      if (r.attended) {
        attendedShifts += 1;
        // Trễ = số phút trễ đã ghi nhận lúc chấm công (đã trừ mức cho phép) —
        // đúng số tính phạt và nhãn "đúng giờ / đi trễ" ở các màn khác.
        if (r.late) lateShifts += 1;
      }
      // Giờ ngoài kế hoạch đã được gắn về 0 cho lượt không chấm công vào trong
      // collectOperationShifts, nên cộng mọi dòng vẫn giữ nguyên số cũ.
      earlyArrivalMinutes += r.earlyArrivalMinutes;
      overtimeMinutes += r.overtimeMinutes;
    }

    const percent = (part: number, whole: number) =>
      whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;
    const hours = (minutes: number) => Math.round((minutes / 60) * 10) / 10;
    return {
      from,
      to,
      taskCompletionRate: percent(completedShifts, dueShifts),
      completedShifts,
      dueShifts,
      lateRate: percent(lateShifts, attendedShifts),
      lateShifts,
      attendedShifts,
      offPlanHours: hours(earlyArrivalMinutes + overtimeMinutes),
      earlyArrivalHours: hours(earlyArrivalMinutes),
      overtimeHours: hours(overtimeMinutes),
    };
  }

  /**
   * Chỉ đọc. Lấy + phân loại từng lượt (nhân viên × ca) cho thẻ "Vận hành &
   * Hiệu suất" và popup của nó. CỐ Ý không nạp quan hệ nhân viên (account /
   * role / department): thẻ summary không cần, chỉ popup mới nạp thêm theo
   * employeeProfileId. Luật phân loại trùng khít getOperationsSummary cũ:
   * - Chu kỳ ACTIVE/EXPIRED, chỉ lượt APPROVED/CONFIRMED/COMPLETED.
   * - Bỏ lượt nghỉ phép đã duyệt (onLeave).
   * - ended: đã chấm ra HOẶC giờ hiệu lực đã qua `now`.
   * - completed: đã kết thúc và nhân viên tự chấm ra (ca tự đóng không tính).
   * - Giờ vào sớm / ra muộn chỉ tính cho lượt có chấm công vào (bằng 0 nếu
   *   không) — nên tổng mọi dòng = số phút của thẻ.
   */
  private async collectOperationShifts(params: {
    storeId: string;
    from: string;
    to: string;
    now: Date;
  }): Promise<OperationShiftRow[]> {
    const { storeId, from, to, now } = params;
    const assignments = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status IN (:...statuses)', {
        statuses: [
          ShiftAssignmentStatus.APPROVED,
          ShiftAssignmentStatus.CONFIRMED,
          ShiftAssignmentStatus.COMPLETED,
        ],
      })
      .getMany();
    const effects = await this.loadShiftRequestEffects(
      storeId,
      assignments
        .filter((a) => a.shiftSlot)
        .map((assignment) => ({ assignment, slot: assignment.shiftSlot })),
    );

    const rows: OperationShiftRow[] = [];
    for (const a of assignments) {
      const effect = effects.get(a.id);
      if (effect?.onLeave) continue;
      const slot = a.shiftSlot;
      const autoCheckedOut = !!(a.isAutoCheckout || a.autoCheckoutReason);
      const checkedOut =
        !!a.checkOutTime || a.status === ShiftAssignmentStatus.COMPLETED;
      let ended = checkedOut;
      try {
        const { end } = effectiveWindowOf(a);
        if (end && end.getTime() <= now.getTime()) ended = true;
      } catch {
        // Giờ ca không đọc được: chỉ tính khi đã chấm công ra.
      }
      const attended = !!a.checkInTime;
      const lateMinutes = Number(a.lateMinutes) || 0;
      // Chỉ tính vào sớm / ra muộn khi có chấm công vào (giống thẻ cũ).
      const deltas = attended ? attendanceDeltasOf(a) : null;
      rows.push({
        assignmentId: a.id,
        employeeProfileId: a.employeeId,
        workDate: String(slot?.workDate ?? '').slice(0, 10),
        shiftName: slot?.workShift?.shiftName || 'Ca làm việc',
        startTime:
          effect?.effectiveStartTime ??
          requestHHmm(slot?.startTime || slot?.workShift?.startTime) ??
          '',
        endTime:
          effect?.effectiveEndTime ??
          requestHHmm(slot?.endTime || slot?.workShift?.endTime) ??
          '',
        checkInTime: a.checkInTime ? new Date(a.checkInTime).toISOString() : null,
        checkOutTime: a.checkOutTime
          ? new Date(a.checkOutTime).toISOString()
          : null,
        ended,
        completed: ended && checkedOut && !autoCheckedOut,
        autoCheckedOut,
        attended,
        late: attended && lateMinutes > 0,
        lateMinutes,
        earlyArrivalMinutes: deltas?.earlyArrivalMinutes ?? 0,
        overtimeMinutes: deltas?.overtimeMinutes ?? 0,
      });
    }
    return rows;
  }

  /**
   * Home chủ — popup chi tiết của thẻ "Vận hành & Hiệu suất". Dùng chung
   * collectOperationShifts với thẻ summary nên các dòng đối chiếu chính xác với
   * số trên thẻ. Người đã nghỉ (hồ sơ xoá mềm) vẫn hiện tên nhờ `withDeleted`.
   * Không trả số điện thoại / hợp đồng / trường nhạy cảm nào khác.
   */
  async getOperationsDetails(params: {
    storeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
    now?: Date;
  }): Promise<OperationsDetailsResponse> {
    const { storeId, from, to } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.requireDateRange(from, to);
    const now = params.now ?? new Date();

    const rows = await this.collectOperationShifts({ storeId, from, to, now });
    const profileIds = [
      ...new Set(rows.map((r) => r.employeeProfileId).filter(Boolean)),
    ];
    const profiles = profileIds.length
      ? await this.employeeProfileRepo.find({
          where: { id: In(profileIds) },
          relations: ['account', 'storeRole', 'department'],
          // Người đã rời đi bị xoá mềm nhưng vẫn phải hiện tên (findProfileIncludingRemoved).
          withDeleted: true,
        })
      : [];
    const byId = new Map(profiles.map((p) => [p.id, p]));

    const items: OperationsDetailItem[] = rows.map((r) => {
      const p = byId.get(r.employeeProfileId);
      return {
        assignmentId: r.assignmentId,
        employeeProfileId: r.employeeProfileId,
        fullName: p?.account?.fullName || 'Nhân viên',
        avatar: p?.account?.avatar || null,
        employeeCode: formatEmployeeCode(r.employeeProfileId),
        departmentName: p?.department?.name ?? null,
        roleName: p?.storeRole?.name ?? null,
        workDate: r.workDate,
        shiftName: r.shiftName,
        startTime: r.startTime,
        endTime: r.endTime,
        checkInTime: r.checkInTime,
        checkOutTime: r.checkOutTime,
        ended: r.ended,
        completed: r.completed,
        autoCheckedOut: r.autoCheckedOut,
        attended: r.attended,
        late: r.late,
        lateMinutes: r.lateMinutes,
        earlyArrivalMinutes: r.earlyArrivalMinutes,
        overtimeMinutes: r.overtimeMinutes,
      };
    });
    // workDate giảm dần, rồi theo tên (vi).
    items.sort((a, b) =>
      a.workDate !== b.workDate
        ? a.workDate < b.workDate
          ? 1
          : -1
        : a.fullName.localeCompare(b.fullName, 'vi'),
    );

    return { from, to, items };
  }

  /**
   * Home chủ — popup "Biến động nhân sự". joined = người có joined_at trong kỳ,
   * left = người có left_at (cũ thì deleted_at) trong kỳ, theo ngày lịch Việt
   * Nam (bao cả hai đầu). Bỏ hồ sơ PENDING (đơn ứng tuyển chưa duyệt).
   *
   * joined_at / left_at / deleted_at là `timestamp` KHÔNG kèm vùng, lưu giờ
   * tường VN (máy chủ chạy giờ VN) — cùng quy ước với getEmployeeOverview. Nên
   * mốc kỳ dựng dạng chuỗi VN mộc ('YYYY-MM-DD 00:00:00') và so trực tiếp, còn
   * `at` trả về được to_char + '+07:00' (không phụ thuộc vùng giờ máy chủ).
   */
  async getStaffMovements(params: {
    storeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
  }): Promise<StaffMovementsResponse> {
    const { storeId, from, to } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.requireDateRange(from, to);

    const start = `${from} 00:00:00`;
    const endExclusive = vnDayAfterMarker(to);
    const [joined, left] = await Promise.all([
      this.loadStaffMovements(storeId, 'p.joined_at', start, endExclusive),
      this.loadStaffMovements(
        storeId,
        'COALESCE(p.left_at, p.deleted_at)',
        start,
        endExclusive,
      ),
    ]);
    return { from, to, joined, left };
  }

  /**
   * SQL thô (như getEmployeeOverview) để: (1) không bị bộ lọc xoá mềm tự thêm,
   * nên người đã nghỉ vẫn ra; (2) so timestamp mộc VN trực tiếp; (3) to_char
   * mốc thời gian + '+07:00' cho `at`. `instant` là biểu thức cột đã kiểm soát
   * (hằng trong code), không phải dữ liệu người dùng.
   */
  private async loadStaffMovements(
    storeId: string,
    instant: string,
    start: string,
    endExclusive: string,
  ): Promise<StaffMovementItem[]> {
    const rows: Array<Record<string, string | null>> =
      await this.employeeProfileRepo.query(
        `SELECT p.id AS "employeeProfileId",
                a.full_name AS "fullName",
                a.avatar AS avatar,
                dept.name AS "departmentName",
                role.name AS "roleName",
                etype.name AS "employeeTypeName",
                to_char(${instant}, 'YYYY-MM-DD"T"HH24:MI:SS') || '+07:00' AS at
           FROM employee_profiles p
           LEFT JOIN accounts a ON a.id = p.account_id
           LEFT JOIN store_roles role ON role.id = p.store_role_id
           LEFT JOIN store_departments dept ON dept.id = p.department_id
           LEFT JOIN store_employee_types etype ON etype.id = p.employee_type_id
          WHERE p.store_id = $1
            AND p.employment_status <> $2
            AND ${instant} >= $3::timestamp
            AND ${instant} < $4::timestamp
          ORDER BY ${instant} DESC`,
        [storeId, EmploymentStatus.PENDING, start, endExclusive],
      );
    return (rows ?? []).map((row) => ({
      employeeProfileId: String(row.employeeProfileId),
      fullName: row.fullName || 'Nhân viên',
      avatar: row.avatar || null,
      employeeCode: formatEmployeeCode(String(row.employeeProfileId)),
      departmentName: row.departmentName ?? null,
      roleName: row.roleName ?? null,
      employeeTypeName: row.employeeTypeName ?? null,
      at: String(row.at),
    }));
  }

  // ── 3b. Home alerts ("Cần xử lý ngay") ────────────────────────────────────

  /**
   * Three owner-facing alerts for the Home "Cần xử lý ngay" card. Owner-scoped
   * (assertOwnerStoreAccess). All reasoning is in Asia/Ho_Chi_Minh and
   * cross-midnight shifts are handled explicitly via resolveShiftBoundaries.
   */
  async getHomeAlerts(params: {
    storeId: string;
    ownerAccountId: string;
    now?: Date;
  }): Promise<HomeAlertsResponse> {
    const { storeId } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    const now = params.now ?? new Date();

    const [understaffed, performance, salaryUsage, pendingApprovals] =
      await Promise.all([
        this.computeUnderstaffedAlert(storeId, params.ownerAccountId, now),
        this.computePerformanceAlert(storeId, params.ownerAccountId, now),
        this.computeSalaryUsageAlert(storeId, now),
        this.countPendingApprovals(storeId),
      ]);

    // `salary` giữ nghĩa cũ (chỉ khi vượt quỹ) để app cũ không hiện "vượt -5%".
    const salary: HomeAlertSalary | null =
      salaryUsage && salaryUsage.estimatedPayment > salaryUsage.salaryFund
        ? {
            overPct: Math.round(
              ((salaryUsage.estimatedPayment - salaryUsage.salaryFund) /
                salaryUsage.salaryFund) *
                100,
            ),
            estimatedPayment: salaryUsage.estimatedPayment,
            salaryFund: salaryUsage.salaryFund,
          }
        : null;

    const count = [understaffed, performance, salary].filter(
      (a) => a !== null,
    ).length;
    const totalCount =
      [understaffed, performance, salaryUsage].filter((a) => a !== null)
        .length + pendingApprovals;
    return {
      count,
      understaffed,
      performance,
      salary,
      salaryUsage,
      pendingApprovals,
      totalCount,
    };
  }

  /** Ngưỡng cảnh báo quỹ lương (% quỹ đã dùng). */
  private static readonly SALARY_USAGE_ALERT_PCT = 90;
  /** Cửa sổ xét ca thiếu người. */
  private static readonly UNDERSTAFFED_HORIZON_DAYS = 7;

  /**
   * Số yêu cầu đang chờ chủ duyệt — PHẢI cùng định nghĩa `pending` của
   * StoresService.getApprovalStats (requests.part.ts): đăng ký ca thuộc chu kỳ
   * ACTIVE/EXPIRED, đổi ca, nghỉ phép, bổ sung công/tăng ca, ca tuỳ chỉnh.
   * Không inject StoresService (tránh vòng phụ thuộc) nên lặp lại truy vấn đếm.
   * Mỗi nguồn best-effort: lỗi một nguồn đếm 0, không làm hỏng home-alerts.
   */
  private async countPendingApprovals(storeId: string): Promise<number> {
    const safe = async (fn: () => Promise<number>): Promise<number> => {
      try {
        return Number(await fn()) || 0;
      } catch {
        return 0;
      }
    };
    const counts = await Promise.all([
      safe(() =>
        this.shiftAssignmentRepo.count({
          where: {
            status: ShiftAssignmentStatus.PENDING,
            shiftSlot: {
              cycle: {
                status: In([WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED]),
              },
              workShift: { storeId },
            },
          },
        }),
      ),
      safe(() =>
        this.shiftChangeRequestRepo.count({
          where: { storeId, status: ShiftChangeRequestStatus.PENDING },
        }),
      ),
      safe(() =>
        this.leaveRequestRepo.count({
          where: { storeId, status: LeaveRequestStatus.PENDING },
        }),
      ),
      safe(async () =>
        this.bonusWorkRequestRepo
          ? this.bonusWorkRequestRepo.count({
              where: { storeId, status: BonusWorkRequestStatus.PENDING },
            })
          : 0,
      ),
      safe(async () => {
        const rows: Array<{ pending: number }> = await this.storeRepo.query(
          `SELECT COUNT(*)::int AS pending FROM custom_shift_requests
           WHERE store_id = $1 AND status = 'PENDING'`,
          [storeId],
        );
        return Number(rows?.[0]?.pending || 0);
      }),
    ]);
    return counts.reduce((sum, n) => sum + n, 0);
  }

  /**
   * Nearest shift slot, within the next 7 days and not yet ended (VN,
   * cross-midnight aware), that is still understaffed (assigned < required).
   */
  private async computeUnderstaffedAlert(
    storeId: string,
    ownerAccountId: string,
    now: Date,
  ): Promise<HomeAlertUnderstaffed | null> {
    // Start one VN day earlier so a cross-midnight shift that began yesterday
    // and has not ended yet (e.g. 22:00→05:00) is still considered.
    const fromVn = vnDateString(new Date(now.getTime() - 24 * 60 * 60 * 1000));
    const horizon =
      now.getTime() +
      ShiftAggregationService.UNDERSTAFFED_HORIZON_DAYS * 24 * 60 * 60 * 1000;
    const toVn = vnDateString(new Date(horizon));
    const { data } = await this.getShiftSlots({
      storeId,
      ownerAccountId,
      from: fromVn,
      to: toVn,
      limit: 500,
    });
    const candidates = data
      .map((slot) => {
        const { start, end } = resolveShiftBoundaries(
          slot.workDate,
          slot.startTime,
          slot.endTime,
        );
        return { slot, start, end };
      })
      .filter(
        (c) =>
          c.start !== null &&
          c.end !== null &&
          // not yet ended
          c.end.getTime() > now.getTime() &&
          // starts within the horizon (ongoing slots have start <= now)
          c.start.getTime() <= horizon &&
          // still short-staffed
          (c.slot.insufficientCount ?? 0) > 0,
      )
      .sort((a, b) => a.start!.getTime() - b.start!.getTime());

    if (candidates.length === 0) return null;
    const nearest = candidates[0];
    return {
      date: nearest.slot.workDate,
      startTime: nearest.slot.startTime,
      endTime: nearest.slot.endTime,
      missingCount: nearest.slot.insufficientCount,
      totalUnderstaffedSlots: candidates.length,
    };
  }

  /**
   * Task-completion rate this ISO week (Mon→today) vs the previous FULL week
   * (Mon→Sun). dropPct is the percentage-point fall, 1 decimal; alert only when
   * it fell and both weeks actually had due shifts (otherwise the rate is noise).
   */
  private async computePerformanceAlert(
    storeId: string,
    ownerAccountId: string,
    now: Date,
  ): Promise<HomeAlertPerformance | null> {
    const todayVn = vnDateString(now);
    const mondayThisWeek = this.vnMondayOfWeek(todayVn);
    const prevMonday = this.addVnDays(mondayThisWeek, -7);
    const prevSunday = this.addVnDays(mondayThisWeek, -1);

    const [current, previous] = await Promise.all([
      this.getOperationsSummary({
        storeId,
        ownerAccountId,
        from: mondayThisWeek,
        to: todayVn,
        now,
      }),
      this.getOperationsSummary({
        storeId,
        ownerAccountId,
        from: prevMonday,
        to: prevSunday,
        now,
      }),
    ]);

    if (
      current.dueShifts <= 0 ||
      previous.dueShifts <= 0 ||
      current.taskCompletionRate === null ||
      previous.taskCompletionRate === null
    ) {
      return null;
    }
    const dropPct =
      Math.round((previous.taskCompletionRate - current.taskCompletionRate) * 10) /
      10;
    if (dropPct <= 0) return null;
    return {
      dropPct,
      currentRate: current.taskCompletionRate,
      previousRate: previous.taskCompletionRate,
    };
  }

  /**
   * Estimated payroll vs salary fund for the current VN month — the same
   * per-store numbers HomeSalaryCostCard shows. No alert if the fund is unset.
   */
  private async computeSalaryUsageAlert(
    storeId: string,
    now: Date,
  ): Promise<HomeAlertSalaryUsage | null> {
    if (!this.monthlyPayrollRepo) return null;
    const monthMarker = toMonthMarker(vnMonthOf(now));
    const payroll = await this.monthlyPayrollRepo.findOne({
      where: { storeId, month: monthMarker },
    });
    if (!payroll) return null;
    const estimatedPayment = Number(payroll.estimatedPayment || 0);
    const salaryFund = Number(payroll.salaryFund || 0);
    if (salaryFund <= 0) return null;
    const ratioPct = (estimatedPayment / salaryFund) * 100;
    // So ngưỡng trên tỉ lệ thật (không làm tròn) để 89.6% không bật cảnh báo.
    if (ratioPct < ShiftAggregationService.SALARY_USAGE_ALERT_PCT) return null;
    const usedPct = Math.round(ratioPct);
    const overBudget = estimatedPayment >= salaryFund;
    return {
      usedPct,
      overBudget,
      overPct: Math.max(0, usedPct - 100),
      estimatedPayment,
      salaryFund,
    };
  }

  /** Monday ('YYYY-MM-DD') of the ISO week containing the given VN date. */
  private vnMondayOfWeek(dateVn: string): string {
    const d = new Date(`${dateVn}T00:00:00Z`);
    const dow = d.getUTCDay(); // 0=Sun..6=Sat
    const isoDow = dow === 0 ? 7 : dow;
    return this.addVnDays(dateVn, -(isoDow - 1));
  }

  /** Add whole days to a 'YYYY-MM-DD' date, returning 'YYYY-MM-DD'. */
  private addVnDays(dateVn: string, days: number): string {
    const d = new Date(`${dateVn}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  // ── 4. Month Summary ─────────────────────────────────────────────────────

  async getMonthSummary(params: {
    storeId: string;
    year: number;
    month: number;
    ownerAccountId: string;
  }): Promise<MonthSummaryResponse> {
    const { storeId, year, month } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    if (!Number.isInteger(year) || year < 2000 || year > 2200 || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('Năm hoặc tháng không hợp lệ');
    }
    const daysOff = await this.loadDaysOff(storeId);
    const wageRules = await this.loadWageRules(storeId);
    const lastDay = new Date(year, month, 0).getDate();
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    const slots = await this.shiftSlotRepo
      .createQueryBuilder('slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoinAndSelect('slot.assignments', 'sa')
      .leftJoinAndSelect('sa.employee', 'emp')
      .leftJoinAndSelect('emp.contracts', 'contract', 'contract.isActive = true')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .getMany();
    // Approved requests, as on the day calendar: absence → no pay or hours;
    // late / early / overtime → the hours in force.
    const effects = await this.loadShiftRequestEffects(
      storeId,
      slots.flatMap((slot) =>
        (slot.assignments || [])
          .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
          .map((assignment) => ({ assignment, slot })),
      ),
    );

    let sufficientShifts = 0;
    let insufficientShifts = 0;
    let seriousInsufficientShifts = 0;
    const insufficientTypes = new Set<string>();
    const insufficientWeekdays = new Set<string>();
    const seriousTypes = new Set<string>();
    const seriousWeekdays = new Set<string>();
    let totalSalary = 0;
    let totalMinutes = 0;

    for (const slot of slots) {
      const required = slot.maxStaff ?? slot.workShift?.defaultMaxStaff ?? 0;
      const activeAssignments = (slot.assignments || []).filter(
        (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
      );
      const assigned = activeAssignments.length;
      const insufficientCount = Math.max(0, required - assigned);
      const ratio = required > 0 ? insufficientCount / required : 0;
      const shiftType = this.inferShiftType(
        slot.workShift?.shiftName || '',
        slot.workShift?.startTime || '',
      );

      const worked = activeAssignments.filter((a) => !effects.get(a.id)?.onLeave);
      totalSalary += worked.reduce(
        (sum, a) =>
          sum +
          this.estimateAssignmentSalary(
            a,
            slot,
            daysOff,
            changedPlannedHours(effects.get(a.id)),
            wageRules,
          ),
        0,
      );
      totalMinutes += worked.reduce(
        (sum, a) =>
          sum +
          (a.workedMinutes && a.workedMinutes > 0
            ? this.assignmentHours(a, slot)
            : (changedPlannedHours(effects.get(a.id)) ?? this.assignmentHours(a, slot))) *
            60,
        0,
      );

      if (insufficientCount === 0) {
        sufficientShifts++;
      } else if (ratio >= 0.5) {
        seriousInsufficientShifts++;
        seriousTypes.add(shiftType);
        if (slot.dayOfWeek) seriousWeekdays.add(slot.dayOfWeek);
      } else {
        insufficientShifts++;
        insufficientTypes.add(shiftType);
        if (slot.dayOfWeek) insufficientWeekdays.add(slot.dayOfWeek);
      }
    }

    return {
      sufficientShifts,
      insufficientShifts,
      insufficientDetail: {
        types: Array.from(insufficientTypes),
        weekdays: Array.from(insufficientWeekdays).map(
          (d) => DAY_SHORT_VI[d] || d,
        ),
      },
      seriousInsufficientShifts,
      seriousInsufficientDetail: {
        types: Array.from(seriousTypes),
        weekdays: Array.from(seriousWeekdays).map((d) => DAY_SHORT_VI[d] || d),
      },
      totalSalary,
      totalHours: Math.round(totalMinutes / 60),
    };
  }

  // ── 5. Gợi ý nhân viên ──────────────────────────────────────────────────

  async getShiftSuggestions(params: {
    storeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
    limit?: number;
  }): Promise<ShiftSuggestion[]> {
    const { storeId, from, to, limit = 3 } = params;
    await this.assertOwnerStoreAccess(storeId, params.ownerAccountId);
    this.requireDateRange(from, to);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new BadRequestException('Giới hạn gợi ý không hợp lệ');
    }

    // Lấy các slot thiếu nhân viên
    const insufficientRaw = await this.shiftSlotRepo
      .createQueryBuilder('slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin(
        'slot.assignments',
        'sa',
        'sa.status != :cancelledAssignmentStatus',
        { cancelledAssignmentStatus: ShiftAssignmentStatus.CANCELLED },
      )
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere(
        'COALESCE(slot.maxStaff, ws.defaultMaxStaff) IS NOT NULL',
      )
      .groupBy('slot.id')
      .addGroupBy('ws.id')
      // Quoted aliases: Postgres folds bare ones to lower case, and
      // raw.workDate / raw.ws_shiftName then read undefined (", undef").
      .select([
        'slot.id as "id"',
        // As text: a raw `date` is a Date at local midnight, which
        // formatDateVn's toISOString() shifts to the day before in UTC+7.
        `TO_CHAR(slot.workDate, 'YYYY-MM-DD') as "workDate"`,
        'slot.dayOfWeek as "dayOfWeek"',
        'COALESCE(slot.maxStaff, ws.defaultMaxStaff) as "maxStaff"',
        'slot.workShiftId as "workShiftId"',
        'slot.startTime as "slotStartTime"',
        'slot.endTime as "slotEndTime"',
        'ws.shiftName as "ws_shiftName"',
        'ws.startTime as "ws_startTime"',
        'COUNT(sa.id) as "assignedCount"',
      ])
      .having('COALESCE(slot.maxStaff, ws.defaultMaxStaff) > COUNT(sa.id)')
      .orderBy('slot.workDate', 'ASC')
      .addOrderBy('ws.startTime', 'ASC')
      .addOrderBy('slot.id', 'ASC')
      .limit(MAX_SUGGESTION_SLOTS + 1)
      .getRawMany();

    if (!insufficientRaw || insufficientRaw.length === 0) return [];
    if (insufficientRaw.length > MAX_SUGGESTION_SLOTS) {
      throw new BadRequestException(
        `Khoảng thời gian có quá nhiều ca thiếu người (tối đa ${MAX_SUGGESTION_SLOTS}). Vui lòng thu hẹp phạm vi`,
      );
    }

    // Lấy candidate employees
    const candidatesQb = this.employeeProfileRepo
      .createQueryBuilder('emp')
      .leftJoinAndSelect('emp.account', 'account')
      .leftJoinAndSelect('emp.storeRole', 'role')
      .where('emp.storeId = :storeId', { storeId })
      .andWhere('emp.employmentStatus = :status', {
        status: EmploymentStatus.ACTIVE,
      })
      .orderBy('emp.createdAt', 'ASC')
      .addOrderBy('emp.id', 'ASC')
      .take(MAX_SUGGESTION_CANDIDATES);
    const candidates = await candidatesQb.getMany();
    if (candidates.length === MAX_SUGGESTION_CANDIDATES) {
      const probe = await candidatesQb.skip(MAX_SUGGESTION_CANDIDATES).take(1).getMany();
      if (probe.length > 0) {
        throw new BadRequestException(
          `Cửa hàng có quá nhiều nhân viên để tạo gợi ý (tối đa ${MAX_SUGGESTION_CANDIDATES}). Vui lòng thu hẹp phạm vi`,
        );
      }
    }

    if (candidates.length === 0) return [];

    // Lấy employee đang nghỉ phép trong khoảng thời gian
    const onLeave = await this.leaveRequestRepo
      .createQueryBuilder('lr')
      .where('lr.storeId = :storeId', { storeId })
      .andWhere('lr.status = :approved', { approved: 'APPROVED' })
      .andWhere('lr.startDate <= :to', { to })
      .andWhere('lr.endDate >= :from', { from })
      .getMany();
    const onLeaveIds = new Set(onLeave.map((lr) => lr.employeeProfileId));

    // Lấy tất cả assignments trong khoảng để loại trừ employee đã được gán
    const existingAssignments = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .select('sa.employeeId', 'employeeId')
      .addSelect('sa.shiftSlotId', 'shiftSlotId')
      .getRawMany();

    const suggestions: ShiftSuggestion[] = [];

    for (const raw of insufficientRaw) {
      const slotAssigned = new Set(
        existingAssignments
          .filter((a: any) => (a.shiftSlotId ?? a.sa_shiftSlotId) === raw.id)
          .map((a: any) => a.employeeId ?? a.sa_employeeId),
      );

      const eligible = candidates.filter(
        (c) => !slotAssigned.has(c.id) && !onLeaveIds.has(c.id),
      );
      if (eligible.length === 0) continue;
      // Candidate rows are ordered by createdAt/id above. Score only a stable
      // prefix so large stores cannot fan out unbounded DB work per slot while
      // still returning useful suggestions instead of rejecting the request.
      const scoredEligible = eligible.slice(0, MAX_SCORED_SUGGESTION_CANDIDATES);

      const shiftType = this.inferShiftType(
        raw.ws_shiftName || '',
        raw.ws_startTime || '',
      );
      const dayLabel = `${DAY_FULL_VI[raw.dayOfWeek || ''] || raw.dayOfWeek || ''}, ${this.formatDateVn(raw.workDate).slice(0, 5)}`;

      // Chấm điểm
      const scored = await this.scoreCandidates(
        scoredEligible,
        {
          id: raw.id,
          workDate: raw.workDate,
          dayOfWeek: raw.dayOfWeek,
          workShift: {
            shiftName: raw.ws_shiftName || '',
            startTime: raw.ws_startTime || '',
          },
          assignments: [],
        } as any,
        from,
        to,
      );

      for (const c of scored.slice(0, limit)) {
        suggestions.push({
          shiftSlotId: raw.id,
          dayLabel,
          shiftType,
          employee: {
            id: c.id,
            name: (c as any).account?.fullName || 'Nhân viên',
            code: c.id.slice(0, 8).toUpperCase(),
          },
          matchPercent: c.matchPercent,
          reason: c.reason,
          reasonSub: c.reasonSub,
        });
      }
    }

    return suggestions
      .sort((a, b) => b.matchPercent - a.matchPercent)
      .slice(0, limit * 3);
  }

  // ── 6. Lịch nhân viên grid ────────────────────────────────────────────────

  async getEmployeeScheduleGrid(params: {
    storeId: string;
    employeeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
  }): Promise<EmployeeScheduleGridResponse | null> {
    const { storeId, employeeId, from, to } = params;
    await this.assertEmployeeCalendarAccess(storeId, employeeId, params.ownerAccountId);
    this.requireDateRange(from, to);

    const emp = await this.employeeProfileRepo
      .createQueryBuilder('emp')
      .leftJoinAndSelect('emp.account', 'account')
      .leftJoinAndSelect('emp.storeRole', 'role')
      .leftJoinAndSelect('emp.employeeType', 'empType')
      .where('emp.id = :employeeId', { employeeId })
      .andWhere('emp.storeId = :storeId', { storeId })
      .getOne();

    if (!emp) return null;
    const daysOff = await this.loadDaysOff(storeId);
    const wageRules = await this.loadWageRules(storeId);

    // A rehired employee's grid (staff calendar and income cards, owner
    // per-employee grid) shows only the current stint: shifts from the VN
    // date the stint started, the same boundary payroll uses.
    const stintStart = stintStartVnDate(emp.joinedAt);

    const assignmentQuery = this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoinAndSelect('sa.employee', 'saEmp')
      .leftJoinAndSelect('saEmp.contracts', 'contract', 'contract.isActive = true')
      .leftJoin('slot.cycle', 'cycle')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status IN (:...statuses)', {
        statuses: [
          ShiftAssignmentStatus.APPROVED,
          ShiftAssignmentStatus.CONFIRMED,
          ShiftAssignmentStatus.COMPLETED,
        ],
      });
    if (stintStart) {
      assignmentQuery.andWhere('slot.workDate >= :stintStart', { stintStart });
    }
    const assignments = await assignmentQuery
      .orderBy('slot.workDate', 'ASC')
      .getMany();

    const leaveQuery = this.leaveRequestRepo
      .createQueryBuilder('leave')
      .where('leave.employeeProfileId = :employeeId', { employeeId })
      .andWhere('leave.status = :status', { status: LeaveRequestStatus.APPROVED })
      .andWhere('leave.startDate <= :to', { to })
      .andWhere('leave.endDate >= :from', { from });
    // Leave approved in a previous stint does not belong to this one.
    const leaveFloor = stintFloor(emp.joinedAt);
    if (leaveFloor) {
      leaveQuery.andWhere('leave.createdAt >= :leaveFloor', { leaveFloor });
    }
    const approvedLeaves = await leaveQuery.getMany();

    const dateRange = this.getDateRange(from, to);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(new Date());
    const nowMs = Date.now();

    const onLeaveOf = (a: ShiftAssignment) => {
      const dateStr = String(a.shiftSlot?.workDate ?? '').slice(0, 10);
      return approvedLeaves.some((leave) => leaveCoversShift(leave, dateStr, a.id));
    };
    const earned = await this.computeEarnedSalaries(assignments, daysOff, wageRules);

    // Approved late arrival / early leave / overtime: the times in force.
    const requestEffects = await this.loadShiftRequestEffects(
      storeId,
      assignments
        .filter((a) => a.shiftSlot && a.status !== ShiftAssignmentStatus.CANCELLED)
        .map((assignment) => ({ assignment, slot: assignment.shiftSlot })),
    );
    const presentShift = (a: ShiftAssignment, dateStr: string) => {
      const onLeave = onLeaveOf(a);
      const effect = requestEffects.get(a.id);
      const planned = changedPlannedHours(effect) ?? null;
      const isAbsent = this.isAbsentAssignment(a, onLeave, nowMs);
      const completed = a.status === ShiftAssignmentStatus.COMPLETED;
      const earnedSalary = completed ? (earned.get(a.id)?.amount ?? 0) : null;
      // Not paid: absent, or covered by an approved leave without a check-in.
      const unpaid = isAbsent || (onLeave && !a.checkInTime);
      const minutes = unpaid
        ? 0
        : completed
          ? Math.max(0, Math.round(Number(a.workedMinutes) || 0))
          : planned != null
            ? Math.round(planned * 60)
            : this.assignmentMinutes(a);
      const hours = unpaid
        ? 0
        : completed
          ? Math.round((minutes / 60) * 10) / 10
          : planned != null
            ? Math.round(planned * 10) / 10
            : this.assignmentHours(a);
      const salary = unpaid
        ? 0
        : completed
          ? (earnedSalary ?? 0)
          : this.estimateAssignmentSalary(
              a,
              undefined,
              daysOff,
              planned ?? undefined,
              wageRules,
            );
      const scheduledStart =
        a.shiftSlot?.startTime || a.shiftSlot?.workShift?.startTime || '';
      const scheduledEnd =
        a.shiftSlot?.endTime || a.shiftSlot?.workShift?.endTime || '';
      return {
        id: a.shiftSlotId,
        assignmentId: a.id,
        slotId: a.shiftSlotId,
        type: this.inferShiftType(
          a.shiftSlot?.workShift?.shiftName || '',
          a.shiftSlot?.workShift?.startTime || '',
        ),
        shiftName: a.shiftSlot?.workShift?.shiftName || 'Ca làm',
        // In force after an approved late arrival / early leave ("HH:mm").
        startTime: effect?.effectiveStartTime ?? scheduledStart,
        endTime: effect?.effectiveEndTime ?? scheduledEnd,
        scheduledStartTime: scheduledStart,
        scheduledEndTime: scheduledEnd,
        overtimeEndTime: effect?.overtimeEndTime ?? null,
        requests: effect?.requests ?? [],
        hours,
        minutes,
        salary,
        status: a.status,
        location: a.shiftSlot?.location || null,
        attendanceStatus: a.attendanceStatus ?? null,
        onLeave,
        earnedSalary,
        earningsPending: completed ? (earned.get(a.id)?.pending ?? false) : false,
        isAbsent,
        attendanceLabel: this.attendanceLabel(a, onLeave, isAbsent),
        _dateStr: dateStr,
        _unpaid: unpaid,
        _completed: completed,
      };
    };

    const schedule: EmployeeScheduleDay[] = dateRange.map((date) => {
      const dateStr = date.toISOString().split('T')[0];
      const dayAssignments = assignments.filter(
        (a) => a.shiftSlot?.workDate === dateStr,
      );
      const dayOfWeek = new Date(dateStr)
        .toLocaleDateString('en-US', { weekday: 'long' })
        .toUpperCase();
      const shifts = dayAssignments.map((a) => presentShift(a, dateStr));

      return {
        date: dateStr,
        dateNumber: date.getDate(),
        dayName: DAY_SHORT_VI[dayOfWeek] || dayOfWeek,
        isToday: dateStr === today,
        // Ngày dạng YYYY-MM-DD nên so sánh chuỗi là so sánh ngày.
        isOnLeave: approvedLeaves.some(
          (leave) =>
            String(leave.startDate).slice(0, 10) <= dateStr &&
            String(leave.endDate).slice(0, 10) >= dateStr,
        ),
        shifts: shifts.map(
          ({ _dateStr, _unpaid, _completed, ...shift }) => shift,
        ),
        earnedTotal: shifts.reduce(
          (sum, shift) => sum + (shift.earnedSalary ?? 0),
          0,
        ),
      };
    });

    const allShifts = assignments.map((a) =>
      presentShift(a, String(a.shiftSlot?.workDate ?? '').slice(0, 10)),
    );
    const counted = allShifts.filter((shift) => !shift._unpaid);
    const totalHours = counted.reduce((sum, shift) => sum + (shift.hours || 0), 0);
    const totalMinutes = counted.reduce((sum, shift) => sum + shift.minutes, 0);
    const workedMinutes = counted
      .filter((shift) => shift._completed)
      .reduce((sum, shift) => sum + shift.minutes, 0);
    const workingDays = new Set(counted.map((shift) => shift._dateStr)).size;
    const totalSalary = counted.reduce((sum, shift) => sum + shift.salary, 0);
    const totalEarned = allShifts.reduce(
      (sum, shift) => sum + (shift.earnedSalary ?? 0),
      0,
    );

    return {
      employee: {
        id: emp.id,
        name: emp.account?.fullName || 'Nhân viên',
        code: emp.id.slice(0, 8).toUpperCase(),
        position: (emp as any).storeRole?.name || 'Nhân viên',
        employmentType: (emp as any).employeeType?.name || 'Nhân viên',
        avatar: emp.account?.avatar || null,
      },
      schedule,
      summary: {
        totalHoursPerWeek: Math.round(totalHours * 10) / 10,
        totalMinutes,
        workedMinutes,
        daysPerWeek: workingDays,
        salaryPerWeek: Math.round(totalSalary),
        earnedPerWeek: Math.round(totalEarned),
      },
    };
  }

  // ── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * Số giờ theo lịch của 1 slot (không phải giờ thực làm).
   * Dùng cho ước tính lương HOUR và tổng-giờ-dự-kiến. Xử lý ca qua nửa đêm.
   */
  private slotDurationMinutes(slot?: ShiftSlot | null): number {
    if (!slot) return 0;
    const startTime = slot.startTime || slot.workShift?.startTime || '';
    const endTime = slot.endTime || slot.workShift?.endTime || '';
    if (!startTime || !endTime) return 0;
    const start = new Date(`1970-01-01T${startTime}Z`).getTime();
    let end = new Date(`1970-01-01T${endTime}Z`).getTime();
    if (Number.isNaN(start) || Number.isNaN(end)) return 0;
    if (end < start) end += 24 * 60 * 60 * 1000;
    return Math.round((end - start) / 60000);
  }

  /** Exact-minute counterpart of assignmentHours (no 0.1 h rounding). */
  private assignmentMinutes(a: ShiftAssignment, slot?: ShiftSlot | null): number {
    if (a.workedMinutes && a.workedMinutes > 0) {
      return Math.round(a.workedMinutes);
    }
    return this.slotDurationMinutes(slot || a.shiftSlot);
  }

  private slotDurationHours(slot?: ShiftSlot | null): number {
    if (!slot) return 0;
    const startTime = slot.startTime || slot.workShift?.startTime || '';
    const endTime = slot.endTime || slot.workShift?.endTime || '';
    if (!startTime || !endTime) return 0;
    const start = new Date(`1970-01-01T${startTime}Z`).getTime();
    let end = new Date(`1970-01-01T${endTime}Z`).getTime();
    if (Number.isNaN(start) || Number.isNaN(end)) return 0;
    if (end < start) end += 24 * 60 * 60 * 1000;
    return Math.round(((end - start) / 3600000) * 10) / 10;
  }

  /**
   * Số giờ của 1 assignment: đã làm → workedMinutes thực; chưa → thời lượng ca theo lịch.
   */
  private assignmentHours(a: ShiftAssignment, slot?: ShiftSlot | null): number {
    if (a.workedMinutes && a.workedMinutes > 0) {
      return Math.round((a.workedMinutes / 60) * 10) / 10;
    }
    return this.slotDurationHours(slot || a.shiftSlot);
  }

  /**
   * Lương 1 assignment theo quy tắc thống nhất:
   *  - Đã check-out (shiftEarnings != null) → lấy shiftEarnings thực đã lưu.
   *  - Chưa → ước tính từ hợp đồng active × thời lượng ca.
   * Công thức ước tính mirror checkOutWithFace (stores.service.ts) để số ước tính
   * trùng khớp với số thực nhận sau khi check-out, không bị nhảy giá trị.
   * MONTH chia cho số ngày công chuẩn của tháng (theo ngày nghỉ của cửa hàng)
   * chứa slot.workDate (tháng Việt Nam, không phải thời điểm hiện tại).
   */
  private estimateAssignmentSalary(
    a: ShiftAssignment,
    slot?: ShiftSlot | null,
    daysOff?: WeekDay[] | null,
    /** Hours planned now (approved late / early / overtime); default: the slot. */
    plannedHours?: number,
    /** The store's wage rates by shift / position / time of day. */
    wageRules: WageRateRule[] = [],
  ): number {
    // Chỉ tính lương khi nhân viên đã đăng ký xong VÀ được duyệt.
    // PENDING (chờ owner duyệt) chưa được cộng vào lương dự kiến.
    if (
      a.status !== ShiftAssignmentStatus.APPROVED &&
      a.status !== ShiftAssignmentStatus.CONFIRMED &&
      a.status !== ShiftAssignmentStatus.COMPLETED
    ) {
      return 0;
    }

    if (a.shiftEarnings != null) return Number(a.shiftEarnings);

    const s = slot || a.shiftSlot;
    const contract = (a.employee as any)?.contracts?.find(
      (c: any) => c.isActive,
    );
    const base = Number(contract?.salaryAmount) || 0;
    // Đơn giá theo ca / vị trí / khung giờ, trên giờ theo lịch của ca (giờ
    // đã duyệt đi muộn / về sớm / tăng ca nếu có).
    const unit = wageUnitOf(contract?.paymentType);
    const rate =
      unit && wageRules.length
        ? wageRateForShift({
            rules: wageRules,
            unit,
            fallbackRate: base,
            shift: {
              workShiftId: s?.workShiftId ?? null,
              roleId: (a.employee as any)?.storeRoleId ?? null,
              ...(() => {
                const w = effectiveWindowOf({ ...a, shiftSlot: s ?? a.shiftSlot });
                return { from: w.start, to: w.end };
              })(),
            },
          })
        : base;
    if (!rate) return 0;

    // Same per-shift formula as the check-out path (shift-earnings.utils):
    // MONTH is the monthly salary over the store's standard working days of
    // the slot's Vietnam month.
    const workDate = String(s?.workDate ?? '').slice(0, 10);
    return (
      calculateShiftEarnings({
        paymentType: contract.paymentType,
        baseSalary: rate,
        hours: plannedHours ?? this.slotDurationHours(s),
        referenceDate: vnMiddayInstant(workDate),
        workingDaysInMonth: this.workingDaysFor(workDate, daysOff),
      }) ?? 0
    );
  }

  /**
   * The wage rate and payment type `estimateAssignmentSalary` would use for an
   * assignment — the active contract's rate, moved by the store's wage rates
   * for the shift / position / time of day. Read-only sibling of that method
   * (kept separate so it stays untouched), used to price one shift's overtime.
   */
  private assignmentWageRate(
    a: ShiftAssignment,
    slot: ShiftSlot | null | undefined,
    wageRules: WageRateRule[] = [],
  ): { rate: number; paymentType: string | null } {
    const s = slot || a.shiftSlot;
    const contract = (a.employee as any)?.contracts?.find(
      (c: any) => c.isActive,
    );
    if (!contract) return { rate: 0, paymentType: null };
    const base = Number(contract?.salaryAmount) || 0;
    const unit = wageUnitOf(contract?.paymentType);
    const rate =
      unit && wageRules.length
        ? wageRateForShift({
            rules: wageRules,
            unit,
            fallbackRate: base,
            shift: {
              workShiftId: s?.workShiftId ?? null,
              roleId: (a.employee as any)?.storeRoleId ?? null,
              ...(() => {
                const w = effectiveWindowOf({ ...a, shiftSlot: s ?? a.shiftSlot });
                return { from: w.start, to: w.end };
              })(),
            },
          })
        : base;
    return {
      rate: Number(rate) || 0,
      paymentType: contract.paymentType ?? null,
    };
  }

  /**
   * Overtime pay of one shift (B1), estimated the way the monthly payslip pays
   * overtime. Null unless the shift has an approved overtime request that was
   * actually worked / planned, the employee is not on leave, and there is an
   * active contract with a rate. `rules` are the store's active payroll rules
   * (loaded once per request); only the OVERTIME bonus versions in force on the
   * shift's day and applying to the employee are used.
   */
  private assignmentOvertimeSalary(
    a: ShiftAssignment,
    slot: ShiftSlot,
    effect: ShiftRequestEffects | undefined,
    rules: StorePayrollRule[],
    daysOff: WeekDay[] | null | undefined,
    wageRules: WageRateRule[],
  ): number | null {
    const overtimeRequests = (effect?.requests ?? []).filter(
      (r) => r.kind === 'OVERTIME',
    );
    const hasOvertime =
      !!effect?.overtimeEndTime && overtimeRequests.length > 0 && !effect?.onLeave;
    if (!hasOvertime) return null;

    const { rate, paymentType } = this.assignmentWageRate(a, slot, wageRules);
    if (rate <= 0) return null;

    const window = effectiveWindowOf({ ...a, shiftSlot: slot });
    const plannedMinutes =
      window.start && window.end
        ? Math.max(
            0,
            Math.round((window.end.getTime() - window.start.getTime()) / 60000),
          )
        : 0;

    // Minutes of overtime M: after check-out, exactly what payroll credits
    // (shiftExtraMinutes over the effective window, capped by worked minutes);
    // before check-out, the approved overtime span (the last span, as
    // plannedHours uses — never summed across spans).
    let overtimeMinutes = 0;
    if (a.checkInTime && a.checkOutTime) {
      overtimeMinutes = shiftExtraMinutes(
        {
          checkInTime: a.checkInTime,
          checkOutTime: a.checkOutTime,
          windowStart: window.start,
          windowEnd: window.end,
        } as any,
        Number(a.workedMinutes) || 0,
      ).overtime;
    } else {
      const last = overtimeRequests[overtimeRequests.length - 1];
      overtimeMinutes = Number(last?.minutes) || 0;
    }

    const workDate = String(slot.workDate ?? '').slice(0, 10);
    const overtimeRules = rulesApplyingTo(
      (rules ?? []).filter(
        (r) =>
          r.category === PayrollRuleCategory.BONUS &&
          r.code === PayrollRuleCode.OVERTIME &&
          (r.validFrom == null || String(r.validFrom).slice(0, 10) <= workDate) &&
          (r.validTo == null || String(r.validTo).slice(0, 10) > workDate),
      ),
      a.employeeId,
    );

    return estimateShiftOvertimePay({
      paymentType,
      rate,
      standardWorkingDays: this.workingDaysFor(workDate, daysOff),
      plannedMinutes,
      overtimeMinutes,
      rules: overtimeRules,
    });
  }

  /**
   * Approved, never checked in, not on approved leave, and either marked
   * ABSENT or past its end: payroll counts it absent and pays nothing.
   */
  private isAbsentAssignment(
    a: ShiftAssignment,
    onLeave: boolean,
    nowMs: number,
  ): boolean {
    if (a.status !== ShiftAssignmentStatus.APPROVED || a.checkInTime || onLeave) {
      return false;
    }
    if (a.attendanceStatus === AttendanceStatus.ABSENT) return true;
    const slot = a.shiftSlot;
    const { end } = resolveShiftBoundaries(
      String(slot?.workDate ?? '').slice(0, 10),
      slot?.startTime || slot?.workShift?.startTime,
      slot?.endTime || slot?.workShift?.endTime,
    );
    return end !== null && end.getTime() <= nowMs;
  }

  /** Short attendance text for the calendar (see EmployeeScheduleDay). */
  private attendanceLabel(
    a: ShiftAssignment,
    onLeave: boolean,
    isAbsent: boolean,
  ): string | null {
    if (isAbsent) return 'Nghỉ không phép';
    if (onLeave && !a.checkInTime) return 'Nghỉ phép';
    switch (a.attendanceStatus) {
      case AttendanceStatus.FORGOT_CHECKOUT:
        return 'Quên chấm công ra';
      case AttendanceStatus.LATE_AND_EARLY:
        return 'Đi trễ · Về sớm';
      case AttendanceStatus.LATE:
        return a.checkInTime && !a.checkOutTime ? 'Đang làm việc' : 'Đi trễ';
      case AttendanceStatus.EARLY:
        return 'Về sớm';
      case AttendanceStatus.ABSENT:
        return 'Nghỉ không phép';
      default:
        break;
    }
    if (a.checkInTime && !a.checkOutTime) return 'Đang làm việc';
    if (a.status === ShiftAssignmentStatus.COMPLETED) return 'Đúng giờ';
    return null;
  }

  /**
   * Earned pay of every COMPLETED assignment, as payroll computes it: the
   * stored `shiftEarnings` (written by the check-out payroll job); when not
   * stored yet, the same calculateShiftEarnings call the job makes — worked
   * hours, the month's rate (latest salary adjustment of that month, else the
   * contract), the store's working days, and for MONTH the day-owner rule
   * (only the earliest completed shift of a day carries the day rate).
   */
  private async computeEarnedSalaries(
    assignments: ShiftAssignment[],
    daysOff: WeekDay[] | null,
    wageRules: WageRateRule[] = [],
  ): Promise<Map<string, { amount: number; pending: boolean }>> {
    const result = new Map<string, { amount: number; pending: boolean }>();
    const completed = assignments.filter(
      (a) => a.status === ShiftAssignmentStatus.COMPLETED,
    );
    const pending = completed.filter((a) => a.shiftEarnings == null);
    for (const a of completed) {
      if (a.shiftEarnings != null) {
        result.set(a.id, { amount: Math.round(Number(a.shiftEarnings) || 0), pending: false });
      }
    }
    if (!pending.length) return result;

    const owners = pickDayOwnerAssignmentIds(
      completed.map((a) => ({
        id: a.id,
        workDate: String(a.shiftSlot?.workDate ?? '').slice(0, 10),
        status: a.status,
        checkInTime: a.checkInTime,
      })),
    );
    // Salary adjustments of the months involved (bounded: the grid range).
    const employeeId = pending[0].employeeId;
    const monthKeys = [
      ...new Set(
        pending
          .map((a) => vnMonthOfDateString(String(a.shiftSlot?.workDate ?? '')))
          .filter((m): m is NonNullable<typeof m> => !!m)
          .map((m) => m.key),
      ),
    ];
    const rateByMonth = new Map<string, number>();
    if (this.salaryAdjustmentRepo && employeeId && monthKeys.length) {
      for (const key of monthKeys) {
        const month = vnMonthOfDateString(key)!;
        const adjustment = await this.salaryAdjustmentRepo.findOne({
          where: { employeeProfileId: employeeId, effectiveMonth: toMonthMarker(month) },
          order: { createdAt: 'DESC' },
        });
        if (adjustment) {
          const rate = Number(adjustment.newSalary);
          if (Number.isFinite(rate)) rateByMonth.set(key, rate);
        }
      }
    }

    for (const a of pending) {
      const contract = (a.employee as any)?.contracts?.find((c: any) => c.isActive);
      const workDate = String(a.shiftSlot?.workDate ?? '').slice(0, 10);
      const monthKey = vnMonthOfDateString(workDate)?.key;
      const adjusted = monthKey ? rateByMonth.get(monthKey) : undefined;
      const contractRate = adjusted ?? (Number(contract?.salaryAmount) || 0);
      // Đơn giá theo ca / vị trí / khung giờ, như số lưu lúc ra ca.
      const unit = wageUnitOf(contract?.paymentType);
      const window = effectiveWindowOf(a);
      const rate =
        unit && wageRules.length
          ? wageRateForShift({
              rules: wageRules,
              unit,
              fallbackRate: contractRate,
              shift: {
                workShiftId: a.shiftSlot?.workShiftId ?? null,
                roleId: (a.employee as any)?.storeRoleId ?? null,
                ...wageIntervalOf({
                  checkInTime: a.checkInTime,
                  checkOutTime: a.checkOutTime,
                  windowStart: window.start,
                  windowEnd: window.end,
                  workedMinutes: a.workedMinutes,
                }),
              },
            })
          : contractRate;
      const amount = contract
        ? (calculateShiftEarnings({
            paymentType: contract.paymentType,
            baseSalary: rate,
            hours: (Number(a.workedMinutes) || 0) / 60,
            referenceDate: vnMiddayInstant(workDate),
            workingDaysInMonth: this.workingDaysFor(workDate, daysOff),
            countsAsWorkedDay: owners.has(a.id),
          }) ?? 0)
        : 0;
      result.set(a.id, { amount, pending: true });
    }
    return result;
  }

  /** The store's weekly days off (null when it has no shift config). */
  /** Đơn giá theo ca / vị trí / khung giờ của cửa hàng (lỗi đọc: không áp). */
  private async loadWageRules(storeId: string): Promise<WageRateRule[]> {
    if (!this.wageRateRepo) return [];
    try {
      const rows = await this.wageRateRepo.find({ where: { storeId } });
      return rows.map(wageRuleOf);
    } catch {
      return [];
    }
  }

  private async loadDaysOff(storeId: string): Promise<WeekDay[] | null> {
    const config = await this.shiftConfigRepo.findOne({
      where: { storeId },
      select: ['id', 'daysOff'],
    });
    return config?.daysOff ?? null;
  }

  /** Standard working days of the Vietnam month containing `workDate`. */
  private workingDaysFor(
    workDate: string,
    daysOff: WeekDay[] | null | undefined,
  ): number | undefined {
    const month = vnMonthOfDateString(workDate);
    if (!month) return undefined;
    return countWorkingDaysInMonth(month.year, month.monthIndex, daysOff);
  }

  /** Load các rule thưởng/phạt đang active của cửa hàng (mảng rỗng nếu chưa cấu hình). */
  private async loadActivePayrollRules(
    storeId: string,
  ): Promise<StorePayrollRule[]> {
    return this.payrollRuleRepo.find({ where: { storeId, isActive: true } });
  }

  /**
   * Every version of the store's OVERTIME bonus rule that can be in force on a
   * day from `from` on — the current one and the ones an edit retired (valid_to
   * set + soft-deleted), read the way the monthly payslip reads them
   * (loadPayrollRulesForMonth). Without the retired versions a shift dated
   * before a coefficient change would find no rule (the new version starts
   * later) and its overtime pay would drop to the hourly base or 0. Kept apart
   * from loadActivePayrollRules: the FINE rules behind salaryDiff keep reading
   * only the live rows. The per-day choice is made in assignmentOvertimeSalary.
   */
  private async loadOvertimeRuleVersions(
    storeId: string,
    from?: string,
  ): Promise<StorePayrollRule[]> {
    // Like loadWageRules: only an estimate rides on it, so a failed read
    // leaves the overtime pay out instead of failing the whole calendar.
    if (!this.payrollRuleRepo) return [];
    const where = {
      storeId,
      isActive: true,
      category: PayrollRuleCategory.BONUS,
      code: PayrollRuleCode.OVERTIME,
    };
    try {
      const rows = await this.payrollRuleRepo.find({
        where: [
          { ...where, deletedAt: IsNull() },
          { ...where, validTo: from ? MoreThan(from) : Not(IsNull()) },
        ],
        withDeleted: true,
      });
      // An old soft-deleted row without valid_to was removed, not retired.
      return (rows ?? []).filter((rule) => !(rule.deletedAt && !rule.validTo));
    } catch {
      return [];
    }
  }

  private async assertOwnerStoreAccess(storeId: string, ownerAccountId: string): Promise<void> {
    const store = await this.storeRepo.findOne({
      where: { id: storeId },
      select: ['id', 'ownerAccountId'],
    });
    if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
    if (store.ownerAccountId !== ownerAccountId) {
      throw new ForbiddenException('Bạn không có quyền truy cập cửa hàng này');
    }
  }

  private async assertEmployeeCalendarAccess(storeId: string, employeeId: string, accountId: string): Promise<void> {
    const store = await this.storeRepo.findOne({ where: { id: storeId }, select: ['id', 'ownerAccountId'] });
    if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
    if (store.ownerAccountId === accountId) return;
    const profile = await this.employeeProfileRepo.findOne({
      // Read access for any employed member viewing their own calendar
      // (probation and on-leave included), as the store guards allow.
      where: { id: employeeId, storeId, accountId, employmentStatus: In([...EMPLOYED_STATUSES]) },
      select: ['id'],
    });
    if (!profile) throw new ForbiddenException('Bạn chỉ có thể xem lịch của chính mình');
  }

  private validateDateRange(from?: string, to?: string): void {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    if (from && !dateOnly.test(from)) throw new BadRequestException('Ngày bắt đầu không hợp lệ');
    if (to && !dateOnly.test(to)) throw new BadRequestException('Ngày kết thúc không hợp lệ');
    if (from && to && from > to) throw new BadRequestException('Khoảng ngày không hợp lệ');
    for (const value of [from, to]) {
      if (!value) continue;
      const [year, month, day] = value.split('-').map(Number);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
        throw new BadRequestException('Ngày không tồn tại');
      }
    }
    if (from && to) {
      const start = Date.parse(`${from}T00:00:00Z`);
      const end = Date.parse(`${to}T00:00:00Z`);
      if (end - start > 366 * 24 * 60 * 60 * 1000) {
        throw new BadRequestException('Khoảng ngày tối đa là 366 ngày');
      }
    }
  }

  private requireDateRange(from: string | undefined, to: string | undefined): asserts from is string {
    if (!from || !to) throw new BadRequestException('Cần cung cấp ngày bắt đầu và ngày kết thúc');
    this.validateDateRange(from, to);
  }

  /**
   * Chênh lệch lương của 1 ca (thưởng/phạt) theo StorePayrollRule của cửa hàng.
   * Chỉ áp phần PHẠT map được về mức 1 ca: LATE / EARLY / ABSENT (mirror công thức
   * payroll thật trong stores.service.ts). Bonus ATTENDANCE/GENERAL là mức THÁNG,
   * không thuộc 1 ca nên không cộng vào đây.
   * Trả về số âm (phạt) hoặc 0. Ca chưa đi làm (chưa có shiftEarnings) => 0.
   */
  private assignmentSalaryDiff(
    a: ShiftAssignment,
    rules: StorePayrollRule[],
    baseSalary: number,
    slot?: ShiftSlot | null,
    approvedLeaves: EmployeeLeaveRequest[] = [],
  ): number {
    if (a.shiftEarnings == null) return 0; // chưa đi làm
    if (!rules || rules.length === 0) return 0;

    const s = slot || a.shiftSlot;
    // Đếm mức 1 ca: mỗi loại vi phạm tính 1 lần cho ca này.
    const lateCount = (a.lateMinutes || 0) > 0 ? 1 : 0;
    const earlyCount = (a.earlyMinutes || 0) > 0 ? 1 : 0;
    const today = vnDateString();
    const workDate = String(s?.workDate || '').slice(0, 10);
    // Nghỉ có phép (đơn nghỉ cả ngày đã duyệt, hoặc đơn theo giờ gắn đúng ca
    // này) không bao giờ là vắng — cùng quy tắc với bảng lương.
    const absentCount =
      a.status === ShiftAssignmentStatus.APPROVED &&
      !a.checkInTime &&
      (a.attendanceStatus === AttendanceStatus.ABSENT || workDate < today) &&
      !approvedLeaves.some((leave) => leaveCoversShift(leave, workDate, a.id))
        ? 1
        : 0;

    let penalty = 0;
    // Khoản chỉ áp dụng cho một số nhân viên: không ước tính cho người khác.
    for (const rule of rulesApplyingTo(rules, a.employeeId)) {
      if (rule.category !== PayrollRuleCategory.FINE) continue;
      // Khoản v2 (calc_mode) tính theo tháng ở phiếu lương (hệ số × lương giờ,
      // mốc...): không ước tính lại theo từng ca bằng công thức cũ ở đây.
      if (rule.calcMode) continue;
      if (rule.ruleType === 'LATE' && lateCount > 0) {
        penalty +=
          rule.calcType === PayrollCalcType.AMOUNT
            ? Number(rule.value) * lateCount
            : ((baseSalary * Number(rule.value)) / 100) * lateCount;
      }
      if (rule.ruleType === 'EARLY' && earlyCount > 0) {
        penalty +=
          rule.calcType === PayrollCalcType.AMOUNT
            ? Number(rule.value) * earlyCount
            : ((baseSalary * Number(rule.value)) / 100) * earlyCount;
      }
      if (rule.ruleType === 'ABSENT' && absentCount > 0) {
        penalty += Number(rule.value) * absentCount;
      }
    }
    return penalty > 0 ? -Math.round(penalty) : 0;
  }

  /**
   * Đơn nghỉ đã duyệt của các nhân viên chưa check-in trong các ca này, theo
   * nhân viên — để phạt vắng không áp cho ca đang nghỉ có phép.
   */
  private async loadApprovedLeavesForSlots(
    slots: ShiftSlot[],
  ): Promise<Map<string, EmployeeLeaveRequest[]>> {
    const byEmployee = new Map<string, EmployeeLeaveRequest[]>();
    const employeeIds = new Set<string>();
    let from = '';
    let to = '';
    for (const slot of slots) {
      const workDate = String(slot.workDate || '').slice(0, 10);
      for (const a of slot.assignments || []) {
        if (a.status !== ShiftAssignmentStatus.APPROVED || a.checkInTime) continue;
        if (!a.employeeId || !workDate) continue;
        employeeIds.add(a.employeeId);
        if (!from || workDate < from) from = workDate;
        if (!to || workDate > to) to = workDate;
      }
    }
    if (!employeeIds.size) return byEmployee;
    const leaves = await this.leaveRequestRepo.find({
      where: {
        employeeProfileId: In([...employeeIds]),
        status: LeaveRequestStatus.APPROVED,
        startDate: LessThanOrEqual(to),
        endDate: MoreThanOrEqual(from),
      },
    });
    for (const leave of leaves ?? []) {
      const list = byEmployee.get(leave.employeeProfileId) ?? [];
      list.push(leave);
      byEmployee.set(leave.employeeProfileId, list);
    }
    return byEmployee;
  }

  /**
   * Approved requests of each assignment (late, early, overtime, absence)
   * and what they do to it. Never fails the calendar: without it the
   * scheduled times show as before.
   */
  private async loadShiftRequestEffects(
    storeId: string,
    items: Array<{ assignment: ShiftAssignment; slot: ShiftSlot }>,
  ): Promise<Map<string, ShiftRequestEffects>> {
    const result = new Map<string, ShiftRequestEffects>();
    if (!items.length) return result;
    try {
      const employeeIds = [
        ...new Set(items.map((i) => i.assignment.employeeId).filter(Boolean)),
      ];
      const dates = items
        .map((i) => String(i.slot?.workDate ?? '').slice(0, 10))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();
      if (!employeeIds.length || !dates.length) return result;
      const assignmentIds = items.map((i) => i.assignment.id);
      const [leaves, overtimes, store] = await Promise.all([
        this.leaveRequestRepo.find({
          where: {
            employeeProfileId: In(employeeIds),
            status: LeaveRequestStatus.APPROVED,
            startDate: LessThanOrEqual(dates[dates.length - 1]),
            endDate: MoreThanOrEqual(dates[0]),
          },
        }),
        this.bonusWorkRequestRepo
          ? this.bonusWorkRequestRepo.find({
              where: {
                shiftAssignmentId: In(assignmentIds),
                status: BonusWorkRequestStatus.APPROVED,
              },
            })
          : Promise.resolve([] as BonusWorkRequest[]),
        this.storeRepo.findOne({
          where: { id: storeId },
          select: ['id', 'ownerAccountId'],
        }),
      ]);
      const approverIds = [
        ...new Set(
          [...(leaves ?? []), ...(overtimes ?? [])]
            .map((r) => r.approvedById)
            .filter((id): id is string => !!id),
        ),
      ];
      const approverProfiles = approverIds.length
        ? await this.employeeProfileRepo.find({
            where: { id: In(approverIds) },
            relations: ['account'],
          })
        : [];
      const approvers = {
        profiles: new Map(
          (approverProfiles ?? []).map((p) => [
            p.id,
            { accountId: p.accountId ?? null, name: p.account?.fullName ?? null },
          ]),
        ),
        owner: { accountId: store?.ownerAccountId ?? null, name: 'Chủ cửa hàng' },
      };
      const leavesByEmployee = new Map<string, EmployeeLeaveRequest[]>();
      for (const leave of leaves ?? []) {
        const list = leavesByEmployee.get(leave.employeeProfileId) ?? [];
        list.push(leave);
        leavesByEmployee.set(leave.employeeProfileId, list);
      }
      for (const { assignment, slot } of items) {
        result.set(
          assignment.id,
          shiftRequestEffects({
            assignment,
            slot,
            leaves: (leavesByEmployee.get(assignment.employeeId) ?? []) as any,
            overtimes: (overtimes ?? []).filter(
              (o) => o.shiftAssignmentId === assignment.id,
            ) as any,
            approvers,
          }),
        );
      }
    } catch {
      return new Map();
    }
    return result;
  }

  private mapSlotToResponse(
    slot: ShiftSlot,
    rules: StorePayrollRule[] = [],
    daysOff?: WeekDay[] | null,
    leavesByEmployee: Map<string, EmployeeLeaveRequest[]> = new Map(),
    effects: Map<string, ShiftRequestEffects> = new Map(),
    wageRules: WageRateRule[] = [],
    /** Every OVERTIME rule version in force in the range (loadOvertimeRuleVersions). */
    overtimeRules: StorePayrollRule[] = [],
  ): ShiftSlotResponse {
    // Approved absence: nothing planned; otherwise the hours in force.
    const plannedSalary = (a: ShiftAssignment) => {
      const effect = effects.get(a.id);
      if (effect?.onLeave) return 0;
      return this.estimateAssignmentSalary(
        a,
        slot,
        daysOff,
        changedPlannedHours(effect),
        wageRules,
      );
    };
    const activeAssignments = (slot.assignments || []).filter(
      (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
    );
    const required = slot.maxStaff ?? slot.workShift?.defaultMaxStaff ?? null;
    const assigned = activeAssignments.length;
    
    // If required is null (unlimited), insufficient is 0. Otherwise, it's required - assigned
    const insufficientCount = required === null ? 0 : Math.max(0, required - assigned);
    const insufficientRatio = required && required > 0 ? insufficientCount / required : 0;

    let staffingStatus: StaffingStatus;
    if (insufficientCount === 0) {
      staffingStatus = StaffingStatus.SUFFICIENT;
    } else if (insufficientRatio >= 0.5) {
      staffingStatus = StaffingStatus.SERIOUS;
    } else {
      staffingStatus = StaffingStatus.INSUFFICIENT;
    }

    const startTime = slot.startTime || slot.workShift?.startTime || '';
    const endTime = slot.endTime || slot.workShift?.endTime || '';
    const shiftType = this.inferShiftType(
      slot.workShift?.shiftName || '',
      startTime,
    );

    return {
      id: slot.id,
      workDate: slot.workDate,
      dayOfWeek: slot.dayOfWeek || '',
      dayOfWeekVi: DAY_FULL_VI[slot.dayOfWeek || ''] || '',
      startTime,
      endTime,
      shiftName: slot.workShift?.shiftName || 'Ca làm việc',
      shiftType,
      colorCode: slot.workShift?.colorCode || null,
      maxStaff: slot.maxStaff,
      requiredCount: required,
      assignedCount: assigned,
      insufficientCount,
      insufficientRatio: Math.round(insufficientRatio * 100),
      staffingStatus,
      totalSalary: activeAssignments.reduce((sum, a) => {
        // Đã check-out → shiftEarnings thực; chưa → ước tính từ hợp đồng.
        // Trừ thêm phần phạt trễ/về sớm/vắng (assignmentSalaryDiff) để tổng
        // lương dự kiến khớp với số hiển thị từng nhân viên.
        const salary = plannedSalary(a);
        return (
          sum +
          salary +
          this.assignmentSalaryDiff(
            a,
            rules,
            salary,
            slot,
            leavesByEmployee.get(a.employeeId),
          )
        );
      }, 0),
      location: slot.location || (slot.workShift as any)?.location || null,
      note: slot.note || null,
      status: this.computeShiftStatus(slot),
      employees: activeAssignments.map((a) => {
        const salary = plannedSalary(a);
        const effect = effects.get(a.id);
        // Thưởng/phạt theo StorePayrollRule (chỉ phần phạt map được về 1 ca).
        const salaryDiff = this.assignmentSalaryDiff(
          a,
          rules,
          salary,
          slot,
          leavesByEmployee.get(a.employeeId),
        );

        return {
          id: a.employeeId,
          name: (a.employee as any)?.account?.fullName || 'Nhân viên',
          avatar: (a.employee as any)?.account?.avatar || null,
          role: (a.employee as any)?.storeRole?.name || null,
          type: 'Parttime',
          checkInTime: a.checkInTime?.toISOString() || null,
          checkOutTime: a.checkOutTime?.toISOString() || null,
          status: this.mapAttendanceStatus(a.attendanceStatus),
          lateMinutes: a.lateMinutes || null,
          earlyMinutes: a.earlyMinutes || null,
          workedMinutes: a.workedMinutes || null,
          // Lương dự kiến: đã check-out → thực nhận; chưa → ước tính từ hợp đồng.
          salary,
          salaryDiff,
          // Tiền tăng ca ước tính của riêng ca này (theo bảng lương tháng).
          overtimeSalary: this.assignmentOvertimeSalary(
            a,
            slot,
            effect,
            overtimeRules,
            daysOff,
            wageRules,
          ),
          assignmentId: a.id,
          assignmentStatus: a.status,
          effectiveStartTime: effect?.effectiveStartTime ?? null,
          effectiveEndTime: effect?.effectiveEndTime ?? null,
          overtimeEndTime: effect?.overtimeEndTime ?? null,
          onLeave: effect?.onLeave ?? false,
          requests: effect?.requests ?? [],
        };
      }),
      cycleId: slot.cycleId,
    };
  }

  private computeShiftStatus(slot: ShiftSlot): ShiftStatus {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now).reduce<Record<string, string>>((result, part) => {
      if (part.type !== 'literal') result[part.type] = part.value;
      return result;
    }, {});
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    const currentTime = `${parts.hour}:${parts.minute}`;
    const startTime = slot.startTime || slot.workShift?.startTime || '';
    const endTime = slot.endTime || slot.workShift?.endTime || '';
    if (!startTime || !endTime) return ShiftStatus.PENDING;

    const overnight = endTime < startTime;
    const workDate = slot.workDate;
    if (overnight) {
      // A shift that starts yesterday remains active after midnight until its
      // end time on the following local (Asia/Ho_Chi_Minh) day.
      const yesterday = new Date(`${today}T00:00:00Z`);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const yesterdayDate = yesterday.toISOString().slice(0, 10);
      if (workDate === yesterdayDate && currentTime <= endTime) return ShiftStatus.ONGOING;
      if (workDate === today) {
        if (currentTime >= startTime) return ShiftStatus.ONGOING;
        return ShiftStatus.PENDING;
      }
      return workDate > today ? ShiftStatus.PENDING : ShiftStatus.FINISHED;
    }

    if (workDate > today) return ShiftStatus.PENDING;
    if (workDate < today) return ShiftStatus.FINISHED;
    if (currentTime >= startTime && currentTime <= endTime) return ShiftStatus.ONGOING;
    return currentTime > endTime ? ShiftStatus.FINISHED : ShiftStatus.PENDING;
  }

  private mapAttendanceStatus(
    status: AttendanceStatus | null,
  ): ShiftSlotEmployee['status'] {
    if (!status) return null;
    switch (status) {
      case AttendanceStatus.ON_TIME:
        return 'on_time';
      case AttendanceStatus.LATE:
        return 'late';
      case AttendanceStatus.ABSENT:
        return 'absent';
      case AttendanceStatus.FORGOT_CHECKOUT:
        return 'on_break';
      default:
        return null;
    }
  }

  private inferShiftType(shiftName: string, startTime: string): string {
    const name = shiftName.toLowerCase();
    const time = startTime || '';
    if (
      name.includes('sáng') ||
      name.includes('morning') ||
      (time >= '05:00' && time < '11:00')
    ) {
      return 'morning';
    }
    if (
      name.includes('trưa') ||
      name.includes('noon') ||
      (time >= '11:00' && time < '15:00')
    ) {
      return 'noon';
    }
    if (name.includes('tối') || name.includes('evening') || time >= '15:00') {
      return 'evening';
    }
    return 'morning';
  }

  private async calcSummary(storeId: string, from: string, to: string) {
    const daysOff = await this.loadDaysOff(storeId);
    const wageRules = await this.loadWageRules(storeId);
    const [assignments, slotResult, leaveRows] = await Promise.all([
      this.shiftAssignmentRepo
        .createQueryBuilder('sa')
        .leftJoinAndSelect('sa.shiftSlot', 'slot')
        .leftJoinAndSelect('slot.workShift', 'ws')
        .leftJoinAndSelect('sa.employee', 'emp')
        .leftJoinAndSelect(
          'emp.contracts',
          'contract',
          'contract.isActive = true',
        )
        .leftJoin('slot.cycle', 'cycle')
        .where('cycle.storeId = :storeId', { storeId })
        .andWhere('cycle.status IN (:...cycleStatuses)', {
          cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
        })
        .andWhere('slot.workDate >= :from', { from })
        .andWhere('slot.workDate <= :to', { to })
        // Chỉ lượt đã được xếp/duyệt: đơn đăng ký ca còn chờ duyệt (PENDING) không
        // phải người trên lịch — trước đây nó cộng vào "Giờ làm"/"Nhân viên" mà
        // lương = 0, lệch với thẻ Vận hành và lịch nhân viên (07/12).
        .andWhere('sa.status IN (:...scheduledStatuses)', {
          scheduledStatuses: [
            ShiftAssignmentStatus.APPROVED,
            ShiftAssignmentStatus.CONFIRMED,
            ShiftAssignmentStatus.COMPLETED,
          ],
        })
        .getMany(),
      this.shiftSlotRepo
        .createQueryBuilder('slot')
        .leftJoin('slot.cycle', 'cycle')
        .where('cycle.storeId = :storeId', { storeId })
        .andWhere('cycle.status IN (:...cycleStatuses)', {
          cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
        })
        .andWhere('slot.workDate >= :from', { from })
        .andWhere('slot.workDate <= :to', { to })
        // A slot inherits its work-shift default when it has no override.
        // Any null after resolution means the period is unlimited.
        .select(
          `CASE WHEN COUNT(*) FILTER (WHERE COALESCE(slot.maxStaff, ws.defaultMaxStaff) IS NULL) > 0
            THEN NULL
            ELSE COALESCE(SUM(COALESCE(slot.maxStaff, ws.defaultMaxStaff)), 0)
          END`,
          'totalRequired',
        )
        .leftJoin('slot.workShift', 'ws')
        .getRawOne(),
      this.leaveRequestRepo
        .createQueryBuilder('lr')
        .select('DISTINCT lr.employeeProfileId', 'employeeId')
        .where('lr.storeId = :storeId', { storeId })
        .andWhere('lr.status = :approved', { approved: 'APPROVED' })
        // Absences only: an approved late arrival / early leave / overtime
        // is a shift still worked.
        .andWhere('lr.type IN (:...absenceTypes)', {
          absenceTypes: [...AUTHORIZED_ABSENCE_LEAVE_TYPES],
        })
        .andWhere('lr.startDate <= :to', { to })
        .andWhere('lr.endDate >= :from', { from })
        .getRawMany(),
    ]);
    const effects = await this.loadShiftRequestEffects(
      storeId,
      assignments
        .filter((a) => a.shiftSlot)
        .map((assignment) => ({ assignment, slot: assignment.shiftSlot })),
    );

    // Đồng nhất quy tắc: đã làm → thực tế; chưa → ước tính (giờ theo lịch, lương theo hợp đồng).
    let totalSalary = 0;
    let totalHours = 0;
    const employeeIds = new Set<string>();
    const slotIds = new Set<string>();
    // Lương ước tính cộng dồn theo nhân viên: "có lương" = tổng > 0 trong kỳ.
    const salaryByEmployee = new Map<string, number>();
    for (const a of assignments) {
      const effect = effects.get(a.id);
      if (a.shiftSlotId) slotIds.add(a.shiftSlotId);
      // Approved absence: no pay, no hours, not a person on the schedule.
      if (effect?.onLeave) continue;
      const assignmentSalary = this.estimateAssignmentSalary(
        a,
        undefined,
        daysOff,
        changedPlannedHours(effect),
        wageRules,
      );
      totalSalary += assignmentSalary;
      totalHours +=
        a.workedMinutes && a.workedMinutes > 0
          ? this.assignmentHours(a)
          : (changedPlannedHours(effect) ?? this.assignmentHours(a));
      if (a.employeeId) {
        employeeIds.add(a.employeeId);
        salaryByEmployee.set(
          a.employeeId,
          (salaryByEmployee.get(a.employeeId) ?? 0) + assignmentSalary,
        );
      }
    }
    let paidEmployees = 0;
    for (const salary of salaryByEmployee.values()) {
      if (salary > 0) paidEmployees += 1;
    }

    return {
      totalSalary,
      totalEmployees: employeeIds.size,
      totalHours,
      totalShifts: slotIds.size,
      totalRequiredEmployees:
        slotResult?.totalRequired == null ? null : Number(slotResult.totalRequired) || 0,
      totalLeaveEmployees: leaveRows.length,
      paidEmployees,
    };
  }

  private getPreviousPeriod(
    from: string,
    to: string,
  ): { from: string; to: string } {
    const fromDate = new Date(from);
    const toDate = new Date(to);
    const diffMs = toDate.getTime() - fromDate.getTime();
    const prevTo = new Date(fromDate.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - diffMs);
    return {
      from: prevFrom.toISOString().split('T')[0],
      to: prevTo.toISOString().split('T')[0],
    };
  }

  private formatDateVn(dateInput: string | Date): string {
    let dateStr = '';
    if (dateInput instanceof Date) {
      dateStr = vnDateString(dateInput);
    } else {
      dateStr = String(dateInput);
    }
    if (!dateStr.includes('-')) return dateStr;
    const [year, month, day] = dateStr.split('-');
    return `${day}/${month}/${year}`;
  }

  private getDateRange(from: string, to: string): Date[] {
    const dates: Date[] = [];
    const current = new Date(from);
    const end = new Date(to);
    while (current <= end) {
      dates.push(new Date(current));
      current.setDate(current.getDate() + 1);
    }
    return dates;
  }

  private async scoreCandidates(
    candidates: EmployeeProfile[],
    slot: any,
    from: string,
    to: string,
  ): Promise<
    (EmployeeProfile & {
      matchPercent: number;
      reason: string;
      reasonSub: string | null;
    })[]
  > {
    const shiftType = this.inferShiftType(
      slot.workShift?.shiftName || '',
      slot.workShift?.startTime || '',
    );

    const results = await Promise.all(
      candidates.map(async (c) => {
        const [historyCount, avgWorkload, currentWorkload] = await Promise.all([
          this.getSameTypeShiftCount(c.id, shiftType, from, to),
          this.getAvgWorkload(c.storeId, from, to),
          this.getCurrentWorkload(c.id, from, to),
        ]);

        const punctualityRate = await this.getPunctualityRate(c.id, from, to);
        const preferenceLevel = this.getPreferenceLevel(c, shiftType);
        const capability = c.capabilityPoints || 0;

        const historyScore = Math.min(historyCount * 5, 40);
        const punctualityScore = Math.min(punctualityRate * 0.25, 25);
        const workloadScore = Math.max(
          0,
          Math.min(15, 15 - currentWorkload * 1.5),
        );
        const preferenceScore = preferenceLevel * 20;
        const capabilityScore = Math.min(capability * 0.2, 20);

        const rawScore =
          historyScore +
          punctualityScore +
          workloadScore +
          preferenceScore +
          capabilityScore;
        const maxPossible = 115;
        const matchPercent = Math.round((rawScore / maxPossible) * 100);

        const { reason, reasonSub } = this.buildReason(
          historyCount,
          punctualityRate,
          preferenceLevel,
          currentWorkload,
          avgWorkload,
        );

        return {
          ...c,
          matchPercent,
          reason,
          reasonSub,
        };
      }),
    );

    return results.sort((a, b) => b.matchPercent - a.matchPercent);
  }

  private async getSameTypeShiftCount(
    employeeId: string,
    shiftType: string,
    from: string,
    to: string,
  ): Promise<number> {
    return this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .getCount();
  }

  private async getPunctualityRate(
    employeeId: string,
    from: string,
    to: string,
  ): Promise<number> {
    const total = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .getCount();

    if (total === 0) return 100;

    const lateCount = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.lateMinutes > 0')
      .getCount();

    return Math.round(((total - lateCount) / total) * 100);
  }

  private async getCurrentWorkload(
    employeeId: string,
    from: string,
    to: string,
  ): Promise<number> {
    return this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .getCount();
  }

  private async getAvgWorkload(
    storeId: string,
    from: string,
    to: string,
  ): Promise<number> {
    const result = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoin('sa.shiftSlot', 'slot')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :from', { from })
      .andWhere('slot.workDate <= :to', { to })
      .andWhere('sa.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .select('COUNT(sa.id) * 1.0 / NULLIF(COUNT(DISTINCT sa.employeeId), 0)', 'avgCount')
      .getRawOne();

    return Number(result?.avgCount) || 0;
  }

  private getPreferenceLevel(c: EmployeeProfile, shiftType: string): number {
    const prefs = c.preferredShiftTypes || [];
    if (prefs.includes(shiftType)) return 1;
    return 0;
  }

  private buildReason(
    historyCount: number,
    punctualityRate: number,
    preferenceLevel: number,
    currentWorkload: number,
    avgWorkload: number,
  ): { reason: string; reasonSub: string | null } {
    if (historyCount >= 5) {
      return {
        reason: `Đã làm ca này ${historyCount} lần`,
        reasonSub: 'trong 30 ngày qua',
      };
    }
    if (historyCount >= 2) {
      return { reason: `Đã làm ca này ${historyCount} lần`, reasonSub: null };
    }
    if (punctualityRate >= 95) {
      return { reason: 'Điểm chuyên cần cao', reasonSub: 'không đi muộn' };
    }
    if (punctualityRate >= 85) {
      return { reason: 'Ít đi muộn', reasonSub: null };
    }
    if (currentWorkload < avgWorkload) {
      return { reason: 'Ít việc hơn mức trung bình', reasonSub: null };
    }
    if (preferenceLevel > 0) {
      return { reason: 'Đăng ký ưa thích ca này', reasonSub: null };
    }
    return { reason: 'Nhân viên khả dụng', reasonSub: null };
  }

  async getEmployeeActivities(params: {
    storeId: string;
    employeeId: string;
    from: string;
    to: string;
    ownerAccountId: string;
  }): Promise<any[]> {
    const { storeId, employeeId, from, to } = params;
    await this.assertEmployeeCalendarAccess(storeId, employeeId, params.ownerAccountId);
    this.requireDateRange(from, to);

    const toDate = new Date(`${to}T23:59:59.999+07:00`);
    // Only the current stint of a rehired employee: nothing recorded before
    // it started (same floor as the owner's employee detail views).
    const stintProfile = await this.employeeProfileRepo.findOne({
      where: { id: employeeId, storeId },
      select: ['id', 'joinedAt'],
    });
    const floor = stintFloor(stintProfile?.joinedAt);
    const rangeStart = new Date(`${from}T00:00:00+07:00`);
    const fromDate =
      floor && floor.getTime() > rangeStart.getTime() ? floor : rangeStart;

    // 1. Fetch Attendance Logs
    const attendanceLogs = await this.attendanceLogRepo
      .createQueryBuilder('log')
      .leftJoinAndSelect('log.shiftAssignment', 'sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .where('log.storeId = :storeId', { storeId })
      .andWhere('log.employeeProfileId = :employeeId', { employeeId })
      .andWhere('log.timestamp >= :from', { from: fromDate })
      .andWhere('log.timestamp <= :to', { to: toDate })
      .getMany();

    // 2. Fetch Shift Assignments (SHIFT_REGISTER)
    const shiftAssignments = await this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin('slot.cycle', 'cycle')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('sa.createdAt >= :from', { from: fromDate })
      .andWhere('sa.createdAt <= :to', { to: toDate })
      .getMany();

    // 3. Fetch Shift Change Requests (SHIFT_CHANGE)
    const shiftChangeRequests = await this.shiftChangeRequestRepo
      .createQueryBuilder('scr')
      .where('scr.storeId = :storeId', { storeId })
      .andWhere('scr.employeeProfileId = :employeeId', { employeeId })
      .andWhere('scr.createdAt >= :from', { from: fromDate })
      .andWhere('scr.createdAt <= :to', { to: toDate })
      .getMany();

    // 4. Fetch Leave Requests (LEAVE, LATE, EARLY, OVERTIME)
    const leaveRequests = await this.leaveRequestRepo
      .createQueryBuilder('lr')
      .leftJoinAndSelect('lr.shiftAssignment', 'sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .where('lr.storeId = :storeId', { storeId })
      .andWhere('lr.employeeProfileId = :employeeId', { employeeId })
      .andWhere('lr.createdAt >= :from', { from: fromDate })
      .andWhere('lr.createdAt <= :to', { to: toDate })
      .getMany();

    // Collect all shift IDs to fetch details for shift change request lookup
    const allShiftIds = new Set<string>();
    for (const scr of shiftChangeRequests) {
      if (scr.currentShiftId) allShiftIds.add(scr.currentShiftId);
      if (scr.requestedShiftId) allShiftIds.add(scr.requestedShiftId);
    }

    const shiftLookupMap = new Map<string, { shiftName: string; timeRange: string; employeeName?: string }>();
    if (allShiftIds.size > 0) {
      const idsArray = Array.from(allShiftIds);
      // Try to load as ShiftAssignment
      const assignments = await this.shiftAssignmentRepo
        .createQueryBuilder('sa')
        .leftJoinAndSelect('sa.shiftSlot', 'slot')
        .leftJoinAndSelect('slot.workShift', 'ws')
        .leftJoinAndSelect('sa.employee', 'emp')
        .leftJoinAndSelect('emp.account', 'acc')
        .leftJoin('slot.cycle', 'cycle')
        .where('sa.id IN (:...idsArray)', { idsArray })
        .andWhere('sa.employeeId = :employeeId', { employeeId })
        .andWhere('cycle.storeId = :storeId', { storeId })
        .andWhere('cycle.status IN (:...cycleStatuses)', {
          cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
        })
        .getMany();

      for (const a of assignments) {
        shiftLookupMap.set(a.id, {
          shiftName: a.shiftSlot?.workShift?.shiftName || 'Ca làm',
          timeRange: `${activityHHmm(a.shiftSlot?.startTime || a.shiftSlot?.workShift?.startTime || '')} - ${activityHHmm(a.shiftSlot?.endTime || a.shiftSlot?.workShift?.endTime || '')}`,
          employeeName: a.employee?.account?.fullName,
        });
      }

      // Try to load as ShiftSlot
      const slots = await this.shiftSlotRepo
        .createQueryBuilder('slot')
        .leftJoinAndSelect('slot.workShift', 'ws')
        .leftJoin('slot.cycle', 'cycle')
        .where('slot.id IN (:...idsArray)', { idsArray })
        .andWhere('cycle.storeId = :storeId', { storeId })
        .andWhere('cycle.status IN (:...cycleStatuses)', {
          cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
        })
        .getMany();

      for (const s of slots) {
        shiftLookupMap.set(s.id, {
          shiftName: s.workShift?.shiftName || 'Ca làm',
          timeRange: `${activityHHmm(s.startTime || s.workShift?.startTime || '')} - ${activityHHmm(s.endTime || s.workShift?.endTime || '')}`,
        });
      }
    }

    const activities: any[] = [];

    // Map Attendance Logs
    for (const log of attendanceLogs) {
      const isCheckIn = log.type === AttendanceLogType.CHECK_IN;
      const sa = log.shiftAssignment;
      const ws = sa?.shiftSlot?.workShift;
      const slot = sa?.shiftSlot;

      let statusText = 'Đúng giờ';
      let statusColor = '#12B76A'; // Green
      // Same wording as the check-in/out result screens: arriving before the
      // start is "Vào sớm", leaving after the end "Ra muộn" (not "Đúng giờ").
      const deltas = sa ? attendanceDeltasOf(sa) : null;
      if (isCheckIn && sa && sa.lateMinutes > 0) {
        statusText = `Trễ ${formatDurationVi(sa.lateMinutes)}`;
        statusColor = '#F79009'; // Yellow/Orange
      } else if (isCheckIn && deltas && deltas.earlyArrivalMinutes > 0) {
        statusText = `Vào sớm ${formatDurationVi(deltas.earlyArrivalMinutes)}`;
      } else if (!isCheckIn && sa && sa.earlyMinutes > 0) {
        statusText = `Về sớm ${formatDurationVi(sa.earlyMinutes)}`;
        statusColor = '#F04438'; // Red
      } else if (!isCheckIn && deltas && deltas.overtimeMinutes > 0) {
        statusText = `Ra muộn ${formatDurationVi(deltas.overtimeMinutes)}`;
      }

      activities.push({
        id: log.id,
        type: log.type,
        title: isCheckIn ? 'Check-in' : 'Check-out',
        timestamp: log.timestamp.toISOString(),
        statusText,
        statusColor,
        hasWarningIcon: false,
        details: {
          shiftName: ws?.shiftName || 'Ca làm việc',
          timeRange: slot ? `${activityHHmm(slot.startTime || ws?.startTime || '')} - ${activityHHmm(slot.endTime || ws?.endTime || '')}` : '',
          method: log.method,
        },
      });
    }

    // Map Shift Assignments (SHIFT_REGISTER)
    for (const sa of shiftAssignments) {
      const ws = sa.shiftSlot?.workShift;
      const slot = sa.shiftSlot;

      const type = 'SHIFT_REGISTER' as const;
      const title = 'Đăng ký ca làm';
      let statusText = 'Chờ duyệt';
      let statusColor = '#F79009'; // Yellow/Orange
      let hasWarningIcon = false;

      if (sa.status === ShiftAssignmentStatus.PENDING) {
        statusText = 'Chờ duyệt';
        statusColor = '#F79009';
        hasWarningIcon = true;
      } else if (sa.status === ShiftAssignmentStatus.CANCELLED) {
        statusText = 'Đã từ chối';
        statusColor = '#F04438';
      } else {
        statusText = 'Đã duyệt';
        statusColor = '#12B76A';
      }

      activities.push({
        id: sa.id,
        type,
        title,
        timestamp: sa.createdAt.toISOString(),
        statusText,
        statusColor,
        hasWarningIcon,
        details: {
          shiftName: ws?.shiftName || 'Ca làm việc',
          workDate: slot?.workDate || '',
          timeRange: slot ? `${activityHHmm(slot.startTime || ws?.startTime || '')} - ${activityHHmm(slot.endTime || ws?.endTime || '')}` : '',
          note: sa.note || '',
        },
      });
    }

    // Map Shift Change Requests
    for (const scr of shiftChangeRequests) {
      let statusText = 'Chờ duyệt';
      let statusColor = '#F79009'; // Yellow/Orange
      let hasWarningIcon = false;

      if (scr.status === ShiftChangeRequestStatus.PENDING) {
        statusText = 'Chờ duyệt';
        statusColor = '#F79009';
        hasWarningIcon = true;
      } else if (scr.status === ShiftChangeRequestStatus.APPROVED) {
        statusText = 'Đã duyệt';
        statusColor = '#12B76A';
      } else if (scr.status === ShiftChangeRequestStatus.REJECTED) {
        statusText = 'Đã từ chối';
        statusColor = '#F04438';
      } else {
        statusText = 'Đã huỷ';
        statusColor = '#98A2B3';
      }

      const current = scr.currentShiftId ? shiftLookupMap.get(scr.currentShiftId) : null;
      const requested = scr.requestedShiftId ? shiftLookupMap.get(scr.requestedShiftId) : null;

      activities.push({
        id: scr.id,
        type: 'SHIFT_CHANGE',
        title: 'Xin đổi ca',
        timestamp: scr.createdAt.toISOString(),
        statusText,
        statusColor,
        hasWarningIcon,
        details: {
          requestDate: scr.requestDate,
          reason: scr.reason || '',
          currentShift: current ? `${current.shiftName} (${current.timeRange})` : 'Không có ca',
          requestedShift: requested 
            ? `${requested.shiftName} (${requested.timeRange})${requested.employeeName ? ` - ${requested.employeeName}` : ''}`
            : 'Ca trống',
        },
      });
    }

    // Map Leave Requests (LEAVE, LATE, EARLY, OVERTIME, SUDDEN)
    for (const lr of leaveRequests) {
      let type: 'LEAVE' | 'LATE' | 'EARLY' | 'OVERTIME' | 'SUDDEN' = 'LEAVE';
      let title = 'Xin nghỉ phép';

      if (lr.type === LeaveType.LATE) {
        type = 'LATE';
        title = 'Xin đi trễ';
      } else if (lr.type === LeaveType.EARLY) {
        type = 'EARLY';
        title = 'Xin về sớm';
      } else if (lr.type === LeaveType.OVERTIME) {
        type = 'OVERTIME';
        title = 'Xin tăng ca';
      } else if (lr.type === LeaveType.SUDDEN) {
        type = 'SUDDEN';
        title = 'Xin nghỉ đột xuất';
      }

      let statusText = 'Chờ duyệt';
      let statusColor = '#F79009';
      let hasWarningIcon = false;

      if (lr.status === LeaveRequestStatus.PENDING) {
        statusText = 'Chờ duyệt';
        statusColor = '#F79009';
        hasWarningIcon = true;
      } else if (lr.status === LeaveRequestStatus.APPROVED) {
        statusText = 'Đã duyệt';
        statusColor = '#12B76A';
      } else if (lr.status === LeaveRequestStatus.REJECTED) {
        statusText = 'Đã từ chối';
        statusColor = '#F04438';
      } else {
        statusText = 'Đã huỷ';
        statusColor = '#98A2B3';
      }

      const ws = lr.shiftAssignment?.shiftSlot?.workShift;
      const slot = lr.shiftAssignment?.shiftSlot;

      activities.push({
        id: lr.id,
        type,
        title,
        timestamp: lr.createdAt.toISOString(),
        statusText,
        statusColor,
        hasWarningIcon,
        details: {
          reason: lr.reason || '',
          startDate: lr.startDate,
          endDate: lr.endDate,
          startTime: lr.startTime,
          endTime: lr.endTime,
          shiftName: ws?.shiftName,
          timeRange: slot ? `${activityHHmm(slot.startTime || ws?.startTime || '')} - ${activityHHmm(slot.endTime || ws?.endTime || '')}` : '',
        },
      });
    }

    // Sort by timestamp descending
    return activities.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  // ── Request history ("Xin phép" hub) ────────────────────────────────────────

  /**
   * Keyset page of the employee's own requests, newest first, merging four
   * tables. Read-only; the same auth and stint floor as getEmployeeActivities.
   *
   * Ordering is `created_at DESC, id DESC`, but truncated to the millisecond on
   * BOTH sides (`date_trunc('milliseconds', …)` in SQL and `getTime()` in JS):
   * a JS Date carries ms while Postgres stores µs, so a plain `created_at`
   * cursor would silently skip a row sharing the cursor's millisecond but with
   * different microseconds (see AM6). Each source fetches `limit + 1` rows so
   * the merged top `limit` is exact and "has more" is detectable.
   */
  async getEmployeeRequestHistory(params: {
    storeId: string;
    employeeId: string;
    limit?: string;
    cursor?: string;
    ownerAccountId: string;
  }): Promise<RequestHistoryResult> {
    const { storeId, employeeId } = params;
    await this.assertEmployeeCalendarAccess(storeId, employeeId, params.ownerAccountId);

    const limit = parseRequestLimit(params.limit);
    const after: RequestCursor | null = params.cursor
      ? decodeRequestCursor(params.cursor)
      : null;
    const take = limit + 1;

    // Only the current stint of a rehired employee (same floor the owner views
    // use): nothing created before it started is listed.
    const stintProfile = await this.employeeProfileRepo.findOne({
      where: { id: employeeId, storeId },
      select: ['id', 'joinedAt'],
    });
    const floor = stintFloor(stintProfile?.joinedAt);

    const sources = await Promise.all([
      this.fetchLeaveRequests(storeId, employeeId, floor, after, take),
      this.fetchBonusWorkRequests(storeId, employeeId, floor, after, take),
      this.fetchShiftChangeRequests(storeId, employeeId, floor, after, take),
      this.fetchShiftRegistrations(storeId, employeeId, floor, after, take),
    ]);

    const merged = sources.flat().sort(compareRequestItems);
    const items = merged.slice(0, limit);
    const nextCursor =
      merged.length > limit && items.length === limit
        ? encodeRequestCursor(new Date(items[limit - 1].createdAt), items[limit - 1].id)
        : null;
    return { items, nextCursor };
  }

  /**
   * Apply the shared window to one source query: the stint floor, the keyset
   * predicate (ms-truncated), the `created_at DESC, id DESC` order and the
   * `limit + 1` cap. `alias` is the query's main alias; raw column names are
   * used so the same shape fits every table.
   */
  private applyRequestWindow<T extends ObjectLiteral>(
    qb: SelectQueryBuilder<T>,
    alias: string,
    floor: Date | null,
    after: RequestCursor | null,
    take: number,
  ): SelectQueryBuilder<T> {
    if (floor) {
      qb.andWhere(`${alias}.created_at >= :reqFloor`, { reqFloor: floor });
    }
    if (after) {
      qb.andWhere(
        `(date_trunc('milliseconds', ${alias}.created_at) < :reqCursorAt` +
          ` OR (date_trunc('milliseconds', ${alias}.created_at) = :reqCursorAt` +
          ` AND ${alias}.id < :reqCursorId))`,
        { reqCursorAt: after.createdAt, reqCursorId: after.id },
      );
    }
    return qb
      .orderBy(`date_trunc('milliseconds', ${alias}.created_at)`, 'DESC')
      .addOrderBy(`${alias}.id`, 'DESC')
      .limit(take);
  }

  private async fetchLeaveRequests(
    storeId: string,
    employeeId: string,
    floor: Date | null,
    after: RequestCursor | null,
    take: number,
  ): Promise<RequestHistoryItem[]> {
    const qb = this.leaveRequestRepo
      .createQueryBuilder('lr')
      .where('lr.storeId = :storeId', { storeId })
      .andWhere('lr.employeeProfileId = :employeeId', { employeeId });
    this.applyRequestWindow(qb, 'lr', floor, after, take);
    const rows = await qb.getMany();
    return rows.map((lr) => {
      let kind: RequestHistoryItem['kind'] = 'LEAVE';
      let title = 'Xin nghỉ phép';
      if (lr.type === LeaveType.LATE) {
        kind = 'LATE';
        title = 'Xin đi trễ';
      } else if (lr.type === LeaveType.EARLY) {
        kind = 'EARLY';
        title = 'Xin về sớm';
      } else if (lr.type === LeaveType.OVERTIME) {
        kind = 'OVERTIME';
        title = 'Xin tăng ca';
      } else if (lr.type === LeaveType.SUDDEN) {
        kind = 'LEAVE';
        title = 'Xin nghỉ đột xuất';
      }
      return {
        id: lr.id,
        kind,
        title,
        date: requestDateString(lr.startDate),
        status: lr.status as RequestStatus,
        createdAt: lr.createdAt.toISOString(),
        reason: lr.reason ?? null,
        rejectionReason: lr.rejectionReason ?? null,
        startTime: requestHHmm(lr.startTime),
        endTime: requestHHmm(lr.endTime),
        // Only a multi-day leave carries an end date (DTO: null when same day).
        endDate: (() => {
          const start = requestDateString(lr.startDate);
          const end = requestDateString(lr.endDate);
          return end && end !== start ? end : null;
        })(),
      };
    });
  }

  private async fetchBonusWorkRequests(
    storeId: string,
    employeeId: string,
    floor: Date | null,
    after: RequestCursor | null,
    take: number,
  ): Promise<RequestHistoryItem[]> {
    if (!this.bonusWorkRequestRepo) return [];
    const qb = this.bonusWorkRequestRepo
      .createQueryBuilder('bwr')
      .where('bwr.storeId = :storeId', { storeId })
      .andWhere('bwr.employeeProfileId = :employeeId', { employeeId });
    this.applyRequestWindow(qb, 'bwr', floor, after, take);
    const rows = await qb.getMany();
    return rows.map((bwr) => {
      // A bonus-work row tied to a shift (slot or assignment) is an overtime
      // request ("Xin tăng ca"); a free-standing one is extra work ("Bổ sung
      // công") — same split submitOvertimeRequest / BonusWorkScreen use.
      const isOvertime = bwr.shiftAssignmentId != null || bwr.shiftSlotId != null;
      return {
        id: bwr.id,
        kind: isOvertime ? 'OVERTIME' : 'BONUS_WORK',
        title: isOvertime ? 'Xin tăng ca' : 'Bổ sung công',
        date: requestDateString(bwr.requestDate),
        status: bwr.status as RequestStatus,
        createdAt: bwr.createdAt.toISOString(),
        reason: bwr.reason ?? null,
        rejectionReason: bwr.rejectionReason ?? null,
        startTime: requestHHmm(bwr.startTime),
        endTime: requestHHmm(bwr.endTime),
        endDate: null,
      };
    });
  }

  private async fetchShiftChangeRequests(
    storeId: string,
    employeeId: string,
    floor: Date | null,
    after: RequestCursor | null,
    take: number,
  ): Promise<RequestHistoryItem[]> {
    const qb = this.shiftChangeRequestRepo
      .createQueryBuilder('scr')
      .where('scr.storeId = :storeId', { storeId })
      .andWhere('scr.employeeProfileId = :employeeId', { employeeId });
    this.applyRequestWindow(qb, 'scr', floor, after, take);
    const rows = await qb.getMany();
    // Never map approvedById / approvedBy: the staff list carries no approver
    // field (same strip as getShiftChangeRequestsByEmployee).
    return rows.map((scr) => ({
      id: scr.id,
      kind: 'SHIFT_CHANGE' as const,
      title: 'Đổi ca/ Thế ca',
      date: requestDateString(scr.requestDate),
      status: scr.status as RequestStatus,
      createdAt: scr.createdAt.toISOString(),
      reason: scr.reason ?? null,
      rejectionReason: scr.rejectionReason ?? null,
      startTime: null,
      endTime: null,
      endDate: null,
    }));
  }

  /**
   * Shift-assignment rows that are the employee's OWN registrations. An
   * assignment row is a staff registration iff (AM1):
   *   (a) it is still PENDING and no approved shift swap moved it, OR
   *   (b) an approved/rejected registration log points at it, OR
   *   (c) a single-slot created-log recorded its status as PENDING (covers a
   *       registration later withdrawn; batch registration writes no per-row log).
   * An approved ShiftSwap rewrites employee_id to the receiver WITHOUT touching
   * the status, and a PENDING row can be swapped (createShiftSwap only refuses
   * CANCELLED), so (a) excludes swapped rows and (b)/(c) require
   * `subject_employee_profile_id = sa.employee_id`: a shift swapped into this
   * employee never shows up as their "Đăng ký ca" (AM7). Owner-made assignments
   * start APPROVED with no approve/reject log, so they are excluded.
   */
  private async fetchShiftRegistrations(
    storeId: string,
    employeeId: string,
    floor: Date | null,
    after: RequestCursor | null,
    take: number,
  ): Promise<RequestHistoryItem[]> {
    const qb = this.shiftAssignmentRepo
      .createQueryBuilder('sa')
      .leftJoinAndSelect('sa.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin('slot.cycle', 'cycle')
      .where('sa.employeeId = :employeeId', { employeeId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere(
        `(
          (
            sa.status::text = :regPending
            AND NOT EXISTS (
              SELECT 1 FROM shift_swaps sw
              WHERE sw.from_assignment_id = sa.id
                AND sw.status::text = :swapApproved
            )
          )
          OR EXISTS (
            SELECT 1 FROM activity_logs al
            WHERE al.subject_employee_profile_id = sa.employee_id
              AND al.resource_id = sa.id
              AND al.action IN (:...regDecisionActions)
          )
          OR EXISTS (
            SELECT 1 FROM activity_logs alc
            WHERE alc.subject_employee_profile_id = sa.employee_id
              AND alc.resource_id = sa.id
              AND alc.action = :regCreatedAction
              AND alc.params->>'status' = :regPending
          )
        )`,
        {
          regPending: ShiftAssignmentStatus.PENDING,
          swapApproved: ShiftSwapStatus.APPROVED,
          regDecisionActions: [
            ACTIVITY_ACTIONS.SHIFT_REGISTRATION_APPROVED,
            ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED,
          ],
          regCreatedAction: ACTIVITY_ACTIONS.SHIFT_REGISTRATION_CREATED,
        },
      );
    this.applyRequestWindow(qb, 'sa', floor, after, take);
    const rows = await qb.getMany();
    if (rows.length === 0) return [];

    // A CANCELLED assignment is a REJECTED registration only if a reject log
    // names it; a plain cancel (or a withdrawn PENDING) stays CANCELLED.
    const cancelledIds = rows
      .filter((sa) => sa.status === ShiftAssignmentStatus.CANCELLED)
      .map((sa) => sa.id);
    const rejectedIds = await this.findRejectedRegistrationIds(employeeId, cancelledIds);

    return rows.map((sa) => {
      const slot = sa.shiftSlot;
      const ws = slot?.workShift;
      let status: RequestStatus;
      if (sa.status === ShiftAssignmentStatus.PENDING) {
        status = 'PENDING';
      } else if (sa.status === ShiftAssignmentStatus.CANCELLED) {
        status = rejectedIds.has(sa.id) ? 'REJECTED' : 'CANCELLED';
      } else {
        // APPROVED | CONFIRMED | COMPLETED
        status = 'APPROVED';
      }
      return {
        id: sa.id,
        kind: 'SHIFT_REGISTER' as const,
        title: 'Đăng ký ca',
        date: requestDateString(slot?.workDate ?? null),
        status,
        createdAt: sa.createdAt.toISOString(),
        // sa.note is ambiguous (staff note OR approver reason), so never shown.
        reason: null,
        rejectionReason: null,
        startTime: requestHHmm(slot?.startTime ?? ws?.startTime ?? null),
        endTime: requestHHmm(slot?.endTime ?? ws?.endTime ?? null),
        endDate: null,
      };
    });
  }

  /**
   * Ids among `assignmentIds` that have a `shift_registration.rejected` log
   * whose subject is this employee. Kept as a separate lookup (not a join) so
   * the EXISTS can use the subject index.
   */
  private async findRejectedRegistrationIds(
    employeeId: string,
    assignmentIds: string[],
  ): Promise<Set<string>> {
    if (assignmentIds.length === 0) return new Set();
    const rows: Array<{ resource_id: string }> = await this.shiftAssignmentRepo.manager.query(
      `SELECT DISTINCT resource_id FROM activity_logs
        WHERE action = $1
          AND subject_employee_profile_id = $2
          AND resource_id = ANY($3::uuid[])`,
      [ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED, employeeId, assignmentIds],
    );
    return new Set(rows.map((r) => r.resource_id));
  }
}
