import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import * as bcrypt from 'bcrypt';

import {
  AdminAccount,
  AdminRole,
  AdminStatus,
} from '../entities/admin-account.entity';
import { CreateAdminDto } from '../dto/create-admin.dto';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';

const BCRYPT_COST = 10;

@Injectable()
export class AdminAdminsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async list() {
    const rows = await this.dataSource.query(
      `SELECT id, email, full_name AS "fullName", role, status,
              last_login_at AS "lastLoginAt", created_at AS "createdAt"
         FROM admin_accounts WHERE deleted_at IS NULL
        ORDER BY created_at DESC`,
    );
    return { items: rows };
  }

  async create(dto: CreateAdminDto, admin: AuthenticatedAdmin) {
    const email = dto.email.trim();
    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_COST);
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const existing = await manager.query(
        `SELECT id FROM admin_accounts WHERE lower(email) = lower($1) AND deleted_at IS NULL`,
        [email],
      );
      if (existing.length) {
        throw new ConflictException('ADMIN_EMAIL_EXISTS');
      }
      let inserted;
      try {
        inserted = await manager.query(
          `INSERT INTO admin_accounts (email, password_hash, full_name, role, status)
           VALUES ($1, $2, $3, $4, 'active')
           RETURNING id, email, full_name AS "fullName", role, status,
                     last_login_at AS "lastLoginAt", created_at AS "createdAt"`,
          [email, passwordHash, dto.fullName, dto.role],
        );
      } catch (err) {
        // The SELECT above misses a row inserted by a concurrent request in the
        // gap before our INSERT; the uq_admin_accounts_email_lower unique index
        // is the real guard. Translate its violation (SQLSTATE 23505) into the
        // same 409 instead of letting a raw 500 escape.
        if ((err as { code?: string })?.code === '23505') {
          throw new ConflictException('ADMIN_EMAIL_EXISTS');
        }
        throw err;
      }
      const created = inserted[0];
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'admin.create',
        targetType: 'admin',
        targetId: created.id,
        details: { email: created.email, role: created.role },
      });
      return created;
    });
  }

  async changeRole(id: string, role: AdminRole, admin: AuthenticatedAdmin) {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      // Lock the whole active SUPER_ADMIN set FIRST, then the target. See
      // lockActiveSuperAdminSet for why this ordering both serializes the
      // invariant check and prevents deadlocks.
      await this.lockActiveSuperAdminSet(manager);
      const target = await this.lockTarget(manager, id);
      if (target.role === role) {
        return { id, role, changed: false };
      }
      // Demoting the last active SUPER_ADMIN would lock everyone out of writes.
      if (
        target.role === AdminRole.SUPER_ADMIN &&
        role !== AdminRole.SUPER_ADMIN &&
        target.status === AdminStatus.ACTIVE
      ) {
        await this.assertNotLastActiveSuperAdmin(manager, id);
      }
      await manager.query(`UPDATE admin_accounts SET role = $1 WHERE id = $2`, [
        role,
        id,
      ]);
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'admin.change_role',
        targetType: 'admin',
        targetId: id,
        details: { from: target.role, to: role },
      });
      return { id, role, changed: true };
    });
  }

  async setStatus(
    id: string,
    targetStatus: AdminStatus,
    admin: AuthenticatedAdmin,
  ) {
    if (targetStatus === AdminStatus.DISABLED && id === admin.adminId) {
      throw new ConflictException('ADMIN_CANNOT_DISABLE_SELF');
    }
    return this.dataSource.transaction(async (manager: EntityManager) => {
      // Lock the whole active SUPER_ADMIN set FIRST, then the target. See
      // lockActiveSuperAdminSet for why this ordering both serializes the
      // invariant check and prevents deadlocks.
      await this.lockActiveSuperAdminSet(manager);
      const target = await this.lockTarget(manager, id);
      if (target.status === targetStatus) {
        return { id, status: targetStatus, changed: false };
      }
      if (
        targetStatus === AdminStatus.DISABLED &&
        target.role === AdminRole.SUPER_ADMIN
      ) {
        await this.assertNotLastActiveSuperAdmin(manager, id);
      }
      await manager.query(`UPDATE admin_accounts SET status = $1 WHERE id = $2`, [
        targetStatus,
        id,
      ]);
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action:
          targetStatus === AdminStatus.DISABLED
            ? 'admin.disable'
            : 'admin.enable',
        targetType: 'admin',
        targetId: id,
        details: { from: target.status, to: targetStatus },
      });
      return { id, status: targetStatus, changed: true };
    });
  }

  async resetPassword(id: string, password: string, admin: AuthenticatedAdmin) {
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const target = await this.lockTarget(manager, id);
      await manager.query(
        // password_changed_at ends every live token of this admin (strategy
        // compares it with the token's iat) — without it a reset admin keeps
        // working on the old token for up to the 8h TTL.
        `UPDATE admin_accounts SET password_hash = $1, password_changed_at = NOW() WHERE id = $2`,
        [passwordHash, id],
      );
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'admin.reset_password',
        targetType: 'admin',
        targetId: id,
        // Never record the password or its hash.
        details: { email: target.email },
      });
      return { id, changed: true };
    });
  }

  private async lockTarget(
    manager: EntityManager,
    id: string,
  ): Promise<Pick<AdminAccount, 'id' | 'email' | 'role' | 'status'>> {
    const rows = await manager.query(
      `SELECT id, email, role, status FROM admin_accounts
        WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    if (!rows.length) {
      throw new NotFoundException('ADMIN_NOT_FOUND');
    }
    return rows[0];
  }

  /**
   * Row-lock every active SUPER_ADMIN (ordered by id) up front, before any
   * target-row lock. Two reasons:
   *  1. Serialization: concurrent disable/demote of the last two supers used to
   *     race — each transaction locked only its own target row, counted the
   *     OTHER (still active) super, saw 1 remaining, and both proceeded, leaving
   *     zero active SUPER_ADMINs. Holding the whole set makes the second
   *     transaction block until the first commits, then re-count and see 0 -> 409.
   *  2. Deadlock-free: because every caller takes these locks first and always
   *     in the same id order, two transactions can never grab the two target
   *     rows in opposite order and wait on each other.
   */
  private async lockActiveSuperAdminSet(manager: EntityManager): Promise<void> {
    await manager.query(
      `SELECT id FROM admin_accounts
        WHERE role = 'SUPER_ADMIN' AND status = 'active' AND deleted_at IS NULL
        ORDER BY id FOR UPDATE`,
    );
  }

  private async assertNotLastActiveSuperAdmin(
    manager: EntityManager,
    excludeId: string,
  ): Promise<void> {
    // Accurate only because lockActiveSuperAdminSet is already held for this
    // transaction: no other session can flip a super's status between this
    // count and our commit.
    const rows = await manager.query(
      `SELECT count(*)::int AS c FROM admin_accounts
        WHERE role = 'SUPER_ADMIN' AND status = 'active'
          AND deleted_at IS NULL AND id <> $1`,
      [excludeId],
    );
    if ((rows[0]?.c ?? 0) === 0) {
      throw new ConflictException('ADMIN_LAST_SUPER_ADMIN');
    }
  }
}
