'use client';

import { useEffect, useState } from 'react';
import { confirmRazorpayAction, startRazorpayAction } from '@/app/actions/booking';

interface Paid {
  razorpay_payment_id: string;
  razorpay_signature: string;
}
interface Checkout {
  open(): void;
  on(event: 'payment.failed', handler: (r: { error?: { description?: string } }) => void): void;
}
declare global {
  interface Window {
    Razorpay?: new (options: object) => Checkout;
  }
}

const SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';

function loadScript(): Promise<boolean> {
  if (window.Razorpay) return Promise.resolve(true);
  return new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = SCRIPT;
    s.onload = () => resolve(!!window.Razorpay);
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
}

const OFFLINE = 'We could not open Razorpay. Check your internet connection and try again.';

/** The pay button. It reports what Razorpay's window said, and the server decides whether that is true. */
export function RazorpayCheckout({ intentId, amount }: { intentId: string; amount: string }) {
  const [phase, setPhase] = useState<'idle' | 'paying' | 'confirming'>('idle');
  const [error, setError] = useState('');

  // Security headers belong to the document, not the route. Arriving by an in-app link keeps the
  // previous page's stricter ones, which block Razorpay, so load this page once for real.
  useEffect(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    if (nav && new URL(nav.name).pathname !== window.location.pathname) window.location.reload();
  }, []);

  const stop = (message: string) => {
    setError(message);
    setPhase('idle');
  };
  // A full page load, so the stricter security headers come back.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  const showResult = () => window.location.assign(`/patient/pay/${intentId}`);

  async function pay() {
    setError('');
    setPhase('paying');
    try {
      const [loaded, r] = await Promise.all([loadScript(), startRazorpayAction(intentId)]);
      if (r.error) return stop(r.error);
      if (!r.checkout) return showResult(); // already paid
      if (!loaded || !window.Razorpay) return stop(OFFLINE);
      const c = r.checkout;
      const checkout = new window.Razorpay({
        key: c.keyId,
        order_id: c.orderId,
        amount: c.amountMinor,
        currency: c.currency,
        name: 'MediSlot',
        description: 'Consultation fee (test payment)',
        timeout: c.secondsLeft,
        theme: { color: '#0f766e' },
        modal: { ondismiss: () => setPhase((p) => (p === 'confirming' ? p : 'idle')) },
        handler: async (paid: Paid) => {
          setError('');
          setPhase('confirming');
          try {
            const done = await confirmRazorpayAction({ intentId, paymentId: paid.razorpay_payment_id, signature: paid.razorpay_signature });
            if (done.error) return stop(done.error);
          } catch {
            // The result page asks Razorpay again.
          }
          showResult();
        },
      });
      // Razorpay's window stays open for another try, so only leave a note behind it.
      checkout.on('payment.failed', (f) => setError(f.error?.description || 'The payment did not go through. Nothing was taken.'));
      checkout.open();
    } catch {
      stop(OFFLINE);
    }
  }

  return (
    <div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="btn" onClick={pay} disabled={phase !== 'idle'}>
        {phase === 'confirming' ? 'Confirming your payment…' : phase === 'paying' ? 'Opening Razorpay…' : `Pay ${amount}`}
      </button>
    </div>
  );
}
