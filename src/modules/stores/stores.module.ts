import { Module } from '@nestjs/common';
import { getAppScheduleOptions } from '../../app-runtime.config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Store } from './entities/store.entity';
import { StoreEmployeeType } from './entities/store-employee-type.entity';
import { StoreWorkType } from './entities/store-work-type.entity';
import { StoreWageRate } from './entities/store-wage-rate.entity';
import { StoreLadder } from './entities/store-ladder.entity';
import { StoreLadderRung } from './entities/store-ladder-rung.entity';
import { StoreLadderEdge } from './entities/store-ladder-edge.entity';
import { StoreRungCriteria } from './entities/store-rung-criteria.entity';
import { EmployeeCareerEvent } from './entities/employee-career-event.entity';
import { EmployeeCapabilityEntry } from './entities/employee-capability-entry.entity';
import { CareerLadderService } from './career-ladder.service';
import { StoreRole } from './entities/store-role.entity';
import { EmployeeProfile } from './entities/employee-profile.entity';
import { EmployeeContract } from './entities/employee-contract.entity';
import { ContractTemplate } from './entities/contract-template.entity';
import { WorkShift } from './entities/work-shift.entity';
import { Asset } from './entities/asset.entity';
import { Product } from './entities/product.entity';
import { AssetUnit } from './entities/asset-unit.entity';
import { ProductUnit } from './entities/product-unit.entity';
import { AssetCategory } from './entities/asset-category.entity';
import { AssetStatus } from './entities/asset-status.entity';
import { ProductCategory } from './entities/product-category.entity';
import { ProductStatus } from './entities/product-status.entity';
import { AssetExportType } from './entities/asset-export-type.entity';
import { ProductExportType } from './entities/product-export-type.entity';
import { MonthlyPayroll } from './entities/monthly-payroll.entity';
import { SalaryConfig } from './entities/salary-config.entity';
import { EmployeeSalary } from './entities/employee-salary.entity';
import { EmployeeSalarySuspension } from './entities/employee-salary-suspension.entity';
import { KpiType } from './entities/kpi-type.entity';
import { KpiUnit } from './entities/kpi-unit.entity';
import { KpiPeriod } from './entities/kpi-period.entity';
import { EmployeeKpi } from './entities/employee-kpi.entity';
import { KpiTask } from './entities/kpi-task.entity';
import { KpiApprovalRequest } from './entities/kpi-approval-request.entity';
import { DailyEmployeeReport } from './entities/daily-employee-report.entity';
import { EmployeeMonthlySummary } from './entities/employee-monthly-summary.entity';
import { EmployeePerformance } from './entities/employee-performance.entity';
import { StoreEvent } from './entities/store-event.entity';
import { InventoryReport } from './entities/inventory-report.entity';
import {
  StockTransaction,
  StockTransactionDetail,
} from './entities/stock-transaction.entity';
import {
  WorkCycle,
  ShiftSlot,
  ShiftAssignment,
  ShiftSwap,
  CycleShiftTemplate,
} from './entities/shift-management.entity';
import { EmployeeLeaveRequest } from './entities/employee-leave-request.entity';
import { EmployeeFace } from './entities/employee-face.entity';
import { AttendanceLog } from './entities/attendance-log.entity';
import { EmployeeAssetAssignment } from './entities/employee-asset-assignment.entity';
import {
  ServiceCategory,
  ServiceItem,
  ServiceItemRecipe,
} from './entities/service-item.entity';
import { Order, OrderItem } from './entities/order.entity';
import { EmployeeTerminationReason } from './entities/employee-termination-reason.entity';
import { StoreProbationSetting } from './entities/store-probation-setting.entity';
import { StoreSkill } from './entities/store-skill.entity';
import { StorePayrollPaymentHistory } from './entities/store-payroll-payment-history.entity';
import { SalaryFundHistory } from './entities/salary-fund-history.entity';
import { SalaryAdvanceRequest } from './entities/salary-advance-request.entity';
import { StoreApprovalSetting } from './entities/store-approval-setting.entity';
import { StoreTimekeepingSetting } from './entities/store-timekeeping-setting.entity';
import { StoreWorkedTimeRule } from './entities/store-worked-time-rule.entity';
import { StorePayrollSetting } from './entities/store-payroll-setting.entity';
import { StorePayrollRule } from './entities/store-payroll-rule.entity';
import { StorePayslipRow } from './entities/store-payslip-row.entity';
import { EmployeePayrollRecord } from './entities/employee-payroll-record.entity';
import { EmployeePayrollWaiver } from './entities/employee-payroll-waiver.entity';
import { StoreDocument } from './entities/store-document.entity';
import { StoreDocumentView } from './entities/store-document-view.entity';
import { StoreDocumentsService } from './store-documents.service';
import { StorePayrollIncrementRule } from './entities/store-payroll-increment-rule.entity';
import { StoreInternalRule } from './entities/store-internal-rule.entity';
import { StorePermissionConfig } from './entities/store-permission-config.entity';
import { StoreShiftConfig } from './entities/store-shift-config.entity';
import { Feedback } from './entities/feedback.entity';

import { SalaryAdjustment } from './entities/salary-adjustment.entity';
import { SalaryAdjustmentReason } from './entities/salary-adjustment-reason.entity';
import { EmployeePaymentHistory } from './entities/employee-payment-history.entity';
import { StorePaymentAccount } from './entities/store-payment-account.entity';
import { ShiftChangeRequest } from './entities/shift-change-request.entity';
import { BonusWorkRequest } from './entities/bonus-work-request.entity';
import { CronLock } from './entities/cron-lock.entity';

import { StoresService } from './stores.service';
import { StoresCronService } from './stores-cron.service';
import { DistributedLockService } from './distributed-lock.service';
import { ShiftAggregationService } from './shift-aggregation.service';
import { ShiftAggregationController } from './shift-aggregation.controller';
import { StoresController } from './stores.controller';
import { StoresPublicController } from './stores-public.controller';
import { StorePrintController } from './store-print.controller';
import { StorePrintService } from './store-print.service';
import { AccountsModule } from '../accounts/accounts.module';
import { MailModule } from '../mail/mail.module';
import { ScheduleModule } from '@nestjs/schedule';
import { FaceRecognitionService } from './face-recognition.service';
import { Account } from '../accounts/entities/account.entity';
import { BullModule } from '@nestjs/bullmq';
import { ShiftReminderService } from './shift-reminder.service';
import { ShiftReminderProcessor } from './shift-reminder.processor';
import { NotificationsModule } from '../notifications/notifications.module';
import { AttendanceBackgroundProcessor } from './attendance-background.processor';
import { ShiftEndWorkflow } from './entities/shift-end-workflow.entity';
import { ShiftEndWorkflowService } from './shift-end-workflow.service';
import { JobApplication } from './entities/job-application.entity';
import { JobApplicationService } from './job-application.service';
import { JobApplicationController } from './job-application.controller';
import { JobPosting } from './entities/job-posting.entity';
import { JobPostingService } from './job-posting.service';
import { JobPostingController } from './job-posting.controller';
import {
  JobApplicationSelfieCleanupInterceptor,
  JobApplicationSelfieStorage,
} from './job-application-selfie.storage';
import { StoreAccessGuard } from './guards/store-access.guard';
import { StoreAccessResolver } from './guards/store-access.resolver';
import { StoreResourceAccessGuard } from './guards/store-resource-access.guard';
import { ShiftEndWorkflowProcessor } from './shift-end-workflow.processor';
import { ActivityLog } from './entities/activity-log.entity';
import {
  OwnerNotificationLog,
  OwnerNotificationSetting,
} from './entities/owner-notification-setting.entity';
import { ActivityLogService } from './activity-log.service';
import { OwnerNotificationService } from './owner-notification.service';
import { OwnerShiftAlertProcessor } from './owner-notification.processor';
import { OWNER_SHIFT_ALERTS_QUEUE } from './owner-notification.utils';
import { StoreActivityController } from './store-activity.controller';
import { CustomShiftRequestController } from './custom-shift-request.controller';
import { CustomShiftRequestService } from './custom-shift-request.service';
import { CustomShiftRequest } from './entities/custom-shift-request.entity';
import { EmployeePersonalSchedule } from './entities/employee-personal-schedule.entity';
import { PersonalScheduleController } from './personal-schedule.controller';
import { PersonalScheduleService } from './personal-schedule.service';
import { StoresPayrollController } from './controllers/stores-payroll.controller';
import { StoresRequestsController } from './controllers/stores-requests.controller';
import { StoresAttendanceController } from './controllers/stores-attendance.controller';
import { StoresSchedulingController } from './controllers/stores-scheduling.controller';
import { StoresCareerController } from './controllers/stores-career.controller';
import { StoresWorkTypesController } from './controllers/stores-work-types.controller';
import { StoresDocumentsController } from './controllers/stores-documents.controller';
import { WorkTypesService } from './work-types.service';
import { CareerStructureService } from './career/career-structure.service';
import { CareerEvaluationService } from './career/career-evaluation.service';
import { CareerProgressService } from './career/career-progress.service';
import { CareerReminderService } from './career/career-reminder.service';
import { HomeAlertPushService } from './home-alert-push.service';
import { StoreDepartment } from './entities/store-department.entity';
import { CareerRequirement } from './entities/career-requirement.entity';
import { EmployeeSkillProgress } from './entities/employee-skill-progress.entity';
import { EmployeeSkillEvaluation } from './entities/employee-skill-evaluation.entity';
import { StoreCareerSetting } from './entities/store-career-setting.entity';
import { StoreRequestApprover } from './entities/store-request-approver.entity';
import { StoreSetupStep } from './entities/store-setup-step.entity';
import { StoreSetupProgressService } from './store-setup-progress.service';
import { ApproverScopeService } from './approver-scope.service';
import { ApproverRequestsService } from './approver-requests.service';
import { StoresApproversController } from './controllers/stores-approvers.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Store,
      StoreEmployeeType,
      StoreWorkType,
      StoreWageRate,
      StoreLadder,
      StoreDepartment,
      CareerRequirement,
      EmployeeSkillProgress,
      EmployeeSkillEvaluation,
      StoreCareerSetting,
      StoreLadderRung,
      StoreLadderEdge,
      StoreRungCriteria,
      EmployeeCareerEvent,
      EmployeeCapabilityEntry,
      StoreRole,
      EmployeeProfile,
      EmployeeContract,
      ContractTemplate,
      WorkShift,
      Asset,
      Product,
      AssetUnit,
      ProductUnit,
      AssetCategory,
      AssetStatus,
      ProductCategory,
      ProductStatus,
      MonthlyPayroll,
      SalaryConfig,
      EmployeeSalary,
      EmployeeSalarySuspension,
      KpiType,
      KpiUnit,
      KpiPeriod,
      EmployeeKpi,
      KpiTask,
      KpiApprovalRequest,
      DailyEmployeeReport,
      EmployeeMonthlySummary,
      EmployeePerformance,
      StoreEvent,
      InventoryReport,
      StockTransaction,
      StockTransactionDetail,
      WorkCycle,
      ShiftSlot,
      ShiftAssignment,
      ShiftSwap,
      CycleShiftTemplate,
      EmployeeLeaveRequest,
      EmployeeFace,
      AttendanceLog,
      EmployeeAssetAssignment,
      ServiceCategory,
      ServiceItem,
      ServiceItemRecipe,
      Order,
      OrderItem,
      EmployeeTerminationReason,
      StoreProbationSetting,
      StoreSkill,
      StorePayrollPaymentHistory,
      SalaryFundHistory,
      SalaryAdvanceRequest,
      SalaryAdjustment,
      SalaryAdjustmentReason,
      EmployeePaymentHistory,
      StorePaymentAccount,
      StoreApprovalSetting,
      StoreTimekeepingSetting,
      StoreWorkedTimeRule,
      StorePayrollSetting,
      StorePayrollRule,
      StorePayslipRow,
      EmployeePayrollRecord,
      EmployeePayrollWaiver,
      StorePayrollIncrementRule,
      StoreInternalRule,
      StoreDocument,
      StoreDocumentView,
      StorePermissionConfig,
      StoreShiftConfig,
      AssetExportType,
      ProductExportType,
      Feedback,
      ShiftChangeRequest,
      BonusWorkRequest,
      CronLock,
      ShiftEndWorkflow,
      JobApplication,
      JobPosting,
      ActivityLog,
      OwnerNotificationSetting,
      OwnerNotificationLog,
      CustomShiftRequest,
      EmployeePersonalSchedule,
      StoreRequestApprover,
      StoreSetupStep,
    ]),

    AccountsModule,
    MailModule,
    NotificationsModule,
    ScheduleModule.forRoot(getAppScheduleOptions()),
    BullModule.registerQueue({
      name: 'shift-reminders',
    }),
    BullModule.registerQueue({
      name: 'attendance-background',
    }),
    BullModule.registerQueue({
      name: 'shift-end-workflows',
    }),
    BullModule.registerQueue({
      name: OWNER_SHIFT_ALERTS_QUEUE,
    }),
  ],
  controllers: [
    StoresRequestsController,
    StoresSchedulingController,
    StoresController,
    StoresPayrollController,
    StoresAttendanceController,
    StoresPublicController,
    StorePrintController,
    ShiftAggregationController,
    JobApplicationController,
    JobPostingController,
    StoreActivityController,
    CustomShiftRequestController,
    PersonalScheduleController,
    StoresCareerController,
    StoresWorkTypesController,
    StoresDocumentsController,
    StoresApproversController,
  ],
  providers: [
    StoresService,
    StoreSetupProgressService,
    ApproverScopeService,
    ApproverRequestsService,
    StoreDocumentsService,
    WorkTypesService,
    CareerLadderService,
    CareerStructureService,
    CareerEvaluationService,
    CareerProgressService,
    CareerReminderService,
    HomeAlertPushService,
    StoresCronService,
    DistributedLockService,
    FaceRecognitionService,
    ShiftAggregationService,
    ShiftReminderService,
    ShiftReminderProcessor,
    AttendanceBackgroundProcessor,
    ShiftEndWorkflowService,
    ShiftEndWorkflowProcessor,
    JobApplicationService,
    JobPostingService,
    StorePrintService,
    JobApplicationSelfieStorage,
    JobApplicationSelfieCleanupInterceptor,
    StoreAccessGuard,
    StoreAccessResolver,
    StoreResourceAccessGuard,
    ActivityLogService,
    OwnerNotificationService,
    OwnerShiftAlertProcessor,
    CustomShiftRequestService,
    PersonalScheduleService,
  ],
  exports: [
    StoresService,
    CareerLadderService,
    DistributedLockService,
    ShiftAggregationService,
    ShiftReminderService,
    ShiftEndWorkflowService,
    JobApplicationService,
    ActivityLogService,
    OwnerNotificationService,
  ],
})
export class StoresModule {}
