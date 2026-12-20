import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

export const MAX_API_BODY_BYTES = 1_048_576;

/** Constant-time string compare via SHA-256 digests (equal-length buffers, never throws, no length leak). */
export function safeSecretEqual(a: string, b: string): boolean {
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Guards mutation API handlers (POST/PUT/PATCH/DELETE).
 * Returns a NextResponse to short-circuit when denied, or null when allowed.
 */
export function guardApiMutation(
  req: NextRequest,
  opts?: { secret?: string; maxBytes?: number },
): NextResponse | null {
  // a. Body size limit
  const maxBytes = opts?.maxBytes ?? MAX_API_BODY_BYTES;
  const contentLength = Number(req.headers.get('content-length'));
  if (req.headers.get('content-length') !== null && Number.isFinite(contentLength) && contentLength > maxBytes) {
    return NextResponse.json({ error: 'Request payload too large.' }, { status: 413 });
  }

  // b. Timing-safe shared-secret check (only when a secret is configured)
  const expected = String(opts?.secret ?? process.env.TODO_API_SECRET ?? '').trim();
  const provided =
    (req.headers.get('x-todo-api-secret') || '').trim() ||
    (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() ||
    (req.cookies.get('todo_api_secret')?.value || '').trim();

  if (expected) {
    const host = (req.headers.get('host') || '').trim().toLowerCase();
    const isLocalLoopback =
      !req.headers.get('x-forwarded-for') &&
      (host === 'localhost' ||
        host === '127.0.0.1' ||
        host.startsWith('localhost:') ||
        host.startsWith('127.0.0.1:'));
    if (!safeSecretEqual(provided, expected) && !isLocalLoopback) {
      return NextResponse.json({ error: 'Unauthorized API mutation.' }, { status: 401 });
    }
  }

  // c. Cross-site / cross-origin CSRF defense (always active)
  if ((req.headers.get('sec-fetch-site') || '').toLowerCase() === 'cross-site') {
    return NextResponse.json({ error: 'Cross-site API mutations are forbidden.' }, { status: 403 });
  }

  const expectedHost = (req.headers.get('x-forwarded-host') || req.headers.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const originOrReferer = req.headers.get('origin') || req.headers.get('referer') || '';
  if (originOrReferer && expectedHost) {
    let originHost = '';
    try {
      originHost = new URL(originOrReferer).host.toLowerCase();
    } catch {
      return NextResponse.json({ error: 'Cross-origin API mutations are forbidden.' }, { status: 403 });
    }
    if (originHost !== expectedHost) {
      return NextResponse.json({ error: 'Cross-origin API mutations are forbidden.' }, { status: 403 });
    }
  }

  // Block CORS-safelisted <form> content types; missing Content-Type on empty bodies is allowed.
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (
    ['POST', 'PUT', 'PATCH'].includes(req.method) &&
    (ct.startsWith('application/x-www-form-urlencoded') ||
      ct.startsWith('multipart/form-data') ||
      ct.startsWith('text/plain'))
  ) {
    return NextResponse.json(
      { error: 'Unsupported Content-Type; expected application/json.' },
      { status: 415 },
    );
  }

  // d. Allowed
  return null;
}
