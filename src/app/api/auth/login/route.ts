import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requirePublic } from '@/server/auth/guards';
import { login } from '@/server/auth/authService';
import { BusyError } from '@/server/auth/password';
import { cookieOptions, SESSION_COOKIE } from '@/server/auth/session';
import { DEVICE_COOKIE, deviceCookieOptions, issueDeviceCookie } from '@/server/auth/device';
import { metaFromHeaders } from '@/server/http/requestMeta';
import { sameOrigin } from '@/server/http/origin';
import { readBodyCapped } from '@/server/http/body';
import { logger } from '@/server/log';

// Login is a Route Handler (not a Server Action) so it can answer with real HTTP semantics:
// 429 + Retry-After when rate-limited, 503 when the argon2 pool is saturated (DESIGN §17 M3).
const Body = z.object({
  email: z.string().trim().max(254),
  password: z.string().min(1).max(256),
  rememberDevice: z.boolean().optional().default(false),
});

const MAX_BODY = 4096;

const json = (status: number, body: object, extra?: HeadersInit) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...extra } });

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export async function POST(request: Request) {
  requirePublic();
  if (!sameOrigin(request)) return json(403, { error: 'BAD_ORIGIN' });
  // L3: enforce the cap on the actual bytes streamed (Content-Length can be absent/chunked/false).
  const raw = await readBodyCapped(request, MAX_BODY);
  if (raw === null) return json(413, { error: 'TOO_LARGE' });
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(JSON.parse(raw));
  } catch {
    return json(400, { error: 'BAD_REQUEST' });
  }
  try {
    const r = await login({ ...body, deviceCookie: readCookie(request, DEVICE_COOKIE) }, metaFromHeaders(request.headers));
    if (!r.ok) {
      if (r.code === 'RATE_LIMITED') {
        return json(429, { error: r.code, retryAfterSec: r.retryAfterSec }, { 'Retry-After': String(r.retryAfterSec ?? 60) });
      }
      return json(r.code === 'CONTACT_ADMIN' ? 403 : 401, { error: r.code });
    }
    const res = json(200, { next: { MFA: '/login', SETUP: '/welcome', HOME: '/home' }[r.next] });
    res.cookies.set(SESSION_COOKIE, r.token, cookieOptions(r.expiresAt));
    if (r.next === 'HOME') {
      // Fully authenticated (no second factor configured) -> remember this device (CP1-M3).
      const dev = issueDeviceCookie(r.userId);
      res.cookies.set(DEVICE_COOKIE, dev.value, deviceCookieOptions(dev.maxAge));
    }
    return res;
  } catch (e) {
    if (e instanceof BusyError) return json(503, { error: 'BUSY' }, { 'Retry-After': '1' });
    logger.error({ err: e instanceof Error ? e.name : 'unknown' }, 'login failed');
    return json(500, { error: 'SERVER_ERROR' });
  }
}
