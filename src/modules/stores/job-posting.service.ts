import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { vnDateString } from '../../common/utils/vn-calendar';
import {
  JobInterviewSchedule,
  JobPosting,
  JobPostingStatus,
  JobPostingWorkSchedule,
} from './entities/job-posting.entity';
import {
  JobApplication,
  JobApplicationStatus,
} from './entities/job-application.entity';
import { Store, StoreStatus } from './entities/store.entity';
import { StoreRole } from './entities/store-role.entity';
import { StoreDepartment } from './entities/store-department.entity';
import {
  ChangeJobPostingStatusDto,
  CreateJobPostingDto,
  InterviewScheduleDto,
  JobPostingPageDto,
  JobPostingView,
  ListJobPostingsQueryDto,
  ListOpenJobPostingsQueryDto,
  OwnerJobPostingDto,
  StaffJobPostingDto,
  UpdateJobPostingDto,
  WorkScheduleDto,
} from './dto/job-posting.dto';

/** Store fields the owner card/detail needs (D6). */
interface StoreMeta {
  name: string;
  avatarUrl: string | null;
  addressLine: string | null;
}

/** Applications that occupy one of a posting's slots (F10: excludes REJECTED/CANCELLED). */
const ACTIVE_APPLICATION_STATUSES = [
  JobApplicationStatus.PENDING,
  JobApplicationStatus.ACCEPTED,
];

/** The most live, non-deleted postings one store may hold (R5). */
const MAX_POSTINGS_PER_STORE = 50;

/**
 * Status transitions the owner may make. Anything not listed (including any
 * transition out of CLOSED, or back to DRAFT) is refused. A re-publish is
 * PAUSED -> PUBLISHED.
 */
const ALLOWED_TRANSITIONS: Record<JobPostingStatus, JobPostingStatus[]> = {
  [JobPostingStatus.DRAFT]: [JobPostingStatus.PUBLISHED, JobPostingStatus.CLOSED],
  [JobPostingStatus.PUBLISHED]: [
    JobPostingStatus.PAUSED,
    JobPostingStatus.CLOSED,
  ],
  [JobPostingStatus.PAUSED]: [
    JobPostingStatus.PUBLISHED,
    JobPostingStatus.CLOSED,
  ],
  [JobPostingStatus.CLOSED]: [],
};

/**
 * Real recruitment postings ("tin tuyển dụng").
 *
 * A separate service (like JobApplicationService): it owns only the posting
 * and store repositories and resolves StoreRole/StoreDepartment/JobApplication
 * through the posting repo's manager rather than widening the constructor.
 * Owner writes are authorized here by current store ownership — never by
 * `created_by_id` — and the controller's StoreOwnerOnlyGuard enforces the same
 * on the decorated routes.
 */
@Injectable()
export class JobPostingService {
  constructor(
    @InjectRepository(JobPosting)
    private readonly postingRepository: Repository<JobPosting>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
  ) {}

  private storeRoleRepository(): Repository<StoreRole> {
    return this.postingRepository.manager.getRepository(StoreRole);
  }

  private departmentRepository(): Repository<StoreDepartment> {
    return this.postingRepository.manager.getRepository(StoreDepartment);
  }

  private applicationRepository(): Repository<JobApplication> {
    return this.postingRepository.manager.getRepository(JobApplication);
  }

  /** Local owner check: this service owns its own authorization. */
  private async assertStoreOwner(
    storeId: string,
    ownerAccountId: string,
  ): Promise<Store> {
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      // avatarUrl/addressLine feed the owner card header (D6).
      select: ['id', 'ownerAccountId', 'name', 'status', 'avatarUrl', 'addressLine'],
    });
    if (!store) throw new NotFoundException('Cửa hàng không tồn tại');
    if (!ownerAccountId || store.ownerAccountId !== ownerAccountId) {
      throw new ForbiddenException({
        code: 'STORE_OWNER_REQUIRED',
        message: 'Chỉ chủ cửa hàng mới được thực hiện thao tác này',
      });
    }
    return store;
  }

  // ─── owner: write ─────────────────────────────────────────────────────────

  async create(
    storeId: string,
    ownerAccountId: string,
    dto: CreateJobPostingDto,
  ): Promise<OwnerJobPostingDto> {
    const store = await this.assertStoreOwner(storeId, ownerAccountId);

    // null = "Đến khi tắt" (no closing date); undefined (older client omitting
    // it) collapses to null here too.
    const endDate = dto.endDate ?? null;
    // Both salary bounds are optional now (both null = "Thoả thuận").
    const salaryMin = dto.salaryMin ?? null;
    const salaryMax = dto.salaryMax ?? null;
    this.assertRanges(salaryMin, salaryMax, dto.startDate, endDate);
    this.assertSchedule(dto.workSchedule);
    const { positionName, departmentId, departmentName } =
      await this.resolvePosition(storeId, dto.positionId);

    // R5: count-then-insert. Two concurrent creates can momentarily reach 51;
    // that is an accepted trade-off (no advisory lock for a soft cap).
    // CLOSED postings are history, not live ads: counting them would block a
    // store from posting again once it had closed 50 old ads over time.
    const live = await this.postingRepository.count({
      where: { storeId, status: Not(JobPostingStatus.CLOSED) },
    });
    if (live >= MAX_POSTINGS_PER_STORE) {
      throw new ConflictException({
        code: 'JOB_POSTING_LIMIT_REACHED',
        message: `Mỗi cửa hàng chỉ được giữ tối đa ${MAX_POSTINGS_PER_STORE} tin tuyển dụng chưa đóng. Hãy đóng hoặc xoá bớt tin cũ.`,
      });
    }

    const ageMin = dto.ageMin ?? null;
    const ageMax = dto.ageMax ?? null;
    this.assertAgePair(ageMin, ageMax);
    const interviewSchedule = normalizeInterview(dto.interviewSchedule);

    const status = dto.status ?? JobPostingStatus.DRAFT;
    if (status === JobPostingStatus.PUBLISHED) {
      this.assertNotExpired(endDate);
      this.assertInterviewNotPast(interviewSchedule);
      this.assertHasImage(dto.images);
    }

    const saved = await this.postingRepository.save(
      this.postingRepository.create({
        storeId,
        createdById: ownerAccountId,
        title: dto.title,
        positionId: dto.positionId,
        positionName,
        departmentId,
        departmentName,
        quantity: dto.quantity,
        jobType: dto.jobType,
        salaryMethod: dto.salaryMethod,
        salaryMin,
        salaryMax,
        startDate: dto.startDate,
        // null = "Đến khi tắt" (no closing date).
        endDate: dto.endDate ?? null,
        workSchedule: normalizeSchedule(dto.workSchedule),
        description: dto.description,
        minEducation: dto.minEducation ?? null,
        minExperience: dto.minExperience ?? null,
        certificates: normalizeText(dto.certificates),
        ageMin,
        ageMax,
        genders: normalizeStringArray(dto.genders),
        industry: dto.industry ?? null,
        images: normalizeStringArray(dto.images),
        customQuestions: normalizeStringArray(dto.customQuestions),
        interviewSchedule,
        status,
        publishedAt: status === JobPostingStatus.PUBLISHED ? new Date() : null,
      }),
    );

    return this.toOwnerItem(saved, storeMetaOf(store), 0);
  }

  /**
   * D3: owner-only image upload. The multer config already rejects non-JPEG/PNG
   * and oversized/too-many files with a 400; this returns the relative public
   * paths the CreateJobPostingDto `images` allowlist accepts. No posting row is
   * touched — the owner attaches the returned paths on create/update.
   */
  async uploadImages(
    storeId: string,
    ownerAccountId: string,
    files: Express.Multer.File[] | undefined,
  ): Promise<{ paths: string[] }> {
    await this.assertStoreOwner(storeId, ownerAccountId);
    if (!files?.length) {
      throw new BadRequestException({
        code: 'JOB_POSTING_IMAGE_REQUIRED',
        message: 'Vui lòng chọn ít nhất một ảnh.',
      });
    }
    return { paths: files.map((file) => `/uploads/${file.filename}`) };
  }

  async update(
    storeId: string,
    ownerAccountId: string,
    postingId: string,
    dto: UpdateJobPostingDto,
  ): Promise<OwnerJobPostingDto> {
    const store = await this.assertStoreOwner(storeId, ownerAccountId);
    const posting = await this.loadOwned(storeId, postingId);

    if (posting.status === JobPostingStatus.CLOSED) {
      throw new ConflictException({
        code: 'JOB_POSTING_CLOSED',
        message: 'Tin tuyển dụng đã đóng, không thể chỉnh sửa.',
      });
    }

    // Merge then re-validate: a partial edit must not leave an invalid pair
    // (e.g. a new salaryMax below the untouched salaryMin). Salary uses the
    // undefined-vs-null rule like endDate (NOT `??`): undefined keeps the stored
    // value, explicit null clears it ("Thoả thuận"). `??` would turn a cleared
    // bound (null) into "keep", and `null < n` would coerce to 0 in the range
    // check and wrongly reject a one-sided "Từ X".
    const salaryMin = dto.salaryMin === undefined ? posting.salaryMin : dto.salaryMin;
    const salaryMax = dto.salaryMax === undefined ? posting.salaryMax : dto.salaryMax;
    const startDate = dto.startDate ?? posting.startDate;
    // undefined = keep the stored date; null = clear it ("Đến khi tắt"); a
    // string sets it. `?? posting.endDate` is wrong here: it would treat an
    // explicit null (owner turning on "Đến khi tắt") as "keep".
    const endDate = dto.endDate === undefined ? posting.endDate : dto.endDate;
    this.assertRanges(salaryMin, salaryMax, startDate, endDate);

    posting.salaryMin = salaryMin;
    posting.salaryMax = salaryMax;
    posting.startDate = startDate;
    posting.endDate = endDate;
    if (dto.title !== undefined) posting.title = dto.title;
    if (dto.quantity !== undefined) posting.quantity = dto.quantity;
    if (dto.jobType !== undefined) posting.jobType = dto.jobType;
    if (dto.salaryMethod !== undefined) posting.salaryMethod = dto.salaryMethod;
    if (dto.description !== undefined) posting.description = dto.description;
    if (dto.minEducation !== undefined) {
      posting.minEducation = dto.minEducation ?? null;
    }
    if (dto.minExperience !== undefined) {
      posting.minExperience = dto.minExperience ?? null;
    }
    if (dto.certificates !== undefined) {
      posting.certificates = normalizeText(dto.certificates);
    }
    if (dto.workSchedule !== undefined) {
      this.assertSchedule(dto.workSchedule);
      posting.workSchedule = normalizeSchedule(dto.workSchedule);
    }
    // Tuyển dụng v2: undefined = keep, null = clear, value = set.
    if (dto.ageMin !== undefined) posting.ageMin = dto.ageMin ?? null;
    if (dto.ageMax !== undefined) posting.ageMax = dto.ageMax ?? null;
    // Re-validate the age PAIR on the merged values, so a partial edit cannot
    // leave one bound set and the other null, or min > max.
    this.assertAgePair(posting.ageMin, posting.ageMax);
    if (dto.genders !== undefined) {
      posting.genders = normalizeStringArray(dto.genders);
    }
    if (dto.industry !== undefined) posting.industry = dto.industry ?? null;
    if (dto.images !== undefined) {
      const nextImages = normalizeStringArray(dto.images);
      // A posting candidates can see (or that resumes without a publish check)
      // must not lose its last image. One that never had any — created before
      // the image rule — stays editable as it is.
      if (
        (posting.status === JobPostingStatus.PUBLISHED ||
          posting.status === JobPostingStatus.PAUSED) &&
        posting.images?.length
      ) {
        this.assertHasImage(nextImages);
      }
      posting.images = nextImages;
    }
    if (dto.customQuestions !== undefined) {
      posting.customQuestions = normalizeStringArray(dto.customQuestions);
    }
    const previousInterviewDate = posting.interviewSchedule?.date ?? null;
    if (dto.interviewSchedule !== undefined) {
      posting.interviewSchedule = normalizeInterview(dto.interviewSchedule);
    }
    // A published posting must not be given a NEW past interview date. An
    // unchanged date is left alone: once the interview day passes, the owner
    // must still be able to edit other fields (older builds never send
    // interviewSchedule at all, so checking the stored value would lock them out).
    if (
      posting.status === JobPostingStatus.PUBLISHED &&
      posting.interviewSchedule &&
      posting.interviewSchedule.date !== previousInterviewDate
    ) {
      this.assertInterviewNotPast(posting.interviewSchedule);
    }
    // Re-snapshot the position only if it actually changed.
    if (dto.positionId !== undefined && dto.positionId !== posting.positionId) {
      const resolved = await this.resolvePosition(storeId, dto.positionId);
      posting.positionId = dto.positionId;
      posting.positionName = resolved.positionName;
      posting.departmentId = resolved.departmentId;
      posting.departmentName = resolved.departmentName;
    }

    const saved = await this.postingRepository.save(posting);
    const applicantCount = (await this.applicantCounts([saved.id])).get(saved.id) ?? 0;
    return this.toOwnerItem(saved, storeMetaOf(store), applicantCount);
  }

  async changeStatus(
    storeId: string,
    ownerAccountId: string,
    postingId: string,
    dto: ChangeJobPostingStatusDto,
  ): Promise<OwnerJobPostingDto> {
    const store = await this.assertStoreOwner(storeId, ownerAccountId);
    const posting = await this.loadOwned(storeId, postingId);

    const target = dto.status;
    if (!ALLOWED_TRANSITIONS[posting.status].includes(target)) {
      throw new ConflictException({
        code: 'JOB_POSTING_INVALID_TRANSITION',
        message: 'Không thể chuyển trạng thái tin tuyển dụng như vậy.',
      });
    }
    if (target === JobPostingStatus.PUBLISHED) {
      // loadOwned returns the full row, so age/interview are present here.
      this.assertNotExpired(posting.endDate);
      this.assertAgePair(posting.ageMin, posting.ageMax);
      this.assertInterviewNotPast(posting.interviewSchedule);
      // First publish needs an image. Resuming a PAUSED posting does not: it
      // may have gone live before the image rule existed.
      if (posting.status === JobPostingStatus.DRAFT) {
        this.assertHasImage(posting.images);
      }
    }

    const patch: Partial<JobPosting> = { status: target };
    // published_at is stamped once, on the first time the posting goes live.
    if (target === JobPostingStatus.PUBLISHED && !posting.publishedAt) {
      patch.publishedAt = new Date();
    }

    // Conditional UPDATE guarding the current status: a concurrent status
    // change (or soft delete) affects zero rows and is reported, never silently
    // overwritten.
    const result = await this.postingRepository.update(
      { id: postingId, status: posting.status, deletedAt: IsNull() },
      patch,
    );
    if (!result.affected) {
      throw new ConflictException({
        code: 'JOB_POSTING_INVALID_TRANSITION',
        message: 'Trạng thái tin tuyển dụng vừa thay đổi, vui lòng tải lại.',
      });
    }

    const fresh = await this.loadOwned(storeId, postingId);
    const applicantCount = (await this.applicantCounts([postingId])).get(postingId) ?? 0;
    return this.toOwnerItem(fresh, storeMetaOf(store), applicantCount);
  }

  async remove(
    storeId: string,
    ownerAccountId: string,
    postingId: string,
  ): Promise<{ id: string; deleted: true }> {
    await this.assertStoreOwner(storeId, ownerAccountId);
    await this.loadOwned(storeId, postingId);
    await this.postingRepository.softDelete({ id: postingId, storeId });
    return { id: postingId, deleted: true };
  }

  // ─── owner: read ──────────────────────────────────────────────────────────

  /**
   * C1: every live posting of a store the CALLER CURRENTLY OWNS, across stores.
   * Scoped by `stores.owner_account_id`, not `created_by_id` — ownership is the
   * authorization concept everywhere else, and a posting created by a previous
   * owner still belongs to whoever owns the store now.
   */
  async listMine(
    ownerAccountId: string,
    query: ListJobPostingsQueryDto,
  ): Promise<JobPostingPageDto<OwnerJobPostingDto>> {
    if (!ownerAccountId) {
      return { items: [], page: query.page, limit: query.limit, hasMore: false };
    }
    const builder = this.postingRepository
      .createQueryBuilder('p')
      .innerJoin(
        Store,
        's',
        's.id = p.store_id AND s.owner_account_id = :owner AND s.deleted_at IS NULL',
        { owner: ownerAccountId },
      )
      .where('p.deleted_at IS NULL');
    applyViewFilter(builder, query.view);

    const rows = await builder
      .orderBy('p.updated_at', 'DESC')
      .addOrderBy('p.id', 'DESC')
      .offset((query.page - 1) * query.limit)
      .limit(query.limit + 1)
      .getMany();

    const page = rows.slice(0, query.limit);
    const storeMetas = await this.storesMetaOf(
      [...new Set(page.map((row) => row.storeId))],
    );
    return this.toOwnerPage(
      page,
      rows.length > query.limit,
      query,
      (storeId) =>
        storeMetas.get(storeId) ?? { name: '', avatarUrl: null, addressLine: null },
    );
  }

  async listForStore(
    storeId: string,
    ownerAccountId: string,
    query: ListJobPostingsQueryDto,
  ): Promise<JobPostingPageDto<OwnerJobPostingDto>> {
    const store = await this.assertStoreOwner(storeId, ownerAccountId);
    const builder = this.postingRepository
      .createQueryBuilder('p')
      .where('p.store_id = :storeId', { storeId })
      .andWhere('p.deleted_at IS NULL');
    applyViewFilter(builder, query.view);

    const rows = await builder
      .orderBy('p.updated_at', 'DESC')
      .addOrderBy('p.id', 'DESC')
      .offset((query.page - 1) * query.limit)
      .limit(query.limit + 1)
      .getMany();

    const page = rows.slice(0, query.limit);
    const meta = storeMetaOf(store);
    return this.toOwnerPage(page, rows.length > query.limit, query, () => meta);
  }

  async getForOwner(
    storeId: string,
    ownerAccountId: string,
    postingId: string,
  ): Promise<OwnerJobPostingDto> {
    const store = await this.assertStoreOwner(storeId, ownerAccountId);
    const posting = await this.loadOwned(storeId, postingId);
    const applicantCount = (await this.applicantCounts([postingId])).get(postingId) ?? 0;
    return this.toOwnerItem(posting, storeMetaOf(store), applicantCount);
  }

  // ─── staff: read (open postings only) ─────────────────────────────────────

  /**
   * E6: any authenticated user may read, provided the store is ACTIVE and not
   * soft-deleted (else 404). Only PUBLISHED, non-expired, live postings — the
   * allowlist view, never the owner columns or the StoreRole coefficient.
   */
  async listOpenForStaff(
    storeId: string,
    query: ListOpenJobPostingsQueryDto,
  ): Promise<JobPostingPageDto<StaffJobPostingDto>> {
    await this.assertActiveStore(storeId);
    const today = vnDateString();

    const rows = await this.postingRepository
      .createQueryBuilder('p')
      .where('p.store_id = :storeId', { storeId })
      .andWhere('p.status = :status', { status: JobPostingStatus.PUBLISHED })
      .andWhere('p.deleted_at IS NULL')
      // null end date ("Đến khi tắt") is always open; a dated posting is open
      // until its closing day (VN).
      .andWhere('(p.end_date IS NULL OR p.end_date >= :today)', { today })
      .orderBy('p.published_at', 'DESC')
      .addOrderBy('p.id', 'DESC')
      .offset((query.page - 1) * query.limit)
      .limit(query.limit + 1)
      .getMany();

    return {
      items: rows.slice(0, query.limit).map((row) => this.toStaffItem(row)),
      page: query.page,
      limit: query.limit,
      hasMore: rows.length > query.limit,
    };
  }

  async getOpenForStaff(
    storeId: string,
    postingId: string,
  ): Promise<StaffJobPostingDto> {
    await this.assertActiveStore(storeId);
    const posting = await this.postingRepository.findOne({
      where: {
        id: postingId,
        storeId,
        status: JobPostingStatus.PUBLISHED,
      },
    });
    // null end date ("Đến khi tắt") never expires; only a dated posting past its
    // closing day is treated as closed.
    if (!posting || (posting.endDate !== null && posting.endDate < vnDateString())) {
      throw new NotFoundException({
        code: 'JOB_POSTING_NOT_FOUND',
        message: 'Tin tuyển dụng không tồn tại hoặc đã đóng.',
      });
    }
    return this.toStaffItem(posting);
  }

  // ─── shared helpers ───────────────────────────────────────────────────────

  private async assertActiveStore(storeId: string): Promise<void> {
    const store = await this.storeRepository.findOne({
      where: { id: storeId },
      select: ['id', 'status'],
    });
    if (!store || store.status !== StoreStatus.ACTIVE) {
      throw new NotFoundException('Cửa hàng không tồn tại');
    }
  }

  /** Loads a live posting the owner's store owns, or 404. */
  private async loadOwned(
    storeId: string,
    postingId: string,
  ): Promise<JobPosting> {
    const posting = await this.postingRepository.findOne({
      where: { id: postingId, storeId },
    });
    if (!posting) {
      throw new NotFoundException({
        code: 'JOB_POSTING_NOT_FOUND',
        message: 'Tin tuyển dụng không tồn tại.',
      });
    }
    return posting;
  }

  /** Validates the position belongs to the store and is active; snapshots names. */
  private async resolvePosition(
    storeId: string,
    positionId: string,
  ): Promise<{
    positionName: string;
    departmentId: string | null;
    departmentName: string | null;
  }> {
    const role = await this.storeRoleRepository().findOne({
      where: { id: positionId, storeId, isActive: true },
      select: ['id', 'name', 'departmentId'],
    });
    if (!role) {
      throw new BadRequestException({
        code: 'JOB_POSTING_POSITION_INVALID',
        message: 'Vị trí tuyển dụng không hợp lệ.',
      });
    }
    let departmentName: string | null = null;
    if (role.departmentId) {
      const dept = await this.departmentRepository().findOne({
        where: { id: role.departmentId },
        select: ['id', 'name'],
      });
      departmentName = dept?.name ?? null;
    }
    return {
      positionName: role.name,
      departmentId: role.departmentId ?? null,
      departmentName,
    };
  }

  private assertRanges(
    salaryMin: number | null,
    salaryMax: number | null,
    startDate: string,
    endDate: string | null,
  ): void {
    // Salary: compare only when BOTH bounds are set — a one-sided "Từ X"/"Đến X"
    // or "Thoả thuận" (both null) has no pair to order. `null < n` coerces null
    // to 0 and would wrongly reject "Từ 35.000", so the null guard is essential.
    const salaryInvalid =
      salaryMin !== null && salaryMax !== null && salaryMax < salaryMin;
    // endDate null ("Đến khi tắt") has no closing day, so the end>=start check
    // is skipped in that case.
    if (salaryInvalid || (endDate !== null && endDate < startDate)) {
      throw new BadRequestException({
        code: 'JOB_POSTING_INVALID_RANGE',
        message:
          'Khoảng lương hoặc khoảng thời gian tuyển dụng không hợp lệ.',
      });
    }
  }

  /**
   * A 'SPECIFIC' schedule ("Giờ cụ thể") must carry exactly one shift whose
   * start and end differ (an overnight start > end is allowed). The other kinds
   * (FLEXIBLE/ROTATING/FIXED) and a typeless legacy schedule are not constrained
   * here. Called on create and on any update that sends a schedule.
   */
  private assertSchedule(schedule: WorkScheduleDto | undefined): void {
    if (!schedule || schedule.type !== 'SPECIFIC') return;
    const [shift, ...rest] = schedule.shifts;
    if (!shift || rest.length > 0 || shift.startTime === shift.endTime) {
      throw new BadRequestException({
        code: 'JOB_POSTING_INVALID_SCHEDULE',
        message: 'Ca giờ cụ thể cần đúng một khung giờ hợp lệ.',
      });
    }
  }

  private assertNotExpired(endDate: string | null): void {
    // null = "Đến khi tắt": never expires by date, so publishing is always
    // allowed. Explicit guard, not a reliance on null<string coercion.
    if (endDate !== null && endDate < vnDateString()) {
      throw new BadRequestException({
        code: 'JOB_POSTING_EXPIRED',
        message: 'Tin tuyển dụng đã hết hạn, không thể đăng.',
      });
    }
  }

  /** One grouped count for a page of postings (no N+1). */
  private async applicantCounts(
    postingIds: string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (!postingIds.length) return counts;
    const rows = await this.applicationRepository()
      .createQueryBuilder('a')
      .select('a.posting_id', 'postingId')
      .addSelect('COUNT(*)', 'count')
      .where('a.posting_id IN (:...postingIds)', { postingIds })
      .andWhere('a.status IN (:...statuses)', {
        statuses: ACTIVE_APPLICATION_STATUSES,
      })
      .andWhere('a.deleted_at IS NULL')
      .groupBy('a.posting_id')
      .getRawMany<{ postingId: string; count: string }>();
    for (const row of rows) {
      counts.set(row.postingId, Number(row.count) || 0);
    }
    return counts;
  }

  /** One query for every store's card meta (D6, no N+1). */
  private async storesMetaOf(
    storeIds: string[],
  ): Promise<Map<string, StoreMeta>> {
    const metas = new Map<string, StoreMeta>();
    if (!storeIds.length) return metas;
    const stores = await this.storeRepository.find({
      where: { id: In(storeIds) },
      select: ['id', 'name', 'avatarUrl', 'addressLine'],
    });
    for (const store of stores) metas.set(store.id, storeMetaOf(store));
    return metas;
  }

  private async toOwnerPage(
    page: JobPosting[],
    hasMore: boolean,
    query: { page: number; limit: number },
    storeMetaFor: (storeId: string) => StoreMeta,
  ): Promise<JobPostingPageDto<OwnerJobPostingDto>> {
    const counts = await this.applicantCounts(page.map((row) => row.id));
    return {
      items: page.map((row) =>
        this.toOwnerItem(row, storeMetaFor(row.storeId), counts.get(row.id) ?? 0),
      ),
      page: query.page,
      limit: query.limit,
      hasMore,
    };
  }

  /** Age pairing: both null, or both set with min <= max (bounds by the DTO). */
  private assertAgePair(ageMin: number | null, ageMax: number | null): void {
    const bothNull = ageMin === null && ageMax === null;
    const bothSet = ageMin !== null && ageMax !== null;
    if (!bothNull && !bothSet) {
      throw new BadRequestException({
        code: 'JOB_POSTING_INVALID_AGE',
        message: 'Tuổi tối thiểu và tối đa phải cùng có hoặc cùng bỏ trống.',
      });
    }
    if (bothSet && (ageMin as number) > (ageMax as number)) {
      throw new BadRequestException({
        code: 'JOB_POSTING_INVALID_AGE',
        message: 'Tuổi tối thiểu không được lớn hơn tuổi tối đa.',
      });
    }
  }

  /** Going live requires at least one image. */
  private assertHasImage(images: string[] | null | undefined): void {
    if (!images?.length) {
      throw new BadRequestException({
        code: 'JOB_POSTING_PUBLISH_IMAGE_REQUIRED',
        message: 'Vui lòng thêm ít nhất 1 hình ảnh trước khi đăng tin.',
      });
    }
  }

  /** A published posting's interview date may not be in the past (VN day). */
  private assertInterviewNotPast(
    schedule: JobInterviewSchedule | null,
  ): void {
    if (schedule && schedule.date < vnDateString()) {
      throw new BadRequestException({
        code: 'JOB_POSTING_INTERVIEW_PAST',
        message: 'Ngày phỏng vấn không được ở trong quá khứ.',
      });
    }
  }

  private isExpired(posting: JobPosting): boolean {
    // null end date ("Đến khi tắt") never expires by date.
    return (
      posting.status === JobPostingStatus.PUBLISHED &&
      posting.endDate !== null &&
      posting.endDate < vnDateString()
    );
  }

  private toOwnerItem(
    posting: JobPosting,
    storeMeta: StoreMeta,
    applicantCount: number,
  ): OwnerJobPostingDto {
    return {
      id: posting.id,
      storeId: posting.storeId,
      storeName: storeMeta.name,
      storeAvatarUrl: storeMeta.avatarUrl,
      storeAddress: storeMeta.addressLine,
      createdById: posting.createdById,
      title: posting.title,
      positionId: posting.positionId,
      positionName: posting.positionName,
      departmentId: posting.departmentId,
      departmentName: posting.departmentName,
      quantity: posting.quantity,
      jobType: posting.jobType,
      salaryMethod: posting.salaryMethod,
      salaryMin: posting.salaryMin,
      salaryMax: posting.salaryMax,
      startDate: posting.startDate,
      endDate: posting.endDate,
      workSchedule: posting.workSchedule,
      description: posting.description,
      minEducation: posting.minEducation,
      minExperience: posting.minExperience,
      certificates: posting.certificates ?? null,
      status: posting.status,
      publishedAt: posting.publishedAt
        ? posting.publishedAt.toISOString()
        : null,
      ageMin: posting.ageMin ?? null,
      ageMax: posting.ageMax ?? null,
      genders: posting.genders ?? null,
      industry: posting.industry ?? null,
      images: posting.images ?? null,
      customQuestions: posting.customQuestions ?? null,
      interviewSchedule: posting.interviewSchedule ?? null,
      isExpired: this.isExpired(posting),
      applicantCount,
      createdAt: posting.createdAt.toISOString(),
      updatedAt: posting.updatedAt.toISOString(),
    };
  }

  private toStaffItem(posting: JobPosting): StaffJobPostingDto {
    return {
      id: posting.id,
      storeId: posting.storeId,
      title: posting.title,
      positionName: posting.positionName,
      departmentName: posting.departmentName,
      quantity: posting.quantity,
      jobType: posting.jobType,
      salaryMethod: posting.salaryMethod,
      salaryMin: posting.salaryMin,
      salaryMax: posting.salaryMax,
      startDate: posting.startDate,
      endDate: posting.endDate,
      workSchedule: posting.workSchedule,
      description: posting.description,
      minEducation: posting.minEducation,
      minExperience: posting.minExperience,
      certificates: posting.certificates ?? null,
      publishedAt: posting.publishedAt
        ? posting.publishedAt.toISOString()
        : null,
      ageMin: posting.ageMin ?? null,
      ageMax: posting.ageMax ?? null,
      genders: posting.genders ?? null,
      industry: posting.industry ?? null,
      images: posting.images ?? null,
      customQuestions: posting.customQuestions ?? null,
      interviewSchedule: posting.interviewSchedule ?? null,
    };
  }
}

/** Adds the R3 view filter to an owner list query builder. */
function applyViewFilter(
  builder: import('typeorm').SelectQueryBuilder<JobPosting>,
  view: JobPostingView,
): void {
  if (view === 'draft') {
    builder.andWhere('p.status = :draft', { draft: JobPostingStatus.DRAFT });
  } else if (view === 'closed') {
    builder.andWhere('p.status = :closed', { closed: JobPostingStatus.CLOSED });
  } else {
    builder.andWhere('p.status IN (:...active)', {
      active: [JobPostingStatus.PUBLISHED, JobPostingStatus.PAUSED],
    });
  }
}

/** Builds the owner card meta from a store row (avatar/address are nullable). */
function storeMetaOf(store: Store): StoreMeta {
  return {
    name: store.name,
    avatarUrl: store.avatarUrl ?? null,
    addressLine: store.addressLine ?? null,
  };
}

/**
 * An array field to its stored jsonb shape: a fresh copy when non-empty, else
 * null. An empty array ("Không yêu cầu" / no questions / no images) is stored
 * as null so the three "unset" encodings (undefined, [], null) collapse to one.
 */
function normalizeStringArray(value: string[] | null | undefined): string[] | null {
  return Array.isArray(value) && value.length ? [...value] : null;
}

/** Strips the interview DTO wrapper to the stored jsonb shape, or null. */
function normalizeInterview(
  schedule: InterviewScheduleDto | null | undefined,
): JobInterviewSchedule | null {
  if (!schedule) return null;
  const normalized: JobInterviewSchedule = {
    date: schedule.date,
    time: schedule.time,
    durationMinutes: schedule.durationMinutes,
  };
  if (schedule.note) normalized.note = schedule.note;
  return normalized;
}

/** Strips the DTO class wrapper to the stored jsonb shape. */
function normalizeSchedule(
  schedule: WorkScheduleDto | undefined,
): JobPostingWorkSchedule | null {
  if (!schedule) return null;
  const normalized: JobPostingWorkSchedule = {
    applySameTime: schedule.applySameTime,
    days: [...schedule.days],
    shifts: schedule.shifts.map((shift) => ({
      name: shift.name,
      startTime: shift.startTime,
      endTime: shift.endTime,
    })),
  };
  // Keep `type` only when the client sent it, so a typeless legacy payload
  // round-trips unchanged (older owner builds keep showing days/shifts).
  if (schedule.type) {
    normalized.type = schedule.type as JobPostingWorkSchedule['type'];
  }
  return normalized;
}

/** A single-line free-text field to its stored shape: trimmed non-empty, else null. */
function normalizeText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}
