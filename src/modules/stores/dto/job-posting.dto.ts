import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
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
import {
  JobPostingStatus,
  JobPostingWorkSchedule,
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
}

/**
 * Create a posting. Cross-field rules (salaryMax >= salaryMin, endDate >=
 * startDate, publishing an expired posting) are enforced in the service, which
 * raises JOB_POSTING_INVALID_RANGE / JOB_POSTING_EXPIRED.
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

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SALARY)
  salaryMin: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_SALARY)
  salaryMax: number;

  @Transform(toIsoDate)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày bắt đầu không hợp lệ' })
  startDate: string;

  @Transform(toIsoDate)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày kết thúc không hợp lệ' })
  endDate: string;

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
  createdById: string;
  title: string;
  positionId: string;
  positionName: string;
  departmentId: string | null;
  departmentName: string | null;
  quantity: number;
  jobType: string;
  salaryMethod: string;
  salaryMin: number;
  salaryMax: number;
  startDate: string;
  endDate: string;
  workSchedule: JobPostingWorkSchedule | null;
  description: string;
  minEducation: string | null;
  minExperience: number | null;
  status: JobPostingStatus;
  publishedAt: string | null;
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
  salaryMin: number;
  salaryMax: number;
  startDate: string;
  endDate: string;
  workSchedule: JobPostingWorkSchedule | null;
  description: string;
  minEducation: string | null;
  minExperience: number | null;
  publishedAt: string | null;
}

/** Paginated page, matching the job-application list shape. */
export interface JobPostingPageDto<T> {
  items: T[];
  page: number;
  limit: number;
  hasMore: boolean;
}
