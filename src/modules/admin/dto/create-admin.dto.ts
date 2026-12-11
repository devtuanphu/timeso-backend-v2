import { IsEmail, IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import { AdminRole } from '../entities/admin-account.entity';

export class CreateAdminDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  fullName: string;

  @IsIn([AdminRole.SUPER_ADMIN, AdminRole.VIEWER])
  role: AdminRole;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;
}
