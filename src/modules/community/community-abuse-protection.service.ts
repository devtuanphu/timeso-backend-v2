import { Injectable } from '@nestjs/common';
import { communityRateLimited } from './community-errors';
import {
  COMMUNITY_HTTP_IP_ACCOUNT_CAPACITY,
  COMMUNITY_HTTP_LIMITS,
  CommunityHttpRoute,
} from './community-rate-limits';

interface WindowCounter {
  startedAt: number;
  count: number;
}

/**
 * Cửa sổ trượt trong bộ nhớ (sao chép ChatAbuseProtectionService). Quota theo
 * tài khoản là chính; quota theo IP chỉ là lưới an toàn thô. Bên gọi phải
 * truyền địa chỉ request trực tiếp, không bao giờ X-Forwarded-For.
 */
@Injectable()
export class CommunityAbuseProtectionService {
  private readonly counters = new Map<string, WindowCounter>();

  assertHttp(
    route: CommunityHttpRoute,
    accountId: string,
    ipAddress: string | undefined,
    now = Date.now(),
  ): void {
    const limit = COMMUNITY_HTTP_LIMITS[route];
    this.take(`${route}:account:${accountId}`, limit, now);
    this.take(
      `${route}:ip:${ipAddress || 'unknown'}`,
      {
        max: limit.max * COMMUNITY_HTTP_IP_ACCOUNT_CAPACITY,
        windowMs: limit.windowMs,
      },
      now,
    );
    if (this.counters.size > 10_000) this.prune(now);
  }

  private take(
    key: string,
    limit: { max: number; windowMs: number },
    now: number,
  ): void {
    const current = this.counters.get(key);
    if (!current || now - current.startedAt >= limit.windowMs) {
      this.counters.set(key, { startedAt: now, count: 1 });
      return;
    }
    if (current.count >= limit.max) {
      throw communityRateLimited();
    }
    current.count += 1;
  }

  private prune(now: number): void {
    for (const [key, counter] of this.counters) {
      if (now - counter.startedAt >= 60_000) this.counters.delete(key);
    }
  }
}
