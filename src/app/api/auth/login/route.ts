import { NextResponse } from 'next/server';
import { z } from 'zod';
import { login } from '@/server/auth/authService';
import { BusyError } from '@/server/auth/semaphore';
import { readBodyCapped } from '@/server/http/body';
import { sameOrigin } from '@/server/http/origin';
import { requestMeta } from '@/server/http/requestMeta';
import { logger } from '@/server/log';

const Body = z.object({ name: z.string().max(254), password: z.string().min(1).max(256), rememberDevice: z.boolean() });

const json = (status: number, body: object, headers?: HeadersInit) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

/** Sign-in for patients. A route, not a server action, so each refusal has its proper HTTP status. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return json(403, { error: 'BAD_ORIGIN' });
  const raw = await readBodyCapped(request, 4096);
  if (raw === null) return json(413, { error: 'TOO_LARGE' });
  let input: z.infer<typeof Body>;
  try {
    input = Body.parse(JSON.parse(raw));
  } catch {
    return json(400, { error: 'BAD_REQUEST' });
  }
  try {
    const r = await login(input, await requestMeta());
    if (r.ok) return json(200, { next: r.next });
    if (r.code === 'RATE_LIMITED') return json(429, { error: r.code, retryAfterSec: r.retryAfterSec }, { 'Retry-After': String(r.retryAfterSec) });
    return json(401, { error: r.code });
  } catch (e) {
    if (e instanceof BusyError) return json(503, { error: 'BUSY' }, { 'Retry-After': '1' });
    logger.error({ err: e instanceof Error ? e.name : 'unknown' }, 'login failed');
    return json(500, { error: 'SERVER_ERROR' });
  }
}
