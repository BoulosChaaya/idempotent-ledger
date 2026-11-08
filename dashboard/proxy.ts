import { type NextRequest, NextResponse } from 'next/server';

// Content Security Policy with a per-request nonce, from the Next.js 16 guide
// (node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md).
// Next adds the nonce to its own scripts; nothing else may run. The page has
// no third-party scripts, styles, fonts or images, so everything is 'self'.
//
// Two changes from the guide's example, both for a page served over plain
// HTTP on 127.0.0.1:
// - no `upgrade-insecure-requests`: it would rewrite the page's own asset
//   URLs to https://127.0.0.1, which doesn't exist here, and break the page;
// - `connect-src 'self'`: the client only talks back to this server
//   (router.refresh), never to the API or Prometheus directly.
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const csp = `
    default-src 'self';
    script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''};
    style-src 'self' 'nonce-${nonce}';
    img-src 'self';
    font-src 'self';
    connect-src 'self';
    object-src 'none';
    base-uri 'self';
    form-action 'self';
    frame-ancestors 'none';
  `
    .replace(/\s{2,}/g, ' ')
    .trim();

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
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
