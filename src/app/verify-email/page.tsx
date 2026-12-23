import Link from 'next/link';
import { resendVerificationAction } from '@/app/actions/auth';
import { ActionForm } from '@/components/ActionForm';
import { Field, Shell } from '@/components/ui';
import { VerifyEmail } from './VerifyEmail';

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
