import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsEnum,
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
  ValidateIf,
} from 'class-validator';
import { EmployeeWorkAssignmentDto } from './add-existing-employee.dto';
import {
  MAX_DISPLAY_NAME_LENGTH,
  sanitizeMultiLine,
  sanitizeSingleLine,
} from '../job-application.text';
import { JobApplicationStatus } from '../entities/job-application.entity';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Matches `store_job_applications.address varchar(255)`. */
export const MAX_ADDRESS_LENGTH = 255;

/** The values both apps already render for a person's gender. */
export const GENDER_VALUES = ['Nam', 'Nữ', 'Khác'] as const;

/**
 * `DD/MM/YYYY` -> `YYYY-MM-DD`, leaving anything else untouched so the format
 * validator below is the single place that rejects bad input.
 */
const toIsoDate = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmedValue = value.trim();
  if (!trimmedValue) return undefined;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmedValue);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : trimmedValue;
};

/**
 * `fullName` reaches the store owner's notification body and push payload, so
 * it is normalised at the boundary rather than only at render time.
 */
const singleLine =
  (maxLength: number) =>
  ({ value }: { value: unknown }) =>
    typeof value === 'string' ? sanitizeSingleLine(value, maxLength) : value;

const multiLine =
  (maxLength: number) =>
  ({ value }: { value: unknown }) =>
    typeof value === 'string' ? sanitizeMultiLine(value, maxLength) : value;

/** Staff-submitted application form. */
export class CreateJobApplicationDto {
  @Transform(singleLine(MAX_DISPLAY_NAME_LENGTH))
  @IsString()
  @MinLength(2)
  @MaxLength(MAX_DISPLAY_NAME_LENGTH)
  fullName: string;

  // Contact number only — it never selects which account gets hired.
  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/[^\d+]/g, '') : value,
  )
  @IsString()
  @Matches(/^\+?\d{8,15}$/, { message: 'Số điện thoại không hợp lệ' })
  phone: string;

  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @MaxLength(160)
  // Empty is "no email"; anything entered must be an address.
  @ValidateIf((dto: { email?: unknown }) => dto.email !== undefined && dto.email !== null && dto.email !== '')
  @IsEmail({}, { message: 'Email không đúng định dạng' })
  email?: string;

  @Transform(multiLine(1000))
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  introduction?: string;

  @Transform(trimmed)
  @IsOptional()
  @IsIn(GENDER_VALUES, { message: 'Giới tính không hợp lệ' })
  gender?: string;

  /**
   * Accepted as the `DD/MM/YYYY` the staff app already uses for a birthday and
   * normalised to the `YYYY-MM-DD` Postgres wants. An ISO date passes through
   * unchanged, so an API client is not forced into the UI's format.
   */
  @Transform(toIsoDate)
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Ngày sinh không hợp lệ' })
  birthday?: string;

  /**
   * Optional so builds released before the field existed keep working. Folded
   * to one safe line; a blank value is treated as absent rather than refused,
   * because a multipart form sends an empty string for an untouched input.
   * Not truncated here: an over-long address is refused by `MaxLength`
   * instead of being silently cut.
   */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string'
      ? sanitizeSingleLine(value, Number.MAX_SAFE_INTEGER) || undefined
      : value,
  )
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(MAX_ADDRESS_LENGTH)
  address?: string;

  /**
   * R1 "Vị trí ứng tuyển". Optional so builds released before the field existed
   * keep working; their applications are owner-only (null snapshot). A multipart
   * form sends an empty string for an untouched input, so a blank value is
   * treated as absent rather than refused. Validated server-side to belong to
   * the store and be active.
   */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsOptional()
  @IsUUID()
  appliedPositionId?: string;

  /**
   * The real posting this application answers, when it was filed from a posting
   * detail. Optional so store-level applications and builds released before
   * postings existed keep working. A blank value (an untouched multipart field)
   * is treated as absent rather than refused.
   *
   * E8 OVERRIDE: when `postingId` is present the server derives
   * `appliedPositionId`/`appliedDepartmentId` FROM THE POSTING and ignores any
   * client `appliedPositionId` — the posting is authoritative for the position.
   *
   * This field is declared because `main.ts` uses
   * `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })`: an
   * undeclared `postingId` on the body would make a new staff build get 400.
   */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsOptional()
  @IsUUID()
  postingId?: string;

  /**
   * Answers to the posting's custom questions, by index (D5). Optional so older
   * staff builds and store-level applications keep working. A multipart form
   * sends this as a JSON string, so a string is parsed to an array; a parse
   * failure leaves the raw string, which @IsArray then rejects (never a 500).
   * The server re-derives the question text from the posting — the client only
   * sends answers — so a tampered question string here is ignored.
   */
  @Transform(({ value }: { value: unknown }) => {
    let parsed: unknown = value;
    if (typeof parsed === 'string') {
      try {
        const json: unknown = JSON.parse(parsed);
        if (Array.isArray(json)) parsed = json;
      } catch {
        // Leave the raw string for @IsArray to reject.
      }
    }
    return Array.isArray(parsed)
      ? parsed.map((item) =>
          typeof item === 'string' ? sanitizeMultiLine(item, 1000) : item,
        )
      : parsed;
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(1000, { each: true })
  answers?: string[];
}

/**
 * R1: the applicant-facing position picker list. An explicit allowlist — never
 * the StoreRole entity, which carries the salary coefficient and allowance.
 */
export interface StoreApplyPositionDto {
  id: string;
  name: string;
  departmentId: string | null;
  departmentName: string | null;
}

/** Owner inbox filter. */
export class ListJobApplicationsQueryDto {
  @IsOptional()
  @IsEnum(JobApplicationStatus)
  status?: JobApplicationStatus;

  /**
   * Restricts the inbox to the applicants of one posting. Declared because the
   * global ValidationPipe forbids non-whitelisted query params; the owner's
   * posting detail sends it.
   */
  @IsOptional()
  @IsUUID()
  postingId?: string;

  // Both bounds are explicit: an unbounded page drives a large OFFSET scan and
  // an unbounded limit drives an arbitrarily large response.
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

/**
 * Owner acceptance. Carries the same work/contract assignment the existing
 * add-employee form already builds, because acceptance delegates to the
 * existing attach flow rather than reimplementing hiring.
 */
export class AcceptJobApplicationDto extends EmployeeWorkAssignmentDto {}

export class RejectJobApplicationDto {
  @Transform(trimmed)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export interface JobApplicationItemDto {
  id: string;
  storeId: string;
  accountId: string;
  fullName: string;
  // Contact fields are null once the retention job has redacted them.
  phone: string | null;
  email: string | null;
  introduction: string | null;
  gender: string | null;
  birthday: string | null;
  status: JobApplicationStatus;
  createdAt: string;
  reviewedAt: string | null;
  rejectionReason: string | null;
  avatarUrl: string | null;
  /** R1: the applied position/department snapshot, resolved to names. */
  appliedPositionName: string | null;
  appliedDepartmentName: string | null;
  /**
   * Ids of the same snapshot (store role / career department). The owner app
   * prefills the hire form with them when the application has no posting.
   */
  appliedPositionId: string | null;
  appliedDepartmentId: string | null;
  /**
   * The posting this application answered, and its title snapshotted at apply
   * time. Null for a store-level application or a legacy build. The title is
   * kept even after the posting is edited, closed, or hard-deleted.
   */
  postingId: string | null;
  postingTitle: string | null;
  /**
   * Answers to the posting's custom questions, snapshotted at apply time.
   * Null for a store-level application, a posting without questions, an older
   * staff build, or once the retention job has redacted the contact fields.
   */
  answers: { question: string; answer: string }[] | null;
  /** Null when not given or once redacted. */
  address: string | null;
  /**
   * `/api/stores/:storeId/job-applications/:id/selfie` when a selfie is on
   * file, else null. Authenticated route; readable by the store owner and the
   * applicant only.
   */
  selfieUrl: string | null;
  /**
   * Set when this applicant already has a profile at this store that has ended
   * — terminated, or soft-deleted when the owner removed them from the list.
   *
   * Accepting such an application revives that profile rather than creating a
   * second one, so the owner is deciding a rehire, not a new hire, and the card
   * says so.
   */
  formerEmployment: FormerEmployment | null;
}

/** Attendance of a past stint, summed over its monthly rows. */
export interface FormerEmploymentRecord {
  completedShifts: number;
  lateArrivals: number;
  unauthorizedLeaves: number;
}

/**
 * What the store already knows about an applicant who worked here before.
 *
 * None of it is new exposure — the owner can see all of it on the deleted
 * employee screen. It is surfaced on the application card because that is
 * where the rehire decision is actually made.
 */
export interface FormerEmployment {
  joinedAt: string | null;
  leftAt: string | null;
  /** e.g. "Hết hạn hợp đồng", "Đuổi việc". Null when none was recorded. */
  terminationReason: string | null;
  /** Null when the stint produced no monthly summary rows. */
  record: FormerEmploymentRecord | null;
}

export interface MyJobApplicationDto {
  id: string;
  storeId: string;
  /**
   * Included so the applicant's own history is readable. Without it the list
   * could only show store ids, which say nothing to the person who applied.
   */
  storeName: string;
  storeAddress: string | null;
  status: JobApplicationStatus;
  createdAt: string;
}
