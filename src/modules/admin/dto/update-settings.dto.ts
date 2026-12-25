import { Transform } from 'class-transformer';
import { Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { SUPPORT_ZALO_LINK_PATTERN } from '../../app-settings/app-settings.service';

/**
 * Normalize a raw phone input to bare digits, or null to clear.
 * Strips spaces, dots and dashes; an empty result becomes null.
 */
function normalizePhone(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return value as string | null;
  const stripped = value.replace(/[\s.-]/g, '');
  return stripped.length === 0 ? null : stripped;
}

/**
 * Trim a raw link input, or null to clear. A link pasted without its scheme
 * (`zalo.me/g/...`) gets `https://`; anything else is left for validation.
 */
function normalizeLink(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return value as string | null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return /^zalo\.me\//i.test(trimmed) ? `https://${trimmed}` : trimmed;
}

/**
 * Each field is independent: omitted = leave that setting alone, null/empty =
 * clear it, a value = set it. The admin site sends only the one it edits.
 */
export class UpdateSettingsDto {
  // Normalize BEFORE validation, so the stored value is already bare digits and
  // an empty/whitespace input clears the setting (null) instead of failing.
  @Transform(({ value }) => normalizePhone(value))
  // Skip the digit/length checks when clearing (null) or not sent (undefined).
  @ValidateIf(
    (o: UpdateSettingsDto) =>
      o.supportZaloPhone !== null && o.supportZaloPhone !== undefined,
  )
  @Matches(/^(0|84)\d+$/, {
    message: 'supportZaloPhone phải gồm chữ số, bắt đầu bằng 0 hoặc 84',
  })
  @MinLength(9, { message: 'supportZaloPhone phải có 9–12 chữ số' })
  @MaxLength(12, { message: 'supportZaloPhone phải có 9–12 chữ số' })
  supportZaloPhone?: string | null;

  // The owner app opens this link as-is, so only an https link on zalo.me is
  // accepted — never an arbitrary site.
  @Transform(({ value }) => normalizeLink(value))
  @ValidateIf(
    (o: UpdateSettingsDto) =>
      o.supportZaloLink !== null && o.supportZaloLink !== undefined,
  )
  @Matches(SUPPORT_ZALO_LINK_PATTERN, {
    message: 'supportZaloLink phải là link Zalo dạng https://zalo.me/...',
  })
  @MaxLength(200, { message: 'supportZaloLink tối đa 200 ký tự' })
  supportZaloLink?: string | null;
}
