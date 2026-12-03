import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

// Single-owner auth helpers shared by src/proxy.ts and the /api/auth routes.
//
// Session cookie value: "v1.<expiresAtMs>.<hex HMAC-SHA256(SESSION_SECRET, "v1.<expiresAtMs>")>".
// Rotating SESSION_SECRET invalidates every existing session.

export const SESSION_COOKIE = 'planner_session';
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

function getSessionSecret(): string | null {
  const secret = (process.env.SESSION_SECRET || '').trim();
  // Refuse weak/missing secrets so a misconfigured deploy fails closed.
  return secret.length >= 32 ? secret : null;
}

/** Constant-time string comparison (hashes first so lengths never leak or throw). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function createSessionToken(now: number = Date.now()): string | null {
  const secret = getSessionSecret();
  if (!secret) return null;
  const payload = `v1.${now + SESSION_MAX_AGE_SECONDS * 1000}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySessionToken(token: string | undefined | null, now: number = Date.now()): boolean {
  if (!token) return false;
  const secret = getSessionSecret();
  if (!secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  return safeEqual(parts[2], sign(`${parts[0]}.${parts[1]}`, secret));
}

/** True when APP_PASSWORD is configured and `candidate` matches it. */
export function checkAppPassword(candidate: string): boolean {
  const expected = process.env.APP_PASSWORD || '';
  if (!expected) return false;
  return safeEqual(candidate, expected);
}

/** True when the request carries `Authorization: Bearer <DAEMON_API_TOKEN>`. */
export function hasValidDaemonToken(authorizationHeader: string | null): boolean {
  const expected = (process.env.DAEMON_API_TOKEN || '').trim();
  if (expected.length < 32 || !authorizationHeader) return false;
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return safeEqual(match[1].trim(), expected);
}

/**
 * Checks a webhook shared secret. Fails closed: when the env var is unset the
 * webhook is rejected rather than left open to the internet.
 */
export function checkWebhookSecret(provided: string | null | undefined, envValue: string | undefined): boolean {
  const expected = (envValue || '').trim();
  if (!expected || !provided) return false;
  return safeEqual(provided.trim(), expected);
}

export const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
  maxAge: SESSION_MAX_AGE_SECONDS,
};

/** Only allow same-site relative redirect targets after login. */
export function safeNextPath(next: unknown): string {
  const value = typeof next === 'string' ? next : '';
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/';
  if (value.startsWith('/login') || value.startsWith('/api/')) return '/';
  return value;
}
