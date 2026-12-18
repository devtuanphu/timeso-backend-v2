import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Account } from '../../accounts/entities/account.entity';
import { Store } from './store.entity';
import { JobPosting } from './job-posting.entity';

export enum JobApplicationStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  REJECTED = 'REJECTED',
  CANCELLED = 'CANCELLED',
}

/**
 * A staff account applying to work at a store.
 *
 * This row is a request only: it never creates an `EmployeeProfile`. Membership
 * is created exclusively by the owner accepting the application, which reuses
 * the existing attach flow — the same invariant `docs/staff-self-signup.md`
 * records for store discovery.
 */
@Entity('store_job_applications')
// One open application per (store, account). Partial so a rejected or cancelled
// application can be replaced by a new attempt without dropping the history.
@Index('uq_job_applications_one_pending', ['storeId', 'accountId'], {
  unique: true,
  where: `"status" = 'PENDING' AND "deleted_at" IS NULL`,
})
@Index('idx_job_applications_store_status', ['storeId', 'status'], {
  where: `"deleted_at" IS NULL`,
})
@Index('idx_job_applications_account', ['accountId'], {
  where: `"deleted_at" IS NULL`,
})
@Index('idx_job_applications_retention', ['reviewedAt'], {
  where: `"reviewed_at" IS NOT NULL AND "contact_redacted_at" IS NULL AND "deleted_at" IS NULL`,
})
// Applicant count per posting (owner cards): only rows tied to a live posting.
@Index('idx_job_applications_posting', ['postingId'], {
  where: `"posting_id" IS NOT NULL AND "deleted_at" IS NULL`,
})
export class JobApplication extends BaseEntity {
  @Column({ name: 'store_id', type: 'uuid' })
  storeId: string;

  @ManyToOne(() => Store, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'store_id' })
  store: Store;

  /** The applicant. Not an EmployeeProfile — they are not a member yet. */
  @Column({ name: 'account_id', type: 'uuid' })
  accountId: string;

  @ManyToOne(() => Account, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'account_id' })
  account: Account;

  // Contact details are snapshotted at submission time so the owner sees what
  // was applied with, even if the account is edited afterwards. They are
  // nullable because a daily job clears them once the application has been
  // reviewed for longer than the retention window.
  @Column({ name: 'full_name', type: 'text' })
  fullName: string;

  @Column({ name: 'phone', type: 'text', nullable: true })
  phone: string | null;

  @Column({ name: 'email', type: 'text', nullable: true })
  email: string | null;

  @Column({ name: 'introduction', type: 'text', nullable: true })
  introduction: string | null;

  // Named to match `Account.gender` / `Account.birthday` so acceptance can copy
  // them straight across without a translation layer.
  @Column({ name: 'gender', type: 'text', nullable: true })
  gender: string | null;

  // `date` comes back from pg as 'YYYY-MM-DD', so it is typed as a string
  // rather than repeating Account's inaccurate `Date` declaration.
  @Column({ name: 'birthday', type: 'date', nullable: true })
  birthday: string | null;

  /** Applicant-typed single-line address. Cleared with the contact fields. */
  @Column({ name: 'address', type: 'varchar', length: 255, nullable: true })
  address: string | null;

  /**
   * Bare filename (never a path) of the optional selfie stored under
   * `JOB_APPLICATION_SELFIE_DIR`. Served only through the authenticated
   * selfie route; cleared and the file deleted on withdrawal or retention.
   */
  @Column({ name: 'selfie_path', type: 'varchar', length: 255, nullable: true })
  selfiePath: string | null;

  @Column({
    type: 'enum',
    enum: JobApplicationStatus,
    default: JobApplicationStatus.PENDING,
  })
  status: JobApplicationStatus;

  /** Owner account that accepted or rejected. */
  @Column({ name: 'reviewed_by_id', type: 'uuid', nullable: true })
  reviewedById: string | null;

  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  @Column({ name: 'rejection_reason', type: 'text', nullable: true })
  rejectionReason: string | null;

  /** Profile created when the application was accepted. */
  @Column({ name: 'employee_profile_id', type: 'uuid', nullable: true })
  employeeProfileId: string | null;

  /** Set when the contact fields were cleared by the retention job. */
  @Column({ name: 'contact_redacted_at', type: 'timestamptz', nullable: true })
  contactRedactedAt: Date | null;

  /**
   * R1: the store role the applicant applied for, snapshotted at submission.
   * No FK (snapshot, parity with the scope arrays): a position moved between
   * departments or hard-deleted does not re-scope or break a historical
   * application. Null for applications filed before this field existed (and for
   * stores with no active positions) — those stay owner-only, never shown to a
   * scoped `job_application` approver.
   */
  @Column({ name: 'applied_position_id', type: 'uuid', nullable: true })
  appliedPositionId: string | null;

  /** R1: the role's department at apply time (snapshot, see above). */
  @Column({ name: 'applied_department_id', type: 'uuid', nullable: true })
  appliedDepartmentId: string | null;

  /**
   * The real posting this application answered, when it was filed from a
   * posting detail. FK with ON DELETE SET NULL (the application survives the
   * posting being hard-deleted). Null for a store-level application and for
   * builds released before postings existed. When present the server derived
   * `applied_position_id`/`applied_department_id` from the posting, not the
   * client.
   */
  @Column({ name: 'posting_id', type: 'uuid', nullable: true })
  postingId: string | null;

  // ON DELETE SET NULL: a hard-deleted posting clears the link but keeps the
  // application and its `posting_title` snapshot. Postings are normally only
  // soft-deleted, so this fires only for a manual/admin hard delete.
  @ManyToOne(() => JobPosting, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'posting_id' })
  posting?: JobPosting | null;

  /**
   * The posting title snapshotted at apply time, so the owner's inbox and
   * notification can name the posting even after it is edited, closed, or
   * deleted. varchar(200) mirrors `store_job_postings.title`.
   */
  @Column({ name: 'posting_title', type: 'varchar', length: 200, nullable: true })
  postingTitle: string | null;

  /**
   * Answers to the posting's `custom_questions`, snapshotted at apply time.
   * Each entry pairs the question text (copied from the posting by index, so it
   * survives the owner later editing the questions) with the applicant's answer.
   * Null for store-level applications, postings without questions, and older
   * staff builds. Cleared alongside the other contact fields on redaction.
   */
  @Column({ type: 'jsonb', nullable: true })
  answers: { question: string; answer: string }[] | null;
}
