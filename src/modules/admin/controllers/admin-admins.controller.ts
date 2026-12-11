import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminAdminsService } from '../services/admin-admins.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole, AdminStatus } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { CreateAdminDto } from '../dto/create-admin.dto';
import { ChangeRoleDto } from '../dto/change-role.dto';
import { ResetPasswordDto } from '../dto/reset-password.dto';

@Controller('admin/admins')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
@AdminRoles(AdminRole.SUPER_ADMIN)
export class AdminAdminsController {
  constructor(private readonly adminsService: AdminAdminsService) {}

  @Get()
  list() {
    return this.adminsService.list();
  }

  @Post()
  create(@Body() dto: CreateAdminDto, @GetAdmin() admin: AuthenticatedAdmin) {
    return this.adminsService.create(dto, admin);
  }

  @Patch(':id/role')
  changeRole(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeRoleDto,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.adminsService.changeRole(id, dto.role, admin);
  }

  @Post(':id/disable')
  disable(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.adminsService.setStatus(id, AdminStatus.DISABLED, admin);
  }

  @Post(':id/enable')
  enable(
    @Param('id', ParseUUIDPipe) id: string,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.adminsService.setStatus(id, AdminStatus.ACTIVE, admin);
  }

  @Post(':id/reset-password')
  resetPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResetPasswordDto,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.adminsService.resetPassword(id, dto.password, admin);
  }
}
