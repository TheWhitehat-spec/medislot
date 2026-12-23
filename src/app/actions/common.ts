import 'server-only';
import { cookies } from 'next/headers';
import { RateLimitedError } from '@/server/security/rateLimit';
import { BusyError } from '@/server/auth/password';
import { AuthError, ForbiddenError } from '@/server/auth/guards';
import { SESSION_COOKIE, cookieOptions } from '@/server/auth/session';
import { DEVICE_COOKIE, deviceCookieOptions, issueDeviceCookie } from '@/server/auth/device';
import { PASSWORD_PROBLEM_TEXT, type PasswordProblem } from '@/server/auth/password';
import { logger } from '@/server/log';

export interface FormState {
  error?: string;
  done?: boolean;
  message?: string;
}

export async function setSessionCookie(token: string, expiresAt: Date) {
  (await cookies()).set(SESSION_COOKIE, token, cookieOptions(expiresAt));
}

/** CP1-M3: known-device cookie after a fully completed login. */
export async function setDeviceCookie(userId: string) {
  const c = issueDeviceCookie(userId);
  (await cookies()).set(DEVICE_COOKIE, c.value, deviceCookieOptions(c.maxAge));
}

export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE);
}

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'That ID, email or password is not right.',
  INVALID_CODE: 'That code is not valid. Check your authenticator app and try again.',
  CODE_ALREADY_USED: 'That code was just used — wait for the next one.',
  INVALID_TOKEN: 'This link is invalid or has expired. Ask for a new one.',
  CONSENT_REQUIRED: 'Please accept the treatment and billing consent to continue.',
  CHALLENGE_FAILED: 'We could not verify this form. Please reload the page and try again.',
  CONTACT_ADMIN: 'Your account needs two-step verification set up. Please contact the clinic administrator.',
  LOCKED: 'Too many failed codes. Two-step verification is locked for a while.',
  PIN_LOCKED: 'Your PIN is locked after too many attempts. Use your authenticator code instead.',
  PIN_NOT_SET: 'Set a PIN first in Account security.',
  WEAK_PIN: 'Choose a 6-digit PIN that is not a simple pattern.',
  NOT_ALLOWED: 'This action is not available for your account.',
  EMAIL_IN_USE: 'An account with that email already exists.',
  CANNOT_RESET_SELF: 'You cannot reset your own two-step verification.',
  CANNOT_DISABLE_SELF: 'You cannot disable your own account.',
  NOT_FOUND: 'Not found.',
  TOTP_REQUIRED: 'This approval needs a fresh authenticator code.',
  BAD_SESSION: 'Too many attempts or your sign-in expired. Please sign in again.',
  REAUTH_REQUIRED: 'For your security, enter your password again to continue.',
  MFA_NOT_ENABLED: 'This patient does not have two-step verification turned on.',
  COOLING_PERIOD: 'New staff accounts cannot do this during their first 24 hours.',
  SELF_APPROVAL: 'You cannot approve your own request.',
  CONFLICTED_APPROVER: 'You created or reset this requester’s account recently, so another administrator must decide.',
  CONFLICT: 'This request was already decided. Refresh the page.',
  DOCTOR_UNAVAILABLE: 'That doctor is not taking bookings right now. Please choose another.',
  MAIL_FAILED: 'I saved your details but the email did not go through. Please try again in a minute.',
  EMAIL_NOT_VERIFIED: 'Verify your email before booking.',
  BOOKING_BLOCKED: 'Online booking is paused on your account after several missed or cancelled visits. Please call the front desk.',
  SLOT_TAKEN: 'Someone just took that time. Please pick another.',
  DAY_BUSY: 'Several people are paying for times on this day right now. Try another day, or come back in half an hour.',
  HOLD_EXISTS: 'You are already holding a time that is waiting for payment. Finish or let that one go first; you will find it under My appointments.',
  GATEWAY_DOWN: 'We could not reach Razorpay. Nothing was taken. Please try again in a moment.',
  PAYMENT_UNVERIFIED: 'We could not verify that payment. If money was taken, it will show up under My appointments.',
  HOLD_ENDED: 'We stopped holding that time because it was not paid for in time. Please pick a new one.',
  TOO_MANY_UPCOMING: 'You can have two upcoming appointments at once. Book again after one of them.',
  SAME_DAY_VISIT: 'You already have an appointment with this doctor that day.',
  STEP_UP_REQUIRED: 'Please confirm with your PIN or authenticator code again.',
};

export function messageFor(code: string, retryAfterSec?: number): string {
  if (code === 'RATE_LIMITED' || code === 'LOCKED') {
    const mins = Math.max(1, Math.ceil((retryAfterSec ?? 60) / 60));
    return `${code === 'LOCKED' ? MESSAGES.LOCKED : 'Too many attempts.'} Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
  }
  if (code.startsWith('PASSWORD_')) return PASSWORD_PROBLEM_TEXT[code.slice(9) as PasswordProblem] ?? 'Choose a different password.';
  return MESSAGES[code] ?? 'Something went wrong. Please try again.';
}

/** Map thrown errors to safe user-facing messages (no internals leaked). */
export function errorState(e: unknown): FormState {
  if (e instanceof RateLimitedError) return { error: messageFor('RATE_LIMITED', e.retryAfterSec) };
  if (e instanceof BusyError) return { error: 'The server is busy. Please try again in a moment.' };
  if (e instanceof AuthError) return { error: 'Please sign in again.' };
  if (e instanceof ForbiddenError) return { error: 'You are not allowed to do that.' };
  logger.error({ err: e instanceof Error ? { name: e.name, message: e.message } : 'unknown' }, 'action failed');
  return { error: 'Something went wrong. Please try again.' };
}

export const str = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === 'string' ? v : '';
};
