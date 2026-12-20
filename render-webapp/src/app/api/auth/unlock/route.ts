import { NextRequest, NextResponse } from 'next/server';
import { guardApiMutation, MAX_API_BODY_BYTES, safeSecretEqual } from '@/lib/apiGuard';

export const dynamic = 'force-dynamic';

const COOKIE_NAME = 'todo_api_secret';

export async function GET(req: NextRequest) {
  const expected = (process.env.TODO_API_SECRET || '').trim();
  if (!expected) {
    return NextResponse.json({ required: false, unlocked: true });
  }
  const cookieVal = (req.cookies.get(COOKIE_NAME)?.value || '').trim();
  return NextResponse.json({
    required: true,
    unlocked: Boolean(cookieVal) && safeSecretEqual(cookieVal, expected),
  });
}

export async function POST(req: NextRequest) {
  // CSRF / origin / content-type / size bounds (secret check skipped: this IS the unlock route).
  const denied = guardApiMutation(req, {
    secret: '',
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;

  const body = await req.json().catch(() => ({}));

  if (body?.action === 'lock') {
    const res = NextResponse.json({ ok: true, unlocked: false });
    res.cookies.set(COOKIE_NAME, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: 0,
    });
    return res;
  }

  const expected = (process.env.TODO_API_SECRET || '').trim();
  if (!expected) {
    return NextResponse.json({ ok: true, required: false, unlocked: true });
  }

  const submitted = String(body?.secret || '').trim();
  if (!submitted || !safeSecretEqual(submitted, expected)) {
    return NextResponse.json({ ok: false, error: 'Invalid API passcode.' }, { status: 401 });
  }

  const res = NextResponse.json({ ok: true, required: true, unlocked: true });
  res.cookies.set(COOKIE_NAME, submitted, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 24 * 180,
  });
  return res;
}
