import Link from 'next/link';
import { registerAction } from '@/app/actions/auth';
import { ActionForm } from '@/components/ActionForm';
import { BotCheck, Field, PatientFields, Shell } from '@/components/ui';
import { REGISTER_FORM } from '@/server/auth/authService';
import { issueChallenge } from '@/server/security/challenge';

export default async function RegisterPage() {
  return (
    <Shell title="Create your patient account">
      <div className="card">
        <ActionForm action={registerAction} submit="Create account">
          <PatientFields />
          <Field label="Email" name="email" type="email" autoComplete="email" maxLength={254} />
          <Field label="Password (at least 12 characters)" name="password" type="password" autoComplete="new-password" maxLength={128} />
          <fieldset className="mb-4 mt-2">
            <legend className="mb-2 text-sm font-semibold">Consent</legend>
            <label className="mb-2 flex gap-2 text-sm">
              <input type="checkbox" name="consentTreatment" required /> I consent to MediSlot processing my health information to provide treatment. (required)
            </label>
            <label className="mb-2 flex gap-2 text-sm">
              <input type="checkbox" name="consentBilling" required /> I consent to processing for billing and payments. (required)
            </label>
            <label className="flex gap-2 text-sm">
              <input type="checkbox" name="consentNotifications" /> Send me appointment notifications. (optional)
            </label>
          </fieldset>
          <BotCheck token={await issueChallenge(REGISTER_FORM)} />
        </ActionForm>
      </div>
      <p className="muted mt-4">
        Already registered? <Link className="link" href="/login">Sign in</Link>
      </p>
    </Shell>
  );
}
