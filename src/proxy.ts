import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { PRE_SESSION_COOKIE } from './lib/constants';

// Runs before every page: says which scripts, styles and frames the browser may load, and gives each
// browser the cookie the bot check needs. It does not check sign-in; every page and action does that itself.

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const nonce = randomBytes(16).toString('base64');
  const isDev = process.env.NODE_ENV !== 'production';
  // Razorpay's window is an iframe from its own site; only the checkout page may show it.
  const razorpay = pathname.startsWith('/patient/checkout/') ? ' https://*.razorpay.com' : '';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' ${isDev ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    `img-src 'self' data: blob:${razorpay}`,
    `connect-src 'self'${isDev ? ' ws://localhost:* ws://127.0.0.1:*' : ''}${razorpay}`,
    ...(razorpay ? ['frame-src https://api.razorpay.com https://checkout.razorpay.com'] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(isDev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', csp); // Next.js reads the nonce from here
  const newBrowser = request.cookies.has(PRE_SESSION_COOKIE) ? null : randomBytes(24).toString('base64url');
  if (newBrowser) headers.set('cookie', [request.headers.get('cookie'), `${PRE_SESSION_COOKIE}=${newBrowser}`].filter(Boolean).join('; '));

  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  if (pathname !== '/' && !pathname.startsWith('/_next')) response.headers.set('Cache-Control', 'no-store');
  if (newBrowser) response.cookies.set(PRE_SESSION_COOKIE, newBrowser, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 86_400 });
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
