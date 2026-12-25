import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/**
 * app_settings keys behind the owner app's "Hỗ trợ" (Zalo) button. The link
 * (a Zalo group invite) is what current app builds open; the phone is the older
 * setting, still served so app builds released before the link keep working.
 */
export const SUPPORT_ZALO_PHONE_KEY = 'support_zalo_phone';
export const SUPPORT_ZALO_LINK_KEY = 'support_zalo_link';

/** The only shape a support link may have: an https link on zalo.me. */
export const SUPPORT_ZALO_LINK_PATTERN =
  /^https:\/\/zalo\.me\/[A-Za-z0-9/_\-.?=&%]+$/;

@Injectable()
export class AppSettingsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Normalized digits, or null when unset/cleared. */
  getSupportZaloPhone(): Promise<string | null> {
    return this.getValue(SUPPORT_ZALO_PHONE_KEY);
  }

  /** `https://zalo.me/...` link, or null when unset/cleared. */
  getSupportZaloLink(): Promise<string | null> {
    return this.getValue(SUPPORT_ZALO_LINK_KEY);
  }

  private async getValue(key: string): Promise<string | null> {
    const rows: Array<{ value: string | null }> = await this.dataSource.query(
      `SELECT value FROM app_settings WHERE key = $1`,
      [key],
    );
    return rows.length ? (rows[0].value ?? null) : null;
  }
}
