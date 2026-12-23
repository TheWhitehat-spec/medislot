import 'server-only';
import { cookies } from 'next/headers';
import type { SessionState } from '@/generated/prisma/enums';
import type { ProductRole } from './policy';
import { SESSION_COOKIE, validateSession, type SessionContext } from './session';

// Authorization helpers (DESIGN §3.4). Every Server Action and Route Handler calls one of
// requireSession / requirePublic / verifyWebhook as its first statement (CI-checked).

export class AuthError extends Error {
  readonly status = 401;
  constructor() {
    super('Not signed in');
    this.name = 'AuthError';
  }
}

export class ForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super('Not allowed');
    this.name = 'ForbiddenError';
  }
}

export async function currentSession(): Promise<SessionContext | null> {
  const jar = await cookies();
  return validateSession(jar.get(SESSION_COOKIE)?.value);
}

/** Requires a valid session in one of `states` (default: fully ACTIVE). */
export async function requireSession(states: readonly SessionState[] = ['ACTIVE']): Promise<SessionContext> {
  const ctx = await currentSession();
  if (!ctx || !states.includes(ctx.state)) throw new AuthError();
  return ctx;
}

/**
 * Allowlist role check (N4): only the listed product roles pass. DEV_INSPECTOR is never a
 * ProductRole, so it is denied by every product check without needing a denylist.
 */
export function requireRole(ctx: SessionContext, roles: readonly ProductRole[]): void {
  if (!(roles as readonly string[]).includes(ctx.user.role)) throw new ForbiddenError();
}

/** Marks an intentionally public action (login, register, ...). Exists so the CI guard check can see intent. */
export function requirePublic(): void {}

/** Dev outbox viewer only (DESIGN §14). */
export function requireDevInspector(ctx: SessionContext): void {
  if (ctx.user.role !== 'DEV_INSPECTOR') throw new ForbiddenError();
}
