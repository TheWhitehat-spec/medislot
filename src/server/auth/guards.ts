import 'server-only';
import { currentSession, type SessionContext } from './session';

/** Nobody is signed in, or not far enough for this page. */
export class AuthError extends Error {
  override name = 'AuthError';
}

/** Also thrown for someone else's record, so nobody can find out which IDs exist. */
export class NotFoundError extends Error {
  override name = 'NotFoundError';
}

/** The signed-in patient. Every action that touches patient data starts with this. */
export async function requireSession(state: SessionContext['state'] = 'ACTIVE'): Promise<SessionContext> {
  const ctx = await currentSession();
  if (ctx?.state !== state) throw new AuthError();
  return ctx;
}
