import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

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

export interface SetupProgress {
  total: number;
  completed: number;
  steps: Array<{
    key: SetupStepKey;
    completed: boolean;
    completedAt: string | null;
  }>;
}

@Injectable()
export class StoreSetupProgressService {
  private readonly logger = new Logger(StoreSetupProgressService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * Record that a setup step is done. Called only AFTER the owner's save
   * succeeded, so a failure here must never surface to the owner — it is caught
   * and logged (without any request payload) and the original response stands.
   * The INSERT ... ON CONFLICT DO NOTHING keeps the first completed_at: repeated
   * saves of the same section do not reset or duplicate the row.
   */
  async markDone(storeId: string, step: SetupStepKey): Promise<void> {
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

  async getProgress(storeId: string): Promise<SetupProgress> {
    const rows: Array<{ step: string; completed_at: Date | string }> =
      await this.dataSource.query(
        `SELECT step, completed_at FROM store_setup_steps WHERE store_id = $1`,
        [storeId],
      );

    const byStep = new Map<string, Date | string>(
      rows.map((r) => [r.step, r.completed_at]),
    );

    const steps = SETUP_STEP_ORDER.map((key) => {
      const raw = byStep.get(key);
      return {
        key,
        completed: raw !== undefined,
        completedAt: raw !== undefined ? new Date(raw).toISOString() : null,
      };
    });

    return {
      total: SETUP_STEP_ORDER.length,
      completed: steps.filter((s) => s.completed).length,
      steps,
    };
  }
}
