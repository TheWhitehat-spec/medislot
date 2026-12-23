import { redirect } from 'next/navigation';
import { completeSetupAction } from '@/app/actions/medimo';
import { ActionForm } from '@/components/ActionForm';
import { Helper } from '@/components/medimo/Helper';
import { Field, PatientFields, Shell } from '@/components/ui';
import { formatTime, formatWhen } from '@/lib/format';
import { firstName } from '@/lib/medimo';
import { currentSession } from '@/server/auth/session';
import { myHeldSlot } from '@/server/booking/bookingService';
import { env, patientPasswordMin } from '@/server/env';
import { getSetup } from '@/server/medimo/medimoService';

/** First sign-in with Medimo's temporary password: the only page such a session can open. */
export default async function WelcomePage() {
  const ctx = await currentSession();
  if (ctx?.state !== 'SETUP_REQUIRED') redirect('/patient');
  const [setup, held] = await Promise.all([getSetup(ctx.user.id), myHeldSlot(ctx.user.id)]);
  if (!setup) redirect('/login');
  const tz = env().CLINIC_TZ;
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
          <PatientFields fullName={setup.fullName} />
        </ActionForm>
      </div>
    </Shell>
  );
}
