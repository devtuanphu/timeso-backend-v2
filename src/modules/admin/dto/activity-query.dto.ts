import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const ACTIVITY_ACTOR_ROLES = ['owner', 'staff', 'system'] as const;

/** Filters for the system activity (activity_logs) feed. */
export class ActivityQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @IsUUID()
  storeId?: string;

  @IsOptional()
  @IsIn(ACTIVITY_ACTOR_ROLES)
  actorRole?: (typeof ACTIVITY_ACTOR_ROLES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  action?: string;

  /** Inclusive VN calendar-day bounds, 'YYYY-MM-DD'. */
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}
