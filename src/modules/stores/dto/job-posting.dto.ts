import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { OmitType, PartialType } from '@nestjs/swagger';

import { sanitizeMultiLine, sanitizeSingleLine } from '../job-application.text';
import { GENDER_VALUES } from './job-application.dto';
import {
  INTERVIEW_DURATIONS,
  JobInterviewSchedule,
  JobPostingStatus,
  JobPostingWorkSchedule,
  WORK_SCHEDULE_TYPES,
} from '../entities/job-posting.entity';

/**
 * Backend source of truth for the posting allowlists. Hand-copied into each app
 * (no shared folder); mobile writers must copy these exact strings.
 */
export const SALARY_METHODS = [
  'Theo tháng',
  'Theo tuần',
  'Theo ngày',
  'Theo giờ',
  'Theo sản phẩm',
] as const;

export const EDUCATION_LEVELS = [
  'Trung học',
  'Cao đẳng',
  'Đại học',
  'Sau đại học',
] as const;

export const JOB_TYPES = ['Full-time', 'Part-time'] as const;

/**
 * Industry allowlist (D2). The exact 10 Vietnamese labels the owner app's
 * CreateStoreScreen offers — hand-copied (no shared folder); mobile writers must
 * keep these byte-identical. Stored as the label string, not an id.
 */
export const JOB_INDUSTRIES = [
  'F&B (ăn & uống)',
  'Bán lẻ',
  'Thời trang',
  'Dịch vụ',
  'Công nghệ',
  'Giáo dục',
  'Y tế',
  'Du lịch',
  'Bất động sản',
  'Tài chính',
] as const;

/**
 * The only shape a posting image path may take: a relative path under the
 * public `/uploads` mount with a uuid filename. An external URL is refused, so
 * a posting cannot be made to reference or exfiltrate an arbitrary address.
 */
export const JOB_POSTING_IMAGE_PATH = /^\/uploads\/[0-9a-f-]{36}\.(jpg|jpeg|png)$/;

/** Short VN weekday tokens, matching DAY_SHORT_VI in shift-aggregation.service. */
export const WORK_DAYS = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'] as const;

/** Upper bound on a salary amount (10 tỷ VND); well under Number.MAX_SAFE_INTEGER. */
export const MAX_SALARY = 10_000_000_000;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * `DD/MM/YYYY` -> `YYYY-MM-DD`, leaving anything else untouched so the format
 * validator is the single place that rejects bad input. Blank -> undefined.
 * Mirrors the job-application date transform.
 */
const toIsoDate = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmedValue = value.trim();
  if (!trimmedValue) return undefined;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmedValue);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : trimmedValue;
};

const singleLine =
  (maxLength: number) =>
  ({ value }: { value: unknown }) =>
    typeof value === 'string' ? sanitizeSingleLine(value, maxLength) : value;

const multiLine =
  (maxLength: number) =>
  ({ value }: { value: unknown }) =>
    typeof value === 'string' ? sanitizeMultiLine(value, maxLength) : value;

/** One shift row in the work schedule. */
export class WorkShiftItemDto {
  @Transform(singleLine(60))
  @IsString()
  @MaxLength(60)
  name: string;

  @IsString()
  @Matches(HHMM, { message: 'Giờ bắt đầu không hợp lệ' })
  startTime: string;

  @IsString()
  @Matches(HHMM, { message: 'Giờ kết thúc không hợp lệ' })
  endTime: string;
}

export class WorkScheduleDto {
  @IsBoolean()
  applySameTime: boolean;

  @IsArray()
  @ArrayMaxSize(7)
  @IsIn(WORK_DAYS, { each: true, message: 'Ngày làm việc không hợp lệ' })
  days: string[];

  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => WorkShiftItemDto)
  shifts: WorkShiftItemDto[];

  /**
   * Schedule kind (Tuyển dụng v2). Optional: older apps omit it and the row is
   * rendered by days/shifts as before. When 'SPECIFIC' the service requires
   * exactly one shift whose startTime != endTime (JOB_POSTING_INVALID_SCHEDULE).
   */
  @IsOptional()
  @IsIn(WORK_SCHEDULE_TYPES, { message: 'Loại ca làm việc không hợp lệ' })
  type?: string;
}

/** Optional interview schedule attached to a posting (D1). VN wall-clock. */
export class InterviewScheduleDto {
  @Transform(toIsoDate)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày phỏng vấn không hợp lệ' })
  date: string;

  @IsString()
  @Matches(HHMM, { message: 'Thời gian phỏng vấn không hợp lệ' })
  time: string;

  @Type(() => Number)
  @IsIn(INTERVIEW_DURATIONS, { message: 'Thời lượng phỏng vấn không hợp lệ' })
  durationMinutes: number;

  @Transform(multiLine(500))
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

/**
 * Create a posting. Cross-field rules (salaryMax >= salaryMin, endDate >=
 * startDate, publishing an expired posting, and the Tuyển dụng v2 age pairing /
 * past-interview checks) are enforced in the service, which raises
 * JOB_POSTING_INVALID_RANGE / JOB_POSTING_EXPIRED / JOB_POSTING_INVALID_AGE /
 * JOB_POSTING_INTERVIEW_PAST.
 */
export class CreateJobPostingDto {
  @Transform(singleLine(200))
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  title: string;

  @IsUUID()
  positionId: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999)
  quantity: number;

  @IsIn(JOB_TYPES, { message: 'Loại hình công việc không hợp lệ' })
  jobType: string;

  @IsIn(SALARY_METHODS, { message: 'Cách tính lương không hợp lệ' })
  salaryMethod: string;

  /**
   * Salary bounds (Tuyển dụng v2). Both optional + nullable now: both absent =
   * "Thoả thuận", only min = "Từ X", only max = "Đến X". @IsOptional skips
   * null/undefined so the range check (max >= min) runs in the service only when
   * BOTH are set. On a PATCH, undefined keeps the stored value and null clears it.
   */
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SALARY)
  salaryMin?: number | null;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SALARY)
  salaryMax?: number | null;

  @Transform(toIsoDate)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày bắt đầu không hợp lệ' })
  startDate: string;

  /**
   * Closing date, or NULL = "Đến khi tắt" (no closing date). Optional at the
   * transport layer: an older client always sends a date; the new one sends null
   * for a no-end-date posting, and on an edit null clears a previously-set date.
   * @IsOptional skips null/undefined, so the format check runs only when a date
   * string is actually present.
   */
  @Transform(toIsoDate)
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày kết thúc không hợp lệ' })
  endDate?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => WorkScheduleDto)
  workSchedule?: WorkScheduleDto;

  @Transform(multiLine(5000))
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  description: string;

  @IsOptional()
  @IsIn(EDUCATION_LEVELS, { message: 'Trình độ học vấn không hợp lệ' })
  minEducation?: string;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(80)
  minExperience?: number;

  /**
   * "Bằng cấp, chứng chỉ" — a single free-text line (<=500 chars). Optional:
   * sanitised to a single line; '' collapses to null in the service. null on an
   * edit clears it, so @IsOptional (which skips null) is deliberate.
   */
  @Transform(singleLine(500))
  @IsOptional()
  @IsString()
  @MaxLength(500)
  certificates?: string | null;

  // ─── Tuyển dụng v2 (additive; all optional at the transport layer) ─────────

  /**
   * Age window. Optional at the server (older rows/apps omit it; the client
   * requires it for a new posting). When present each bound is 15..70; the
   * pairing (both or neither, min <= max) is enforced in the service. null on
   * an edit clears the field, so @IsOptional (which skips null) is deliberate.
   */
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(70)
  ageMin?: number | null;

  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(70)
  ageMax?: number | null;

  /** Subset of GENDER_VALUES; null/[] = no requirement. Display-only. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsIn(GENDER_VALUES, { each: true, message: 'Giới tính không hợp lệ' })
  genders?: string[] | null;

  /**
   * Industry (D2). Optional at the transport layer, like the age window, so an
   * owner build released before this field can still create postings during
   * rollout; the new client requires it on its form. Validated only when sent.
   */
  @IsOptional()
  @IsIn(JOB_INDUSTRIES, { message: 'Ngành nghề không hợp lệ' })
  industry?: string | null;

  /**
   * Image paths. Only the relative `/uploads/<uuid>.<ext>` shape produced by
   * the upload endpoint is accepted — an external URL is refused per-item.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @Matches(JOB_POSTING_IMAGE_PATH, {
    each: true,
    message: 'Đường dẫn ảnh không hợp lệ',
  })
  images?: string[] | null;

  /**
   * Screening questions. Sanitised with no truncation so an over-long question
   * is REFUSED by @MaxLength rather than silently cut (mirrors the address
   * field). The array guard keeps a null (clear) from throwing in the map.
   */
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? value.map((item) =>
          typeof item === 'string'
            ? sanitizeSingleLine(item, Number.MAX_SAFE_INTEGER)
            : item,
        )
      : value,
  )
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MinLength(1, { each: true })
  @MaxLength(200, { each: true })
  customQuestions?: string[] | null;

  /** Optional interview schedule (D1). null on an edit clears it. */
  @IsOptional()
  @ValidateNested()
  @Type(() => InterviewScheduleDto)
  interviewSchedule?: InterviewScheduleDto | null;

  /**
   * The state to create in. Only DRAFT (Lưu nháp) or PUBLISHED (Đăng tin) can be
   * set at creation; PAUSED/CLOSED are reached only via the status endpoint.
   */
  @IsOptional()
  @IsIn([JobPostingStatus.DRAFT, JobPostingStatus.PUBLISHED])
  status?: JobPostingStatus.DRAFT | JobPostingStatus.PUBLISHED;
}

/**
 * Edit a posting. Every field optional; `status` is omitted from the whitelist
 * entirely — the lifecycle is changed only through the status endpoint, so a
 * `status` in an edit body is rejected (forbidNonWhitelisted), never a blanket
 * edit.
 */
export class UpdateJobPostingDto extends PartialType(
  OmitType(CreateJobPostingDto, ['status'] as const),
) {}

/** Status transition request. */
export class ChangeJobPostingStatusDto {
  @IsIn([
    JobPostingStatus.DRAFT,
    JobPostingStatus.PUBLISHED,
    JobPostingStatus.PAUSED,
    JobPostingStatus.CLOSED,
  ])
  status: JobPostingStatus;
}

/** Owner list view (R3). active = PUBLISHED|PAUSED; draft = DRAFT; closed = CLOSED. */
export const JOB_POSTING_VIEWS = ['active', 'draft', 'closed'] as const;
export type JobPostingView = (typeof JOB_POSTING_VIEWS)[number];

export class ListJobPostingsQueryDto {
  @IsOptional()
  @IsIn(JOB_POSTING_VIEWS)
  view: JobPostingView = 'active';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;
}

/** Staff open list query. */
export class ListOpenJobPostingsQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;
}

/** Full owner view of a posting — every column plus derived fields. */
export interface OwnerJobPostingDto {
  id: string;
  storeId: string;
  storeName: string;
  /** D6: store avatar + address for the owner card header. Null when unset. */
  storeAvatarUrl: string | null;
  storeAddress: string | null;
  createdById: string;
  title: string;
  positionId: string;
  positionName: string;
  departmentId: string | null;
  departmentName: string | null;
  quantity: number;
  jobType: string;
  salaryMethod: string;
  /** null = unset: both null "Thoả thuận", min-only "Từ X", max-only "Đến X". */
  salaryMin: number | null;
  salaryMax: number | null;
  startDate: string;
  /** NULL = "Đến khi tắt" (no closing date). */
  endDate: string | null;
  workSchedule: JobPostingWorkSchedule | null;
  description: string;
  minEducation: string | null;
  minExperience: number | null;
  /** "Bằng cấp, chứng chỉ" free-text line; null when unset / legacy row. */
  certificates: string | null;
  status: JobPostingStatus;
  publishedAt: string | null;
  // Tuyển dụng v2 (null when unset / legacy row).
  ageMin: number | null;
  ageMax: number | null;
  genders: string[] | null;
  industry: string | null;
  images: string[] | null;
  customQuestions: string[] | null;
  interviewSchedule: JobInterviewSchedule | null;
  /** PUBLISHED && end_date < todayVN. Owner badge "Hết hạn". */
  isExpired: boolean;
  /** Applications on this posting with status PENDING or ACCEPTED. */
  applicantCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Staff-facing view — strict allowlist. Never exposes createdById, status,
 * applicantCount, or any StoreRole coefficient/allowance.
 */
export interface StaffJobPostingDto {
  id: string;
  storeId: string;
  title: string;
  positionName: string;
  departmentName: string | null;
  quantity: number;
  jobType: string;
  salaryMethod: string;
  /** null = unset: both null "Thoả thuận", min-only "Từ X", max-only "Đến X". */
  salaryMin: number | null;
  salaryMax: number | null;
  startDate: string;
  /** NULL = "Đến khi tắt" (no closing date). */
  endDate: string | null;
  workSchedule: JobPostingWorkSchedule | null;
  description: string;
  minEducation: string | null;
  minExperience: number | null;
  /** "Bằng cấp, chứng chỉ" free-text line; null when unset / legacy row. */
  certificates: string | null;
  publishedAt: string | null;
  // Tuyển dụng v2 — display-only fields shown on the staff posting detail.
  ageMin: number | null;
  ageMax: number | null;
  genders: string[] | null;
  industry: string | null;
  images: string[] | null;
  customQuestions: string[] | null;
  interviewSchedule: JobInterviewSchedule | null;
}

/** Paginated page, matching the job-application list shape. */
export interface JobPostingPageDto<T> {
  items: T[];
  page: number;
  limit: number;
  hasMore: boolean;
}
