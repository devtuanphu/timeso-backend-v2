import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** The single app_settings key powering the owner app's "Hỗ trợ" (Zalo) button. */
export const SUPPORT_ZALO_PHONE_KEY = 'support_zalo_phone';

@Injectable()
export class AppSettingsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Normalized digits, or null when unset/cleared. */
  async getSupportZaloPhone(): Promise<string | null> {
    const rows: Array<{ value: string | null }> = await this.dataSource.query(
      `SELECT value FROM app_settings WHERE key = $1`,
      [SUPPORT_ZALO_PHONE_KEY],
    );
    return rows.length ? (rows[0].value ?? null) : null;
  }
}
