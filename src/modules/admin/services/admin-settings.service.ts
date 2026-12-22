import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import { SUPPORT_ZALO_PHONE_KEY } from '../../app-settings/app-settings.service';

@Injectable()
export class AdminSettingsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async get(): Promise<{
    supportZaloPhone: string | null;
    updatedAt: string | null;
  }> {
    const rows: Array<{ value: string | null; updated_at: Date | string }> =
      await this.dataSource.query(
        `SELECT value, updated_at FROM app_settings WHERE key = $1`,
        [SUPPORT_ZALO_PHONE_KEY],
      );
    if (!rows.length) {
      return { supportZaloPhone: null, updatedAt: null };
    }
    return {
      supportZaloPhone: rows[0].value ?? null,
      updatedAt: rows[0].updated_at
        ? new Date(rows[0].updated_at).toISOString()
        : null,
    };
  }

  /**
   * Upsert the support Zalo phone and audit it in the SAME transaction, so the
   * value change and its audit row commit (or roll back) together. `before`/
   * `after` are captured for the audit trail. Value is already normalized digits
   * (or null) by UpdateSettingsDto before it reaches here.
   */
  async update(
    supportZaloPhone: string | null,
    admin: AuthenticatedAdmin,
  ): Promise<{ supportZaloPhone: string | null; changed: boolean }> {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const existing: Array<{ value: string | null }> = await manager.query(
        `SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`,
        [SUPPORT_ZALO_PHONE_KEY],
      );
      const before = existing.length ? (existing[0].value ?? null) : null;

      await manager.query(
        `INSERT INTO app_settings (key, value, updated_by_admin_id, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value,
               updated_by_admin_id = EXCLUDED.updated_by_admin_id,
               updated_at = NOW()`,
        [SUPPORT_ZALO_PHONE_KEY, supportZaloPhone, admin.adminId],
      );

      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'settings.update',
        targetType: 'app_settings',
        targetId: SUPPORT_ZALO_PHONE_KEY,
        details: { key: SUPPORT_ZALO_PHONE_KEY, before, after: supportZaloPhone },
      });

      return { supportZaloPhone, changed: before !== supportZaloPhone };
    });
  }
}
