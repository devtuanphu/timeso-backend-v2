import { DEFAULT_APPROVAL_SETTING } from '../store-setup-defaults';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import {
  In,
  MoreThanOrEqual,
  LessThanOrEqual,
  Between,
  Not,
  IsNull,
  EntityManager,
} from 'typeorm';
import { isUUID } from 'class-validator';
import {
  AttendanceLog,
  AttendanceLogType,
  AttendanceMethod,
} from '../entities/attendance-log.entity';
import { isShiftCoveredByApprovedLeave } from '../leave-coverage.utils';
import {
  REQUEST_POLICY_CODE,
  requestPolicyViolation,
  SHIFT_REGISTER_MIN_GAP_MINUTES,
  shiftRegisterWindowGapMinutes,
  type RequestPolicyKind,
} from '../request-policy.utils';
import type { StoreApprovalSetting } from '../entities/store-approval-setting.entity';
import {
  ShiftChangeRequest,
  ShiftChangeRequestStatus,
} from '../entities/shift-change-request.entity';
import {
  BonusWorkRequest,
  BonusWorkRequestStatus,
} from '../entities/bonus-work-request.entity';
import { RequestApproverType } from '../entities/store-request-approver.entity';
import { redactDecisionReasons } from '../approver-list-views';
import {
  APPROVER_INBOX_ROUTE,
  OWNER_APPROVAL_ROUTE,
} from '../owner-notification.utils';

/** " ngày dd/mm" from a 'YYYY-MM-DD…' string, or '' when unparsable. */
function ddmmFromDateString(value: string | null | undefined): string {
  const [, m, d] = String(value || '')
    .slice(0, 10)
    .split('-');
  return m && d ? ` ngày ${d}/${m}` : '';
}

/** The approver type a leave request belongs to (late / early / everything else). */
function leaveApproverType(type: LeaveType): RequestApproverType {
  if (type === LeaveType.LATE) return RequestApproverType.LATE;
  if (type === LeaveType.EARLY) return RequestApproverType.EARLY;
  return RequestApproverType.LEAVE;
}

/** The approver type that may decide an owner-notification kind, or null. */
function approverTypeForOwnerKind(
  kind: OwnerRequestKind,
): RequestApproverType | null {
  switch (kind) {
    case 'LATE':
      return RequestApproverType.LATE;
    case 'EARLY':
      return RequestApproverType.EARLY;
    case 'SUDDEN':
    case 'LEAVE':
      return RequestApproverType.LEAVE;
    case 'OVERTIME':
    case 'SUPPLEMENT':
      return RequestApproverType.BONUS_WORK;
    case 'SALARY_ADVANCE':
      return RequestApproverType.SALARY_ADVANCE;
    case 'SALARY_INQUIRY':
    default:
      return null;
  }
}
import {
  EMPLOYED_STATUSES,
  EmployeeProfile,
  EmploymentStatus,
} from '../entities/employee-profile.entity';
import {
  EmployeeLeaveRequest,
  LeaveType,
  LeaveRequestStatus,
} from '../entities/employee-leave-request.entity';
import { AttendanceStatus } from '../entities/shift-management.entity';
import {
  CycleType,
  ShiftAssignment,
  ShiftSlot,
  ShiftSwap,
  WorkCycle,
  WorkCycleStatus,
  ShiftAssignmentStatus,
  ShiftSwapStatus,
} from '../entities/shift-management.entity';
import { WorkShift } from '../entities/work-shift.entity';
import { StoreApprovalSettingDto } from '../dto/store-approval-setting.dto';
import { DEFAULT_MAX_OVERTIME_MINUTES } from '../dto/store-timekeeping-setting.dto';
import {
  lockEmployeeWorkSupplement,
  lockStoreShiftAvailability,
} from '../shift-availability-lock';
import {
  addDays,
  getWeekDayForDate,
  parseDateOnly,
  singleDayCycleFields,
} from '../shift-schedule.utils';
import { StoreTimekeepingSetting } from '../entities/store-timekeeping-setting.entity';
import {
  NotificationPriority,
  NotificationType,
} from '../../notifications/entities/notification.entity';
import {
  ACTIVITY_ACTIONS,
  toActivityDate,
  toActivityHHmm,
} from '../activity-log.summary';
import {
  vnClockHHmm,
  vnDateString,
  vnMonthOfDateString,
} from '../../../common/utils/vn-calendar';
import {
  describeOwnerRequestNotification,
  OWNER_REQUEST_NOTIFICATION_TYPE,
  type OwnerRequestKind,
} from '../owner-request-notification.utils';
import {
  calculateEarlyMinutes,
  calculateLateMinutes,
  effectiveWindowOf,
  formatDurationVi,
  resolveRequestedInstant,
  supplementWindow,
} from '../attendance-time.utils';
import { createEstimateCostCache } from './payroll.part';
import {
  applyGrace,
  creditedWorkedMinutes,
  resolveAttendanceRules,
} from '../attendance-rules';
import { overtimeEndAt } from '../shift-end-workflow.service';
import type { WorkedTimeMode } from '../worked-time-rules';
import { SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES } from './shared';
import {
  normalizeLeaveType,
  parseLeaveTypeFilter,
  OVERTIME_SHIFT_MISMATCH,
  CLEARED_SHIFT_REQUEST_EFFECTS,
  BLOCKING_LEAVE_TYPE_VALUES,
  leaveBlocksShifts,
  toBlockingLeaveIntervals,
  toShiftInterval,
  type ShiftInterval,
} from './shared';
import { swapTargetNotStarted } from '../work-terms.utils';
import type { StoresService } from '../stores.service';

/**
 * A leave request date as YYYY-MM-DD. A full ISO timestamp keeps its date
 * part, which is what the `date` column did with it before; anything else
 * is 400.
 */
const normalizeLeaveDate = (raw: unknown): string => {
  const value =
    typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw)
      ? raw.slice(0, 10)
      : raw;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException('Ngày của đơn không hợp lệ');
  }
  try {
    parseDateOnly(value);
  } catch {
    throw new BadRequestException('Ngày của đơn không hợp lệ');
  }
  return value;
};

/** 'YYYY-MM-DD' minus one calendar day, computed in UTC to avoid TZ drift. */
const subtractOneCalendarDay = (iso: string): string => {
  const d = new Date(
    Date.UTC(
      Number(iso.slice(0, 4)),
      Number(iso.slice(5, 7)) - 1,
      Number(iso.slice(8, 10)),
    ),
  );
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/**
 * Item 13 compatibility shim. Legacy staff builds submit a multi-day leave with
 * endDate = the return-to-work day (exclusive). New builds submit endDate = the
 * last day off and set endDateInclusive. The backend treats end_date as the
 * inclusive LAST day off everywhere (coverage SQL, scheduling, payroll,
 * notification), so a legacy multi-day, non-shift request must be pulled back
 * one day. Shift-based and single-day requests (LATE/EARLY/OVERTIME) are
 * untouched.
 */
export function legacyLeaveEndDate(
  startDate: string,
  endDate: string,
  shiftAssignmentId: string | null | undefined,
  endDateInclusive: boolean,
): string {
  if (endDateInclusive) return endDate; // new build: already last day off
  if (shiftAssignmentId) return endDate; // shift-based: single occurrence
  if (endDate <= startDate) return endDate; // single day: nothing to subtract
  return subtractOneCalendarDay(endDate);
}

/** "17:00:00" → "19:30:00" is 150; past midnight wraps; null when unknown. */
const overtimeLengthMinutes = (
  start?: string | null,
  end?: string | null,
): number | null => {
  const a = /^(\d{1,2}):(\d{2})/.exec(String(start ?? ''));
  const b = /^(\d{1,2}):(\d{2})/.exec(String(end ?? ''));
  if (!a || !b) return null;
  let minutes =
    Number(b[1]) * 60 + Number(b[2]) - (Number(a[1]) * 60 + Number(a[2]));
  if (minutes <= 0) minutes += 24 * 60;
  return minutes;
};

const isOvertimeShiftMismatch = (error: unknown): boolean => {
  if (!(error instanceof BadRequestException)) return false;
  const response = error.getResponse();
  return (
    typeof response === 'object' &&
    response !== null &&
    (response as { code?: string }).code === OVERTIME_SHIFT_MISMATCH
  );
};

/** Khung giờ hiệu lực của một ca ứng viên khi chia công bổ sung. */
export interface SupplementCandidateWindow {
  start: Date;
  end: Date;
}

/** Một khung con [from, to] của đơn bổ sung công, gắn với ca thứ `index`. */
export interface SupplementCreditPlan {
  index: number;
  from: Date;
  to: Date;
}

/**
 * Chia khung [A, B] của một đơn "Bổ sung công" cho những ca có khung giờ trùng
 * A–B, sao cho tổng thời gian cộng ≤ B − A.
 *
 * Vì sao phải chia thay vì chỉ cộng vào một ca: một khung bổ sung có thể phủ hai
 * ca LIÊN TIẾP không giao giờ trong ngày (ca sáng + ca chiều). Cộng cả B−A vào
 * từng ca sẽ trả gấp đôi; chỉ cộng vào một ca thì ca kia thiếu công.
 *
 * NHƯNG khi hai ca ứng viên có khung giờ chồng NHAU (lịch bất thường: một người
 * hai ca giao giờ) thì KHÔNG chia được an toàn: creditSupplementAssignment lấy
 * giờ vào = min(giờ vào thật, phần được chia), nên giờ vào thật của ca sau kéo
 * công lùi vào phần ca trước và cộng trùng đoạn giao (MAJOR 1). Khi đó quay về
 * cách cũ: cộng cả [A, B] vào DUY NHẤT ca trùng [A,B] nhiều nhất (hoà → bắt đầu
 * sớm nhất). Chỉ các khung ca KHÔNG giao nhau mới chia nhiều ca.
 *
 * Ca KHÔNG lọc theo trạng thái chu kỳ (ca thuộc chu kỳ đã hết hạn vẫn là mục
 * tiêu bổ sung hợp lệ — R1).
 */
export function planSupplementCredits(
  candidates: SupplementCandidateWindow[],
  from: Date,
  to: Date,
): SupplementCreditPlan[] {
  const A = from.getTime();
  const B = to.getTime();
  const overlapping = candidates
    .map((window, index) => ({
      index,
      start: window.start.getTime(),
      end: window.end.getTime(),
    }))
    .filter((c) => c.start < B && A < c.end)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  if (!overlapping.length) return [];

  // Có hai khung ca giao nhau không? (đã xếp theo giờ bắt đầu: một ca bắt đầu
  // trước khi mốc kết thúc lớn nhất trước đó là có giao).
  let maxEnd = -Infinity;
  let windowsOverlap = false;
  for (const c of overlapping) {
    if (c.start < maxEnd) {
      windowsOverlap = true;
      break;
    }
    if (c.end > maxEnd) maxEnd = c.end;
  }

  if (windowsOverlap) {
    // Ca trùng [A,B] nhiều nhất; hoà → bắt đầu sớm nhất (danh sách đã xếp theo
    // giờ bắt đầu, dùng so sánh ">" nên ca sớm nhất trong các ca hoà được giữ).
    let best = overlapping[0];
    let bestOverlap = -Infinity;
    for (const c of overlapping) {
      const ov = Math.min(c.end, B) - Math.max(c.start, A);
      if (ov > bestOverlap) {
        bestOverlap = ov;
        best = c;
      }
    }
    return [{ index: best.index, from: new Date(A), to: new Date(B) }];
  }

  // Khung ca không giao nhau: chia [A,B] theo từng ca, không chồng. Ca cuối ôm
  // nốt tới B (phần sau giờ tan ca của nó là tăng ca, D2); ca giữa chỉ tới giờ
  // tan ca của chính nó.
  const plans: SupplementCreditPlan[] = [];
  let prevTo: number | null = null;
  overlapping.forEach((c, i) => {
    const rawFrom = i === 0 ? A : Math.max(A, c.start);
    const rawTo = i === overlapping.length - 1 ? B : Math.min(B, c.end);
    const creditFrom = prevTo === null ? rawFrom : Math.max(rawFrom, prevTo);
    if (rawTo <= creditFrom) return;
    plans.push({ index: c.index, from: new Date(creditFrom), to: new Date(rawTo) });
    prevTo = rawTo;
  });
  return plans;
}

/**
 * Phút công TRƯỚC giờ bắt đầu ca mà một đơn "Bổ sung công" khai (D2 / R8). Ở
 * chế độ SHIFT, creditedWorkedMinutes tính từ giờ bắt đầu ca nên bỏ phần đến
 * sớm; phải cộng riêng đúng phần khai trước ca, chặn theo độ dài khung khai.
 * ACTUAL mode đã tính từ giờ vào thật nên không cộng. Dùng chung cho lúc duyệt
 * (creditSupplementAssignment) và lúc tính lại (repriceCheckedOutOvertime) để
 * một lượt duyệt tăng ca sau đó không âm thầm xoá phần công trước ca.
 */
export function supplementPreStartMinutes(
  mode: WorkedTimeMode | null | undefined,
  windowStart: Date | null,
  from: Date,
  to: Date,
): number {
  if ((mode ?? 'SHIFT') === 'ACTUAL' || !windowStart) return 0;
  if (from.getTime() >= windowStart.getTime()) return 0;
  const pre = Math.floor((windowStart.getTime() - from.getTime()) / 60_000);
  const span = Math.floor((to.getTime() - from.getTime()) / 60_000);
  return Math.max(0, Math.min(pre, span));
}

/**
 * StoresRequestsPart: requests methods of StoresService, split out of stores.service.ts.
 * They still live on StoresService.prototype (applyClassParts), so DI, callers
 * and routes are unchanged; `this` is the StoresService instance.
 */
export class StoresRequestsPart {
  async createDefaultApprovalSetting(this: StoresService, storeId: string) {
    const defaultSetting = this.approvalSettingRepository.create({
      storeId,
      ...DEFAULT_APPROVAL_SETTING,
      isActive: true,
    });
    return this.approvalSettingRepository.save(defaultSetting);
  }

  // --- Approval Settings ---
  async getApprovalSetting(this: StoresService, storeId: string) {
    let setting = await this.approvalSettingRepository.findOne({
      where: { storeId },
      relations: [
        'primaryApprover',
        'primaryApprover.account',
        'primaryApprover.storeRole',
        'backupApprover',
        'backupApprover.account',
        'backupApprover.storeRole',
      ],
    });

    if (!setting) {
      setting = await this.createDefaultApprovalSetting(storeId);
      // Re-fetch to get relations if needed, or just return defaults with nulls
      return setting;
    }

    const formatApprover = (profile: any) => {
      if (!profile) return null;
      return {
        id: profile.id,
        fullName: profile.account?.fullName || 'N/A',
        role: profile.storeRole?.name || 'Nhân viên',
      };
    };

    return {
      ...setting,
      primaryApprover: formatApprover(setting.primaryApprover),
      backupApprover: formatApprover(setting.backupApprover),
    };
  }

  async upsertApprovalSetting(
    this: StoresService,
    storeId: string,
    data: StoreApprovalSettingDto,
  ) {
    let setting = await this.approvalSettingRepository.findOne({
      where: { storeId },
    });

    // Mở / khoá đăng ký ca cách nhau ít nhất 30 phút. Chỉ xét khi lần lưu này
    // đổi một trong bốn ô: lưu ô khác (vd "gợi ý cảnh báo thiếu người" từ màn
    // Thiết lập ca làm) không bị chặn bởi giá trị cũ đã lưu trước khi có luật.
    const touchesWindow = (
      [
        'shiftRegisterOpenDay',
        'shiftRegisterOpenTime',
        'shiftRegisterCloseDay',
        'shiftRegisterCloseTime',
      ] as const
    ).some(
      (key) =>
        data[key] !== undefined && (!setting || String(data[key]) !== String(setting[key])),
    );
    if (touchesWindow) {
      const gap = shiftRegisterWindowGapMinutes({
        openDay: data.shiftRegisterOpenDay ?? setting?.shiftRegisterOpenDay ?? 'Monday',
        openTime: data.shiftRegisterOpenTime ?? setting?.shiftRegisterOpenTime ?? '08:00',
        closeDay: data.shiftRegisterCloseDay ?? setting?.shiftRegisterCloseDay ?? 'Thursday',
        closeTime: data.shiftRegisterCloseTime ?? setting?.shiftRegisterCloseTime ?? '00:00',
      });
      if (gap === null) {
        throw new BadRequestException('Thời gian mở / khoá đăng ký ca không hợp lệ');
      }
      if (gap < SHIFT_REGISTER_MIN_GAP_MINUTES) {
        throw new BadRequestException(
          `Thời gian mở đăng ký ca và thời gian khoá ca phải cách nhau từ ${SHIFT_REGISTER_MIN_GAP_MINUTES} phút trở lên`,
        );
      }
    }

    if (setting) {
      Object.assign(setting, data);
    } else {
      setting = this.approvalSettingRepository.create({
        ...data,
        storeId,
      });
    }

    return this.approvalSettingRepository.save(setting);
  }

  async processRequest(
    this: StoresService,
    accountId: string,
    requestId: string,
    type: 'REGISTER' | 'SWAP' | 'LEAVE',
    status: 'APPROVED' | 'REJECTED',
    reason?: string,
  ) {
    if (!['APPROVED', 'REJECTED'].includes(status)) {
      throw new BadRequestException('Trạng thái yêu cầu không hợp lệ');
    }
    if (type === 'REGISTER') {
      const assignment = await this.shiftAssignmentRepository.findOne({
        where: { id: requestId },
        relations: ['shiftSlot', 'shiftSlot.cycle', 'shiftSlot.workShift'],
      });
      if (!assignment)
        throw new NotFoundException('Không tìm thấy yêu cầu đăng ký');
      const registerStoreId = assignment.shiftSlot?.cycle?.storeId || '';
      const {
        asOwner: registerAsOwner,
        canViewReasons: registerCanViewReasons,
      } = await this.assertOwnerOrScopedApprover(
        accountId,
        registerStoreId,
        RequestApproverType.SHIFT_REGISTRATION,
        assignment.employeeId,
      );
      if (assignment.status !== ShiftAssignmentStatus.PENDING) {
        throw new BadRequestException('Yêu cầu không còn chờ duyệt');
      }

      const nextStatus =
        status === 'APPROVED'
          ? ShiftAssignmentStatus.APPROVED
          : ShiftAssignmentStatus.CANCELLED;
      const savedAssignment = await this.dataSource.transaction(
        async (manager) => {
          const storeId = registerStoreId;
          await lockStoreShiftAvailability(manager, storeId);
          // R3: an approver removed/narrowed between the pre-check and this
          // write is rejected under the lock; the owner path stays allowed.
          if (
            !(await this.stillOwnerOrScopedApprover(
              registerAsOwner,
              accountId,
              storeId,
              RequestApproverType.SHIFT_REGISTRATION,
              assignment.employeeId,
            ))
          ) {
            throw new ForbiddenException(
              'Bạn không có quyền duyệt yêu cầu này',
            );
          }
          const result = await manager.update(
            ShiftAssignment,
            { id: requestId, status: ShiftAssignmentStatus.PENDING },
            {
              status: nextStatus,
              ...(status === 'REJECTED' && reason ? { note: reason } : {}),
            },
          );
          if (!result.affected) {
            throw new BadRequestException(
              'Yêu cầu đã được cập nhật, vui lòng tải lại',
            );
          }
          const registrationAction =
            status === 'APPROVED'
              ? ACTIVITY_ACTIONS.SHIFT_REGISTRATION_APPROVED
              : ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED;
          await this.logActivity(manager, {
            storeId,
            actorAccountId: accountId,
            subjectEmployeeProfileId: assignment.employeeId,
            action: registrationAction,
            resourceType: 'shift_assignment',
            resourceId: requestId,
            params: this.activityShiftParams(assignment.shiftSlot),
            idempotencyKey: `${registrationAction}:${requestId}`,
          });
          return {
            ...assignment,
            status: nextStatus,
            ...(status === 'REJECTED' && reason ? { note: reason } : {}),
          };
        },
      );

      // Hook: Schedule reminder if approved
      if (savedAssignment.status === ShiftAssignmentStatus.APPROVED) {
        void this.syncReminderAfterAssignmentStatusChange(
          savedAssignment.id,
          ShiftAssignmentStatus.PENDING,
          ShiftAssignmentStatus.APPROVED,
        );
        void this.notifyEmployeesOfNewShifts([savedAssignment.id], 'approved');
      }

      // A1/R2: the registration carries the employee's free-text `note`. On
      // REJECT with a reason it was overwritten with the approver's own text
      // (keep it); otherwise the note is the employee's and must be hidden from
      // a scoped approver without can_view_reasons.
      const registerNoteIsApprovers = status === 'REJECTED' && !!reason;
      return redactDecisionReasons(
        savedAssignment,
        { asOwner: registerAsOwner, canViewReasons: registerCanViewReasons },
        registerNoteIsApprovers ? [] : ['note'],
      );
    } else if (type === 'SWAP') {
      const swap = await this.shiftSwapRepository.findOne({
        where: { id: requestId },
        relations: [
          'fromAssignment',
          'fromAssignment.shiftSlot',
          'fromAssignment.shiftSlot.cycle',
        ],
      });
      if (!swap) throw new NotFoundException('Không tìm thấy yêu cầu đổi ca');
      const sourceStoreId =
        swap.fromAssignment?.shiftSlot?.cycle?.storeId || '';
      const { asOwner: swapAsOwner } = await this.assertOwnerOrScopedApprover(
        accountId,
        sourceStoreId,
        RequestApproverType.SHIFT_CHANGE,
        swap.requestedByEmployeeId,
      );
      if (swap.status !== ShiftSwapStatus.PENDING) {
        throw new BadRequestException('Yêu cầu không còn chờ duyệt');
      }
      if (status === 'APPROVED') {
        const target = await this.profileRepository.findOne({
          where: {
            id: swap.toEmployeeId,
            storeId: sourceStoreId,
            employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
          },
          select: ['id'],
        });
        if (!target)
          throw new BadRequestException(
            'Nhân viên nhận ca không thuộc cửa hàng hoặc đã ngừng hoạt động',
          );
      }

      return this.dataSource.transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, sourceStoreId);
        // R3: re-validate the approver under the lock (owner stays allowed).
        if (
          !(await this.stillOwnerOrScopedApprover(
            swapAsOwner,
            accountId,
            sourceStoreId,
            RequestApproverType.SHIFT_CHANGE,
            swap.requestedByEmployeeId,
          ))
        ) {
          throw new ForbiddenException('Bạn không có quyền duyệt yêu cầu này');
        }
        if (status === 'APPROVED' && swap.fromAssignment) {
          // Người nhận ca chưa tới ngày chính thức vào làm (work-terms.utils.ts),
          // đọc dưới khoá cửa hàng.
          const receiver = await manager.findOne(EmployeeProfile, {
            where: { id: swap.toEmployeeId },
            select: ['id', 'officialStartDate'],
          });
          const notStarted = receiver
            ? swapTargetNotStarted(receiver, swap.fromAssignment.shiftSlot?.workDate)
            : null;
          if (notStarted) throw new BadRequestException(notStarted);
          const result = await manager.update(
            ShiftAssignment,
            {
              id: swap.fromAssignment.id,
              employeeId: swap.fromAssignment.employeeId,
            },
            // The approved late arrival / early leave was the other
            // employee's: the shift is back to its own hours.
            { employeeId: swap.toEmployeeId, ...CLEARED_SHIFT_REQUEST_EFFECTS },
          );
          if (!result.affected)
            throw new BadRequestException(
              'Ca đã được thay đổi, vui lòng tải lại',
            );
        }
        const nextStatus =
          status === 'APPROVED'
            ? ShiftSwapStatus.APPROVED
            : ShiftSwapStatus.REJECTED;
        const result = await manager.update(
          ShiftSwap,
          { id: swap.id, status: ShiftSwapStatus.PENDING },
          { status: nextStatus, note: reason },
        );
        if (!result.affected)
          throw new BadRequestException(
            'Yêu cầu đổi ca đã được cập nhật, vui lòng tải lại',
          );
        const swapAction =
          status === 'APPROVED'
            ? ACTIVITY_ACTIONS.SHIFT_SWAP_APPROVED
            : ACTIVITY_ACTIONS.SHIFT_SWAP_REJECTED;
        await this.logActivity(manager, {
          storeId: sourceStoreId,
          actorAccountId: accountId,
          subjectEmployeeProfileId: swap.requestedByEmployeeId,
          action: swapAction,
          resourceType: 'shift_swap',
          resourceId: swap.id,
          params: {
            workDate: toActivityDate(swap.fromAssignment?.shiftSlot?.workDate),
          },
          idempotencyKey: `${swapAction}:${swap.id}`,
        });
        return { ...swap, status: nextStatus, note: reason };
      });
    } else if (type === 'LEAVE') {
      const leave = await this.leaveRequestRepository.findOne({
        where: { id: requestId },
      });
      if (!leave) throw new NotFoundException('Không tìm thấy đơn nghỉ phép');
      const leaveType = leaveApproverType(leave.type);
      const { asOwner: leaveAsOwner, canViewReasons: leaveCanViewReasons } =
        await this.assertOwnerOrScopedApprover(
          accountId,
          leave.storeId,
          leaveType,
          leave.employeeProfileId,
        );
      if (leave.status !== LeaveRequestStatus.PENDING) {
        throw new BadRequestException('Yêu cầu không còn chờ duyệt');
      }

      const approver = await this.profileRepository.findOne({
        where: { accountId, storeId: leave.storeId },
        select: ['id'],
      });

      const nextStatus =
        status === 'APPROVED'
          ? LeaveRequestStatus.APPROVED
          : LeaveRequestStatus.REJECTED;
      const processed = await this.dataSource.transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, leave.storeId);
        // R3: re-validate the approver under the lock (owner stays allowed).
        if (
          !(await this.stillOwnerOrScopedApprover(
            leaveAsOwner,
            accountId,
            leave.storeId,
            leaveType,
            leave.employeeProfileId,
          ))
        ) {
          throw new ForbiddenException('Bạn không có quyền duyệt yêu cầu này');
        }
        const result = await manager.update(
          EmployeeLeaveRequest,
          { id: requestId, status: LeaveRequestStatus.PENDING },
          {
            status: nextStatus,
            approvedById: (approver?.id ?? null) as any,
            ...(status === 'REJECTED' ? { rejectionReason: reason || '' } : {}),
          },
        );
        if (!result.affected) {
          throw new BadRequestException(
            'Yêu cầu đã được cập nhật, vui lòng tải lại',
          );
        }
        // An approved late arrival / early leave moves the shift's start /
        // end (same transaction: the status and the shift change together).
        const appliedShiftChange =
          status === 'APPROVED'
            ? await this.applyApprovedShiftChange(manager, leave)
            : null;
        const leaveAction =
          status === 'APPROVED'
            ? ACTIVITY_ACTIONS.LEAVE_REQUEST_APPROVED
            : ACTIVITY_ACTIONS.LEAVE_REQUEST_REJECTED;
        await this.logActivity(manager, {
          storeId: leave.storeId,
          actorAccountId: accountId,
          subjectEmployeeProfileId: leave.employeeProfileId,
          action: leaveAction,
          resourceType: 'leave_request',
          resourceId: leave.id,
          params: this.activityLeaveParams(leave),
          idempotencyKey: `${leaveAction}:${leave.id}`,
        });
        return {
          ...leave,
          ...(appliedShiftChange && !leave.shiftAssignmentId
            ? { shiftAssignmentId: appliedShiftChange.assignmentId }
            : {}),
          status: nextStatus,
          approvedById: approver?.id ?? null,
          ...(status === 'REJECTED' ? { rejectionReason: reason || '' } : {}),
          appliedShiftChange,
        };
      });
      if (nextStatus === LeaveRequestStatus.APPROVED) {
        void this.cancelRemindersCoveredByLeave(leave).catch(() => {
          this.logger?.error(
            'Failed to cancel reminders for an approved leave',
          );
        });
      }
      const change = processed.appliedShiftChange;
      // Late / early minutes of a finished shift changed: the payslip's
      // counters follow (worked minutes are never cut by an approval).
      if (change?.phase === 'after') {
        void this.processCheckoutPayroll(change.assignmentId).catch(() => {
          this.logger?.warn(
            'Payslip not refreshed after a late/early approval',
          );
        });
      } else if (change?.phase === 'during') {
        // Đã vào ca, chưa ra: số phút trễ vừa đổi (thường về 0) nên phạt "Đi
        // muộn" trên phiếu đang mở phải bỏ ngay — trước đây chờ tới lúc ra ca
        // nên chủ thấy thưởng / phạt chưa khớp suốt ca.
        void this.recomputePayslipOfAssignment(change.assignmentId).catch(() => {
          this.logger?.warn(
            'Payslip not refreshed after an in-shift late/early approval',
          );
        });
      }
      const kind =
        leave.type === LeaveType.LATE
          ? 'LATE'
          : leave.type === LeaveType.EARLY
            ? 'EARLY'
            : leave.type === LeaveType.OVERTIME
              ? 'OVERTIME'
              : leave.type === LeaveType.SUDDEN
                ? 'SUDDEN'
                : 'LEAVE';
      const leaveApproverName = await this.resolveApproverName(
        leaveAsOwner,
        accountId,
        leave.storeId,
      );
      void this.notifyRequestDecision({
        employeeProfileId: leave.employeeProfileId,
        storeId: leave.storeId,
        requestId: leave.id,
        kind,
        approverName: leaveApproverName,
        approved: nextStatus === LeaveRequestStatus.APPROVED,
        reason: status === 'REJECTED' ? reason : null,
        assignmentId: change?.assignmentId ?? leave.shiftAssignmentId ?? null,
        workDate: String(leave.startDate).slice(0, 10),
        endDate: String(leave.endDate).slice(0, 10),
        // A time only when the shift really moved (or for a refusal): an
        // approval that changed nothing must not promise new hours, nor an
        // old-style overtime leave (it does not extend paid time).
        time: change
          ? vnClockHHmm(change.kind === 'EARLY' ? change.at : change.requested)
          : nextStatus === LeaveRequestStatus.APPROVED
            ? null
            : kind === 'LATE'
              ? leave.startTime
              : kind === 'EARLY'
                ? leave.endTime
                : null,
      });
      // A1: strip the employee's free-text leave reason from the decision
      // response for a scoped approver without can_view_reasons (the approver's
      // own rejectionReason is kept).
      return redactDecisionReasons(
        processed,
        { asOwner: leaveAsOwner, canViewReasons: leaveCanViewReasons },
        ['reason'],
      );
    }

    throw new BadRequestException('Loại yêu cầu không hợp lệ');
  }

  /**
   * The shift a late / early-leave request is about: its own assignment, or
   * (older requests without one) the only shift of that day whose scheduled
   * window contains the requested time.
   */
  async resolveRequestAssignmentId(
    this: StoresService,
    manager: EntityManager,
    leave: EmployeeLeaveRequest,
    time: string,
  ): Promise<string | null> {
    if (leave.shiftAssignmentId) return leave.shiftAssignmentId;
    const workDate = String(leave.startDate).slice(0, 10);
    const candidates = await manager
      .getRepository(ShiftAssignment)
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin('slot.cycle', 'cycle')
      .where('a.employeeId = :employeeId', {
        employeeId: leave.employeeProfileId,
      })
      .andWhere('cycle.storeId = :storeId', { storeId: leave.storeId })
      .andWhere('slot.workDate = :workDate', { workDate })
      .andWhere('a.status IN (:...statuses)', {
        statuses: [
          ShiftAssignmentStatus.APPROVED,
          ShiftAssignmentStatus.CONFIRMED,
          ShiftAssignmentStatus.COMPLETED,
        ],
      })
      .getMany();
    const matching = candidates.filter((a) => {
      const window = effectiveWindowOf({ shiftSlot: a.shiftSlot });
      return !!resolveRequestedInstant(window, workDate, time);
    });
    return matching.length === 1 ? matching[0].id : null;
  }

  /**
   * An approved late arrival ("xin đi trễ", requested arrival T) or early
   * leave ("xin về sớm", requested leave time T) moves the shift's start /
   * end to T, on the locked assignment row:
   *  - before check-in (late) / check-out (early): the shift starts / ends
   *    at T — not late before T, paid from / to T when counted by schedule;
   *  - late approved after check-in: never cuts time already worked (the
   *    start is not later than the check-in); the late minutes are redone;
   *  - early approved during the shift: ends at T, or now if T has passed;
   *  - early approved after check-out: only the early-leave mark goes
   *    (the end is not before the check-out).
   * Returns what changed, or null when the request does not fit a shift
   * (status-only approval, as before).
   */
  async applyApprovedShiftChange(
    this: StoresService,
    manager: EntityManager,
    leave: EmployeeLeaveRequest,
  ): Promise<{
    assignmentId: string;
    kind: 'LATE' | 'EARLY';
    phase: 'before' | 'during' | 'after';
    at: Date;
    /** The time the employee asked for (what the notification says). */
    requested: Date;
  } | null> {
    const kind =
      leave.type === LeaveType.LATE
        ? 'LATE'
        : leave.type === LeaveType.EARLY
          ? 'EARLY'
          : null;
    const time =
      kind === 'LATE'
        ? leave.startTime
        : kind === 'EARLY'
          ? leave.endTime
          : null;
    if (!kind || !time) return null;
    const assignmentId = await this.resolveRequestAssignmentId(
      manager,
      leave,
      time,
    );
    if (!assignmentId) return null;

    const locked = await manager.findOne(ShiftAssignment, {
      where: { id: assignmentId, employeeId: leave.employeeProfileId },
      lock: { mode: 'pessimistic_write' },
    });
    if (
      !locked ||
      locked.status === ShiftAssignmentStatus.CANCELLED ||
      locked.attendanceStatus === AttendanceStatus.ABSENT
    ) {
      return null;
    }
    const withSlot = await manager.findOne(ShiftAssignment, {
      where: { id: assignmentId },
      relations: ['shiftSlot', 'shiftSlot.workShift', 'shiftSlot.cycle'],
    });
    const slot = withSlot?.shiftSlot;
    if (!slot || slot.cycle?.storeId !== leave.storeId) return null;
    const workDate = String(slot.workDate).slice(0, 10);
    const scheduled = effectiveWindowOf({ shiftSlot: slot });
    const requested = resolveRequestedInstant(scheduled, workDate, time);
    if (!requested) return null;
    const current = effectiveWindowOf({
      adjustedStartAt: locked.adjustedStartAt,
      adjustedEndAt: locked.adjustedEndAt,
      shiftSlot: slot,
    });
    const setting = await manager
      .getRepository(StoreTimekeepingSetting)
      .findOne({ where: { storeId: leave.storeId } });
    const rules = resolveAttendanceRules(setting);
    const checkIn = locked.checkInTime ? new Date(locked.checkInTime) : null;
    const checkOut = locked.checkOutTime ? new Date(locked.checkOutTime) : null;
    const updates: Partial<ShiftAssignment> = {};
    let phase: 'before' | 'during' | 'after';
    let at: Date;

    if (kind === 'LATE') {
      // Must still leave a shift to work.
      if (current.end && requested.getTime() >= current.end.getTime())
        return null;
      phase = !checkIn ? 'before' : !checkOut ? 'during' : 'after';
      // Never later than the check-in (time worked is not cut), never before
      // the scheduled start (arriving early is not paid more).
      at =
        checkIn && checkIn.getTime() < requested.getTime()
          ? checkIn
          : requested;
      if (scheduled.start && at.getTime() < scheduled.start.getTime()) {
        at = scheduled.start;
      }
      updates.adjustedStartAt = at;
      updates.lateRequestId = leave.id;
      if (checkIn) {
        updates.lateMinutes = applyGrace(
          calculateLateMinutes(at, checkIn),
          rules,
          'late',
        );
      }
    } else {
      if (current.start && requested.getTime() <= current.start.getTime())
        return null;
      phase = !checkIn ? 'before' : !checkOut ? 'during' : 'after';
      at =
        phase === 'during'
          ? new Date(Math.max(requested.getTime(), Date.now()))
          : phase === 'after' &&
              checkOut &&
              checkOut.getTime() > requested.getTime()
            ? checkOut
            : requested;
      // Never past the end in force: an approval after the end must not
      // pay minutes beyond the shift without an approved overtime.
      if (current.end && at.getTime() > current.end.getTime()) at = current.end;
      updates.adjustedEndAt = at;
      updates.earlyRequestId = leave.id;
      if (checkOut) {
        updates.earlyMinutes = applyGrace(
          calculateEarlyMinutes(at, checkOut),
          rules,
          'early',
        );
      }
    }

    // The attendance status follows the redone late / early minutes; an
    // automatic check-out keeps "Quên chấm công ra".
    if (
      checkIn &&
      locked.attendanceStatus !== AttendanceStatus.FORGOT_CHECKOUT
    ) {
      const late = Number(updates.lateMinutes ?? locked.lateMinutes) || 0;
      const early = checkOut
        ? Number(updates.earlyMinutes ?? locked.earlyMinutes) || 0
        : 0;
      updates.attendanceStatus =
        late > 0 && early > 0
          ? AttendanceStatus.LATE_AND_EARLY
          : late > 0
            ? AttendanceStatus.LATE
            : early > 0
              ? AttendanceStatus.EARLY
              : AttendanceStatus.ON_TIME;
    }
    await manager.update(ShiftAssignment, { id: assignmentId }, updates);
    if (!leave.shiftAssignmentId) {
      await manager.update(
        EmployeeLeaveRequest,
        { id: leave.id },
        {
          shiftAssignmentId: assignmentId,
        },
      );
    }
    return { assignmentId, kind, phase, at, requested };
  }

  /**
   * Tells the employee the owner decided their request (late, early leave,
   * leave or overtime): in-app row + push. Never fails the decision.
   */
  async notifyRequestDecision(
    this: StoresService,
    input: {
      employeeProfileId: string;
      storeId: string;
      requestId: string;
      kind: 'LATE' | 'EARLY' | 'LEAVE' | 'OVERTIME' | 'SUDDEN' | 'SUPPLEMENT';
      approved: boolean;
      reason?: string | null;
      assignmentId?: string | null;
      workDate?: string | null;
      endDate?: string | null;
      /** HH:mm the request is about (arrival, leave or overtime end). */
      time?: string | null;
      /** Scheduled end (HH:mm), for a refused overtime. */
      shiftEnd?: string | null;
      /**
       * The non-owner approver who decided it (N4). When set, the employee is
       * told who decided; null (owner path) keeps the original wording.
       */
      approverName?: string | null;
    },
  ): Promise<void> {
    try {
      const profile = await this.profileRepository.findOne({
        where: { id: input.employeeProfileId },
        select: ['id', 'accountId'],
      });
      if (!profile?.accountId) return;
      const day = (d?: string | null) => {
        const [, m, dd] = String(d || '')
          .slice(0, 10)
          .split('-');
        return m && dd ? `${dd}/${m}` : '';
      };
      const on = input.workDate ? ` ngày ${day(input.workDate)}` : '';
      const clock = String(input.time || '').slice(0, 5);
      const reasonText = input.reason?.trim()
        ? ` Lý do: ${input.reason.trim()}`
        : '';
      const label = {
        LATE: 'Đơn xin đi trễ',
        EARLY: 'Đơn xin về sớm',
        LEAVE: 'Đơn xin nghỉ',
        SUDDEN: 'Đơn xin nghỉ đột xuất',
        OVERTIME: 'Yêu cầu tăng ca',
        SUPPLEMENT: 'Đơn bổ sung công',
      }[input.kind];
      const title = `${label} ${input.approved ? 'đã được duyệt' : 'bị từ chối'}`;
      // Owner path keeps the original "chủ cửa hàng" wording byte-identical; a
      // scoped approver is named instead (N4).
      const decider = input.approverName?.trim() || 'chủ cửa hàng';
      const bySuffix = input.approverName?.trim()
        ? ` Người duyệt: ${input.approverName.trim()}.`
        : '';
      let content: string;
      if (!input.approved) {
        content =
          input.kind === 'OVERTIME' && input.shiftEnd
            ? `Ca${on} vẫn kết thúc lúc ${String(input.shiftEnd).slice(0, 5)}.${reasonText}${bySuffix}`
            : `${label}${on} không được chấp nhận.${reasonText}${bySuffix}`;
      } else if (input.kind === 'LATE' && clock) {
        content = `Ca${on} bắt đầu lúc ${clock}. Đến trước ${clock} không bị tính trễ.${bySuffix}`;
      } else if (input.kind === 'EARLY' && clock) {
        content = `Ca${on} kết thúc lúc ${clock}. Giờ làm được tính đến ${clock}.${bySuffix}`;
      } else if (input.kind === 'OVERTIME' && clock) {
        content = `Ca${on} được tăng ca đến ${clock}. Giờ làm được tính đến ${clock}.${bySuffix}`;
      } else if (input.kind === 'SUPPLEMENT' && clock) {
        content = `Công${on} đã được bổ sung, giờ làm tính đến ${clock}.${bySuffix}`;
      } else if (input.kind === 'LEAVE') {
        const range =
          input.endDate && input.endDate !== input.workDate
            ? ` ${day(input.workDate)} – ${day(input.endDate)}`
            : on;
        content = `Đơn nghỉ${range} đã được ${decider} chấp nhận.`;
      } else {
        content = `${label}${on} đã được ${decider} chấp nhận.`;
      }
      const today = vnDateString();
      await this.notificationsService.create({
        accountId: profile.accountId,
        storeId: input.storeId,
        title,
        content,
        type:
          input.kind === 'OVERTIME'
            ? NotificationType.OVERTIME_REQUEST_STATUS
            : NotificationType.SHIFT_APPROVAL,
        priority: NotificationPriority.HIGH,
        actionUrl:
          input.workDate && String(input.workDate).slice(0, 10) === today
            ? '/(home)'
            : '/(home)/workshift',
        metadata: {
          type: input.approved ? 'REQUEST_APPROVED' : 'REQUEST_REJECTED',
          requestKind: input.kind,
          requestId: input.requestId,
          assignmentId: input.assignmentId ?? null,
          workDate: input.workDate ?? null,
          ...(input.workDate
            ? { workDates: [String(input.workDate).slice(0, 10)] }
            : {}),
        },
      } as any);
    } catch (error) {
      this.logger.warn(
        `[notifyRequestDecision] request ${input.requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Tells the store owner a request arrived — late arrival, early leave,
   * sudden absence, leave, overtime, a payslip question or a salary advance —
   * with what was asked, so it can be decided from the notification. Sent
   * after the request is saved; never fails it.
   */
  async notifyOwnerOfRequest(
    this: StoresService,
    input: {
      storeId: string;
      employeeProfileId: string;
      kind: OwnerRequestKind;
      requestId: string;
      shiftAssignmentId?: string | null;
      workDate?: string | null;
      endDate?: string | null;
      time?: string | null;
      fromTime?: string | null;
      toTime?: string | null;
      minutes?: number | null;
      reason?: string | null;
      amount?: number | null;
      question?: string | null;
      /** Who filed it: the owner filing for an employee is not told of it. */
      actorAccountId?: string | null;
    },
  ): Promise<void> {
    // Hoisted so the approver fan-out below the catch can reuse the exact
    // non-sensitive owner title/content without recomputing it. `ownerText`
    // carries the reason; `ownerReasonFreeText` is the R2 variant for approvers
    // without can_view_reasons (same title/amount, reason stripped).
    let ownerText: { title: string; content: string } | null = null;
    let ownerReasonFreeText: { title: string; content: string } | null = null;
    try {
      const [store, profile, assignment] = await Promise.all([
        this.storeRepository.findOne({
          where: { id: input.storeId },
          select: ['id', 'name', 'ownerAccountId'],
        }),
        this.profileRepository.findOne({
          where: { id: input.employeeProfileId },
          relations: ['account'],
        }),
        input.shiftAssignmentId
          ? this.shiftAssignmentRepository.findOne({
              where: { id: input.shiftAssignmentId },
              relations: ['shiftSlot', 'shiftSlot.workShift'],
            })
          : Promise.resolve(null),
      ]);
      // R4: the genuine early return is only "no owner to anchor on". An
      // owner-FILED request no longer returns here — the owner notification is
      // suppressed below, but the approver fan-out still runs.
      if (!store?.ownerAccountId) return;
      const actorIsOwner =
        !!input.actorAccountId && input.actorAccountId === store.ownerAccountId;
      const slot = assignment?.shiftSlot;
      const window = assignment ? effectiveWindowOf(assignment) : null;
      const workDate =
        (slot?.workDate ? String(slot.workDate).slice(0, 10) : null) ??
        (input.workDate ? String(input.workDate).slice(0, 10) : null);
      // Late / early: how long that is against the shift in force.
      let minutes = input.minutes ?? null;
      if (minutes == null && window && workDate && input.time) {
        const clock = /^(\d{1,2}):(\d{2})/.exec(String(input.time));
        const at = clock
          ? resolveRequestedInstant(
              window,
              workDate,
              `${clock[1].padStart(2, '0')}:${clock[2]}:00`,
            )
          : null;
        if (at && input.kind === 'LATE' && window.start) {
          minutes = Math.round(
            (at.getTime() - window.start.getTime()) / 60_000,
          );
        } else if (at && input.kind === 'EARLY' && window.end) {
          minutes = Math.round((window.end.getTime() - at.getTime()) / 60_000);
        }
      }
      const describeArgs = {
        kind: input.kind,
        who: profile?.account?.fullName?.trim() || 'Một nhân viên',
        shiftName: slot?.workShift?.shiftName ?? null,
        workDate,
        endDate: input.endDate ? String(input.endDate).slice(0, 10) : null,
        shiftStart: window?.start ? vnClockHHmm(window.start) : null,
        shiftEnd: window?.end ? vnClockHHmm(window.end) : null,
        time: input.time ?? null,
        fromTime: input.fromTime ?? null,
        toTime: input.toTime ?? null,
        minutes,
        amount: input.amount ?? null,
      };
      const { title, content } = describeOwnerRequestNotification({
        ...describeArgs,
        reason: input.reason ?? null,
        question: input.question ?? null,
      });
      // R2: reason-free variant — same title and amount, the free-text reason
      // and payslip question dropped — for approvers without can_view_reasons.
      const reasonFree = describeOwnerRequestNotification({
        ...describeArgs,
        reason: null,
        question: null,
      });
      ownerText = { title, content };
      ownerReasonFreeText = { title: reasonFree.title, content: reasonFree.content };
      const isMoney =
        input.kind === 'SALARY_ADVANCE' || input.kind === 'SALARY_INQUIRY';
      // R4: the owner is notified only when the request was NOT filed by the
      // owner; the approver fan-out below always runs.
      if (!actorIsOwner) {
        await this.notificationsService.create({
          accountId: store.ownerAccountId,
          storeId: input.storeId,
          title,
          content,
          type: NotificationType.SYSTEM,
          priority: NotificationPriority.HIGH,
          // App chủ: đơn ca làm mở màn duyệt; ứng lương mở tab yêu cầu của
          // màn lương; câu hỏi về bảng lương đọc ngay trong thông báo.
          actionUrl:
            input.kind === 'SALARY_ADVANCE'
              ? '/(salary)?tab=yeu-cau'
              : input.kind === 'SALARY_INQUIRY'
                ? null
                : '/(work-shift-v2)/approval',
          metadata: {
            type: OWNER_REQUEST_NOTIFICATION_TYPE[input.kind],
            requestKind: input.kind,
            requestId: input.requestId,
            storeId: input.storeId,
            employeeProfileId: input.employeeProfileId,
            ...(input.shiftAssignmentId
              ? { assignmentId: input.shiftAssignmentId }
              : {}),
            ...(!isMoney && workDate ? { workDate, workDates: [workDate] } : {}),
          },
        } as any);
      }
    } catch (error) {
      // Fire-and-forget: this must never reject (it is not awaited).
      this.logger?.warn(
        `[notifyOwnerOfRequest] ${input.kind} ${input.requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    // After the owner (unchanged above), fan the SAME request out to any scoped
    // approver the owner delegated this type to (N3/N5). The owner text is kept;
    // the approver gets the same non-sensitive title/content but is routed to
    // their inbox. Never notifies the requester (actor) or the owner twice.
    const approverType = approverTypeForOwnerKind(input.kind);
    if (approverType && ownerText) {
      await this.fanOutToApprovers({
        storeId: input.storeId,
        targetProfileId: input.employeeProfileId,
        type: approverType,
        actorAccountId: input.actorAccountId ?? null,
        title: ownerText.title,
        content: ownerText.content,
        // R2: approvers without can_view_reasons get the reason-free content.
        contentReasonFree: ownerReasonFreeText?.content ?? ownerText.content,
        metadata: {
          requestKind: input.kind,
          requestId: input.requestId,
          employeeProfileId: input.employeeProfileId,
        },
      });
    }
  }

  /**
   * Fans a new request out to the scoped approvers who may decide it. Best
   * effort and self-contained: a notification failure never fails the request.
   * Excludes the requester, the owner and the subject employee so no one is
   * told of their own request. No-op without the approver collaborator
   * (hand-built unit doubles) — prod always injects it.
   */
  async fanOutToApprovers(
    this: StoresService,
    input: {
      storeId: string;
      targetProfileId: string;
      type: RequestApproverType;
      actorAccountId?: string | null;
      title: string;
      content: string;
      /** R2: content for approvers without can_view_reasons; defaults to
       * `content` for types whose owner text never carries a reason. */
      contentReasonFree?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!this.approverScopeService) return;
    try {
      const [store, target] = await Promise.all([
        this.storeRepository.findOne({
          where: { id: input.storeId },
          select: ['id', 'ownerAccountId'],
        }),
        this.profileRepository.findOne({
          where: { id: input.targetProfileId },
          select: ['id', 'accountId'],
        }),
      ]);
      const exclude = [
        input.actorAccountId ?? undefined,
        store?.ownerAccountId ?? undefined,
        target?.accountId ?? undefined,
      ].filter((id): id is string => !!id);
      const approvers = await this.approverScopeService.matchingApprovers(
        input.storeId,
        input.type,
        input.targetProfileId,
        exclude,
      );
      for (const { accountId, canViewReasons } of approvers) {
        await this.notificationsService.create({
          accountId,
          storeId: input.storeId,
          title: input.title,
          // R2: honour the per-approver reason flag in the push itself.
          content: canViewReasons
            ? input.content
            : input.contentReasonFree ?? input.content,
          type: NotificationType.SYSTEM,
          priority: NotificationPriority.HIGH,
          actionUrl: APPROVER_INBOX_ROUTE,
          metadata: {
            type: 'APPROVER_REQUEST',
            requestType: input.type,
            storeId: input.storeId,
            ...(input.metadata ?? {}),
          },
        } as any);
      }
    } catch (error) {
      this.logger?.warn(
        `[fanOutToApprovers] ${input.type} store ${input.storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Notifies the owner of a brand-new request (types that notify no one today)
   * AND fans it out to the scoped approvers. Owner is suppressed when the actor
   * is the owner. Use `fanOutToApprovers` directly for a type whose owner
   * notification already exists (shift self-registration, custom shift).
   */
  async notifyOwnerAndApprovers(
    this: StoresService,
    input: {
      storeId: string;
      targetProfileId: string;
      type: RequestApproverType;
      actorAccountId?: string | null;
      owner: {
        title: string;
        content: string;
        actionUrl?: string | null;
        metadata?: Record<string, unknown>;
      };
      approver?: {
        title?: string;
        content?: string;
        metadata?: Record<string, unknown>;
      };
    },
  ): Promise<void> {
    try {
      const store = await this.storeRepository.findOne({
        where: { id: input.storeId },
        select: ['id', 'ownerAccountId'],
      });
      if (
        store?.ownerAccountId &&
        input.actorAccountId !== store.ownerAccountId
      ) {
        await this.notificationsService.create({
          accountId: store.ownerAccountId,
          storeId: input.storeId,
          title: input.owner.title,
          content: input.owner.content,
          type: NotificationType.SYSTEM,
          priority: NotificationPriority.HIGH,
          actionUrl: input.owner.actionUrl ?? OWNER_APPROVAL_ROUTE,
          metadata: {
            storeId: input.storeId,
            ...(input.owner.metadata ?? {}),
          },
        } as any);
      }
    } catch (error) {
      this.logger?.warn(
        `[notifyOwnerAndApprovers] owner ${input.type} store ${input.storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    await this.fanOutToApprovers({
      storeId: input.storeId,
      targetProfileId: input.targetProfileId,
      type: input.type,
      actorAccountId: input.actorAccountId ?? null,
      title: input.approver?.title ?? input.owner.title,
      content: input.approver?.content ?? input.owner.content,
      metadata: input.approver?.metadata ?? input.owner.metadata,
    });
  }

  /**
   * The acting approver's display name, for a decision notification (N4). Null
   * on the owner path (owner wording is kept) and best-effort otherwise.
   */
  /** An employee's display name for a notification, or a safe placeholder. */
  async employeeDisplayName(
    this: StoresService,
    employeeProfileId: string,
  ): Promise<string> {
    try {
      const profile = await this.profileRepository.findOne({
        where: { id: employeeProfileId },
        relations: ['account'],
      });
      return profile?.account?.fullName?.trim() || 'Một nhân viên';
    } catch {
      return 'Một nhân viên';
    }
  }

  async resolveApproverName(
    this: StoresService,
    asOwner: boolean,
    accountId: string | undefined,
    storeId: string,
  ): Promise<string | null> {
    if (asOwner || !accountId) return null;
    try {
      const profile = await this.profileRepository.findOne({
        where: { accountId, storeId },
        relations: ['account'],
      });
      return profile?.account?.fullName?.trim() || null;
    } catch {
      return null;
    }
  }

  /**
   * Chặn đơn nhân viên tự gửi theo cài đặt duyệt đơn của cửa hàng (xem
   * request-policy.utils.ts). Cửa hàng chưa lưu cài đặt: mặc định 24h / 2 lần
   * (nghỉ), 12h / 2 lần (đổi ca), 2h / 2 lần (trễ / sớm) — đúng số app nhân
   * viên đang hiển thị. Gọi trong transaction đã khoá hồ sơ nhân viên, nên hai
   * đơn gửi cùng lúc không cùng lọt qua giới hạn số lần.
   */
  async assertApprovalPolicy(
    this: StoresService,
    /** Transaction đang khoá hồ sơ nhân viên; null khi không cần đếm (đăng ký ca). */
    manager: EntityManager | null,
    input: {
      storeId: string;
      employeeProfileId: string;
      kind: RequestPolicyKind;
      /** Thời điểm bị ảnh hưởng; hàm = chỉ tính khi cửa hàng đặt báo trước. */
      affectsAt: Date | null | (() => Promise<Date | null>);
      /** 'YYYY-MM-DD' của ngày bị ảnh hưởng: tháng để đếm số lần. */
      monthDate: string | null;
    },
  ): Promise<void> {
    const saved: StoreApprovalSetting | null =
      (await this.approvalSettingRepository.findOne({
        where: { storeId: input.storeId },
      })) ?? null;
    const policy = saved ?? {
      enableShiftRegistration: true,
      enableLeaveRequest: true,
      enableShiftSwap: true,
      leaveNoticeHours: 24,
      leaveLimitPerMonth: 2,
      swapNoticeHours: 12,
      swapLimitPerMonth: 2,
      lateEarlyNoticeHours: 2,
      lateEarlyLimitPerMonth: 2,
    };
    const month = input.monthDate ? vnMonthOfDateString(input.monthDate) : null;
    const positive = (value: unknown) => Number(value) > 0;
    // Chỉ truy vấn khi cửa hàng có đặt: 0 = không giới hạn / không cần báo trước.
    const limited =
      input.kind === 'LEAVE'
        ? positive(policy.leaveLimitPerMonth)
        : input.kind === 'SWAP'
          ? positive(policy.swapLimitPerMonth)
          : input.kind === 'LATE' || input.kind === 'EARLY'
            ? positive(policy.lateEarlyLimitPerMonth)
            : false;
    const noticed =
      input.kind === 'LEAVE'
        ? positive(policy.leaveNoticeHours)
        : input.kind === 'SWAP'
          ? positive(policy.swapNoticeHours)
          : input.kind === 'LATE' || input.kind === 'EARLY'
            ? positive(policy.lateEarlyNoticeHours)
            : false;
    const affectsAt =
      !noticed
        ? null
        : typeof input.affectsAt === 'function'
          ? await input.affectsAt()
          : input.affectsAt;
    let used = 0;
    const live = In([LeaveRequestStatus.PENDING, LeaveRequestStatus.APPROVED]);
    if (limited && manager && month && (input.kind === 'LEAVE' || input.kind === 'LATE' || input.kind === 'EARLY')) {
      used = await manager.count(EmployeeLeaveRequest, {
        where: {
          employeeProfileId: input.employeeProfileId,
          status: live,
          startDate: Between(month.key, month.lastDate) as any,
          type: In(
            input.kind === 'LEAVE'
              ? [
                  LeaveType.SICK,
                  LeaveType.PERSONAL,
                  LeaveType.VACATION,
                  LeaveType.UNPAID,
                  LeaveType.OTHER,
                ]
              : [LeaveType.LATE, LeaveType.EARLY],
          ),
        },
      });
    } else if (limited && manager && month && input.kind === 'SWAP') {
      const changes = await manager.count(ShiftChangeRequest, {
        where: {
          employeeProfileId: input.employeeProfileId,
          status: In([ShiftChangeRequestStatus.PENDING, ShiftChangeRequestStatus.APPROVED]),
          requestDate: Between(month.key, month.lastDate) as any,
        },
      });
      const swaps = await manager
        .createQueryBuilder(ShiftSwap, 'swap')
        .innerJoin('swap.fromAssignment', 'assignment')
        .innerJoin('assignment.shiftSlot', 'slot')
        .where('swap.requestedByEmployeeId = :employeeId', {
          employeeId: input.employeeProfileId,
        })
        .andWhere('swap.status IN (:...statuses)', {
          statuses: [ShiftSwapStatus.PENDING, ShiftSwapStatus.APPROVED],
        })
        .andWhere('slot.workDate BETWEEN :from AND :to', {
          from: month.key,
          to: month.lastDate,
        })
        .getCount();
      used = changes + swaps;
    }
    const violation = requestPolicyViolation({
      policy,
      kind: input.kind,
      now: new Date(),
      affectsAt,
      usedThisMonth: used,
    });
    if (violation) {
      throw new BadRequestException({ code: REQUEST_POLICY_CODE, message: violation });
    }
  }

  /** Giờ bắt đầu sớm nhất của các ca nhân viên ngày `workDate` (giờ VN). */
  async earliestShiftStartOn(
    this: StoresService,
    manager: EntityManager,
    employeeProfileId: string,
    workDate: string,
  ): Promise<Date | null> {
    const rows = await manager.find(ShiftAssignment, {
      where: {
        employeeId: employeeProfileId,
        status: Not(ShiftAssignmentStatus.CANCELLED),
        shiftSlot: { workDate: workDate as any },
      },
      relations: ['shiftSlot', 'shiftSlot.workShift'],
    });
    let earliest: Date | null = null;
    for (const row of rows) {
      const start = effectiveWindowOf(row).start;
      if (start && (!earliest || start.getTime() < earliest.getTime())) earliest = start;
    }
    return earliest;
  }

  // Leave Request Management (Staff)
  async createLeaveRequest(
    this: StoresService,
    storeId: string,
    data: Record<string, any>,
    accountId: string,
    files?: Express.Multer.File[],
  ) {
    // Employees submit their own requests. Binding the profile to the JWT stops
    // a client from filing (or, via a supplied `id`, overwriting) someone
    // else's request.
    await this.assertEmployeeSelfAccess(
      data?.employeeProfileId,
      accountId,
      storeId,
      'Bạn chỉ có thể gửi đơn cho chính mình',
    );

    const startDate = normalizeLeaveDate(data?.startDate);
    const endDate = normalizeLeaveDate(data?.endDate);
    if (endDate < startDate) {
      throw new BadRequestException('Ngày kết thúc phải sau ngày bắt đầu');
    }
    // Released staff builds send 'LEAVE' (not an enum value: a 500 before).
    const type = normalizeLeaveType(data?.type) ?? LeaveType.PERSONAL;

    const attachments: string[] = [];
    if (files && files.length > 0) {
      files.forEach((file) => {
        attachments.push(`/uploads/${file.filename}`);
      });
    }

    let created: EmployeeLeaveRequest | null = null;
    const result = await this.dataSource.transaction(async (manager) => {
      // Serialise this employee's submissions (as createShiftChangeRequest
      // does) so a double submit cannot slip past the duplicate check.
      await manager.findOne(EmployeeProfile, {
        where: { id: data.employeeProfileId },
        select: ['id'],
        lock: { mode: 'pessimistic_write' },
      });
      const shiftAssignmentId = await this.resolveLeaveShiftAssignmentId(
        manager,
        storeId,
        data.employeeProfileId,
        data?.shiftAssignmentId,
      );

      // Legacy staff builds send endDate = return day; correct it to the last
      // day off before both the duplicate check and persistence so a legacy
      // resubmit dedupes and the stored span is right.
      const effectiveEndDate = legacyLeaveEndDate(
        startDate,
        endDate,
        shiftAssignmentId,
        data?.endDateInclusive === true || data?.endDateInclusive === 'true',
      );

      // Late/Early/Absent screens in released builds submit twice (modal and
      // parent). An identical pending request is returned, not duplicated.
      const duplicate = await manager.findOne(EmployeeLeaveRequest, {
        where: {
          employeeProfileId: data.employeeProfileId,
          type,
          startDate,
          endDate: effectiveEndDate,
          status: LeaveRequestStatus.PENDING,
          shiftAssignmentId: shiftAssignmentId ?? IsNull(),
        },
        order: { createdAt: 'DESC' },
      });
      if (duplicate) return duplicate;

      // Cài đặt duyệt đơn của chủ: bật / tắt, báo trước, số lần trong tháng.
      const policyKind: RequestPolicyKind | null =
        type === LeaveType.LATE
          ? 'LATE'
          : type === LeaveType.EARLY
            ? 'EARLY'
            : type === LeaveType.SUDDEN
              ? 'SUDDEN'
              : type === LeaveType.OVERTIME
                ? null
                : 'LEAVE';
      if (policyKind) {
        const affectsAt = async (): Promise<Date | null> => {
        const linked = shiftAssignmentId
          ? await manager.findOne(ShiftAssignment, {
              where: { id: shiftAssignmentId },
              relations: ['shiftSlot', 'shiftSlot.workShift'],
            })
          : null;
        if (linked) {
          const window = effectiveWindowOf(linked);
          if (policyKind === 'EARLY') {
            const leaveClock = /^(\d{1,2}):(\d{2})/.exec(String(data?.endTime ?? ''));
            const at = leaveClock
              ? resolveRequestedInstant(
                  window,
                  String(linked.shiftSlot?.workDate ?? startDate).slice(0, 10),
                  `${leaveClock[1].padStart(2, '0')}:${leaveClock[2]}:00`,
                )
              : null;
            return at ?? window.end;
          }
          return window.start;
        }
        return (
          (await this.earliestShiftStartOn(manager, data.employeeProfileId, startDate)) ??
          new Date(`${startDate}T00:00:00+07:00`)
        );
        };
        await this.assertApprovalPolicy(manager, {
          storeId,
          employeeProfileId: data.employeeProfileId,
          kind: policyKind,
          affectsAt,
          monthDate: startDate,
        });
      }

      await this.assertShiftChangeRequestFits(
        manager,
        type,
        startDate,
        shiftAssignmentId,
        type === LeaveType.LATE ? data?.startTime : data?.endTime,
        data.employeeProfileId,
      );

      // Explicit allowlist. The previous `create({ ...data })` spread let a
      // client set `id` (turning the save into an update of an arbitrary row),
      // `approvedById`, `approvedAt` and every other column.
      const leaveRequest = manager.create(EmployeeLeaveRequest, {
        storeId,
        employeeProfileId: data.employeeProfileId,
        type,
        startDate,
        endDate: effectiveEndDate,
        startTime: data.startTime,
        endTime: data.endTime,
        reason: data.reason,
        leaveDays: data.leaveDays,
        shiftAssignmentId: shiftAssignmentId ?? undefined,
        attachments,
        status: LeaveRequestStatus.PENDING,
      } as Partial<EmployeeLeaveRequest>);
      const saved = await manager.save(EmployeeLeaveRequest, leaveRequest);
      await this.logActivity(manager, {
        storeId,
        actorAccountId: accountId,
        subjectEmployeeProfileId: data.employeeProfileId,
        action: ACTIVITY_ACTIONS.LEAVE_REQUEST_CREATED,
        resourceType: 'leave_request',
        resourceId: saved.id,
        params: this.activityLeaveParams(saved),
        idempotencyKey: `${ACTIVITY_ACTIONS.LEAVE_REQUEST_CREATED}:${saved.id}`,
      });
      created = saved;
      return saved;
    });
    // A new request (not a resubmitted duplicate): tell the owner.
    const fresh = created as EmployeeLeaveRequest | null;
    if (fresh) {
      void this.notifyOwnerOfRequest({
        storeId,
        employeeProfileId: fresh.employeeProfileId,
        kind:
          fresh.type === LeaveType.LATE
            ? 'LATE'
            : fresh.type === LeaveType.EARLY
              ? 'EARLY'
              : fresh.type === LeaveType.SUDDEN
                ? 'SUDDEN'
                : fresh.type === LeaveType.OVERTIME
                  ? 'OVERTIME'
                  : 'LEAVE',
        requestId: fresh.id,
        shiftAssignmentId: fresh.shiftAssignmentId ?? null,
        workDate: String(fresh.startDate).slice(0, 10),
        endDate: String(fresh.endDate).slice(0, 10),
        time:
          fresh.type === LeaveType.LATE
            ? fresh.startTime
            : fresh.type === LeaveType.EARLY ||
                fresh.type === LeaveType.OVERTIME
              ? fresh.endTime
              : null,
        reason: fresh.reason ?? null,
        actorAccountId: accountId,
      });
    }
    return result;
  }

  /**
   * A late arrival must be asked for a time still ahead; late / early times
   * must fall inside the shift. One late and one early request per shift
   * once approved, and no early leave on a shift with overtime asked for.
   * Times in another format (older builds send "8:30AM") are not checked.
   */
  async assertShiftChangeRequestFits(
    this: StoresService,
    manager: EntityManager,
    type: LeaveType,
    startDate: string,
    shiftAssignmentId: string | null,
    rawTime: unknown,
    employeeProfileId?: string,
  ): Promise<void> {
    if (type !== LeaveType.LATE && type !== LeaveType.EARLY) return;
    const label = type === LeaveType.LATE ? 'đi trễ' : 'về sớm';
    const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(
      String(rawTime ?? '').trim(),
    );
    const clock = match ? `${match[1].padStart(2, '0')}:${match[2]}:00` : null;

    // Same row lock as "Xin tăng ca": an early leave and an overtime sent
    // together for one shift are checked one after the other, so they
    // cannot both get in.
    if (shiftAssignmentId) {
      // (No relation in the lock: FOR UPDATE refuses outer joins. The id
      // was resolved within the caller's store already.)
      await manager.findOne(ShiftAssignment, {
        where: employeeProfileId
          ? { id: shiftAssignmentId, employeeId: employeeProfileId }
          : { id: shiftAssignmentId },
        select: ['id'],
        lock: { mode: 'pessimistic_write' },
      });
    }
    let requested: Date | null = null;
    if (clock && shiftAssignmentId) {
      const assignment = await manager.findOne(ShiftAssignment, {
        where: { id: shiftAssignmentId },
        relations: ['shiftSlot', 'shiftSlot.workShift'],
      });
      if (assignment?.shiftSlot) {
        const window = effectiveWindowOf({ shiftSlot: assignment.shiftSlot });
        requested = resolveRequestedInstant(
          window,
          String(assignment.shiftSlot.workDate).slice(0, 10),
          clock,
        );
        // Strictly inside: arriving at the start is not late, leaving at the
        // end is not early (a 0-minute request changes nothing).
        if (
          !requested ||
          requested.getTime() === window.start?.getTime() ||
          requested.getTime() === window.end?.getTime()
        ) {
          throw new BadRequestException(
            `Giờ xin ${label} phải nằm trong giờ của ca làm.`,
          );
        }
      }
    } else if (clock) {
      requested = new Date(`${startDate}T${clock}+07:00`);
      // Không gắn lượt ca: giờ xin nằm trong một ca qua đêm của ngày đó
      // (ca 22:00 → 04:00, xin trễ đến 01:00) là giờ của ngày hôm sau.
      if (employeeProfileId) {
        const sameDay = await manager.find(ShiftAssignment, {
          where: {
            employeeId: employeeProfileId,
            status: Not(ShiftAssignmentStatus.CANCELLED),
            shiftSlot: { workDate: String(startDate).slice(0, 10) },
          },
          relations: ['shiftSlot', 'shiftSlot.workShift'],
        });
        for (const candidate of sameDay ?? []) {
          if (!candidate.shiftSlot) continue;
          const inShift = resolveRequestedInstant(
            effectiveWindowOf({ shiftSlot: candidate.shiftSlot }),
            String(startDate).slice(0, 10),
            clock,
          );
          if (inShift) {
            requested = inShift;
            break;
          }
        }
      }
    }
    if (
      type === LeaveType.LATE &&
      requested &&
      !Number.isNaN(requested.getTime()) &&
      requested.getTime() <= Date.now()
    ) {
      throw new BadRequestException({
        code: 'LATE_REQUEST_TIME_PASSED',
        message: 'Giờ xin đến phải sau thời điểm hiện tại.',
      });
    }
    if (!shiftAssignmentId) return;
    const approved = await manager.findOne(EmployeeLeaveRequest, {
      where: {
        shiftAssignmentId,
        type,
        status: LeaveRequestStatus.APPROVED,
      },
      select: ['id'],
    });
    if (approved) {
      throw new BadRequestException(
        `Ca làm đã có đơn xin ${label} được duyệt.`,
      );
    }
    if (type === LeaveType.EARLY) {
      const overtime = await manager.findOne(BonusWorkRequest, {
        where: {
          shiftAssignmentId,
          status: In([
            BonusWorkRequestStatus.PENDING,
            BonusWorkRequestStatus.APPROVED,
          ]),
        },
        select: ['id'],
      });
      if (overtime) {
        throw new BadRequestException(
          'Ca làm đã có yêu cầu tăng ca, không thể xin về sớm.',
        );
      }
    }
  }

  /**
   * The shift a leave request is about. Released staff builds send the slot
   * id (the schedule grid's `id`) as `shiftAssignmentId`, which broke the
   * foreign key; it is resolved to the employee's own assignment on that
   * slot. Anything else outside the caller's own assignments in this store
   * is refused.
   */
  async resolveLeaveShiftAssignmentId(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    employeeProfileId: string,
    ref: unknown,
  ): Promise<string | null> {
    if (ref === undefined || ref === null || ref === '') return null;
    const invalid = () =>
      new BadRequestException('Ca làm không hợp lệ cho đơn này');
    if (typeof ref !== 'string' || !isUUID(ref)) throw invalid();

    const own = await manager.findOne(ShiftAssignment, {
      where: {
        id: ref,
        employeeId: employeeProfileId,
        shiftSlot: { cycle: { storeId } },
      },
      select: ['id'],
    });
    if (own) return own.id;

    const onSlot = await manager.findOne(ShiftAssignment, {
      where: {
        shiftSlotId: ref,
        employeeId: employeeProfileId,
        status: Not(ShiftAssignmentStatus.CANCELLED),
        shiftSlot: { cycle: { storeId } },
      },
      select: ['id'],
      order: { createdAt: 'DESC' },
    });
    if (onSlot) return onSlot.id;
    throw invalid();
  }

  async getLeaveRequestsByEmployee(
    this: StoresService,
    employeeProfileId: string,
    accountId?: string,
    type?: string,
  ) {
    const types = parseLeaveTypeFilter(type);
    if (accountId)
      await this.assertEmployeeCalendarAccess(employeeProfileId, accountId);
    return this.leaveRequestRepository.find({
      where: {
        employeeProfileId,
        ...(types ? { type: In(types) } : {}),
      },
      order: { createdAt: 'DESC' },
      relations: ['approvedBy', 'approvedBy.account', 'shiftAssignment'],
    });
  }

  async getLeaveRequestsByStore(
    this: StoresService,
    storeId: string,
    status?: LeaveRequestStatus,
    from?: string,
    to?: string,
  ) {
    const query = this.leaveRequestRepository
      .createQueryBuilder('lr')
      .select([
        'lr.id',
        'lr.storeId',
        'lr.employeeProfileId',
        'lr.startDate',
        'lr.endDate',
        'lr.startTime',
        'lr.endTime',
        'lr.type',
        'lr.reason',
        'lr.status',
        'lr.rejectionReason',
        'lr.createdAt',
        'lr.updatedAt',
      ])
      .leftJoinAndSelect('lr.employeeProfile', 'employeeProfile')
      .leftJoinAndSelect('employeeProfile.account', 'employeeAccount')
      .addSelect([
        'employeeProfile.id',
        'employeeProfile.employeeTypeId',
        'employeeAccount.id',
        'employeeAccount.fullName',
        'employeeAccount.avatar',
      ])
      .leftJoinAndSelect('lr.store', 'store')
      .addSelect(['store.id', 'store.name'])
      .leftJoinAndSelect('lr.shiftAssignment', 'shiftAssignment')
      .addSelect(['shiftAssignment.id'])
      .where('lr.storeId = :storeId', { storeId });
    if (status) query.andWhere('lr.status = :status', { status });
    if (from) query.andWhere('lr.endDate >= :from', { from });
    if (to) query.andWhere('lr.startDate <= :to', { to });
    const leaves = await query.orderBy('lr.createdAt', 'DESC').getMany();
    // Overtime requests tied to a shift ("Xin tăng ca") are reviewed in the
    // same list, shaped like an OVERTIME leave row; approving one goes
    // through POST /stores/approvals/:id with type LEAVE as well.
    const overtime = await this.linkedOvertimeRowsForStore(
      storeId,
      status,
      from,
      to,
    );
    if (!overtime.length) {
      await this.attachRemovedEmployees(storeId, leaves);
      await this.tagLeaveEstimatedCost(storeId, leaves);
      return leaves;
    }
    const merged = [...leaves, ...overtime].sort(
      (a: any, b: any) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    await this.attachRemovedEmployees(storeId, merged);
    await this.tagLeaveEstimatedCost(storeId, merged);
    return merged;
    /* return this.leaveRequestRepository.find({
      where,
      order: { createdAt: 'DESC' },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'approvedBy',
        'approvedBy.account',
        'shiftAssignment',
      ],
    }); */
  }

  /**
   * Cho nghỉ việc là xoá mềm hồ sơ, nên join thường trả hồ sơ `null` và chủ
   * thấy yêu cầu cũ "Không xác định". Điền lại hồ sơ của những dòng đó và đánh
   * dấu `isFormerEmployee` (trường chỉ thêm, client cũ bỏ qua).
   *
   * Đọc riêng thay vì `withDeleted` trên truy vấn danh sách: `withDeleted` bỏ
   * lọc xoá mềm của MỌI bảng, sẽ làm hiện lại cả yêu cầu đã xoá.
   */
  async attachRemovedEmployees(
    this: StoresService,
    storeId: string,
    rows: any[],
    idKey: 'employeeProfileId' | 'employeeId' = 'employeeProfileId',
    relationKey: 'employeeProfile' | 'employee' = 'employeeProfile',
  ): Promise<void> {
    const missing = rows.filter((row) => row[idKey] && !row[relationKey]);
    if (!missing.length) return;
    const removed = await this.profileRepository.find({
      where: { id: In([...new Set(missing.map((row) => row[idKey]))]), storeId },
      relations: ['account', 'storeRole', 'employeeType'],
      select: {
        id: true,
        employeeTypeId: true,
        deletedAt: true,
        account: { id: true, fullName: true, avatar: true },
        storeRole: { id: true, name: true },
        employeeType: { id: true, name: true },
      },
      withDeleted: true,
    });
    const byId = new Map(removed.map((profile) => [profile.id, profile]));
    for (const row of missing) {
      const profile = byId.get(row[idKey]);
      if (!profile) continue;
      row[relationKey] = profile;
      row.isFormerEmployee = !!profile.deletedAt;
    }
  }

  /**
   * Gắn thêm `estimatedCost` (number | null) vào từng dòng của danh sách nghỉ
   * phép / tăng ca cho màn phê duyệt của chủ (trường chỉ thêm, client cũ bỏ qua):
   * - Tăng ca (OVERTIME, có gắn ca) và "Bổ sung công" (isSupplement, không gắn
   *   ca) → đơn giá giờ × số giờ của đơn. Chỉ với hợp đồng trả theo giờ; hợp
   *   đồng khác hoặc đơn thiếu giờ → null (xem estimateShiftCost).
   * - Đi trễ / về sớm → số ÂM: −(đơn giá giờ × số giờ bị cắt khỏi ca), xem
   *   lateEarlyCutHours. Không tìm được ca / hợp đồng không theo giờ → null.
   *   Ca đăng ký tương ứng được tính theo giờ gốc (getShiftRegistrations) nên
   *   phần cắt chỉ bị trừ một lần.
   * - Nghỉ phép / nghỉ đột xuất → 0 (không phát sinh chi phí mới).
   * Không log số tiền; mọi lỗi tính toán đã được estimateShiftCost nuốt về null.
   */
  async tagLeaveEstimatedCost(
    this: StoresService,
    storeId: string,
    rows: any[],
  ): Promise<void> {
    if (!rows?.length) return;
    const cache = createEstimateCostCache();
    const cuts = await this.lateEarlyCutHours(storeId, rows);
    for (const row of rows) {
      const type = String(row?.type ?? '').toUpperCase();
      if (!row?.isSupplement && (type === 'LATE' || type === 'EARLY')) {
        const cut = cuts.get(row.id);
        if (!cut) {
          row.estimatedCost = null;
          continue;
        }
        const cost = await this.estimateShiftCost(
          {
            employeeProfileId: row?.employeeProfileId ?? null,
            storeId,
            workShiftId: cut.workShiftId,
            workDate: cut.workDate,
            start: cut.from,
            end: cut.to,
            hours: cut.hours,
            hourlyOnly: true,
          },
          cache,
        );
        // `cost ? -cost : cost`: giữ null, và không sinh ra -0.
        row.estimatedCost = cost ? -cost : cost;
        continue;
      }
      if (!row?.isSupplement && type !== 'OVERTIME') {
        row.estimatedCost = 0;
        continue;
      }
      const minutes = overtimeLengthMinutes(row?.startTime, row?.endTime);
      if (minutes == null && row?.isSupplement) {
        // Đơn bổ sung công không ghi giờ: không ước tính được.
        row.estimatedCost = null;
        continue;
      }
      row.estimatedCost = await this.estimateShiftCost(
        {
          employeeProfileId: row?.employeeProfileId ?? null,
          storeId,
          workDate: row?.startDate
            ? String(row.startDate).slice(0, 10)
            : null,
          hours: minutes != null ? minutes / 60 : 0,
          hourlyOnly: true,
        },
        cache,
      );
    }
  }

  /**
   * Số giờ một đơn đi trễ / về sớm cắt khỏi ca, theo id đơn:
   * - Đơn đã áp vào ca (ca giữ late_request_id / early_request_id của đơn):
   *   đúng mốc đã dời (adjusted_start_at / adjusted_end_at) so với giờ gốc —
   *   mốc này có thể khác giờ xin (vd đã chấm công vào trước giờ xin trễ).
   * - Đơn chờ duyệt / bị từ chối: giờ xin so với giờ gốc của ca gắn với đơn.
   * Đơn không gắn ca nào tìm được thì không có trong kết quả (→ null).
   */
  async lateEarlyCutHours(
    this: StoresService,
    storeId: string,
    rows: any[],
  ): Promise<
    Map<
      string,
      {
        hours: number;
        from: Date;
        to: Date;
        workShiftId: string | null;
        workDate: string;
      }
    >
  > {
    const result = new Map<
      string,
      {
        hours: number;
        from: Date;
        to: Date;
        workShiftId: string | null;
        workDate: string;
      }
    >();
    const requests = rows.filter((row) => {
      const type = String(row?.type ?? '').toUpperCase();
      return (
        row?.id && !row?.isSupplement && (type === 'LATE' || type === 'EARLY')
      );
    });
    if (!requests.length) return result;
    const requestIds = requests.map((row) => row.id);
    const linkedIds = [
      ...new Set(
        requests
          .map((row) => row.shiftAssignment?.id ?? row.shiftAssignmentId)
          .filter(Boolean),
      ),
    ];
    let assignments: ShiftAssignment[] = [];
    try {
      assignments = await this.shiftAssignmentRepository.find({
        where: [
          ...(linkedIds.length
            ? [{ id: In(linkedIds), shiftSlot: { cycle: { storeId } } }]
            : []),
          { lateRequestId: In(requestIds), shiftSlot: { cycle: { storeId } } },
          { earlyRequestId: In(requestIds), shiftSlot: { cycle: { storeId } } },
        ],
        relations: ['shiftSlot', 'shiftSlot.workShift'],
      });
    } catch {
      // Danh sách vẫn hiển thị; số tiền của đơn đi trễ / về sớm về null.
      return result;
    }
    const byId = new Map(assignments.map((item) => [item.id, item]));
    const byLate = new Map(
      assignments
        .filter((item) => item.lateRequestId)
        .map((item) => [item.lateRequestId as string, item]),
    );
    const byEarly = new Map(
      assignments
        .filter((item) => item.earlyRequestId)
        .map((item) => [item.earlyRequestId as string, item]),
    );
    for (const row of requests) {
      const isLate = String(row.type).toUpperCase() === 'LATE';
      const applied = (isLate ? byLate : byEarly).get(row.id);
      const assignment =
        applied ?? byId.get(row.shiftAssignment?.id ?? row.shiftAssignmentId);
      if (!assignment || assignment.employeeId !== row.employeeProfileId) {
        continue;
      }
      const window = effectiveWindowOf(assignment);
      const { scheduledStart, scheduledEnd } = window;
      if (!scheduledStart || !scheduledEnd || !assignment.shiftSlot) continue;
      const workDate = String(assignment.shiftSlot.workDate).slice(0, 10);
      const moved = applied
        ? isLate
          ? window.start
          : window.end
        : resolveRequestedInstant(
            window,
            workDate,
            isLate ? row.startTime : row.endTime,
          );
      if (!moved) continue;
      const from = isLate ? scheduledStart : moved;
      const to = isLate ? moved : scheduledEnd;
      const hours = Math.max(0, (to.getTime() - from.getTime()) / 3_600_000);
      result.set(row.id, {
        hours,
        from,
        to,
        workShiftId: assignment.shiftSlot.workShiftId ?? null,
        workDate,
      });
    }
    return result;
  }

  /** Overtime and "bổ sung công" requests of a store as OVERTIME leave rows. */
  async linkedOvertimeRowsForStore(
    this: StoresService,
    storeId: string,
    status?: LeaveRequestStatus | string,
    from?: string,
    to?: string,
  ): Promise<any[]> {
    let rows: BonusWorkRequest[] = [];
    try {
      const query = this.bonusWorkRequestRepository
        .createQueryBuilder('bw')
        .leftJoinAndSelect('bw.employeeProfile', 'employeeProfile')
        .leftJoinAndSelect('employeeProfile.account', 'employeeAccount')
        // Cả đơn không gắn ca ("Bổ sung công" từ nút Flash): trước đây bị lọc
        // bỏ nên chủ không bao giờ thấy để duyệt.
        .where('bw.storeId = :storeId', { storeId });
      if (status) query.andWhere('bw.status = :status', { status });
      if (from) query.andWhere('bw.requestDate >= :from', { from });
      if (to) query.andWhere('bw.requestDate <= :to', { to });
      rows = await query.orderBy('bw.createdAt', 'DESC').take(500).getMany();
    } catch {
      // Best effort: the leave requests are still listed.
      return [];
    }
    return rows.map((bw) => ({
      id: bw.id,
      storeId: bw.storeId,
      employeeProfileId: bw.employeeProfileId,
      startDate: bw.requestDate,
      endDate: bw.requestDate,
      startTime: bw.startTime,
      endTime: bw.endTime,
      type: LeaveType.OVERTIME,
      reason: bw.reason,
      status: bw.status,
      rejectionReason: bw.rejectionReason,
      createdAt: bw.createdAt,
      updatedAt: bw.updatedAt,
      employeeProfile: bw.employeeProfile
        ? {
            id: bw.employeeProfile.id,
            employeeTypeId: (bw.employeeProfile as any).employeeTypeId,
            account: bw.employeeProfile.account
              ? {
                  id: bw.employeeProfile.account.id,
                  fullName: bw.employeeProfile.account.fullName,
                  avatar: (bw.employeeProfile.account as any).avatar,
                }
              : null,
          }
        : null,
      store: { id: storeId },
      shiftAssignment: bw.shiftAssignmentId ? { id: bw.shiftAssignmentId } : null,
      source: 'BONUS_WORK',
      /** Không gắn ca: "Bổ sung công" (app chủ ghi "Xin bổ sung công"). */
      isSupplement: !bw.shiftAssignmentId,
    }));
  }

  async cancelLeaveRequest(this: StoresService, id: string, accountId: string) {
    const request = await this.leaveRequestRepository.findOne({
      where: { id },
    });
    if (!request) throw new NotFoundException('Không tìm thấy đơn xin nghỉ');
    // The owning profile is read from the stored request and matched against
    // the caller's account. Previously the profile id came from the request
    // body, so anyone could cancel anyone else's request.
    await this.assertEmployeeSelfAccess(
      request.employeeProfileId,
      accountId,
      undefined,
      'Bạn không có quyền hủy đơn này',
    );
    if (request.status !== LeaveRequestStatus.PENDING) {
      throw new BadRequestException('Chỉ có thể hủy đơn đang chờ duyệt');
    }
    request.status = LeaveRequestStatus.CANCELLED;
    const saved = await this.leaveRequestRepository.save(request);
    await this.logActivity(null, {
      storeId: request.storeId,
      actorAccountId: accountId,
      subjectEmployeeProfileId: request.employeeProfileId,
      action: ACTIVITY_ACTIONS.LEAVE_REQUEST_CANCELLED,
      resourceType: 'leave_request',
      resourceId: request.id,
      params: this.activityLeaveParams(request),
      idempotencyKey: `${ACTIVITY_ACTIONS.LEAVE_REQUEST_CANCELLED}:${request.id}`,
    });
    return saved;
  }

  // ===== Shift Change Request Management =====
  async resolveShiftChangeReferences(
    this: StoresService,
    storeId: string,
    referenceIds: string[],
  ) {
    const ids = [...new Set(referenceIds.filter(Boolean))];
    if (!ids.length) return new Map<string, Record<string, unknown>>();

    // The legacy request stores opaque UUIDs. They may identify either an
    // assignment or a slot, so resolve each bounded set in the request store.
    const [assignments, slots] = await Promise.all([
      this.shiftAssignmentRepository.find({
        where: { id: In(ids), shiftSlot: { cycle: { storeId } } },
        relations: ['shiftSlot', 'shiftSlot.workShift'],
      }),
      this.shiftSlotRepository.find({
        where: { id: In(ids), cycle: { storeId } },
        relations: ['workShift'],
      }),
    ]);
    const references = new Map<string, Record<string, unknown>>();
    for (const assignment of assignments) {
      const slot = assignment.shiftSlot;
      references.set(assignment.id, {
        id: assignment.id,
        referenceType: 'assignment',
        assignmentId: assignment.id,
        slotId: slot?.id,
        shiftName: slot?.workShift?.shiftName || 'Ca làm việc',
        workDate: slot?.workDate,
        startTime: slot?.startTime || slot?.workShift?.startTime,
        endTime: slot?.endTime || slot?.workShift?.endTime,
        location: slot?.location,
        employeeId: assignment.employeeId,
        status: assignment.status,
      });
    }
    for (const slot of slots) {
      if (references.has(slot.id)) continue;
      references.set(slot.id, {
        id: slot.id,
        referenceType: 'slot',
        slotId: slot.id,
        shiftName: slot.workShift?.shiftName || 'Ca làm việc',
        workDate: slot.workDate,
        startTime: slot.startTime || slot.workShift?.startTime,
        endTime: slot.endTime || slot.workShift?.endTime,
        location: slot.location,
      });
    }
    return references;
  }

  async createShiftChangeRequest(
    this: StoresService,
    data: {
      storeId: string;
      employeeProfileId: string;
      currentShiftId?: string;
      requestedShiftId?: string;
      requestDate: string;
      reason?: string;
      attachments?: string[];
    },
    accountId?: string,
  ) {
    if (!accountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    if (!data.currentShiftId && !data.requestedShiftId) {
      throw new BadRequestException(
        'Phải cung cấp ca hiện tại hoặc ca muốn đổi',
      );
    }

    const employee = await this.profileRepository.findOne({
      where: {
        id: data.employeeProfileId,
        storeId: data.storeId,
        accountId,
        // Anyone who can be rostered may ask to change a shift (probation
        // included); on-leave staff have no shifts to change.
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      select: ['id', 'storeId', 'accountId'],
    });
    if (!employee) {
      throw new ForbiddenException(
        'Bạn không thể tạo yêu cầu cho nhân viên này',
      );
    }
    const references = await this.resolveShiftChangeReferences(data.storeId, [
      data.currentShiftId || '',
      data.requestedShiftId || '',
    ]);
    const referenceIds = [data.currentShiftId, data.requestedShiftId].filter(
      Boolean,
    ) as string[];
    if (references.size !== new Set(referenceIds).size) {
      throw new BadRequestException(
        'Ca làm không thuộc cửa hàng này hoặc không tồn tại',
      );
    }
    const currentReference = data.currentShiftId
      ? references.get(data.currentShiftId)
      : undefined;
    if (
      currentReference?.referenceType === 'assignment' &&
      currentReference.employeeId !== employee.id
    ) {
      throw new ForbiddenException('Ca hiện tại không thuộc nhân viên này');
    }
    if (
      currentReference?.referenceType === 'assignment' &&
      currentReference.status === ShiftAssignmentStatus.CANCELLED
    ) {
      throw new BadRequestException('Ca hiện tại đã bị hủy');
    }
    if (currentReference?.referenceType === 'slot') {
      const assignment = await this.shiftAssignmentRepository.findOne({
        where: {
          shiftSlotId: currentReference.slotId as string,
          employeeId: employee.id,
          status: Not(ShiftAssignmentStatus.CANCELLED),
        },
        select: ['id', 'status'],
      });
      if (!assignment) {
        throw new ForbiddenException('Ca hiện tại không thuộc nhân viên này');
      }
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      // Serialize pending requests for this employee so the duplicate check
      // remains safe when two submissions arrive concurrently.
      const lockedEmployee = await manager.findOne(EmployeeProfile, {
        where: {
          id: data.employeeProfileId,
          storeId: data.storeId,
          accountId,
          employmentStatus: EmploymentStatus.ACTIVE,
        },
        select: ['id'],
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedEmployee) {
        throw new ForbiddenException('Nhân viên không còn thuộc cửa hàng này');
      }

      const existing = await manager.findOne(ShiftChangeRequest, {
        where: {
          storeId: data.storeId,
          employeeProfileId: data.employeeProfileId,
          currentShiftId: data.currentShiftId ? data.currentShiftId : IsNull(),
          requestedShiftId: data.requestedShiftId
            ? data.requestedShiftId
            : IsNull(),
          requestDate: data.requestDate,
          status: ShiftChangeRequestStatus.PENDING,
        },
      });
      if (existing) {
        throw new ConflictException('Yêu cầu đổi ca tương tự đang chờ duyệt');
      }

      // Cài đặt duyệt đơn: đổi ca bật / tắt, báo trước, số lần trong tháng.
      const reference = currentReference ?? (data.requestedShiftId ? references.get(data.requestedShiftId) : undefined);
      const referenceDate = reference?.workDate
        ? String(reference.workDate).slice(0, 10)
        : String(data.requestDate).slice(0, 10);
      const referenceClock = /^(\d{1,2}):(\d{2})/.exec(String(reference?.startTime ?? ''));
      await this.assertApprovalPolicy(manager, {
        storeId: data.storeId,
        employeeProfileId: data.employeeProfileId,
        kind: 'SWAP',
        affectsAt: new Date(
          `${referenceDate}T${
            referenceClock ? `${referenceClock[1].padStart(2, '0')}:${referenceClock[2]}` : '00:00'
          }:00+07:00`,
        ),
        monthDate: referenceDate,
      });

      const request = manager.create(ShiftChangeRequest, {
        storeId: data.storeId,
        employeeProfileId: data.employeeProfileId,
        currentShiftId: data.currentShiftId ?? undefined,
        requestedShiftId: data.requestedShiftId ?? undefined,
        requestDate: data.requestDate,
        reason: data.reason ?? undefined,
        attachments: data.attachments ? JSON.stringify(data.attachments) : null,
        status: ShiftChangeRequestStatus.PENDING,
      });
      const saved = await manager.save(ShiftChangeRequest, request);
      await this.logActivity(manager, {
        storeId: data.storeId,
        actorAccountId: accountId,
        subjectEmployeeProfileId: data.employeeProfileId,
        action: ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_CREATED,
        resourceType: 'shift_change_request',
        resourceId: saved.id,
        params: { requestDate: toActivityDate(data.requestDate) },
        idempotencyKey: `${ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_CREATED}:${saved.id}`,
      });
      return saved;
    });

    // Owner + scoped approver fan-out (A2: this request notified no one before).
    const who = await this.employeeDisplayName(data.employeeProfileId);
    const on = ddmmFromDateString(data.requestDate);
    void this.notifyOwnerAndApprovers({
      storeId: data.storeId,
      targetProfileId: data.employeeProfileId,
      type: RequestApproverType.SHIFT_CHANGE,
      actorAccountId: accountId,
      owner: {
        title: 'Yêu cầu đổi ca',
        content: `Nhân viên ${who} xin đổi ca${on}.`,
        metadata: { type: 'SHIFT_CHANGE_REQUEST', requestId: saved.id },
      },
    });
    return saved;
  }

  async getShiftChangeRequestsByEmployee(
    this: StoresService,
    employeeProfileId: string,
    accountId?: string,
    expectedStoreId?: string,
    filters?: {
      status?: ShiftChangeRequestStatus;
      startDate?: string;
      endDate?: string;
    },
  ) {
    if (!accountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const profile = await this.assertEmployeeCalendarAccess(
      employeeProfileId,
      accountId,
      expectedStoreId,
    );

    const where: any = {
      employeeProfileId,
      storeId: expectedStoreId ?? profile.storeId,
    };
    if (filters?.status) where.status = filters.status;
    this.applyShiftChangeRequestDateRange(where, filters);
    const requests = await this.shiftChangeRequestRepository.find({
      where,
      order: { createdAt: 'DESC' },
    });
    // Staff may inspect their own request state, but approver profiles/accounts
    // are owner-only data and must not cross the mobile API boundary.
    return requests.map((request) => ({
      id: request.id,
      storeId: request.storeId,
      employeeProfileId: request.employeeProfileId,
      currentShiftId: request.currentShiftId,
      requestedShiftId: request.requestedShiftId,
      requestDate: request.requestDate,
      reason: request.reason,
      status: request.status,
      approvedById: request.approvedById,
      rejectionReason: request.rejectionReason,
      attachments: request.attachments,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
    }));
  }

  async getShiftChangeRequestsByStore(
    this: StoresService,
    storeId: string,
    status?: ShiftChangeRequestStatus,
    accountId?: string,
    pagination?: {
      page?: number;
      limit?: number;
      startDate?: string;
      endDate?: string;
    },
  ): Promise<
    | ShiftChangeRequest[]
    | { data: unknown[]; page: number; limit: number; total: number }
  > {
    if (!accountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, accountId);

    const where: any = { storeId };
    if (status) where.status = status;
    this.applyShiftChangeRequestDateRange(where, pagination);
    const findOptions = {
      where,
      order: { createdAt: 'DESC' as const },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'approvedBy',
        'approvedBy.account',
      ],
    };
    const paginated = Boolean(pagination?.page || pagination?.limit);
    const page = pagination?.page || 1;
    const limit = pagination?.limit || 20;
    const [requests, total] = paginated
      ? await this.shiftChangeRequestRepository.findAndCount({
          ...findOptions,
          skip: (page - 1) * limit,
          take: limit,
        })
      : [await this.shiftChangeRequestRepository.find(findOptions), 0];
    await this.attachRemovedEmployees(storeId, requests);
    const references = await this.resolveShiftChangeReferences(
      storeId,
      requests.flatMap((request) => [
        request.currentShiftId || '',
        request.requestedShiftId || '',
      ]),
    );
    const data = requests.map((request) => ({
      ...request,
      currentShift: request.currentShiftId
        ? references.get(request.currentShiftId) || null
        : null,
      requestedShift: request.requestedShiftId
        ? references.get(request.requestedShiftId) || null
        : null,
      // Đổi ca không phát sinh chi phí mới (chỉ hoán người/giờ trong ca đã có
      // ngân sách) → estimatedCost 0. Trường chỉ thêm cho màn phê duyệt của chủ.
      estimatedCost: 0,
    }));
    return paginated ? { data, page, limit, total } : data;
  }

  applyShiftChangeRequestDateRange(
    this: StoresService,
    where: Record<string, unknown>,
    range?: { startDate?: string; endDate?: string },
  ) {
    if (range?.startDate && range.endDate) {
      where.requestDate = Between(range.startDate, range.endDate);
    } else if (range?.startDate) {
      where.requestDate = MoreThanOrEqual(range.startDate);
    } else if (range?.endDate) {
      where.requestDate = LessThanOrEqual(range.endDate);
    }
  }

  async reviewShiftChangeRequest(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
    status:
      | ShiftChangeRequestStatus.APPROVED
      | ShiftChangeRequestStatus.REJECTED,
    rejectionReason?: string,
  ) {
    if (!ownerAccountId)
      throw new BadRequestException('Không xác định được người duyệt');
    const request = await this.shiftChangeRequestRepository.findOne({
      where: { id },
    });
    if (!request) throw new NotFoundException('Không tìm thấy yêu cầu đổi ca');
    const { asOwner: changeAsOwner, canViewReasons: changeCanViewReasons } =
      await this.assertOwnerOrScopedApprover(
        ownerAccountId,
        request.storeId,
        RequestApproverType.SHIFT_CHANGE,
        request.employeeProfileId,
      );

    // The owner or scoped approver may have no employee profile (owner) — scope
    // this optional lookup to the request store and persist null when absent.
    const ownerProfile = await this.profileRepository.findOne({
      where: { accountId: ownerAccountId, storeId: request.storeId },
      select: ['id'],
    });
    const result = await this.dataSource.transaction(async (manager) => {
      // H3: re-validate the approver in the same transaction as the conditional
      // status update (owner path returns true without an extra read).
      if (
        !(await this.stillOwnerOrScopedApprover(
          changeAsOwner,
          ownerAccountId,
          request.storeId,
          RequestApproverType.SHIFT_CHANGE,
          request.employeeProfileId,
        ))
      ) {
        throw new ForbiddenException('Bạn không có quyền duyệt yêu cầu này');
      }
      const updated = await manager.update(
        ShiftChangeRequest,
        {
          id,
          storeId: request.storeId,
          status: ShiftChangeRequestStatus.PENDING,
        },
        {
          status,
          approvedById: ownerProfile?.id ?? null,
          rejectionReason:
            status === ShiftChangeRequestStatus.REJECTED
              ? (rejectionReason ?? null)
              : null,
        },
      );
      if (updated.affected) {
        const reviewAction =
          status === ShiftChangeRequestStatus.APPROVED
            ? ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_APPROVED
            : ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_REJECTED;
        await this.logActivity(manager, {
          storeId: request.storeId,
          actorAccountId: ownerAccountId,
          subjectEmployeeProfileId: request.employeeProfileId,
          action: reviewAction,
          resourceType: 'shift_change_request',
          resourceId: id,
          params: { requestDate: toActivityDate(request.requestDate) },
          idempotencyKey: `${reviewAction}:${id}`,
        });
      }
      return updated;
    });
    if (!result.affected) {
      throw new BadRequestException('Yêu cầu không còn chờ duyệt');
    }
    // A1: strip the employee's free-text change reason for a scoped approver
    // without can_view_reasons (the approver's rejectionReason is kept).
    return redactDecisionReasons(
      {
        ...request,
        status,
        approvedById: ownerProfile?.id ?? null,
        rejectionReason:
          status === ShiftChangeRequestStatus.REJECTED
            ? (rejectionReason ?? null)
            : null,
      },
      { asOwner: changeAsOwner, canViewReasons: changeCanViewReasons },
      ['reason'],
    );
  }

  async approveShiftChangeRequest(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
  ) {
    return this.reviewShiftChangeRequest(
      id,
      ownerAccountId,
      ShiftChangeRequestStatus.APPROVED,
    );
  }

  async rejectShiftChangeRequest(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
    reason?: string,
  ) {
    return this.reviewShiftChangeRequest(
      id,
      ownerAccountId,
      ShiftChangeRequestStatus.REJECTED,
      reason,
    );
  }

  async cancelShiftChangeRequest(
    this: StoresService,
    id: string,
    employeeProfileId: string | undefined,
    actorAccountId?: string,
  ) {
    if (!employeeProfileId)
      throw new BadRequestException('Không xác định được nhân viên');
    const request = await this.shiftChangeRequestRepository.findOne({
      where: { id },
    });
    if (!request) throw new NotFoundException('Không tìm thấy yêu cầu đổi ca');
    if (request.employeeProfileId !== employeeProfileId) {
      throw new BadRequestException('Bạn không có quyền hủy yêu cầu này');
    }
    if (request.status !== ShiftChangeRequestStatus.PENDING) {
      throw new BadRequestException('Chỉ có thể hủy yêu cầu đang chờ duyệt');
    }
    request.status = ShiftChangeRequestStatus.CANCELLED;
    const saved = await this.shiftChangeRequestRepository.save(request);
    await this.logActivity(null, {
      storeId: request.storeId,
      actorAccountId: actorAccountId ?? null,
      subjectEmployeeProfileId: request.employeeProfileId,
      action: ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_CANCELLED,
      resourceType: 'shift_change_request',
      resourceId: request.id,
      params: { requestDate: toActivityDate(request.requestDate) },
      idempotencyKey: `${ACTIVITY_ACTIONS.SHIFT_CHANGE_REQUEST_CANCELLED}:${request.id}`,
    });
    return saved;
  }

  // ===== Bonus Work Request Management =====
  /**
   * "Xin tăng ca" for a shift: until `endTime` (Vietnam clock, after the
   * shift end, possibly past midnight), at most the store's "Tăng ca tối đa
   * mỗi ca". Tied to the employee's assignment (given, or found from the
   * slot), which must be upcoming or under way and not checked out; one
   * pending/approved request per shift, none with an early leave. The start
   * is the shift end, whatever the client sent.
   *
   * Older builds send only a slot and fixed 17:00-18:00 times: when such a
   * request does not fit a shift it is saved unlinked, as it always was.
   */
  async createBonusWorkRequest(
    this: StoresService,
    data: {
      storeId: string;
      employeeProfileId: string;
      shiftSlotId?: string | null;
      shiftAssignmentId?: string | null;
      requestDate: string;
      startTime?: string;
      endTime?: string;
      reason?: string;
      attachments?: string[];
    },
    actorAccountId?: string,
  ) {
    const strict = !!data.shiftAssignmentId;
    let assignmentId = data.shiftAssignmentId || null;
    if (!assignmentId && data.shiftSlotId) {
      const bySlot = await this.shiftAssignmentRepository.findOne({
        where: {
          shiftSlotId: data.shiftSlotId,
          employeeId: data.employeeProfileId,
          status: In([
            ShiftAssignmentStatus.APPROVED,
            ShiftAssignmentStatus.CONFIRMED,
          ]),
        },
      });
      assignmentId = bySlot?.id ?? null;
    }

    const saveUnlinked = async () => {
      // "Bổ sung công" (đơn không gắn ca): luật hợp lệ DUY NHẤT là khung giờ đã
      // khai phải ĐÃ QUA — không khai công cho tương lai. Chặn ở đây (và chặn cả
      // đường rơi về từ nhánh gắn ca của bản app cũ) để đơn chỉ chờ chủ xác nhận
      // giờ chứ không bao giờ chờ cho tới khi khung giờ trôi qua. Bản app cũ luôn
      // gửi đủ ngày + giờ nên vẫn đi qua được.
      const startHHmm = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?$/.exec(
        String(data.startTime ?? '').trim(),
      );
      const endHHmm = /^(\d{1,2}):([0-5]\d)(?::[0-5]\d)?$/.exec(
        String(data.endTime ?? '').trim(),
      );
      const window = supplementWindow(
        data.requestDate,
        data.startTime,
        data.endTime,
      );
      if (!startHHmm || !endHHmm || !window) {
        throw new BadRequestException(
          'Vui lòng nhập ngày, giờ vào ca và giờ tan ca hợp lệ.',
        );
      }
      // So HH:mm (bỏ giây): trùng giờ thì khung +24h thành cả ngày, vô nghĩa.
      if (
        `${startHHmm[1].padStart(2, '0')}:${startHHmm[2]}` ===
        `${endHHmm[1].padStart(2, '0')}:${endHHmm[2]}`
      ) {
        throw new BadRequestException(
          'Giờ vào và giờ ra không được trùng nhau',
        );
      }
      if (window.to.getTime() > Date.now()) {
        throw new BadRequestException({
          code: 'SUPPLEMENT_WINDOW_IN_FUTURE',
          message:
            'Chỉ bổ sung công cho khoảng thời gian đã qua. Giờ tan ca phải trước thời điểm hiện tại.',
        });
      }
      const request = this.bonusWorkRequestRepository.create({
        storeId: data.storeId,
        employeeProfileId: data.employeeProfileId,
        shiftSlotId: data.shiftSlotId || undefined,
        requestDate: data.requestDate,
        startTime: data.startTime || undefined,
        endTime: data.endTime || undefined,
        reason: data.reason || undefined,
        attachments: data.attachments ? JSON.stringify(data.attachments) : null,
        status: BonusWorkRequestStatus.PENDING,
      });
      return this.bonusWorkRequestRepository.save(request);
    };

    let saved: BonusWorkRequest;
    if (!assignmentId) {
      if (strict) {
        throw new BadRequestException('Ca làm không còn hợp lệ để xin tăng ca');
      }
      saved = await saveUnlinked();
    } else {
      const linkedId = assignmentId;
      try {
        saved = await this.dataSource.transaction(async (manager) => {
          // One decision at a time per shift (two requests, or a request and
          // the check-out).
          const locked = await manager.findOne(ShiftAssignment, {
            where: { id: linkedId, employeeId: data.employeeProfileId },
            lock: { mode: 'pessimistic_write' },
          });
          if (
            !locked ||
            ![
              ShiftAssignmentStatus.APPROVED,
              ShiftAssignmentStatus.CONFIRMED,
            ].includes(locked.status) ||
            locked.checkOutTime
          ) {
            throw new BadRequestException({
              code: OVERTIME_SHIFT_MISMATCH,
              message: 'Ca làm không còn hợp lệ để xin tăng ca',
            });
          }
          const assignment = await manager.findOne(ShiftAssignment, {
            where: { id: linkedId },
            relations: ['shiftSlot', 'shiftSlot.workShift', 'shiftSlot.cycle'],
          });
          const slot = assignment?.shiftSlot;
          if (!assignment || !slot || slot.cycle?.storeId !== data.storeId) {
            throw new BadRequestException({
              code: OVERTIME_SHIFT_MISMATCH,
              message: 'Ca làm không còn hợp lệ để xin tăng ca',
            });
          }
          const workDate = String(slot.workDate).slice(0, 10);
          const { end } = effectiveWindowOf(assignment);
          const endClock = String(data.endTime || '').slice(0, 8);
          const endAt = end
            ? overtimeEndAt({ requestDate: workDate, endTime: endClock }, end)
            : null;
          if (!end || !endAt || endAt.getTime() <= end.getTime()) {
            throw new BadRequestException({
              code: OVERTIME_SHIFT_MISMATCH,
              message: 'Giờ kết thúc tăng ca phải sau giờ kết thúc ca.',
            });
          }
          const setting = await manager
            .getRepository(StoreTimekeepingSetting)
            .findOne({ where: { storeId: data.storeId } });
          const maxMinutes =
            Number(setting?.maxOvertimeMinutes) > 0
              ? Number(setting!.maxOvertimeMinutes)
              : DEFAULT_MAX_OVERTIME_MINUTES;
          const requestedMinutes = Math.round(
            (endAt.getTime() - end.getTime()) / 60_000,
          );
          if (requestedMinutes > maxMinutes) {
            throw new BadRequestException({
              code: 'OVERTIME_TOO_LONG',
              message: `Cửa hàng cho tăng ca tối đa ${formatDurationVi(maxMinutes)} mỗi ca.`,
            });
          }
          const existing = await manager.findOne(BonusWorkRequest, {
            where: {
              shiftAssignmentId: linkedId,
              status: In([
                BonusWorkRequestStatus.PENDING,
                BonusWorkRequestStatus.APPROVED,
              ]),
            },
          });
          if (existing) {
            throw new BadRequestException(
              'Ca làm đã có yêu cầu tăng ca đang xử lý',
            );
          }
          const earlyLeave = await manager.findOne(EmployeeLeaveRequest, {
            where: {
              shiftAssignmentId: linkedId,
              type: LeaveType.EARLY,
              status: In([
                LeaveRequestStatus.PENDING,
                LeaveRequestStatus.APPROVED,
              ]),
            },
          });
          if (earlyLeave) {
            throw new BadRequestException(
              'Ca làm đã có đơn xin về sớm, không thể xin tăng ca.',
            );
          }
          return manager.save(
            BonusWorkRequest,
            manager.create(BonusWorkRequest, {
              storeId: data.storeId,
              employeeProfileId: data.employeeProfileId,
              shiftSlotId: slot.id,
              shiftAssignmentId: linkedId,
              requestDate: workDate,
              startTime: `${vnClockHHmm(end)}:00`,
              endTime: `${vnClockHHmm(endAt)}:00`,
              reason: data.reason || undefined,
              attachments: data.attachments
                ? JSON.stringify(data.attachments)
                : null,
              status: BonusWorkRequestStatus.PENDING,
            }),
          );
        });
      } catch (error) {
        // An older build's fixed times that do not fit the shift: keep its
        // unlinked request, as before. The store's rules (limit, one request
        // per shift, early leave) apply to it as to any other.
        if (strict || !isOvertimeShiftMismatch(error)) throw error;
        saved = await saveUnlinked();
      }
    }
    await this.logBonusWorkActivity(
      ACTIVITY_ACTIONS.BONUS_WORK_REQUEST_CREATED,
      saved,
      actorAccountId ?? null,
    );
    void this.notifyOwnerOfRequest({
      storeId: saved.storeId,
      employeeProfileId: saved.employeeProfileId,
      // Không gắn ca = "Bổ sung công" (nhân viên khai khung giờ đã làm), không
      // phải tăng ca: trước đây thông báo ghi "xin tăng ca".
      kind: saved.shiftAssignmentId ? 'OVERTIME' : 'SUPPLEMENT',
      fromTime: saved.shiftAssignmentId ? null : (saved.startTime ?? null),
      toTime: saved.shiftAssignmentId ? null : (saved.endTime ?? null),
      requestId: saved.id,
      shiftAssignmentId: saved.shiftAssignmentId ?? null,
      workDate: saved.requestDate
        ? String(saved.requestDate).slice(0, 10)
        : null,
      time: saved.endTime ?? null,
      minutes: overtimeLengthMinutes(saved.startTime, saved.endTime),
      reason: saved.reason ?? null,
      actorAccountId: actorAccountId ?? null,
    });
    return saved;
  }

  async logBonusWorkActivity(
    this: StoresService,
    action: string,
    request: BonusWorkRequest,
    actorAccountId: string | null,
  ) {
    await this.logActivity(null, {
      storeId: request.storeId,
      actorAccountId,
      subjectEmployeeProfileId: request.employeeProfileId,
      action,
      resourceType: 'bonus_work_request',
      resourceId: request.id,
      params: {
        requestDate: toActivityDate(request.requestDate),
        startTime: toActivityHHmm(request.startTime),
        endTime: toActivityHHmm(request.endTime),
      },
      idempotencyKey: `${action}:${request.id}`,
    });
  }

  async getBonusWorkRequestsByEmployee(
    this: StoresService,
    employeeProfileId: string,
  ) {
    try {
      return await this.bonusWorkRequestRepository.find({
        where: { employeeProfileId },
        order: { createdAt: 'DESC' },
        // relations: ['approvedBy', 'approvedBy.account'],
      });
    } catch (e: any) {
      // Was `'DEBUG ERROR: ' + e.message`, which returned raw TypeORM/Postgres
      // text (table and column names, SQL fragments) to the caller.
      this.logger.error(
        `[BonusWorkRequests] query failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      throw new BadRequestException({
        code: 'BONUS_WORK_REQUEST_QUERY_FAILED',
        message: 'Không tải được danh sách yêu cầu tăng ca.',
      });
    }
  }

  async getBonusWorkRequestsByStore(
    this: StoresService,
    storeId: string,
    status?: BonusWorkRequestStatus,
  ) {
    const where: any = { storeId };
    if (status) where.status = status;
    return this.bonusWorkRequestRepository.find({
      where,
      order: { createdAt: 'DESC' },
      relations: [
        'employeeProfile',
        'employeeProfile.account',
        'approvedBy',
        'approvedBy.account',
      ],
    });
  }

  /**
   * Loads a bonus-work request for review by the store owner.
   *
   * `approvedById` is an `EmployeeProfile` FK, and an owner normally has no
   * profile at their own store, so it records the owner's profile there when
   * one exists and null otherwise. The authority is the owner check, not the
   * profile.
   */
  async loadBonusWorkRequestForOwner(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const request = await this.bonusWorkRequestRepository.findOne({
      where: { id },
    });
    if (!request)
      throw new NotFoundException('Không tìm thấy yêu cầu bổ sung công');
    const { asOwner, canViewReasons } =
      await this.assertOwnerOrScopedApprover(
        ownerAccountId,
        request.storeId,
        RequestApproverType.BONUS_WORK,
        request.employeeProfileId,
      );
    // Withdrawn by the employee, or expired when the shift was auto-closed
    // before approval (never paid): no longer reviewable.
    if (request.status === BonusWorkRequestStatus.CANCELLED) {
      throw new BadRequestException(
        'Yêu cầu đã bị hủy hoặc đã hết hạn, không thể duyệt',
      );
    }
    const approverProfile = await this.profileRepository.findOne({
      where: { accountId: ownerAccountId, storeId: request.storeId },
      select: ['id'],
    });
    return {
      request,
      approverProfileId: approverProfile?.id ?? null,
      asOwner,
      canViewReasons,
    };
  }

  /**
   * Moves a request from the status the owner saw to `next`; a second
   * decision sent at the same time (or on a stale screen) is refused.
   */
  async decideBonusWorkRequest(
    this: StoresService,
    request: BonusWorkRequest,
    next: BonusWorkRequestStatus,
    changes: Partial<BonusWorkRequest>,
    guard?: { asOwner: boolean; accountId: string | undefined },
  ): Promise<BonusWorkRequest> {
    if (request.status === next) {
      throw new BadRequestException(
        'Yêu cầu đã được cập nhật, vui lòng tải lại',
      );
    }
    // Only a pending request is approved: approving one refused earlier
    // could leave a shift with two approved overtimes. (Refusing one
    // approved earlier stays possible: the owner takes it back.)
    if (
      next === BonusWorkRequestStatus.APPROVED &&
      request.status !== BonusWorkRequestStatus.PENDING
    ) {
      throw new BadRequestException(
        'Chỉ duyệt được yêu cầu tăng ca đang chờ duyệt.',
      );
    }
    // H3: re-validate the approver immediately before the conditional update
    // (owner path returns true without an extra read).
    if (
      guard &&
      !(await this.stillOwnerOrScopedApprover(
        guard.asOwner,
        guard.accountId,
        request.storeId,
        RequestApproverType.BONUS_WORK,
        request.employeeProfileId,
      ))
    ) {
      throw new ForbiddenException('Bạn không có quyền duyệt yêu cầu này');
    }
    const result = await this.bonusWorkRequestRepository.update(
      { id: request.id, status: request.status },
      { ...changes, status: next },
    );
    if (result && result.affected === 0) {
      throw new BadRequestException(
        'Yêu cầu đã được cập nhật, vui lòng tải lại',
      );
    }
    return Object.assign(request, changes, { status: next });
  }

  /** Shift label for an overtime decision notification. */
  async notifyOvertimeDecision(
    this: StoresService,
    request: BonusWorkRequest,
    approved: boolean,
    reason?: string | null,
    approverName?: string | null,
  ) {
    let shiftEnd: string | null = null;
    if (!approved && request.shiftAssignmentId) {
      const assignment = await this.shiftAssignmentRepository
        .findOne({
          where: { id: request.shiftAssignmentId },
          relations: ['shiftSlot', 'shiftSlot.workShift'],
        })
        .catch(() => null);
      const end = assignment ? effectiveWindowOf(assignment).end : null;
      shiftEnd = end ? vnClockHHmm(end) : null;
    }
    await this.notifyRequestDecision({
      employeeProfileId: request.employeeProfileId,
      storeId: request.storeId,
      requestId: request.id,
      kind: request.shiftAssignmentId ? 'OVERTIME' : 'SUPPLEMENT',
      approved,
      reason,
      approverName: approverName ?? null,
      assignmentId: request.shiftAssignmentId,
      workDate: request.requestDate
        ? String(request.requestDate).slice(0, 10)
        : null,
      // Unlinked (older build): approving it does not extend paid time.
      time: request.shiftAssignmentId ? request.endTime : null,
      shiftEnd,
    });
  }

  async approveBonusWorkRequest(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
  ) {
    const { request, approverProfileId, asOwner, canViewReasons } =
      await this.loadBonusWorkRequestForOwner(id, ownerAccountId);
    if (!request.shiftAssignmentId) {
      return this.approveWorkSupplement(
        request,
        approverProfileId,
        ownerAccountId,
        asOwner,
        canViewReasons,
      );
    }
    const saved = await this.decideBonusWorkRequest(
      request,
      BonusWorkRequestStatus.APPROVED,
      { approvedById: approverProfileId },
      { asOwner, accountId: ownerAccountId },
    );
    await this.logBonusWorkActivity(
      ACTIVITY_ACTIONS.BONUS_WORK_REQUEST_APPROVED,
      request,
      ownerAccountId ?? null,
    );
    await this.repriceCheckedOutOvertime(saved);
    const approverName = await this.resolveApproverName(
      asOwner,
      ownerAccountId,
      request.storeId,
    );
    void this.notifyOvertimeDecision(saved, true, null, approverName);
    // A1: strip the employee's free-text bonus-work reason for a scoped approver
    // without can_view_reasons.
    return redactDecisionReasons(saved, { asOwner, canViewReasons }, ['reason']);
  }

  async rejectBonusWorkRequest(
    this: StoresService,
    id: string,
    ownerAccountId: string | undefined,
    reason?: string,
  ) {
    const { request, approverProfileId, asOwner, canViewReasons } =
      await this.loadBonusWorkRequestForOwner(id, ownerAccountId);
    // Bổ sung công đã duyệt thì giờ vào / ra của ca đã được ghi theo đơn:
    // từ chối lại không hoàn tác được chấm công, nên không cho.
    if (
      !request.shiftAssignmentId &&
      request.status === BonusWorkRequestStatus.APPROVED
    ) {
      throw new BadRequestException(
        'Đơn bổ sung công đã duyệt và đã cộng công vào ca, không từ chối lại được',
      );
    }
    const saved = await this.decideBonusWorkRequest(
      request,
      BonusWorkRequestStatus.REJECTED,
      { approvedById: approverProfileId, rejectionReason: reason ?? null },
      { asOwner, accountId: ownerAccountId },
    );
    await this.logBonusWorkActivity(
      ACTIVITY_ACTIONS.BONUS_WORK_REQUEST_REJECTED,
      request,
      ownerAccountId ?? null,
    );
    await this.repriceCheckedOutOvertime(saved);
    const approverName = await this.resolveApproverName(
      asOwner,
      ownerAccountId,
      request.storeId,
    );
    void this.notifyOvertimeDecision(saved, false, reason, approverName);
    // A1: strip the employee's free-text bonus-work reason for a scoped approver
    // without can_view_reasons (the rejectionReason is the approver's own).
    return redactDecisionReasons(saved, { asOwner, canViewReasons }, ['reason']);
  }

  /**
   * Duyệt "Bổ sung công" (đơn không gắn ca: nhân viên khai đã làm ngày D từ A
   * đến B mà chấm công thiếu). D1: luật hợp lệ DUY NHẤT là B ≤ bây giờ; luôn
   * duyệt được, kể cả khi chưa có ca nào trùng.
   *
   * - Khoá theo nhân viên trước (không hai lượt duyệt cùng người cùng lúc), rồi
   *   "chiếm" đơn (UPDATE … WHERE status = PENDING) để không cộng công hai lần.
   * - Tìm mọi ca đã duyệt / đã vào / đã ra của người này ngày D (hoặc ca qua đêm
   *   của D-1) có khung giờ trùng A–B, KHÔNG lọc theo trạng thái chu kỳ (R1).
   *   + Không có ca nào (D3): tạo một ca "Bổ sung công" đúng A–B rồi cộng công.
   *   + Một / nhiều ca: chia [A,B] cho từng ca (planSupplementCredits) để không
   *     trả trùng giờ và không thiếu công khi khung phủ hai ca.
   * - Mỗi ca: giờ vào = sớm hơn giữa giờ vào đã có và khung; giờ ra = B khi chưa
   *   ra / tự chấm ra / quên chấm ra, muộn hơn giữa giờ ra cũ và B khi đã ra;
   *   tính lại trễ / sớm / giờ công; ca thành COMPLETED; lương tính lại.
   * - Ca còn trong đơn nghỉ đã duyệt, hoặc phiếu lương đã chốt → từ chối cả lượt
   *   (một transaction).
   */
  async approveWorkSupplement(
    this: StoresService,
    request: BonusWorkRequest,
    approverProfileId: string | null,
    ownerAccountId: string | undefined,
    asOwner = true,
    canViewReasons = true,
  ) {
    if (request.status !== BonusWorkRequestStatus.PENDING) {
      throw new BadRequestException('Chỉ duyệt được đơn bổ sung công đang chờ duyệt.');
    }
    const date = request.requestDate ? String(request.requestDate).slice(0, 10) : '';
    const window = supplementWindow(date, request.startTime, request.endTime);
    if (!window) {
      throw new BadRequestException('Đơn bổ sung công thiếu ngày hoặc giờ vào / ra');
    }
    const { from, to } = window;
    // Phòng thủ nhiều lớp: đơn tạo sau đã bị chặn khung tương lai, nhưng lúc
    // duyệt vẫn chặn (đơn của bản app cũ, hoặc đồng hồ lệch).
    if (to.getTime() > Date.now()) {
      throw new BadRequestException('Chỉ bổ sung công cho khung giờ đã qua');
    }
    const previousDate = vnDateString(
      new Date(new Date(`${date}T12:00:00+07:00`).getTime() - 24 * 60 * 60 * 1000),
    );
    const setting = await this.timekeepingSettingRepository.findOne({
      where: { storeId: request.storeId },
    });
    const rules = resolveAttendanceRules(setting);

    const result = await this.dataSource.transaction(async (manager) => {
      // Khoá nhân viên TRƯỚC (rồi mới tới khoá cửa hàng ở nhánh tạo ca ad-hoc).
      await lockEmployeeWorkSupplement(manager, request.employeeProfileId);
      // Chiếm đơn: lượt thứ hai thấy affected = 0 thì dừng, không cộng công hai
      // lần / không tạo hai ca ad-hoc cho cùng đơn.
      const decided = await manager.update(
        BonusWorkRequest,
        { id: request.id, status: BonusWorkRequestStatus.PENDING },
        {
          status: BonusWorkRequestStatus.APPROVED,
          approvedById: approverProfileId,
        } as any,
      );
      if (!decided.affected) {
        throw new BadRequestException('Yêu cầu đã được cập nhật, vui lòng tải lại');
      }

      const candidates = await manager
        .createQueryBuilder(ShiftAssignment, 'assignment')
        .innerJoinAndSelect('assignment.shiftSlot', 'slot')
        .leftJoinAndSelect('slot.workShift', 'workShift')
        .innerJoinAndSelect('slot.cycle', 'cycle')
        .where('assignment.employeeId = :employeeId', {
          employeeId: request.employeeProfileId,
        })
        .andWhere('cycle.storeId = :storeId', { storeId: request.storeId })
        .andWhere('assignment.status IN (:...statuses)', {
          statuses: [
            ShiftAssignmentStatus.APPROVED,
            ShiftAssignmentStatus.CONFIRMED,
            ShiftAssignmentStatus.COMPLETED,
          ],
        })
        .andWhere('slot.workDate IN (:...dates)', { dates: [previousDate, date] })
        .getMany();
      const windowed = candidates
        .map((candidate) => ({ candidate, ...effectiveWindowOf(candidate) }))
        .filter(
          (entry): entry is typeof entry & { start: Date; end: Date } =>
            !!entry.start && !!entry.end,
        );
      const plans = planSupplementCredits(
        windowed.map((entry) => ({ start: entry.start, end: entry.end })),
        from,
        to,
      );

      const credited: Array<{
        assignmentId: string;
        slotId: string;
        checkOut: Date;
        workedMinutes: number;
      }> = [];
      let createdAdHocShift = false;

      if (!plans.length) {
        // D3: chủ gọi người làm ngoài lịch, chưa có ca nào trùng. Tạo ca đúng
        // A–B rồi cộng công như giờ thường (khung = ca nên không có tăng ca).
        await this.assertNoApprovedLeaveOverSupplement(
          manager,
          request.storeId,
          request.employeeProfileId,
          date,
          from,
          to,
        );
        await this.assertPayslipOpen(request.employeeProfileId, date, manager);
        const adhoc = await this.createAdHocSupplementShift(
          manager,
          request,
          date,
          from,
          to,
        );
        const mode = await this.workedTimeModeFor(
          request.storeId,
          request.employeeProfileId,
          adhoc.slot,
          manager,
        );
        credited.push(
          await this.creditSupplementAssignment(
            manager,
            adhoc.assignment,
            adhoc.slot,
            from,
            to,
            rules,
            mode,
            request.storeId,
            // MINOR 4: ca ad-hoc chưa commit, khung = A–B nên không tra tăng ca.
            false,
          ),
        );
        createdAdHocShift = true;
      } else {
        for (const plan of plans) {
          const entry = windowed[plan.index];
          const locked = await manager.findOne(ShiftAssignment, {
            where: { id: entry.candidate.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (!locked || locked.status === ShiftAssignmentStatus.CANCELLED) {
            throw new BadRequestException('Ca đã thay đổi, vui lòng tải lại');
          }
          const slot = entry.candidate.shiftSlot;
          const slotDate = String(slot.workDate).slice(0, 10);
          if (
            await isShiftCoveredByApprovedLeave(
              // Inside the transaction: read the approved-leave coverage on the
              // transaction connection, not this.dataSource (default pool).
              manager,
              locked.employeeId,
              slotDate,
              locked.id,
            )
          ) {
            throw new BadRequestException(
              'Ca này đang có đơn nghỉ đã duyệt, không bổ sung công được',
            );
          }
          await this.assertPayslipOpen(locked.employeeId, slotDate, manager);
          const mode = await this.workedTimeModeFor(
            request.storeId,
            locked.employeeId,
            slot,
            manager,
          );
          credited.push(
            await this.creditSupplementAssignment(
              manager,
              locked,
              slot,
              plan.from,
              plan.to,
              rules,
              mode,
              request.storeId,
            ),
          );
        }
      }

      // Gắn đơn vào khung của ca cộng CUỐI (ca mang phần sau giờ tan ca). Giữ
      // shiftAssignmentId = null: gắn assignment nghĩa là tăng ca.
      const last = credited[credited.length - 1];
      await manager.update(
        BonusWorkRequest,
        { id: request.id },
        { shiftSlotId: last.slotId } as any,
      );
      return { credited, createdAdHocShift, lastSlotId: last.slotId };
    });

    const last = result.credited[result.credited.length - 1];
    const saved = Object.assign(request, {
      status: BonusWorkRequestStatus.APPROVED,
      approvedById: approverProfileId,
      shiftSlotId: result.lastSlotId,
    });
    await this.logBonusWorkActivity(
      ACTIVITY_ACTIONS.BONUS_WORK_REQUEST_APPROVED,
      saved,
      ownerAccountId ?? null,
    );
    for (const credit of result.credited) {
      try {
        await this.processCheckoutPayroll(credit.assignmentId);
      } catch {
        this.logger.error(
          `[WorkSupplement] Payslip not recomputed after crediting ${credit.assignmentId}`,
        );
      }
    }
    const supplementApproverName = await this.resolveApproverName(
      asOwner,
      ownerAccountId,
      request.storeId,
    );
    void this.notifyRequestDecision({
      employeeProfileId: request.employeeProfileId,
      storeId: request.storeId,
      requestId: request.id,
      kind: 'SUPPLEMENT',
      approved: true,
      approverName: supplementApproverName,
      assignmentId: last.assignmentId,
      workDate: date,
      time: vnClockHHmm(last.checkOut),
    });
    // A1: strip the employee's free-text supplement reason for a scoped approver
    // without can_view_reasons.
    return redactDecisionReasons(
      Object.assign(saved, {
        // Giữ trường cũ (ca cộng cuối) cho bản app cũ; thêm trường mới.
        creditedAssignmentId: last.assignmentId,
        creditedWorkedMinutes: last.workedMinutes,
        creditedAssignmentIds: result.credited.map((credit) => credit.assignmentId),
        createdAdHocShift: result.createdAdHocShift,
      }),
      { asOwner, canViewReasons },
      ['reason'],
    );
  }

  /**
   * Cộng công bổ sung vào một ca đã khoá: giờ vào / ra, trễ / sớm, giờ công
   * (D2: phần SAU giờ tan ca trả như tăng ca qua `paidUntil`; phần TRƯỚC giờ bắt
   * đầu ca — ở chế độ SHIFT — cộng thêm vì creditedWorkedMinutes chỉ tính từ giờ
   * bắt đầu ca), rồi ghi AttendanceLog thủ công. Trả mốc / giờ công đã cộng.
   */
  async creditSupplementAssignment(
    this: StoresService,
    manager: EntityManager,
    locked: ShiftAssignment,
    slot: ShiftSlot,
    from: Date,
    to: Date,
    rules: ReturnType<typeof resolveAttendanceRules>,
    mode: Awaited<ReturnType<StoresService['workedTimeModeFor']>>,
    storeId: string,
    // D3: ca ad-hoc vừa tạo chưa commit — tra qua kết nối mặc định sẽ không thấy
    // nó mà vẫn tốn truy vấn. Khung = A–B đúng nên không có phần sau giờ tan ca
    // (paidUntil cục bộ = null). MINOR 4.
    loadOvertime = true,
  ): Promise<{
    assignmentId: string;
    slotId: string;
    checkOut: Date;
    workedMinutes: number;
  }> {
    const window = effectiveWindowOf({
      adjustedStartAt: locked.adjustedStartAt,
      adjustedEndAt: locked.adjustedEndAt,
      shiftSlot: slot,
    });
    const oldIn = locked.checkInTime ? new Date(locked.checkInTime) : null;
    const oldOut = locked.checkOutTime ? new Date(locked.checkOutTime) : null;
    const checkIn = oldIn && oldIn.getTime() < from.getTime() ? oldIn : from;
    const outWasMissing =
      !oldOut ||
      !!locked.isAutoCheckout ||
      !!locked.autoCheckoutReason ||
      locked.attendanceStatus === AttendanceStatus.FORGOT_CHECKOUT;
    const checkOut = outWasMissing
      ? to
      : oldOut.getTime() > to.getTime()
        ? oldOut
        : to;
    if (checkOut.getTime() <= checkIn.getTime()) {
      throw new BadRequestException('Giờ ra phải sau giờ vào của ca');
    }
    const lateMinutes = applyGrace(
      calculateLateMinutes(window.start, checkIn),
      rules,
      'late',
    );
    const earlyMinutes = applyGrace(
      calculateEarlyMinutes(window.end, checkOut),
      rules,
      'early',
    );
    // D2: khung bổ sung kéo tới sau giờ tan ca → trả tới đó (max với tăng ca đã
    // duyệt sẵn của ca). payroll xếp phần sau giờ tan ca vào bucket tăng ca.
    const overtimeEnd = loadOvertime
      ? await this.approvedOvertimeEnd(
          locked.id,
          window.end,
          {
            shiftSlotId: locked.shiftSlotId,
            employeeId: locked.employeeId,
          },
          manager,
        )
      : null;
    const paidUntil =
      window.end && to.getTime() > window.end.getTime()
        ? overtimeEnd && overtimeEnd.getTime() > to.getTime()
          ? overtimeEnd
          : to
        : overtimeEnd;
    let workedMinutes = creditedWorkedMinutes({
      start: window.start,
      end: window.end,
      checkIn,
      checkOut,
      rules,
      storedLateMinutes: lateMinutes,
      paidUntil,
      mode,
    });
    // D2 / R8: cộng phần khai TRƯỚC giờ bắt đầu ca (SHIFT mode bỏ phần đến sớm).
    workedMinutes += supplementPreStartMinutes(mode, window.start, from, to);
    const attendanceStatus =
      lateMinutes > 0 && earlyMinutes > 0
        ? AttendanceStatus.LATE_AND_EARLY
        : lateMinutes > 0
          ? AttendanceStatus.LATE
          : earlyMinutes > 0
            ? AttendanceStatus.EARLY
            : AttendanceStatus.ON_TIME;
    await manager.update(
      ShiftAssignment,
      { id: locked.id },
      {
        checkInTime: checkIn,
        checkOutTime: checkOut,
        lateMinutes,
        earlyMinutes,
        workedMinutes,
        attendanceStatus,
        status: ShiftAssignmentStatus.COMPLETED,
        isAutoCheckout: false,
        autoCheckoutReason: null,
      } as any,
    );
    // attendance_logs có UNIQUE (shift_assignment_id, type): ca đã có giờ chấm
    // thì SỬA bản ghi cũ, không thêm bản ghi mới (thêm → duplicate key → 500).
    // Giữ ảnh / vị trí của lần chấm gốc làm bằng chứng; method = MANUAL cho biết
    // giờ đã được đổi bằng đơn bổ sung.
    const changes: { type: AttendanceLogType; timestamp: Date }[] = [];
    if (!oldIn || oldIn.getTime() !== checkIn.getTime()) {
      changes.push({ type: AttendanceLogType.CHECK_IN, timestamp: checkIn });
    }
    if (!oldOut || oldOut.getTime() !== checkOut.getTime()) {
      changes.push({ type: AttendanceLogType.CHECK_OUT, timestamp: checkOut });
    }
    if (changes.length) {
      const existing = await manager.find(AttendanceLog, {
        where: { shiftAssignmentId: locked.id },
      });
      const toInsert: AttendanceLog[] = [];
      for (const change of changes) {
        const current = existing.find((log) => log.type === change.type);
        if (current) {
          await manager.update(
            AttendanceLog,
            { id: current.id },
            { timestamp: change.timestamp, method: AttendanceMethod.MANUAL },
          );
        } else {
          toInsert.push(
            manager.create(AttendanceLog, {
              shiftAssignmentId: locked.id,
              employeeProfileId: locked.employeeId,
              storeId,
              type: change.type,
              timestamp: change.timestamp,
              method: AttendanceMethod.MANUAL,
            }),
          );
        }
      }
      if (toInsert.length) await manager.save(AttendanceLog, toInsert);
    }
    return { assignmentId: locked.id, slotId: slot.id, checkOut, workedMinutes };
  }

  /**
   * Tạo ca "Bổ sung công" tức thời cho đúng khung A–B ngày D (D3): một chu kỳ
   * một-ngày (shape như persistShiftSchedule, recurrence_rule khác null), một
   * WorkShift ẩn (isActive = false, R3: không hiện ở danh sách ca / cài đặt),
   * một khung ca (maxStaff 1, ghi chú = lý do đơn) và một assignment APPROVED.
   * KHÔNG lên lịch nhắc / tự chấm ra; chạy trong transaction của lượt duyệt.
   */
  async createAdHocSupplementShift(
    this: StoresService,
    manager: EntityManager,
    request: BonusWorkRequest,
    date: string,
    from: Date,
    to: Date,
  ): Promise<{ assignment: ShiftAssignment; slot: ShiftSlot }> {
    // Khoá cửa hàng SAU khoá nhân viên (đã giữ ở hàm gọi) để không đảo thứ tự.
    await lockStoreShiftAvailability(manager, request.storeId);
    const startClock = `${vnClockHHmm(from)}:00`;
    const endClock = `${vnClockHHmm(to)}:00`;
    const fields = singleDayCycleFields(date);
    const cycle = await manager.save(
      WorkCycle,
      manager.create(WorkCycle, {
        storeId: request.storeId,
        name: 'Bổ sung công',
        cycleType: fields.cycleType,
        startDate: fields.startDate,
        endDate: fields.endDate,
        status: WorkCycleStatus.ACTIVE,
        workShiftId: null,
        recurrenceRule: fields.recurrenceRule,
      }),
    );
    const shift = await manager.save(
      WorkShift,
      manager.create(WorkShift, {
        storeId: request.storeId,
        shiftName: 'Bổ sung công',
        startTime: startClock,
        endTime: endClock,
        defaultMaxStaff: 1,
        colorCode: '#21D4D4',
        note: null,
        isActive: false,
      }),
    );
    await manager.update(WorkCycle, cycle.id, { workShiftId: shift.id });
    const slot = await manager.save(
      ShiftSlot,
      manager.create(ShiftSlot, {
        cycleId: cycle.id,
        workShiftId: shift.id,
        workDate: date,
        startTime: startClock,
        endTime: endClock,
        maxStaff: 1,
        note: request.reason?.trim() || null,
        dayOfWeek: getWeekDayForDate(date),
      }),
    );
    const assignment = await manager.save(
      ShiftAssignment,
      manager.create(ShiftAssignment, {
        shiftSlotId: slot.id,
        employeeId: request.employeeProfileId,
        status: ShiftAssignmentStatus.APPROVED,
        note: 'Bổ sung công',
      }),
    );
    return { assignment, slot };
  }

  /**
   * Chặn bổ sung công khi người này đã có đơn nghỉ cả ngày / theo giờ ĐÃ DUYỆT
   * phủ khung A–B ngày D (R7). Chưa có ca nên không dùng
   * isShiftCoveredByApprovedLeave (cần assignmentId) mà kiểm theo khoảng giờ,
   * đúng luật của findEmployeeShiftConflicts (nghỉ cả ngày xét giờ bắt đầu ca).
   */
  async assertNoApprovedLeaveOverSupplement(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    employeeProfileId: string,
    date: string,
    from: Date,
    to: Date,
  ): Promise<void> {
    const rangeStart = addDays(date, -1);
    const rangeEnd = addDays(date, 1);
    const leaves = await manager
      .createQueryBuilder(EmployeeLeaveRequest, 'leave')
      .where('leave.storeId = :storeId', { storeId })
      .andWhere('leave.employeeProfileId = :employeeProfileId', {
        employeeProfileId,
      })
      .andWhere('leave.status = :approved', {
        approved: LeaveRequestStatus.APPROVED,
      })
      .andWhere('leave.type IN (:...types)', { types: BLOCKING_LEAVE_TYPE_VALUES })
      .andWhere('leave.startDate <= :rangeEnd', { rangeEnd })
      .andWhere('leave.endDate >= :rangeStart', { rangeStart })
      .getMany();
    const leaveIntervals: ShiftInterval[] = leaves.flatMap((leave) =>
      toBlockingLeaveIntervals(leave, rangeStart, rangeEnd),
    );
    // Khung bổ sung dạng khoảng giờ (qua đêm thì +24h như ca).
    const proposed = toShiftInterval(date, vnClockHHmm(from), vnClockHHmm(to));
    if (leaveBlocksShifts([proposed], leaveIntervals)) {
      throw new BadRequestException(
        'Ca này đang có đơn nghỉ đã duyệt, không bổ sung công được',
      );
    }
  }

  /** Whether `id` is an overtime ("bổ sung công") request, not a leave row. */
  async isBonusWorkRequestId(
    this: StoresService,
    id: string,
  ): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const found = await this.bonusWorkRequestRepository
      .findOne({ where: { id }, select: ['id'] })
      .catch(() => null);
    return !!found;
  }

  /**
   * End of the paid time of an assignment past its shift end, as an instant, or
   * null. Two sources extend it (R2):
   *  - the assignment's own APPROVED overtime ("Xin tăng ca", gắn ca);
   *  - APPROVED "Bổ sung công" rows (shiftAssignmentId NULL) that credited the
   *    SAME slot for the SAME employee — the employee filter is MANDATORY
   *    because a slot can be shared by several people.
   * Returns the max. With neither, identical to before (null, or the overtime
   * end), so every existing caller is unchanged for assignments without a
   * supplement.
   */
  async approvedOvertimeEnd(
    this: StoresService,
    assignmentId: string,
    shiftEnd: Date | null,
    // MINOR 3: caller đã có assignment thì truyền slot + nhân viên để bỏ findOne.
    context?: { shiftSlotId: string | null; employeeId: string } | null,
    // Lock-holding callers (creditSupplementAssignment) pass their manager so
    // these reads stay on the transaction connection, not a new pooled one.
    manager?: EntityManager,
  ): Promise<Date | null> {
    const bonusRepo = manager
      ? manager.getRepository(BonusWorkRequest)
      : this.bonusWorkRequestRepository;
    const assignmentRepo = manager
      ? manager.getRepository(ShiftAssignment)
      : this.shiftAssignmentRepository;
    // Linked overtime of this assignment — unchanged query, so every existing
    // caller without a supplement behaves exactly as before.
    const linked = await bonusRepo.findOne({
      where: {
        shiftAssignmentId: assignmentId,
        status: BonusWorkRequestStatus.APPROVED,
      },
      order: { updatedAt: 'DESC' },
    });
    let max: Date | null = linked
      ? overtimeEndAt(linked, shiftEnd ?? undefined)
      : null;
    const consider = (end: Date | null) => {
      if (end && (!max || end.getTime() > max.getTime())) max = end;
    };
    // APPROVED "Bổ sung công" (shiftAssignmentId NULL) that credited the SAME
    // slot for the SAME employee also extend paid time (R2 / D2). The employee
    // filter is MANDATORY: a slot can be shared by several people.
    let shiftSlotId = context ? context.shiftSlotId : null;
    let employeeId = context ? context.employeeId : null;
    if (!context) {
      const assignment = await assignmentRepo
        .findOne({
          where: { id: assignmentId },
          select: ['id', 'shiftSlotId', 'employeeId'],
        })
        .catch(() => null);
      shiftSlotId = assignment?.shiftSlotId ?? null;
      employeeId = assignment?.employeeId ?? null;
    }
    if (shiftSlotId && employeeId) {
      const supplements = await bonusRepo.find({
        where: {
          shiftAssignmentId: IsNull(),
          shiftSlotId,
          employeeProfileId: employeeId,
          status: BonusWorkRequestStatus.APPROVED,
        },
      });
      for (const row of supplements) {
        const win = supplementWindow(row.requestDate, row.startTime, row.endTime);
        consider(win ? win.to : null);
      }
    }
    return max;
  }

  /**
   * An overtime request decided after the employee already checked out
   * (they left while it was pending): worked minutes were paid to the shift
   * end, so approving pays the overtime and rejecting an earlier approval
   * takes it back. The payslip is recomputed when the minutes change.
   * Automatic check-outs are priced when they close and are left alone.
   */
  async repriceCheckedOutOvertime(
    this: StoresService,
    request: BonusWorkRequest,
  ): Promise<void> {
    if (!request.shiftAssignmentId) return;
    const assignment = await this.shiftAssignmentRepository.findOne({
      where: { id: request.shiftAssignmentId },
      relations: ['shiftSlot', 'shiftSlot.workShift', 'shiftSlot.cycle'],
    });
    if (
      !assignment ||
      assignment.status !== ShiftAssignmentStatus.COMPLETED ||
      !assignment.checkInTime ||
      !assignment.checkOutTime ||
      assignment.isAutoCheckout
    ) {
      return;
    }
    const slot = assignment.shiftSlot;
    const { start, end } = effectiveWindowOf(assignment);
    const storeId = slot?.cycle?.storeId;
    const setting = storeId
      ? await this.timekeepingSettingRepository.findOne({ where: { storeId } })
      : null;
    const mode = await this.workedTimeModeFor(
      storeId,
      assignment.employeeId,
      slot,
    );
    let workedMinutes = creditedWorkedMinutes({
      start,
      end,
      checkIn: new Date(assignment.checkInTime),
      checkOut: new Date(assignment.checkOutTime),
      rules: resolveAttendanceRules(setting),
      storedLateMinutes: assignment.lateMinutes,
      paidUntil: await this.approvedOvertimeEnd(assignment.id, end, {
        shiftSlotId: assignment.shiftSlotId,
        employeeId: assignment.employeeId,
      }),
      mode,
    });
    // MODERATE 2 / R8: creditedWorkedMinutes (SHIFT mode) bỏ phần công TRƯỚC giờ
    // bắt đầu ca mà một đơn bổ sung công đã cộng. Cộng lại theo đơn bổ sung công
    // sớm nhất trên cùng khung + cùng nhân viên, để một lượt duyệt tăng ca sau
    // này không âm thầm xoá phần công trước ca.
    const supplements = await this.bonusWorkRequestRepository.find({
      where: {
        shiftAssignmentId: IsNull(),
        shiftSlotId: assignment.shiftSlotId,
        employeeProfileId: assignment.employeeId,
        status: BonusWorkRequestStatus.APPROVED,
      },
    });
    let earliest: { from: Date; to: Date } | null = null;
    for (const supplement of supplements) {
      const win = supplementWindow(
        supplement.requestDate,
        supplement.startTime,
        supplement.endTime,
      );
      if (win && (!earliest || win.from.getTime() < earliest.from.getTime())) {
        earliest = win;
      }
    }
    if (earliest) {
      workedMinutes += supplementPreStartMinutes(
        mode,
        start,
        earliest.from,
        earliest.to,
      );
    }
    if (workedMinutes === Number(assignment.workedMinutes)) return;
    await this.shiftAssignmentRepository.update(
      { id: assignment.id, status: ShiftAssignmentStatus.COMPLETED },
      { workedMinutes },
    );
    try {
      await this.processCheckoutPayroll(assignment.id);
    } catch {
      this.logger.error(
        `[Overtime] Payslip not recomputed after repricing ${assignment.id}`,
      );
    }
  }

  // Lấy thống kê duyệt
  /** Best effort: a missing table (migration not yet applied) counts 0. */
  async countPendingCustomShiftRequests(
    this: StoresService,
    storeId: string,
    urgentBefore: Date,
  ): Promise<{ pending: number; urgent: number }> {
    try {
      const rows: Array<{ pending: number; urgent: number }> =
        await this.dataSource.query(
          `SELECT COUNT(*)::int AS pending,
                  COUNT(*) FILTER (WHERE created_at < $2)::int AS urgent
           FROM custom_shift_requests
           WHERE store_id = $1 AND status = 'PENDING'`,
          [storeId, urgentBefore],
        );
      return {
        pending: Number(rows?.[0]?.pending || 0),
        urgent: Number(rows?.[0]?.urgent || 0),
      };
    } catch (error) {
      this.logger.warn(
        `[getApprovalStats] custom shift requests not counted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { pending: 0, urgent: 0 };
    }
  }

  /**
   * Which bonus-work requests `GET bonus-work-requests` may return.
   * The owner of the store sees the store (or the requested employee);
   * anyone else only ever sees their own requests at that store, whatever
   * `employeeProfileId` they sent. Null = nothing visible.
   */
  async resolveBonusWorkRequestScope(
    this: StoresService,
    accountId: string,
    query: { storeId?: string; employeeProfileId?: string },
  ): Promise<
    | { kind: 'store'; storeId: string }
    | { kind: 'employee'; employeeProfileId: string }
    | null
  > {
    let storeId = query.storeId || null;
    if (query.employeeProfileId) {
      const target = await this.profileRepository.findOne({
        where: { id: query.employeeProfileId },
        select: ['id', 'storeId'],
      });
      if (!target) return null;
      if (storeId && storeId !== target.storeId) return null;
      storeId = target.storeId;
    }
    if (!storeId) return null;
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'ownerAccountId'],
    });
    if (!store) return null;
    if (store.ownerAccountId === accountId) {
      return query.employeeProfileId
        ? { kind: 'employee', employeeProfileId: query.employeeProfileId }
        : { kind: 'store', storeId };
    }
    const own = await this.profileRepository.findOne({
      where: {
        storeId,
        accountId,
        employmentStatus: In([...EMPLOYED_STATUSES]),
      },
      select: ['id'],
    });
    return own ? { kind: 'employee', employeeProfileId: own.id } : null;
  }

  async getApprovalStats(
    this: StoresService,
    storeId: string,
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const oneDayAgo = new Date();
    oneDayAgo.setDate(oneDayAgo.getDate() - 1);

    // Only count registrations belonging to live cycles (ACTIVE/EXPIRED).
    // Registrations from STOPPED/DRAFT cycles are stale and would otherwise
    // keep the pending count permanently elevated (the "stuck at 3" bug).
    const registrations = await this.shiftAssignmentRepository.find({
      where: {
        shiftSlot: {
          cycle: {
            status: In([WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED]),
          },
          workShift: { storeId },
        },
      },
      select: ['status', 'createdAt'],
    });

    const changeRequests = await this.shiftChangeRequestRepository.find({
      where: { storeId },
      select: ['status', 'createdAt'],
    });

    const leaveRequests = await this.leaveRequestRepository.find({
      where: { storeId },
      select: ['status', 'createdAt'],
    });
    // Overtime and "bổ sung công" requests are reviewed with the leave requests.
    let overtimeRequests: BonusWorkRequest[] = [];
    try {
      overtimeRequests = await this.bonusWorkRequestRepository.find({
        where: { storeId },
        select: ['status', 'createdAt'],
      });
    } catch {
      // Best effort, like the custom-time count below.
    }

    const allRequests = [
      ...registrations,
      ...changeRequests,
      ...leaveRequests,
      ...overtimeRequests,
    ];

    // X5 custom-time requests: only the PENDING ones matter to the badge.
    const custom = await this.countPendingCustomShiftRequests(
      storeId,
      oneDayAgo,
    );

    const total = allRequests.length + custom.pending;
    const pending =
      allRequests.filter((r) => String(r.status) === 'PENDING').length + custom.pending;
    const approved = allRequests.filter((r) => String(r.status) === 'APPROVED').length;
    const urgent =
      allRequests.filter(
        (r) => String(r.status) === 'PENDING' && new Date(r.createdAt) < oneDayAgo,
      ).length + custom.urgent;

    return {
      total,
      pending,
      approved,
      urgent,
      customShiftPending: custom.pending,
    };
  }

  /** Only the employee who filed the request may cancel it. */
  async cancelBonusWorkRequest(
    this: StoresService,
    id: string,
    accountId: string | undefined,
  ) {
    if (!accountId)
      throw new BadRequestException('Không xác định được nhân viên');
    const request = await this.bonusWorkRequestRepository.findOne({
      where: { id },
    });
    if (!request)
      throw new NotFoundException('Không tìm thấy yêu cầu bổ sung công');
    const requester = await this.profileRepository.findOne({
      where: { id: request.employeeProfileId },
      select: ['id', 'accountId'],
      withDeleted: true,
    });
    if (!requester || requester.accountId !== accountId) {
      throw new ForbiddenException('Bạn không có quyền hủy yêu cầu này');
    }
    if (request.status !== BonusWorkRequestStatus.PENDING) {
      throw new BadRequestException('Chỉ có thể hủy yêu cầu đang chờ duyệt');
    }
    request.status = BonusWorkRequestStatus.CANCELLED;
    const saved = await this.bonusWorkRequestRepository.save(request);
    await this.logBonusWorkActivity(
      ACTIVITY_ACTIONS.BONUS_WORK_REQUEST_CANCELLED,
      request,
      accountId,
    );
    return saved;
  }
}
