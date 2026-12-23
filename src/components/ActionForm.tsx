'use client';

import { useActionState } from 'react';
import type { FormState } from '@/app/actions/common';

/** A form that shows what the server answered. Once it is done, only the message stays. */
export function ActionForm({ action, submit, children }: { action: (prev: FormState, fd: FormData) => Promise<FormState>; submit: string; children: React.ReactNode }) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.message) return <p className="notice" role="status">{state.message}</p>;
  return (
    <form action={formAction}>
      {state.error && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      {children}
      <button type="submit" className="btn" disabled={pending}>
        {pending ? 'Please wait…' : submit}
      </button>
    </form>
  );
}
