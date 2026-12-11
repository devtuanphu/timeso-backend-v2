import { Controller, Get, UseGuards } from '@nestjs/common';
import { AdminStatsService } from '../services/admin-stats.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';

@Controller('admin/stats')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminStatsController {
  constructor(private readonly statsService: AdminStatsService) {}

  @Get('overview')
  overview() {
    return this.statsService.overview();
  }
}
