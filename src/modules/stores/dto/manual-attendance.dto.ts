import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional } from 'class-validator';

/**
 * Owner records a missing check-in and/or check-out for an employee's shift.
 * At least one is required; the service refuses an empty body.
 */
export class RecordManualAttendanceDto {
  @ApiPropertyOptional({
    example: '2026-12-09T12:56:00+07:00',
    description: 'Giờ vào ca (ISO 8601). Bỏ trống nếu chỉ chấm giờ ra.',
  })
  @IsOptional()
  @IsISO8601()
  checkInAt?: string;

  @ApiPropertyOptional({
    example: '2026-12-09T21:00:00+07:00',
    description: 'Giờ ra ca (ISO 8601). Bỏ trống nếu chỉ chấm giờ vào.',
  })
  @IsOptional()
  @IsISO8601()
  checkOutAt?: string;
}
