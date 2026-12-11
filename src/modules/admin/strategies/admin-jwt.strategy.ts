import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  AdminAccount,
  AdminStatus,
} from '../entities/admin-account.entity';
import {
  ADMIN_ACCESS_TOKEN_USE,
  AdminJwtPayload,
  requireAdminJwtSecret,
} from '../admin-jwt.config';

export interface AuthenticatedAdmin {
  adminId: string;
  email: string;
  role: AdminAccount['role'];
}

@Injectable()
export class AdminJwtStrategy extends PassportStrategy(Strategy, 'admin-jwt') {
  constructor(
    configService: ConfigService,
    @InjectRepository(AdminAccount)
    private readonly adminRepository: Repository<AdminAccount>,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: requireAdminJwtSecret(configService),
    });
  }

  async validate(
    payload: Partial<AdminJwtPayload> & { iat?: number },
  ): Promise<AuthenticatedAdmin> {
    // Reject anything that is not an admin access token. Owner/staff tokens are
    // already rejected by the distinct secret, but the tokenUse check means a
    // future secret mix-up still cannot cross the boundary.
    if (!payload.sub || payload.tokenUse !== ADMIN_ACCESS_TOKEN_USE) {
      throw new UnauthorizedException('ADMIN_TOKEN_INVALID');
    }
    const admin = await this.adminRepository.findOne({
      where: { id: payload.sub, status: AdminStatus.ACTIVE },
      select: { id: true, email: true, role: true, passwordChangedAt: true },
    });
    if (!admin) {
      throw new UnauthorizedException('ADMIN_TOKEN_INVALID');
    }
    // A password reset invalidates tokens issued before it. iat has second
    // precision, so compare against the reset instant floored to seconds: a
    // token minted in the same second as the reset survives (negligible window)
    // rather than rejecting a login made right after the reset.
    if (
      admin.passwordChangedAt &&
      (typeof payload.iat !== 'number' ||
        payload.iat < Math.floor(admin.passwordChangedAt.getTime() / 1000))
    ) {
      throw new UnauthorizedException('ADMIN_TOKEN_INVALID');
    }
    return { adminId: admin.id, email: admin.email, role: admin.role };
  }
}
