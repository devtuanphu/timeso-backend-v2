import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminCommunityService } from '../services/admin-community.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { CommunityReportsQueryDto } from '../dto/community-reports-query.dto';
import { ResolveCommunityReportDto } from '../dto/resolve-community-report.dto';

@Controller('admin/community')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminCommunityController {
  constructor(private readonly communityService: AdminCommunityService) {}

  @Get('reports')
  listReports(@Query() query: CommunityReportsQueryDto) {
    return this.communityService.listReports(query);
  }

  @Get('reports/:reportId')
  reportDetail(@Param('reportId', ParseUUIDPipe) reportId: string) {
    return this.communityService.reportDetail(reportId);
  }

  @Post('reports/:reportId/resolve')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  resolve(
    @Param('reportId', ParseUUIDPipe) reportId: string,
    @Body() dto: ResolveCommunityReportDto,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.communityService.resolve(reportId, dto, admin);
  }

  @Post('accounts/:accountId/unban')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  unban(
    @Param('accountId', ParseUUIDPipe) accountId: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.communityService.unban(accountId, admin);
  }
}
