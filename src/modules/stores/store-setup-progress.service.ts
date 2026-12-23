import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';

import { isCareerV2Enabled } from './career/career-store';
import { WorkCycle } from './entities/shift-management.entity';
import { StoreApprovalSetting } from './entities/store-approval-setting.entity';
import { StoreDepartment } from './entities/store-department.entity';
import { StoreEmployeeType } from './entities/store-employee-type.entity';
import { StoreLadderRung } from './entities/store-ladder-rung.entity';
import { LadderDimension } from './entities/store-ladder.entity';
import { StorePayrollRule } from './entities/store-payroll-rule.entity';
import { StorePayrollSetting } from './entities/store-payroll-setting.entity';
import { StorePayslipRow } from './entities/store-payslip-row.entity';
import { StoreProbationSetting } from './entities/store-probation-setting.entity';
import { StoreRequestApprover } from './entities/store-request-approver.entity';
import { StoreRole } from './entities/store-role.entity';
import { StoreShiftConfig } from './entities/store-shift-config.entity';
import { StoreSkill } from './entities/store-skill.entity';
import { StoreTimekeepingSetting } from './entities/store-timekeeping-setting.entity';
import { StoreWageRate } from './entities/store-wage-rate.entity';
import { StoreWorkedTimeRule } from './entities/store-worked-time-rule.entity';
import { WorkShift } from './entities/work-shift.entity';
import { OTHER_RECORD_RULE_TYPE } from './service-parts/payroll.part';
import {
  isApprovalCustomized,
  isOwnerPayrollRule,
  isOwnerStage,
  isOwnerWorkShift,
  isPayrollSettingCustomized,
  isProbationPolicyCustomized,
  isShiftConfigCustomized,
  isTimekeepingCustomized,
} from './store-setup-evidence';

/**
 * The five onboarding steps, in the fixed display order. The read endpoint
 * always returns all five in this order regardless of which rows exist.
 */
export const SETUP_STEP_ORDER = [
  'probation_evaluation',
  'promotion_ladder',
  'shift_attendance',
  'approval',
  'payroll',
] as const;

export type SetupStepKey = (typeof SETUP_STEP_ORDER)[number];

/**
 * Các bước là biểu mẫu có sẵn giá trị mặc định: chủ xem, thấy ổn và bấm Lưu
 * nguyên mặc định cũng là đã thiết lập, mà dữ liệu không đổi nên phải ghi dấu.
 * Lộ trình thăng tiến không có mặc định: xong hay chưa là có vị trí / kỹ năng
 * hay không, nên không có dấu và dấu cũ (nếu còn trong bảng) bị bỏ qua.
 */
export type MarkableSetupStep = Exclude<SetupStepKey, 'promotion_ladder'>;

export interface SetupProgress {
  total: number;
  completed: number;
  steps: Array<{
    key: SetupStepKey;
    completed: boolean;
    /** Lúc chủ bấm Lưu; null khi suy ra từ dữ liệu có sẵn. */
    completedAt: string | null;
  }>;
}

@Injectable()
export class StoreSetupProgressService {
  private readonly logger = new Logger(StoreSetupProgressService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * Record that the owner saved a step. Called only AFTER the save succeeded,
   * so a failure here must never surface to the owner — it is caught and logged
   * (without any request payload) and the original response stands.
   * ON CONFLICT DO NOTHING keeps the first completed_at.
   */
  async markDone(storeId: string, step: MarkableSetupStep): Promise<void> {
    try {
      await this.dataSource.query(
        `INSERT INTO store_setup_steps (store_id, step)
         VALUES ($1, $2)
         ON CONFLICT (store_id, step) DO NOTHING`,
        [storeId, step],
      );
    } catch (error) {
      // Never rethrow: the owner's settings were already saved.
      this.logger.warn(
        `markDone failed store=${storeId} step=${step}: ${
          (error as Error)?.message ?? 'unknown error'
        }`,
      );
    }
  }

  /**
   * Một bước xong khi chủ đã bấm Lưu (dấu), HOẶC dữ liệu đang có cho thấy chủ
   * đã thiết lập (cửa hàng cũ, hay đường ghi quên ghi dấu).
   */
  async getProgress(storeId: string): Promise<SetupProgress> {
    const rows: Array<{ step: string; completed_at: Date | string }> =
      await this.dataSource.query(
        `SELECT step, completed_at FROM store_setup_steps WHERE store_id = $1`,
        [storeId],
      );
    const markedAt = new Map<string, Date | string>(
      rows
        .filter((r) => r.step !== 'promotion_ladder')
        .map((r) => [r.step, r.completed_at]),
    );

    // Tuần tự, không Promise.all: một request không được chiếm nhiều kết nối
    // của pool (~10). Bước đã có dấu thì khỏi truy vấn.
    const steps: SetupProgress['steps'] = [];
    for (const key of SETUP_STEP_ORDER) {
      const raw = markedAt.get(key);
      steps.push({
        key,
        completed: raw !== undefined || (await this.hasEvidence(storeId, key)),
        completedAt: raw !== undefined ? new Date(raw).toISOString() : null,
      });
    }

    return {
      total: SETUP_STEP_ORDER.length,
      completed: steps.filter((s) => s.completed).length,
      steps,
    };
  }

  private hasEvidence(storeId: string, step: SetupStepKey): Promise<boolean> {
    switch (step) {
      case 'probation_evaluation':
        return this.hasStageSetup(storeId);
      case 'promotion_ladder':
        return this.hasPromotionLadder(storeId);
      case 'shift_attendance':
        return this.hasShiftSetup(storeId);
      case 'approval':
        return this.hasApprovalSetup(storeId);
      case 'payroll':
        return this.hasPayrollSetup(storeId);
    }
  }

  private async hasStageSetup(storeId: string): Promise<boolean> {
    const { manager } = this.dataSource;
    const policies = await manager.findBy(StoreProbationSetting, { storeId });
    if (policies.some(isProbationPolicyCustomized)) return true;

    const rungs = await manager.findBy(StoreLadderRung, {
      ladder: { storeId, dimension: LadderDimension.EMPLOYMENT_TYPE },
    });
    if (!rungs.length) return false;
    const types = await manager.findBy(StoreEmployeeType, {
      storeId,
      id: In(rungs.map((r) => r.targetId)),
    });
    const typeById = new Map(types.map((t) => [t.id, t]));
    return rungs.some((r) => isOwnerStage(r, typeById.get(r.targetId)));
  }

  /** Có ít nhất một vị trí hoặc kỹ năng — bộ phận rỗng chưa phải lộ trình. */
  private async hasPromotionLadder(storeId: string): Promise<boolean> {
    const { manager } = this.dataSource;
    if (!(await isCareerV2Enabled(manager, storeId))) {
      // Màn lộ trình cũ: bậc trên lộ trình vị trí / kỹ năng.
      return manager.existsBy(StoreLadderRung, {
        ladder: {
          storeId,
          dimension: In([LadderDimension.POSITION, LadderDimension.SKILL]),
        },
      });
    }
    const departments = await manager.find(StoreDepartment, {
      where: { storeId, isSystem: false },
      select: { id: true },
    });
    if (!departments.length) return false;
    const where = {
      storeId,
      isActive: true,
      departmentId: In(departments.map((d) => d.id)),
    };
    return (
      (await manager.existsBy(StoreRole, where)) ||
      (await manager.existsBy(StoreSkill, where))
    );
  }

  private async hasShiftSetup(storeId: string): Promise<boolean> {
    const { manager } = this.dataSource;
    const configs = await manager.findBy(StoreShiftConfig, { storeId });
    if (configs.some(isShiftConfigCustomized)) return true;
    const settings = await manager.findBy(StoreTimekeepingSetting, { storeId });
    if (settings.some(isTimekeepingCustomized)) return true;
    // Đã xếp lịch (kể cả bằng ba ca mẫu) là đã dùng phần này.
    if (await manager.existsBy(WorkCycle, { storeId })) return true;
    if (await manager.existsBy(StoreWorkedTimeRule, { storeId })) return true;
    const shifts = await manager.find(WorkShift, {
      where: { storeId, isActive: true },
      select: {
        id: true,
        shiftName: true,
        startTime: true,
        endTime: true,
        note: true,
      },
    });
    return shifts.some(isOwnerWorkShift);
  }

  private async hasApprovalSetup(storeId: string): Promise<boolean> {
    const { manager } = this.dataSource;
    const settings = await manager.findBy(StoreApprovalSetting, { storeId });
    if (settings.some(isApprovalCustomized)) return true;
    return manager.existsBy(StoreRequestApprover, { storeId, isActive: true });
  }

  private async hasPayrollSetup(storeId: string): Promise<boolean> {
    const { manager } = this.dataSource;
    const settings = await manager.findBy(StorePayrollSetting, { storeId });
    if (settings.some(isPayrollSettingCustomized)) return true;
    if (await manager.existsBy(StoreWageRate, { storeId })) return true;
    if (await manager.existsBy(StorePayslipRow, { storeId })) return true;
    const rules = await manager.findBy(StorePayrollRule, { storeId });
    return rules.some((r) => isOwnerPayrollRule(r, OTHER_RECORD_RULE_TYPE));
  }
}
