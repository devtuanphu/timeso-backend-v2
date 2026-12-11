import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminStoresService } from '../services/admin-stores.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { PaginationQueryDto } from '../dto/pagination-query.dto';

@Controller('admin/stores')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminStoresController {
  constructor(private readonly storesService: AdminStoresService) {}

  @Get()
  list(@Query() query: PaginationQueryDto) {
    return this.storesService.list(query);
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.storesService.detail(id);
  }

  @Post(':id/pause')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  pause(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.storesService.setStatus(id, 'inactive', admin);
  }

  @Post(':id/resume')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  resume(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.storesService.setStatus(id, 'active', admin);
  }
}
