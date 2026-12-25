import 'server-only';
import type { Failure } from '@/server/auth/authService';
import { AuthError, NotFoundError } from '@/server/auth/guards';
import { PASSWORD_PROBLEM_TEXT, type PasswordProblem } from '@/server/auth/password';
import { BusyError } from '@/server/auth/semaphore';
import { logger } from '@/server/log';

/** What a form gets back: something to correct, or the message that it is done. */
export interface FormState {
  error?: string;
  message?: string;
}

const UNKNOWN = 'Something went wrong. Please try again.';

/** What patients read for each refusal. */
const MESSAGES: Record<string, string> = {
  INVALID_TOKEN: 'This link is invalid or has expired. Ask for a new one.',
  CONSENT_REQUIRED: 'Please accept the treatment and billing consent to continue.',
  CHALLENGE_FAILED: 'We could not verify this form. Please reload the page and try again.',
  BAD_SESSION: 'Too many attempts or your sign-in expired. Please sign in again.',
  DOCTOR_UNAVAILABLE: 'That doctor is not taking bookings right now. Please choose another.',
  MAIL_FAILED: 'I saved your details but the email did not go through. Please try again in a minute.',
  EMAIL_NOT_VERIFIED: 'Verify your email before booking.',
  SLOT_TAKEN: 'Someone just took that time. Please pick another.',
  DAY_BUSY: 'Several people are paying for times on this day right now. Try another day, or come back in half an hour.',
  HOLD_EXISTS: 'You are already holding a time that is waiting for payment. Finish or let that one go first; you will find it under My appointments.',
  GATEWAY_DOWN: 'We could not reach Razorpay. Nothing was taken. Please try again in a moment.',
  PAYMENT_UNVERIFIED: 'We could not verify that payment. If money was taken, it will show up under My appointments.',
  HOLD_ENDED: 'We stopped holding that time because it was not paid for in time. Please pick a new one.',
  TIME_FIXED: 'You are already holding a time, and a booking can’t be changed. Pay for that one to confirm it.',
  SPECIALIST_ONLY: 'That doctor sees heart or lung patients while our general physician is free. Please choose another doctor.',
  WEEK_CLOSED: 'That day isn’t open for booking right now. Please pick from the days shown.',
  NEEDS_REFERRAL: 'You already have an appointment with another doctor. To see a second one, ask your doctor at the clinic for a referral.',
  TOO_MANY_UPCOMING: 'You can have two upcoming appointments at once. Book again after one of them.',
  SAME_DAY_VISIT: 'You already have an appointment that day. It’s one online booking a day, with one doctor.',
};

export function messageFor({ code, retryAfterSec = 60 }: Failure): string {
  if (code === 'RATE_LIMITED') {
    const mins = Math.ceil(retryAfterSec / 60);
    return `Too many attempts. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`;
  }
  if (code.startsWith('PASSWORD_')) return PASSWORD_PROBLEM_TEXT[code.slice(9) as PasswordProblem];
  return MESSAGES[code] ?? UNKNOWN;
}

/** What patients read when something breaks. The details go to the log, never to the page. */
export function errorText(e: unknown): string {
  if (e instanceof BusyError) return 'The server is busy. Please try again in a moment.';
  if (e instanceof AuthError) return 'Please sign in again.';
  if (e instanceof NotFoundError) return 'Not found.';
  logger.error({ err: e instanceof Error ? { name: e.name, message: e.message } : 'unknown' }, 'action failed');
  return UNKNOWN;
}

/** One field of a form as text; an empty string when it is missing. */
export const str = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === 'string' ? v : '';
};

const FIELD_NAMES: Record<string, string> = { fullName: 'full name', dob: 'date of birth', sex: 'gender', phone: 'mobile number', email: 'email' };

/** "Please check your date of birth and mobile number." */
export function fieldError(issues: { path: PropertyKey[] }[]): string {
  const wrong = issues.map((i) => FIELD_NAMES[String(i.path[0])] ?? 'details');
  return `Please check your ${[...new Set(wrong)].join(' and ')}.`;
}
