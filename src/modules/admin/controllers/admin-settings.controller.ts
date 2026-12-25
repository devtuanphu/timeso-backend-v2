import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { AdminSettingsService } from '../services/admin-settings.service';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { AdminRolesGuard } from '../guards/admin-roles.guard';
import { AdminRoles } from '../decorators/admin-roles.decorator';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';
import { UpdateSettingsDto } from '../dto/update-settings.dto';

@Controller('admin/settings')
@UseGuards(AdminJwtGuard, AdminRolesGuard)
export class AdminSettingsController {
  constructor(private readonly settingsService: AdminSettingsService) {}

  // No @AdminRoles => any authenticated admin may read.
  @Get()
  get() {
    return this.settingsService.get();
  }

  // Only SUPER_ADMIN may change settings.
  @Put()
  @AdminRoles(AdminRole.SUPER_ADMIN)
  update(
    @Body() dto: UpdateSettingsDto,
    @GetAdmin() admin: AuthenticatedAdmin,
  ) {
    return this.settingsService.update(
      {
        supportZaloPhone: dto.supportZaloPhone,
        supportZaloLink: dto.supportZaloLink,
      },
      admin,
    );
  }
}
