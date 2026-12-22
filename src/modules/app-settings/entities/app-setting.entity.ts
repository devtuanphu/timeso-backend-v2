import { Entity, Column, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Tiny global key/value store. One row per setting key (PK). First key is
 * 'support_zalo_phone', written by a SUPER_ADMIN in the admin console and read
 * by the owner app's "Hỗ trợ" button. See scripts/migration_onboarding_setup.sql.
 */
@Entity('app_settings')
export class AppSetting {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  key: string;

  @Column({ type: 'text', nullable: true })
  value: string | null;

  @Column({ name: 'updated_by_admin_id', type: 'uuid', nullable: true })
  updatedByAdminId: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
