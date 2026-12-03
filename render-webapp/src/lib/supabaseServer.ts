export const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  'https://irlqhowgimaxmnpiocmp.supabase.co';

// Server-only. The service role key bypasses RLS; anon/authenticated roles have no
// table access (see supabase/migrations/*_lock_down_rls.sql). There is intentionally
// no fallback to the public anon key. Never import this module from client code.
export const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

if (!SUPABASE_KEY && process.env.NEXT_PHASE !== 'phase-production-build') {
  console.error('[supabase] SUPABASE_SERVICE_ROLE_KEY is not set; database calls are disabled.');
}

export async function supabaseFetch(
  path: string,
  options: RequestInit = {},
  timeoutMs = 8000
): Promise<Response | null> {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  const url = `${SUPABASE_URL}/rest/v1${path}`;
  const headers: Record<string, string> = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, headers, signal: controller.signal });
    clearTimeout(timeoutId);
    return res;
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

export function isMissingRelationResponse(status: number, text: string): boolean {
  const lower = (text || '').toLowerCase();
  return (
    status === 404 ||
    lower.includes('42p01') ||
    lower.includes('pgrst205') ||
    lower.includes('could not find the table') ||
    lower.includes('does not exist')
  );
}

export function slugifyText(input: string): string {
  return (
    String(input || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || `venture-${Date.now()}`
  );
}
