'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requireRole, requireSession } from '@/server/auth/guards';
import { NotFoundError } from '@/server/authz/access';
import { bookHeldSlot, bookOnline, resumePayment } from '@/server/booking/bookingService';
import { requestMeta } from '@/server/http/requestMeta';
import { confirmRazorpay, startRazorpay, type RazorpayCheckout } from '@/server/payments/razorpayService';
import { hit, LIMITS } from '@/server/security/rateLimit';
import { PRE_SESSION_COOKIE } from '@/lib/constants';
import { reasonField } from '@/lib/patientFields';
import { errorState, messageFor, str, type FormState } from './common';

export async function bookAction(_prev: FormState, fd: FormData): Promise<FormState> {
  let dest: string;
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const reason = reasonField.safeParse(str(fd, 'reason'));
    if (!reason.success) return { error: 'Tell the doctor in a few words what is wrong (3 to 500 characters).' };
    if (!str(fd, 'slotStart')) return { error: 'Pick a time first.' };
    const r = await bookOnline(
      ctx,
      {
        doctorId: str(fd, 'doctorId'),
        slotStart: str(fd, 'slotStart'),
        reason: reason.data,
        challengeToken: str(fd, 'ms_challenge'),
        honeypot: str(fd, 'website'),
        binding: (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '',
      },
      await requestMeta(),
    );
    if (!r.ok) return { error: messageFor(r.code, r.retryAfterSec) };
    dest = r.checkoutUrl;
  } catch (e) {
    return errorState(e);
  }
  redirect(dest);
}

/** Pay for the time Medimo is keeping. The time comes from the server's own record, never the form. */
export async function bookHeldAction(_prev: FormState, fd: FormData): Promise<FormState> {
  let dest: string;
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const reason = reasonField.safeParse(str(fd, 'reason'));
    if (!reason.success) return { error: 'Tell the doctor in a few words what is wrong (3 to 500 characters).' };
    const r = await bookHeldSlot(ctx, reason.data, await requestMeta());
    if (!r.ok) return { error: messageFor(r.code, r.retryAfterSec) };
    dest = r.checkoutUrl;
  } catch (e) {
    return errorState(e);
  }
  redirect(dest);
}

export async function resumePaymentAction(_prev: FormState, fd: FormData): Promise<FormState> {
  let dest: string;
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const r = await resumePayment(ctx, str(fd, 'visitId'), await requestMeta());
    if (!r.ok) return { error: messageFor(r.code) };
    dest = r.checkoutUrl;
  } catch (e) {
    if (e instanceof NotFoundError) return { error: messageFor('NOT_FOUND') };
    return errorState(e);
  }
  redirect(dest);
}

const intentIdField = z.string().uuid();
const ConfirmSchema = z.object({ intentId: intentIdField, paymentId: z.string().regex(/^pay_\w{1,40}$/), signature: z.string().regex(/^[0-9a-f]{64}$/) });

/** What the browser needs to open Razorpay's window. No `checkout` means it is already paid. */
export async function startRazorpayAction(intentId: string): Promise<{ error?: string; checkout?: RazorpayCheckout | null }> {
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const id = intentIdField.safeParse(intentId);
    if (!id.success) return { error: messageFor('NOT_FOUND') };
    const lim = await hit(`rzp:${ctx.user.id}`, LIMITS.razorpayPerPatient.limit, LIMITS.razorpayPerPatient.windowSec);
    if (!lim.allowed) return { error: messageFor('RATE_LIMITED', lim.retryAfterSec) };
    const r = await startRazorpay(ctx, id.data);
    return r.ok ? { checkout: r.checkout } : { error: messageFor(r.code) };
  } catch (e) {
    if (e instanceof NotFoundError) return { error: messageFor('NOT_FOUND') };
    return errorState(e);
  }
}

/** The browser's report that Razorpay took the payment. Checked with Razorpay before anything is booked. */
export async function confirmRazorpayAction(input: { intentId: string; paymentId: string; signature: string }): Promise<{ error?: string }> {
  try {
    const ctx = await requireSession();
    requireRole(ctx, ['PATIENT']);
    const i = ConfirmSchema.safeParse(input);
    if (!i.success) return { error: messageFor('PAYMENT_UNVERIFIED') };
    const lim = await hit(`rzp:${ctx.user.id}`, LIMITS.razorpayPerPatient.limit, LIMITS.razorpayPerPatient.windowSec);
    if (!lim.allowed) return { error: messageFor('RATE_LIMITED', lim.retryAfterSec) };
    const r = await confirmRazorpay(ctx, i.data);
    // Unreachable for a moment: the result page keeps asking, so do not call it a failure.
    return r.ok || r.code === 'GATEWAY_DOWN' ? {} : { error: messageFor(r.code) };
  } catch (e) {
    if (e instanceof NotFoundError) return { error: messageFor('NOT_FOUND') };
    return errorState(e);
  }
}
