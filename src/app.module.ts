import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AccountsModule } from './modules/accounts/accounts.module';
import { AuthModule } from './modules/auth/auth.module';
import { StoresModule } from './modules/stores/stores.module';
import { MailModule } from './modules/mail/mail.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { DevicesModule } from './modules/devices/devices.module';
import { ChatGroupsModule } from './modules/chat-groups/chat-groups.module';
import { CommunityModule } from './modules/community/community.module';
import { AiReportsModule } from './modules/ai-reports/ai-reports.module';
import { ApproverIdentityChangeModule } from './modules/stores/approver-identity-change.module';
import { AdminModule } from './modules/admin/admin.module';
import { AppSettingsModule } from './modules/app-settings/app-settings.module';
import { ServeStaticModule } from '@nestjs/serve-static';
import { BullModule } from '@nestjs/bullmq';
import { join } from 'path';
import { createAppTypeOrmOptions } from './app-database.config';
import { getAppBullExtraOptions, getAppScheduleOptions } from './app-runtime.config';

@Module({
  imports: [
    ScheduleModule.forRoot(getAppScheduleOptions()),
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'uploads'),
      serveRoot: '/uploads',
    }),
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: createAppTypeOrmOptions,
    }),
    BullModule.forRootAsync({
      extraOptions: getAppBullExtraOptions(),
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => ({
        connection: {
          host: configService.get('REDIS_HOST', 'localhost'),
          port: configService.get('REDIS_PORT', 6379),
          password: configService.get('REDIS_PASSWORD', ''),
        },
      }),
    }),
    AccountsModule,
    AuthModule,
    StoresModule,
    AiReportsModule,
    MailModule,
    NotificationsModule,
    DevicesModule,
    ChatGroupsModule,
    CommunityModule,
    // A4(b): global hook letting the accounts module report an approver's CCCD
    // change to the store owner without a stores-module dependency cycle.
    ApproverIdentityChangeModule,
    AdminModule,
    AppSettingsModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
