import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { AdminRole } from './entities/admin-account.entity';

export const ADMIN_JWT_SECRET_REQUIRED = 'ADMIN_JWT_SECRET_REQUIRED';
export const ADMIN_JWT_SECRET_COLLISION = 'ADMIN_JWT_SECRET_COLLISION';

/** Discriminates admin tokens from owner/staff access/refresh tokens. */
export const ADMIN_ACCESS_TOKEN_USE = 'admin_access' as const;

export interface AdminJwtPayload {
  sub: string;
  email: string;
  role: AdminRole;
  tokenUse: typeof ADMIN_ACCESS_TOKEN_USE;
}

/**
 * Per-process fallback secret, generated once when ADMIN_JWT_SECRET is unset in
 * a non-production environment. It MUST be cached: the JwtModule factory and
 * the Passport strategy each resolve the secret independently, and a fresh
 * random on each call would make every admin token fail verification.
 */
let generatedSecret: string | null = null;

/** Test-only: forget the cached fallback so each case starts clean. */
export const __resetAdminJwtSecretCacheForTests = (): void => {
  generatedSecret = null;
};

/**
 * The ONLY environments where a missing ADMIN_JWT_SECRET is allowed to fall
 * back to a random per-process secret. Everything else — including an UNSET
 * NODE_ENV (how prod pm2 id 20 actually runs) and any typo — is treated as
 * production and must fail fast. Allowlisting the safe envs, instead of
 * blocklisting only 'production', closes the gap where unset NODE_ENV silently
 * booted with a throwaway secret.
 */
const FALLBACK_ALLOWED_ENVS = new Set(['development', 'test']);

const allowsSecretFallback = (configService: ConfigService): boolean =>
  FALLBACK_ALLOWED_ENVS.has(
    (configService.get<string>('NODE_ENV') || '').trim().toLowerCase(),
  );

/**
 * Resolve the admin JWT secret with these invariants:
 *  - never equal to JWT_SECRET or JWT_REFRESH_SECRET (would let an owner token
 *    be forged/accepted as an admin token, or vice versa) → throw on collision;
 *  - required (throw) when missing UNLESS NODE_ENV is exactly 'development' or
 *    'test' — fail fast at boot in production and whenever NODE_ENV is unset or
 *    any other value;
 *  - only in 'development'/'test', when missing, generate a random per-process
 *    secret and warn once, so existing e2e/unit suites that boot AppModule keep
 *    working without setting the variable.
 */
export const requireAdminJwtSecret = (configService: ConfigService): string => {
  const secret = configService.get<string>('ADMIN_JWT_SECRET');
  const jwtSecret = configService.get<string>('JWT_SECRET');
  const refreshSecret = configService.get<string>('JWT_REFRESH_SECRET');
  const present = typeof secret === 'string' && secret.trim().length > 0;

  if (present) {
    if (secret === jwtSecret || secret === refreshSecret) {
      throw new Error(ADMIN_JWT_SECRET_COLLISION);
    }
    return secret as string;
  }

  if (!allowsSecretFallback(configService)) {
    throw new Error(ADMIN_JWT_SECRET_REQUIRED);
  }

  if (!generatedSecret) {
    generatedSecret = randomBytes(48).toString('hex');
    // Never log the value itself.
    console.warn(
      'ADMIN_JWT_SECRET not set; admin tokens valid only for this process',
    );
  }
  return generatedSecret;
};

export const getAdminJwtExpiresIn = (configService: ConfigService): string =>
  configService.get<string>('ADMIN_JWT_EXPIRES_IN') || '8h';
