import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

interface ThrottleEntry {
  count: number;
  firstAt: number;
}

/** Max failed attempts per email+IP inside the window before blocking. */
const MAX_FAILURES = 5;
/**
 * Max failed attempts per IP (across ALL emails) inside the window. Catches an
 * attacker spraying one password over many distinct emails from one IP, which
 * the email+IP limit alone never trips because each key stays under 5.
 */
const MAX_IP_FAILURES = 20;
/** Sliding window length: 15 minutes. */
const WINDOW_MS = 15 * 60 * 1000;

/**
 * In-process login throttle keyed by lower(email)+'|'+ip, plus a coarser per-IP
 * counter. Chosen over a new dependency (no @nestjs/throttler installed)
 * because the admin backend is a single instance.
 *
 * `ip` is whatever the request reported (req.ip). Express `trust proxy` is NOT
 * enabled (out of scope), so behind a reverse proxy req.ip is the proxy's
 * address; the per-IP bucket is therefore skipped for loopback (see
 * countsPerIp) and the email+IP bucket protects individual accounts. Other limitations:
 * state resets on restart and is not shared across replicas. Acceptable v1.
 */
@Injectable()
export class AdminLoginThrottle {
  private readonly attempts = new Map<string, ThrottleEntry>();
  private readonly ipAttempts = new Map<string, ThrottleEntry>();

  private key(email: string, ip: string): string {
    return `${(email || '').trim().toLowerCase()}|${ip || ''}`;
  }

  private ipKey(ip: string): string {
    return ip || '';
  }

  /**
   * The per-IP bucket only means something when `ip` is the real client. On
   * prod the backend sits behind nginx (no X-Real-IP, trust proxy off) and the
   * admin web calls it server-side from Next, so every request arrives from
   * loopback — a shared bucket there would let anyone lock ALL admins out with
   * 20 bad attempts. Skip it for loopback/unknown; the per-email bucket still
   * applies everywhere.
   */
  private countsPerIp(ip: string): boolean {
    const v = (ip || '').trim();
    return !(v === '' || v === '::1' || v.startsWith('127.') || v.startsWith('::ffff:127.'));
  }

  private evictIfExpired(
    map: Map<string, ThrottleEntry>,
    key: string,
    now: number,
  ): ThrottleEntry | undefined {
    const entry = map.get(key);
    if (entry && now - entry.firstAt >= WINDOW_MS) {
      map.delete(key);
      return undefined;
    }
    return entry;
  }

  /**
   * Throw 429 when EITHER the email+IP window already holds MAX_FAILURES
   * failures OR the per-IP window already holds MAX_IP_FAILURES failures.
   */
  check(email: string, ip: string, now: number = Date.now()): void {
    const entry = this.evictIfExpired(this.attempts, this.key(email, ip), now);
    const ipEntry = this.countsPerIp(ip)
      ? this.evictIfExpired(this.ipAttempts, this.ipKey(ip), now)
      : undefined;
    if (
      (entry && entry.count >= MAX_FAILURES) ||
      (ipEntry && ipEntry.count >= MAX_IP_FAILURES)
    ) {
      throw new HttpException(
        'Quá nhiều lần đăng nhập thất bại. Vui lòng thử lại sau.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  recordFailure(email: string, ip: string, now: number = Date.now()): void {
    this.bump(this.attempts, this.key(email, ip), now);
    if (this.countsPerIp(ip)) this.bump(this.ipAttempts, this.ipKey(ip), now);
  }

  private bump(
    map: Map<string, ThrottleEntry>,
    key: string,
    now: number,
  ): void {
    const entry = this.evictIfExpired(map, key, now);
    if (!entry) {
      map.set(key, { count: 1, firstAt: now });
    } else {
      entry.count += 1;
    }
  }

  /**
   * On success clear ONLY the email+IP bucket. The per-IP bucket is left alone
   * on purpose: one correct login must not reset the spray counter, or an
   * attacker with any single valid credential could wipe the per-IP tally at
   * will and defeat MAX_IP_FAILURES.
   */
  reset(email: string, ip: string): void {
    this.attempts.delete(this.key(email, ip));
  }
}
