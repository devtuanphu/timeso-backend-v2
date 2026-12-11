import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as bcrypt from 'bcrypt';

import {
  AdminAccount,
  AdminStatus,
} from '../entities/admin-account.entity';
import {
  ADMIN_ACCESS_TOKEN_USE,
  AdminJwtPayload,
} from '../admin-jwt.config';
import { AdminLoginThrottle } from './admin-login-throttle';

/**
 * A valid cost-10 bcrypt hash of a throwaway string. When no matching active
 * admin is found we still run bcrypt.compare against this so a missing/disabled
 * account costs the same wall-clock time as a wrong password for a real one.
 * Without it, bcrypt.compare is skipped on the not-found path and the fast
 * return leaks — via timing — which emails exist. The value is not a secret
 * (it matches nothing a caller can supply).
 */
const DUMMY_PASSWORD_HASH =
  '$2b$10$0CnFyZgF6ACukhCb6fc6Pu85WdJHemo6q6gN4/doR6R.gSlKR4/Be';

export interface AdminPublicProfile {
  id: string;
  email: string;
  fullName: string | null;
  role: AdminAccount['role'];
  status?: AdminAccount['status'];
  lastLoginAt?: Date | null;
}

@Injectable()
export class AdminAuthService {
  constructor(
    @InjectRepository(AdminAccount)
    private readonly adminRepository: Repository<AdminAccount>,
    private readonly jwtService: JwtService,
    private readonly throttle: AdminLoginThrottle,
  ) {}

  async login(email: string, password: string, ip: string) {
    // Throttle first: an already-exhausted window is rejected before any DB
    // work or password comparison (429, not 401).
    this.throttle.check(email, ip);

    const normalizedEmail = (email || '').trim().toLowerCase();
    const admin = await this.adminRepository
      .createQueryBuilder('a')
      .addSelect('a.passwordHash')
      .where('lower(a.email) = :email', { email: normalizedEmail })
      .andWhere('a.status = :status', { status: AdminStatus.ACTIVE })
      .getOne();

    // Always compare against a bcrypt hash — the real one when the admin exists
    // and is active, the dummy otherwise — so both paths spend one bcrypt
    // verification. Never short-circuit on `!admin`, or the timing difference
    // enumerates accounts.
    const passwordOk = await bcrypt.compare(
      password,
      admin ? admin.passwordHash : DUMMY_PASSWORD_HASH,
    );

    if (!admin || !passwordOk) {
      this.throttle.recordFailure(email, ip);
      // Generic message: no account enumeration, no active/disabled hint.
      throw new UnauthorizedException('ADMIN_LOGIN_FAILED');
    }

    this.throttle.reset(email, ip);
    admin.lastLoginAt = new Date();
    await this.adminRepository.update(admin.id, {
      lastLoginAt: admin.lastLoginAt,
    });

    const payload: AdminJwtPayload = {
      sub: admin.id,
      email: admin.email,
      role: admin.role,
      tokenUse: ADMIN_ACCESS_TOKEN_USE,
    };
    const accessToken = this.jwtService.sign(payload);

    return {
      accessToken,
      admin: this.toPublic(admin),
    };
  }

  async me(adminId: string): Promise<AdminPublicProfile> {
    const admin = await this.adminRepository.findOne({
      where: { id: adminId },
    });
    if (!admin) {
      throw new UnauthorizedException('ADMIN_TOKEN_INVALID');
    }
    return this.toPublic(admin);
  }

  private toPublic(admin: AdminAccount): AdminPublicProfile {
    return {
      id: admin.id,
      email: admin.email,
      fullName: admin.fullName ?? null,
      role: admin.role,
      status: admin.status,
      lastLoginAt: admin.lastLoginAt ?? null,
    };
  }
}
