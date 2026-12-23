import 'server-only';
import { createHmac } from 'node:crypto';
import { cookies } from 'next/headers';
import { env } from '../env';
import { randomToken, safeEqual } from '../crypto/tokens';

// Known-device cookie, given out after a complete sign-in. A sign-in with a valid cookie for the same
// account is counted separately, so someone guessing passwords cannot lock the real patient out of a
// device they already use.
const DEVICE_COOKIE = '__Host-ms_dev';
const MAX_AGE_SEC = 90 * 24 * 60 * 60;

/** A key of its own, made from the server secret with a fixed label. */
const key = () => createHmac('sha256', env().CHALLENGE_SECRET).update('medislot/known-device/v1').digest();
const sign = (payload: string) => createHmac('sha256', key()).update(payload).digest('base64url');
const nowSec = () => Math.floor(Date.now() / 1000);

export async function rememberDevice(userId: string): Promise<void> {
  const payload = `${userId}.${randomToken(16)}.${nowSec()}`;
  (await cookies()).set(DEVICE_COOKIE, `${payload}.${sign(payload)}`, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: MAX_AGE_SEC });
}

/** This browser's device ID, if its cookie is genuine, unexpired and belongs to `userId`. */
export async function knownDevice(userId: string): Promise<string | null> {
  const value = (await cookies()).get(DEVICE_COOKIE)?.value;
  if (!value || value.length > 256) return null;
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const [owner, deviceId, issued, signature] = parts as [string, string, string, string];
  if (!safeEqual(signature, sign(`${owner}.${deviceId}.${issued}`)) || owner !== userId) return null;
  const age = nowSec() - Number(issued);
  return age >= 0 && age <= MAX_AGE_SEC ? deviceId : null;
}
