import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminAccountsService } from '../services/admin-accounts.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { PaginationQueryDto } from '../dto/pagination-query.dto';

@Controller('admin/accounts')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminAccountsController {
  constructor(private readonly accountsService: AdminAccountsService) {}

  @Get()
  list(@Query() query: PaginationQueryDto) {
    return this.accountsService.list(query);
  }

  @Get(':id')
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.accountsService.detail(id);
  }

  @Post(':id/lock')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  lock(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.accountsService.lock(id, admin);
  }

  @Post(':id/unlock')
  @AdminRoles(AdminRole.SUPER_ADMIN)
  unlock(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.accountsService.unlock(id, admin);
  }
}
