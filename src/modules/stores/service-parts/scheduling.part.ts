import { DEFAULT_SHIFT_CONFIG } from '../store-setup-defaults';
import {
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import {
  SHIFT_TIME_CONFLICT_CODE,
  assertNoShiftTimeConflict,
  describeShift,
  findShiftTimeConflict,
  restWarnings,
  type ExistingShift,
} from '../shift-time-conflict';
import {
  In,
  MoreThanOrEqual,
  Between,
  Not,
  IsNull,
  EntityManager,
  Raw,
  Brackets,
} from 'typeorm';
import { isUUID } from 'class-validator';
import { RequestApproverType } from '../entities/store-request-approver.entity';
import { StopWorkCycleDto } from '../dto/stop-work-cycle.dto';
import { join } from 'path';
import { Store } from '../entities/store.entity';
import {
  EMPLOYED_STATUSES,
  EmployeeProfile,
} from '../entities/employee-profile.entity';
import { EmployeeContract } from '../entities/employee-contract.entity';
import { WorkShift } from '../entities/work-shift.entity';
import {
  EmployeeLeaveRequest,
  LeaveType,
  LeaveRequestStatus,
} from '../entities/employee-leave-request.entity';
import { stintFloor } from '../employment-stint.utils';
import { loadBookedWorkDates, workTermError } from '../work-terms.query';
import { loadPersonalSchedules } from '../personal-schedule.query';
import { personalScheduleWarnings } from '../personal-schedule.utils';
import {
  WORK_TERM_ERROR_CODES,
  WorkTermViolation,
  notStartedViolation,
  workTermViolation,
  workTermWarnings,
  workTermsOf,
  hasWorkTerms,
  swapTargetNotStarted,
  ymdOf,
} from '../work-terms.utils';
import {
  WorkCycle,
  ShiftSlot,
  ShiftAssignment,
  AttendanceStatus,
  ShiftSwap,
  WorkCycleStatus,
  ShiftAssignmentStatus,
  ShiftSwapStatus,
  CycleType,
  CycleShiftTemplate,
  WeekDaySchedule,
} from '../entities/shift-management.entity';
import {
  CreateWorkShiftDto,
  UpdateWorkShiftDto,
  WORK_SHIFT_NAME_MAX_LENGTH,
  WORK_SHIFT_TIME_MESSAGE,
} from '../dto/work-shift.dto';
import { CUSTOM_SHIFT_NOTE } from '../custom-shift-request.utils';
import {
  CreateShiftScheduleDto,
  ShiftDraftDto,
  ShiftEmployeeOptionsDto,
} from '../dto/create-shift-schedule.dto';
import { lockStoreShiftAvailability } from '../shift-availability-lock';
import {
  ShiftMonthlyMode,
  ShiftRecurrenceEndType,
  ShiftRecurrenceFrequency,
  ShiftRecurrenceRule,
} from '../shift-schedule.types';
import {
  SHIFT_SCHEDULE_HORIZON_DAYS,
  addDays,
  generateShiftScheduleDates,
  getTodayDateString,
  getWeekDayForDate,
  matchesShiftRecurrence,
  parseDateOnly,
  singleDayCycleFields,
} from '../shift-schedule.utils';
import { parseVietnamShiftStart } from '../shift-reminder.utils';
import { AUTHORIZED_ABSENCE_LEAVE_TYPES } from '../leave-coverage.utils';
import {
  WeekDay,
  TimekeepingRequirement,
} from '../entities/store-shift-config.entity';
import { UpdateStoreShiftConfigDto } from '../dto/store-shift-config.dto';
import { describeWorkDate } from '../../../common/utils/relative-day';
import {
  buildShiftNotification,
  selectCreatedShiftAnnouncement,
  selectFreeSeatAnnouncement,
  selectGeneratedSlotAnnouncements,
  GeneratedSlotSeatState,
  shiftsOpenTo,
  SlotAnnouncementThrottle,
  AnnouncedShift,
  shiftNotificationDateMetadata,
  ShiftNotificationKind,
} from '../shift-assignment-notification';
import {
  NotificationPriority,
  NotificationType,
} from '../../notifications/entities/notification.entity';
import { ACTIVITY_ACTIONS, toActivityDate } from '../activity-log.summary';
import { calculateShiftEarnings } from '../shift-earnings.utils';
import { wageRateForShift } from '../wage-rates.utils';
import { effectiveWindowOf } from '../attendance-time.utils';
import { createEstimateCostCache } from './payroll.part';
import { countWorkingDaysInMonth } from '../working-days.utils';
import {
  vnClockHHmm,
  vnDateString,
  vnMiddayInstant,
  vnMonthOfDateString,
} from '../../../common/utils/vn-calendar';
import {
  BonusWorkRequest,
  BonusWorkRequestStatus,
} from '../entities/bonus-work-request.entity';
import {
  resolveShiftBoundaries,
  assertShiftNotEnded,
  calculateLateMinutes,
} from '../attendance-time.utils';
import { applyGrace, resolveAttendanceRules } from '../attendance-rules';
import { StoreTimekeepingSetting } from '../entities/store-timekeeping-setting.entity';
import { DEFAULT_ANDROID_CHANNEL } from '../../push/push-capabilities';

/** Ca đang làm đổi giờ kết thúc: dài nhất 16 giờ từ giờ bắt đầu đang áp dụng. */
const MAX_CHECKED_IN_SHIFT_MS = 16 * 60 * 60 * 1000;
import {
  isSlotRegistrationClosed,
  SHIFT_REGISTRATION_RANGE_PASSED_CODE,
  SHIFT_REGISTRATION_RANGE_PASSED_MESSAGE,
  SLOT_REGISTRATION_CLOSED_CODE,
  SLOT_REGISTRATION_CLOSED_MESSAGE,
} from '../shift-registration-window';
import {
  SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES,
  isShiftEligibleEmploymentStatus,
} from './shared';
import {
  CLEARED_SHIFT_REQUEST_EFFECTS,
  BLOCKING_LEAVE_TYPE_VALUES,
} from './shared';
import {
  normalizeActiveShiftName,
  sameShiftTime,
  normalizeWorkShiftTime,
} from './shared';
import {
  ShiftInterval,
  toShiftInterval,
  intervalsOverlap,
  ShiftEmployeeOtherShift,
  normalizeWorkCycleStopRequest,
  FIXED_SHIFT_MAX_RANGE_DAYS,
  MAX_BLOCKING_LEAVE_ROWS,
  shouldNotifyNewShifts,
  STORE_LOCATION_REQUIRED_CODE,
  WORK_SHIFT_INACTIVE_CODE,
  WORK_SHIFT_INACTIVE_MESSAGE,
  WORK_SHIFT_HAS_UPCOMING_ASSIGNMENTS,
  findSameNameShiftOnDates,
  sameNameShiftMessage,
  assertShiftsStartAhead,
  sortIntervals,
  ONE_ACTIVE_CYCLE_CONSTRAINTS,
  assertBlockingLeaveExpansionBound,
  toBlockingLeaveIntervals,
  leaveBlocksShifts,
  mergeIntervals,
} from './shared';
import {
  framesFromOpenClose,
  normalizeOperatingFrames,
  OperatingFramesError,
  openCloseFromFrames,
  type OperatingFrame,
} from '../operating-hours.utils';
import type { StoresService } from '../stores.service';

type ShiftEmployeeAvailability =
  | 'AVAILABLE'
  | 'OTHER_SHIFT'
  | 'CONFLICT'
  | 'ON_LEAVE';

/** Chủ xếp ca trước ngày chính thức vào làm của nhân viên. */
const ownerNotStartedError = (startDate: string | null, name?: string | null) => {
  const day = startDate
    ? `${startDate.slice(8, 10)}/${startDate.slice(5, 7)}/${startDate.slice(0, 4)}`
    : '';
  return new BadRequestException({
    code: WORK_TERM_ERROR_CODES.NOT_STARTED,
    message: `${name || 'Nhân viên'} vào làm chính thức từ ${day}, chưa xếp ca trước ngày này được.`,
  });
};

const MAX_GENERATED_SHIFT_ASSIGNMENTS = 10000;

// Bound the persisted slot fan-out independently from assignments. The DTO
// currently allows at most 50 drafts, so 10,000 keeps normal long schedules
// available while preventing an unbounded transaction when no employees are set.
const MAX_GENERATED_SHIFT_SLOTS = 10000;

/** Bounds for announcing seats freed by one staff withdrawal. */
const FREE_SEAT_ANNOUNCE_MAX_SLOTS = 1000;

const FREE_SEAT_ANNOUNCE_CHUNK = 200;

type NormalizedShiftDraft = Omit<ShiftDraftDto, 'employeeIds' | 'note'> & {
  employeeIds: string[];
  note: string | null;
};

/** `HH:mm:ss` / `H:mm` → `HH:mm` for client-facing shift times. */
const toHHmm = (time: string): string => {
  const match = /^(\d{1,2}):(\d{2})/.exec(time);
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : time;
};

const hasInternalIntervalOverlap = (intervals: ShiftInterval[]) => {
  sortIntervals(intervals);
  let furthestEnd = Number.NEGATIVE_INFINITY;
  for (const interval of intervals) {
    if (interval.start < furthestEnd) return true;
    if (interval.end > furthestEnd) furthestEnd = interval.end;
  }
  return false;
};

const intervalSetsOverlap = (
  leftIntervals: ShiftInterval[],
  rightIntervals: ShiftInterval[],
) => {
  const left = sortIntervals(leftIntervals);
  const right = sortIntervals(rightIntervals);
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (intervalsOverlap(left[leftIndex], right[rightIndex])) return true;
    if (left[leftIndex].end <= right[rightIndex].start) leftIndex += 1;
    else rightIndex += 1;
  }
  return false;
};

const isOneActiveCycleViolation = (error: any): boolean =>
  (error?.code === '23505' || error?.driverError?.code === '23505') &&
  ONE_ACTIVE_CYCLE_CONSTRAINTS.has(
    error?.constraint ?? error?.driverError?.constraint,
  );

const groupBlockingLeaveIntervals = (
  leaveRequests: EmployeeLeaveRequest[],
  anchorRangeStart: string,
  anchorRangeEnd: string,
) => {
  assertBlockingLeaveExpansionBound(
    leaveRequests,
    anchorRangeStart,
    anchorRangeEnd,
  );
  const intervalsByEmployee = new Map<string, ShiftInterval[]>();
  for (const leave of leaveRequests) {
    const intervals = toBlockingLeaveIntervals(
      leave,
      anchorRangeStart,
      anchorRangeEnd,
    );
    if (!intervals.length) continue;
    const current = intervalsByEmployee.get(leave.employeeProfileId) || [];
    current.push(...intervals);
    intervalsByEmployee.set(leave.employeeProfileId, current);
  }
  for (const [employeeId, intervals] of intervalsByEmployee) {
    intervalsByEmployee.set(employeeId, mergeIntervals(intervals));
  }
  return intervalsByEmployee;
};

const requireWorkShiftTime = (value: unknown): string => {
  const time = normalizeWorkShiftTime(value);
  if (!time) throw new BadRequestException(WORK_SHIFT_TIME_MESSAGE);
  return time;
};

/** Trimmed shift name; 400 when blank or longer than the DTO limit. */
const requireWorkShiftName = (value: unknown): string => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || !normalizeActiveShiftName(name)) {
    throw new BadRequestException('Tên ca là bắt buộc');
  }
  if (name.length > WORK_SHIFT_NAME_MAX_LENGTH) {
    throw new BadRequestException(
      `Tên ca tối đa ${WORK_SHIFT_NAME_MAX_LENGTH} ký tự`,
    );
  }
  return name;
};

/**
 * Assignment states that hold a seat on a not-yet-started slot. A slot with
 * one of these blocks deleting its shift; only CANCELLED rows do not.
 */
const SEAT_HOLDING_ASSIGNMENT_STATUSES: readonly ShiftAssignmentStatus[] = [
  ShiftAssignmentStatus.PENDING,
  ShiftAssignmentStatus.APPROVED,
  ShiftAssignmentStatus.CONFIRMED,
  ShiftAssignmentStatus.COMPLETED,
];

const assertUniqueActiveShiftNames = (
  shifts: Array<{ shiftName: string; isActive?: boolean }>,
) => {
  const activeNames = shifts
    .filter((shift) => shift.isActive !== false)
    .map((shift) => normalizeActiveShiftName(shift.shiftName));
  if (activeNames.some((name) => !name)) {
    throw new BadRequestException('Tên ca là bắt buộc');
  }
  if (new Set(activeNames).size !== activeNames.length) {
    throw new BadRequestException('Ca làm việc với tên này đã tồn tại');
  }
};

/**
 * Notes written on assignments the owner (or the system on the owner's
 * behalf) created. Used to keep them out of the staff's "Huỷ ca sắp tới".
 */
const OWNER_ASSIGNMENT_NOTES = [
  'Owner assigned during shift creation',
  'Auto-assigned from cycle',
] as const;

/**
 * StoresSchedulingPart: scheduling methods of StoresService, split out of stores.service.ts.
 * They still live on StoresService.prototype (applyClassParts), so DI, callers
 * and routes are unchanged; `this` is the StoresService instance.
 */
export class StoresSchedulingPart {
  async updateEmployeeReminderSettings(
    this: StoresService,
    profileId: string,
    settings: any,
  ) {
    const profile = await this.profileRepository.findOne({
      where: { id: profileId },
    });

    if (!profile) {
      throw new NotFoundException('Không tìm thấy nhân viên');
    }

    // Gộp với cài đặt đang có: nút chuông ngoài lịch chỉ gửi { type }, và
    // trước đây ghi đè làm mất rung, nhắc chưa check-in, công tắc ca mới…
    profile.reminderSettings = {
      ...(profile.reminderSettings || {}),
      ...(settings || {}),
    };
    // Released staff builds choose "Nhắc cố định" by sending `fixedTime` with
    // `custom: undefined`, which JSON drops, so a stale relative `custom`
    // survived the merge and kept winning. A fixed time sent without a
    // `custom` key clears it.
    if (
      settings &&
      typeof settings === 'object' &&
      settings.fixedTime &&
      !('custom' in settings)
    ) {
      profile.reminderSettings.custom = null;
    }
    settings = profile.reminderSettings;
    await this.profileRepository.save(profile);

    // Fetch upcoming shifts to reschedule reminders
    const upcomingShifts = await this.shiftAssignmentRepository.find({
      where: {
        employeeId: profileId,
        status: ShiftAssignmentStatus.APPROVED,
      },
      relations: ['shiftSlot', 'shiftSlot.workShift'],
    });

    // Filter out past shifts in memory
    const futureShifts = upcomingShifts.filter((s) => {
      const dateStr = s.shiftSlot?.workDate;
      const timeStr =
        s.shiftSlot?.startTime || s.shiftSlot?.workShift?.startTime;
      if (dateStr && timeStr) {
        return parseVietnamShiftStart(dateStr, timeStr).getTime() > Date.now();
      }
      return false;
    });

    try {
      await this.shiftReminderService.syncEmployeeReminders(
        profileId,
        profile.storeId,
        settings,
        futureShifts,
      );
    } catch {
      this.logger.error('Failed to synchronize employee shift reminders');
    }

    return { success: true, reminderSettings: settings };
  }

  async scheduleReminderForAssignment(
    this: StoresService,
    assignmentId: string,
  ) {
    return this.shiftReminderService.scheduleAssignmentReminder(assignmentId);
  }

  /**
   * Keeps an assignment's reminder in step with its status after the change
   * commits: approving schedules it, cancelling an approved one removes it.
   * Queue failures are logged, never surfaced; the status change stands.
   */
  /**
   * Nghỉ có phép (đơn nghỉ cả ngày đã duyệt): huỷ nhắc vào ca cho các ca sắp
   * tới trong khoảng nghỉ. Bộ xử lý nhắc ca cũng tự bỏ qua ngày nghỉ, nên đây
   * chỉ là dọn hàng đợi sớm. Chỉ xét ca từ hôm nay (giờ VN), tối đa 500 ca.
   */
  async cancelRemindersCoveredByLeave(
    this: StoresService,
    leave: Pick<
      EmployeeLeaveRequest,
      | 'employeeProfileId'
      | 'type'
      | 'startDate'
      | 'endDate'
      | 'startTime'
      | 'endTime'
      | 'shiftAssignmentId'
    >,
  ): Promise<void> {
    if (!AUTHORIZED_ABSENCE_LEAVE_TYPES.includes(leave.type)) return;
    const today = vnDateString();
    const from = String(leave.startDate).slice(0, 10);
    const to = String(leave.endDate).slice(0, 10);
    const qb = this.shiftAssignmentRepository
      .createQueryBuilder('sa')
      .innerJoin('sa.shiftSlot', 'slot')
      .select('sa.id', 'id')
      .where('sa.employeeId = :employeeId', {
        employeeId: leave.employeeProfileId,
      })
      .andWhere('sa.status = :status', {
        status: ShiftAssignmentStatus.APPROVED,
      })
      .andWhere('slot.workDate >= :from', { from: from > today ? from : today })
      .andWhere('slot.workDate <= :to', { to })
      .limit(500);
    // Đơn nghỉ theo giờ — và đơn nghỉ đột xuất gắn ca — chỉ phủ đúng ca nó
    // gắn (như leave-coverage.utils), không phải mọi ca trong ngày.
    if (leave.type === LeaveType.SUDDEN && leave.shiftAssignmentId) {
      qb.andWhere('sa.id = :assignmentId', {
        assignmentId: leave.shiftAssignmentId,
      });
    } else if (leave.startTime && leave.endTime) {
      if (!leave.shiftAssignmentId) return;
      qb.andWhere('sa.id = :assignmentId', {
        assignmentId: leave.shiftAssignmentId,
      });
    }
    const rows = await qb.getRawMany<{ id: string }>();
    if (!rows.length) return;
    await this.shiftReminderService.cancelAssignmentReminders(
      rows.map((row) => row.id),
    );
  }

  async syncReminderAfterAssignmentStatusChange(
    this: StoresService,
    assignmentId: string,
    previous: ShiftAssignmentStatus,
    next: ShiftAssignmentStatus,
  ): Promise<void> {
    try {
      if (next === ShiftAssignmentStatus.APPROVED) {
        await this.scheduleReminderForAssignment(assignmentId);
      } else if (
        previous === ShiftAssignmentStatus.APPROVED &&
        next === ShiftAssignmentStatus.CANCELLED
      ) {
        await this.shiftReminderService.cancelAssignmentReminders([
          assignmentId,
        ]);
      }
    } catch {
      this.logger.error(
        'Failed to sync assignment reminder after status change',
      );
    }
  }

  // getEmployeeProgression đã chuyển sang CareerLadderService.getProgressionStages.
  // Nó từng dựng thang bằng cách sắp store_employee_types theo `level` rồi nối
  // chuỗi điều kiện từ bốn cột req_*, nên mỗi màn tự mô tả điều kiện một kiểu.

  async getEmployeeScheduleDetails(
    this: StoresService,
    profileId: string,
    month: Date,
    accountId?: string,
  ) {
    if (accountId) {
      await this.assertEmployeeCalendarAccess(profileId, accountId);
    }
    const startDate = new Date(month.getFullYear(), month.getMonth(), 1);
    const endDate = new Date(month.getFullYear(), month.getMonth() + 1, 0);

    // Only the current stint of a rehired employee (staff calendar included).
    const stintProfile = await this.profileRepository.findOne({
      where: { id: profileId },
      select: ['id', 'joinedAt'],
    });
    const floor = stintFloor(stintProfile?.joinedAt);
    const sinceStint = floor ? { createdAt: MoreThanOrEqual(floor) } : {};

    // 1. Get Leave Requests
    const leaveRequests = await this.leaveRequestRepository.find({
      where: {
        employeeProfileId: profileId,
        startDate: Between(vnDateString(startDate), vnDateString(endDate)),
        ...sinceStint,
      },
    });

    // 2. Get Shift Swaps
    const swaps = await this.shiftSwapRepository.find({
      where: [
        { requestedByEmployeeId: profileId, ...sinceStint },
        { toEmployeeId: profileId, ...sinceStint },
      ],
      relations: [
        'fromAssignment',
        'fromAssignment.shiftSlot',
        'requestedByEmployee',
        'toEmployee',
        'toEmployee.account',
      ],
    });

    // 3. Get Assignments (Registered & Confirmed)
    const assignments = await this.shiftAssignmentRepository.find({
      where: {
        employeeId: profileId,
        shiftSlot: {
          workDate: Between(vnDateString(startDate), vnDateString(endDate)),
        },
        ...sinceStint,
      },
      relations: ['shiftSlot', 'shiftSlot.workShift'],
    });

    // --- Build Response ---

    // Part 1: Overview (Calculate directly from assignments in month)
    let totalWorkMinutes = 0;
    let totalShifts = 0;

    // Only count CONFIRMED or COMPLETED shifts for overview
    const confirmedAssignments = assignments.filter((a) =>
      ['CONFIRMED', 'COMPLETED'].includes(a.status),
    );
    totalShifts = confirmedAssignments.length;

    // Giờ làm thật, không phải độ dài ca theo lịch: ca đã ra ca lấy số phút
    // được công nhận (workedMinutes — đã trừ đi trễ/về sớm), ca đang làm lấy
    // từ giờ vào ca tới bây giờ (tối đa tới giờ kết thúc ca). Trước đây cộng độ
    // dài ca rồi làm tròn 1 chữ số: làm 17 giờ 43 phút vẫn hiện "18h".
    const nowMs = Date.now();
    confirmedAssignments.forEach((assign) => {
      if (assign.status === ShiftAssignmentStatus.COMPLETED && assign.workedMinutes != null) {
        totalWorkMinutes += Math.max(0, Math.round(Number(assign.workedMinutes) || 0));
        return;
      }
      const slot = assign.shiftSlot;
      const startTime = slot?.startTime || slot?.workShift?.startTime;
      const endTime = slot?.endTime || slot?.workShift?.endTime;
      const checkIn = assign.checkInTime ? new Date(assign.checkInTime).getTime() : NaN;
      if (!Number.isFinite(checkIn)) return;
      let until = assign.checkOutTime ? new Date(assign.checkOutTime).getTime() : nowMs;
      if (startTime && endTime && slot?.workDate) {
        const { end } = resolveShiftBoundaries(
          String(slot.workDate).slice(0, 10),
          startTime,
          endTime,
        );
        if (end) until = Math.min(until, end.getTime());
      }
      totalWorkMinutes += Math.max(0, Math.floor((until - checkIn) / 60000));
    });

    // Part 2: Shift Requests (Registers & Swaps)
    const shiftRequests: any[] = [];

    // Map Swaps
    swaps.forEach((swap) => {
      shiftRequests.push({
        id: swap.id,
        type: 'SWAP',
        title: `Đổi ca ngày ${swap.fromAssignment?.shiftSlot?.workDate}`,
        details: `Với ${swap.toEmployee?.account?.fullName || 'N/A'}`,
        status: swap.status,
        requestDate: swap.createdAt,
      });
    });

    // Map Pending Registers
    assignments
      .filter((a) => a.status === ShiftAssignmentStatus.PENDING)
      .forEach((assign) => {
        shiftRequests.push({
          id: assign.id,
          type: 'REGISTER',
          title: `Đăng ký ca ngày ${assign.shiftSlot?.workDate}`,
          details: assign.shiftSlot?.workShift?.shiftName || 'Ca chưa đặt tên',
          status: 'PENDING',
          requestDate: assign.createdAt,
        });
      });

    // Part 3: Leave Requests
    const leaveRequestsDto: any[] = [];
    leaveRequests.forEach((req) => {
      leaveRequestsDto.push({
        id: req.id,
        startDate: req.startDate,
        endDate: req.endDate,
        reason: req.reason,
        status: req.status,
      });
    });

    // Part 4: Calendar (Daily Schedules)
    const scheduleMap = new Map<string, any[]>();
    assignments.forEach((assign) => {
      // Only show relevant statuses in calendar (skip cancelled or rejected)
      if (['CANCELLED', 'REJECTED'].includes(assign.status)) return;

      const dateKey = String(assign.shiftSlot.workDate);
      if (!scheduleMap.has(dateKey)) scheduleMap.set(dateKey, []);

      let status: string = assign.status;

      // Check for late
      if (
        assign.status === ShiftAssignmentStatus.COMPLETED &&
        assign.shiftSlot?.workShift
      ) {
        if (
          assign.checkInTime &&
          new Date(assign.checkInTime) >
            new Date(assign.shiftSlot.workShift.startTime)
        )
          status = 'LATE';
      }

      // Safety check
      if (assign.shiftSlot?.workShift) {
        scheduleMap.get(dateKey)?.push({
          name: assign.shiftSlot.workShift.shiftName,
          startTime: assign.shiftSlot.workShift.startTime,
          endTime: assign.shiftSlot.workShift.endTime,
          status: status,
          note: assign.note,
          color: assign.shiftSlot.workShift.colorCode,
          // Additive (chi tiết ca ở tab Lịch của app chủ; app cũ bỏ qua):
          // giờ vào / ra thật (ISO, null khi chưa chấm) và số phút trễ / về
          // sớm đã ghi nhận — đúng số dùng để tính phạt (đã trừ mức cho phép).
          assignmentId: assign.id,
          checkInTime: assign.checkInTime
            ? new Date(assign.checkInTime).toISOString()
            : null,
          checkOutTime: assign.checkOutTime
            ? new Date(assign.checkOutTime).toISOString()
            : null,
          isAutoCheckout: !!(assign.isAutoCheckout || assign.autoCheckoutReason),
          lateMinutes: Number(assign.lateMinutes) || 0,
          earlyMinutes: Number(assign.earlyMinutes) || 0,
          workedMinutes: Number(assign.workedMinutes) || 0,
        });
      }
    });

    // Generate Calendar List
    const calendar: any[] = [];
    const days = [
      'Chủ nhật',
      'Thứ 2',
      'Thứ 3',
      'Thứ 4',
      'Thứ 5',
      'Thứ 6',
      'Thứ 7',
    ];

    scheduleMap.forEach((shifts, dateKey) => {
      const date = new Date(dateKey); // Parse YYYY-MM-DD

      // Determine day status
      let dayStatus = 'NORMAL';
      const hasLate = shifts.some((s: any) => s.status === 'LATE');
      const hasUpcoming = shifts.some((s: any) => s.status === 'UPCOMING');

      if (hasLate) dayStatus = 'LATE';
      else if (hasUpcoming) dayStatus = 'UPCOMING';
      else dayStatus = 'COMPLETED';

      calendar.push({
        date: date,
        dayOfWeek: days[date.getDay()],
        day: date.getDate(),
        hasShift: true,
        status: dayStatus,
        shifts: shifts,
      });
    });

    // Sort by date
    calendar.sort((a, b) => a.date.getTime() - b.date.getTime());

    return {
      overview: {
        // App cũ hiển thị `${totalWorkHours}h`; app mới đọc totalWorkMinutes.
        totalWorkHours: Math.round((totalWorkMinutes / 60) * 100) / 100,
        totalWorkMinutes,
        totalShifts: totalShifts,
      },
      shiftRequests: shiftRequests.sort(
        (a, b) => b.requestDate.getTime() - a.requestDate.getTime(),
      ),
      leaveRequests: leaveRequestsDto,
      calendar: calendar,
    };
  }

  // Work Shift management
  async createWorkShift(
    this: StoresService,
    storeId: string,
    data: CreateWorkShiftDto | Partial<WorkShift>,
    ownerAccountId?: string,
  ) {
    if (!data?.shiftName?.trim() || !data.startTime || !data.endTime) {
      throw new BadRequestException('Tên ca và thời gian là bắt buộc');
    }
    const shiftName = requireWorkShiftName(data.shiftName);
    const shiftStartTime = requireWorkShiftTime(data.startTime);
    const shiftEndTime = requireWorkShiftTime(data.endTime);
    // A start after the end is an overnight shift; only equal times are wrong.
    if (sameShiftTime(shiftStartTime, shiftEndTime)) {
      throw new BadRequestException(
        'Giờ bắt đầu và giờ kết thúc không được trùng nhau',
      );
    }
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    return this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const store = await manager.findOne(Store, { where: { id: storeId } });
      if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
      if (!ownerAccountId || store.ownerAccountId !== ownerAccountId) {
        throw new ForbiddenException(
          'Bạn không có quyền tạo ca cho cửa hàng này',
        );
      }
      // The same-name rule ("same name only on different days") needs work
      // dates; a new template has none, so no name can clash yet. A template
      // identical to an existing one (same name and hours) is refused: the
      // settings list would show indistinguishable rows (feedback 2026-12-12).
      await this.assertNoDuplicateWorkShiftTemplate(
        manager,
        storeId,
        shiftName,
        shiftStartTime,
        shiftEndTime,
      );
      const shift = manager.create(WorkShift, {
        storeId,
        shiftName,
        startTime: shiftStartTime,
        endTime: shiftEndTime,
        defaultMaxStaff: data.defaultMaxStaff ?? null,
        colorCode: data.colorCode ?? '#21D4D4',
        note: data.note ?? null,
        location: data.location ?? null,
        isActive: true,
      });
      return manager.save(WorkShift, shift);
    });
  }

  /**
   * Refuses a shift template that repeats another active settings template of
   * the store: same name (trimmed, case-insensitive) and same start and end
   * (HH:mm). Callers hold `lockStoreShiftAvailability`, so two concurrent
   * saves of the same template cannot both pass.
   */
  async assertNoDuplicateWorkShiftTemplate(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    shiftName: string,
    startTime: string,
    endTime: string,
    excludeShiftId?: string,
  ): Promise<void> {
    const key = shiftName.trim().toLocaleLowerCase('vi');
    const templates = await this.listSettingsWorkShifts(storeId, manager);
    const clash = templates.find(
      (other) =>
        other.id !== excludeShiftId &&
        (other.shiftName ?? '').trim().toLocaleLowerCase('vi') === key &&
        sameShiftTime(other.startTime, startTime) &&
        sameShiftTime(other.endTime, endTime),
    );
    if (clash) {
      throw new BadRequestException(
        `Đã có ca "${clash.shiftName}" ${startTime.slice(0, 5)} - ${endTime.slice(0, 5)}. Vui lòng đổi tên hoặc giờ ca.`,
      );
    }
  }

  /**
   * The store's shift templates as the settings screen and the shift pickers
   * list them: active only, without the per-date shifts an approved
   * "Khung giờ khác" request created (those belong to one employee and day).
   */
  async getWorkShifts(this: StoresService, storeId: string) {
    return this.listSettingsWorkShifts(storeId);
  }

  async listSettingsWorkShifts(
    this: StoresService,
    storeId: string,
    manager?: EntityManager,
  ): Promise<WorkShift[]> {
    const options = {
      where: { storeId, isActive: true },
      order: { startTime: 'ASC' as const, shiftName: 'ASC' as const },
    };
    const shifts = manager
      ? await manager.find(WorkShift, options)
      : await this.workShiftRepository.find(options);
    const active = (shifts ?? []).filter((shift) => shift.isActive !== false);
    if (!active.length) return [];
    const customIds = await this.findCustomRequestShiftIds(
      manager ?? this.workShiftRepository,
      storeId,
    );
    return active.filter((shift) => !customIds.has(shift.id));
  }

  /**
   * Active shifts of the store created by an approved custom shift request:
   * listed in a request's `created_schedule_ref.shiftIds`, or carrying the
   * request note (rows created before the ref existed).
   */
  async findCustomRequestShiftIds(
    this: StoresService,
    runner: Pick<EntityManager, 'query'>,
    storeId: string,
  ): Promise<Set<string>> {
    const rows: Array<{ id?: unknown }> = await runner.query(
      `SELECT ws.id
         FROM work_shifts ws
        WHERE ws.store_id = $1
          AND ws.is_active = true
          AND (
            ws.note = $2
            OR EXISTS (
              SELECT 1
                FROM custom_shift_requests csr
               WHERE csr.store_id = ws.store_id
                 AND csr.created_schedule_ref -> 'shiftIds'
                     @> jsonb_build_array(ws.id::text)
            )
          )`,
      [storeId, CUSTOM_SHIFT_NOTE],
    );
    return new Set(
      (Array.isArray(rows) ? rows : [])
        .map((row) => row?.id)
        .filter((id): id is string => typeof id === 'string'),
    );
  }

  normalizeShiftRecurrence(
    this: StoresService,
    data: Pick<
      CreateShiftScheduleDto,
      'startDate' | 'startTime' | 'endTime' | 'recurrence'
    >,
  ): ShiftRecurrenceRule {
    if (!data.startDate || !data.recurrence) {
      throw new BadRequestException('Ngày áp dụng và quy tắc lặp là bắt buộc');
    }
    parseDateOnly(data.startDate);

    if (data.startDate < getTodayDateString()) {
      throw new BadRequestException('Ngày áp dụng không được ở trong quá khứ');
    }

    if (data.startTime && data.endTime && data.startTime === data.endTime) {
      throw new BadRequestException(
        'Giờ bắt đầu và giờ kết thúc không được trùng nhau',
      );
    }

    if (!data.recurrence.enabled) {
      return {
        enabled: false,
        frequency: ShiftRecurrenceFrequency.DAILY,
        interval: 1,
        endType: ShiftRecurrenceEndType.COUNT,
        occurrenceCount: 1,
      };
    }

    const recurrence: ShiftRecurrenceRule = {
      enabled: true,
      frequency: data.recurrence.frequency,
      interval: data.recurrence.interval,
      endType: data.recurrence.endType,
    };

    if (recurrence.frequency === ShiftRecurrenceFrequency.WEEKLY) {
      if (!data.recurrence.weekDays?.length) {
        throw new BadRequestException(
          'Vui lòng chọn ít nhất một thứ trong tuần',
        );
      }
      recurrence.weekDays = data.recurrence.weekDays;
    }

    if (recurrence.frequency === ShiftRecurrenceFrequency.MONTHLY) {
      if (!data.recurrence.monthlyMode) {
        throw new BadRequestException('Vui lòng chọn cách lặp theo tháng');
      }
      recurrence.monthlyMode = data.recurrence.monthlyMode;

      if (recurrence.monthlyMode === ShiftMonthlyMode.DAY_OF_MONTH) {
        if (!data.recurrence.dayOfMonth) {
          throw new BadRequestException('Vui lòng chọn ngày lặp trong tháng');
        }
        recurrence.dayOfMonth = data.recurrence.dayOfMonth;
      } else {
        if (!data.recurrence.weekOfMonth || !data.recurrence.weekday) {
          throw new BadRequestException(
            'Vui lòng chọn thứ và tuần lặp trong tháng',
          );
        }
        recurrence.weekOfMonth = data.recurrence.weekOfMonth;
        recurrence.weekday = data.recurrence.weekday;
      }
    }

    if (recurrence.endType === ShiftRecurrenceEndType.UNTIL) {
      if (!data.recurrence.endDate) {
        throw new BadRequestException('Vui lòng chọn ngày kết thúc');
      }
      parseDateOnly(data.recurrence.endDate);
      if (data.recurrence.endDate < data.startDate) {
        throw new BadRequestException(
          'Ngày kết thúc phải từ ngày áp dụng trở đi',
        );
      }
      recurrence.endDate = data.recurrence.endDate;
    }

    if (recurrence.endType === ShiftRecurrenceEndType.COUNT) {
      if (!data.recurrence.occurrenceCount) {
        throw new BadRequestException('Vui lòng nhập số lần lặp');
      }
      recurrence.occurrenceCount = data.recurrence.occurrenceCount;
    }

    return recurrence;
  }

  async getShiftEmployeeOptions(
    this: StoresService,
    storeId: string,
    ownerAccountId: string,
    data: ShiftEmployeeOptionsDto,
  ) {
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'ownerAccountId'],
    });
    if (!store) throw new NotFoundException('Không tìm thấy cửa hàng');
    if (store.ownerAccountId !== ownerAccountId) {
      throw new ForbiddenException(
        'Bạn không có quyền xem lịch nhân viên của cửa hàng này',
      );
    }

    const recurrenceRule = this.normalizeShiftRecurrence(data);
    const workDates = generateShiftScheduleDates(
      data.startDate,
      recurrenceRule,
    );
    const proposedIntervals = workDates.map((workDate) =>
      toShiftInterval(workDate, data.startTime, data.endTime),
    );
    const workDateSet = new Set(workDates);

    const employees = await this.profileRepository.find({
      where: {
        storeId,
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      relations: ['account', 'storeRole', 'employeeType'],
    });
    if (employees.length === 0) {
      return {
        workDates,
        summary: {
          total: 0,
          available: 0,
          otherShift: 0,
          conflict: 0,
          onLeave: 0,
        },
        employees: [],
      };
    }

    const employeeIds = employees.map((employee) => employee.id);
    const rangeStart = addDays(workDates[0], -1);
    const rangeEnd = addDays(workDates[workDates.length - 1], 1);

    const assignments = await this.shiftAssignmentRepository
      .createQueryBuilder('assignment')
      .leftJoinAndSelect('assignment.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .leftJoinAndSelect('slot.cycle', 'cycle')
      .where('assignment.employeeId IN (:...employeeIds)', { employeeIds })
      .andWhere('assignment.status != :cancelledStatus', {
        cancelledStatus: ShiftAssignmentStatus.CANCELLED,
      })
      .andWhere('cycle.status = :activeCycleStatus', {
        activeCycleStatus: WorkCycleStatus.ACTIVE,
      })
      .andWhere('slot.workDate BETWEEN :rangeStart AND :rangeEnd', {
        rangeStart,
        rangeEnd,
      })
      .getMany();

    const leaveRequests = await this.leaveRequestRepository
      .createQueryBuilder('leave')
      .where('leave.storeId = :storeId', { storeId })
      .andWhere('leave.employeeProfileId IN (:...employeeIds)', {
        employeeIds,
      })
      .andWhere('leave.status = :approvedStatus', {
        approvedStatus: LeaveRequestStatus.APPROVED,
      })
      .andWhere('leave.type IN (:...blockingLeaveTypes)', {
        blockingLeaveTypes: BLOCKING_LEAVE_TYPE_VALUES,
      })
      .andWhere('leave.startDate <= :rangeEnd', { rangeEnd })
      .andWhere('leave.endDate >= :rangeStart', { rangeStart })
      .take(MAX_BLOCKING_LEAVE_ROWS + 1)
      .getMany();

    const assignmentIntervalsByEmployee = new Map<string, ShiftInterval[]>();
    const assignmentDatesByEmployee = new Map<string, Set<string>>();
    // Additive (O4a): the saved shifts behind OTHER_SHIFT / CONFLICT, so the
    // owner app can say which shift an employee is already booked for.
    const otherShiftsByEmployee = new Map<string, ShiftEmployeeOtherShift[]>();
    // Ca đã có của từng người, để cảnh báo nghỉ chưa đủ giữa hai ca.
    const existingShiftsByEmployee = new Map<string, ExistingShift[]>();
    for (const assignment of assignments) {
      const slot = assignment.shiftSlot;
      if (slot?.workDate) {
        const dates =
          assignmentDatesByEmployee.get(assignment.employeeId) || new Set();
        dates.add(slot.workDate);
        assignmentDatesByEmployee.set(assignment.employeeId, dates);
      }
      const assignmentStart = slot?.startTime || slot?.workShift?.startTime;
      const assignmentEnd = slot?.endTime || slot?.workShift?.endTime;
      if (!slot?.workDate || !assignmentStart || !assignmentEnd) continue;
      const interval = toShiftInterval(
        slot.workDate,
        assignmentStart,
        assignmentEnd,
      );
      const intervals =
        assignmentIntervalsByEmployee.get(assignment.employeeId) || [];
      intervals.push(interval);
      assignmentIntervalsByEmployee.set(assignment.employeeId, intervals);
      const existing = existingShiftsByEmployee.get(assignment.employeeId) || [];
      existing.push({
        interval,
        label: describeShift({
          shiftName: slot.workShift?.shiftName,
          workDate: String(slot.workDate).slice(0, 10),
          startTime: assignmentStart,
          endTime: assignmentEnd,
        }),
      });
      existingShiftsByEmployee.set(assignment.employeeId, existing);

      // Same-day shifts are listed; an adjacent-day (±1) shift only when it
      // actually overlaps, i.e. an overnight shift crossing into the date.
      const overlaps = proposedIntervals.some((proposed) =>
        intervalsOverlap(proposed, interval),
      );
      if (!overlaps && !workDateSet.has(slot.workDate)) continue;
      const others = otherShiftsByEmployee.get(assignment.employeeId) || [];
      others.push({
        shiftName: slot.workShift?.shiftName || 'Ca làm',
        workDate: slot.workDate,
        startTime: toHHmm(assignmentStart),
        endTime: toHHmm(assignmentEnd),
        overlaps,
      });
      otherShiftsByEmployee.set(assignment.employeeId, others);
    }
    const leaveIntervalsByEmployee = groupBlockingLeaveIntervals(
      leaveRequests,
      rangeStart,
      rangeEnd,
    );

    const statusLabels: Record<ShiftEmployeeAvailability, string> = {
      AVAILABLE: 'Rảnh',
      OTHER_SHIFT: 'Đang làm ca khác',
      CONFLICT: 'Trùng ca',
      ON_LEAVE: 'Nghỉ phép',
    };
    // Điều kiện làm việc riêng (work-terms.utils.ts). Chỉ đọc ngày đã có ca
    // khi có người đặt giới hạn số ngày.
    const limitedIds = employees
      .filter((employee) => {
        const terms = workTermsOf(employee);
        return terms.workDaysPerWeek !== null || terms.workDaysPerMonth !== null;
      })
      .map((employee) => employee.id);
    const bookedByEmployee = limitedIds.length
      ? await loadBookedWorkDates(this.dataSource.manager, storeId, limitedIds, workDates)
      : new Map<string, Set<string>>();
    // Giờ nghỉ tối thiểu giữa hai ca: chỉ cảnh báo, khi cửa hàng bật.
    const timekeeping = await this.timekeepingSettingRepository.findOne({
      where: { storeId },
      select: ['id', 'restWarningEnabled', 'minRestMinutes'],
    });
    const minRestMinutes = timekeeping?.restWarningEnabled
      ? timekeeping.minRestMinutes || 720
      : 0;
    // Lịch cá nhân (lịch trống / bận / học) nhân viên tự khai: chỉ cảnh báo.
    const personalSchedules = await loadPersonalSchedules(
      this.dataSource.manager,
      storeId,
      employees,
    );

    const options = employees
      .map((employee) => {
        const hasBlockingLeave = leaveBlocksShifts(
          [...proposedIntervals],
          leaveIntervalsByEmployee.get(employee.id) || [],
        );
        const hasConflict = intervalSetsOverlap(
          [...proposedIntervals],
          assignmentIntervalsByEmployee.get(employee.id) || [],
        );
        const hasOtherShift = [
          ...(assignmentDatesByEmployee.get(employee.id) || []),
        ].some((assignmentDate) => workDateSet.has(assignmentDate));

        const availability: ShiftEmployeeAvailability = hasBlockingLeave
          ? 'ON_LEAVE'
          : hasConflict
            ? 'CONFLICT'
            : hasOtherShift
              ? 'OTHER_SHIFT'
              : 'AVAILABLE';

        // Trước ngày chính thức vào làm: không chọn được (commit cũng chặn).
        // Giữ nguyên `availability` để app cũ không gặp giá trị lạ; app cũ
        // vẫn đọc `selectable` / `statusLabel` nên vẫn thấy đúng.
        const terms = workTermsOf(employee);
        const notStarted = workDates
          .map((workDate) => notStartedViolation(terms, workDate))
          .find(Boolean);
        // Cảnh báo lịch cá nhân đi chung mảng này để app chủ đã phát hành
        // (chỉ đọc workTermWarnings) cũng hiện được.
        const warnings = [
          ...workTermWarnings(
            terms,
            workDates,
            bookedByEmployee.get(employee.id) ?? new Set(),
          ),
          ...personalScheduleWarnings(
            personalSchedules.get(employee.id) ?? [],
            workDates,
            data.startTime,
            data.endTime,
          ),
          ...restWarnings(
            proposedIntervals,
            existingShiftsByEmployee.get(employee.id) ?? [],
            minRestMinutes,
          ),
        ];

        return {
          id: employee.id,
          name: employee.account?.fullName || 'Nhân viên',
          avatarUrl: employee.account?.avatar || null,
          position: employee.storeRole?.name || null,
          employmentType: employee.employeeType?.name || null,
          availability,
          statusLabel: notStarted ? notStarted.label : statusLabels[availability],
          selectable:
            !notStarted &&
            (availability === 'AVAILABLE' || availability === 'OTHER_SHIFT'),
          /**
           * Mới (cộng thêm): nghỉ cố định / vượt số ngày, trùng lịch bận / học,
           * ngoài lịch trống — chủ vẫn xếp được.
           */
          workTermWarnings: warnings,
          otherShifts: (otherShiftsByEmployee.get(employee.id) || []).sort(
            (left, right) =>
              left.workDate.localeCompare(right.workDate) ||
              left.startTime.localeCompare(right.startTime),
          ),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name, 'vi'));

    return {
      workDates,
      summary: {
        total: options.length,
        available: options.filter((item) => item.availability === 'AVAILABLE')
          .length,
        otherShift: options.filter(
          (item) => item.availability === 'OTHER_SHIFT',
        ).length,
        conflict: options.filter((item) => item.availability === 'CONFLICT')
          .length,
        onLeave: options.filter((item) => item.availability === 'ON_LEAVE')
          .length,
      },
      employees: options,
    };
  }

  async assertShiftScheduleAvailabilityAtCommit(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    drafts: NormalizedShiftDraft[],
    workDates: string[],
  ): Promise<void> {
    const employeeIds = [
      ...new Set(drafts.flatMap((draft) => draft.employeeIds)),
    ];
    if (!employeeIds.length) return;

    const employees = await manager.find(EmployeeProfile, {
      where: {
        id: In(employeeIds),
        storeId,
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      select: {
        id: true,
        storeId: true,
        employmentStatus: true,
        officialStartDate: true,
        account: { id: true, fullName: true },
      },
      relations: { account: true },
    });
    if (employees.length !== employeeIds.length) {
      throw new BadRequestException(
        'Một hoặc nhiều nhân viên không còn hoạt động tại cửa hàng này',
      );
    }
    // Ngày chính thức vào làm chặn cả chủ (work-terms.utils.ts).
    for (const employee of employees) {
      const terms = workTermsOf(employee);
      if (workDates.some((workDate) => notStartedViolation(terms, workDate))) {
        throw ownerNotStartedError(
          terms.officialStartDate,
          employee.account?.fullName,
        );
      }
    }

    const rangeStart = addDays(workDates[0], -1);
    const rangeEnd = addDays(workDates[workDates.length - 1], 1);
    const assignments = await manager
      .createQueryBuilder(ShiftAssignment, 'assignment')
      .leftJoinAndSelect('assignment.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .leftJoinAndSelect('slot.cycle', 'cycle')
      .where('assignment.employeeId IN (:...employeeIds)', { employeeIds })
      .andWhere('assignment.status != :cancelledStatus', {
        cancelledStatus: ShiftAssignmentStatus.CANCELLED,
      })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status = :activeCycleStatus', {
        activeCycleStatus: WorkCycleStatus.ACTIVE,
      })
      .andWhere('slot.workDate BETWEEN :rangeStart AND :rangeEnd', {
        rangeStart,
        rangeEnd,
      })
      .getMany();
    const leaveRequests = await manager
      .createQueryBuilder(EmployeeLeaveRequest, 'leave')
      .where('leave.storeId = :storeId', { storeId })
      .andWhere('leave.employeeProfileId IN (:...employeeIds)', {
        employeeIds,
      })
      .andWhere('leave.status = :approvedStatus', {
        approvedStatus: LeaveRequestStatus.APPROVED,
      })
      .andWhere('leave.type IN (:...blockingLeaveTypes)', {
        blockingLeaveTypes: BLOCKING_LEAVE_TYPE_VALUES,
      })
      .andWhere('leave.startDate <= :rangeEnd', { rangeEnd })
      .andWhere('leave.endDate >= :rangeStart', { rangeStart })
      .take(MAX_BLOCKING_LEAVE_ROWS + 1)
      .getMany();

    const assignmentIntervalsByEmployee = new Map<string, ShiftInterval[]>();
    for (const assignment of assignments) {
      const slot = assignment.shiftSlot;
      const assignmentStart = slot?.startTime || slot?.workShift?.startTime;
      const assignmentEnd = slot?.endTime || slot?.workShift?.endTime;
      if (!slot?.workDate || !assignmentStart || !assignmentEnd) continue;
      const current =
        assignmentIntervalsByEmployee.get(assignment.employeeId) || [];
      current.push(
        toShiftInterval(slot.workDate, assignmentStart, assignmentEnd),
      );
      assignmentIntervalsByEmployee.set(assignment.employeeId, current);
    }
    const leaveIntervalsByEmployee = groupBlockingLeaveIntervals(
      leaveRequests,
      rangeStart,
      rangeEnd,
    );
    const proposedByEmployee = new Map<string, ShiftInterval[]>();
    for (const draft of drafts) {
      for (const employeeId of draft.employeeIds) {
        for (const workDate of workDates) {
          const current = proposedByEmployee.get(employeeId) || [];
          current.push(
            toShiftInterval(workDate, draft.startTime, draft.endTime),
          );
          proposedByEmployee.set(employeeId, current);
        }
      }
    }
    for (const employeeId of employeeIds) {
      const proposed = proposedByEmployee.get(employeeId) || [];
      const assignmentConflict = intervalSetsOverlap(
        [...proposed],
        assignmentIntervalsByEmployee.get(employeeId) || [],
      );
      const leaveConflict = leaveBlocksShifts(
        [...proposed],
        leaveIntervalsByEmployee.get(employeeId) || [],
      );
      if (assignmentConflict) {
        throw new BadRequestException(
          'Một hoặc nhiều nhân viên bị trùng với ca làm việc đang hoạt động',
        );
      }
      if (leaveConflict) {
        throw new BadRequestException(
          'Một hoặc nhiều nhân viên có lịch nghỉ được duyệt trùng với ca làm việc',
        );
      }
    }
  }

  /**
   * Per-date conflicts of one employee against a proposed `startTime`–`endTime`
   * on each of `workDates` (end <= start = overnight): a non-cancelled
   * assignment in an active cycle of the store, or approved blocking leave.
   * Same data and interval rules as `assertShiftScheduleAvailabilityAtCommit`,
   * but reports which dates conflict so the caller can answer 409 with
   * details. Run it inside the transaction that holds the store's shift
   * availability lock.
   */
  async findEmployeeShiftConflicts(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    employeeId: string,
    workDates: string[],
    startTime: string,
    endTime: string,
    /** The assignment being re-timed: never a conflict with itself. */
    excludeAssignmentId?: string,
  ): Promise<Array<{ date: string; reason: 'SHIFT' | 'LEAVE' }>> {
    if (!workDates.length) return [];
    const sorted = [...workDates].sort();
    const rangeStart = addDays(sorted[0], -1);
    const rangeEnd = addDays(sorted[sorted.length - 1], 1);
    const assignments = await manager
      .createQueryBuilder(ShiftAssignment, 'assignment')
      .leftJoinAndSelect('assignment.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .leftJoinAndSelect('slot.cycle', 'cycle')
      .where('assignment.employeeId = :employeeId', { employeeId })
      .andWhere('assignment.status != :cancelledStatus', {
        cancelledStatus: ShiftAssignmentStatus.CANCELLED,
      })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status = :activeCycleStatus', {
        activeCycleStatus: WorkCycleStatus.ACTIVE,
      })
      .andWhere('slot.workDate BETWEEN :rangeStart AND :rangeEnd', {
        rangeStart,
        rangeEnd,
      })
      .getMany();
    const leaveRequests = await manager
      .createQueryBuilder(EmployeeLeaveRequest, 'leave')
      .where('leave.storeId = :storeId', { storeId })
      .andWhere('leave.employeeProfileId = :employeeId', { employeeId })
      .andWhere('leave.status = :approvedStatus', {
        approvedStatus: LeaveRequestStatus.APPROVED,
      })
      .andWhere('leave.type IN (:...blockingLeaveTypes)', {
        blockingLeaveTypes: BLOCKING_LEAVE_TYPE_VALUES,
      })
      .andWhere('leave.startDate <= :rangeEnd', { rangeEnd })
      .andWhere('leave.endDate >= :rangeStart', { rangeStart })
      .take(MAX_BLOCKING_LEAVE_ROWS + 1)
      .getMany();

    const shiftIntervals: ShiftInterval[] = [];
    for (const assignment of assignments) {
      if (excludeAssignmentId && assignment.id === excludeAssignmentId) continue;
      const slot = assignment.shiftSlot;
      const slotStart = slot?.startTime || slot?.workShift?.startTime;
      const slotEnd = slot?.endTime || slot?.workShift?.endTime;
      if (!slot?.workDate || !slotStart || !slotEnd) continue;
      shiftIntervals.push(toShiftInterval(slot.workDate, slotStart, slotEnd));
    }
    const leaveIntervals =
      groupBlockingLeaveIntervals(leaveRequests, rangeStart, rangeEnd).get(
        employeeId,
      ) || [];

    const conflicts: Array<{ date: string; reason: 'SHIFT' | 'LEAVE' }> = [];
    for (const date of sorted) {
      const proposed = toShiftInterval(date, startTime, endTime);
      if (
        shiftIntervals.some((interval) => intervalsOverlap(proposed, interval))
      ) {
        conflicts.push({ date, reason: 'SHIFT' });
      } else if (leaveBlocksShifts([proposed], leaveIntervals)) {
        conflicts.push({ date, reason: 'LEAVE' });
      }
    }
    return conflicts;
  }

  /**
   * Validation and date expansion of a unified shift schedule (no I/O).
   * Shared by `createShiftSchedule` and `createShiftScheduleWithin`.
   */
  planShiftSchedule(this: StoresService, data: CreateShiftScheduleDto) {
    const drafts = data.shifts?.length
      ? data.shifts.map((draft) => ({
          ...draft,
          shiftName: draft.shiftName.trim(),
          employeeIds: draft.employeeIds || [],
          note: draft.note?.trim() || null,
        }))
      : ([
          {
            shiftName: data.shiftName?.trim() || '',
            startTime: data.startTime || '',
            endTime: data.endTime || '',
            maxStaff: data.maxStaff,
            note: data.note?.trim() || null,
            employeeIds: data.employeeIds || [],
          },
        ] as NormalizedShiftDraft[]);
    if (!data.startDate || !data.recurrence) {
      throw new BadRequestException('Ngày áp dụng và quy tắc lặp là bắt buộc');
    }
    if (
      drafts.some(
        (draft) =>
          !draft.shiftName ||
          !draft.startTime ||
          !draft.endTime ||
          !draft.maxStaff ||
          draft.startTime === draft.endTime,
      )
    ) {
      throw new BadRequestException(
        'Mỗi ca phải có tên, giờ bắt đầu, giờ kết thúc khác nhau và số lượng nhân viên',
      );
    }
    if (drafts.some((draft) => draft.employeeIds.length > draft.maxStaff)) {
      throw new BadRequestException(
        'Số nhân viên được chọn không được vượt quá số lượng nhân viên của ca',
      );
    }
    assertUniqueActiveShiftNames(drafts);

    const recurrenceRule = this.normalizeShiftRecurrence(data);
    const workDates = generateShiftScheduleDates(
      data.startDate,
      recurrenceRule,
    );
    if (
      drafts.length > 0 &&
      workDates.length > Math.floor(MAX_GENERATED_SHIFT_SLOTS / drafts.length)
    ) {
      throw new BadRequestException(
        `Lịch này tạo quá ${MAX_GENERATED_SHIFT_SLOTS} ô ca. Vui lòng giảm số ca hoặc số lần lặp.`,
      );
    }
    const assignmentsPerDate = drafts.reduce(
      (total, draft) => total + draft.employeeIds.length,
      0,
    );
    if (
      assignmentsPerDate > 0 &&
      workDates.length >
        Math.floor(MAX_GENERATED_SHIFT_ASSIGNMENTS / assignmentsPerDate)
    ) {
      throw new BadRequestException(
        `Lịch này tạo quá ${MAX_GENERATED_SHIFT_ASSIGNMENTS} lượt phân ca. Vui lòng giảm số nhân viên hoặc số lần lặp.`,
      );
    }

    const employeeIntervals = new Map<string, ShiftInterval[]>();
    for (const draft of drafts) {
      for (const employeeId of draft.employeeIds) {
        const intervals = employeeIntervals.get(employeeId) || [];
        for (const workDate of workDates) {
          intervals.push(
            toShiftInterval(workDate, draft.startTime, draft.endTime),
          );
        }
        employeeIntervals.set(employeeId, intervals);
      }
    }
    for (const intervals of employeeIntervals.values()) {
      if (hasInternalIntervalOverlap(intervals)) {
        throw new BadRequestException(
          'Một nhân viên không thể được xếp vào các ca bị trùng giờ trong cùng chu kỳ',
        );
      }
    }
    const cycleType = !recurrenceRule.enabled
      ? CycleType.DAILY
      : recurrenceRule.endType === ShiftRecurrenceEndType.NEVER
        ? CycleType.INDEFINITE
        : (recurrenceRule.frequency as unknown as CycleType);
    const cycleEndDate =
      recurrenceRule.endType === ShiftRecurrenceEndType.NEVER
        ? null
        : recurrenceRule.endType === ShiftRecurrenceEndType.UNTIL
          ? (recurrenceRule.endDate as string)
          : workDates[workDates.length - 1];

    return {
      drafts,
      recurrenceRule,
      workDates,
      cycleType,
      cycleEndDate,
    };
  }

  /**
   * Persist a planned schedule inside `manager`'s transaction: store lock,
   * owner check, same-name rule, availability at commit, then cycle, shifts,
   * slots and assignments. No post-commit side effects.
   */
  async persistShiftSchedule(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    ownerAccountId: string,
    data: CreateShiftScheduleDto,
    plan: ReturnType<StoresService['planShiftSchedule']>,
  ) {
    const { drafts, recurrenceRule, workDates, cycleType, cycleEndDate } = plan;
    await lockStoreShiftAvailability(manager, storeId);

    const store = await manager.findOne(Store, {
      where: { id: storeId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!store) {
      throw new NotFoundException('Không tìm thấy cửa hàng');
    }
    if (store.ownerAccountId !== ownerAccountId) {
      throw new ForbiddenException(
        'Bạn không có quyền tạo lịch làm việc cho cửa hàng này',
      );
    }

    const sameNameHit = await findSameNameShiftOnDates(
      manager,
      storeId,
      drafts.map((draft) => draft.shiftName),
      workDates,
    );
    if (sameNameHit) {
      throw new BadRequestException(sameNameShiftMessage(sameNameHit));
    }

    if (drafts.some((draft) => draft.employeeIds.length > 0)) {
      await this.assertShiftScheduleAvailabilityAtCommit(
        manager,
        storeId,
        drafts,
        workDates,
      );
    }

    const cycle = manager.create(WorkCycle, {
      storeId,
      name: drafts[0].shiftName,
      cycleType,
      startDate: data.startDate,
      endDate: cycleEndDate,
      status: WorkCycleStatus.ACTIVE,
      workShiftId: null,
      recurrenceRule,
    });
    const savedCycle = await manager.save(WorkCycle, cycle);
    const savedShifts: WorkShift[] = [];
    const allSlots: ShiftSlot[] = [];
    const allAssignments: ShiftAssignment[] = [];
    for (const draft of drafts) {
      const savedShift = await manager.save(
        WorkShift,
        manager.create(WorkShift, {
          storeId,
          shiftName: draft.shiftName,
          startTime: draft.startTime,
          endTime: draft.endTime,
          defaultMaxStaff: draft.maxStaff,
          colorCode: '#21D4D4',
          note: draft.note,
          isActive: true,
        }),
      );
      savedShifts.push(savedShift);
      const slots = workDates.map((workDate) =>
        manager.create(ShiftSlot, {
          cycleId: savedCycle.id,
          workShiftId: savedShift.id,
          workDate,
          startTime: draft.startTime,
          endTime: draft.endTime,
          maxStaff: draft.maxStaff,
          note: draft.note,
          dayOfWeek: getWeekDayForDate(workDate),
        }),
      );
      await manager.save(ShiftSlot, slots, { chunk: 500 });
      allSlots.push(...slots);
      const assignments = draft.employeeIds.flatMap((employeeId) =>
        slots.map((slot) =>
          manager.create(ShiftAssignment, {
            shiftSlotId: slot.id,
            employeeId,
            status: ShiftAssignmentStatus.APPROVED,
            note: 'Owner assigned during shift creation',
          }),
        ),
      );
      if (assignments.length)
        await manager.save(ShiftAssignment, assignments, { chunk: 500 });
      allAssignments.push(...assignments);
    }
    await manager.update(WorkCycle, savedCycle.id, {
      workShiftId: savedShifts[0].id,
    });

    return {
      id: savedCycle.id,
      storeId,
      status: savedCycle.status,
      shift: savedShifts[0],
      shifts: savedShifts,
      recurrence: recurrenceRule,
      generatedSlotCount: allSlots.length,
      assignedEmployeeCount: drafts.reduce(
        (sum, draft) => sum + draft.employeeIds.length,
        0,
      ),
      generatedAssignmentCount: allAssignments.length,
      assignmentIds: allAssignments.map((assignment) => assignment.id),
      firstWorkDate: workDates[0],
      lastGeneratedWorkDate: workDates[workDates.length - 1],
    };
  }

  async createShiftSchedule(
    this: StoresService,
    storeId: string,
    ownerAccountId: string,
    data: CreateShiftScheduleDto,
  ) {
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const plan = this.planShiftSchedule(data);
    const { drafts, workDates } = plan;
    assertShiftsStartAhead(drafts, workDates[0], new Date());

    let result: Awaited<ReturnType<StoresService['persistShiftSchedule']>>;
    try {
      result = await this.dataSource.transaction((manager) =>
        this.persistShiftSchedule(manager, storeId, ownerAccountId, data, plan),
      );
    } catch (error: any) {
      // Only the one-active-cycle index means "already has an active cycle";
      // any other unique violation is a real error and is rethrown.
      if (isOneActiveCycleViolation(error)) {
        throw new BadRequestException('Cửa hàng đã có chu kỳ đang hoạt động');
      }
      throw error;
    }

    const { assignmentIds, ...publicResult } = result;
    if (assignmentIds.length) {
      void this.shiftReminderService
        .scheduleAssignmentReminders(assignmentIds)
        .catch(() => {
          this.logger.error(
            'Failed to schedule reminders for newly created shift schedule',
          );
        });
      void this.notifyEmployeesOfNewShifts(assignmentIds, 'assigned');
    }
    const announcement = selectCreatedShiftAnnouncement(drafts, workDates);
    void this.notifyEmployeesOfCreatedShifts(
      storeId,
      announcement.shifts,
      announcement.excludeProfileIds,
    );

    return publicResult;
  }

  /**
   * Atomic multi-item create (owner "Tạo ca làm việc" day/week/month flow).
   *
   * Every item is one `CreateShiftScheduleDto` — the same shape, plan and
   * persistence as `createShiftSchedule` — but all items share ONE transaction
   * and ONE clock, so the whole batch is all-or-nothing. Because
   * `persistShiftSchedule` runs its same-name and availability-at-commit checks
   * through the transaction's `manager`, earlier items' uncommitted ACTIVE
   * cycles/APPROVED assignments are visible to later ones: a same-name-same-date
   * clash or an employee overlap ACROSS items rejects the whole batch.
   *
   * Nothing here changes `createShiftSchedule`, `createShiftScheduleWithin` or
   * `persistShiftSchedule`; it only orchestrates them.
   */
  async createShiftSchedulesBatch(
    this: StoresService,
    storeId: string,
    ownerAccountId: string,
    items: CreateShiftScheduleDto[],
  ) {
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);

    // One shared clock for the whole batch so "start not in the past" is judged
    // against a single instant for every item.
    const now = new Date();
    // Plan item by item and stop as soon as the running totals pass the shared
    // limits. Each item's own `planShiftSchedule` already bounds itself, but
    // planning all 200 items first would hold up to 200× an item's generated
    // dates in memory before rejecting; failing fast keeps the batch no more
    // expensive to reject than a single schedule.
    const planned: Array<{
      item: CreateShiftScheduleDto;
      plan: ReturnType<StoresService['planShiftSchedule']>;
    }> = [];
    let totalSlots = 0;
    let totalAssignments = 0;
    for (const item of items) {
      const plan = this.planShiftSchedule(item);
      totalSlots += plan.drafts.length * plan.workDates.length;
      const assignmentsPerDate = plan.drafts.reduce(
        (sum, draft) => sum + draft.employeeIds.length,
        0,
      );
      totalAssignments += assignmentsPerDate * plan.workDates.length;
      if (totalSlots > MAX_GENERATED_SHIFT_SLOTS) {
        throw new BadRequestException(
          `Lịch này tạo quá ${MAX_GENERATED_SHIFT_SLOTS} ô ca. Vui lòng giảm số ca hoặc số lần lặp.`,
        );
      }
      if (totalAssignments > MAX_GENERATED_SHIFT_ASSIGNMENTS) {
        throw new BadRequestException(
          `Lịch này tạo quá ${MAX_GENERATED_SHIFT_ASSIGNMENTS} lượt phân ca. Vui lòng giảm số nhân viên hoặc số lần lặp.`,
        );
      }
      assertShiftsStartAhead(plan.drafts, plan.workDates[0], now);
      planned.push({ item, plan });
    }

    let results: Awaited<
      ReturnType<StoresService['persistShiftSchedule']>
    >[];
    try {
      results = await this.dataSource.transaction(async (manager) => {
        const persisted: Awaited<
          ReturnType<StoresService['persistShiftSchedule']>
        >[] = [];
        // Sequential: each item sees the rows the earlier ones wrote, which is
        // what makes the cross-item same-name/overlap checks hold.
        for (const { item, plan } of planned) {
          persisted.push(
            await this.persistShiftSchedule(
              manager,
              storeId,
              ownerAccountId,
              item,
              plan,
            ),
          );
        }
        return persisted;
      });
    } catch (error: any) {
      if (isOneActiveCycleViolation(error)) {
        throw new BadRequestException('Cửa hàng đã có chu kỳ đang hoạt động');
      }
      throw error;
    }

    // Post-commit side effects, once for the union of all items.
    const assignmentIds = results.flatMap((result) => result.assignmentIds);
    if (assignmentIds.length) {
      void this.shiftReminderService
        .scheduleAssignmentReminders(assignmentIds)
        .catch(() => {
          this.logger.error(
            'Failed to schedule reminders for newly created shift schedules (batch)',
          );
        });
      void this.notifyEmployeesOfNewShifts(assignmentIds, 'assigned');
    }

    // R-M2: `selectCreatedShiftAnnouncement` is per item (it needs that item's
    // drafts + workDates). Merge into ONE "Có ca mới để đăng ký" notice:
    // concat the announced shifts; exclude only profiles that every announcing
    // item would have excluded (i.e. picked for all open shifts of all items),
    // so a profile open on any item's shift is still told about it.
    const announcements = planned
      .map(({ plan }) =>
        selectCreatedShiftAnnouncement(plan.drafts, plan.workDates, now),
      )
      .filter((announcement) => announcement.shifts.length > 0);
    const mergedShifts = announcements.flatMap(
      (announcement) => announcement.shifts,
    );
    const mergedExcludeProfileIds = announcements.length
      ? announcements[0].excludeProfileIds.filter((profileId) =>
          announcements.every((announcement) =>
            announcement.excludeProfileIds.includes(profileId),
          ),
        )
      : [];
    void this.notifyEmployeesOfCreatedShifts(
      storeId,
      mergedShifts,
      mergedExcludeProfileIds,
    );

    const workDates = results
      .flatMap((result) => [result.firstWorkDate, result.lastGeneratedWorkDate])
      .filter((date): date is string => Boolean(date))
      .sort();
    return {
      itemCount: results.length,
      cycleIds: results.map((result) => result.id),
      generatedSlotCount: results.reduce(
        (sum, result) => sum + result.generatedSlotCount,
        0,
      ),
      generatedAssignmentCount: results.reduce(
        (sum, result) => sum + result.generatedAssignmentCount,
        0,
      ),
      firstWorkDate: workDates[0] ?? null,
      lastGeneratedWorkDate: workDates[workDates.length - 1] ?? null,
    };
  }

  /**
   * `createShiftSchedule` inside the caller's transaction (X5 custom shift
   * request approval): the same validation, locks, same-name rule,
   * availability-at-commit check and writes, so every invariant of the
   * unified path holds. The caller owns the transaction and must call
   * `scheduleRemindersForNewAssignments` for the returned assignments once
   * committed.
   */
  async createShiftScheduleWithin(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    ownerAccountId: string,
    data: CreateShiftScheduleDto,
  ) {
    const plan = this.planShiftSchedule(data);
    return this.persistShiftSchedule(
      manager,
      storeId,
      ownerAccountId,
      data,
      plan,
    );
  }

  /** Post-commit reminders for assignments created by `createShiftScheduleWithin`. */
  scheduleRemindersForNewAssignments(
    this: StoresService,
    assignmentIds: string[],
  ): void {
    if (!assignmentIds.length) return;
    void this.shiftReminderService
      .scheduleAssignmentReminders(assignmentIds)
      .catch(() => {
        this.logger.error(
          'Failed to schedule reminders for newly created shift schedule',
        );
      });
  }

  /**
   * Báo cho nhân viên của cửa hàng khi chủ vừa mở ca mới còn chỗ, để họ vào
   * đăng ký. Chỉ gửi cho người đang làm và bật công tắc ở màn Nhắc tôi. Gửi
   * sau commit, best effort: lỗi không được làm hỏng việc tạo lịch.
   */
  async notifyEmployeesOfCreatedShifts(
    this: StoresService,
    storeId: string,
    shifts: AnnouncedShift[],
    excludeProfileIds: string[] = [],
  ): Promise<void> {
    // Shifts that already started or passed cannot be registered any more.
    const now = new Date();
    const openShifts = shifts.filter(
      (shift) => !isSlotRegistrationClosed(shift, null, now),
    );
    if (!openShifts.length) {
      if (shifts.length) {
        this.logger.debug(
          `[notifyEmployeesOfCreatedShifts] store=${storeId} openShifts=0 closedShifts=${shifts.length}`,
        );
      }
      return;
    }
    try {
      // Only people who can register (ACTIVE, PROBATION) are told.
      const employees = await this.profileRepository.find({
        where: {
          storeId,
          employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
        },
        select: ['id', 'accountId', 'reminderSettings'],
      });
      const excluded = new Set(excludeProfileIds);
      const candidates = employees.filter(
        (employee) => !!employee.accountId && !excluded.has(employee.id),
      );
      const wanting = candidates.filter((employee) =>
        shouldNotifyNewShifts(employee.reminderSettings),
      );
      const optedOut = candidates.length - wanting.length;
      // Each person is told only about the shifts they do not already hold.
      // One notice per account.
      const byAccount = new Map<string, AnnouncedShift[]>();
      for (const employee of wanting) {
        const own = shiftsOpenTo(employee.id, openShifts);
        if (own.length && !byAccount.has(employee.accountId as string)) {
          byAccount.set(employee.accountId as string, own);
        }
      }
      const recipients = [...byAccount.keys()];
      let sent = 0;
      for (const accountId of recipients) {
        const own = byAccount.get(accountId) as AnnouncedShift[];
        const { title, content } = buildShiftNotification('created', own);
        try {
          await this.notificationsService.create(
            {
              accountId,
              storeId,
              title,
              content,
              type: NotificationType.SYSTEM,
              priority: NotificationPriority.NORMAL,
              // Mở thẳng lịch làm việc, nơi nhân viên đăng ký ca.
              actionUrl: '/(home)/workshift',
              metadata: {
                type: 'SHIFT_CREATED',
                storeId,
                ...shiftNotificationDateMetadata(own),
              },
            },
            // Not a shift alert: the channel every app build creates.
            { channelId: DEFAULT_ANDROID_CHANNEL },
          );
          sent++;
        } catch (error) {
          this.logger.warn(
            `[notifyEmployeesOfCreatedShifts] could not notify an employee of store ${storeId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      // Counts only: no account ids, names or content.
      this.logger.log(
        `[notifyEmployeesOfCreatedShifts] store=${storeId} openShifts=${openShifts.length} recipients=${sent}/${recipients.length} employees=${employees.length} excluded=${employees.length - candidates.length} optedOut=${optedOut}`,
      );
    } catch (error) {
      this.logger.warn(
        `[notifyEmployeesOfCreatedShifts] could not load employees of store ${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * After commit, best effort: when an existing slot of an active cycle just
   * gained a free seat (the owner raised `maxStaff` or cancelled someone) and
   * has not started (VN time), tell the store's other eligible staff "Có ca
   * mới để đăng ký". Seat holders and `excludeProfileIds` (e.g. the person
   * just removed) are not told. A slot is announced at most once per
   * throttle window. Logs counts only.
   */
  async announceFreeSeatsOfSlot(
    this: StoresService,
    slotId: string,
    trigger: 'max_staff_raised' | 'assignment_cancelled',
    excludeProfileIds: string[] = [],
  ): Promise<void> {
    try {
      const slot = await this.shiftSlotRepository.findOne({
        where: { id: slotId },
        relations: ['cycle', 'workShift', 'assignments'],
      });
      const storeId = slot?.cycle?.storeId;
      if (!slot || !storeId || slot.cycle.status !== WorkCycleStatus.ACTIVE) {
        return;
      }
      const holderProfileIds = (slot.assignments || [])
        .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
        .map((a) => a.employeeId);
      const shift = selectFreeSeatAnnouncement({
        workDate: slot.workDate,
        startTime: slot.startTime,
        endTime: slot.endTime,
        maxStaff: slot.maxStaff ?? slot.workShift?.defaultMaxStaff ?? null,
        shiftName: slot.workShift?.shiftName ?? null,
        templateStartTime: slot.workShift?.startTime ?? null,
        templateEndTime: slot.workShift?.endTime ?? null,
        holderProfileIds,
      });
      if (!shift) {
        this.logger.debug(
          `[announceFreeSeatsOfSlot] trigger=${trigger} skipped=full_or_started holders=${holderProfileIds.length}`,
        );
        return;
      }
      this.freeSeatThrottle ??= new SlotAnnouncementThrottle();
      if (!this.freeSeatThrottle.claim(slotId)) {
        this.logger.debug(
          `[announceFreeSeatsOfSlot] trigger=${trigger} skipped=recently_announced`,
        );
        return;
      }
      await this.notifyEmployeesOfCreatedShifts(
        storeId,
        [shift],
        [...holderProfileIds, ...excludeProfileIds],
      );
    } catch (error) {
      this.logger.warn(
        `[announceFreeSeatsOfSlot] trigger=${trigger} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * `announceFreeSeatsOfSlot` for several slots of one withdrawal (a staff
   * member cancelling their upcoming self-registrations, which can span many
   * dates): same seat/start rules and the same per-slot throttle, but one
   * aggregated notice per recipient account per store instead of one per
   * slot. Holders of each slot are excluded per shift; `excludeProfileIds`
   * (the person who cancelled) are excluded altogether. After commit, best
   * effort, never throws, logs counts only.
   */
  async announceFreeSeatsOfSlots(
    this: StoresService,
    slotIds: string[],
    trigger: 'self_cancelled',
    excludeProfileIds: string[] = [],
  ): Promise<void> {
    try {
      const ids = [...new Set(slotIds.filter(Boolean))].slice(
        0,
        FREE_SEAT_ANNOUNCE_MAX_SLOTS,
      );
      if (!ids.length) return;
      const slots: ShiftSlot[] = [];
      for (let i = 0; i < ids.length; i += FREE_SEAT_ANNOUNCE_CHUNK) {
        slots.push(
          ...(await this.shiftSlotRepository.find({
            where: { id: In(ids.slice(i, i + FREE_SEAT_ANNOUNCE_CHUNK)) },
            relations: ['cycle', 'workShift', 'assignments'],
          })),
        );
      }
      const now = new Date();
      const byStore = new Map<string, AnnouncedShift[]>();
      let skipped = 0;
      for (const slot of slots) {
        const storeId = slot.cycle?.storeId;
        if (!storeId || slot.cycle.status !== WorkCycleStatus.ACTIVE) {
          skipped++;
          continue;
        }
        const shift = selectFreeSeatAnnouncement(
          {
            workDate: slot.workDate,
            startTime: slot.startTime,
            endTime: slot.endTime,
            maxStaff: slot.maxStaff ?? slot.workShift?.defaultMaxStaff ?? null,
            shiftName: slot.workShift?.shiftName ?? null,
            templateStartTime: slot.workShift?.startTime ?? null,
            templateEndTime: slot.workShift?.endTime ?? null,
            holderProfileIds: (slot.assignments || [])
              .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
              .map((a) => a.employeeId),
          },
          now,
        );
        this.freeSeatThrottle ??= new SlotAnnouncementThrottle();
        if (!shift || !this.freeSeatThrottle.claim(slot.id)) {
          skipped++;
          continue;
        }
        const list = byStore.get(storeId) ?? [];
        list.push(shift);
        byStore.set(storeId, list);
      }
      this.logger.debug(
        `[announceFreeSeatsOfSlots] trigger=${trigger} slots=${slots.length} announced=${slots.length - skipped} stores=${byStore.size}`,
      );
      for (const [storeId, shifts] of byStore) {
        await this.notifyEmployeesOfCreatedShifts(
          storeId,
          shifts,
          excludeProfileIds,
        );
      }
    } catch (error) {
      this.logger.warn(
        `[announceFreeSeatsOfSlots] trigger=${trigger} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Announces "Có ca mới để đăng ký" for slots the daily generation job just
   * created. Only slots created in this run are passed in (a retry or second
   * run finds them existing and creates nothing, so nothing is announced
   * twice). One aggregated notice per recipient account per store, same
   * recipient rules as a new schedule (`notifyEmployeesOfCreatedShifts`).
   * Best effort: never throws, so slot generation is never affected; logs
   * counts only.
   *
   * Known and accepted: "one notice per account per store" holds per cron
   * run. A store that has both an old-style daily cycle
   * (`generateDailySlotsForAllCycles`, 00:20 VN) and a legacy indefinite
   * template cycle (`generateDailySlotsForIndefiniteCycles`, 00:25 VN) can
   * therefore get two notices about 5 minutes apart. The two jobs are kept
   * separate on purpose (own locks, own failure domains); do not merge them
   * just to deduplicate this notice.
   */
  async announceGeneratedSlots(
    this: StoresService,
    slots: GeneratedSlotSeatState[],
    source: string,
  ): Promise<void> {
    if (!slots.length) return;
    try {
      const byStore = selectGeneratedSlotAnnouncements(slots);
      let open = 0;
      for (const [storeId, shifts] of byStore) {
        open += shifts.length;
        try {
          await this.notifyEmployeesOfCreatedShifts(storeId, shifts);
        } catch (error) {
          this.logger.warn(
            `[announceGeneratedSlots] source=${source} store=${storeId} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      this.logger.log(
        `[announceGeneratedSlots] source=${source} created=${slots.length} open=${open} stores=${byStore.size}`,
      );
    } catch (error) {
      this.logger.warn(
        `[announceGeneratedSlots] source=${source} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 400 khi đổi giờ ca mẫu `shiftId` sang `startTime`→`endTime` làm một nhân
   * viên có hai ca trùng giờ (ca của mẫu này từ hôm nay trở đi, theo giờ mới,
   * so với mọi ca khác của họ ở ngày kề). Một lần tải, so trong bộ nhớ.
   */
  async assertTemplateRetimeFree(
    this: StoresService,
    manager: EntityManager,
    storeId: string,
    shiftId: string,
    startTime: string,
    endTime: string,
  ): Promise<void> {
    const today = vnDateString(new Date());
    const affected = await manager
      .createQueryBuilder(ShiftAssignment, 'assignment')
      .innerJoinAndSelect('assignment.shiftSlot', 'slot')
      .innerJoin('slot.cycle', 'cycle')
      .where('slot.workShiftId = :shiftId', { shiftId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate >= :today', { today })
      .andWhere('assignment.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .getMany();
    if (!affected.length) return;
    const employeeIds = [...new Set(affected.map((row) => row.employeeId))];
    const dates = affected
      .map((row) => String(row.shiftSlot?.workDate ?? '').slice(0, 10))
      .filter(Boolean)
      .sort();
    const others = await manager
      .createQueryBuilder(ShiftAssignment, 'assignment')
      .innerJoinAndSelect('assignment.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .innerJoin('slot.cycle', 'cycle')
      .where('assignment.employeeId IN (:...employeeIds)', { employeeIds })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .andWhere('slot.workDate BETWEEN :from AND :to', {
        from: addDays(dates[0], -1),
        to: addDays(dates[dates.length - 1], 1),
      })
      .andWhere('assignment.status != :cancelled', {
        cancelled: ShiftAssignmentStatus.CANCELLED,
      })
      .getMany();
    // Giờ sau khi đổi: ca của mẫu này lấy giờ mới cho phần không đặt riêng.
    const intervalOf = (row: ShiftAssignment) => {
      const slot = row.shiftSlot;
      const ofTemplate = slot?.workShiftId === shiftId;
      const start =
        slot?.startTime || (ofTemplate ? startTime : slot?.workShift?.startTime);
      const end =
        slot?.endTime || (ofTemplate ? endTime : slot?.workShift?.endTime);
      if (!slot?.workDate || !start || !end) return null;
      return {
        interval: toShiftInterval(String(slot.workDate).slice(0, 10), start, end),
        start,
        end,
      };
    };
    for (const row of affected) {
      const mine = intervalOf(row);
      if (!mine) continue;
      for (const other of others) {
        if (other.employeeId !== row.employeeId) continue;
        if (other.shiftSlotId === row.shiftSlotId) continue;
        const theirs = intervalOf(other);
        if (!theirs || !intervalsOverlap(mine.interval, theirs.interval)) continue;
        throw new BadRequestException({
          code: SHIFT_TIME_CONFLICT_CODE,
          message: `Giờ mới làm một nhân viên trùng giờ: ca ngày ${describeShift({
            workDate: String(row.shiftSlot.workDate).slice(0, 10),
            startTime: mine.start,
            endTime: mine.end,
          }).replace(/^ca /, '')} chạm ${describeShift({
            shiftName: other.shiftSlot?.workShift?.shiftName,
            workDate: String(other.shiftSlot.workDate).slice(0, 10),
            startTime: theirs.start,
            endTime: theirs.end,
          })}.`,
        });
      }
    }
  }

  async updateWorkShift(
    this: StoresService,
    storeId: string,
    shiftId: string,
    data: UpdateWorkShiftDto | Partial<WorkShift>,
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const input = data ?? {};
    const nextName =
      input.shiftName !== undefined
        ? requireWorkShiftName(input.shiftName)
        : undefined;
    const nextStartInput =
      input.startTime !== undefined
        ? requireWorkShiftTime(input.startTime)
        : undefined;
    const nextEndInput =
      input.endTime !== undefined
        ? requireWorkShiftTime(input.endTime)
        : undefined;
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const shiftBeforeLock = await this.workShiftRepository.findOne({
      where: { id: shiftId, storeId },
      select: ['id'],
    });
    if (!shiftBeforeLock) {
      throw new NotFoundException('Không tìm thấy ca làm việc');
    }
    let timeChanged = false;
    const saved = await this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const store = await manager.findOne(Store, { where: { id: storeId } });
      if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
      if (!ownerAccountId || store.ownerAccountId !== ownerAccountId) {
        throw new ForbiddenException(
          'Bạn không có quyền cập nhật ca của cửa hàng này',
        );
      }
      const shift = await manager.findOne(WorkShift, {
        where: { id: shiftId, storeId },
        lock: { mode: 'pessimistic_write' },
      });
      // A deleted (hidden) shift is not editable: it is kept only for history.
      if (!shift || shift.isActive === false) {
        throw new NotFoundException('Không tìm thấy ca làm việc');
      }
      const nextStart = nextStartInput ?? shift.startTime;
      const nextEnd = nextEndInput ?? shift.endTime;
      if (sameShiftTime(nextStart, nextEnd)) {
        throw new BadRequestException(
          'Giờ bắt đầu và giờ kết thúc không được trùng nhau',
        );
      }
      if (nextName !== undefined) {
        const ownDates: Array<{ work_date: string }> = await manager.query(
          `SELECT DISTINCT to_char(ss.work_date, 'YYYY-MM-DD') AS work_date
             FROM shift_slots ss
             JOIN work_cycles wc ON wc.id = ss.cycle_id
            WHERE ss.work_shift_id = $1
              AND wc.status IN ('ACTIVE', 'EXPIRED')`,
          [shiftId],
        );
        const sameNameHit = await findSameNameShiftOnDates(
          manager,
          storeId,
          [nextName],
          (Array.isArray(ownDates) ? ownDates : [])
            .map((row) => row?.work_date)
            .filter((date): date is string => typeof date === 'string'),
          [shiftId],
        );
        if (sameNameHit) {
          throw new BadRequestException(sameNameShiftMessage(sameNameHit));
        }
      }
      if (
        nextName !== undefined ||
        nextStartInput !== undefined ||
        nextEndInput !== undefined
      ) {
        await this.assertNoDuplicateWorkShiftTemplate(
          manager,
          storeId,
          nextName ?? shift.shiftName,
          nextStart,
          nextEnd,
          shiftId,
        );
      }
      timeChanged =
        (nextStartInput !== undefined &&
          !sameShiftTime(nextStartInput, shift.startTime)) ||
        (nextEndInput !== undefined &&
          !sameShiftTime(nextEndInput, shift.endTime));
      // Giờ mới áp cho mọi ca chưa tới của mẫu này (ca không đặt giờ riêng):
      // không được làm ai trong đó trùng giờ với ca khác của họ.
      if (timeChanged) {
        await this.assertTemplateRetimeFree(
          manager,
          storeId,
          shiftId,
          nextStart,
          nextEnd,
        );
      }
      const allowed: Partial<WorkShift> = {};
      if (nextName !== undefined) allowed.shiftName = nextName;
      if (nextStartInput !== undefined) allowed.startTime = nextStartInput;
      if (nextEndInput !== undefined) allowed.endTime = nextEndInput;
      for (const key of [
        'defaultMaxStaff',
        'colorCode',
        'note',
        'location',
      ] as const) {
        if (input[key] !== undefined) (allowed as any)[key] = input[key];
      }
      if (Object.keys(allowed).length) {
        await manager.update(WorkShift, { id: shiftId, storeId }, allowed);
      }
      return manager.findOne(WorkShift, { where: { id: shiftId, storeId } });
    });

    // Reminders and the owner's start/ending alerts follow the shift's times.
    if (timeChanged) {
      this.rescheduleRemindersForShift(shiftId).catch(() => {
        this.logger.error('Failed to reschedule shift reminders');
      });
    }

    return saved;
  }

  /**
   * Deletes a shift from the store's shift settings by hiding it
   * (`is_active = false`); the row stays because past slots, attendance and
   * payroll join it.
   *
   * Refused with 409 WORK_SHIFT_HAS_UPCOMING_ASSIGNMENTS (nothing changed)
   * while a not-yet-started slot (VN time) of an active schedule still holds
   * a seat. Upcoming slots without one are removed the way DELETE
   * shift-slots/:slotId removes a slot; started and past slots are kept.
   * Deleting an already hidden shift is a no-op.
   */
  async deleteWorkShift(
    this: StoresService,
    storeId: string,
    shiftId: string,
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const result = await this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const store = await manager.findOne(Store, {
        where: { id: storeId },
        select: ['id', 'ownerAccountId'],
      });
      if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
      if (store.ownerAccountId !== ownerAccountId) {
        throw new ForbiddenException(
          'Bạn không có quyền xoá ca của cửa hàng này',
        );
      }
      const shift = await manager.findOne(WorkShift, {
        where: { id: shiftId, storeId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!shift) throw new NotFoundException('Không tìm thấy ca làm việc');
      if (shift.isActive === false) {
        return {
          alreadyDeleted: true,
          removedSlotIds: [] as string[],
          removedAssignmentIds: [] as string[],
        };
      }

      const now = new Date();
      const candidates = await manager.find(ShiftSlot, {
        where: {
          workShiftId: shiftId,
          workDate: MoreThanOrEqual(vnDateString(now)),
          cycle: {
            storeId,
            status: In([WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED]),
          },
        },
        relations: ['assignments'],
      });
      const upcoming = (candidates ?? []).filter(
        (slot) => !isSlotRegistrationClosed(slot, shift, now),
      );
      const booked = upcoming.filter((slot) =>
        (slot.assignments ?? []).some((assignment) =>
          SEAT_HOLDING_ASSIGNMENT_STATUSES.includes(assignment.status),
        ),
      );
      if (booked.length) {
        throw new ConflictException({
          code: WORK_SHIFT_HAS_UPCOMING_ASSIGNMENTS,
          count: booked.length,
          message: `Ca còn ${booked.length} lịch sắp tới đã có nhân viên, hãy huỷ các lịch đó trước`,
        });
      }

      const removedSlotIds = upcoming.map((slot) => slot.id);
      const removedAssignmentIds = upcoming.flatMap((slot) =>
        (slot.assignments ?? []).map((assignment) => assignment.id),
      );
      await this.removeShiftSlotsWithin(manager, removedSlotIds);
      await manager.update(
        WorkShift,
        { id: shiftId, storeId },
        { isActive: false },
      );
      await this.logActivity(manager, {
        storeId,
        actorAccountId: ownerAccountId,
        action: ACTIVITY_ACTIONS.WORK_SHIFT_DELETED,
        resourceType: 'work_shift',
        resourceId: shiftId,
        params: {
          shiftName: shift.shiftName,
          startTime: String(shift.startTime ?? '').slice(0, 5),
          endTime: String(shift.endTime ?? '').slice(0, 5),
          count: removedSlotIds.length,
        },
        idempotencyKey: `${ACTIVITY_ACTIONS.WORK_SHIFT_DELETED}:${shiftId}`,
      });
      return { alreadyDeleted: false, removedSlotIds, removedAssignmentIds };
    });

    // Removed slots held only cancelled rows; clear any reminder or owner
    // alert still queued for them. Best effort, after commit.
    if (result.removedAssignmentIds.length) {
      try {
        await this.shiftReminderService.cancelAssignmentReminders(
          result.removedAssignmentIds,
        );
      } catch {
        this.logger.error('Failed to cancel reminders of removed shift slots');
      }
    }

    return {
      id: shiftId,
      deleted: true,
      alreadyDeleted: result.alreadyDeleted,
      removedUpcomingSlots: result.removedSlotIds.length,
    };
  }

  // Helper function to re-sync reminders for all employees assigned to a shift
  async rescheduleRemindersForShift(this: StoresService, shiftId: string) {
    const assignments = await this.shiftAssignmentRepository.find({
      where: {
        shiftSlot: { workShift: { id: shiftId } },
        status: ShiftAssignmentStatus.APPROVED,
      },
      select: ['id'],
    });

    await this.shiftReminderService.scheduleAssignmentReminders(
      assignments.map((assignment) => assignment.id),
    );
  }

  // ==================== WORK CYCLE MANAGEMENT ====================

  // Lấy chu kỳ đang active của cửa hàng (chỉ có 1 tại 1 thời điểm)
  async getActiveCycle(
    this: StoresService,
    storeId: string,
    ownerAccountId?: string,
  ) {
    if (ownerAccountId)
      await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    // A store may have several active schedules; return the newest.
    return this.workCycleRepository.findOne({
      where: {
        storeId,
        status: WorkCycleStatus.ACTIVE,
      },
      relations: [
        'slots',
        'slots.workShift',
        'templates',
        'templates.workShift',
      ],
      order: { createdAt: 'DESC' },
    });
  }

  // Tính ngày kết thúc dựa trên loại chu kỳ
  calculateEndDate(
    this: StoresService,
    startDate: string,
    cycleType: CycleType,
  ): string | null {
    const start = new Date(startDate);

    switch (cycleType) {
      case CycleType.DAILY:
        return startDate; // Kết thúc ngay trong ngày
      case CycleType.WEEKLY: {
        const weekEnd = new Date(start);
        weekEnd.setDate(weekEnd.getDate() + 6); // 7 ngày
        return weekEnd.toISOString().split('T')[0];
      }
      case CycleType.MONTHLY: {
        const monthEnd = new Date(start);
        monthEnd.setMonth(monthEnd.getMonth() + 1);
        monthEnd.setDate(monthEnd.getDate() - 1); // Ngày cuối tháng
        return monthEnd.toISOString().split('T')[0];
      }
      case CycleType.INDEFINITE:
        return null; // Vô thời hạn
      default:
        return null;
    }
  }

  // Lấy ngày trong tuần của 1 date
  getDayOfWeek(this: StoresService, dateString: string): WeekDaySchedule {
    return getWeekDayForDate(dateString);
  }

  // Tạo chu kỳ mới
  async createWorkCycle(
    this: StoresService,
    storeId: string,
    data: {
      name: string;
      cycleType: CycleType;
      startDate: string;
      endDate?: string;
      workShiftIds?: string[];
      slots?: { workShiftId: string; workDate: string; maxStaff?: number }[];
      templates?: {
        workShiftId: string;
        dayOfWeek: WeekDaySchedule;
        maxStaff?: number;
      }[];
    },
    ownerAccountId?: string,
  ) {
    if (ownerAccountId)
      await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    return this.createWorkCycleInternal(storeId, data, ownerAccountId);
  }

  async createWorkCycleInternal(
    this: StoresService,
    storeId: string,
    data: {
      name: string;
      cycleType: CycleType;
      startDate: string;
      endDate?: string;
      workShiftIds?: string[];
      slots?: { workShiftId: string; workDate: string; maxStaff?: number }[];
      templates?: {
        workShiftId: string;
        dayOfWeek: WeekDaySchedule;
        maxStaff?: number;
      }[];
    },
    ownerAccountId?: string,
  ) {
    if (ownerAccountId) {
      const shiftIds = [
        ...(data.workShiftIds || []),
        ...(data.templates || []).map((template) => template.workShiftId),
        ...(data.slots || []).map((slot) => slot.workShiftId),
      ];
      await this.assertWorkShiftsBelongToStore(storeId, shiftIds);
    }
    // Kiểm tra xem có chu kỳ active không. Only old-style cycles (no
    // recurrence rule) block another old-style cycle.
    const activeCycle = await this.workCycleRepository.findOne({
      where: {
        storeId,
        status: WorkCycleStatus.ACTIVE,
        recurrenceRule: IsNull(),
      },
      select: ['id'],
    });
    if (activeCycle) {
      throw new BadRequestException(
        'Cửa hàng đã có chu kỳ đang hoạt động. Vui lòng dừng chu kỳ hiện tại trước khi tạo mới.',
      );
    }

    // Tính ngày kết thúc: dùng endDate từ request nếu có, không thì tự tính theo cycleType
    const endDate =
      data.endDate || this.calculateEndDate(data.startDate, data.cycleType);

    // Tạo chu kỳ
    const cycle = this.workCycleRepository.create({
      storeId,
      name: data.name,
      cycleType: data.cycleType,
      startDate: data.startDate,
      endDate,
      status: WorkCycleStatus.ACTIVE,
    });
    let savedCycle: WorkCycle;
    try {
      savedCycle = await this.workCycleRepository.save(cycle);
    } catch (error: any) {
      // Concurrent requests are rejected by the partial unique index rather
      // than leaking a database error or creating a second ACTIVE cycle.
      if (isOneActiveCycleViolation(error)) {
        throw new BadRequestException(
          'Cửa hàng đã có chu kỳ đang hoạt động. Vui lòng dừng chu kỳ hiện tại trước khi tạo mới.',
        );
      }
      throw error;
    }

    // Nếu là INDEFINITE, tạo templates và slots cho 30 ngày tới
    if (data.cycleType === CycleType.INDEFINITE && data.templates?.length) {
      const templateEntities = data.templates.map((t) =>
        this.cycleTemplateRepository.create({
          cycleId: savedCycle.id,
          workShiftId: t.workShiftId,
          dayOfWeek: t.dayOfWeek,
          maxStaff: t.maxStaff !== undefined ? t.maxStaff : null,
        }),
      );
      await this.cycleTemplateRepository.save(templateEntities);

      // INDEFINITE: chỉ tạo slots cho 30 ngày tới, cron job sẽ tạo tiếp hàng ngày
      await this.generateSlotsFromTemplate(savedCycle.id, data.startDate, 30);
    }
    // Nếu có slots được truyền vào
    else if (data.slots?.length) {
      const slotEntities = data.slots.map((s) =>
        this.shiftSlotRepository.create({
          cycleId: savedCycle.id,
          workShiftId: s.workShiftId,
          workDate: s.workDate,
          maxStaff: s.maxStaff !== undefined ? s.maxStaff : null,
          dayOfWeek: this.getDayOfWeek(s.workDate),
        }),
      );
      await this.shiftSlotRepository.save(slotEntities);
    }
    // Nếu có workShiftIds, auto-generate slots cho tất cả ngày trong chu kỳ
    else if (data.workShiftIds?.length && endDate) {
      await this.autoGenerateSlots(
        savedCycle.id,
        data.startDate,
        endDate,
        data.workShiftIds,
      );
    }

    return this.workCycleRepository.findOne({
      where: { id: savedCycle.id },
      relations: [
        'slots',
        'slots.workShift',
        'templates',
        'templates.workShift',
      ],
    });
  }

  // Auto-generate slots cho TẤT CẢ ngày trong chu kỳ (từ startDate đến endDate)
  // Lấy maxStaff từ WorkShift.defaultMaxStaff
  async autoGenerateSlots(
    this: StoresService,
    cycleId: string,
    startDate: string,
    endDate: string,
    workShiftIds: string[],
  ) {
    // Lấy thông tin WorkShift để lấy defaultMaxStaff
    const workShifts = await this.workShiftRepository.findByIds(workShiftIds);
    const workShiftMap = new Map(workShifts.map((ws) => [ws.id, ws]));

    const slots: Partial<ShiftSlot>[] = [];
    const start = new Date(startDate);
    const end = new Date(endDate);

    // Tạo slots cho TẤT CẢ các ngày trong chu kỳ
    const current = new Date(start);
    while (current <= end) {
      const dateStr = current.toISOString().split('T')[0];
      for (const shiftId of workShiftIds) {
        const workShift = workShiftMap.get(shiftId);
        slots.push({
          cycleId,
          workShiftId: shiftId,
          workDate: dateStr,
          maxStaff: workShift?.defaultMaxStaff || null,
          dayOfWeek: this.getDayOfWeek(dateStr),
        });
      }
      current.setDate(current.getDate() + 1);
    }

    if (slots.length > 0) {
      const slotEntities = slots.map((s) => this.shiftSlotRepository.create(s));
      await this.shiftSlotRepository.save(slotEntities);
    }
  }

  // Generate slots từ template cho N ngày tới (dùng cho INDEFINITE)
  async generateSlotsFromTemplate(
    this: StoresService,
    cycleId: string,
    fromDate: string,
    daysAhead: number,
  ) {
    const cycle = await this.workCycleRepository.findOne({
      where: { id: cycleId },
      relations: ['templates', 'templates.workShift'],
    });
    if (!cycle || !cycle.templates?.length) return [];

    const slots: Partial<ShiftSlot>[] = [];
    const sources: CycleShiftTemplate[] = [];
    const start = new Date(fromDate);

    for (let i = 0; i < daysAhead; i++) {
      const currentDate = new Date(start);
      currentDate.setDate(currentDate.getDate() + i);
      const dateStr = currentDate.toISOString().split('T')[0];
      const dayOfWeek = this.getDayOfWeek(dateStr);

      // Tìm templates cho ngày này (bỏ qua ca đã bị xoá / ẩn)
      const dayTemplates = cycle.templates.filter(
        (t) => t.dayOfWeek === dayOfWeek && t.workShift?.isActive !== false,
      );
      for (const template of dayTemplates) {
        // Kiểm tra slot đã tồn tại chưa
        const existing = await this.shiftSlotRepository.findOne({
          where: {
            cycleId,
            workShiftId: template.workShiftId,
            workDate: dateStr,
          },
        });
        if (!existing) {
          slots.push({
            cycleId,
            workShiftId: template.workShiftId,
            workDate: dateStr,
            maxStaff: template.maxStaff,
            dayOfWeek: this.getDayOfWeek(dateStr),
          });
          sources.push(template);
        }
      }
    }

    if (!slots.length) return [];
    const slotEntities = slots.map((s) => this.shiftSlotRepository.create(s));
    const saved = await this.shiftSlotRepository.save(slotEntities);
    // The slots this call created, each with the template it came from.
    return (saved ?? slotEntities).map((slot, index) => ({
      slot,
      template: sources[index],
    }));
  }

  async getWorkCycles(
    this: StoresService,
    storeId: string,
    ownerAccountId?: string,
  ) {
    // This read is consumed by the staff calendar as well as the owner app.
    // Mutating cycle operations remain owner-only below.
    if (ownerAccountId)
      await this.assertStoreRevenueReportAccess(storeId, ownerAccountId);
    return this.workCycleRepository.find({
      where: { storeId },
      order: { createdAt: 'DESC' },
      relations: [
        'slots',
        'slots.workShift',
        'templates',
        'templates.workShift',
      ],
    });
  }

  async getWorkCycleById(
    this: StoresService,
    cycleId: string,
    ownerAccountId?: string,
  ) {
    const cycle = await this.workCycleRepository.findOne({
      where: { id: cycleId },
      relations: [
        'slots',
        'slots.workShift',
        'slots.assignments',
        'slots.assignments.employee',
        'templates',
        'templates.workShift',
      ],
    });
    if (ownerAccountId) {
      if (!cycle) throw new NotFoundException('Chu kỳ không tồn tại');
      await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);
    }
    return cycle;
  }

  async updateWorkCycle(
    this: StoresService,
    cycleId: string,
    data: Partial<WorkCycle>,
    ownerAccountId?: string,
  ) {
    if (ownerAccountId) {
      const cycle = await this.workCycleRepository.findOne({
        where: { id: cycleId },
        select: ['id', 'storeId', 'workShiftId'],
      });
      if (!cycle) throw new NotFoundException('Chu kỳ không tồn tại');
      await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);
      // Re-saving a cycle that still points at a since-deleted shift keeps
      // working; switching to a deleted shift does not.
      if (data.workShiftId)
        await this.assertWorkShiftsBelongToStore(
          cycle.storeId,
          [data.workShiftId],
          { rejectInactive: data.workShiftId !== cycle.workShiftId },
        );
    }
    const allowed: Partial<WorkCycle> = {};
    for (const key of [
      'name',
      'cycleType',
      'startDate',
      'endDate',
      'registrationDeadline',
      'scheduledStopAt',
      'recurrenceRule',
      'workShiftId',
    ]) {
      if (data[key] !== undefined) (allowed as any)[key] = data[key];
    }
    await this.workCycleRepository.update(cycleId, allowed);
    return this.getWorkCycleById(cycleId, ownerAccountId);
  }

  // Dừng chu kỳ (không xóa, chỉ chuyển status)
  async stopWorkCycle(
    this: StoresService,
    cycleId: string,
    options: StopWorkCycleDto = { stopImmediately: true },
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const stopPlan = normalizeWorkCycleStopRequest(options);
    const cycle = await this.workCycleRepository.findOne({
      where: { id: cycleId },
    });
    if (!cycle) {
      throw new NotFoundException('Chu kỳ không tồn tại');
    }
    await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);
    if (cycle.status !== WorkCycleStatus.ACTIVE) {
      throw new BadRequestException('Chỉ có thể dừng chu kỳ đang hoạt động');
    }

    const stoppedAssignmentIds = await this.dataSource.transaction(
      async (manager) => {
        await lockStoreShiftAvailability(manager, cycle.storeId);
        const lockedCycle = await manager.findOne(WorkCycle, {
          where: { id: cycleId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lockedCycle || lockedCycle.status !== WorkCycleStatus.ACTIVE) {
          throw new BadRequestException(
            'Chỉ có thể dừng chu kỳ đang hoạt động',
          );
        }
        if (ownerAccountId) {
          const store = await manager.findOne(Store, {
            where: { id: lockedCycle.storeId },
            select: ['id', 'ownerAccountId'],
          });
          if (!store || store.ownerAccountId !== ownerAccountId) {
            throw new ForbiddenException('Bạn không có quyền dừng chu kỳ này');
          }
        }
        if (stopPlan.immediate) {
          await manager.update(WorkCycle, cycleId, {
            status: WorkCycleStatus.STOPPED,
            stoppedAt: new Date(),
          });
          const assignments = await manager.find(ShiftAssignment, {
            where: {
              shiftSlot: { cycleId },
            },
            select: ['id'],
          });
          return assignments.map((assignment) => assignment.id);
        } else {
          await manager.update(WorkCycle, cycleId, {
            scheduledStopAt: stopPlan.stopAt,
          });
        }
        return [] as string[];
      },
    );

    if (stoppedAssignmentIds.length) {
      try {
        await this.shiftReminderService.cancelAssignmentReminders(
          stoppedAssignmentIds,
        );
      } catch {
        this.logger.error('Failed to cancel reminders for stopped work cycle');
      }
    }

    return this.getWorkCycleById(cycleId, ownerAccountId);
  }

  // Kích hoạt chu kỳ (chuyển từ DRAFT sang ACTIVE)
  async activateWorkCycle(
    this: StoresService,
    cycleId: string,
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    const cycle = await this.workCycleRepository.findOne({
      where: { id: cycleId },
    });
    if (!cycle) {
      throw new NotFoundException('Chu kỳ không tồn tại');
    }
    await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);

    try {
      await this.dataSource.transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, cycle.storeId);
        const store = await manager.findOne(Store, {
          where: { id: cycle.storeId },
          select: ['id', 'ownerAccountId'],
        });
        if (ownerAccountId && store?.ownerAccountId !== ownerAccountId) {
          throw new ForbiddenException(
            'Bạn không có quyền kích hoạt chu kỳ này',
          );
        }
        // Only an old-style cycle is limited to one active per store.
        const activeCycle = cycle.recurrenceRule
          ? null
          : await manager.findOne(WorkCycle, {
              where: {
                storeId: cycle.storeId,
                status: WorkCycleStatus.ACTIVE,
                recurrenceRule: IsNull(),
                id: Not(cycleId),
              },
            });
        if (activeCycle && activeCycle.id !== cycleId) {
          throw new BadRequestException(
            'Cửa hàng đã có chu kỳ đang hoạt động. Vui lòng dừng chu kỳ hiện tại trước.',
          );
        }
        await manager.update(WorkCycle, cycleId, {
          status: WorkCycleStatus.ACTIVE,
        });
      });
    } catch (error: any) {
      if (isOneActiveCycleViolation(error)) {
        throw new BadRequestException(
          'Cửa hàng đã có chu kỳ đang hoạt động. Vui lòng dừng chu kỳ hiện tại trước.',
        );
      }
      throw error;
    }

    return this.getWorkCycleById(cycleId, ownerAccountId);
  }

  // Xử lý chu kỳ hết hạn (gọi bởi cron job)
  async processExpiredCycles(this: StoresService) {
    const today = vnDateString();

    // Tìm các chu kỳ active đã hết hạn
    const expiredCycles = await this.workCycleRepository
      .createQueryBuilder('cycle')
      .where('cycle.status = :status', { status: WorkCycleStatus.ACTIVE })
      .andWhere('cycle.endDate IS NOT NULL')
      .andWhere('cycle.endDate < :today', { today })
      .getMany();

    for (const cycle of expiredCycles) {
      await this.dataSource.transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, cycle.storeId);
        await manager.update(
          WorkCycle,
          { id: cycle.id, status: WorkCycleStatus.ACTIVE },
          { status: WorkCycleStatus.EXPIRED },
        );
      });
    }

    // Xử lý các chu kỳ có lịch hẹn dừng
    const scheduledStopCycles = await this.workCycleRepository
      .createQueryBuilder('cycle')
      .where('cycle.status = :status', { status: WorkCycleStatus.ACTIVE })
      .andWhere('cycle.scheduledStopAt IS NOT NULL')
      .andWhere('cycle.scheduledStopAt <= :now', { now: new Date() })
      .getMany();

    let stoppedCount = 0;
    for (const cycle of scheduledStopCycles) {
      const stoppedAssignmentIds = await this.dataSource.transaction(
        async (manager) => {
          await lockStoreShiftAvailability(manager, cycle.storeId);
          const updateResult = await manager.update(
            WorkCycle,
            {
              id: cycle.id,
              status: WorkCycleStatus.ACTIVE,
              scheduledStopAt: Raw(
                (alias) =>
                  `${alias} IS NOT NULL AND ${alias} <= CURRENT_TIMESTAMP`,
              ),
            },
            {
              status: WorkCycleStatus.STOPPED,
              stoppedAt: new Date(),
            },
          );
          if (!updateResult.affected) return [] as string[];
          stoppedCount += 1;
          const assignments = await manager.find(ShiftAssignment, {
            where: {
              shiftSlot: { cycleId: cycle.id },
            },
            select: ['id'],
          });
          return assignments.map((assignment) => assignment.id);
        },
      );
      if (stoppedAssignmentIds.length) {
        try {
          await this.shiftReminderService.cancelAssignmentReminders(
            stoppedAssignmentIds,
          );
        } catch {
          this.logger.error(
            'Failed to cancel reminders for scheduled work cycle stop',
          );
        }
      }
    }

    return {
      expiredCount: expiredCycles.length,
      stoppedCount,
    };
  }

  /**
   * Daily cron (00:20 VN): copies each ACTIVE cycle's first-day slots onto
   * today and tomorrow (Vietnam calendar). A day that already has slots is
   * skipped, so running twice, or right after the old version (which only
   * ever created "today" because it used the UTC date), creates nothing twice
   * and leaves no day out. Days before the cycle's start or after its end are
   * never generated.
   */
  async generateDailySlotsForAllCycles(this: StoresService) {
    const today = vnDateString();
    const targetDates = [today, addDays(today, 1)];

    // Lấy tất cả chu kỳ ACTIVE (trừ INDEFINITE - sẽ xử lý riêng)
    const activeCycles = await this.workCycleRepository
      .createQueryBuilder('cycle')
      .leftJoinAndSelect('cycle.slots', 'slot')
      .where('cycle.status = :status', { status: WorkCycleStatus.ACTIVE })
      .andWhere('cycle.recurrenceRule IS NULL')
      .andWhere('cycle.cycleType != :indefinite', {
        indefinite: CycleType.INDEFINITE,
      })
      .andWhere('(cycle.endDate IS NULL OR cycle.endDate >= :today)', {
        today,
      })
      .getMany();

    let createdCount = 0;
    // Slots created by this run only, announced after generation.
    const createdSlots: GeneratedSlotSeatState[] = [];
    const nothing = () => ({
      slotCount: 0,
      assignmentIds: [] as string[],
      created: [] as GeneratedSlotSeatState[],
    });

    // Announce what was committed even when a later cycle throws: each
    // cycle commits on its own, so earlier slots exist. The error is still
    // rethrown (unchanged cron semantics); announcing never throws.
    try {
      for (const cycle of activeCycles) {
        for (const workDate of targetDates) {
          const cycleStart = String(cycle.startDate).slice(0, 10);
          const cycleEnd = cycle.endDate
            ? String(cycle.endDate).slice(0, 10)
            : null;
          if (workDate < cycleStart || (cycleEnd && workDate > cycleEnd))
            continue;
          const generated = await this.dataSource.transaction(
            async (manager) => {
              await lockStoreShiftAvailability(manager, cycle.storeId);
              const lockedCycle = await manager.findOne(WorkCycle, {
                where: { id: cycle.id, status: WorkCycleStatus.ACTIVE },
              });
              if (!lockedCycle) return nothing();
              const existingSlots = await manager.find(ShiftSlot, {
                where: { cycleId: cycle.id, workDate },
              });
              if (existingSlots.length) return nothing();
              // A deleted (hidden) shift is not copied to new days.
              const firstDaySlots = (
                (await manager.find(ShiftSlot, {
                  where: { cycleId: cycle.id, workDate: cycle.startDate },
                  relations: ['assignments', 'workShift'],
                })) ?? []
              ).filter((slot) => slot.workShift?.isActive !== false);
              if (!firstDaySlots.length) return nothing();
              const newSlots = firstDaySlots.map((slot) =>
                manager.create(ShiftSlot, {
                  cycleId: cycle.id,
                  workShiftId: slot.workShiftId,
                  workDate,
                  startTime: slot.startTime,
                  endTime: slot.endTime,
                  maxStaff: slot.maxStaff,
                  note: slot.note,
                  dayOfWeek: this.getDayOfWeek(workDate),
                }),
              );
              const savedSlots = await manager.save(ShiftSlot, newSlots);
              const newAssignments = firstDaySlots.flatMap(
                (templateSlot, index) =>
                  (templateSlot.assignments || [])
                    .filter(
                      (assignment) =>
                        assignment.status === ShiftAssignmentStatus.APPROVED,
                    )
                    .map((assignment) =>
                      manager.create(ShiftAssignment, {
                        shiftSlotId: savedSlots[index].id,
                        employeeId: assignment.employeeId,
                        status: ShiftAssignmentStatus.APPROVED,
                        note: 'Auto-assigned from cycle',
                      }),
                    ),
              );
              const savedAssignments = newAssignments.length
                ? await manager.save(ShiftAssignment, newAssignments)
                : [];
              return {
                slotCount: savedSlots.length,
                assignmentIds: savedAssignments.map(
                  (assignment) => assignment.id,
                ),
                created: savedSlots.map((slot, index) => {
                  const template = firstDaySlots[index];
                  return {
                    storeId: cycle.storeId,
                    workDate: slot.workDate,
                    startTime: slot.startTime ?? null,
                    endTime: slot.endTime ?? null,
                    maxStaff:
                      slot.maxStaff ??
                      template.workShift?.defaultMaxStaff ??
                      null,
                    shiftName: template.workShift?.shiftName ?? null,
                    templateStartTime: template.workShift?.startTime ?? null,
                    templateEndTime: template.workShift?.endTime ?? null,
                    holderProfileIds: newAssignments
                      .filter(
                        (assignment) => assignment.shiftSlotId === slot.id,
                      )
                      .map((assignment) => assignment.employeeId),
                  };
                }),
              };
            },
          );
          createdCount += generated.slotCount;
          createdSlots.push(...generated.created);
          for (const assignmentId of generated.assignmentIds) {
            this.scheduleReminderForAssignment(assignmentId).catch(() => {
              this.logger.error(
                'Failed to schedule automatic assignment reminder',
              );
            });
          }
        }
      }
    } finally {
      await this.announceGeneratedSlots(createdSlots, 'daily');
    }

    return { processedCycles: activeCycles.length, createdSlots: createdCount };
  }

  // Tạo slots cho chu kỳ INDEFINITE (gọi bởi cron job hàng ngày)
  async generateDailySlotsForIndefiniteCycles(this: StoresService) {
    const indefiniteCycles = await this.workCycleRepository.find({
      where: {
        cycleType: CycleType.INDEFINITE,
        status: WorkCycleStatus.ACTIVE,
      },
    });

    const unifiedSchedules = indefiniteCycles.filter(
      (cycle) => cycle.recurrenceRule && cycle.workShiftId,
    );
    let legacyCycles = indefiniteCycles.filter(
      (cycle) => !cycle.recurrenceRule || !cycle.workShiftId,
    );

    const today = getTodayDateString();
    const horizonDate = addDays(today, SHIFT_SCHEDULE_HORIZON_DAYS - 1);
    let createdCount = 0;
    // Slots created by this run only, announced after generation.
    const createdSlots: GeneratedSlotSeatState[] = [];

    // Announce what was committed even when a later cycle throws: each
    // cycle commits on its own, so earlier slots exist. The error is still
    // rethrown (unchanged cron semantics); announcing never throws.
    try {
      for (const cycle of unifiedSchedules) {
        const rule = cycle.recurrenceRule as ShiftRecurrenceRule;
        if (
          horizonDate < cycle.startDate ||
          rule.endType !== ShiftRecurrenceEndType.NEVER ||
          !matchesShiftRecurrence(horizonDate, cycle.startDate, rule)
        ) {
          continue;
        }

        const cycleSlots = await this.shiftSlotRepository.find({
          where: { cycleId: cycle.id },
          select: ['workShiftId'],
        });
        const shiftIds = [
          ...new Set([
            cycle.workShiftId as string,
            ...cycleSlots.map((slot) => slot.workShiftId).filter(Boolean),
          ]),
        ];
        for (const workShiftId of shiftIds) {
          const existing = await this.shiftSlotRepository.findOne({
            where: { cycleId: cycle.id, workShiftId, workDate: horizonDate },
          });
          if (existing) continue;
          const workShift = await this.workShiftRepository.findOne({
            where: { id: workShiftId, storeId: cycle.storeId, isActive: true },
          });
          if (!workShift) continue;
          await this.shiftSlotRepository.save(
            this.shiftSlotRepository.create({
              cycleId: cycle.id,
              workShiftId: workShift.id,
              workDate: horizonDate,
              startTime: workShift.startTime,
              endTime: workShift.endTime,
              maxStaff: workShift.defaultMaxStaff,
              note: workShift.note || null,
              dayOfWeek: getWeekDayForDate(horizonDate),
            }),
          );
          createdCount += 1;
          // A generated day carries no assignments: every seat is free.
          createdSlots.push({
            storeId: cycle.storeId,
            workDate: horizonDate,
            startTime: workShift.startTime ?? null,
            endTime: workShift.endTime ?? null,
            maxStaff: workShift.defaultMaxStaff ?? null,
            shiftName: workShift.shiftName ?? null,
            holderProfileIds: [],
          });
        }
      }

      const tomorrowStr = addDays(today, 1);

      // Bug 5.1 fix: Check if slots already exist for tomorrow before generating
      const existingTomorrowSlots = await this.shiftSlotRepository.find({
        where: { workDate: tomorrowStr },
      });

      if (existingTomorrowSlots.length > 0) {
        // Filter to only count INDEFINITE cycle slots
        const existingCycleIds = new Set(
          existingTomorrowSlots.map((s) => s.cycleId),
        );
        const indefiniteWithSlots = legacyCycles.filter((c) =>
          existingCycleIds.has(c.id),
        );

        // Remove cycles that already have slots for tomorrow
        legacyCycles = legacyCycles.filter((c) => !existingCycleIds.has(c.id));

        this.logger.debug(
          `Skipped ${indefiniteWithSlots.length} indefinite cycles - slots already exist for tomorrow`,
        );
      }

      for (const cycle of legacyCycles) {
        // Tạo slots cho ngày mai dựa trên template
        const generated = await this.generateSlotsFromTemplate(
          cycle.id,
          tomorrowStr,
          1,
        );
        for (const { slot, template } of generated ?? []) {
          createdSlots.push({
            storeId: cycle.storeId,
            workDate: slot.workDate,
            startTime: slot.startTime ?? null,
            endTime: slot.endTime ?? null,
            maxStaff:
              slot.maxStaff ?? template.workShift?.defaultMaxStaff ?? null,
            shiftName: template.workShift?.shiftName ?? null,
            templateStartTime: template.workShift?.startTime ?? null,
            templateEndTime: template.workShift?.endTime ?? null,
            holderProfileIds: [],
          });
        }
      }
    } finally {
      await this.announceGeneratedSlots(createdSlots, 'indefinite');
    }

    return {
      processedCount: indefiniteCycles.length,
      createdCount,
    };
  }

  // ==================== SHIFT SLOT MANAGEMENT ====================

  async createShiftSlots(
    this: StoresService,
    cycleId: string,
    slotsData: Partial<ShiftSlot>[],
    ownerAccountId?: string,
  ) {
    const cycle = await this.workCycleRepository.findOne({
      where: { id: cycleId },
      select: ['id', 'storeId'],
    });
    if (!cycle) throw new NotFoundException('Chu kỳ không tồn tại');
    if (ownerAccountId)
      await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);
    if (ownerAccountId) {
      await this.assertWorkShiftsBelongToStore(
        cycle.storeId,
        slotsData.map((slot) => slot.workShiftId || ''),
      );
    }
    const slots = slotsData.map((data) =>
      this.shiftSlotRepository.create({
        ...data,
        cycleId,
        dayOfWeek: data.workDate ? this.getDayOfWeek(data.workDate) : undefined,
      }),
    );
    return this.shiftSlotRepository.save(slots);
  }

  async getShiftSlots(
    this: StoresService,
    cycleId: string,
    date?: string,
    ownerAccountId?: string,
  ) {
    if (ownerAccountId) {
      const cycle = await this.workCycleRepository.findOne({
        where: { id: cycleId },
        select: ['id', 'storeId'],
      });
      if (!cycle) throw new NotFoundException('Chu kỳ không tồn tại');
      await this.assertOwnerStoreAccess(cycle.storeId, ownerAccountId);
    }
    const where: any = { cycleId };
    if (date) {
      where.workDate = date;
    }
    const slots = await this.shiftSlotRepository.find({
      where,
      relations: ['workShift', 'assignments', 'assignments.employee'],
      order: { workDate: 'ASC' },
    });

    return slots.map((slot) => {
      const result: any = {
        ...slot,
        currentCount: slot.assignments?.length || 0,
        isFull:
          slot.maxStaff !== null
            ? (slot.assignments?.length || 0) >= slot.maxStaff
            : false,
        // Ưu tiên slot-specific time, fallback sang workShift time
        effectiveStartTime: slot.startTime || slot.workShift?.startTime,
        effectiveEndTime: slot.endTime || slot.workShift?.endTime,
      };
      return result;
    });
  }

  async updateShiftSlot(
    this: StoresService,
    slotId: string,
    data: {
      startTime?: string;
      endTime?: string;
      maxStaff?: number;
      note?: string;
    },
    ownerAccountId?: string,
  ) {
    const slotContext = await this.shiftSlotRepository.findOne({
      where: { id: slotId },
      relations: ['cycle'],
    });
    if (!slotContext) throw new NotFoundException('Shift slot not found');
    const storeId = slotContext.cycle?.storeId;
    if (!storeId)
      throw new BadRequestException('Slot không thuộc chu kỳ hợp lệ');
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const updateData: Partial<ShiftSlot> = {};
    if (data.startTime !== undefined) updateData.startTime = data.startTime;
    if (data.endTime !== undefined) updateData.endTime = data.endTime;
    if (data.maxStaff !== undefined) updateData.maxStaff = data.maxStaff;
    if (data.note !== undefined) updateData.note = data.note;

    const seatsRaised = await this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const store = await manager.findOne(Store, {
        where: { id: storeId },
        select: ['id', 'ownerAccountId'],
      });
      if (
        !ownerAccountId ||
        !store ||
        store.ownerAccountId !== ownerAccountId
      ) {
        throw new ForbiddenException('Bạn không có quyền cập nhật slot này');
      }
      const lockedSlot = await manager.findOne(ShiftSlot, {
        where: { id: slotId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedSlot) throw new NotFoundException('Shift slot not found');
      // Giờ đang áp dụng: giờ riêng của slot, không có thì giờ của ca mẫu.
      const template =
        lockedSlot.startTime && lockedSlot.endTime
          ? null
          : await manager.findOne(WorkShift, {
              where: { id: lockedSlot.workShiftId },
            });
      // Ca đã kết thúc (giờ dự kiến hiện tại của khung đã qua) thì không sửa
      // được nữa — xét trên giờ / ngày CŨ, trước khi áp giờ mới.
      assertShiftNotEnded(
        lockedSlot.workDate,
        lockedSlot.startTime ?? template?.startTime ?? null,
        lockedSlot.endTime ?? template?.endTime ?? null,
      );
      const nextStart =
        data.startTime ?? lockedSlot.startTime ?? template?.startTime ?? null;
      const nextEnd =
        data.endTime ?? lockedSlot.endTime ?? template?.endTime ?? null;
      // So theo HH:mm: "22:00" và "22:00:00" là cùng một giờ.
      if (
        nextStart &&
        nextEnd &&
        String(nextStart).slice(0, 5) === String(nextEnd).slice(0, 5)
      ) {
        throw new BadRequestException(
          'Giờ bắt đầu và giờ kết thúc không được trùng nhau',
        );
      }
      // Đổi giờ một ca đã có người: giờ mới không được trùng ca khác của
      // chính những người đó (kể cả ca qua đêm ngày kề).
      if (
        (data.startTime !== undefined || data.endTime !== undefined) &&
        nextStart &&
        nextEnd &&
        lockedSlot.workDate
      ) {
        const seated = await manager.find(ShiftAssignment, {
          where: {
            shiftSlotId: slotId,
            status: Not(ShiftAssignmentStatus.CANCELLED),
          },
          select: ['id', 'employeeId'],
        });
        for (const assignment of seated) {
          await assertNoShiftTimeConflict(manager, {
            storeId,
            employeeId: assignment.employeeId,
            workDate: String(lockedSlot.workDate).slice(0, 10),
            startTime: nextStart,
            endTime: nextEnd,
            excludeSlotIds: [slotId],
            who: 'Một nhân viên trong ca',
          });
        }
      }
      await manager.update(ShiftSlot, slotId, updateData);
      if (data.maxStaff === undefined) return false;
      const next = Number(data.maxStaff) || 0;
      const previous = Number(lockedSlot.maxStaff) || 0;
      // 0/null is "unlimited" (a null override inherits the template, so a
      // change from null is treated as a possible raise; the announcement
      // re-checks the real free seats).
      return (
        lockedSlot.maxStaff === null ||
        next > previous ||
        (next === 0 && previous > 0)
      );
    });
    if (seatsRaised) {
      // More seats than before: others may now sign up (if it is not full).
      void this.announceFreeSeatsOfSlot(slotId, 'max_staff_raised').catch(
        () => undefined,
      );
    }
    if (data.startTime !== undefined) {
      const assignments = await this.shiftAssignmentRepository.find({
        where: {
          shiftSlotId: slotId,
          status: ShiftAssignmentStatus.APPROVED,
        },
        select: ['id'],
      });
      try {
        await this.shiftReminderService.scheduleAssignmentReminders(
          assignments.map((assignment) => assignment.id),
        );
      } catch {
        this.logger.error('Failed to reschedule shift slot reminders');
      }
    }
    return this.shiftSlotRepository.findOne({
      where: { id: slotId },
      relations: ['workShift', 'assignments', 'assignments.employee'],
    });
  }

  /**
   * Chủ đổi giờ — và/hoặc DỜI NGÀY — ca của MỘT nhân viên (Lịch làm → Chỉnh sửa
   * ca), rồi báo cho người đó. Giờ / ngày ca nằm ở khung ca (slot) dùng chung:
   * khung chỉ có người này thì sửa thẳng khung; còn người khác cùng khung thì
   * tách người này sang một khung mới (ngày mới, 1 chỗ) và bớt 1 chỗ ở khung cũ,
   * nên người còn lại giữ nguyên. Mọi nơi đọc giờ / ngày ca (chấm công, trễ /
   * sớm, lương, nhắc ca, lịch nhân viên) đều đọc từ khung nên không phải đổi gì.
   *
   * Hợp đồng cộng thêm (bản app cũ chỉ gửi giờ nên chạy y như trước):
   *  - `workDate` (tuỳ chọn): dời ca sang ngày đó. Bỏ trống = giữ ngày cũ.
   *  - `note` (tuỳ chọn): ghi chú khung ca; chuỗi rỗng = xoá.
   *
   * Chỉ cho ca đã duyệt, chưa chấm công (đã chấm thì giờ đã tính trễ / lương).
   * Không dời về ngày đã qua. Trùng giờ ca khác / nghỉ đã duyệt (ngày đích) → 409.
   * Nếu ngày đích nằm NGOÀI phạm vi [startDate, endDate] của chu kỳ hiện tại thì
   * khung chuyển sang một chu kỳ một-ngày mới (R4) để không rơi khỏi mọi bộ đọc
   * lọc theo phạm vi chu kỳ và không bị cron hết-hạn / sinh-ca đụng tới.
   */
  async updateAssignmentTime(
    this: StoresService,
    assignmentId: string,
    data: {
      startTime: string;
      endTime: string;
      workDate?: string;
      note?: string;
    },
    ownerAccountId?: string,
  ) {
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    if (data.startTime === data.endTime) {
      throw new BadRequestException(
        'Giờ bắt đầu và giờ kết thúc không được trùng nhau',
      );
    }
    const context = await this.shiftAssignmentRepository.findOne({
      where: { id: assignmentId },
      relations: ['shiftSlot', 'shiftSlot.cycle'],
    });
    const storeId = context?.shiftSlot?.cycle?.storeId;
    if (!context || !storeId) {
      throw new NotFoundException('Không tìm thấy ca của nhân viên');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);

    const noteProvided = data.note !== undefined;
    // undefined = giữ ghi chú cũ; chuỗi rỗng (sau trim) = xoá.
    const nextNote = noteProvided
      ? String(data.note).trim() || null
      : undefined;

    const result = await this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const assignment = await manager.findOne(ShiftAssignment, {
        where: { id: assignmentId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!assignment) {
        throw new NotFoundException('Không tìm thấy ca của nhân viên');
      }
      // Đã chấm công vào (đang làm): chỉ được đổi giờ kết thúc, xem
      // changeCheckedInEnd. Đã chấm công ra thì không đổi gì nữa.
      const checkedIn = !!assignment.checkInTime;
      if (checkedIn) {
        if (
          assignment.checkOutTime ||
          assignment.status !== ShiftAssignmentStatus.CONFIRMED
        ) {
          throw new ConflictException({
            code: 'ASSIGNMENT_NOT_EDITABLE',
            message: 'Đã chấm công ra, không đổi giờ ca được nữa',
          });
        }
        // Giờ kết thúc đang thuộc đơn về sớm đã duyệt.
        if (assignment.earlyRequestId) {
          throw new ConflictException({
            code: 'ASSIGNMENT_HAS_TIME_REQUEST',
            message:
              'Ca này có đơn về sớm đã duyệt. Huỷ đơn trước khi đổi giờ kết thúc.',
          });
        }
      }
      // Chỉ ca đã duyệt, chưa chấm công: ca đang chờ duyệt mà bị tách khung rồi
      // bị từ chối sẽ để lại một khung riêng trống chỗ.
      if (!checkedIn && assignment.status !== ShiftAssignmentStatus.APPROVED) {
        throw new ConflictException({
          code: 'ASSIGNMENT_NOT_EDITABLE',
          message:
            'Chỉ đổi giờ được ca đã duyệt và chưa chấm công',
        });
      }
      // Đơn đi trễ / về sớm đã duyệt lưu giờ hiệu lực tuyệt đối theo khung cũ:
      // đổi giờ khung thì trễ / sớm và giờ kết thúc ca sẽ tính sai.
      if (!checkedIn && (assignment.adjustedStartAt || assignment.adjustedEndAt)) {
        throw new ConflictException({
          code: 'ASSIGNMENT_HAS_TIME_REQUEST',
          message:
            'Ca này có đơn đi trễ / về sớm đã duyệt. Huỷ đơn trước khi đổi giờ ca.',
        });
      }
      const slot = await manager.findOne(ShiftSlot, {
        where: { id: assignment.shiftSlotId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!slot) throw new NotFoundException('Không tìm thấy khung ca');
      const oldWorkDate = String(slot.workDate).slice(0, 10);
      // Ca đã kết thúc thì không đổi giờ / dời ngày được. Khung có thể dùng giờ
      // của ca mẫu (startTime/endTime null) nên phải nạp mẫu để xét đúng (R1);
      // xét trên giờ / ngày HIỆN TẠI của khung.
      const endedTemplate =
        slot.startTime && slot.endTime
          ? null
          : await manager.findOne(WorkShift, {
              where: { id: slot.workShiftId },
            });
      // Người đang làm: "đã kết thúc" xét theo giờ kết thúc riêng của họ (đã
      // kéo dài thì còn sửa được tới giờ mới) — xem changeCheckedInEnd.
      if (checkedIn) {
        return this.changeCheckedInEnd(manager, {
          storeId,
          assignment,
          slot,
          workDate: oldWorkDate,
          slotStart: slot.startTime ?? endedTemplate?.startTime ?? null,
          slotEnd: slot.endTime ?? endedTemplate?.endTime ?? null,
          data,
          note: noteProvided ? nextNote : undefined,
        });
      }
      assertShiftNotEnded(
        oldWorkDate,
        slot.startTime ?? endedTemplate?.startTime ?? null,
        slot.endTime ?? endedTemplate?.endTime ?? null,
      );
      const targetDate = data.workDate ? data.workDate : oldWorkDate;
      // Dời về ngày đã qua = chấm công ngược quá khứ: không cho. Chỉ xét khi
      // ngày thật sự đổi: bản app cũ chỉ gửi giờ, đổi giờ một ca cũ vẫn chạy
      // như trước.
      if (targetDate !== oldWorkDate && targetDate < getTodayDateString()) {
        throw new BadRequestException('Không chuyển ca về ngày đã qua');
      }
      const targetDow = getWeekDayForDate(targetDate);

      const conflicts = await this.findEmployeeShiftConflicts(
        manager,
        storeId,
        assignment.employeeId,
        [targetDate],
        data.startTime,
        data.endTime,
        assignment.id,
      );
      if (conflicts.length) {
        throw new ConflictException({
          code: 'ASSIGNMENT_TIME_CONFLICT',
          message:
            conflicts[0].reason === 'LEAVE'
              ? 'Nhân viên có lịch nghỉ đã duyệt trùng khung giờ này'
              : 'Nhân viên đã có ca khác trùng khung giờ này',
          conflicts,
        });
      }

      // R4: ngày đích ngoài phạm vi chu kỳ → chuyển khung sang một chu kỳ
      // một-ngày mới (ACTIVE, recurrence_rule khác null). Trong phạm vi → giữ.
      let targetCycleId = slot.cycleId;
      if (targetDate !== oldWorkDate) {
        const cycle = await manager.findOne(WorkCycle, {
          where: { id: slot.cycleId },
        });
        if (!cycle) throw new NotFoundException('Không tìm thấy chu kỳ ca');
        // Chu kỳ do cron sinh ca quản lý thì không đổi ngày được: dời khung đi
        // sẽ bị generateDailySlotsForAllCycles (chu kỳ recurrence_rule IS NULL)
        // tạo lại khung trên ngày CŨ, còn chu kỳ INDEFINITE do
        // generateDailySlotsForIndefiniteCycles sinh tiếp theo mẫu. Chỉ chặn đổi
        // NGÀY; đổi giờ tại chỗ vẫn cho.
        if (
          cycle.recurrenceRule === null ||
          cycle.cycleType === CycleType.INDEFINITE
        ) {
          throw new ConflictException({
            code: 'ASSIGNMENT_DATE_LOCKED',
            message:
              'Ca thuộc lịch lặp tự động nên không đổi ngày được. Hãy xoá ca này rồi tạo ca mới vào ngày khác.',
          });
        }
        const start = String(cycle.startDate).slice(0, 10);
        const end = cycle.endDate ? String(cycle.endDate).slice(0, 10) : null;
        const outsideRange =
          targetDate < start || (end !== null && targetDate > end);
        if (outsideRange) {
          const fields = singleDayCycleFields(targetDate);
          const newCycle = await manager.save(
            WorkCycle,
            manager.create(WorkCycle, {
              storeId,
              name: cycle?.name ?? 'Ca dời ngày',
              cycleType: fields.cycleType,
              startDate: fields.startDate,
              endDate: fields.endDate,
              status: WorkCycleStatus.ACTIVE,
              workShiftId: slot.workShiftId,
              recurrenceRule: fields.recurrenceRule,
            }),
          );
          targetCycleId = newCycle.id;
        }
      }

      const others = await manager.count(ShiftAssignment, {
        where: {
          shiftSlotId: slot.id,
          id: Not(assignment.id),
          status: Not(ShiftAssignmentStatus.CANCELLED),
        },
      });
      // Sửa thẳng khung chỉ khi khung đúng một chỗ: khung còn chỗ trống thì
      // người đăng ký sau sẽ nhận luôn giờ / ngày mới của riêng người này.
      if (others === 0 && Number(slot.maxStaff) === 1) {
        await manager.update(ShiftSlot, slot.id, {
          workDate: targetDate,
          dayOfWeek: targetDow,
          startTime: data.startTime,
          endTime: data.endTime,
          ...(noteProvided ? { note: nextNote } : {}),
          ...(targetCycleId !== slot.cycleId ? { cycleId: targetCycleId } : {}),
        });
        return {
          slotId: slot.id,
          split: false,
          workDate: targetDate,
          note: noteProvided ? nextNote : (slot.note ?? null),
          endOnly: false,
        };
      }

      const created = await manager.save(
        ShiftSlot,
        manager.create(ShiftSlot, {
          cycleId: targetCycleId,
          workShiftId: slot.workShiftId,
          workDate: targetDate,
          startTime: data.startTime,
          endTime: data.endTime,
          maxStaff: 1,
          // Khung tách: ghi chú mới nếu có, không thì theo khung cũ.
          note: noteProvided ? nextNote : slot.note,
          location: slot.location,
          dayOfWeek: targetDow,
        }),
      );
      await manager.update(ShiftAssignment, assignment.id, {
        shiftSlotId: created.id,
      });
      // Khung cũ giữ đủ chỗ cho người còn lại, không mở thêm chỗ trống (0 / null
      // là không giới hạn nên để nguyên).
      const previousMax = Number(slot.maxStaff) || 0;
      if (previousMax > 0) {
        await manager.update(ShiftSlot, slot.id, {
          maxStaff: Math.max(previousMax - 1, others, 1),
        });
      }
      return {
        slotId: created.id,
        split: true,
        workDate: targetDate,
        note: noteProvided ? nextNote : (slot.note ?? null),
        endOnly: false,
      };
    });

    // Ca đang làm đã qua giờ vào: không còn nhắc vào ca để xếp lại; nhắc /
    // tự kết thúc ca do controller dời theo giờ mới (applyAdjustedEnd).
    if (!result.endOnly) {
      try {
        await this.shiftReminderService.scheduleAssignmentReminders([assignmentId]);
      } catch {
        this.logger.error('Failed to reschedule reminders after a time change');
      }
    }
    // notifyEmployeesOfNewShifts đọc lại khung đã cập nhật nên nội dung
    // 'time_changed' nêu đúng ngày mới khi ngày đổi (builder dùng workDate).
    void this.notifyEmployeesOfNewShifts([assignmentId], 'time_changed').catch(
      () => undefined,
    );
    return {
      assignmentId,
      slotId: result.slotId,
      split: result.split,
      startTime: data.startTime,
      endTime: data.endTime,
      workDate: result.workDate,
      note: result.note,
      // Chỉ đổi giờ kết thúc của ca đang làm (đã chấm công vào).
      endOnly: !!result.endOnly,
      // Ca đã vào và giờ bắt đầu đổi: controller tính lại phiếu lương.
      startChanged: 'startChanged' in result ? !!result.startChanged : false,
    };
  }

  /**
   * Ca đã chấm công vào, chưa chấm công ra: chủ chỉ được đổi GIỜ KẾT THÚC.
   * Giờ mới lưu riêng trên lượt phân ca (adjustedEndAt — cùng chỗ đơn về sớm
   * đã duyệt dùng), KHÔNG sửa / tách khung: khung còn người khác, và đơn "bổ
   * sung công" / tăng ca gắn theo khung + nhân viên — tách ca người đang làm
   * sang khung mới sẽ làm lệch các đơn đó. Mọi nơi tính giờ (tự kết thúc ca,
   * giờ công khi chấm công ra, lương, tăng ca) đọc effectiveWindowOf nên theo
   * giờ mới; lịch nhắc / tự kết thúc ca tạo lúc chấm công vào được controller
   * dời bằng ShiftEndWorkflowService.applyAdjustedEnd.
   */
  async changeCheckedInEnd(
    this: StoresService,
    manager: EntityManager,
    p: {
      storeId: string;
      assignment: ShiftAssignment;
      slot: ShiftSlot;
      workDate: string;
      slotStart: string | null;
      slotEnd: string | null;
      data: { startTime: string; endTime: string; workDate?: string };
      /** undefined = giữ ghi chú khung; null = xoá. */
      note?: string | null;
    },
  ) {
    const onlyEnd = (message: string) =>
      new ConflictException({ code: 'ASSIGNMENT_CHECKED_IN', message });
    if (p.data.workDate && p.data.workDate !== p.workDate) {
      throw onlyEnd('Đã chấm công vào: chỉ đổi được giờ kết thúc');
    }
    const window = effectiveWindowOf({
      adjustedStartAt: p.assignment.adjustedStartAt,
      adjustedEndAt: p.assignment.adjustedEndAt,
      shiftSlot: { workDate: p.workDate, startTime: p.slotStart, endTime: p.slotEnd },
    });
    // Giờ bắt đầu gửi lên khác giờ đang có (của khung, hoặc giờ vào đã duyệt
    // đi trễ) = chủ sửa giờ vào cho riêng người này: ghi adjustedStartAt (không
    // đổi khung, khung có thể còn người khác), rồi tính lại phút trễ / trạng
    // thái theo giờ mới và phiếu lương (controller) để thưởng / phạt theo kịp.
    const clock = (value: string | null | undefined) => String(value ?? '').slice(0, 5);
    // So với giờ bắt đầu ĐANG ÁP DỤNG cho người này (app chủ — cả bản cũ — gửi
    // effectiveStartTime khi ca đã vào). Không coi "giờ của khung" là không đổi:
    // làm vậy thì chủ không đưa giờ vào riêng (vd. 12:10) về lại giờ khung 12:00.
    // Ngoại lệ an toàn: ca có đơn đi trễ mà app gửi đúng giờ khung = bản app rất
    // cũ chỉ sửa giờ kết thúc, không phải ý đổi giờ vào.
    const sentStart = clock(p.data.startTime);
    const effectiveStart = window.start ? vnClockHHmm(window.start) : clock(p.slotStart);
    const legacySlotEcho = !!p.assignment.lateRequestId && sentStart === clock(p.slotStart);
    const startChanged = sentStart !== effectiveStart && !legacySlotEcho;
    if (startChanged && p.assignment.lateRequestId) {
      // Đơn đi trễ đã duyệt giữ giờ bắt đầu riêng của nó: sửa đè sẽ lệch đơn.
      throw new ConflictException({
        code: 'ASSIGNMENT_HAS_LATE_REQUEST',
        message: 'Ca đã có đơn đi trễ được duyệt, không đổi giờ bắt đầu được.',
      });
    }
    const startClock = startChanged ? p.data.startTime : p.slotStart;
    const newStart = startChanged
      ? resolveShiftBoundaries(p.workDate, p.data.startTime, p.data.endTime).start
      : window.start;
    if (startChanged && !newStart) {
      throw new BadRequestException('Giờ bắt đầu không hợp lệ');
    }
    const nowMs = Date.now();
    // Hết giờ kết thúc ĐANG ÁP DỤNG cho người này thì thôi (như ca đã qua). Ca đã
    // kéo dài giữa chừng còn sửa được tới giờ mới; kéo dài sau khi giờ của khung
    // đã qua (chưa đổi lần nào) thì đi đơn tăng ca như trước.
    if (window.end && window.end.getTime() <= nowMs) {
      throw new ConflictException({
        code: 'SHIFT_ALREADY_ENDED',
        message: 'Ca đã kết thúc, không thể chỉnh sửa',
      });
    }
    // Giờ kết thúc mới (qua đêm nếu nhỏ hơn giờ bắt đầu đang áp dụng).
    const { end: newEnd } = resolveShiftBoundaries(
      p.workDate,
      startClock,
      p.data.endTime,
    );
    if (!newEnd) throw new BadRequestException('Giờ kết thúc không hợp lệ');
    if (
      newEnd.getTime() <= nowMs ||
      (newStart && newEnd.getTime() <= newStart.getTime())
    ) {
      throw new BadRequestException(
        'Giờ kết thúc phải sau thời điểm hiện tại',
      );
    }
    // Giờ nhỏ hơn giờ bắt đầu khung được hiểu là sang hôm sau: gõ nhầm 07:00 cho
    // ca 08:00–17:00 thành ca 23 giờ. Ca làm không dài quá 16 giờ.
    if (
      newStart &&
      newEnd.getTime() - newStart.getTime() > MAX_CHECKED_IN_SHIFT_MS
    ) {
      throw new BadRequestException('Ca làm không được dài quá 16 giờ');
    }
    // Đơn tăng ca đang chờ / đã duyệt giữ giờ kết thúc riêng của nó (luồng
    // kết thúc ca chuyển sang trạng thái tăng ca): đổi giờ lúc này sẽ lệch.
    const overtime = await manager.count(BonusWorkRequest, {
      where: {
        shiftAssignmentId: p.assignment.id,
        status: In([
          BonusWorkRequestStatus.PENDING,
          BonusWorkRequestStatus.APPROVED,
        ]),
      },
    });
    if (overtime > 0) {
      throw new ConflictException({
        code: 'ASSIGNMENT_HAS_OVERTIME',
        message:
          'Ca đang có đơn tăng ca, không đổi giờ kết thúc được.',
      });
    }
    const conflicts = await this.findEmployeeShiftConflicts(
      manager,
      p.storeId,
      p.assignment.employeeId,
      [p.workDate],
      clock(startClock),
      p.data.endTime,
      p.assignment.id,
    );
    if (conflicts.length) {
      throw new ConflictException({
        code: 'ASSIGNMENT_TIME_CONFLICT',
        message:
          conflicts[0].reason === 'LEAVE'
            ? 'Nhân viên có lịch nghỉ đã duyệt trùng khung giờ này'
            : 'Nhân viên đã có ca khác trùng khung giờ này',
        conflicts,
      });
    }
    // Luôn ghi (kể cả khi trùng giờ kết thúc của khung) để applyAdjustedEnd
    // dời lịch kết thúc ca về đúng giờ này.
    const updates: Partial<ShiftAssignment> = { adjustedEndAt: newEnd };
    if (startChanged && newStart) {
      updates.adjustedStartAt = newStart;
      // Phút trễ theo giờ bắt đầu mới, cùng phép tính lúc chấm công vào (có
      // trừ mức cho phép); trạng thái theo đó — quên chấm ra thì giữ nguyên.
      const checkIn = p.assignment.checkInTime ? new Date(p.assignment.checkInTime) : null;
      if (checkIn) {
        const setting = await manager
          .getRepository(StoreTimekeepingSetting)
          .findOne({ where: { storeId: p.storeId } });
        const rules = resolveAttendanceRules(setting);
        const late = applyGrace(calculateLateMinutes(newStart, checkIn), rules, 'late');
        updates.lateMinutes = late;
        if (p.assignment.attendanceStatus !== AttendanceStatus.FORGOT_CHECKOUT) {
          updates.attendanceStatus = late > 0 ? AttendanceStatus.LATE : AttendanceStatus.ON_TIME;
        }
      }
    }
    await manager.update(ShiftAssignment, p.assignment.id, updates);
    // Ghi chú đi kèm (ghi chú là của khung, như "Chỉnh sửa ca" vẫn lưu).
    if (p.note !== undefined) {
      await manager.update(ShiftSlot, p.slot.id, { note: p.note });
    }
    return {
      slotId: p.slot.id,
      split: false,
      workDate: p.workDate,
      note: p.note !== undefined ? p.note : (p.slot.note ?? null),
      endOnly: true,
      // Additive: giờ bắt đầu đã đổi → controller tính lại phiếu lương.
      startChanged,
    };
  }

  async deleteShiftSlot(
    this: StoresService,
    slotId: string,
    ownerAccountId?: string,
  ) {
    const slotContext = await this.shiftSlotRepository.findOne({
      where: { id: slotId },
      relations: ['cycle'],
    });
    if (!slotContext) throw new NotFoundException('Shift slot not found');
    const storeId = slotContext.cycle?.storeId;
    if (!storeId)
      throw new BadRequestException('Slot không thuộc chu kỳ hợp lệ');
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    await this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const store = await manager.findOne(Store, {
        where: { id: storeId },
        select: ['id', 'ownerAccountId'],
      });
      if (
        !ownerAccountId ||
        !store ||
        store.ownerAccountId !== ownerAccountId
      ) {
        throw new ForbiddenException('Bạn không có quyền xóa slot này');
      }
      // Ca đã kết thúc thì không xoá qua đường quản lý ca. Chỉ chặn ở đây, không
      // chặn removeShiftSlotsWithin (cron hết hạn / nghỉ việc vẫn gọi trực
      // tiếp). Không tìm thấy slot thì giữ nguyên hành vi cũ (xoá no-op).
      const slot = await manager.findOne(ShiftSlot, {
        where: { id: slotId },
        relations: ['workShift'],
      });
      if (slot) {
        assertShiftNotEnded(
          slot.workDate,
          slot.startTime ?? slot.workShift?.startTime ?? null,
          slot.endTime ?? slot.workShift?.endTime ?? null,
        );
      }
      await this.removeShiftSlotsWithin(manager, [slotId]);
    });
    return { message: 'Shift slot deleted successfully' };
  }

  /**
   * Removes shift slots inside the caller's transaction (store availability
   * lock held). Their assignments and dependent rows go with them through
   * the ON DELETE CASCADE foreign keys.
   */
  async removeShiftSlotsWithin(
    this: StoresService,
    manager: EntityManager,
    slotIds: string[],
  ): Promise<void> {
    if (!slotIds.length) return;
    await manager.delete(
      ShiftSlot,
      slotIds.length === 1 ? slotIds[0] : slotIds,
    );
  }

  // ==================== STORE SHIFT SLOTS (for staff app calendar) ====================

  /**
   * Lấy tất cả shift slots của cửa hàng (bao gồm workShift info + assignments)
   * Dùng cho staff app hiển thị lịch ca cửa hàng
   */
  async getStoreShiftSlots(
    this: StoresService,
    storeId: string,
    startDate?: string,
    endDate?: string,
    employeeProfileId?: string,
    accountId?: string,
  ) {
    // The route is authenticated, but store IDs and employee profile IDs are
    // client-controlled. Resolve both against the caller's store membership
    // before returning schedules or salary data.
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'ownerAccountId'],
    });
    if (accountId) {
      if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
      const isOwner = store.ownerAccountId === accountId;
      // Read access: any employed member (probation and on-leave included),
      // the same rule as the store guards.
      const activeEmployee = isOwner
        ? null
        : await this.profileRepository.findOne({
            where: {
              storeId,
              accountId,
              employmentStatus: In([...EMPLOYED_STATUSES]),
            },
            select: ['id'],
          });
      if (!isOwner && !activeEmployee) {
        throw new ForbiddenException(
          'Bạn không có quyền truy cập cửa hàng này',
        );
      }
      if (employeeProfileId) {
        const requestedEmployee = await this.profileRepository.findOne({
          where: {
            id: employeeProfileId,
            storeId,
            employmentStatus: In([...EMPLOYED_STATUSES]),
          },
          select: ['id', 'accountId'],
        });
        if (!requestedEmployee) {
          throw new NotFoundException('Không tìm thấy nhân viên');
        }
        if (!isOwner && requestedEmployee.accountId !== accountId) {
          throw new ForbiddenException(
            'Bạn chỉ có thể xem lương của chính mình',
          );
        }
      }
    }

    if (startDate || endDate) {
      this.validateShiftSlotDateRange(startDate, endDate);
    }
    const qb = this.shiftSlotRepository
      .createQueryBuilder('slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .leftJoinAndSelect('slot.assignments', 'assignment')
      .leftJoinAndSelect('assignment.employee', 'employee')
      .leftJoinAndSelect('employee.account', 'account')
      .leftJoin('slot.cycle', 'cycle')
      .where('cycle.storeId = :storeId', { storeId })
      .andWhere('cycle.status IN (:...cycleStatuses)', {
        cycleStatuses: [WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED],
      })
      .orderBy('slot.workDate', 'ASC')
      .addOrderBy('workShift.startTime', 'ASC');

    if (startDate) {
      qb.andWhere('slot.workDate >= :startDate', { startDate });
    }
    if (endDate) {
      qb.andWhere('slot.workDate <= :endDate', { endDate });
    }

    // Keep the legacy array response while bounding this compatibility
    // endpoint. The owner calendar uses the paginated aggregation endpoint.
    const boundedQb =
      typeof (qb as any).take === 'function' ? qb.take(5000) : qb;
    const slots = await boundedQb.getMany();

    // If an employee is given, resolve their active contract once so each slot
    // can carry an estimated salary (for the "Đăng ký ca làm" cards).
    let activeContract: EmployeeContract | null = null;
    if (employeeProfileId) {
      activeContract = await this.contractRepository.findOne({
        where: { employeeProfileId, isActive: true },
        order: { createdAt: 'DESC' },
      });
    }

    // MONTH contracts show the same day rate the checkout stores: the monthly
    // salary over the store's standard working days of the slot's month.
    // Days off are loaded once; the count is memoized per month.
    const daysOff = activeContract?.salaryAmount
      ? (
          await this.shiftConfigRepository.findOne({
            where: { storeId },
            select: ['id', 'daysOff'],
          })
        )?.daysOff
      : undefined;
    const workingDaysByMonth = new Map<string, number>();
    const workingDaysFor = (workDate: string): number | undefined => {
      const month = vnMonthOfDateString(workDate);
      if (!month) return undefined;
      let days = workingDaysByMonth.get(month.key);
      if (days === undefined) {
        days = countWorkingDaysInMonth(month.year, month.monthIndex, daysOff);
        workingDaysByMonth.set(month.key, days);
      }
      return days;
    };

    const wagePricing =
      activeContract && employeeProfileId
        ? await this.loadWagePricing(
            storeId,
            employeeProfileId,
            activeContract.paymentType,
          ).catch(() => null)
        : null;

    // Estimated salary for a single slot from contract rate + slot duration.
    const slotSalary = (slot: ShiftSlot): number => {
      if (!activeContract || !activeContract.salaryAmount) return 0;
      const startTime =
        slot.startTime || slot.workShift?.startTime || '00:00:00';
      const endTime = slot.endTime || slot.workShift?.endTime || '00:00:00';
      const start = new Date(`1970-01-01T${startTime}Z`).getTime();
      let end = new Date(`1970-01-01T${endTime}Z`).getTime();
      if (end < start) end += 24 * 60 * 60 * 1000;
      const durationHours = (end - start) / 3600000;
      // Đơn giá theo ca / vị trí / khung giờ: ca tối có thể khác ca sáng.
      const window = effectiveWindowOf({ shiftSlot: slot });
      const base = wagePricing
        ? wageRateForShift({
            rules: wagePricing.rules,
            unit: wagePricing.unit,
            fallbackRate: Number(activeContract.salaryAmount),
            shift: {
              workShiftId: slot.workShiftId ?? null,
              roleId: wagePricing.roleId,
              from: window.start,
              to: window.end,
            },
          })
        : Number(activeContract.salaryAmount);

      // Shared with the payroll path so the quoted estimate and the amount
      // actually persisted at check-out can never diverge again. `?? 0`
      // preserves this path's original behaviour for an unknown payment type.
      return (
        calculateShiftEarnings({
          paymentType: activeContract.paymentType,
          baseSalary: base,
          hours: durationHours,
          referenceDate: vnMiddayInstant(String(slot.workDate)),
          workingDaysInMonth: workingDaysFor(String(slot.workDate)),
        }) ?? 0
      );
    };

    return slots.map((slot) => {
      // `maxStaff` is the legacy per-slot override. A null override inherits
      // the shift template default; null after inheritance means unlimited.
      const configuredMaxStaff =
        slot.maxStaff ?? slot.workShift?.defaultMaxStaff ?? null;
      const effectiveMaxStaff =
        configuredMaxStaff !== null && configuredMaxStaff > 0
          ? configuredMaxStaff
          : null;
      const activeCount =
        slot.assignments?.filter(
          (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
        ).length || 0;

      return {
        id: slot.id,
        workDate: slot.workDate,
        maxStaff: slot.maxStaff,
        effectiveMaxStaff,
        cycleId: slot.cycleId,
        estimatedSalary: employeeProfileId ? slotSalary(slot) : 0,
        workShift: slot.workShift
          ? {
              id: slot.workShift.id,
              shiftName: slot.workShift.shiftName,
              startTime: slot.workShift.startTime,
              endTime: slot.workShift.endTime,
              colorCode: (slot.workShift as any).colorCode || null,
            }
          : null,
        assignments: (slot.assignments || [])
          .filter((a) => a.status !== ShiftAssignmentStatus.CANCELLED)
          .map((a) => ({
            id: a.id,
            employeeId: a.employeeId,
            status: a.status,
            employee: a.employee
              ? {
                  id: a.employee.id,
                  fullName: a.employee.account?.fullName || null,
                  avatarUrl: a.employee.account?.avatar || null,
                  account: {
                    fullName: a.employee.account?.fullName || null,
                    avatarUrl: a.employee.account?.avatar || null,
                  },
                }
              : null,
          })),
        currentCount: activeCount,
        isFull:
          effectiveMaxStaff !== null && effectiveMaxStaff > 0
            ? activeCount >= effectiveMaxStaff
            : false,
      };
    });
  }

  /**
   * Per-employee estimated salary for a set of PROPOSED (not yet persisted)
   * shifts, so the owner "Tạo ca làm việc" screen can show a live amount pill
   * before creating anything.
   *
   * Every amount is computed with EXACTLY the building blocks
   * `getStoreShiftSlots`' `slotSalary` uses for `estimatedSalary` — active
   * contract (isActive, newest), `loadWagePricing` + `wageRateForShift`
   * (workShiftId null, the employee's role), overnight-aware duration,
   * `calculateShiftEarnings(...) ?? 0`, and the store's working-days divisor for
   * MONTH pay — so for a single shift the quote matches the staff "Đăng ký ca"
   * estimate. The one intended difference is the MONTH rule below (2nd+ shift
   * of a day = 0, as payroll pays it), which `getStoreShiftSlots` does not apply.
   *
   * MONTH rule (R-N1, matches payroll): a monthly salary is paid per distinct
   * day worked, so per employee the first shift of each date counts as a worked
   * day and the 2nd+ shift that date earns 0. `getStoreShiftSlots` does not pass
   * `countsAsWorkedDay`, so this is the one place the rule is applied.
   *
   * Scoping: owner-only; employees that are not shift-eligible members of this
   * store resolve to amount 0 and nothing about them is disclosed.
   */
  async estimateShiftSalaries(
    this: StoresService,
    storeId: string,
    ownerAccountId: string,
    shifts: Array<{
      clientId: string;
      date: string;
      startTime: string;
      endTime: string;
      employeeIds: string[];
    }>,
  ) {
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);

    // Bound total work: employees × shifts across the whole request.
    const totalPairs = shifts.reduce(
      (sum, shift) => sum + (shift.employeeIds?.length ?? 0),
      0,
    );
    if (totalPairs > 2000) {
      throw new BadRequestException(
        'Yêu cầu quá lớn: tổng số (nhân viên × ca) không được vượt quá 2000.',
      );
    }

    // Resolve referenced employees against THIS store and shift eligibility.
    // Ids outside the store are simply absent from `inStore` → amount 0, and
    // nothing (name, contract, membership) about them leaves the method.
    const referencedIds = [
      ...new Set(shifts.flatMap((shift) => shift.employeeIds ?? [])),
    ];
    const employees = referencedIds.length
      ? await this.profileRepository.find({
          where: {
            id: In(referencedIds),
            storeId,
            employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
          },
          select: ['id'],
        })
      : [];
    const inStore = new Set(employees.map((employee) => employee.id));

    // Active contract + wage pricing per in-store employee, once each.
    const contractByEmployee = new Map<string, EmployeeContract | null>();
    const pricingByEmployee = new Map<
      string,
      Awaited<ReturnType<StoresService['loadWagePricing']>>
    >();
    // One query for every in-store employee's active contracts; the newest per
    // employee wins (same rule as the per-employee findOne elsewhere).
    const activeContracts = employees.length
      ? await this.contractRepository.find({
          where: {
            employeeProfileId: In(employees.map((employee) => employee.id)),
            isActive: true,
          },
          order: { createdAt: 'DESC' },
        })
      : [];
    const newestContract = new Map<string, EmployeeContract>();
    for (const contract of activeContracts) {
      if (!newestContract.has(contract.employeeProfileId)) {
        newestContract.set(contract.employeeProfileId, contract);
      }
    }
    for (const employee of employees) {
      const contract = newestContract.get(employee.id) ?? null;
      contractByEmployee.set(employee.id, contract);
      const pricing =
        contract?.salaryAmount != null && Number(contract.salaryAmount) > 0
          ? await this.loadWagePricing(
              storeId,
              employee.id,
              contract.paymentType,
            ).catch(() => null)
          : null;
      pricingByEmployee.set(employee.id, pricing);
    }

    // Working-days divisor from the store's shift-config days off (MONTH pay),
    // loaded once and memoized per Vietnam month — same as `getStoreShiftSlots`.
    const anySalaried = [...contractByEmployee.values()].some(
      (contract) =>
        contract?.salaryAmount != null && Number(contract.salaryAmount) > 0,
    );
    const daysOff = anySalaried
      ? (
          await this.shiftConfigRepository.findOne({
            where: { storeId },
            select: ['id', 'daysOff'],
          })
        )?.daysOff
      : undefined;
    const workingDaysByMonth = new Map<string, number>();
    const workingDaysFor = (workDate: string): number | undefined => {
      const month = vnMonthOfDateString(workDate);
      if (!month) return undefined;
      let days = workingDaysByMonth.get(month.key);
      if (days === undefined) {
        days = countWorkingDaysInMonth(month.year, month.monthIndex, daysOff);
        workingDaysByMonth.set(month.key, days);
      }
      return days;
    };

    // R-N1: per employee, order that employee's shifts by (date, startTime);
    // the first shift on each date carries the day's pay (MONTH only). Key by
    // the shift's index in the request so duplicate (date,start) rows are
    // handled deterministically.
    const countsAsWorkedDay = new Map<string, boolean>();
    const refsByEmployee = new Map<
      string,
      Array<{ index: number; date: string; startTime: string }>
    >();
    shifts.forEach((shift, index) => {
      for (const employeeId of shift.employeeIds ?? []) {
        if (!inStore.has(employeeId)) continue;
        const refs = refsByEmployee.get(employeeId) ?? [];
        refs.push({ index, date: shift.date, startTime: shift.startTime });
        refsByEmployee.set(employeeId, refs);
      }
    });
    for (const [employeeId, refs] of refsByEmployee) {
      const sorted = [...refs].sort((a, b) =>
        a.date === b.date
          ? a.startTime.localeCompare(b.startTime)
          : a.date.localeCompare(b.date),
      );
      const seenDates = new Set<string>();
      for (const ref of sorted) {
        const isFirstOfDate = !seenDates.has(ref.date);
        seenDates.add(ref.date);
        countsAsWorkedDay.set(`${employeeId}:${ref.index}`, isFirstOfDate);
      }
    }

    // One shift's amount for one employee — mirrors `getStoreShiftSlots`'
    // `slotSalary`, with workShiftId null (a brand-new shift) and the R-N1
    // countsAsWorkedDay applied.
    const amountFor = (
      contract: EmployeeContract,
      pricing: Awaited<ReturnType<StoresService['loadWagePricing']>>,
      shift: { date: string; startTime: string; endTime: string },
      countsWorked: boolean,
    ): number => {
      const salaryAmount = Number(contract.salaryAmount);
      if (!salaryAmount) return 0;
      const start = new Date(`1970-01-01T${shift.startTime}Z`).getTime();
      let end = new Date(`1970-01-01T${shift.endTime}Z`).getTime();
      if (end < start) end += 24 * 60 * 60 * 1000;
      const durationHours = (end - start) / 3600000;
      const window = effectiveWindowOf({
        shiftSlot: {
          workDate: shift.date,
          startTime: shift.startTime,
          endTime: shift.endTime,
        },
      });
      const base = pricing
        ? wageRateForShift({
            rules: pricing.rules,
            unit: pricing.unit,
            fallbackRate: salaryAmount,
            shift: {
              workShiftId: null,
              roleId: pricing.roleId,
              from: window.start,
              to: window.end,
            },
          })
        : salaryAmount;
      return (
        calculateShiftEarnings({
          paymentType: contract.paymentType,
          baseSalary: base,
          hours: durationHours,
          referenceDate: vnMiddayInstant(shift.date),
          workingDaysInMonth: workingDaysFor(shift.date),
          countsAsWorkedDay: countsWorked,
        }) ?? 0
      );
    };

    return {
      shifts: shifts.map((shift, index) => {
        const perEmployee = (shift.employeeIds ?? []).map((employeeId) => {
          const contract = inStore.has(employeeId)
            ? (contractByEmployee.get(employeeId) ?? null)
            : null;
          if (
            !contract ||
            contract.salaryAmount == null ||
            Number(contract.salaryAmount) <= 0
          ) {
            return { employeeId, amount: 0 };
          }
          const amount = amountFor(
            contract,
            pricingByEmployee.get(employeeId) ?? null,
            shift,
            countsAsWorkedDay.get(`${employeeId}:${index}`) ?? true,
          );
          return { employeeId, amount };
        });
        return {
          clientId: shift.clientId,
          total: perEmployee.reduce((sum, entry) => sum + entry.amount, 0),
          employees: perEmployee,
        };
      }),
    };
  }

  validateShiftSlotDateRange(
    this: StoresService,
    startDate?: string,
    endDate?: string,
  ): void {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    for (const value of [startDate, endDate]) {
      if (!value) continue;
      if (!dateOnly.test(value))
        throw new BadRequestException('Ngày không hợp lệ');
      const [year, month, day] = value.split('-').map(Number);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
      ) {
        throw new BadRequestException('Ngày không tồn tại');
      }
    }
    if (startDate && endDate) {
      if (startDate > endDate)
        throw new BadRequestException('Khoảng ngày không hợp lệ');
      const start = Date.parse(`${startDate}T00:00:00Z`);
      const end = Date.parse(`${endDate}T00:00:00Z`);
      if (end - start > 366 * 24 * 60 * 60 * 1000) {
        throw new BadRequestException('Khoảng ngày tối đa là 366 ngày');
      }
    }
  }

  // ==================== SHIFT ASSIGNMENT MANAGEMENT ====================

  async registerToShiftSlot(
    this: StoresService,
    slotId: string,
    employeeId: string,
    note?: string,
    isOwnerAssign = false,
    ownerAccountId?: string,
  ) {
    const slotContext = await this.shiftSlotRepository.findOne({
      where: { id: slotId },
      relations: ['cycle'],
    });
    if (!slotContext) throw new NotFoundException('Shift slot not found');
    const storeId = slotContext.cycle?.storeId;
    if (!storeId) throw new BadRequestException('Ca không thuộc chu kỳ hợp lệ');
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    if (isOwnerAssign) {
      await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    } else {
      const caller = await this.profileRepository.findOne({
        where: {
          id: employeeId,
          accountId: ownerAccountId,
          storeId,
          // Probation is a working state — someone on probation is rostered
          // like anyone else. Requiring ACTIVE alone locked every new hire out
          // of signing up for their own shifts.
          employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
        },
        select: ['id'],
      });
      if (!caller) {
        throw new ForbiddenException(
          'Nhân viên chỉ có thể tự đăng ký ca của mình',
        );
      }
      // Chủ tắt "Đăng ký ca": nhân viên không tự đăng ký được (chủ vẫn xếp).
      await this.assertApprovalPolicy(null, {
        storeId,
        employeeProfileId: employeeId,
        kind: 'REGISTER',
        affectsAt: null,
        monthDate: null,
      });
    }
    const savedAssignment = await this.dataSource.transaction(
      async (manager) => {
        await lockStoreShiftAvailability(manager, storeId);
        // Step 1: Lock the slot row to prevent race condition (no joins, FOR UPDATE only works on non-nullable side)
        const slot = await manager
          .createQueryBuilder(ShiftSlot, 'slot')
          .setLock('pessimistic_write')
          .where('slot.id = :slotId', { slotId })
          .getOne();

        if (!slot) throw new NotFoundException('Shift slot not found');

        // Step 2: Load cycle, workShift and assignments separately (now inside transaction)
        const [cycle, workShift, assignments] = await Promise.all([
          slot.cycleId
            ? manager.findOne(WorkCycle, { where: { id: slot.cycleId } })
            : Promise.resolve(null),
          manager.findOne(WorkShift, { where: { id: slot.workShiftId } }),
          manager.find(ShiftAssignment, {
            where: { shiftSlotId: slotId },
          }),
        ]);

        // The request flag is only a hint. Resolve the caller's role from the
        // store and employee profile so a staff token cannot self-promote to an
        // owner assignment (or register somebody else's profile).
        let authorizedOwnerAssign = false;
        if (ownerAccountId) {
          if (isOwnerAssign) {
            const store = await manager.findOne(Store, {
              where: { id: cycle?.storeId || '' },
              select: ['id', 'ownerAccountId'],
            });
            if (!store || store.ownerAccountId !== ownerAccountId) {
              throw new ForbiddenException(
                'Bạn không có quyền gán nhân viên vào ca này',
              );
            }
            authorizedOwnerAssign = true;
          }
        }

        // Check if cycle is still active
        if (cycle && cycle.status !== WorkCycleStatus.ACTIVE) {
          throw new BadRequestException('Chu kỳ không còn hoạt động');
        }

        // Check registration deadline
        const now = new Date();
        if (
          cycle?.registrationDeadline &&
          now > new Date(cycle.registrationDeadline)
        ) {
          throw new BadRequestException('Đã quá hạn đăng ký ca làm việc');
        }

        // A deleted (hidden) shift takes no new self-registrations. Its
        // upcoming slots were removed on delete; this covers the rest.
        if (!authorizedOwnerAssign && workShift?.isActive === false) {
          throw new BadRequestException({
            code: WORK_SHIFT_INACTIVE_CODE,
            message: WORK_SHIFT_INACTIVE_MESSAGE,
          });
        }

        // Staff cannot sign up for a slot that already started or is in the
        // past (VN time). The owner can still assign to fix records, but only
        // until the shift has ended.
        if (
          !authorizedOwnerAssign &&
          isSlotRegistrationClosed(slot, workShift, now)
        ) {
          throw new BadRequestException({
            code: SLOT_REGISTRATION_CLOSED_CODE,
            message: SLOT_REGISTRATION_CLOSED_MESSAGE,
          });
        }
        // Owner assign: allowed on a started / past slot (to fix records) but
        // not once the shift has actually ended.
        if (authorizedOwnerAssign) {
          assertShiftNotEnded(
            slot.workDate,
            slot.startTime ?? workShift?.startTime ?? null,
            slot.endTime ?? workShift?.endTime ?? null,
            now,
          );
        }

        // Check capacity (0 or null = unlimited)
        const activeCount =
          assignments.filter(
            (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
          ).length || 0;

        const maxRequired = slot.maxStaff ?? workShift?.defaultMaxStaff ?? 0;
        if (maxRequired > 0 && activeCount >= maxRequired) {
          throw new BadRequestException('Ca đã đầy người');
        }

        // Check employee status
        const employee = await manager.findOne(EmployeeProfile, {
          where: { id: employeeId },
        });
        if (!employee) {
          throw new NotFoundException('Không tìm thấy nhân viên');
        }
        if (!isShiftEligibleEmploymentStatus(employee.employmentStatus)) {
          throw new BadRequestException(
            'Nhân viên không còn hoạt động, không thể đăng ký ca',
          );
        }
        if (cycle?.storeId && employee.storeId !== cycle.storeId) {
          throw new ForbiddenException('Nhân viên không thuộc cửa hàng này');
        }
        if (
          ownerAccountId &&
          !authorizedOwnerAssign &&
          employee.accountId !== ownerAccountId
        ) {
          throw new ForbiddenException(
            'Nhân viên chỉ có thể tự đăng ký ca của mình',
          );
        }

        // Check if employee already registered (exclude cancelled)
        const existing = await manager.findOne(ShiftAssignment, {
          where: { shiftSlotId: slotId, employeeId },
        });
        if (existing && existing.status !== ShiftAssignmentStatus.CANCELLED) {
          throw new BadRequestException('Nhân viên đã đăng ký ca này');
        }

        // Trùng giờ với ca khác của chính người này, kể cả ca qua đêm của ngày
        // trước / ca của ngày sau (22:00 → 04:00 với 03:00 → 08:00). Trong
        // transaction đang giữ khoá cửa hàng nên hai đăng ký song song không
        // cùng lọt qua.
        {
          const slotStart = slot.startTime || workShift?.startTime;
          const slotEnd = slot.endTime || workShift?.endTime;
          if (storeId && slot.workDate && slotStart && slotEnd) {
            await assertNoShiftTimeConflict(manager, {
              storeId,
              employeeId,
              workDate: String(slot.workDate).slice(0, 10),
              startTime: slotStart,
              endTime: slotEnd,
              excludeSlotIds: [slotId],
              who: authorizedOwnerAssign ? 'Nhân viên' : 'Bạn',
            });
          }
        }

        // Điều kiện làm việc riêng (work-terms.utils.ts): ngày vào làm chính
        // thức chặn cả chủ; nghỉ cố định / giới hạn số ngày chỉ chặn nhân viên
        // tự đăng ký — chủ xếp ca thì đã thấy cảnh báo ở danh sách chọn. Đếm
        // ngày trong transaction đang giữ khoá cửa hàng nên hai lần đăng ký
        // song song không cùng lọt qua giới hạn.
        const terms = workTermsOf(employee);
        const slotDate = ymdOf(slot.workDate);
        if (slotDate && hasWorkTerms(terms)) {
          if (authorizedOwnerAssign) {
            const notStarted = notStartedViolation(terms, slotDate);
            if (notStarted) throw ownerNotStartedError(terms.officialStartDate);
          } else {
            const booked = await loadBookedWorkDates(manager, storeId, [employeeId], [slotDate]);
            const violation = workTermViolation(
              terms,
              slotDate,
              booked.get(employeeId) ?? new Set(),
            );
            if (violation) throw workTermError(violation);
          }
        }

        // Create and save assignment
        const assignment = manager.create(ShiftAssignment, {
          shiftSlotId: slotId,
          employeeId,
          note,
          status:
            authorizedOwnerAssign || (!ownerAccountId && isOwnerAssign)
              ? ShiftAssignmentStatus.APPROVED
              : ShiftAssignmentStatus.PENDING,
        });
        const saved = await manager.save(assignment);
        console.log(
          `[registerToShiftSlot] saved assignmentId=${saved.id}, slotId=${slotId}, cycleId=${slot.cycleId}, employeeId=${employeeId}, status=${saved.status}`,
        );
        await this.logActivity(manager, {
          storeId,
          actorAccountId: ownerAccountId ?? null,
          subjectEmployeeProfileId: employeeId,
          action: ACTIVITY_ACTIONS.SHIFT_REGISTRATION_CREATED,
          resourceType: 'shift_assignment',
          resourceId: saved.id,
          params: {
            ...this.activityShiftParams({ ...slot, workShift }),
            status: saved.status,
            byOwner: authorizedOwnerAssign,
          },
          idempotencyKey: `${ACTIVITY_ACTIONS.SHIFT_REGISTRATION_CREATED}:${saved.id}`,
        });

        return saved;
      },
    );
    if (savedAssignment.status === ShiftAssignmentStatus.APPROVED) {
      try {
        await this.shiftReminderService.scheduleAssignmentReminder(
          savedAssignment.id,
        );
      } catch {
        this.logger.error('Failed to schedule registered assignment reminder');
      }
    }
    // Only a self-registration needs announcing — when the owner assigns a
    // shift they already know. Best effort: the registration has committed and
    // must not be rolled back because a notification failed.
    if (!isOwnerAssign) {
      await this.notifyOwnerOfShiftRegistration(
        storeId,
        employeeId,
        slotId,
        ownerAccountId,
      );
    } else if (savedAssignment.status === ShiftAssignmentStatus.APPROVED) {
      // Ngược lại, chủ xếp ca thì chính nhân viên mới là người chưa biết.
      void this.notifyEmployeesOfNewShifts([savedAssignment.id], 'assigned');
    }

    return savedAssignment;
  }

  /**
   * Báo cho nhân viên khi chủ xếp ca cho họ hoặc duyệt ca họ đăng ký.
   *
   * Gom theo nhân viên: tạo một lịch lặp nhiều tuần sinh ra hàng chục
   * assignment, và một người không nên nhận hàng chục thông báo cho cùng một
   * lần bấm. Gửi sau khi dữ liệu đã commit và chỉ là best effort — thông báo
   * hỏng không được làm hỏng việc xếp ca. Nơi gọi không chờ hàm này: gửi push
   * lần lượt cho từng người không được giữ phản hồi của chủ. Hàm tự bắt mọi
   * lỗi nên không có promise bị từ chối mà không ai xử lý.
   */
  async notifyEmployeesOfNewShifts(
    this: StoresService,
    assignmentIds: string[],
    kind: ShiftNotificationKind,
  ): Promise<void> {
    if (!assignmentIds.length) return;
    let assignments: ShiftAssignment[];
    try {
      assignments = await this.shiftAssignmentRepository.find({
        where: { id: In(assignmentIds) },
        relations: [
          'employee',
          'shiftSlot',
          'shiftSlot.workShift',
          'shiftSlot.cycle',
        ],
      });
    } catch (error) {
      this.logger.warn(
        `[notifyEmployeesOfNewShifts] could not load assignments: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    const byAccount = new Map<string, ShiftAssignment[]>();
    for (const assignment of assignments) {
      const accountId = assignment.employee?.accountId;
      if (!accountId || !assignment.shiftSlot?.workDate) continue;
      byAccount.set(accountId, [
        ...(byAccount.get(accountId) ?? []),
        assignment,
      ]);
    }

    for (const [accountId, list] of byAccount) {
      try {
        const shifts = list.map((a) => ({
          workDate: a.shiftSlot.workDate,
          startTime: a.shiftSlot.startTime || a.shiftSlot.workShift?.startTime,
          // Đổi giờ kết thúc ca đang làm lưu riêng trên lượt phân ca
          // (adjustedEndAt): thông báo nêu giờ kết thúc mới, không phải của khung.
          endTime:
            kind === 'time_changed' && a.adjustedEndAt
              ? vnClockHHmm(new Date(a.adjustedEndAt))
              : a.shiftSlot.endTime || a.shiftSlot.workShift?.endTime,
          shiftName: a.shiftSlot.workShift?.shiftName,
        }));
        const { title, content } = buildShiftNotification(kind, shifts);
        const storeId = list[0].shiftSlot?.cycle?.storeId;
        await this.notificationsService.create({
          accountId,
          storeId,
          title,
          content,
          type:
            kind === 'approved'
              ? NotificationType.SHIFT_APPROVAL
              : NotificationType.SCHEDULE_CONFIRMATION,
          priority: NotificationPriority.NORMAL,
          // Chạm vào thông báo trong danh sách mở thẳng lịch làm việc.
          actionUrl: '/(home)/workshift',
          metadata: {
            type:
              kind === 'approved'
                ? 'SHIFT_APPROVED'
                : kind === 'time_changed'
                  ? 'SHIFT_TIME_CHANGED'
                  : 'SHIFT_ASSIGNED',
            storeId,
            assignmentIds: list.map((a) => a.id),
            ...shiftNotificationDateMetadata(shifts),
          },
        });
      } catch (error) {
        // Lỗi với một người không được chặn thông báo của người khác.
        this.logger.warn(
          `[notifyEmployeesOfNewShifts] could not notify account ${accountId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * Tells the store owner that an employee signed themselves up for a shift.
   *
   * Registration previously wrote the assignment and returned, so the owner had
   * to notice it by opening the schedule.
   */
  async notifyOwnerOfShiftRegistration(
    this: StoresService,
    storeId: string,
    employeeId: string,
    slotId: string,
    actorAccountId?: string | null,
  ): Promise<void> {
    let fanOut: { who: string; shiftName: string; when: string } | null = null;
    try {
      const [store, profile, slot] = await Promise.all([
        this.storeRepository.findOne({
          where: { id: storeId },
          select: ['id', 'name', 'ownerAccountId'],
        }),
        this.profileRepository.findOne({
          where: { id: employeeId },
          relations: ['account'],
        }),
        this.shiftSlotRepository.findOne({
          where: { id: slotId },
          relations: ['workShift'],
        }),
      ]);
      if (!store?.ownerAccountId) return;

      const who = profile?.account?.fullName?.trim() || 'Một nhân viên';
      const shiftName = slot?.workShift?.shiftName || 'ca làm việc';
      // "hôm nay (18/09)" / "ngày mai (19/09)" / "ngày 25/09" thay cho ngày thô YYYY-MM-DD.
      const workDate = slot?.workDate ? String(slot.workDate).slice(0, 10) : '';
      const dated = /^\d{4}-\d{2}-\d{2}$/.test(workDate);
      const when = dated ? ` ${describeWorkDate(workDate)}` : '';
      fanOut = { who, shiftName, when };

      await this.notificationsService.create({
        accountId: store.ownerAccountId,
        storeId,
        title: 'Nhân viên đăng ký ca',
        content: `${who} vừa đăng ký ${shiftName}${when}.`,
        type: NotificationType.SYSTEM,
        priority: NotificationPriority.NORMAL,
        // App chủ: mở thẳng màn duyệt ca.
        actionUrl: '/(work-shift-v2)/approval',
        metadata: {
          type: 'SHIFT_REGISTRATION',
          storeId,
          slotId,
          employeeProfileId: employeeId,
          // Lets the list re-label "hôm nay / ngày mai" at read time.
          ...(dated ? { workDate, workDates: [workDate] } : {}),
        },
      });
    } catch (error) {
      this.logger.warn(
        `[registerToShiftSlot] could not notify the owner of store ${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    // Owner already notified above (A2: single-register notifies the owner);
    // add ONLY the scoped-approver fan-out so the owner is never told twice.
    if (fanOut) {
      await this.fanOutToApprovers({
        storeId,
        targetProfileId: employeeId,
        type: RequestApproverType.SHIFT_REGISTRATION,
        actorAccountId: actorAccountId ?? null,
        title: 'Nhân viên đăng ký ca',
        content: `${fanOut.who} vừa đăng ký ${fanOut.shiftName}${fanOut.when}.`,
        metadata: {
          event: 'SHIFT_REGISTRATION',
          slotId,
          employeeProfileId: employeeId,
        },
      });
    }
  }

  async getShiftAssignments(
    this: StoresService,
    storeId: string,
    filters: { cycleId?: string; status?: string },
    ownerAccountId?: string,
  ) {
    if (ownerAccountId)
      await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    const qb = this.shiftAssignmentRepository
      .createQueryBuilder('assignment')
      .leftJoinAndSelect('assignment.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'workShift')
      .leftJoinAndSelect('slot.cycle', 'cycle')
      .leftJoinAndSelect('assignment.employee', 'employee')
      .leftJoinAndSelect('employee.account', 'account')
      .where('cycle.storeId = :storeId', { storeId })
      .orderBy('assignment.createdAt', 'DESC');

    if (filters.cycleId) {
      qb.andWhere('slot.cycleId = :cycleId', { cycleId: filters.cycleId });
    }
    if (filters.status) {
      qb.andWhere('assignment.status = :status', { status: filters.status });
    }

    const result = await qb.getMany();
    // A debug block used to run here on every call: two extra aggregate
    // queries, an unfiltered `find()` over the whole shift_assignments
    // table across all tenants, and per-row console output. It was a
    // full-table scan and a cross-tenant leak into the logs on a hot read
    // path. Removed; the query above is the actual result.
    return result;
  }

  async updateAssignmentStatus(
    this: StoresService,
    assignmentId: string,
    status: string,
    note?: string,
    ownerAccountId?: string,
  ) {
    const assignment = await this.shiftAssignmentRepository.findOne({
      where: { id: assignmentId },
      relations: ['shiftSlot', 'shiftSlot.cycle', 'shiftSlot.workShift'],
    });
    if (!assignment) throw new NotFoundException('Assignment not found');
    const storeId = assignment.shiftSlot?.cycle?.storeId;
    if (!storeId)
      throw new BadRequestException('Assignment không thuộc cửa hàng');
    if (!ownerAccountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }
    await this.assertOwnerStoreAccess(storeId, ownerAccountId);
    if (
      ![
        ShiftAssignmentStatus.APPROVED,
        ShiftAssignmentStatus.CONFIRMED,
        ShiftAssignmentStatus.CANCELLED,
      ].includes(status as ShiftAssignmentStatus)
    ) {
      throw new BadRequestException('Trạng thái assignment không hợp lệ');
    }

    const nextStatus = status as ShiftAssignmentStatus;
    const allowedTransitions: Record<
      ShiftAssignmentStatus,
      ShiftAssignmentStatus[]
    > = {
      [ShiftAssignmentStatus.PENDING]: [
        ShiftAssignmentStatus.APPROVED,
        ShiftAssignmentStatus.CANCELLED,
      ],
      [ShiftAssignmentStatus.APPROVED]: [
        ShiftAssignmentStatus.CONFIRMED,
        ShiftAssignmentStatus.CANCELLED,
      ],
      [ShiftAssignmentStatus.CONFIRMED]: [],
      [ShiftAssignmentStatus.COMPLETED]: [],
      [ShiftAssignmentStatus.CANCELLED]: [],
    };
    if (!allowedTransitions[assignment.status]?.includes(nextStatus)) {
      throw new BadRequestException(
        'Không thể chuyển trạng thái assignment hiện tại',
      );
    }

    return this.dataSource
      .transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, storeId);
        const store = await manager.findOne(Store, {
          where: { id: storeId },
          select: ['id', 'ownerAccountId'],
        });
        if (
          !ownerAccountId ||
          !store ||
          store.ownerAccountId !== ownerAccountId
        ) {
          throw new ForbiddenException(
            'Bạn không có quyền cập nhật assignment này',
          );
        }
        const current = await manager.findOne(ShiftAssignment, {
          where: { id: assignmentId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!current) throw new NotFoundException('Assignment not found');
        if (!allowedTransitions[current.status]?.includes(nextStatus)) {
          throw new BadRequestException(
            'Không thể chuyển trạng thái assignment hiện tại',
          );
        }
        const previousStatus = current.status;
        // Gỡ người khỏi ca ĐÃ DUYỆT (APPROVED → CANCELLED) chỉ khi ca chưa kết
        // thúc. Duyệt / từ chối đơn đăng ký (PENDING → APPROVED / CANCELLED)
        // vẫn cho sau khi ca qua, để chủ dọn tab duyệt.
        if (
          previousStatus === ShiftAssignmentStatus.APPROVED &&
          nextStatus === ShiftAssignmentStatus.CANCELLED
        ) {
          // Đọc lại khung ca DƯỚI khoá (theo shiftSlotId hiện tại): một lần đổi
          // giờ / dời ngày chạy trước có thể đã đổi giờ khung hoặc tách người
          // này sang khung mới, nên không dùng `assignment.shiftSlot` nạp ngoài
          // transaction.
          const lockedSlot = await manager.findOne(ShiftSlot, {
            where: { id: current.shiftSlotId },
            relations: ['workShift'],
          });
          assertShiftNotEnded(
            lockedSlot?.workDate,
            lockedSlot?.startTime ?? lockedSlot?.workShift?.startTime ?? null,
            lockedSlot?.endTime ?? lockedSlot?.workShift?.endTime ?? null,
          );
        }
        current.status = nextStatus;
        if (note !== undefined) current.note = note;
        const saved = await manager.save(ShiftAssignment, current);
        const statusAction =
          previousStatus === ShiftAssignmentStatus.PENDING
            ? nextStatus === ShiftAssignmentStatus.APPROVED
              ? ACTIVITY_ACTIONS.SHIFT_REGISTRATION_APPROVED
              : nextStatus === ShiftAssignmentStatus.CANCELLED
                ? ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED
                : null
            : nextStatus === ShiftAssignmentStatus.CANCELLED
              ? ACTIVITY_ACTIONS.SHIFT_REGISTRATION_CANCELLED
              : null;
        if (statusAction) {
          await this.logActivity(manager, {
            storeId,
            actorAccountId: ownerAccountId,
            subjectEmployeeProfileId: current.employeeId,
            action: statusAction,
            resourceType: 'shift_assignment',
            resourceId: assignmentId,
            params: this.activityShiftParams(assignment.shiftSlot),
            idempotencyKey: `${statusAction}:${assignmentId}`,
          });
        }
        return { saved, previousStatus };
      })
      .then(async ({ saved, previousStatus }) => {
        // Transaction đã kiểm lại chuyển trạng thái dưới khoá, nên trạng thái
        // đọc trước đó là PENDING nghĩa là đây đúng là lần duyệt ca đăng ký.
        if (
          assignment.status === ShiftAssignmentStatus.PENDING &&
          nextStatus === ShiftAssignmentStatus.APPROVED
        ) {
          void this.notifyEmployeesOfNewShifts([assignmentId], 'approved');
        }
        // The owner took someone off a booked shift: the seat is free again.
        // (Rejecting a PENDING registration is a decision on a request, not an
        // unassignment, and is not announced.)
        if (
          previousStatus === ShiftAssignmentStatus.APPROVED &&
          nextStatus === ShiftAssignmentStatus.CANCELLED
        ) {
          void this.announceFreeSeatsOfSlot(
            saved.shiftSlotId,
            'assignment_cancelled',
            [saved.employeeId],
          ).catch(() => undefined);
        }
        // After commit, from the status read under the lock. The owner app
        // approves through this route, which scheduled no reminder before.
        await this.syncReminderAfterAssignmentStatusChange(
          assignmentId,
          previousStatus,
          nextStatus,
        );
        return saved;
      });
  }

  async assertSlotOwnerAccess(
    this: StoresService,
    slotId: string,
    ownerAccountId: string,
  ) {
    const slot = await this.shiftSlotRepository.findOne({
      relations: ['cycle'],
      where: { id: slotId },
    });
    if (!slot) throw new NotFoundException('Shift slot not found');
    await this.assertOwnerStoreAccess(
      slot.cycle?.storeId || '',
      ownerAccountId,
    );
  }

  async assertAssignmentOwnerAccess(
    this: StoresService,
    assignmentId: string,
    ownerAccountId: string,
  ) {
    const assignment = await this.shiftAssignmentRepository.findOne({
      relations: ['shiftSlot', 'shiftSlot.cycle'],
      where: { id: assignmentId },
    });
    if (!assignment) throw new NotFoundException('Assignment not found');
    await this.assertOwnerStoreAccess(
      assignment.shiftSlot?.cycle?.storeId || '',
      ownerAccountId,
    );
  }

  // ==================== SHIFT SWAP MANAGEMENT ====================

  /** 400 khi người nhận ca đổi đã có ca trùng giờ với ca được đổi. */
  async assertSwapTargetFree(
    this: StoresService,
    manager: EntityManager,
    source: ShiftAssignment,
    targetEmployeeId: string,
  ): Promise<void> {
    const slot = source.shiftSlot;
    const startTime = slot?.startTime || slot?.workShift?.startTime;
    const endTime = slot?.endTime || slot?.workShift?.endTime;
    const storeId = slot?.cycle?.storeId;
    if (!slot?.workDate || !startTime || !endTime || !storeId) return;
    await assertNoShiftTimeConflict(manager, {
      storeId,
      employeeId: targetEmployeeId,
      workDate: String(slot.workDate).slice(0, 10),
      startTime,
      endTime,
      excludeAssignmentIds: [source.id],
      who: 'Nhân viên nhận ca',
    });
  }

  async createShiftSwap(
    this: StoresService,
    data: {
      fromAssignmentId: string;
      toEmployeeId: string;
      requestedByEmployeeId: string;
      note?: string;
    },
    accountId?: string,
  ) {
    if (!accountId)
      throw new ForbiddenException('Không xác định được tài khoản');
    const source = await this.shiftAssignmentRepository.findOne({
      where: { id: data.fromAssignmentId },
      relations: ['shiftSlot', 'shiftSlot.cycle', 'shiftSlot.workShift'],
    });
    if (!source) throw new NotFoundException('Assignment không tồn tại');
    const storeId = source.shiftSlot?.cycle?.storeId;
    if (!storeId)
      throw new BadRequestException('Assignment không thuộc chu kỳ hợp lệ');
    const requester = await this.profileRepository.findOne({
      where: {
        id: data.requestedByEmployeeId,
        accountId,
        storeId,
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      select: ['id'],
    });
    if (!requester || source.employeeId !== requester.id) {
      throw new ForbiddenException(
        'Bạn chỉ có thể yêu cầu đổi ca của chính mình',
      );
    }
    const target = await this.profileRepository.findOne({
      where: {
        id: data.toEmployeeId,
        storeId,
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      select: ['id', 'officialStartDate'],
    });
    if (!target)
      throw new BadRequestException(
        'Nhân viên nhận ca không thuộc cửa hàng hoặc đã ngừng hoạt động',
      );
    // Người nhận ca chưa tới ngày chính thức vào làm (work-terms.utils.ts).
    const notStarted = swapTargetNotStarted(target, source.shiftSlot?.workDate);
    if (notStarted) throw new BadRequestException(notStarted);
    if (source.status === ShiftAssignmentStatus.CANCELLED)
      throw new BadRequestException('Assignment đã bị hủy');
    // Người nhận ca đã có ca khác trùng giờ (kể cả ca qua đêm ngày kề).
    await this.assertSwapTargetFree(this.dataSource.manager, source, target.id);
    const savedSwap = await this.dataSource.transaction(async (manager) => {
      // Khoá hồ sơ người gửi: hai đơn gửi cùng lúc không cùng lọt giới hạn số lần.
      await manager.findOne(EmployeeProfile, {
        where: { id: requester.id },
        select: ['id'],
        lock: { mode: 'pessimistic_write' },
      });
      // Cài đặt duyệt đơn: đổi ca bật / tắt, báo trước, số lần trong tháng.
      await this.assertApprovalPolicy(manager, {
        storeId,
        employeeProfileId: requester.id,
        kind: 'SWAP',
        affectsAt: effectiveWindowOf(source).start,
        monthDate: source.shiftSlot?.workDate
          ? String(source.shiftSlot.workDate).slice(0, 10)
          : null,
      });
      const swap = manager.create(ShiftSwap, {
        fromAssignmentId: source.id,
        toEmployeeId: target.id,
        requestedByEmployeeId: requester.id,
        note: data.note,
        status: ShiftSwapStatus.PENDING,
      });
      return manager.save(ShiftSwap, swap);
    });

    // Owner + scoped approver fan-out (A2: swap notified no one before). The
    // helper suppresses the owner when the actor is the owner.
    const swapWho = await this.employeeDisplayName(requester.id);
    const swapOn = source.shiftSlot?.workDate
      ? (() => {
          const [, m, d] = String(source.shiftSlot.workDate)
            .slice(0, 10)
            .split('-');
          return m && d ? ` ngày ${d}/${m}` : '';
        })()
      : '';
    void this.notifyOwnerAndApprovers({
      storeId,
      targetProfileId: requester.id,
      type: RequestApproverType.SHIFT_CHANGE,
      actorAccountId: accountId,
      owner: {
        title: 'Yêu cầu đổi ca',
        content: `Nhân viên ${swapWho} xin đổi ca${swapOn}.`,
        metadata: { type: 'SHIFT_SWAP_REQUEST', swapId: savedSwap.id },
      },
    });
    return savedSwap;
  }

  async updateShiftSwapStatus(
    this: StoresService,
    swapId: string,
    status: string,
    note?: string,
    accountId?: string,
  ) {
    if (!accountId)
      throw new ForbiddenException('Không xác định được tài khoản');
    if (
      ![ShiftSwapStatus.APPROVED, ShiftSwapStatus.REJECTED].includes(
        status as ShiftSwapStatus,
      )
    ) {
      throw new BadRequestException('Trạng thái đổi ca không hợp lệ');
    }
    const nextStatus = status as ShiftSwapStatus;
    const swap = await this.shiftSwapRepository.findOne({
      where: { id: swapId },
      relations: [
        'fromAssignment',
        'fromAssignment.shiftSlot',
        'fromAssignment.shiftSlot.cycle',
        'fromAssignment.shiftSlot.workShift',
      ],
    });
    if (!swap) throw new NotFoundException('Shift swap request not found');
    if (swap.status !== ShiftSwapStatus.PENDING)
      throw new BadRequestException('Yêu cầu đổi ca không còn chờ duyệt');
    const storeId = swap.fromAssignment?.shiftSlot?.cycle?.storeId || '';
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'ownerAccountId'],
    });
    if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
    const isOwner = store.ownerAccountId === accountId;
    if (!isOwner) {
      const caller = await this.profileRepository.findOne({
        where: {
          accountId,
          storeId,
          employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
        },
        select: ['id'],
      });
      if (
        !caller ||
        ![swap.requestedByEmployeeId, swap.toEmployeeId].includes(caller.id)
      ) {
        throw new ForbiddenException(
          'Bạn không có quyền cập nhật yêu cầu đổi ca này',
        );
      }
    }
    const target = await this.profileRepository.findOne({
      where: {
        id: swap.toEmployeeId,
        storeId,
        employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
      },
      select: ['id'],
    });
    if (!target)
      throw new BadRequestException(
        'Nhân viên nhận ca không thuộc cửa hàng hoặc đã ngừng hoạt động',
      );
    return this.dataSource.transaction(async (manager) => {
      await lockStoreShiftAvailability(manager, storeId);
      const lockedStore = await manager.findOne(Store, {
        where: { id: storeId },
        select: ['id', 'ownerAccountId'],
      });
      if (!lockedStore) throw new NotFoundException('Cửa hàng không tồn tại');
      if (lockedStore.ownerAccountId !== accountId) {
        const lockedCaller = await manager.findOne(EmployeeProfile, {
          where: {
            accountId,
            storeId,
            employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
          },
          select: ['id'],
        });
        if (
          !lockedCaller ||
          ![swap.requestedByEmployeeId, swap.toEmployeeId].includes(
            lockedCaller.id,
          )
        ) {
          throw new ForbiddenException(
            'Bạn không có quyền cập nhật yêu cầu đổi ca này',
          );
        }
      }
      const lockedTarget = await manager.findOne(EmployeeProfile, {
        where: {
          id: swap.toEmployeeId,
          storeId,
          employmentStatus: In([...SHIFT_ELIGIBLE_EMPLOYMENT_STATUSES]),
        },
        select: ['id', 'officialStartDate'],
      });
      if (!lockedTarget) {
        throw new BadRequestException(
          'Nhân viên nhận ca không thuộc cửa hàng hoặc đã ngừng hoạt động',
        );
      }
      if (nextStatus === ShiftSwapStatus.APPROVED) {
        // Ngày vào làm có thể đã được đặt sau khi gửi yêu cầu: kiểm lại
        // dưới khoá cửa hàng (cùng khoá với lúc chủ đổi ngày vào làm).
        const notStarted = swapTargetNotStarted(
          lockedTarget,
          swap.fromAssignment?.shiftSlot?.workDate,
        );
        if (notStarted) throw new BadRequestException(notStarted);
        // Lịch người nhận có thể đã đổi từ lúc gửi yêu cầu: kiểm lại trùng giờ
        // dưới khoá cửa hàng.
        await this.assertSwapTargetFree(
          manager,
          swap.fromAssignment,
          swap.toEmployeeId,
        );
        const assignmentResult = await manager.update(
          ShiftAssignment,
          {
            id: swap.fromAssignment.id,
            employeeId: swap.fromAssignment.employeeId,
          },
          // The approved late arrival / early leave was the other employee's.
          { employeeId: swap.toEmployeeId, ...CLEARED_SHIFT_REQUEST_EFFECTS },
        );
        if (!assignmentResult.affected)
          throw new BadRequestException(
            'Ca đã được thay đổi, vui lòng tải lại',
          );
      }
      const swapResult = await manager.update(
        ShiftSwap,
        { id: swap.id, status: ShiftSwapStatus.PENDING },
        { status: nextStatus, note },
      );
      if (!swapResult.affected)
        throw new BadRequestException(
          'Yêu cầu đổi ca đã được cập nhật, vui lòng tải lại',
        );
      return { ...swap, status: nextStatus, note };
    });
  }

  // --- Store Shift Config ---
  async createDefaultShiftConfig(this: StoresService, storeId: string) {
    const defaultConfig = this.shiftConfigRepository.create({
      storeId,
      ...DEFAULT_SHIFT_CONFIG,
      daysOff: [...DEFAULT_SHIFT_CONFIG.daysOff],
      noApprovalDays: [...DEFAULT_SHIFT_CONFIG.noApprovalDays],
      isActive: true,
    });
    return this.shiftConfigRepository.save(defaultConfig);
  }

  async getShiftConfig(this: StoresService, storeId: string) {
    let config = await this.shiftConfigRepository.findOne({
      where: { storeId },
    });
    if (!config) {
      config = await this.createDefaultShiftConfig(storeId);
    }
    // Never saved as frames: the frames of the single open/close pair.
    return {
      ...config,
      operatingHours: config.operatingHours?.length
        ? config.operatingHours
        : framesFromOpenClose(config.openTime, config.closeTime),
    };
  }

  async upsertShiftConfig(
    this: StoresService,
    storeId: string,
    data: UpdateStoreShiftConfigDto,
  ) {
    // GPS + QR without FaceID measures every check-in against the store's
    // coordinates: without them nobody could check in.
    if (data.timekeepingRequirement === TimekeepingRequirement.GPS_QR) {
      const store = await this.storeRepository.findOne({
        where: { id: storeId },
        select: ['id', 'latitude', 'longitude'],
      });
      if (store?.latitude == null || store?.longitude == null) {
        throw new BadRequestException({
          code: STORE_LOCATION_REQUIRED_CODE,
          message:
            'Hãy thiết lập vị trí cửa hàng trước khi chọn chấm công GPS + QR.',
        });
      }
    }
    let config = await this.shiftConfigRepository.findOne({
      where: { storeId },
    });
    // Operating frames win over the pair: the pair is recomputed from them,
    // so both always describe the same hours.
    if (data.operatingHours !== undefined) {
      let frames: OperatingFrame[];
      try {
        frames = normalizeOperatingFrames(data.operatingHours);
      } catch (error) {
        if (error instanceof OperatingFramesError) {
          throw new BadRequestException(error.message);
        }
        throw error;
      }
      const pair = openCloseFromFrames(frames)!;
      data = {
        ...data,
        operatingHours: frames,
        openTime: pair.openTime,
        closeTime: pair.closeTime,
      };
    }
    const hours = (value?: string) =>
      value ? `${value.slice(0, 5)}:00` : undefined;
    // A first save stores the column defaults (06:00 / 22:00) for what it
    // leaves out, so those are what the other value is checked against.
    const openTime = hours(data.openTime) ?? config?.openTime ?? '06:00:00';
    const closeTime = hours(data.closeTime) ?? config?.closeTime ?? '22:00:00';
    if (
      openTime &&
      closeTime &&
      openTime.slice(0, 5) === closeTime.slice(0, 5)
    ) {
      throw new BadRequestException('Giờ mở cửa và đóng cửa phải khác nhau.');
    }
    data = {
      ...data,
      ...(data.openTime ? { openTime: hours(data.openTime) } : {}),
      ...(data.closeTime ? { closeTime: hours(data.closeTime) } : {}),
      // Only the pair changed (older owner app): frames follow it.
      ...(data.operatingHours === undefined && (data.openTime || data.closeTime)
        ? { operatingHours: framesFromOpenClose(openTime, closeTime) }
        : {}),
    };

    if (config) {
      Object.assign(config, data);
    } else {
      config = this.shiftConfigRepository.create({
        ...data,
        storeId,
      });
    }

    return this.shiftConfigRepository.save(config);
  }

  /**
   * The next APPROVED, not-yet-started shift in this store from today (VN)
   * on, or null. Bounded look-ahead of 20 rows.
   */
  async findNextUpcomingShift(
    this: StoresService,
    employeeProfileId: string,
    storeId: string,
    todayStr: string,
    now: Date,
  ): Promise<{
    assignmentId: string;
    workDate: string;
    startTime: string;
    endTime: string;
    shiftName: string;
    startsAt: string;
  } | null> {
    const candidates = await this.shiftAssignmentRepository
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.shiftSlot', 'slot')
      .leftJoinAndSelect('slot.workShift', 'ws')
      .leftJoin('slot.cycle', 'cycle')
      .where('a.employeeId = :employeeProfileId', { employeeProfileId })
      .andWhere('a.status = :status', {
        status: ShiftAssignmentStatus.APPROVED,
      })
      .andWhere('a.checkInTime IS NULL')
      .andWhere('slot.workDate >= :todayStr', { todayStr })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .orderBy('slot.workDate', 'ASC')
      // Effective start: a slot's own start time overrides its work shift's,
      // so order by the same time the loop below resolves.
      .addOrderBy('COALESCE(slot.start_time, ws.start_time)', 'ASC')
      .addOrderBy('a.id', 'ASC')
      // Many-to-one joins only, so a plain LIMIT is exact.
      .limit(20)
      .getMany();
    for (const candidate of candidates) {
      const slot = candidate.shiftSlot;
      const startTime = slot?.startTime ?? slot?.workShift?.startTime;
      const endTime = slot?.endTime ?? slot?.workShift?.endTime;
      const workDate = String(slot?.workDate ?? '').slice(0, 10);
      const { start } = resolveShiftBoundaries(workDate, startTime, endTime);
      if (!start || start.getTime() <= now.getTime()) continue;
      return {
        assignmentId: candidate.id,
        workDate,
        startTime: startTime || '',
        endTime: endTime || '',
        shiftName: slot?.workShift?.shiftName || '',
        startsAt: start.toISOString(),
      };
    }
    return null;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SHIFT REGISTRATION
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  /**
   * Nhân viên gửi đề xuất đăng ký ca làm việc.
   * Nếu có slotId → gắn vào slot cụ thể (registerToShiftSlot flow).
   * Nếu không có slotId → tạo ShiftRegistration dạng đề xuất tổng quát.
   */
  /**
   * Cancels an employee's upcoming shift registrations at a store.
   *
   * A "fixed" registration is not a record of its own — it fans out into one
   * ShiftAssignment per matching slot with nothing tying them together. So
   * turning the fixed schedule off cannot delete "the registration"; what it
   * can do, and what this does, is withdraw the shifts it produced that have
   * not started yet.
   *
   * Deliberately narrow:
   *   - today and later only, so worked history is never rewritten;
   *   - APPROVED with no check-in, so a shift already under way is untouched;
   *   - scoped to the caller's own profile.
   */
  async cancelUpcomingShiftRegistrations(
    this: StoresService,
    storeId: string,
    employeeProfileId: string,
    callerAccountId: string,
    workShiftId?: string,
  ): Promise<{ cancelled: number }> {
    const caller = await this.profileRepository.findOne({
      where: { id: employeeProfileId, accountId: callerAccountId, storeId },
      select: ['id'],
    });
    if (!caller) {
      throw new ForbiddenException('Bạn chỉ có thể huỷ ca của chính mình');
    }

    // Vietnam calendar day and start instant, whatever the server TZ.
    const now = new Date();
    const today = vnDateString(now);
    const query = this.shiftAssignmentRepository
      .createQueryBuilder('a')
      .innerJoin('a.shiftSlot', 'slot')
      .innerJoin('slot.cycle', 'cycle')
      .leftJoin('slot.workShift', 'ws')
      .select('a.id', 'id')
      .addSelect('a.status', 'status')
      .addSelect('slot.id', 'slotId')
      .addSelect('slot.workDate', 'workDate')
      .addSelect('slot.startTime', 'slotStartTime')
      .addSelect('ws.startTime', 'shiftStartTime')
      .where('a.employeeId = :employeeProfileId', { employeeProfileId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('a.checkInTime IS NULL')
      .andWhere('slot.workDate >= :today', { today })
      .andWhere(
        new Brackets((origin) => {
          // No origin column exists, so self-registration is inferred:
          // - PENDING: only a staff self-registration (fixed or one-off)
          //   is created PENDING; every owner assignment is created APPROVED.
          origin.where('a.status = :pending', {
            pending: ShiftAssignmentStatus.PENDING,
          });
          // - APPROVED: a self-registration the owner approved later, i.e.
          //   the row changed after it was inserted. An owner assignment is
          //   inserted APPROVED (updated_at = created_at) and is never
          //   touched before check-in; the known owner notes are excluded too.
          origin.orWhere(
            new Brackets((approved) => {
              approved
                .where('a.status = :approved', {
                  approved: ShiftAssignmentStatus.APPROVED,
                })
                .andWhere("a.updated_at > a.created_at + interval '2 seconds'")
                .andWhere(
                  '(a.note IS NULL OR a.note NOT IN (:...ownerNotes))',
                  { ownerNotes: [...OWNER_ASSIGNMENT_NOTES] },
                );
            }),
          );
        }),
      );
    if (workShiftId) {
      query.andWhere('slot.workShiftId = :workShiftId', { workShiftId });
    }

    const rows = await query.getRawMany<{
      id: string;
      status: ShiftAssignmentStatus;
      slotId?: string;
      workDate: string | Date;
      slotStartTime: string | null;
      shiftStartTime: string | null;
    }>();
    // Only shifts that have not started yet (VN time).
    const doomed = rows.filter(
      (row) =>
        !isSlotRegistrationClosed(
          { workDate: row.workDate, startTime: row.slotStartTime },
          { startTime: row.shiftStartTime },
          now,
        ),
    );
    if (doomed.length === 0) return { cancelled: 0 };

    // Guarded write: a row checked in or decided meanwhile is left alone.
    await this.shiftAssignmentRepository.update(
      {
        id: In(doomed.map((a) => a.id)),
        status: In([
          ShiftAssignmentStatus.PENDING,
          ShiftAssignmentStatus.APPROVED,
        ]),
        checkInTime: IsNull(),
      },
      { status: ShiftAssignmentStatus.CANCELLED },
    );
    // No transaction here: the entry is written right after the guarded write.
    await this.logActivity(null, {
      storeId,
      actorAccountId: callerAccountId,
      subjectEmployeeProfileId: employeeProfileId,
      action: ACTIVITY_ACTIONS.SHIFT_REGISTRATION_UPCOMING_CANCELLED,
      resourceType: 'shift_assignment',
      params: { count: doomed.length },
    });
    const approvedIds = doomed
      .filter((a) => a.status === ShiftAssignmentStatus.APPROVED)
      .map((a) => a.id);
    if (approvedIds.length) {
      try {
        await this.shiftReminderService.cancelAssignmentReminders(approvedIds);
      } catch {
        this.logger.error('Failed to cancel reminders of withdrawn shifts');
      }
    }
    // The withdrawn seats are free again: tell the store's other eligible
    // staff (not the person who withdrew), with the free-seat throttle, one
    // aggregated notice per account. Only not-yet-started slots were
    // withdrawn, and the announcement re-checks seats and start time.
    // After the write, best effort, never awaited by the caller.
    const freedSlotIds = doomed
      .map((row) => row.slotId)
      .filter((slotId): slotId is string => !!slotId);
    if (freedSlotIds.length) {
      void this.announceFreeSeatsOfSlots(freedSlotIds, 'self_cancelled', [
        employeeProfileId,
      ]).catch(() => undefined);
    }
    return { cancelled: doomed.length };
  }

  /**
   * Last day a fixed-shift registration covers. With an end date, that date
   * (never before the start). Without one (the staff app's "vô thời hạn"),
   * every slot of the shift already open in the store's ACTIVE cycles from
   * the start date, capped at 366 days. Slots the nightly job adds later are
   * not registered automatically.
   */
  async resolveFixedShiftRangeEnd(
    this: StoresService,
    storeId: string,
    workShiftId: string,
    startDate: string,
    endDate: string | undefined,
  ): Promise<string> {
    if (endDate) {
      if (endDate < startDate) {
        throw new BadRequestException('Ngày kết thúc phải sau ngày bắt đầu');
      }
      return endDate;
    }
    const start = String(startDate).slice(0, 10);
    let cap: string;
    try {
      cap = addDays(start, FIXED_SHIFT_MAX_RANGE_DAYS);
    } catch {
      throw new BadRequestException('Ngày bắt đầu không hợp lệ');
    }
    const row = await this.shiftSlotRepository
      .createQueryBuilder('slot')
      .innerJoin('slot.cycle', 'cycle')
      .select('MAX(slot.workDate)', 'latest')
      .where('slot.workShiftId = :workShiftId', { workShiftId })
      .andWhere('cycle.storeId = :storeId', { storeId })
      .andWhere('slot.workDate >= :startDate', { startDate })
      .andWhere('cycle.status = :activeStatus', {
        activeStatus: WorkCycleStatus.ACTIVE,
      })
      .getRawOne();
    const latestRaw = row?.latest;
    if (!latestRaw) return startDate;
    const latest =
      latestRaw instanceof Date
        ? [
            latestRaw.getFullYear(),
            String(latestRaw.getMonth() + 1).padStart(2, '0'),
            String(latestRaw.getDate()).padStart(2, '0'),
          ].join('-')
        : String(latestRaw).slice(0, 10);
    return latest < cap ? latest : cap;
  }

  async createShiftRegistration(
    this: StoresService,
    accountId: string,
    data: {
      storeId: string;
      employeeProfileId: string;
      workShiftId?: string;
      slotId?: string;
      startDate?: string;
      endDate?: string;
      daysOfWeek?: number[];
      note?: string;
    },
  ) {
    const callerProfile = await this.profileRepository.findOne({
      where: { id: data.employeeProfileId, accountId },
      select: ['id', 'storeId', 'employmentStatus', 'accountId'],
    });
    if (!callerProfile) {
      throw new ForbiddenException(
        'Bạn chỉ có thể đăng ký ca cho hồ sơ của mình',
      );
    }
    if (callerProfile.storeId !== data.storeId) {
      throw new ForbiddenException('Nhân viên không thuộc cửa hàng này');
    }
    if (!isShiftEligibleEmploymentStatus(callerProfile.employmentStatus)) {
      throw new BadRequestException(
        'Nhân viên không còn hoạt động, không thể đăng ký ca',
      );
    }
    // Chủ tắt "Đăng ký ca": nhân viên không tự đăng ký được (đăng ký cố định
    // cũng vậy; một ca lẻ kiểm lại trong registerToShiftSlot).
    await this.assertApprovalPolicy(null, {
      storeId: data.storeId,
      employeeProfileId: data.employeeProfileId,
      kind: 'REGISTER',
      affectsAt: null,
      monthDate: null,
    });
    // If slotId provided, delegate to existing registerToShiftSlot
    if (data.slotId) {
      return this.registerToShiftSlot(
        data.slotId,
        data.employeeProfileId,
        data.note,
        false,
        accountId,
      );
    }

    // Batch Registration (Fixed Shift)
    if (
      data.workShiftId &&
      data.startDate &&
      data.daysOfWeek &&
      data.daysOfWeek.length > 0
    ) {
      // Past days cannot be registered: a range that already ended is
      // rejected, and a start date before today (VN) moves to today.
      const todayVn = vnDateString(new Date());
      if (data.endDate && String(data.endDate).slice(0, 10) < todayVn) {
        throw new BadRequestException({
          code: SHIFT_REGISTRATION_RANGE_PASSED_CODE,
          message: SHIFT_REGISTRATION_RANGE_PASSED_MESSAGE,
        });
      }
      const startDate =
        String(data.startDate).slice(0, 10) < todayVn
          ? todayVn
          : data.startDate;
      // Fixed registration targets a shift of the settings list; a deleted
      // (hidden) shift is refused up front. Another store's id finds no
      // slots below (the slot query is store-scoped).
      const targetShift = await this.workShiftRepository.findOne({
        where: { id: data.workShiftId, storeId: data.storeId },
        select: ['id', 'isActive'],
      });
      if (targetShift?.isActive === false) {
        throw new BadRequestException({
          code: WORK_SHIFT_INACTIVE_CODE,
          message: WORK_SHIFT_INACTIVE_MESSAGE,
        });
      }
      const rangeEnd = await this.resolveFixedShiftRangeEnd(
        data.storeId,
        data.workShiftId,
        startDate,
        data.endDate,
      );
      const slots = await this.shiftSlotRepository
        .createQueryBuilder('slot')
        .leftJoinAndSelect('slot.cycle', 'cycle')
        .leftJoinAndSelect('slot.workShift', 'workShift')
        .where('slot.workShiftId = :workShiftId', {
          workShiftId: data.workShiftId,
        })
        .andWhere('cycle.storeId = :storeId', { storeId: data.storeId })
        .andWhere('slot.workDate >= :startDate', { startDate })
        .andWhere('slot.workDate <= :endDate', {
          endDate: rangeEnd,
        })
        .andWhere('cycle.status = :activeStatus', {
          activeStatus: WorkCycleStatus.ACTIVE,
        })
        .getMany();

      const matchedSlots = slots.filter((slot) => {
        // Safe parsing of YYYY-MM-DD
        let y, m, d;
        if (typeof slot.workDate === 'string') {
          [y, m, d] = slot.workDate.split('-');
        } else {
          // If TypeORM mapped it to a Date object
          const dateObj = slot.workDate as any;
          y = dateObj.getFullYear();
          m = dateObj.getMonth() + 1;
          d = dateObj.getDate();
        }
        const day = new Date(Number(y), Number(m) - 1, Number(d)).getDay();
        return (
          data.daysOfWeek!.includes(day) &&
          !isSlotRegistrationClosed(slot, slot.workShift)
        );
      });

      if (matchedSlots.length === 0) {
        throw new BadRequestException(
          'Không tìm thấy ca làm việc nào phù hợp với thời gian và các ngày đã chọn.',
        );
      }
      // Giới hạn số ngày tuần / tháng đếm theo thứ tự ngày: ngày sớm được
      // đăng ký trước, phần vượt về cuối kỳ bị bỏ qua.
      matchedSlots.sort((left, right) =>
        String(ymdOf(left.workDate)).localeCompare(String(ymdOf(right.workDate))),
      );

      const batchResult = await this.dataSource.transaction(async (manager) => {
        await lockStoreShiftAvailability(manager, data.storeId);
        let successCount = 0;

        // Check employee status once
        const employee = await manager.findOne(EmployeeProfile, {
          where: { id: data.employeeProfileId },
        });
        if (!employee) {
          throw new NotFoundException('Không tìm thấy nhân viên');
        }
        if (!isShiftEligibleEmploymentStatus(employee.employmentStatus)) {
          throw new BadRequestException(
            'Nhân viên không còn hoạt động, không thể đăng ký ca',
          );
        }
        if (
          employee.storeId !== data.storeId ||
          employee.accountId !== accountId
        ) {
          throw new ForbiddenException('Nhân viên không thuộc cửa hàng này');
        }

        // Điều kiện làm việc riêng (work-terms.utils.ts): ngày bị chặn được
        // bỏ qua như ca đã đầy; nếu không còn ngày nào thì báo đúng lý do.
        const terms = workTermsOf(employee);
        const applyTerms = hasWorkTerms(terms);
        const bookedDates = applyTerms
          ? ((
              await loadBookedWorkDates(
                manager,
                data.storeId,
                [employee.id],
                matchedSlots
                  .map((slot) => ymdOf(slot.workDate))
                  .filter((date): date is string => !!date),
              )
            ).get(employee.id) ?? new Set<string>())
          : new Set<string>();
        let firstViolation: WorkTermViolation | null = null;
        let skippedByWorkTerms = 0;
        let skippedByConflict = 0;

        const now = new Date();

        for (const slot of matchedSlots) {
          // Pessimistic lock for this slot
          const lockedSlot = await manager
            .createQueryBuilder(ShiftSlot, 'slot')
            .setLock('pessimistic_write')
            .where('slot.id = :slotId', { slotId: slot.id })
            .getOne();

          if (!lockedSlot) continue; // Should exist, but just in case

          const lockedCycle = await manager.findOne(WorkCycle, {
            where: { id: lockedSlot.cycleId },
          });
          if (!lockedCycle || lockedCycle.storeId !== data.storeId) continue;

          const lockedWorkShift = await manager.findOne(WorkShift, {
            where: { id: lockedSlot.workShiftId },
          });

          // Authoritative re-check under the lock: skip slots that already
          // started or are in the past (VN time).
          if (isSlotRegistrationClosed(lockedSlot, lockedWorkShift, now)) {
            continue;
          }

          // Check deadline
          if (
            slot.cycle?.registrationDeadline &&
            now > new Date(slot.cycle.registrationDeadline)
          ) {
            continue; // Passed deadline, skip
          }

          // Check capacity
          const assignments = await manager.find(ShiftAssignment, {
            where: { shiftSlotId: lockedSlot.id },
          });

          const activeCount =
            assignments.filter(
              (a) => a.status !== ShiftAssignmentStatus.CANCELLED,
            ).length || 0;

          const maxRequired =
            lockedSlot.maxStaff ?? lockedWorkShift?.defaultMaxStaff ?? 0;
          if (maxRequired > 0 && activeCount >= maxRequired) {
            continue; // Slot is full, skip
          }

          // Check if employee already registered
          const existing = assignments.find(
            (a) =>
              a.employeeId === data.employeeProfileId &&
              a.status !== ShiftAssignmentStatus.CANCELLED,
          );
          if (existing) {
            continue; // Already registered, skip
          }

          const slotDate = ymdOf(lockedSlot.workDate);
          if (applyTerms && slotDate) {
            const violation = workTermViolation(terms, slotDate, bookedDates);
            if (violation) {
              firstViolation ??= violation;
              skippedByWorkTerms++;
              continue;
            }
          }

          // Trùng giờ với ca đã có (kể cả ca vừa đăng ký ở vòng trước, ca qua
          // đêm của ngày kề): bỏ qua ca này, như ca đã đầy.
          const lockedStart =
            lockedSlot.startTime || lockedWorkShift?.startTime;
          const lockedEnd = lockedSlot.endTime || lockedWorkShift?.endTime;
          if (
            slotDate &&
            lockedStart &&
            lockedEnd &&
            (await findShiftTimeConflict(manager, {
              storeId: data.storeId,
              employeeId: data.employeeProfileId,
              workDate: slotDate,
              startTime: lockedStart,
              endTime: lockedEnd,
              excludeSlotIds: [lockedSlot.id],
            }))
          ) {
            skippedByConflict++;
            continue;
          }

          // Create assignment
          const assignment = manager.create(ShiftAssignment, {
            shiftSlotId: lockedSlot.id,
            employeeId: data.employeeProfileId,
            note: data.note,
            status: ShiftAssignmentStatus.PENDING,
          });
          await manager.save(assignment);
          if (slotDate) bookedDates.add(slotDate);
          successCount++;
        }

        if (successCount === 0 && firstViolation) {
          throw workTermError(firstViolation);
        }
        if (successCount === 0) {
          throw new BadRequestException(
            skippedByConflict
              ? 'Tất cả các ca bạn chọn đều đã đầy, đã bắt đầu, bạn đã đăng ký hoặc trùng giờ với ca khác của bạn.'
              : 'Tất cả các ca bạn chọn đều đã đầy, đã bắt đầu hoặc bạn đã đăng ký.',
          );
        }

        // One entry for the whole fixed-shift registration, not one per slot.
        const firstSlot = matchedSlots[0];
        await this.logActivity(manager, {
          storeId: data.storeId,
          actorAccountId: accountId,
          subjectEmployeeProfileId: data.employeeProfileId,
          action: ACTIVITY_ACTIONS.SHIFT_REGISTRATION_BATCH_CREATED,
          resourceType: 'shift_assignment',
          params: {
            shiftName: firstSlot?.workShift?.shiftName,
            fromDate: toActivityDate(startDate),
            toDate: toActivityDate(rangeEnd),
            count: successCount,
          },
        });

        // `skippedByWorkTerms` (mới, cộng thêm, chỉ có khi > 0): số ca (slot)
        // bỏ qua vì nghỉ cố định / đủ số ngày / chưa tới ngày vào làm.
        // `skippedByConflict` (mới, cộng thêm, chỉ có khi > 0): số ca bỏ qua
        // vì trùng giờ với ca khác của chính nhân viên.
        return {
          successCount,
          shiftName: matchedSlots[0]?.workShift?.shiftName ?? 'ca làm việc',
          ...(skippedByWorkTerms ? { skippedByWorkTerms } : {}),
          ...(skippedByConflict ? { skippedByConflict } : {}),
        };
      });

      // Fixed-shift batch registration notified no one before (A2): tell the
      // owner AND the scoped approvers once for the whole batch.
      if (batchResult.successCount > 0) {
        const who = await this.employeeDisplayName(data.employeeProfileId);
        void this.notifyOwnerAndApprovers({
          storeId: data.storeId,
          targetProfileId: data.employeeProfileId,
          type: RequestApproverType.SHIFT_REGISTRATION,
          actorAccountId: accountId,
          owner: {
            title: 'Nhân viên đăng ký ca',
            content: `${who} vừa đăng ký ${batchResult.shiftName} (${batchResult.successCount} ca).`,
            metadata: {
              type: 'SHIFT_REGISTRATION',
              employeeProfileId: data.employeeProfileId,
            },
          },
        });
      }
      const { shiftName: _batchShiftName, ...batchSummary } = batchResult;
      return batchSummary;
    }

    // Fallback for single shift registration by workShiftId + startDate (legacy compatibility)
    let targetSlotId: string | null = null;
    if (data.workShiftId && data.startDate) {
      const slot = await this.shiftSlotRepository.findOne({
        where: {
          workShiftId: data.workShiftId,
          workDate: data.startDate, // Explicitly match workDate so we get the exact slot
          cycle: { storeId: data.storeId, status: WorkCycleStatus.ACTIVE },
        } as any,
      });
      if (slot) targetSlotId = slot.id;
    }

    if (targetSlotId) {
      return this.registerToShiftSlot(
        targetSlotId,
        data.employeeProfileId,
        data.note,
        false,
        accountId,
      );
    }

    // No available slot found
    throw new BadRequestException(
      'Không tìm thấy slot ca phù hợp. Vui lòng chọn ca và ngày hợp lệ.',
    );
  }

  /**
   * Lấy danh sách đăng ký ca (shift registrations / proposals).
   */
  async getShiftRegistrations(
    this: StoresService,
    filters: {
      storeId?: string;
      employeeProfileId?: string;
      status?: string;
      /** Tuỳ chọn `YYYY-MM`: chỉ lấy ca có ngày làm trong tháng (màn phê duyệt). */
      month?: string;
      /**
       * Tuỳ chọn (tab Đã duyệt / Đã từ chối của màn phê duyệt): chỉ giữ ca do
       * nhân viên đăng ký rồi chủ duyệt / từ chối, bỏ ca chủ tự xếp và ca bị
       * huỷ thường. Xem keepReviewedRegistrations.
       */
      reviewedOnly?: boolean;
    },
    accountId?: string,
  ) {
    if (!accountId) {
      throw new ForbiddenException('Không xác định được tài khoản');
    }

    let scopedStoreId = filters.storeId;
    if (filters.employeeProfileId) {
      const profile = await this.assertEmployeeCalendarAccess(
        filters.employeeProfileId,
        accountId,
        filters.storeId,
      );
      // Legacy employee callers may omit storeId. Resolve it from the
      // authorized profile so the assignment relation is still store-scoped.
      scopedStoreId = scopedStoreId || profile.storeId;
    } else if (scopedStoreId) {
      await this.assertOwnerStoreAccess(scopedStoreId, accountId);
    } else {
      throw new BadRequestException(
        'storeId hoặc employeeProfileId là bắt buộc',
      );
    }

    const where: any = {};
    // NOTE: ShiftAssignment entity has no storeId column (FK is through shiftSlot)
    // Only filter by employeeId and status directly
    if (filters.employeeProfileId) {
      if (!isUUID(filters.employeeProfileId)) {
        throw new BadRequestException(
          `employeeProfileId phải là UUID hợp lệ, nhận được: "${filters.employeeProfileId}"`,
        );
      }
      where.employeeId = filters.employeeProfileId;
    }
    if (scopedStoreId) {
      // Only count registrations on slots that belong to a live cycle
      // (ACTIVE/EXPIRED). Stopped/draft cycles' registrations are stale and
      // must not keep inflating the pending-approval badge.
      where.shiftSlot = {
        workShift: { storeId: scopedStoreId },
        cycle: {
          storeId: scopedStoreId,
          status: In([WorkCycleStatus.ACTIVE, WorkCycleStatus.EXPIRED]),
        },
      };
    }
    if (filters.status) {
      // Một hoặc nhiều trạng thái, phân tách bằng dấu phẩy (vd
      // "APPROVED,CONFIRMED,COMPLETED" cho tab Đã duyệt: ca đã duyệt rồi vào /
      // ra ca vẫn là ca đã duyệt). Giá trị lạ → 400 thay vì lỗi ép kiểu enum.
      const statuses = filters.status
        .split(',')
        .map((item) => item.trim().toUpperCase())
        .filter(Boolean);
      const known = Object.values(ShiftAssignmentStatus) as string[];
      if (!statuses.length || statuses.some((item) => !known.includes(item))) {
        throw new BadRequestException(
          `status không hợp lệ: "${filters.status}"`,
        );
      }
      where.status = statuses.length === 1 ? statuses[0] : In(statuses);
    }
    if (filters.month !== undefined) {
      const match = /^(\d{4})-(\d{2})$/.exec(filters.month);
      const monthNumber = match ? Number(match[2]) : 0;
      if (!match || monthNumber < 1 || monthNumber > 12) {
        throw new BadRequestException('month phải có dạng YYYY-MM');
      }
      const lastDay = new Date(
        Date.UTC(Number(match[1]), monthNumber, 0),
      ).getUTCDate();
      where.shiftSlot = {
        ...(where.shiftSlot ?? {}),
        workDate: Between(
          `${filters.month}-01`,
          `${filters.month}-${String(lastDay).padStart(2, '0')}`,
        ),
      };
    }

    const found = await this.shiftAssignmentRepository.find({
      where,
      relations: [
        'shiftSlot',
        'shiftSlot.cycle',
        'shiftSlot.workShift',
        'employee',
        'employee.account',
        'employee.storeRole',
        'employee.employeeType',
      ],
      order: { createdAt: 'DESC' },
    });
    // Lọc trước khi ước tính chi phí: ca bị loại không tốn truy vấn lương.
    const rows =
      filters.reviewedOnly && scopedStoreId
        ? await this.keepReviewedRegistrations(scopedStoreId, found)
        : found;

    // Additive `estimatedCost` (number | null) cho màn phê duyệt của chủ: dự kiến
    // chi phí của ca theo đúng công thức lương. Chỉ tính được khi biết cửa hàng
    // (đệm theo request để tránh N× truy vấn). Trường chỉ thêm, client cũ bỏ qua.
    if (!scopedStoreId) return rows;
    await this.attachRemovedEmployees(
      scopedStoreId,
      rows,
      'employeeId',
      'employee',
    );
    const cache = createEstimateCostCache();
    for (const row of rows) {
      const window = effectiveWindowOf(row);
      // Đầu ca / cuối ca đã dời theo đơn đi trễ / về sớm được duyệt thì tính
      // theo giờ gốc: phần giờ bị cắt là số âm của chính đơn đó trong danh
      // sách nghỉ phép (tagLeaveEstimatedCost) — tính theo giờ đã dời nữa là
      // trừ hai lần. Giờ chủ tự sửa (không có đơn) vẫn theo giờ đang áp dụng.
      const estimatedCost = await this.estimateShiftCost(
        {
          employeeProfileId: row.employeeId,
          storeId: scopedStoreId,
          workShiftId: row.shiftSlot?.workShiftId ?? null,
          workDate: row.shiftSlot?.workDate
            ? String(row.shiftSlot.workDate).slice(0, 10)
            : null,
          start: row.lateRequestId ? window.scheduledStart : window.start,
          end: row.earlyRequestId ? window.scheduledEnd : window.end,
        },
        cache,
      );
      (row as unknown as { estimatedCost: number | null }).estimatedCost =
        estimatedCost;
    }
    return rows;
  }

  /**
   * Chỉ giữ ca là "đăng ký ca đã được xét": bảng shift_assignments không ghi
   * ca do nhân viên đăng ký hay chủ xếp (cả hai đều thành APPROVED), nên dựa
   * vào nhật ký thao tác — cùng luật với danh sách yêu cầu của nhân viên
   * (shift-aggregation.service):
   * - APPROVED / CONFIRMED / COMPLETED: có nhật ký "chủ duyệt đăng ký", hoặc
   *   nhật ký tạo ở trạng thái PENDING (PENDING chỉ lên APPROVED qua duyệt;
   *   phòng khi nhật ký duyệt ghi hỏng vì logActivity không bao giờ throw).
   * - CANCELLED: phải có nhật ký "từ chối" — tự huỷ / chủ gỡ ca không phải từ chối.
   * - PENDING: giữ nguyên (đang chờ duyệt thì chắc chắn là nhân viên đăng ký).
   */
  async keepReviewedRegistrations(
    this: StoresService,
    storeId: string,
    rows: ShiftAssignment[],
  ): Promise<ShiftAssignment[]> {
    const ids = rows
      .filter((row) => row.status !== ShiftAssignmentStatus.PENDING)
      .map((row) => row.id);
    if (!ids.length) return rows;
    const logs: Array<{ resource_id: string; action: string }> =
      await this.shiftAssignmentRepository.manager.query(
        `SELECT DISTINCT resource_id, action FROM activity_logs
          WHERE store_id = $1
            AND resource_id = ANY($2::uuid[])
            AND (action IN ($3, $4)
                 OR (action = $5 AND params->>'status' = $6))`,
        [
          storeId,
          ids,
          ACTIVITY_ACTIONS.SHIFT_REGISTRATION_APPROVED,
          ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED,
          ACTIVITY_ACTIONS.SHIFT_REGISTRATION_CREATED,
          ShiftAssignmentStatus.PENDING,
        ],
      );
    const approved = new Set<string>();
    const rejected = new Set<string>();
    for (const log of logs) {
      if (log.action === ACTIVITY_ACTIONS.SHIFT_REGISTRATION_REJECTED) {
        rejected.add(log.resource_id);
      } else {
        approved.add(log.resource_id);
      }
    }
    return rows.filter((row) => {
      if (row.status === ShiftAssignmentStatus.PENDING) return true;
      if (row.status === ShiftAssignmentStatus.CANCELLED) {
        return rejected.has(row.id);
      }
      return approved.has(row.id);
    });
  }
}
