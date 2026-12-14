import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminActivityService } from '../services/admin-activity.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { ActivityQueryDto } from '../dto/activity-query.dto';
import { RangeQueryDto } from '../dto/range-query.dto';

@Controller('admin/activity-logs')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminActivityController {
  constructor(private readonly activityService: AdminActivityService) {}

  @Get()
  list(@Query() query: ActivityQueryDto) {
    return this.activityService.list(query);
  }

  @Get('stats')
  stats(@Query() query: RangeQueryDto) {
    return this.activityService.stats(query.days ?? 30);
  }
}
