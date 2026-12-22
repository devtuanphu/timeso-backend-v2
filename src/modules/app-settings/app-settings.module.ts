import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppSetting } from './entities/app-setting.entity';
import { AppSettingsService } from './app-settings.service';
import { AppConfigController } from './app-config.controller';

/**
 * Owns the app_settings table and the client-facing GET /app-config. The admin
 * console writes app_settings via AdminModule (raw SQL + audit in one
 * transaction); this module only reads it for owner/staff clients.
 */
@Module({
  imports: [TypeOrmModule.forFeature([AppSetting])],
  controllers: [AppConfigController],
  providers: [AppSettingsService],
  exports: [AppSettingsService],
})
export class AppSettingsModule {}
