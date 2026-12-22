import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AppSettingsService } from './app-settings.service';

/**
 * Client-facing app configuration. Any logged-in account (owner or staff) may
 * read it; it is NOT public. Currently exposes only the support Zalo phone,
 * which the owner app uses for its "Hỗ trợ" button.
 */
@ApiTags('Cấu hình ứng dụng (App Config)')
@ApiBearerAuth()
@Controller('app-config')
@UseGuards(JwtAuthGuard)
export class AppConfigController {
  constructor(private readonly appSettings: AppSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Cấu hình ứng dụng cho tài khoản đang đăng nhập' })
  async getAppConfig(): Promise<{ supportZaloPhone: string | null }> {
    return {
      supportZaloPhone: await this.appSettings.getSupportZaloPhone(),
    };
  }
}
