import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminAnalyticsService } from '../services/admin-analytics.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { RangeQueryDto } from '../dto/range-query.dto';

@Controller('admin/analytics')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminAnalyticsController {
  constructor(private readonly analyticsService: AdminAnalyticsService) {}

  @Get('traffic')
  traffic(@Query() query: RangeQueryDto) {
    return this.analyticsService.traffic(query.days ?? 30);
  }

  @Get('growth')
  growth(@Query() query: RangeQueryDto) {
    return this.analyticsService.growth(query.days ?? 30);
  }
}
