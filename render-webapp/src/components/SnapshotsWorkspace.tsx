'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, ExternalLink, Loader2, Lock, RefreshCw, X } from 'lucide-react';
import type { PageSnapshot } from '@/app/api/snapshots/route';

type StatusFilter = 'all' | PageSnapshot['status'];

const STATUS_META: Record<PageSnapshot['status'], { label: string; cls: string; Icon: typeof CheckCircle2 }> = {
  ok: { label: 'Logged in', cls: 'bg-emerald-500/15 text-emerald-300', Icon: CheckCircle2 },
  auth_required: { label: 'Login needed', cls: 'bg-amber-500/15 text-amber-300', Icon: Lock },
  error: { label: 'Failed', cls: 'bg-rose-500/15 text-rose-300', Icon: AlertTriangle },
};

function timeAgo(iso: string) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

const fmtStamp = (iso: string) =>
  new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function StatusBadge({ status }: { status: PageSnapshot['status'] }) {
  const { label, cls, Icon } = STATUS_META[status] ?? STATUS_META.error;
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-md ${cls}`}>
      <Icon className="h-3 w-3" aria-hidden="true" /> {label}
    </span>
  );
}

function Thumb({ snap, className = '' }: { snap: PageSnapshot; className?: string }) {
  if (!snap.imageUrl) {
    return (
      <div className={`flex items-center justify-center bg-[#0d0f14] text-xs text-slate-600 ${className}`}>
        <Camera className="h-5 w-5" aria-hidden="true" />
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element -- short-lived signed Supabase URLs; next/image would cache/proxy them
  return <img src={snap.imageUrl} alt={`${snap.label} at ${fmtStamp(snap.captured_at)}`} loading="lazy" className={`object-cover object-top bg-[#0d0f14] ${className}`} />;
}

export default function SnapshotsWorkspace() {
  const [latest, setLatest] = useState<PageSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsMigration, setNeedsMigration] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [focusId, setFocusId] = useState<string | null>(null);
  const [history, setHistory] = useState<PageSnapshot[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [viewing, setViewing] = useState<PageSnapshot | null>(null);

  const applyLatest = useCallback((res: Response, json: { latest?: PageSnapshot[]; needsMigration?: boolean; error?: string }) => {
    setNeedsMigration(!!json.needsMigration);
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
    setLatest(json.latest || []);
    setError(null);
  }, []);

  const fetchLatest = useCallback(
    () =>
      fetch('/api/snapshots', { cache: 'no-store' })
        .then(async (res) => applyLatest(res, await res.json()))
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setLoading(false)),
    [applyLatest]
  );

  const load = () => {
    setLoading(true);
    fetchLatest();
  };

  // Initial load (state is only set inside the promise callbacks; `loading` starts true).
  useEffect(() => {
    fetchLatest();
  }, [fetchLatest]);

  const toggleHistory = async (targetId: string) => {
    if (focusId === targetId) {
      setFocusId(null);
      return;
    }
    setFocusId(targetId);
    setHistory([]);
    setHistoryLoading(true);
    try {
      const res = await fetch(`/api/snapshots?targetId=${encodeURIComponent(targetId)}`, { cache: 'no-store' });
      const json = await res.json();
      setHistory(json.history || []);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  const counts = useMemo(() => {
    const c = { all: latest.length, ok: 0, auth_required: 0, error: 0 } as Record<StatusFilter, number>;
    for (const s of latest) c[s.status] = (c[s.status] || 0) + 1;
    return c;
  }, [latest]);

  const visible = filter === 'all' ? latest : latest.filter((s) => s.status === filter);
  const lastRun = latest.reduce<string | null>((m, s) => (!m || s.captured_at > m ? s.captured_at : m), null);

  return (
    <main className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#111318]">
      <header className="px-4 md:px-5 py-3 border-b border-white/[0.06] flex items-center gap-2 shrink-0">
        <Camera className="h-4 w-4 text-indigo-400" aria-hidden="true" />
        <h1 className="text-sm font-semibold text-white">Page Snapshots</h1>
        <span className="text-[11px] text-slate-500 hidden sm:inline">
          Logged-in pages captured by the Mac daemon{lastRun ? ` · last capture ${timeAgo(lastRun)}` : ''}
        </span>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="ml-auto min-h-[36px] flex items-center gap-1.5 px-2.5 rounded-lg text-xs font-medium text-slate-300 bg-white/[0.04] hover:bg-white/[0.08] disabled:opacity-50"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Refresh
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 md:px-5 py-4 pb-28 xl:pb-6">
        <div className="max-w-6xl mx-auto space-y-4">
          {needsMigration && (
            <p className="rounded-xl bg-amber-500/10 border border-amber-500/20 p-3 text-xs text-amber-200">
              The <code>page_snapshots</code> table doesn&apos;t exist yet — apply <code>supabase/page_snapshots_schema.sql</code> in the Supabase SQL editor.
            </p>
          )}
          {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}

          <div role="tablist" aria-label="Filter by status" className="flex flex-wrap gap-2">
            {(['all', 'ok', 'auth_required', 'error'] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={filter === f}
                onClick={() => setFilter(f)}
                className={`min-h-[36px] px-3 rounded-lg text-xs font-medium ${
                  filter === f ? 'bg-indigo-600 text-white' : 'bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]'
                }`}
              >
                {f === 'all' ? 'All' : STATUS_META[f].label} ({counts[f] || 0})
              </button>
            ))}
          </div>

          {!loading && !latest.length && !needsMigration && !error && (
            <div className="rounded-2xl bg-[#151820] border border-white/[0.06] p-6 text-sm text-slate-400 space-y-2">
              <p className="font-medium text-slate-200">No snapshots yet.</p>
              <p className="text-xs">
                On the Mac: copy <code>mac-daemon/page-snapshots-config.example.json</code> to <code>page-snapshots-config.json</code>, run{' '}
                <code>node page-snapshots.js --login</code> to sign in, quit that Chrome window, then <code>node page-snapshots.js --run</code>.
              </p>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {visible.map((s) => (
              <article
                key={s.target_id}
                className={`rounded-2xl bg-[#151820] border overflow-hidden flex flex-col ${
                  focusId === s.target_id ? 'border-indigo-500/60' : 'border-white/[0.06]'
                }`}
              >
                <button type="button" onClick={() => setViewing(s)} className="block text-left" aria-label={`Open ${s.label} snapshot`}>
                  <Thumb snap={s} className="w-full aspect-[16/10]" />
                </button>
                <div className="p-3 space-y-1.5 flex-1 flex flex-col">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="text-sm font-semibold text-white leading-snug">{s.label}</h2>
                    <StatusBadge status={s.status} />
                  </div>
                  <p className="text-[11px] text-slate-500" title={fmtStamp(s.captured_at)}>
                    {timeAgo(s.captured_at)}
                    {s.duration_ms ? ` · ${(s.duration_ms / 1000).toFixed(1)}s` : ''}
                    {s.image_bytes ? ` · ${Math.round(s.image_bytes / 1024)} KB` : ''}
                  </p>
                  {s.page_title && <p className="text-xs text-slate-300 truncate" title={s.page_title}>{s.page_title}</p>}
                  {s.error && <p className="text-xs text-amber-200/90">{s.error}</p>}
                  <div className="mt-auto pt-1 flex items-center gap-3 text-xs">
                    <a href={s.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200">
                      <ExternalLink className="h-3 w-3" /> Open page
                    </a>
                    <button
                      type="button"
                      onClick={() => toggleHistory(s.target_id)}
                      className="text-slate-400 hover:text-slate-200"
                    >
                      {focusId === s.target_id ? 'Hide history' : 'History'}
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>

          {focusId && (
            <section className="rounded-2xl bg-[#151820] border border-white/[0.06] p-4 space-y-3" aria-label="Snapshot history">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">
                  History · {latest.find((s) => s.target_id === focusId)?.label ?? focusId}
                </h2>
                {historyLoading && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
              </div>
              <ol className="flex gap-3 overflow-x-auto pb-1">
                {history.map((h) => (
                  <li key={h.id} className="shrink-0 w-44">
                    <button type="button" onClick={() => setViewing(h)} className="block w-full text-left space-y-1">
                      <Thumb snap={h} className="w-44 h-28 rounded-lg border border-white/[0.06]" />
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[11px] text-slate-400">{fmtStamp(h.captured_at)}</span>
                        <span className={`h-2 w-2 rounded-full ${h.status === 'ok' ? 'bg-emerald-400' : h.status === 'auth_required' ? 'bg-amber-400' : 'bg-rose-400'}`} title={STATUS_META[h.status]?.label} />
                      </div>
                    </button>
                  </li>
                ))}
                {!historyLoading && !history.length && <li className="text-xs text-slate-500">No history.</li>}
              </ol>
            </section>
          )}
        </div>
      </div>

      {viewing && (
        <div role="dialog" aria-modal="true" aria-label={`${viewing.label} snapshot`} className="fixed inset-0 z-50 bg-black/80 flex flex-col" onClick={() => setViewing(null)}>
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-white" onClick={(e) => e.stopPropagation()}>
            <span className="font-semibold">{viewing.label}</span>
            <StatusBadge status={viewing.status} />
            <span className="text-xs text-slate-400">{fmtStamp(viewing.captured_at)}</span>
            {viewing.final_url && <span className="text-xs text-slate-500 truncate hidden md:inline">{viewing.final_url}</span>}
            <button type="button" onClick={() => setViewing(null)} className="ml-auto min-h-[44px] min-w-[44px] flex items-center justify-center" aria-label="Close">
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="flex-1 overflow-auto px-4 pb-4" onClick={(e) => e.stopPropagation()}>
            {viewing.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- see Thumb
              <img src={viewing.imageUrl} alt={`${viewing.label} full snapshot`} className="mx-auto max-w-full rounded-lg" />
            ) : (
              <p className="text-center text-sm text-slate-400 mt-10">{viewing.error || 'No image captured for this run.'}</p>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
