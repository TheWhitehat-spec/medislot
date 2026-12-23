import 'server-only';
import { db, type DbOrTx } from '../db';

// Postgres-backed fixed-window counters, atomic via INSERT ... ON CONFLICT (works across instances).
export interface HitResult {
  allowed: boolean;
  count: number;
  retryAfterSec: number;
}

interface Row {
  count: number;
  windowStart: Date;
  blockedUntil: Date | null;
  now: Date;
}

export class RateLimitedError extends Error {
  constructor(public readonly retryAfterSec: number) {
    super('Too many requests');
    this.name = 'RateLimitedError';
  }
}

/** Count one event against `key`; allowed while count <= limit within the window and not blocked. */
export async function hit(key: string, limit: number, windowSec: number, client: DbOrTx = db): Promise<HitResult> {
  const rows = await client.$queryRaw<Row[]>`
    INSERT INTO rate_limit_bucket ("key", "windowStart", "count")
    VALUES (${key}, now(), 1)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN rate_limit_bucket."windowStart" <= now() - make_interval(secs => ${windowSec})
                     THEN 1 ELSE rate_limit_bucket."count" + 1 END,
      "windowStart" = CASE WHEN rate_limit_bucket."windowStart" <= now() - make_interval(secs => ${windowSec})
                     THEN now() ELSE rate_limit_bucket."windowStart" END
    RETURNING "count", "windowStart", "blockedUntil", now() AS "now"`;
  const r = rows[0]!;
  const nowMs = r.now.getTime();
  if (r.blockedUntil && r.blockedUntil.getTime() > nowMs) {
    return { allowed: false, count: r.count, retryAfterSec: Math.ceil((r.blockedUntil.getTime() - nowMs) / 1000) };
  }
  const windowEnd = r.windowStart.getTime() + windowSec * 1000;
  return {
    allowed: r.count <= limit,
    count: r.count,
    retryAfterSec: Math.max(1, Math.ceil((windowEnd - nowMs) / 1000)),
  };
}

/** Throws RateLimitedError (-> 429 + Retry-After) when over the limit. */
export async function enforce(key: string, limit: number, windowSec: number, client: DbOrTx = db): Promise<void> {
  const r = await hit(key, limit, windowSec, client);
  if (!r.allowed) throw new RateLimitedError(r.retryAfterSec);
}

/** Returns remaining block time in seconds (0 if not blocked). Does not count an event. */
export async function blockedFor(key: string, client: DbOrTx = db): Promise<number> {
  const rows = await client.$queryRaw<{ s: number | null }[]>`
    SELECT CEIL(EXTRACT(EPOCH FROM ("blockedUntil" - now())))::int AS s
    FROM rate_limit_bucket WHERE "key" = ${key} AND "blockedUntil" > now()`;
  return rows[0]?.s ?? 0;
}

export async function block(key: string, seconds: number, client: DbOrTx = db): Promise<void> {
  await client.$executeRaw`
    INSERT INTO rate_limit_bucket ("key", "windowStart", "count", "blockedUntil")
    VALUES (${key}, now(), 0, now() + make_interval(secs => ${seconds}))
    ON CONFLICT ("key") DO UPDATE SET "blockedUntil" = now() + make_interval(secs => ${seconds})`;
}

export async function reset(key: string, client: DbOrTx = db): Promise<void> {
  await client.$executeRaw`DELETE FROM rate_limit_bucket WHERE "key" = ${key}`;
}

/** Limits from DESIGN §3.6 / §17. */
export const LIMITS = {
  loginPerAccount: { limit: 5, windowSec: 15 * 60 },
  loginPerIp: { limit: 20, windowSec: 15 * 60 },
  registerPerIp: { limit: 5, windowSec: 60 * 60 },
  registerPerPrefix: { limit: 20, windowSec: 60 * 60 },
  passwordResetPerAccount: { limit: 3, windowSec: 60 * 60 },
  /** Per-kind caps per target address (L5, CP1-M2). */
  emailPerAddress: {
    EMAIL_VERIFY: { limit: 3, windowSec: 24 * 60 * 60 },
    PASSWORD_RESET: { limit: 3, windowSec: 24 * 60 * 60 },
    LOGIN_DETAILS: { limit: 3, windowSec: 24 * 60 * 60 },
    ACCOUNT_EXISTS: { limit: 1, windowSec: 24 * 60 * 60 },
  },
  resendVerificationPerIp: { limit: 10, windowSec: 60 * 60 },
  loginPerKnownDevice: { limit: 10, windowSec: 15 * 60 },
  reauthPerUser: { limit: 5, windowSec: 15 * 60 },
  mfaAttemptsPerSession: 5,
  /** Second-factor ATTEMPTS (not just failures) per user across sessions (CP1-H1). */
  mfaFailuresPerUser: { limit: 10, windowSec: 60 * 60, blockSec: 60 * 60 },
  tokenRedeemPerIp: { limit: 20, windowSec: 60 * 60 },
  /** Medimo's public list of free times. */
  freeTimesPerIp: { limit: 60, windowSec: 10 * 60 },
  bookingPerPatient: { limit: 10, windowSec: 60 * 60 },
  razorpayPerPatient: { limit: 40, windowSec: 60 * 60 },
  /** How often one payment may be looked up at Razorpay while a page waits for it. */
  razorpayLookupPerIntent: { limit: 15, windowSec: 60 },
} as const;

/** Expand an IPv6 address to 8 lower-case 4-digit hextets (handles '::', zone ids, embedded IPv4). */
export function expandIpv6(ip: string): string[] | null {
  let addr = ip.trim().toLowerCase().split('%')[0]!;
  if (!addr.includes(':')) return null;
  // Embedded IPv4 tail, e.g. ::ffff:1.2.3.4 or 64:ff9b::1.2.3.4
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return null;
    addr = addr.slice(0, -v4[0].length) + ((b[0]! << 8) | b[1]!).toString(16) + ':' + ((b[2]! << 8) | b[3]!).toString(16);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return null;
  return parts.map((p) => p.padStart(4, '0'));
}

/**
 * Canonical key for per-IP limits (CP1-M5): the address for IPv4, the /64 for IPv6 — any IPv6
 * client controls a whole /64, so keying on /128 would make per-IP limits useless.
 */
export function rateKeyIp(ip: string): string {
  const v6 = expandIpv6(ip);
  if (v6) return v6.slice(0, 4).join(':') + '::/64';
  return ip.trim();
}

/** /24 for IPv4, /48-ish aggregate is not used; /64 for IPv6 (H3 registration prefix limit). */
export function ipPrefix(ip: string): string {
  const v6 = expandIpv6(ip);
  if (v6) return v6.slice(0, 4).join(':') + '::/64';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip.trim())) return ip.trim().split('.').slice(0, 3).join('.') + '.0/24';
  return ip.trim();
}
