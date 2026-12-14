import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * `?days=` window for the analytics endpoints. Clamped 7..180 when present.
 * No DTO-level default: each controller supplies its own fallback (traffic and
 * activity 30, recruitment 90), so an omitted `days` resolves per endpoint
 * instead of being forced to one shared value.
 */
export class RangeQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(7)
  @Max(180)
  days?: number;
}
