
import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsBoolean, IsEnum, IsIn, IsInt, IsObject, IsUUID, IsNumber, IsOptional, IsString, IsArray, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { PayrollCalculationMethod } from '../entities/store-payroll-setting.entity';
import {
  PayrollCalcType,
  PayrollRuleCalcMode,
  PayrollRuleCategory,
  PayrollRuleCode,
} from '../entities/store-payroll-rule.entity';
import { IncrementRuleType } from '../entities/store-payroll-increment-rule.entity';
import { ALLOWED_LATE_MINUTES_MAX } from './store-timekeeping-setting.dto';

// I put some enums in different files. Let's move them to a central place or just redo imports.
// Actually, I put PayrollCalculationMethod in store-payroll-setting.entity.ts. 
// I put PayrollRuleCategory and PayrollCalcType in store-payroll-rule.entity.ts.
// I put IncrementRuleType in store-payroll-increment-rule.entity.ts.

export class PayrollRuleDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() id?: string;
  @ApiProperty() @IsString() @MaxLength(255) name: string;
  @ApiProperty() @IsString() ruleType: string;
  @ApiProperty({ enum: ['amount', 'percentage', 'shift'] }) @IsEnum(['amount', 'percentage', 'shift']) calcType: string;
  @ApiProperty() @IsNumber() @Min(0) value: number;
  // v2 (Thiết lập tính lương mới); chỉ đọc khi body có rulesVersion = 2.
  @ApiProperty({ required: false, enum: PayrollRuleCode }) @IsOptional() @IsIn(Object.values(PayrollRuleCode)) code?: string;
  @ApiProperty({ required: false, enum: PayrollRuleCalcMode }) @IsOptional() @IsIn(Object.values(PayrollRuleCalcMode)) calcMode?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsNumber() @Min(0) @Max(100000) threshold?: number;
  @ApiProperty({ required: false }) @IsOptional() @IsString() @MaxLength(300) description?: string;
  @ApiProperty({ required: false }) @IsOptional() @IsBoolean() isActive?: boolean;
  // v3: cách tính chi tiết (kiểm và chuẩn hoá ở normalizeRuleCalcConfig); chỉ
  // đọc khi body có rulesVersion = 3.
  @ApiProperty({ required: false }) @IsOptional() @IsObject() calcConfig?: Record<string, unknown>;
  // v3: phạm vi áp dụng; rỗng / thiếu = toàn cửa hàng.
  @ApiProperty({ required: false, type: [String] }) @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('4', { each: true }) employeeProfileIds?: string[];
  // Phiên bản khoản (chỉ đọc): GET trả kèm và app chủ gửi lại nguyên dòng
  // phúc lợi khi lưu. Nhận để không bị 400 "should not exist", nhưng không
  // bao giờ ghi — phiên bản chỉ do backend đặt (nextPayrollRuleVersion).
  @ApiProperty({ required: false, readOnly: true }) @IsOptional() @IsString() @MaxLength(64) lineageId?: string | null;
  @ApiProperty({ required: false, readOnly: true }) @IsOptional() @IsString() @MaxLength(32) validFrom?: string | null;
  @ApiProperty({ required: false, readOnly: true }) @IsOptional() @IsString() @MaxLength(32) validTo?: string | null;
}

export class IncrementRuleDto {
  @ApiProperty({ required: false }) @IsOptional() @IsString() id?: string;
  @ApiProperty({ enum: ['periodic', 'seniority'] }) @IsEnum(['periodic', 'seniority']) type: string;
  @ApiProperty() @IsString() conditionType: string;
  @ApiProperty() @IsString() conditionValue: string;
  @ApiProperty({ enum: ['amount', 'percentage', 'shift'] }) @IsEnum(['amount', 'percentage', 'shift']) calcType: string;
  @ApiProperty() @IsNumber() value: number;
}

export class RolePayrollDto {
  @ApiProperty() @IsString() id: string;
  @ApiProperty() @IsString() name: string;
  @ApiProperty() @IsNumber() coefficient: number;
  @ApiProperty() @IsNumber() allowance: number;
}

const LATE_GRACE_MESSAGE = `Miễn trừ đi muộn phải là số phút nguyên từ 0 đến ${ALLOWED_LATE_MINUTES_MAX}.`;
const EARLY_GRACE_MESSAGE = `Miễn trừ về sớm phải là số phút nguyên từ 0 đến ${ALLOWED_LATE_MINUTES_MAX}.`;

/** Quy định đi muộn / về sớm (late-early-policy.ts): chấm công và tiền phạt dùng chung. */
export class LateEarlyPolicyDto {
  @ApiProperty({ minimum: 0, maximum: ALLOWED_LATE_MINUTES_MAX })
  @IsInt({ message: LATE_GRACE_MESSAGE })
  @Min(0, { message: LATE_GRACE_MESSAGE })
  @Max(ALLOWED_LATE_MINUTES_MAX, { message: LATE_GRACE_MESSAGE })
  allowedLateMinutes: number;

  @ApiProperty({ minimum: 0, maximum: ALLOWED_LATE_MINUTES_MAX })
  @IsInt({ message: EARLY_GRACE_MESSAGE })
  @Min(0, { message: EARLY_GRACE_MESSAGE })
  @Max(ALLOWED_LATE_MINUTES_MAX, { message: EARLY_GRACE_MESSAGE })
  allowedEarlyLeaveMinutes: number;

  @ApiProperty({ description: 'false = tính đủ công dù đi muộn / về sớm' })
  @IsBoolean()
  deductWorkTime: boolean;
}

export class UpdatePayrollSettingDto {
  /**
   * 2 = app gửi đủ danh sách khoản thưởng / vi phạm v2 (cả khoản đang tắt).
   * Bỏ trống = app cũ: chỉ đụng tới khoản cũ đang bật, không bao giờ xoá khoản
   * v2 hay khoản đang tắt mà app cũ không nhìn thấy.
   * 3 = như 2, kèm calcConfig của từng khoản (cách tính chi tiết).
   */
  @ApiProperty({ required: false }) @IsOptional() @IsIn([2, 3]) rulesVersion?: number;

  @ApiProperty({ enum: ['hour', 'shift', 'day', 'month', 'flexible'] }) @IsOptional() @IsString() calculationMethod?: string;
  @ApiProperty() @IsOptional() @IsString() priorityCalcType?: string;
  @ApiProperty() @IsOptional() @IsNumber() priorityCalcValue?: number;
  @ApiProperty() @IsOptional() @IsString() alternativeCalcType?: string;
  @ApiProperty() @IsOptional() @IsNumber() alternativeCalcValue?: number;

  @ApiProperty({ type: [PayrollRuleDto] }) @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PayrollRuleDto) bonuses?: PayrollRuleDto[];
  @ApiProperty({ type: [PayrollRuleDto] }) @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PayrollRuleDto) fines?: PayrollRuleDto[];
  @ApiProperty({ type: [PayrollRuleDto] }) @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => PayrollRuleDto) benefits?: PayrollRuleDto[];
  @ApiProperty({ type: [IncrementRuleDto] }) @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => IncrementRuleDto) incrementRules?: IncrementRuleDto[];
  @ApiProperty({ type: [RolePayrollDto] }) @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => RolePayrollDto) roles?: RolePayrollDto[];

  /** Bỏ trống (app cũ): giữ nguyên quy định chấm công đang có. */
  @ApiProperty({ required: false, type: LateEarlyPolicyDto }) @IsOptional() @IsObject() @ValidateNested() @Type(() => LateEarlyPolicyDto) lateEarly?: LateEarlyPolicyDto;
}
