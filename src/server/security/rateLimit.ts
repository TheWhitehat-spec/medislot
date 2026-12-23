import 'server-only';
import { db } from '../db';

// Counters kept in PostgreSQL, one row per key. One SQL statement adds and reads, so two requests at the
// same moment cannot share a number.

interface Limit {
  limit: number;
  windowSec: number;
}
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIMITS = {
  loginPerAccount: { limit: 5, windowSec: 15 * MINUTE },
  loginPerKnownDevice: { limit: 10, windowSec: 15 * MINUTE },
  loginPerIp: { limit: 20, windowSec: 15 * MINUTE },
  registerPerIp: { limit: 5, windowSec: HOUR },
  registerPerPrefix: { limit: 20, windowSec: HOUR },
  verifyEmailPerIp: { limit: 20, windowSec: HOUR },
  resendVerificationPerIp: { limit: 10, windowSec: HOUR },
  /** Medimo's public list of free times. */
  freeTimesPerIp: { limit: 60, windowSec: 10 * MINUTE },
  bookingPerPatient: { limit: 10, windowSec: HOUR },
  razorpayPerPatient: { limit: 40, windowSec: HOUR },
  /** How often one payment may be looked up at Razorpay while a page waits for it. */
  razorpayLookupPerIntent: { limit: 15, windowSec: MINUTE },
} as const satisfies Record<string, Limit>;

/** Emails of each kind to one address. */
export const MAIL_LIMITS = {
  EMAIL_VERIFY: { limit: 3, windowSec: DAY },
  LOGIN_DETAILS: { limit: 3, windowSec: DAY },
  ACCOUNT_EXISTS: { limit: 1, windowSec: DAY },
} as const satisfies Record<string, Limit>;

export interface RateLimited {
  ok: false;
  code: 'RATE_LIMITED';
  retryAfterSec: number;
}

/** Counts one event against `key`. Returns null while there is room, or the refusal to pass on. */
export async function overLimit(key: string, { limit, windowSec }: Limit): Promise<RateLimited | null> {
  const rows = await db.$queryRaw<{ count: number; windowStart: Date; now: Date }[]>`
    INSERT INTO rate_limit_bucket ("key", "windowStart", "count")
    VALUES (${key}, now(), 1)
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN rate_limit_bucket."windowStart" <= now() - make_interval(secs => ${windowSec})
                     THEN 1 ELSE rate_limit_bucket."count" + 1 END,
      "windowStart" = CASE WHEN rate_limit_bucket."windowStart" <= now() - make_interval(secs => ${windowSec})
                     THEN now() ELSE rate_limit_bucket."windowStart" END
    RETURNING "count", "windowStart", now() AS "now"`;
  const { count, windowStart, now } = rows[0]!;
  if (count <= limit) return null;
  const secondsLeft = (windowStart.getTime() - now.getTime()) / 1000 + windowSec;
  return { ok: false, code: 'RATE_LIMITED', retryAfterSec: Math.max(1, Math.ceil(secondsLeft)) };
}

export async function resetLimit(key: string): Promise<void> {
  await db.$executeRaw`DELETE FROM rate_limit_bucket WHERE "key" = ${key}`;
}

/** An IPv6 address as 8 groups of 4 digits, or null for anything else. */
function expandIpv6(ip: string): string[] | null {
  let addr = ip.trim().toLowerCase().split('%')[0]!;
  if (!addr.includes(':')) return null;
  // An IPv4 ending, as in ::ffff:1.2.3.4
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return null;
    addr = addr.slice(0, -v4[0].length) + ((b[0]! << 8) | b[1]!).toString(16) + ':' + ((b[2]! << 8) | b[3]!).toString(16);
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array<string>(missing).fill('0'), ...tail];
  return parts.every((p) => /^[0-9a-f]{1,4}$/.test(p)) ? parts.map((p) => p.padStart(4, '0')) : null;
}

/** One visitor. An IPv6 customer owns a whole /64, so counting single addresses would limit nobody. */
export function rateKeyIp(ip: string): string {
  const v6 = expandIpv6(ip);
  return v6 ? v6.slice(0, 4).join(':') + '::/64' : ip.trim();
}

/** The visitor's neighbourhood: the first three numbers of an IPv4 address, or the same /64. */
export function ipPrefix(ip: string): string {
  const v4 = ip.trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
  return v4 ? `${v4[1]}.0/24` : rateKeyIp(ip);
}
