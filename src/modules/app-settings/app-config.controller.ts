import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AppSettingsService } from './app-settings.service';

/**
 * Client-facing app configuration. Any logged-in account (owner or staff) may
 * read it; it is NOT public. Currently exposes only the support Zalo contact
 * (group link, plus the older phone), which the owner app uses for its
 * "Hỗ trợ" button.
 */
@ApiTags('Cấu hình ứng dụng (App Config)')
@ApiBearerAuth()
@Controller('app-config')
@UseGuards(JwtAuthGuard)
export class AppConfigController {
  constructor(private readonly appSettings: AppSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Cấu hình ứng dụng cho tài khoản đang đăng nhập' })
  async getAppConfig(): Promise<{
    supportZaloLink: string | null;
    supportZaloPhone: string | null;
  }> {
    const [supportZaloLink, supportZaloPhone] = await Promise.all([
      this.appSettings.getSupportZaloLink(),
      this.appSettings.getSupportZaloPhone(),
    ]);
    // supportZaloPhone stays in the response for app builds released before
    // the link existed; current builds open supportZaloLink first.
    return { supportZaloLink, supportZaloPhone };
  }
}
