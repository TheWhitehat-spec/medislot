import { redirect } from 'next/navigation';
import { completeSetupAction } from '@/app/actions/medimo';
import { ActionForm } from '@/components/forms';
import { Helper } from '@/components/medimo/Helper';
import { Field, Shell } from '@/components/ui';
import { AuthError, requireRole, requireSession } from '@/server/auth/guards';
import { myHeldSlot } from '@/server/booking/bookingService';
import { env, patientPasswordMin } from '@/server/env';
import { getSetup } from '@/server/medimo/medimoService';
import { formatTime, formatWhen } from '@/lib/format';
import { firstName } from '@/lib/medimo';

/** First sign-in with Medimo's temporary password: the only page a SETUP_REQUIRED session can use. */
export default async function WelcomePage() {
  let userId: string;
  try {
    const ctx = await requireSession(['SETUP_REQUIRED']);
    requireRole(ctx, ['PATIENT']);
    userId = ctx.user.id;
  } catch (e) {
    if (e instanceof AuthError) redirect('/home');
    throw e;
  }
  const [setup, held] = await Promise.all([getSetup(userId), myHeldSlot(userId)]);
  const tz = env().CLINIC_TZ;
  if (!setup) redirect('/login');
  return (
    <Shell title={`Welcome, ${firstName(setup.fullName)}`}>
      <Helper title={`Your patient ID is ${setup.patientId}`} mood="happy">
        Choose your own password and add three details the clinic needs.{' '}
        {held
          ? `Then pay to confirm ${formatWhen(held.slotStart, tz)} with ${held.doctorName}. I’m holding it until ${formatTime(held.expiresAt, tz)}.`
          : `Then you can pick your time with ${setup.doctorName}.`}
      </Helper>
      <div className="card">
        <ActionForm action={completeSetupAction} submit={held ? 'Save and go to payment' : 'Save and pick a time'}>
          <Field label={`New password (at least ${patientPasswordMin()} characters)`} name="password" type="password" autoComplete="new-password" maxLength={128} />
          <Field label="Type the new password again" name="confirm" type="password" autoComplete="new-password" maxLength={128} />
          <Field label="Full name" name="fullName" autoComplete="name" maxLength={120} defaultValue={setup.fullName} />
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
        </ActionForm>
      </div>
    </Shell>
  );
}
