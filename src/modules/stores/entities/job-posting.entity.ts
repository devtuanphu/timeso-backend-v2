import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { Store } from './store.entity';

export enum JobPostingStatus {
  DRAFT = 'DRAFT',
  PUBLISHED = 'PUBLISHED',
  PAUSED = 'PAUSED',
  CLOSED = 'CLOSED',
}

/** One shift inside a posting's work schedule (snapshot, free text label). */
export interface JobPostingWorkShift {
  name: string;
  startTime: string;
  endTime: string;
}

/**
 * The kind of work schedule a posting advertises (Tuyển dụng v2 rework):
 * - SPECIFIC: exact hours (carries exactly one shift with startTime != endTime);
 * - FLEXIBLE: "Có thể làm bất cứ giờ nào, ngày nào" (no days, no shifts);
 * - ROTATING: "Luân phiên ca làm giữa các ngày" (no days, no shifts);
 * - FIXED:    a fixed shift described by label only (no days, no shifts).
 * Optional: legacy rows and older apps omit it, so a schedule without `type`
 * keeps rendering by its days/shifts exactly as before.
 */
export const WORK_SCHEDULE_TYPES = [
  'SPECIFIC',
  'FLEXIBLE',
  'ROTATING',
  'FIXED',
] as const;
export type WorkScheduleType = (typeof WORK_SCHEDULE_TYPES)[number];

/**
 * The posting's declared work schedule, stored as a snapshot in jsonb. `days`
 * are short VN weekday tokens ('T2'..'CN'); `shifts` are owner-authored labels.
 * Not a foreign key to the store's real shift config — a posting advertises
 * intended hours, which must not change if the store later edits its shifts.
 * `type` is optional (absent on legacy rows and older apps).
 */
export interface JobPostingWorkSchedule {
  applySameTime: boolean;
  days: string[];
  shifts: JobPostingWorkShift[];
  type?: WorkScheduleType;
}

/** Allowed interview durations (minutes). DTO validates against this list. */
export const INTERVIEW_DURATIONS = [15, 30, 45, 60, 90, 120] as const;

/**
 * The posting's optional interview schedule (D1). Stored as a jsonb snapshot in
 * Vietnam local time — NEVER a timestamptz — because it is display-only: shown
 * to the applicant on the posting detail and prefilled when the owner schedules
 * an interview. `date` is 'YYYY-MM-DD', `time` is 'HH:mm', both VN wall-clock.
 */
export interface JobInterviewSchedule {
  date: string;
  time: string;
  durationMinutes: number;
  note?: string;
}

/** bigint comes back from pg as a string; the salary bounds fit in a number. */
const bigintToNumber = {
  to: (value: number | null | undefined) => value ?? null,
  from: (value: string | null) =>
    value === null || value === undefined ? null : Number(value),
};

/**
 * A real recruitment posting ("tin tuyển dụng") owned by a store.
 *
 * The position and department are SNAPSHOTS (name + id, no FK), the same parity
 * the job-application `applied_position_id` keeps: a role renamed, moved between
 * departments, or hard-deleted must not retroactively rewrite a posting. Expiry
 * is NOT stored — it is derived read-time from `end_date` against the Vietnam
 * calendar day, so a posting cannot drift expired/open with the host clock. A
 * NULL `end_date` means "Đến khi tắt": the posting has no closing date and never
 * expires by date (only the owner closing/pausing it ends it).
 */
@Entity('store_job_postings')
// Owner list: per-store by status, live rows only.
@Index('idx_job_postings_store_status', ['storeId', 'status'], {
  where: `"deleted_at" IS NULL`,
})
// Staff open list: the published, live rows of a store.
@Index('idx_job_postings_store_open', ['storeId'], {
  where: `"status" = 'PUBLISHED' AND "deleted_at" IS NULL`,
})
// Audit lookup by creator.
@Index('idx_job_postings_creator', ['createdById'], {
  where: `"deleted_at" IS NULL`,
})
export class JobPosting extends BaseEntity {
  @Column({ name: 'store_id', type: 'uuid' })
  storeId: string;

  @ManyToOne(() => Store, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'store_id' })
  store: Store;

  /**
   * Owner account that created the posting. Audit only — authorization is by
   * current store ownership (`stores.owner_account_id`), never this column.
   * Never client-trusted.
   */
  @Column({ name: 'created_by_id', type: 'uuid' })
  createdById: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'created_by_id' })
  createdBy: Account;

  @Column({ type: 'varchar', length: 200 })
  title: string;

  /** StoreRole id snapshot (no FK, parity with job-application applied_position_id). */
  @Column({ name: 'position_id', type: 'uuid' })
  positionId: string;

  @Column({ name: 'position_name', type: 'varchar', length: 120 })
  positionName: string;

  @Column({ name: 'department_id', type: 'uuid', nullable: true })
  departmentId: string | null;

  @Column({ name: 'department_name', type: 'varchar', length: 80, nullable: true })
  departmentName: string | null;

  @Column({ type: 'int' })
  quantity: number;

  @Column({ name: 'job_type', type: 'varchar', length: 20 })
  jobType: string;

  @Column({ name: 'salary_method', type: 'varchar', length: 20 })
  salaryMethod: string;

  /**
   * Salary bounds (Tuyển dụng v2). BOTH nullable now: both NULL = "Thoả thuận",
   * only min = "Từ X", only max = "Đến X". The NOT NULL constraint is dropped in
   * migration_job_postings_salary_nullable.sql, which must run before deploy.
   */
  @Column({
    name: 'salary_min',
    type: 'bigint',
    nullable: true,
    transformer: bigintToNumber,
  })
  salaryMin: number | null;

  @Column({
    name: 'salary_max',
    type: 'bigint',
    nullable: true,
    transformer: bigintToNumber,
  })
  salaryMax: number | null;

  /** `date` comes back from pg as 'YYYY-MM-DD'; typed as string to match. */
  @Column({ name: 'start_date', type: 'date' })
  startDate: string;

  /** NULL = "Đến khi tắt" (no closing date; never expires by date). */
  @Column({ name: 'end_date', type: 'date', nullable: true })
  endDate: string | null;

  @Column({ name: 'work_schedule', type: 'jsonb', nullable: true })
  workSchedule: JobPostingWorkSchedule | null;

  @Column({ type: 'text' })
  description: string;

  @Column({ name: 'min_education', type: 'varchar', length: 40, nullable: true })
  minEducation: string | null;

  @Column({ name: 'min_experience', type: 'smallint', nullable: true })
  minExperience: number | null;

  /**
   * "Bằng cấp, chứng chỉ" — a single free-text line (<=500 chars), optional.
   * Added in migration_job_postings_salary_nullable.sql; null/absent on legacy
   * rows and older apps. Returned to both the owner and staff views.
   */
  @Column({ type: 'varchar', length: 500, nullable: true })
  certificates: string | null;

  // ─── Tuyển dụng v2 (all nullable; legacy rows and older apps omit them) ─────

  /**
   * Age window the posting advertises. Display-only (never blocks applying).
   * Both NULL ("Không yêu cầu") or both set (15..70, min <= max) — the pairing
   * is held by `chk_job_postings_age` in the migration and `assertAgePair`.
   */
  @Column({ name: 'age_min', type: 'smallint', nullable: true })
  ageMin: number | null;

  @Column({ name: 'age_max', type: 'smallint', nullable: true })
  ageMax: number | null;

  /** Subset of GENDER_VALUES ('Nam'/'Nữ'/'Khác'). null/[] = no requirement. */
  @Column({ type: 'jsonb', nullable: true })
  genders: string[] | null;

  /** One of JOB_INDUSTRIES (a stored label snapshot, not an FK). */
  @Column({ type: 'varchar', length: 40, nullable: true })
  industry: string | null;

  /** Relative `/uploads/<uuid>.<ext>` paths (<=5). Never an external URL. */
  @Column({ type: 'jsonb', nullable: true })
  images: string[] | null;

  /** Owner-authored screening questions (<=5). Snapshot; answers index into it. */
  @Column({ name: 'custom_questions', type: 'jsonb', nullable: true })
  customQuestions: string[] | null;

  /** Optional interview schedule (D1), VN wall-clock snapshot. */
  @Column({ name: 'interview_schedule', type: 'jsonb', nullable: true })
  interviewSchedule: JobInterviewSchedule | null;

  /**
   * Lifecycle status. Stored as varchar + CHECK (migration), NOT a pg enum:
   * adding an enum value requires ALTER TYPE, which cannot run in a transaction
   * and is a deploy-ordering hazard (see migration_add_job_applications.sql).
   */
  @Column({ type: 'varchar', length: 16, default: JobPostingStatus.DRAFT })
  status: JobPostingStatus;

  /** Set the first time the posting reaches PUBLISHED, then kept. */
  @Column({ name: 'published_at', type: 'timestamptz', nullable: true })
  publishedAt: Date | null;
}
