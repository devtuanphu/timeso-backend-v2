import { Transform } from 'class-transformer';
import { Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';

/**
 * Normalize a raw phone input to bare digits, or null to clear.
 * Strips spaces, dots and dashes; an empty result becomes null.
 */
function normalizePhone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value as string | null;
  const stripped = value.replace(/[\s.-]/g, '');
  return stripped.length === 0 ? null : stripped;
}

export class UpdateSettingsDto {
  // Normalize BEFORE validation, so the stored value is already bare digits and
  // an empty/whitespace input clears the setting (null) instead of failing.
  @Transform(({ value }) => normalizePhone(value))
  // Skip the digit/length checks when clearing (null/undefined).
  @ValidateIf(
    (o: UpdateSettingsDto) =>
      o.supportZaloPhone !== null && o.supportZaloPhone !== undefined,
  )
  @Matches(/^(0|84)\d+$/, {
    message: 'supportZaloPhone phải gồm chữ số, bắt đầu bằng 0 hoặc 84',
  })
  @MinLength(9, { message: 'supportZaloPhone phải có 9–12 chữ số' })
  @MaxLength(12, { message: 'supportZaloPhone phải có 9–12 chữ số' })
  supportZaloPhone: string | null;
}
