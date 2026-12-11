import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ADMIN_ROLES_KEY } from '../decorators/admin-roles.decorator';
import { AdminRole } from '../entities/admin-account.entity';
import { AuthenticatedAdmin } from '../strategies/admin-jwt.strategy';

@Injectable()
export class AdminRolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<AdminRole[] | undefined>(
      ADMIN_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    // No role metadata => only authentication (AdminJwtGuard) is required.
    if (!required || required.length === 0) {
      return true;
    }
    const admin = context.switchToHttp().getRequest().user as
      | AuthenticatedAdmin
      | undefined;
    if (!admin || !required.includes(admin.role)) {
      throw new ForbiddenException('ADMIN_ROLE_FORBIDDEN');
    }
    return true;
  }
}
