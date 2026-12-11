import { IsIn } from 'class-validator';
import { AdminRole } from '../entities/admin-account.entity';

export class ChangeRoleDto {
  @IsIn([AdminRole.SUPER_ADMIN, AdminRole.VIEWER])
  role: AdminRole;
}
