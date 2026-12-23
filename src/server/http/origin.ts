import 'server-only';
import { env } from '../env';

/** CSRF defence for mutating Route Handlers (DESIGN §3.4): Origin must match APP_ORIGIN exactly. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(env().APP_ORIGIN).origin;
  } catch {
    return false;
  }
}
