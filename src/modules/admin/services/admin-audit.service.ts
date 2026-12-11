import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AdminAuditLog } from '../entities/admin-audit-log.entity';
import { AuditQueryDto } from '../dto/audit-query.dto';

export interface AuditWriteInput {
  adminId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  details?: Record<string, unknown> | null;
}

@Injectable()
export class AdminAuditService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * Insert one audit row using the caller's transaction manager, so the audit
   * row and the state change commit (or roll back) together.
   */
  async write(manager: EntityManager, input: AuditWriteInput): Promise<void> {
    const row = manager.create(AdminAuditLog, {
      adminId: input.adminId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      details: input.details ?? null,
    });
    await manager.save(row);
  }

  async list(query: AuditQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const qb = this.dataSource
      .createQueryBuilder()
      .select('l.id', 'id')
      .addSelect('l.created_at', 'createdAt')
      .addSelect('l.action', 'action')
      .addSelect('l.target_type', 'targetType')
      .addSelect('l.target_id', 'targetId')
      .addSelect('l.details', 'details')
      .addSelect('a.id', 'adminId')
      .addSelect('a.email', 'adminEmail')
      .addSelect('a.full_name', 'adminFullName')
      .from('admin_audit_logs', 'l')
      .leftJoin('admin_accounts', 'a', 'a.id = l.admin_id');

    if (query.action) {
      qb.andWhere('l.action = :action', { action: query.action });
    }
    if (query.adminId) {
      qb.andWhere('l.admin_id = :adminId', { adminId: query.adminId });
    }

    const total = await qb.getCount();
    const rows = await qb
      .orderBy('l.created_at', 'DESC')
      .offset((page - 1) * limit)
      .limit(limit)
      .getRawMany();

    const items = rows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      details: r.details,
      admin: r.adminId
        ? { id: r.adminId, email: r.adminEmail, fullName: r.adminFullName }
        : null,
    }));

    return { items, total, page, limit };
  }
}
