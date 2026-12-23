'use client';

import { useState } from 'react';
import { Field } from '@/components/ui';

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'That ID, email or password is not right.',
  TEMP_PASSWORD_EXPIRED: 'Your temporary password has expired. Ask Medimo on the home page and you’ll get a new one.',
  BUSY: 'The server is busy. Please try again in a moment.',
};

export function LoginForm() {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function signIn(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError('');
    const fd = new FormData(e.currentTarget);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: fd.get('name'), password: fd.get('password'), rememberDevice: fd.has('rememberDevice') }),
      });
      const body = (await res.json()) as { next?: string; error?: string; retryAfterSec?: number };
      if (body.next) return window.location.assign(body.next);
      const mins = Math.ceil((body.retryAfterSec ?? 0) / 60);
      setError(mins ? `Too many attempts. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.` : (MESSAGES[body.error ?? ''] ?? 'Sign-in failed. Please try again.'));
    } catch {
      setError('Network error. Please try again.');
    }
    setPending(false);
  }

  return (
    <form onSubmit={signIn}>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <Field label="Patient ID or email" name="name" autoCapitalize="none" spellCheck={false} autoComplete="username" maxLength={254} />
      <Field label="Password" name="password" type="password" autoComplete="current-password" maxLength={256} />
      <label className="mb-4 flex gap-2 text-sm">
        <input type="checkbox" name="rememberDevice" /> Remember this device (not on shared computers)
      </label>
      <button className="btn" type="submit" disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
