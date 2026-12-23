'use client';

import { useEffect, useState } from 'react';
import { verifyEmailAction } from '@/app/actions/auth';
import { ActionForm } from '@/components/ActionForm';

/** Confirms the address with the token after the # in the emailed link. */
export function VerifyEmail() {
  const [token, setToken] = useState('');
  useEffect(() => {
    const found = new URLSearchParams(window.location.hash.slice(1)).get('token');
    // Development runs effects twice; by the second run the address bar is already clean.
    if (!found) return;
    setToken(found);
    history.replaceState(null, '', window.location.pathname);
  }, []);
  if (!token) return <p className="muted">Open the link from your verification email to confirm your address.</p>;
  return (
    <ActionForm action={verifyEmailAction} submit="Confirm my email">
      <input type="hidden" name="token" value={token} />
    </ActionForm>
  );
}
