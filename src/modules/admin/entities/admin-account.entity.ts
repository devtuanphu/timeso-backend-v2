import { Entity, Column } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';

export enum AdminRole {
  SUPER_ADMIN = 'SUPER_ADMIN',
  VIEWER = 'VIEWER',
}

export enum AdminStatus {
  ACTIVE = 'active',
  DISABLED = 'disabled',
}

/**
 * Operator-console admin, fully separate from `accounts` (owners/staff). Stored
 * as varchar + CHECK (see scripts/migration_admin_console.sql), NOT a pg enum,
 * so bootstrap-mode sync never tries to create an enum the managed migration
 * does not define.
 */
@Entity('admin_accounts')
export class AdminAccount extends BaseEntity {
  @Column()
  email: string;

  @Column({ name: 'password_hash', select: false })
  passwordHash: string;

  @Column({ name: 'full_name', nullable: true })
  fullName: string;

  @Column({ type: 'varchar', length: 20, default: AdminRole.VIEWER })
  role: AdminRole;

  @Column({ type: 'varchar', length: 20, default: AdminStatus.ACTIVE })
  status: AdminStatus;

  @Column({ name: 'last_login_at', type: 'timestamptz', nullable: true })
  lastLoginAt: Date | null;

  /** Tokens with iat before this instant are rejected (see AdminJwtStrategy). */
  @Column({ name: 'password_changed_at', type: 'timestamptz', nullable: true })
  passwordChangedAt: Date | null;
}
