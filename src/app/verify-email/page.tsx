import Link from 'next/link';
import { Shell, Field } from '@/components/ui';
import { ActionForm } from '@/components/forms';
import { resendVerificationAction } from '@/app/actions/auth';
import { VerifyEmail } from './VerifyEmail';

/** Guard coverage (CP1-M6): Public: email verification link. */
export const access = 'public';

export default function VerifyEmailPage() {
  return (
    <Shell title="Verify your email">
      <div className="card mb-4">
        <VerifyEmail />
      </div>
      <div className="card">
        <p className="muted mb-3">Need a new link?</p>
        <ActionForm action={resendVerificationAction} submit="Send a new link">
          <Field label="Email" name="email" type="email" autoComplete="email" maxLength={254} />
        </ActionForm>
      </div>
      <p className="muted mt-4">
        <Link className="link" href="/login">Back to sign in</Link>
      </p>
    </Shell>
  );
}
