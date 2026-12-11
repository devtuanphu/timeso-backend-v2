import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminAuditService } from '../services/admin-audit.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AuditQueryDto } from '../dto/audit-query.dto';

@Controller('admin/audit-logs')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminAuditController {
  constructor(private readonly auditService: AdminAuditService) {}

  @Get()
  list(@Query() query: AuditQueryDto) {
    return this.auditService.list(query);
  }
}
