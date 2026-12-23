import 'server-only';
import { headers } from 'next/headers';
import { env } from '../env';
import { safeEqual } from '../crypto/tokens';

export interface RequestMeta {
  ip: string;
  userAgent: string | null;
}

/** Who is asking. The IP address comes only from the header server.mjs adds, proven by its token. */
export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  const edge = env().MEDISLOT_EDGE_TOKEN;
  const stamped = h.get('x-medislot-edge');
  const ip = edge && stamped && safeEqual(stamped, edge) ? (h.get('x-medislot-client-ip') ?? 'unknown') : 'unknown';
  return { ip, userAgent: h.get('user-agent')?.slice(0, 256) ?? null };
}
