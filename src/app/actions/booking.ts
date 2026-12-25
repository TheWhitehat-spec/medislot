'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { HONEYPOT_FIELD, TOKEN_FIELD } from '@/lib/constants';
import { isConcern } from '@/lib/medimo';
import { reasonField } from '@/lib/patientFields';
import type { ServiceResult } from '@/server/auth/authService';
import { NotFoundError, requireSession } from '@/server/auth/guards';
import type { SessionContext } from '@/server/auth/session';
import { bookHeldSlot, bookOnline, resumePayment } from '@/server/booking/bookingService';
import { requestMeta } from '@/server/http/requestMeta';
import { confirmRazorpay, startRazorpay, type RazorpayCheckout } from '@/server/payments/razorpayService';
import { errorText, messageFor, str, type FormState } from './common';

/** Runs one booking step for the signed-in patient, then opens the checkout or says why not. */
async function thenPay(book: (ctx: SessionContext) => Promise<ServiceResult<{ checkoutUrl: string }>>): Promise<FormState> {
  let url: string;
  try {
    const r = await book(await requireSession());
    if (!r.ok) return { error: messageFor(r) };
    url = r.checkoutUrl;
  } catch (e) {
    return { error: errorText(e) };
  }
  redirect(url); // outside the try, because redirect() works by throwing
}

const REASON_ERROR = 'Tell the doctor in a few words what is wrong (3 to 500 characters).';

export async function bookAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const reason = reasonField.safeParse(str(fd, 'reason'));
  if (!reason.success) return { error: REASON_ERROR };
  const [doctorId, slotStart] = [str(fd, 'doctorId'), str(fd, 'slotStart')];
  const concern = str(fd, 'concern');
  if (!slotStart || !isConcern(concern)) return { error: 'Pick a time first.' };
  return thenPay(async (ctx) => bookOnline(ctx, { doctorId, slotStart, concern, reason: reason.data, challengeToken: str(fd, TOKEN_FIELD), honeypot: str(fd, HONEYPOT_FIELD) }, await requestMeta()));
}

/** Pay for the time Medimo is keeping. The time comes from the server's own record, never the form. */
export async function bookHeldAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const reason = reasonField.safeParse(str(fd, 'reason'));
  if (!reason.success) return { error: REASON_ERROR };
  return thenPay(async (ctx) => bookHeldSlot(ctx, reason.data, await requestMeta()));
}

const idField = z.uuid();

export async function resumePaymentAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const visitId = idField.safeParse(fd.get('visitId'));
  return thenPay(async (ctx) => {
    if (!visitId.success) throw new NotFoundError();
    return resumePayment(ctx.user.id, visitId.data);
  });
}

/** What the browser needs to open Razorpay's window. A `checkout` of null means it is already paid. */
export async function startRazorpayAction(intentId: string): Promise<{ error?: string; checkout?: RazorpayCheckout | null }> {
  try {
    const { user } = await requireSession();
    const r = await startRazorpay(user.id, idField.parse(intentId));
    return r.ok ? { checkout: r.checkout } : { error: messageFor(r) };
  } catch (e) {
    return { error: errorText(e) };
  }
}

const ConfirmSchema = z.object({ intentId: idField, paymentId: z.string().regex(/^pay_\w{1,40}$/), signature: z.string().regex(/^[0-9a-f]{64}$/) });

/** The browser's report that Razorpay took the payment. Checked with Razorpay before anything is booked. */
export async function confirmRazorpayAction(input: z.input<typeof ConfirmSchema>): Promise<{ error?: string }> {
  try {
    const { user } = await requireSession();
    const r = await confirmRazorpay(user.id, ConfirmSchema.parse(input));
    // Razorpay not answering for a moment is not a failure: the result page keeps asking.
    return r.ok || r.code === 'GATEWAY_DOWN' ? {} : { error: messageFor(r) };
  } catch (e) {
    return { error: errorText(e) };
  }
}
