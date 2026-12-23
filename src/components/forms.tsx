'use client';

import { useActionState, useEffect, useState } from 'react';
import type { FormState } from '@/app/actions/common';

/** Generic server-action form with error/success display. */
export function ActionForm({
  action,
  children,
  submit,
  danger = false,
  secondary = false,
  hideOnDone = true,
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  children: React.ReactNode;
  submit: string;
  danger?: boolean;
  secondary?: boolean;
  hideOnDone?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  if (state.done && hideOnDone) return <p className="notice" role="status">{state.message}</p>;
  return (
    <form action={formAction}>
      {state.error && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
      {state.done && state.message && <p className="notice" role="status">{state.message}</p>}
      {children}
      <button type="submit" className={`btn ${danger ? 'btn-danger' : secondary ? 'btn-secondary' : ''}`} disabled={pending}>
        {pending ? 'Please wait…' : submit}
      </button>
    </form>
  );
}

/**
 * Reads a one-time token from the URL fragment (#token=...) so it is never sent to the server in a
 * URL, logged, or leaked via Referer; then removes it from the address bar.
 */
export function useFragmentToken(): string {
  const [token, setToken] = useState('');
  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const t = params.get('token') ?? '';
    // Only ever set a non-empty token: effects can run twice (React StrictMode), and the second
    // run sees the already-stripped URL — it must not wipe the token read by the first run.
    if (!t) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of the URL fragment on mount
    setToken(t);
    history.replaceState(null, '', window.location.pathname);
  }, []);
  return token;
}

export function TokenField() {
  const token = useFragmentToken();
  return <input type="hidden" name="token" value={token} />;
}
