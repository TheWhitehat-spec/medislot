import Link from 'next/link';
import { cookies } from 'next/headers';
import { Shell, Field } from '@/components/ui';
import { ActionForm } from '@/components/forms';
import { registerAction } from '@/app/actions/auth';
import { challenge, HONEYPOT_FIELD, TOKEN_FIELD } from '@/server/security/challenge';
import { PRE_SESSION_COOKIE } from '@/lib/constants';

/** Guard coverage (CP1-M6): Public: patient self-registration. */
export const access = 'public';

export default async function RegisterPage() {
  const binding = (await cookies()).get(PRE_SESSION_COOKIE)?.value ?? '';
  const ch = challenge.issue('register', binding);
  return (
    <Shell title="Create your patient account">
      <div className="card">
        <ActionForm action={registerAction} submit="Create account">
          <Field label="Full name" name="fullName" autoComplete="name" maxLength={120} />
          <Field label="Date of birth" name="dob" type="date" autoComplete="bday" />
          <div className="field">
            <label htmlFor="sex">Gender</label>
            <select id="sex" name="sex" required defaultValue="">
              <option value="" disabled>
                Choose…
              </option>
              <option value="FEMALE">Female</option>
              <option value="MALE">Male</option>
              <option value="OTHER">Other</option>
              <option value="UNDISCLOSED">Prefer not to say</option>
            </select>
          </div>
          <Field label="Mobile number" name="phone" type="tel" autoComplete="tel" inputMode="tel" maxLength={20} />
          <Field label="Email" name="email" type="email" autoComplete="email" maxLength={254} />
          <Field label="Password (at least 12 characters)" name="password" type="password" autoComplete="new-password" maxLength={128} />

          <fieldset className="mb-4 mt-2">
            <legend className="mb-2 text-sm font-semibold">Consent</legend>
            <label className="mb-2 flex gap-2 text-sm">
              <input type="checkbox" name="consentTreatment" required /> I consent to MediSlot processing my health information
              to provide treatment. (required)
            </label>
            <label className="mb-2 flex gap-2 text-sm">
              <input type="checkbox" name="consentBilling" required /> I consent to processing for billing and payments.
              (required)
            </label>
            <label className="flex gap-2 text-sm">
              <input type="checkbox" name="consentNotifications" /> Send me appointment notifications. (optional)
            </label>
          </fieldset>

          {/* Bot challenge (DESIGN §3.6): honeypot must stay empty; signed timing token. */}
          <div className="hp" aria-hidden="true">
            <label htmlFor={HONEYPOT_FIELD}>Leave this empty</label>
            <input id={HONEYPOT_FIELD} name={HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" />
          </div>
          <input type="hidden" name={TOKEN_FIELD} value={ch.token} />
        </ActionForm>
      </div>
      <p className="muted mt-4">
        Already registered? <Link className="link" href="/login">Sign in</Link>
      </p>
    </Shell>
  );
}
