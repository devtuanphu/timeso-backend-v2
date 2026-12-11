import {
  Body,
  Controller,
  Get,
  Ip,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminAuthService } from '../services/admin-auth.service';
import { AdminLoginDto } from '../dto/login.dto';
import { AdminJwtGuard } from '../guards/admin-jwt.guard';
import { GetAdmin } from '../decorators/get-admin.decorator';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';

@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly authService: AdminAuthService) {}

  @Post('login')
  login(@Body() dto: AdminLoginDto, @Ip() ip: string) {
    return this.authService.login(dto.email, dto.password, ip);
  }

  @Get('me')
  @UseGuards(AdminJwtGuard)
  me(@GetAdmin() admin: AuthenticatedAdmin) {
    return this.authService.me(admin.adminId);
  }
}
