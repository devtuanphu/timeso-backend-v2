import { SetMetadata } from '@nestjs/common';
import { AdminRole } from '../entities/admin-account.entity';

export const ADMIN_ROLES_KEY = 'adminRoles';

/** Restrict a route to the listed admin roles. Absent => any authenticated admin. */
export const AdminRoles = (...roles: AdminRole[]) =>
  SetMetadata(ADMIN_ROLES_KEY, roles);
