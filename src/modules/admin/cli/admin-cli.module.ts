import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { createAppTypeOrmOptions } from '../../../app-database.config';
import { AdminAccount } from '../entities/admin-account.entity';

/**
 * Minimal standalone context for the create-admin CLI. It deliberately does
 * NOT import AppModule: AppModule wires ScheduleModule and BullMQ, which in
 * production would open Redis and register cron schedulers for a one-shot
 * script. DB resolution is identical to the app (createAppTypeOrmOptions), so
 * the CLI reads no extra environment the app does not already read.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: createAppTypeOrmOptions,
    }),
    TypeOrmModule.forFeature([AdminAccount]),
  ],
})
export class AdminCliModule {}
