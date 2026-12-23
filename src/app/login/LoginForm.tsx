'use client';

import { useState } from 'react';

const MESSAGES: Record<string, string> = {
  INVALID_CREDENTIALS: 'That ID, email or password is not right.',
  TEMP_PASSWORD_EXPIRED: 'Your temporary password has expired. Ask Medimo on the home page and you’ll get a new one',
  CONTACT_ADMIN: 'Your account needs two-step verification set up. Please contact the clinic administrator.',
  BUSY: 'The server is busy. Please try again in a moment.',
};

export function LoginForm() {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: fd.get('email'),
          password: fd.get('password'),
          rememberDevice: fd.get('rememberDevice') === 'on',
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { next?: string; error?: string; retryAfterSec?: number };
      if (res.ok && body.next) {
        window.location.assign(body.next);
        return;
      }
      if (res.status === 429) {
        const mins = Math.max(1, Math.ceil(Number(res.headers.get('Retry-After') ?? body.retryAfterSec ?? 60) / 60));
        setError(`Too many attempts. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`);
      } else {
        setError(MESSAGES[body.error ?? ''] ?? 'Sign-in failed. Please try again.');
      }
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit}>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="field">
        <label htmlFor="email">Patient ID or email</label>
        <input id="email" name="email" type="text" autoCapitalize="none" spellCheck={false} autoComplete="username" required maxLength={254} />
      </div>
      <div className="field">
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required maxLength={256} />
      </div>
      <label className="mb-4 flex gap-2 text-sm">
        <input type="checkbox" name="rememberDevice" /> Remember this device (patients only; not on shared computers)
      </label>
      <button className="btn" type="submit" disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
