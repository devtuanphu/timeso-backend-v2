import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import {
  SUPPORT_ZALO_LINK_KEY,
  SUPPORT_ZALO_PHONE_KEY,
} from '../../app-settings/app-settings.service';

export interface SupportSettingsPatch {
  supportZaloPhone?: string | null;
  supportZaloLink?: string | null;
}

/** DTO field -> app_settings key. */
const FIELD_KEYS = [
  ['supportZaloLink', SUPPORT_ZALO_LINK_KEY],
  ['supportZaloPhone', SUPPORT_ZALO_PHONE_KEY],
] as const;

@Injectable()
export class AdminSettingsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async get(): Promise<{
    supportZaloLink: string | null;
    supportZaloPhone: string | null;
    updatedAt: string | null;
  }> {
    const rows: Array<{
      key: string;
      value: string | null;
      updated_at: Date | string | null;
    }> = await this.dataSource.query(
      `SELECT key, value, updated_at FROM app_settings WHERE key = ANY($1)`,
      [[SUPPORT_ZALO_LINK_KEY, SUPPORT_ZALO_PHONE_KEY]],
    );
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const link = byKey.get(SUPPORT_ZALO_LINK_KEY);
    // updatedAt describes the link (what the page shows); before a link is
    // ever saved it falls back to the phone's.
    const stamp =
      link?.updated_at ?? byKey.get(SUPPORT_ZALO_PHONE_KEY)?.updated_at;
    return {
      supportZaloLink: link?.value ?? null,
      supportZaloPhone: byKey.get(SUPPORT_ZALO_PHONE_KEY)?.value ?? null,
      updatedAt: stamp ? new Date(stamp).toISOString() : null,
    };
  }

  /**
   * Upsert each setting present in the patch and audit it in the SAME
   * transaction, so a value change and its audit row commit (or roll back)
   * together. A field left out (undefined) is not touched. Values are already
   * normalized (or null) by UpdateSettingsDto before they reach here.
   */
  async update(
    patch: SupportSettingsPatch,
    admin: AuthenticatedAdmin,
  ): Promise<{
    supportZaloLink: string | null;
    supportZaloPhone: string | null;
    changed: boolean;
  }> {
    let changed = false;
    await this.dataSource.transaction(async (manager: EntityManager) => {
      for (const [field, key] of FIELD_KEYS) {
        const after = patch[field];
        if (after === undefined) continue;

        const existing: Array<{ value: string | null }> = await manager.query(
          `SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`,
          [key],
        );
        const before = existing.length ? (existing[0].value ?? null) : null;

        await manager.query(
          `INSERT INTO app_settings (key, value, updated_by_admin_id, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (key) DO UPDATE
             SET value = EXCLUDED.value,
                 updated_by_admin_id = EXCLUDED.updated_by_admin_id,
                 updated_at = NOW()`,
          [key, after, admin.adminId],
        );

        await this.auditService.write(manager, {
          adminId: admin.adminId,
          action: 'settings.update',
          targetType: 'app_settings',
          targetId: key,
          details: { key, before, after },
        });
        if (before !== after) changed = true;
      }
    });
    const current = await this.get();
    return {
      supportZaloLink: current.supportZaloLink,
      supportZaloPhone: current.supportZaloPhone,
      changed,
    };
  }
}
