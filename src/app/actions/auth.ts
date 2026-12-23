'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { requirePublic, requireSession } from '@/server/auth/guards';
import { requestMeta } from '@/server/http/requestMeta';
import { logout, registerPatient, resendVerification, verifyEmail } from '@/server/auth/authService';
import { PRE_SESSION_COOKIE } from '@/lib/constants';
import { emailField, patientFields } from '@/lib/patientFields';
import { clearSessionCookie, errorState, messageFor, str, type FormState } from './common';

/** What patients read when a field is wrong. */
const FIELD_NAMES: Record<string, string> = { fullName: 'full name', dob: 'date of birth', sex: 'gender', phone: 'mobile number' };

const RegisterSchema = z.object({ email: emailField, password: z.string().min(1).max(256), ...patientFields });

export async function registerAction(_prev: FormState, fd: FormData): Promise<FormState> {
  requirePublic();
  try {
    const parsed = RegisterSchema.safeParse({
      email: str(fd, 'email'),
      password: str(fd, 'password'),
      fullName: str(fd, 'fullName'),
      dob: str(fd, 'dob'),
      sex: str(fd, 'sex'),
      phone: str(fd, 'phone'),
    });
    if (!parsed.success) return { error: 'Please check the highlighted fields: ' + parsed.error.issues.map((i) => FIELD_NAMES[String(i.path[0])] ?? i.path.join('.')).join(', ') };
    const binding = (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '';
    const r = await registerPatient(
      {
        ...parsed.data,
        consent: {
          treatment: fd.get('consentTreatment') === 'on',
          billing: fd.get('consentBilling') === 'on',
          notifications: fd.get('consentNotifications') === 'on',
        },
        challengeToken: str(fd, 'ms_challenge'),
        honeypot: str(fd, 'website'),
        binding,
      },
      await requestMeta(),
    );
    if (!r.ok) return { error: messageFor(r.code, r.retryAfterSec) };
    return { done: true, message: 'Check your email for a verification link to finish setting up your account.' };
  } catch (e) {
    return errorState(e);
  }
}

export async function verifyEmailAction(_prev: FormState, fd: FormData): Promise<FormState> {
  requirePublic();
  try {
    const r = await verifyEmail(str(fd, 'token'), await requestMeta());
    return r.ok ? { done: true, message: 'Your email is verified. You can now sign in and book appointments.' } : { error: messageFor(r.code, r.retryAfterSec) };
  } catch (e) {
    return errorState(e);
  }
}

export async function resendVerificationAction(_prev: FormState, fd: FormData): Promise<FormState> {
  requirePublic();
  try {
    await resendVerification(str(fd, 'email').slice(0, 254), await requestMeta());
    return { done: true, message: 'If that account needs verification, we have sent a new link.' };
  } catch (e) {
    return errorState(e);
  }
}

export async function logoutAction(): Promise<void> {
  const ctx = await requireSession(['ACTIVE', 'MFA_PENDING', 'MFA_ENROLL_REQUIRED', 'SETUP_REQUIRED']).catch(() => null);
  if (ctx) await logout(ctx.sessionId, ctx.user.id, await requestMeta());
  await clearSessionCookie();
  // Their record and bills, if they opened them, are a second session on the staff side.
  const jar = await cookies();
  if (jar.has('clinic_patient')) for (const name of ['clinic_patient', 'sessionid']) jar.delete(name);
  redirect('/login');
}
