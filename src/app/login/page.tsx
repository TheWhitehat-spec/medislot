import Link from 'next/link';
import { Shell } from '@/components/ui';
import { Helper } from '@/components/medimo/Helper';
import { LoginForm } from './LoginForm';

/** Guard coverage (CP1-M6): Public: sign-in form. */
export const access = 'public';

export default function LoginPage() {
  return (
    <Shell title="Sign in">
      <Helper title="Registered with me?">Use the patient ID and temporary password from my email.</Helper>
      <div className="card">
        <LoginForm />
      </div>
      <p className="muted mt-4">
        New patient?{' '}
        <Link className="link" href="/">Ask Medimo to register you</Link> or{' '}
        <Link className="link" href="/register">fill in a form</Link> ·{' '}
        <Link className="link" href="/verify-email">Resend verification</Link>
      </p>
    </Shell>
  );
}
