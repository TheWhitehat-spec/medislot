import 'server-only';
import { headers } from 'next/headers';
import { env } from '../env';
import { safeEqual } from '../crypto/tokens';

export interface RequestMeta {
  ip: string;
  userAgent: string | null;
}

/**
 * Client IP comes ONLY from the header stamped by server.mjs, and only if the per-process edge
 * token matches (M4). X-Forwarded-For is never read here.
 */
export function metaFromHeaders(h: Headers): RequestMeta {
  const edge = env().MEDISLOT_EDGE_TOKEN;
  const stamped = h.get('x-medislot-edge');
  const ip = edge && stamped && safeEqual(stamped, edge) ? (h.get('x-medislot-client-ip') ?? 'unknown') : 'unknown';
  const ua = h.get('user-agent');
  return { ip, userAgent: ua ? ua.slice(0, 256) : null };
}

export async function requestMeta(): Promise<RequestMeta> {
  return metaFromHeaders(await headers());
}
