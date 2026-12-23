import 'server-only';
import { env } from '../env';

/** Only this site's own pages may send the sign-in form. */
export function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(env().APP_ORIGIN).origin;
}
