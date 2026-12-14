import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminRecruitmentService } from '../services/admin-recruitment.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { RangeQueryDto } from '../dto/range-query.dto';
import { PaginationQueryDto } from '../dto/pagination-query.dto';
import { ScopedPaginationQueryDto } from '../dto/scoped-pagination-query.dto';

@Controller('admin/recruitment')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminRecruitmentController {
  constructor(private readonly recruitmentService: AdminRecruitmentService) {}

  @Get('stats')
  stats(@Query() query: RangeQueryDto) {
    return this.recruitmentService.stats(query.days ?? 90);
  }

  @Get('postings')
  postings(@Query() query: PaginationQueryDto) {
    return this.recruitmentService.postings(query);
  }

  @Get('applications')
  applications(@Query() query: ScopedPaginationQueryDto) {
    return this.recruitmentService.applications(query);
  }
}
