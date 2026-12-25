import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { isAppReadOnlyMode } from '../../common/utils/app-read-only-mode';
import { isLocalApiOnly } from '../../app-runtime.config';
import { StoresService } from './stores.service';
import { DistributedLockService } from './distributed-lock.service';
import { ShiftEndWorkflowService } from './shift-end-workflow.service';
import { JobApplicationService } from './job-application.service';
import { CareerLadderService } from './career-ladder.service';
import { ShiftReminderService } from './shift-reminder.service';
import { CareerProgressService } from './career/career-progress.service';
import { CareerReminderService } from './career/career-reminder.service';
import { HomeAlertPushService } from './home-alert-push.service';

/** Delay before the start-up reminder reconcile, so boot is not slowed. */
export const STARTUP_REMINDER_RECONCILE_DELAY_MS = 30_000;

@Injectable()
export class StoresCronService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private startupReminderTimer: NodeJS.Timeout | null = null;

  private readonly logger = new Logger(StoresCronService.name);

  constructor(
    private readonly storesService: StoresService,
    private readonly lockService: DistributedLockService,
    private readonly shiftEndWorkflowService: ShiftEndWorkflowService,
    private readonly jobApplicationService: JobApplicationService,
    private readonly careerLadderService: CareerLadderService,
    private readonly configService: ConfigService,
    private readonly shiftReminderService?: ShiftReminderService,
    // Lộ trình v2; optional để các test dựng tay cron service vẫn chạy.
    @Optional() private readonly careerProgressService?: CareerProgressService,
    @Optional() private readonly careerReminderService?: CareerReminderService,
    @Optional() private readonly homeAlertPushService?: HomeAlertPushService,
  ) {}

  private isReadOnlyMode(): boolean {
    return isAppReadOnlyMode(this.configService);
  }

  /**
   * Chạy 00:35 mỗi ngày: xoá thông tin liên hệ của các đơn ứng tuyển đã xử lý
   * quá thời hạn lưu trữ. Giữ lại bản ghi và quyết định, chỉ bỏ dữ liệu cá nhân.
   */
  @Cron('35 0 * * *', {
    name: 'redact-stale-job-applications',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleRedactStaleJobApplications() {
    if (this.isReadOnlyMode()) return;

    await this.lockService.withLock(
      'cron:redact-stale-job-applications',
      300,
      () => this.jobApplicationService.redactStaleContactDetails(),
    );
  }

  /**
   * Chạy 00:45 mỗi ngày: xét ai đã đủ điều kiện lên bậc trên mọi lộ trình.
   *
   * Trước đây `probation_ends_at` được ghi lúc tuyển rồi không ai đọc lại, nên
   * chưa từng có ai được chuyển từ thử việc sang chính thức. Đây là chỗ nối
   * dây cho nó.
   */
  @Cron('45 0 * * *', {
    name: 'evaluate-career-eligibility',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleEvaluateCareerEligibility() {
    if (this.isReadOnlyMode()) return;

    await this.lockService.withLock(
      'cron:evaluate-career-eligibility',
      600,
      async () => {
        const result = await this.careerLadderService.sweepEligibleEmployees();
        this.logger.log(
          `Xét lộ trình: kiểm ${result.checked} hồ sơ, tự thăng ${result.autoAdvanced}, báo chủ ${result.notified}`,
        );
        // Lộ trình v2: kỹ năng "tự đạt" đủ điều kiện nhờ giờ thực hành.
        if (this.careerProgressService) {
          const skills = await this.careerProgressService.sweepAutoSkills();
          this.logger.log(
            `Lộ trình v2: kiểm ${skills.checked} hồ sơ, tự đạt ${skills.achieved} kỹ năng`,
          );
        }
      },
    );
  }
  /**
   * Chạy 07:00 mỗi ngày (giờ VN): "Nhắc nhở kiểm duyệt" của lộ trình v2. Mỗi
   * cửa hàng bật nhắc nhận một thông báo mỗi kỳ (ngày / tuần / tháng / quý /
   * năm theo lịch VN); kỳ đã nhắc được đánh dấu trong khoá dòng nên chạy lại
   * hay nhiều instance không nhắc trùng.
   */
  @Cron('0 7 * * *', {
    name: 'career-review-reminder',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleCareerReviewReminder() {
    if (this.isReadOnlyMode() || !this.careerReminderService) return;

    await this.lockService.withLock('cron:career-review-reminder', 600, async () => {
      const startedAt = Date.now();
      const result = await this.careerReminderService!.sendDueReminders();
      this.logger.log(
        `Nhắc kiểm duyệt lộ trình: ${result.stores} cửa hàng bật nhắc, gửi ${result.sent}, ${Date.now() - startedAt}ms`,
      );
    });
  }


  /**
   * 08:00 mỗi ngày (giờ VN): thông báo tổng hợp "Cần xử lý ngay" cho chủ các
   * cửa hàng đang có ít nhất một cảnh báo ở thẻ Home. Mỗi cửa hàng một thông
   * báo mỗi ngày (ngày đã gửi được đánh dấu trong DB nên chạy lại không trùng).
   */
  @Cron('0 8 * * *', {
    name: 'home-alert-digest',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleHomeAlertDigest() {
    if (this.isReadOnlyMode() || !this.homeAlertPushService) return;

    await this.lockService.withLock('cron:home-alert-push', 1500, async () => {
      const startedAt = Date.now();
      const result = await this.homeAlertPushService!.pushMorningDigest();
      this.logger.log(
        `Tổng hợp cảnh báo Home: ${result.stores} cửa hàng, gửi ${result.sent}, lỗi ${result.failed}, ${Date.now() - startedAt}ms`,
      );
    });
  }

  /**
   * Phút 15 và 45, từ 08:15 đến 21:45 (giờ VN): gửi ngay từng cảnh báo "Cần xử
   * lý ngay" vừa MỚI xuất hiện. Không chạy ban đêm để không đánh thức chủ quán
   * — cảnh báo phát sinh trong đêm nằm trong bản tổng hợp 08:00. Dùng chung
   * khoá với bản tổng hợp để hai job không cùng sửa trạng thái một cửa hàng.
   */
  @Cron('15,45 8-21 * * *', {
    name: 'home-alert-instant',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleHomeAlertInstant() {
    if (this.isReadOnlyMode() || !this.homeAlertPushService) return;

    await this.lockService.withLock('cron:home-alert-push', 1500, async () => {
      const startedAt = Date.now();
      const result = await this.homeAlertPushService!.pushNewAlerts();
      if (result.sent || result.failed) {
        this.logger.log(
          `Cảnh báo Home mới: ${result.stores} cửa hàng, gửi ${result.sent}, lỗi ${result.failed}, ${Date.now() - startedAt}ms`,
        );
      }
    });
  }

  /**
   * Mỗi giờ (phút 55) và một lần lúc khởi động: xếp lại nhắc trước ca cho MỌI
   * ca APPROVED chưa bắt đầu trong 48 giờ tới (trừ người đã tắt nhắc). Job nhắc
   * chỉ nằm trong Redis; nếu Redis mất job thì trước đây không ai tạo lại cho
   * nhân viên đã lưu cài đặt. Idempotent (jobId cố định + fingerprint), có giới
   * hạn số dòng; khoá phân tán để chỉ một instance chạy.
   */
  @Cron('55 * * * *', {
    name: 'backfill-default-shift-reminders',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleBackfillDefaultShiftReminders() {
    if (this.isReadOnlyMode() || !this.shiftReminderService) return;

    await this.lockService.withLock(
      'cron:backfill-default-shift-reminders',
      600,
      async () => {
        try {
          await this.shiftReminderService!.reconcileUpcomingReminders();
        } catch (error) {
          this.logger.warn(
            `reconcileUpcomingReminders failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      },
    );
  }

  /**
   * Start-up catch-up for reminder jobs lost while the process (or Redis)
   * was down. Runs once, shortly after boot, only where cron jobs run.
   */
  onApplicationBootstrap() {
    if (isLocalApiOnly() || this.isReadOnlyMode() || !this.shiftReminderService) {
      return;
    }
    this.startupReminderTimer = setTimeout(() => {
      this.startupReminderTimer = null;
      void this.handleBackfillDefaultShiftReminders().catch((error) =>
        this.logger.warn(
          `Startup reminder reconcile failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
    }, STARTUP_REMINDER_RECONCILE_DELAY_MS);
    this.startupReminderTimer.unref?.();
  }

  onApplicationShutdown() {
    if (this.startupReminderTimer) {
      clearTimeout(this.startupReminderTimer);
      this.startupReminderTimer = null;
    }
  }

  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'reconcile-shift-end-workflows',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleReconcileShiftEndWorkflows() {
    if (this.isReadOnlyMode()) return;

    await this.lockService.withLock(
      'cron:reconcile-shift-end-workflows',
      55,
      async () => {
        // Mỗi bước tự bắt lỗi: bước này hỏng không được làm bỏ bước kia.
        try {
          await this.shiftEndWorkflowService.reconcileActiveAssignments();
        } catch (error) {
          this.logger.warn(
            `reconcileActiveAssignments failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        // Ca chưa check-in: nhắc sau 5 phút, quá giờ kết thúc thì nghỉ không phép.
        try {
          await this.shiftEndWorkflowService.reconcileUnstartedAssignments();
        } catch (error) {
          this.logger.warn(
            `reconcileUnstartedAssignments failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      },
    );
  }

  /**
   * Cron job chạy vào 00:05 (12:05 AM) mỗi ngày
   * Tạo DailyEmployeeReport cho tất cả các cửa hàng active
   */
  @Cron('5 0 * * *', {
    name: 'create-daily-reports',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleCreateDailyReports() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:create-daily-reports',
      300,
      async () => {
        this.logger.log('Starting daily reports creation for all stores...');
        const reports =
          await this.storesService.createDailyReportsForAllStores();
        this.logger.log(`Successfully created ${reports.length} daily reports`);
        return reports;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: create-daily-reports already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 00:10 (12:10 AM) ngày 1 mỗi tháng
   * Với mỗi cửa hàng active: (1) chốt sổ lại tháng vừa kết thúc (bắt các ca
   * check-out muộn/điều chỉnh chấm công sau đó — an toàn vì đã có guard
   * không đụng vào lương APPROVED/PAID), (2) tạo scaffold MonthlyPayroll
   * rỗng cho tháng mới để real-time check-out có payroll để gắn vào ngay.
   */
  @Cron('10 0 1 * *', {
    name: 'create-monthly-payrolls',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleCreateMonthlyPayrolls() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:create-monthly-payrolls',
      1800,
      async () => {
        this.logger.log('Starting monthly payrolls creation for all stores...');
        const payrolls =
          await this.storesService.createMonthlyPayrollsForAllStores();
        this.logger.log(
          `Successfully created ${payrolls.length} monthly payrolls`,
        );
        return payrolls;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: create-monthly-payrolls already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 00:00 (12:00 AM) ngày 1 mỗi tháng
   * Tạo EmployeeMonthlySummary cho tất cả nhân viên active
   */
  @Cron('0 0 1 * *', {
    name: 'create-monthly-employee-summaries',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleCreateMonthlySummaries() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:create-monthly-employee-summaries',
      600,
      async () => {
        this.logger.log(
          'Starting monthly employee summaries creation for all active employees...',
        );
        const summaries =
          await this.storesService.createMonthlySummariesForAllEmployees();
        this.logger.log(
          `Successfully created ${summaries.length} monthly employee summaries`,
        );
        return summaries;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: create-monthly-employee-summaries already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 00:15 (12:15 AM) mỗi ngày
   * Xử lý các chu kỳ làm việc hết hạn và hẹn dừng
   */
  @Cron('15 0 * * *', {
    name: 'process-expired-work-cycles',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleProcessExpiredCycles() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:process-expired-work-cycles',
      300,
      async () => {
        this.logger.log(
          'Starting to process expired and scheduled-stop work cycles...',
        );
        const processResult = await this.storesService.processExpiredCycles();
        this.logger.log(
          `Processed work cycles: ${processResult.expiredCount} expired, ${processResult.stoppedCount} stopped`,
        );
        return processResult;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: process-expired-work-cycles already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 00:20 (12:20 AM) mỗi ngày
   * Tạo shift slots cho ngày mai cho các chu kỳ DAILY/WEEKLY/MONTHLY
   */
  @Cron('20 0 * * *', {
    name: 'generate-daily-slots',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleGenerateDailySlots() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:generate-daily-slots',
      300,
      async () => {
        this.logger.log(
          'Starting to generate slots for tomorrow for all active cycles...',
        );
        const generateResult =
          await this.storesService.generateDailySlotsForAllCycles();
        this.logger.log(
          `Generated slots: ${generateResult.createdSlots} slots for ${generateResult.processedCycles} cycles`,
        );
        return generateResult;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: generate-daily-slots already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 00:25 (12:25 AM) mỗi ngày
   * Tạo shift slots cho ngày mai cho các chu kỳ vô thời hạn (dựa trên template)
   */
  @Cron('25 0 * * *', {
    name: 'generate-slots-indefinite-cycles',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleGenerateSlotsForIndefiniteCycles() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:generate-slots-indefinite-cycles',
      300,
      async () => {
        this.logger.log(
          'Starting to generate slots for indefinite work cycles...',
        );
        const processResult =
          await this.storesService.generateDailySlotsForIndefiniteCycles();
        this.logger.log(
          `Processed ${processResult.processedCount} indefinite cycles`,
        );
        return processResult;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: generate-slots-indefinite-cycles already running on another instance',
      );
    }
  }

  /**
   * Cron job chạy vào 23:30 mỗi ngày
   * Phát hiện nhân viên quên check-out + nghỉ không phép
   * và ghi vào DailyEmployeeReport
   */
  @Cron('30 23 * * *', {
    name: 'detect-attendance-issues',
    timeZone: 'Asia/Ho_Chi_Minh',
  })
  async handleDetectAttendanceIssues() {
    if (this.isReadOnlyMode()) return;

    const result = await this.lockService.withLock(
      'cron:detect-attendance-issues',
      300,
      async () => {
        this.logger.log('Starting end-of-day attendance issues detection...');
        await this.shiftEndWorkflowService.reconcileActiveAssignments();
        const detectResult =
          await this.storesService.detectEndOfDayAttendanceIssues();
        this.logger.log(
          `Attendance issues detected: ${detectResult.forgotCount} forgot clock-out, ${detectResult.unauthorizedCount} unauthorized leaves`,
        );
        return detectResult;
      },
    );

    if (!result.ran) {
      this.logger.log(
        'Skipped: detect-attendance-issues already running on another instance',
      );
    }
  }
}
