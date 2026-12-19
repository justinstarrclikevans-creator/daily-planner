import { NextRequest, NextResponse } from 'next/server';
import { SUPABASE_KEY, SUPABASE_URL, isMissingRelationResponse, supabaseFetch } from '@/lib/supabaseServer';

export const dynamic = 'force-dynamic';

const BUCKET = 'page-snapshots';
const SIGNED_URL_TTL_SECONDS = 15 * 60;

export type PageSnapshot = {
  id: string;
  run_id: string;
  target_id: string;
  label: string;
  url: string;
  final_url: string | null;
  page_title: string | null;
  status: 'ok' | 'auth_required' | 'error';
  error: string | null;
  image_path: string | null;
  image_bytes: number | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  metadata: Record<string, unknown>;
  captured_at: string;
  imageUrl?: string | null;
};

/** Batch-sign private object keys so screenshots are only reachable for a short window. */
async function signPaths(paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length || !SUPABASE_URL || !SUPABASE_KEY) return out;
  try {
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${BUCKET}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS, paths }),
      cache: 'no-store',
    });
    if (!res.ok) return out;
    const rows = (await res.json()) as Array<{ path?: string; signedURL?: string; error?: string | null }>;
    for (const r of rows || []) {
      if (!r.path || !r.signedURL || r.error) continue;
      out.set(r.path, r.signedURL.startsWith('http') ? r.signedURL : `${SUPABASE_URL}/storage/v1${r.signedURL}`);
    }
  } catch {
    /* images just won't render; metadata still returns */
  }
  return out;
}

/**
 * GET /api/snapshots                 → latest snapshot per target + recent history (all targets)
 * GET /api/snapshots?targetId=x      → history for one target (newest first)
 * Response: { latest: PageSnapshot[], history: PageSnapshot[], needsMigration }
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const targetId = searchParams.get('targetId');
  const limit = Math.min(Math.max(Number(searchParams.get('limit')) || 120, 1), 300);

  const filters = ['select=*', 'order=captured_at.desc', `limit=${targetId ? Math.min(limit, 60) : limit}`];
  if (targetId) filters.push(`target_id=eq.${encodeURIComponent(targetId)}`);

  const res = await supabaseFetch(`/page_snapshots?${filters.join('&')}`);
  if (!res) return NextResponse.json({ latest: [], history: [], needsMigration: false, error: 'Supabase unreachable' }, { status: 502 });
  if (!res.ok) {
    const text = await res.text();
    if (isMissingRelationResponse(res.status, text)) return NextResponse.json({ latest: [], history: [], needsMigration: true });
    return NextResponse.json({ latest: [], history: [], needsMigration: false, error: text }, { status: res.status });
  }

  const rows = ((await res.json()) as PageSnapshot[]) || [];
  const latestByTarget = new Map<string, PageSnapshot>();
  for (const r of rows) if (!latestByTarget.has(r.target_id)) latestByTarget.set(r.target_id, r);
  const latest = [...latestByTarget.values()].sort((a, b) => a.label.localeCompare(b.label));

  // Sign only what the UI shows immediately: every latest card, plus the history strip when a target is focused.
  const toSign = new Set<string>();
  for (const r of latest) if (r.image_path) toSign.add(r.image_path);
  if (targetId) for (const r of rows) if (r.image_path) toSign.add(r.image_path);
  const signed = await signPaths([...toSign]);
  const withUrl = (r: PageSnapshot): PageSnapshot => ({ ...r, imageUrl: r.image_path ? signed.get(r.image_path) ?? null : null });

  return NextResponse.json({
    latest: latest.map(withUrl),
    history: rows.map(withUrl),
    needsMigration: false,
  });
}
