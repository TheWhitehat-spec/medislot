const clean = (ip) => ip?.trim().replace(/^::ffff:/, '') || 'unknown';

/**
 * The visitor's address. Anyone can write their own X-Forwarded-For, so it is read only when `hops`
 * proxies of ours stand in front, and then only the entry the first of them added.
 */
export function deriveClientIp(socketIp, forwardedFor, hops) {
  return clean(hops ? (forwardedFor ?? '').split(',').at(-hops) : socketIp);
}
