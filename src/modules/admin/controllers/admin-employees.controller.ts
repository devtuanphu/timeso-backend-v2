import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { AdminEmployeesService } from '../services/admin-employees.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { ScopedPaginationQueryDto } from '../dto/scoped-pagination-query.dto';

@Controller('admin/employees')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminEmployeesController {
  constructor(private readonly employeesService: AdminEmployeesService) {}

  @Get()
  list(@Query() query: ScopedPaginationQueryDto) {
    return this.employeesService.list(query);
  }

  @Get('stats')
  stats() {
    return this.employeesService.stats();
  }

  // Declared after the static 'stats' route so it is not shadowed.
  @Get(':profileId')
  detail(@Param('profileId', ParseUUIDPipe) profileId: string) {
    return this.employeesService.detail(profileId);
  }
}
