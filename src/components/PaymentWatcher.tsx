'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

/** Asks the server whether the payment has been confirmed; the page itself never assumes it has. */
export function PaymentWatcher({ intentId }: { intentId: string }) {
  const router = useRouter();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      if (tries === 10) setSlow(true);
      try {
        const res = await fetch(`/api/payments/intents/${intentId}/status`, { cache: 'no-store' });
        const body = (await res.json()) as { status?: string };
        if (body.status !== 'CREATED') {
          clearInterval(timer);
          router.refresh();
        }
      } catch {
        // Offline for a moment: keep asking.
      }
    }, 2_000);
    return () => clearInterval(timer);
  }, [intentId, router]);
  return <p role="status">{slow ? 'This is taking longer than usual. You can close this page; we’ll email you when it’s confirmed.' : 'Waiting for the payment to be confirmed…'}</p>;
}
