import { NextResponse, type NextRequest } from 'next/server';
import { PRE_SESSION_COOKIE } from './lib/constants';

// Per-request CSP nonce + pre-session binding cookie for the bot-challenge token.
// NOT a security boundary for authorization (DESIGN §3.4): every action/route re-checks auth.

function randomB64(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Buffer.from(a).toString('base64url');
}

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV !== 'production';
  // Razorpay's window is an iframe from its own site; only the checkout page may show it.
  const checkout = request.nextUrl.pathname.startsWith('/patient/checkout/');
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self'${isDev ? " 'unsafe-inline'" : ` 'nonce-${nonce}'`}`,
    "img-src 'self' data: blob:" + (checkout ? ' https://*.razorpay.com' : ''),
    "font-src 'self'",
    "connect-src 'self'" + (isDev ? ' ws://localhost:* ws://127.0.0.1:*' : '') + (checkout ? ' https://*.razorpay.com' : ''),
    ...(checkout ? ['frame-src https://api.razorpay.com https://checkout.razorpay.com'] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(isDev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  let preValue = request.cookies.get(PRE_SESSION_COOKIE)?.value;
  const needsPre = !preValue;
  if (needsPre) {
    preValue = randomB64(24);
    const existing = request.headers.get('cookie');
    requestHeaders.set('cookie', `${existing ? existing + '; ' : ''}${PRE_SESSION_COOKIE}=${preValue}`);
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  if (request.nextUrl.pathname !== '/' && !request.nextUrl.pathname.startsWith('/_next')) {
    response.headers.set('Cache-Control', 'no-store');
  }
  if (needsPre && preValue) {
    response.cookies.set(PRE_SESSION_COOKIE, preValue, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24,
    });
  }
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
