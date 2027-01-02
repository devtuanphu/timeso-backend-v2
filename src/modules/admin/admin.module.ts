import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AdminAccount } from './entities/admin-account.entity';
import { AdminAuditLog } from './entities/admin-audit-log.entity';
import { getAdminJwtExpiresIn, requireAdminJwtSecret } from './admin-jwt.config';
import { AdminJwtStrategy } from './strategies/admin-jwt.strategy';
import { AdminJwtGuard } from './guards/admin-jwt.guard';
import { AdminRolesGuard } from './guards/admin-roles.guard';
import { AdminLoginThrottle } from './services/admin-login-throttle';
import { AdminAuthService } from './services/admin-auth.service';
import { AdminAuditService } from './services/admin-audit.service';
import { AdminStatsService } from './services/admin-stats.service';
import { AdminStoresService } from './services/admin-stores.service';
import { AdminAccountsService } from './services/admin-accounts.service';
import { AdminAdminsService } from './services/admin-admins.service';
import { AdminAnalyticsService } from './services/admin-analytics.service';
import { AdminEmployeesService } from './services/admin-employees.service';
import { AdminRecruitmentService } from './services/admin-recruitment.service';
import { AdminActivityService } from './services/admin-activity.service';
import { AdminAuthController } from './controllers/admin-auth.controller';
import { AdminStatsController } from './controllers/admin-stats.controller';
import { AdminStoresController } from './controllers/admin-stores.controller';
import { AdminAccountsController } from './controllers/admin-accounts.controller';
import { AdminAdminsController } from './controllers/admin-admins.controller';
import { AdminAuditController } from './controllers/admin-audit.controller';
import { AdminAnalyticsController } from './controllers/admin-analytics.controller';
import { AdminEmployeesController } from './controllers/admin-employees.controller';
import { AdminRecruitmentController } from './controllers/admin-recruitment.controller';
import { AdminActivityController } from './controllers/admin-activity.controller';
import { AdminFeedbackController } from './controllers/admin-feedback.controller';
import { AdminFeedbackService } from './services/admin-feedback.service';
import { AdminSettingsController } from './controllers/admin-settings.controller';
import { AdminSettingsService } from './services/admin-settings.service';
import { AdminCommunityController } from './controllers/admin-community.controller';
import { AdminCommunityService } from './services/admin-community.service';

@Module({
  imports: [
    ConfigModule,
    PassportModule,
    // Admin-only JWT: isolated secret (distinct from owner/staff secrets) and
    // its own TTL. The factory throws at boot in production if the secret is
    // missing or collides with JWT_SECRET/JWT_REFRESH_SECRET.
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: requireAdminJwtSecret(configService),
        signOptions: { expiresIn: getAdminJwtExpiresIn(configService) as never },
      }),
    }),
    TypeOrmModule.forFeature([AdminAccount, AdminAuditLog]),
  ],
  controllers: [
    AdminAuthController,
    AdminStatsController,
    AdminStoresController,
    AdminAccountsController,
    AdminAdminsController,
    AdminAuditController,
    AdminAnalyticsController,
    AdminEmployeesController,
    AdminRecruitmentController,
    AdminActivityController,
    AdminFeedbackController,
    AdminSettingsController,
    AdminCommunityController,
  ],
  providers: [
    AdminJwtStrategy,
    AdminJwtGuard,
    AdminRolesGuard,
    AdminLoginThrottle,
    AdminAuthService,
    AdminAuditService,
    AdminStatsService,
    AdminStoresService,
    AdminAccountsService,
    AdminAdminsService,
    AdminAnalyticsService,
    AdminEmployeesService,
    AdminRecruitmentService,
    AdminActivityService,
    AdminFeedbackService,
    AdminSettingsService,
    AdminCommunityService,
  ],
})
export class AdminModule {}
