import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { PaginationQueryDto } from '../dto/pagination-query.dto';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { AdminAuditService } from './admin-audit.service';
import { likeContains } from './ilike.util';

const ACCOUNT_STATUSES = ['active', 'blocked', 'unverified'];

@Injectable()
export class AdminAccountsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditService: AdminAuditService,
  ) {}

  async list(query: PaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const params: unknown[] = [];
    const where: string[] = ['a.deleted_at IS NULL'];

    if (query.search) {
      params.push(likeContains(query.search));
      const p = `$${params.length}`;
      where.push(
        `(a.full_name ILIKE ${p} ESCAPE '\\' OR a.phone ILIKE ${p} ESCAPE '\\' OR a.email ILIKE ${p} ESCAPE '\\')`,
      );
    }
    if (query.status && ACCOUNT_STATUSES.includes(query.status)) {
      params.push(query.status);
      where.push(`a.status = $${params.length}`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = await this.dataSource.query(
      `SELECT count(*)::int AS c FROM accounts a WHERE ${whereSql}`,
      params,
    );
    const total = totalRow[0]?.c ?? 0;

    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const rows = await this.dataSource.query(
      `SELECT a.id, a.full_name AS "fullName", a.phone, a.email, a.status,
              a.created_at AS "createdAt", a.last_login_at AS "lastLoginAt",
              COALESCE(os.cnt, 0)::int AS "ownedStoreCount",
              COALESCE(ms.cnt, 0)::int AS "membershipCount"
         FROM accounts a
         LEFT JOIN (SELECT owner_account_id, count(*) AS cnt FROM stores WHERE deleted_at IS NULL GROUP BY owner_account_id) os
           ON os.owner_account_id = a.id
         LEFT JOIN (SELECT account_id, count(*) AS cnt FROM employee_profiles WHERE deleted_at IS NULL GROUP BY account_id) ms
           ON ms.account_id = a.id
        WHERE ${whereSql}
        ORDER BY a.created_at DESC
        LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, (page - 1) * limit],
    );

    return { items: rows, total, page, limit };
  }

  async detail(id: string) {
    const accountRows = await this.dataSource.query(
      `SELECT id, full_name AS "fullName", phone, email, status,
              created_at AS "createdAt", last_login_at AS "lastLoginAt"
         FROM accounts WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    if (!accountRows.length) {
      throw new NotFoundException('ACCOUNT_NOT_FOUND');
    }

    const [ownedStores, memberships] = await Promise.all([
      this.dataSource.query(
        `SELECT id, name, status, created_at AS "createdAt"
           FROM stores WHERE owner_account_id = $1 AND deleted_at IS NULL
          ORDER BY created_at DESC LIMIT 100`,
        [id],
      ),
      this.dataSource.query(
        `SELECT ep.store_id AS "storeId", st.name AS "storeName",
                ep.employment_status AS "employmentStatus", ep.created_at AS "createdAt"
           FROM employee_profiles ep
           LEFT JOIN stores st ON st.id = ep.store_id
          WHERE ep.account_id = $1 AND ep.deleted_at IS NULL
          ORDER BY ep.created_at DESC LIMIT 100`,
        [id],
      ),
    ]);

    return { account: accountRows[0], ownedStores, memberships };
  }

  /** Lock: active → blocked, revoke live refresh tokens, audit. */
  async lock(id: string, admin: AuthenticatedAdmin) {
    return this.transition(id, admin, 'lock');
  }

  /** Unlock: blocked → active only. unverified is left untouched. */
  async unlock(id: string, admin: AuthenticatedAdmin) {
    return this.transition(id, admin, 'unlock');
  }

  private async transition(
    id: string,
    admin: AuthenticatedAdmin,
    op: 'lock' | 'unlock',
  ) {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      const rows = await manager.query(
        `SELECT id, status FROM accounts WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      if (!rows.length) {
        throw new NotFoundException('ACCOUNT_NOT_FOUND');
      }
      const current: string = rows[0].status;

      if (op === 'lock') {
        // Idempotent: already blocked is a no-op success (no audit row).
        if (current === 'blocked') {
          return { id, status: current, changed: false };
        }
        // Lock is a transition FROM 'active' only. 'unverified' accounts never
        // finished onboarding; blocking one would conflate two distinct states
        // and later unlock (blocked->active) would silently promote it to
        // active, bypassing verification. Reject instead of mutating.
        if (current !== 'active') {
          throw new ConflictException('ACCOUNT_NOT_ACTIVE');
        }
        await manager.query(`UPDATE accounts SET status = 'blocked' WHERE id = $1`, [id]);
        // Kill live sessions so an existing refresh token cannot mint a new
        // access token after the lock.
        await manager.query(
          `UPDATE account_refresh_tokens SET revoked_at = NOW() WHERE account_id = $1 AND revoked_at IS NULL`,
          [id],
        );
        await this.auditService.write(manager, {
          adminId: admin.adminId,
          action: 'account.lock',
          targetType: 'account',
          targetId: id,
          details: { from: current, to: 'blocked' },
        });
        return { id, status: 'blocked', changed: true };
      }

      // unlock
      if (current !== 'blocked') {
        return { id, status: current, changed: false };
      }
      await manager.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [id]);
      await this.auditService.write(manager, {
        adminId: admin.adminId,
        action: 'account.unlock',
        targetType: 'account',
        targetId: id,
        details: { from: current, to: 'active' },
      });
      return { id, status: 'active', changed: true };
    });
  }
}
