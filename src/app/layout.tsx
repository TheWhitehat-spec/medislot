import type { Metadata } from 'next';
import { Anek_Latin } from 'next/font/google';
import { headers } from 'next/headers';
import './globals.css';
import './medimo.css';

// Anek is an Indian type family with matching Devanagari, Kannada, Tamil and other scripts, so the
// interface can be translated later without changing its voice. next/font serves it from our origin.
const anek = Anek_Latin({ subsets: ['latin'], axes: ['wdth'], variable: '--font-anek', display: 'swap' });

/** Guard coverage (CP1-M6): Root layout: renders no data, wraps every page. */
export const access = 'public';

export const metadata: Metadata = {
  title: 'MediSlot',
  description: 'Tell Medimo what you need and see a doctor at MediSlot.',
  robots: { index: false, follow: false },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading request headers makes every page dynamic so the per-request CSP nonce is applied.
  await headers();
  return (
    <html lang="en" className={anek.variable}>
      <body className="min-h-screen">{children}</body>
    </html>
  );
}
