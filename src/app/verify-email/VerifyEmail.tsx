'use client';

import { useActionState } from 'react';
import Link from 'next/link';
import { useFragmentToken } from '@/components/forms';
import { verifyEmailAction } from '@/app/actions/auth';
import type { FormState } from '@/app/actions/common';

export function VerifyEmail() {
  const token = useFragmentToken();
  const [state, action, pending] = useActionState(verifyEmailAction, {} as FormState);
  if (state.done) {
    return (
      <div>
        <p className="notice">{state.message}</p>
        <Link className="btn" href="/login">
          Sign in
        </Link>
      </div>
    );
  }
  if (!token) return <p className="muted">Open the link from your verification email to confirm your address.</p>;
  return (
    <form action={action}>
      {state.error && <p className="error">{state.error}</p>}
      <input type="hidden" name="token" value={token} />
      <button className="btn" type="submit" disabled={pending}>
        {pending ? 'Verifying…' : 'Confirm my email'}
      </button>
    </form>
  );
}
