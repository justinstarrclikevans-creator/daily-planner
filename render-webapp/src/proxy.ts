import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { SESSION_COOKIE, verifySessionToken, hasValidDaemonToken } from '@/lib/auth';

// Paths reachable without a session. Webhooks enforce their own shared secret
// inside the route handler (and reject requests when that secret is unset).
const PUBLIC_PATHS = new Set<string>([
  '/login',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/letterly-webhook',
  '/api/agents/rerun-webhook',
]);

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

  if (PUBLIC_PATHS.has(normalized)) return NextResponse.next();

  if (verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value)) {
    return NextResponse.next();
  }

  // Machine callers (mac-daemon, cron jobs) authenticate with a bearer token.
  if (normalized.startsWith('/api/') && hasValidDaemonToken(request.headers.get('authorization'))) {
    return NextResponse.next();
  }

  if (normalized.startsWith('/api/')) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const loginUrl = new URL('/login', request.url);
  if (normalized !== '/') loginUrl.searchParams.set('next', `${pathname}${search}`);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    // Everything except Next.js build assets and static icon/image files.
    '/((?!_next/static|_next/image|favicon\\.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|txt)$).*)',
  ],
};
