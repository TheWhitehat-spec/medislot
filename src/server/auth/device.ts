import 'server-only';
import { createHmac } from 'node:crypto';
import { env } from '../env';
import { randomToken, safeEqual } from '../crypto/tokens';

// Known-device cookie (CP1-M3). Issued after a fully completed login (password + MFA where
// required). A login presenting a valid cookie for the SAME account uses its own (account,
// device) bucket, so an attacker hammering the shared per-account bucket cannot lock the real
// user out of the devices they already use.
export const DEVICE_COOKIE = '__Host-ms_dev';
const MAX_AGE_SEC = 90 * 24 * 60 * 60;

// Key separation: derive a dedicated key from the server secret with a fixed label.
const key = () => createHmac('sha256', env().CHALLENGE_SECRET).update('medislot/known-device/v1').digest();
const sign = (payload: string) => createHmac('sha256', key()).update(payload).digest('base64url');

export function issueDeviceCookie(userId: string, nowMs = Date.now()): { value: string; maxAge: number } {
  const payload = `${userId}.${randomToken(16)}.${Math.floor(nowMs / 1000)}`;
  return { value: `${payload}.${sign(payload)}`, maxAge: MAX_AGE_SEC };
}

/** Returns the device id if the cookie is authentic, unexpired and belongs to `userId`. */
export function verifyDeviceCookie(value: string | null | undefined, userId: string, nowMs = Date.now()): string | null {
  if (!value || value.length > 256) return null;
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const [uid, deviceId, issued, sig] = parts as [string, string, string, string];
  const payload = `${uid}.${deviceId}.${issued}`;
  if (!safeEqual(sig, sign(payload))) return null;
  if (uid !== userId) return null;
  const age = nowMs / 1000 - Number(issued);
  if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_SEC) return null;
  return deviceId;
}

export const deviceCookieOptions = (maxAge: number) => ({
  httpOnly: true,
  secure: true,
  sameSite: 'lax' as const,
  path: '/',
  maxAge,
});
