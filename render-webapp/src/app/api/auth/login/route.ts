import { NextRequest, NextResponse } from 'next/server';
import {
  SESSION_COOKIE,
  checkAppPassword,
  createSessionToken,
  safeNextPath,
  sessionCookieOptions,
} from '@/lib/auth';

export const dynamic = 'force-dynamic';

// Simple in-memory brute-force limiter (single Render instance).
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const failures = new Map<string, { count: number; first: number }>();

function clientKey(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for') || '';
  return fwd.split(',')[0].trim() || req.headers.get('x-real-ip') || 'unknown';
}

function isLimited(key: string, now: number): boolean {
  const entry = failures.get(key);
  if (!entry) return false;
  if (now - entry.first > WINDOW_MS) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(key: string, now: number) {
  const entry = failures.get(key);
  if (!entry || now - entry.first > WINDOW_MS) failures.set(key, { count: 1, first: now });
  else entry.count += 1;
}

function redirectTo(req: NextRequest, path: string) {
  // 303 so the browser follows with GET.
  return NextResponse.redirect(new URL(path, req.url), 303);
}

export async function POST(req: NextRequest) {
  const form = await req.formData().catch(() => null);
  const password = String(form?.get('password') ?? '');
  const next = safeNextPath(form?.get('next'));
  const nextQs = next !== '/' ? `&next=${encodeURIComponent(next)}` : '';

  const key = clientKey(req);
  const now = Date.now();
  if (isLimited(key, now)) return redirectTo(req, `/login?error=rate${nextQs}`);

  const token = createSessionToken(now);
  if (!token || !process.env.APP_PASSWORD) {
    return redirectTo(req, `/login?error=config${nextQs}`);
  }

  if (!checkAppPassword(password)) {
    recordFailure(key, now);
    await new Promise((r) => setTimeout(r, 750));
    return redirectTo(req, `/login?error=invalid${nextQs}`);
  }

  failures.delete(key);
  const res = redirectTo(req, next);
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions);
  return res;
}
