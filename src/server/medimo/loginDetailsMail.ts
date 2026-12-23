import 'server-only';
import type { Mail } from '../mail/mailer';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The email Medimo sends after registering a patient. It holds sign-in details only: no doctor,
 * no medical reason, because an inbox is not a safe place for health information. The held time is
 * there because the patient has to act on it before it runs out.
 */
export function loginDetailsMail(d: { to: string; fullName: string; patientId: string; password: string; origin: string; held: { when: string; until: string } | null }): Mail {
  const url = `${d.origin}/login`;
  const next = d.held
    ? `Your time, ${d.held.when}, is held until ${d.held.until}. Sign in and pay the consultation fee before then to confirm your appointment.`
    : 'Sign in, pick a time and pay the consultation fee to confirm your appointment.';
  const row = (label: string, value: string) =>
    `<tr><td style="padding:14px 20px;color:#4b6660;font-size:14px">${label}</td><td style="padding:14px 20px;text-align:right;font:600 18px Consolas,Menlo,monospace;color:#0b3b36">${esc(value)}</td></tr>`;
  return {
    to: d.to,
    kind: 'LOGIN_DETAILS',
    subject: 'Your MediSlot patient ID and password',
    text: `Hello ${d.fullName},

I'm Medimo. You're registered with MediSlot. ${next}

Patient ID: ${d.patientId}
Temporary password: ${d.password}

Sign in: ${url}

What happens next:
1. Sign in and choose your own password.
2. ${d.held ? 'Check your time' : 'Pick a time with your doctor'}.
3. Pay the consultation fee online to confirm it.

The temporary password works for 24 hours. MediSlot staff will never ask you for it.
If you did not ask for this, ignore this email and the account will stay unused.`,
    html: `<!doctype html><html lang="en"><body style="margin:0;background:#e9f3f0;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0b3b36">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#0b3b36;color:#ffffff;padding:24px 28px;font-size:20px;font-weight:700">MediSlot</td></tr>
<tr><td style="padding:28px">
<p style="margin:0 0 8px;font-size:22px;font-weight:700">Hello ${esc(d.fullName)}, you're registered.</p>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">I'm Medimo. ${esc(next)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef6f3;border-radius:12px">${row('Patient ID', d.patientId)}${row('Temporary password', d.password)}</table>
<p style="margin:24px 0"><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;padding:13px 24px;border-radius:10px">Sign in to MediSlot</a></p>
<p style="margin:0;font-size:14px;line-height:1.5;color:#4b6660">The temporary password works for 24 hours and you'll choose your own when you sign in. MediSlot staff will never ask you for it. If you did not ask for this, ignore this email and the account will stay unused.</p>
</td></tr></table></td></tr></table></body></html>`,
  };
}
