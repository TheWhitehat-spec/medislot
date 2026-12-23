// Shared by server.mjs and unit tests (DESIGN §17 M4). Never read X-Forwarded-For anywhere else.

/**
 * @param {string | undefined} socketIp remote address of the TCP connection
 * @param {string | string[] | undefined} xffHeader X-Forwarded-For as received
 * @param {number} trustedHops number of trusted reverse proxies in front of the app
 * @returns {string}
 */
export function deriveClientIp(socketIp, xffHeader, trustedHops) {
  const normalize = (ip) => String(ip || '').trim().replace(/^::ffff:/, '');
  if (!trustedHops) return normalize(socketIp) || 'unknown';
  const raw = Array.isArray(xffHeader) ? xffHeader.join(',') : String(xffHeader || '');
  const chain = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Each trusted proxy appends the address it saw; the client is `trustedHops` entries from the right.
  const idx = chain.length - trustedHops;
  return idx >= 0 && chain[idx] ? normalize(chain[idx]) : 'unknown';
}
