import { DEFAULT_MAX_OVERTIME_MINUTES } from './dto/store-timekeeping-setting.dto';
import {
  TimekeepingRequirement,
  WeekDay,
} from './entities/store-shift-config.entity';

/**
 * Giá trị hệ thống tự gieo khi tạo cửa hàng (hoặc khi đọc mà chưa có dòng).
 *
 * Hai nơi dùng chung: chỗ gieo, và phép kiểm "chủ đã thiết lập chưa"
 * (store-setup-evidence). Phải cùng một nguồn: đổi mặc định ở một nơi mà quên
 * nơi kia thì mọi cửa hàng mới tạo sẽ hiện "đã xong" dù chủ chưa đụng vào.
 */
export const DEFAULT_PROBATION_POLICY = {
  notifyEvaluation: false,
  notifyResultToEmployee: false,
  autoCloseChecklist: false,
  completionBonus: 0,
};

export const DEFAULT_APPROVAL_SETTING = {
  enableShiftRegistration: true,
  enableLeaveRequest: true,
  enableShiftSwap: true,
  leaveNoticeHours: 24,
  leaveLimitPerMonth: 2,
  swapNoticeHours: 12,
  swapLimitPerMonth: 2,
  lateEarlyNoticeHours: 2,
  lateEarlyLimitPerMonth: 2,
  shiftRegisterOpenTime: '08:00',
  shiftRegisterOpenDay: 'Monday',
  shiftRegisterCloseTime: '00:00',
  shiftRegisterCloseDay: 'Thursday',
  personnelWarningHours: 24,
};

export const DEFAULT_SHIFT_CONFIG = {
  daysOff: [WeekDay.SATURDAY, WeekDay.SUNDAY],
  noApprovalDays: [WeekDay.SATURDAY, WeekDay.SUNDAY],
  timekeepingRequirement: TimekeepingRequirement.LOCATION_QR_GPS_FACEID,
};

/** Mặc định của cột open_time / close_time (entity StoreShiftConfig). */
export const DEFAULT_STORE_HOURS = {
  openTime: '06:00:00',
  closeTime: '22:00:00',
};

export const DEFAULT_TIMEKEEPING_SETTING = {
  enableFlexibleShift: false,
  flexibleShiftScope: 'ALL' as const,
  flexibleShiftEmployeeIds: [] as string[],
  requireLocation: true,
  attendanceRadius: 50,
  requireQrScan: true,
  locationExceptionEmployeeIds: [] as string[],
  allowedLateMinutes: 0,
  allowedEarlyLeaveMinutes: null,
  deductWorkTimeIfLate: true,
  showLateAlert: true,
  countFullTimeIfLate: false,
  earlyCheckinMinutes: 15,
  lateCheckoutMinutes: 15,
  maxOvertimeMinutes: DEFAULT_MAX_OVERTIME_MINUTES,
  restWarningEnabled: false,
  minRestMinutes: 720,
  enableOvertimeMultiplier: false,
  overtimeMultiplier: 1.5,
  notifyLateShift: false,
};

export const DEFAULT_TIMEKEEPING_SHIFTS = [
  {
    shiftName: 'Ca sáng (fulltime)',
    startTime: '07:00:00',
    endTime: '17:00:00',
  },
  {
    shiftName: 'Ca chiều (fulltime)',
    startTime: '12:00:00',
    endTime: '20:00:00',
  },
  {
    shiftName: 'Ca tối (parttime)',
    startTime: '18:00:00',
    endTime: '22:00:00',
  },
] as const;

/** Phúc lợi gieo sẵn: mỗi khoản 300.000đ. */
export const DEFAULT_BENEFIT_VALUE = 300000;
export const DEFAULT_BENEFIT_RULES = [
  { name: 'Làm việc ngày tết', ruleType: 'TET_WORK' },
  { name: 'Làm việc ngày lễ', ruleType: 'HOLIDAY_WORK' },
  { name: 'Làm việc ban đêm', ruleType: 'NIGHT_WORK' },
  { name: 'Sinh nhật/ kỷ nhiệm', ruleType: 'BIRTHDAY' },
] as const;

/** Mã hai loại nhân viên migration_career_ladders.sql gieo cho cửa hàng cũ. */
export const SEEDED_STAGE_CODES: ReadonlySet<string> = new Set([
  'PROBATION',
  'OFFICIAL',
]);
