'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { HONEYPOT_FIELD, TOKEN_FIELD } from '@/lib/constants';
import { emailField, PatientSchema } from '@/lib/patientFields';
import { logout, registerPatient, resendVerification, verifyEmail } from '@/server/auth/authService';
import { clearSessionCookie, currentSession } from '@/server/auth/session';
import { requestMeta } from '@/server/http/requestMeta';
import { errorText, fieldError, messageFor, str, type FormState } from './common';

const RegisterSchema = PatientSchema.extend({ email: emailField });

export async function registerAction(_prev: FormState, fd: FormData): Promise<FormState> {
  try {
    const parsed = RegisterSchema.safeParse(Object.fromEntries(fd));
    if (!parsed.success) return { error: fieldError(parsed.error.issues) };
    const r = await registerPatient(
      {
        ...parsed.data,
        password: str(fd, 'password'),
        consent: { treatment: fd.has('consentTreatment'), billing: fd.has('consentBilling'), notifications: fd.has('consentNotifications') },
        challengeToken: str(fd, TOKEN_FIELD),
        honeypot: str(fd, HONEYPOT_FIELD),
      },
      await requestMeta(),
    );
    return r.ok ? { message: 'Check your email for a verification link to finish setting up your account.' } : { error: messageFor(r) };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function verifyEmailAction(_prev: FormState, fd: FormData): Promise<FormState> {
  try {
    const r = await verifyEmail(str(fd, 'token'), await requestMeta());
    return r.ok ? { message: 'Your email is verified. You can now sign in and book appointments.' } : { error: messageFor(r) };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function resendVerificationAction(_prev: FormState, fd: FormData): Promise<FormState> {
  try {
    const email = emailField.safeParse(str(fd, 'email'));
    if (!email.success) return { error: fieldError([{ path: ['email'] }]) };
    await resendVerification(email.data, await requestMeta());
    return { message: 'If that account needs verification, we have sent a new link.' };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function logoutAction(): Promise<void> {
  const ctx = await currentSession();
  if (ctx) await logout(ctx, await requestMeta());
  await clearSessionCookie();
  // Their record and bills, if they opened them, are a second session on the staff side.
  const jar = await cookies();
  if (jar.has('clinic_patient')) for (const name of ['clinic_patient', 'sessionid']) jar.delete(name);
  redirect('/login');
}
