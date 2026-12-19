'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  AGENDA_SESSION_TYPES,
  AGENDA_TEMPLATES,
  Agenda,
  AgendaSessionType,
  IcsMode,
  MAX_BLOCKS,
  MAX_TOTAL_MINUTES,
  MIN_TOTAL_MINUTES,
  agendaToIcs,
  clampTotalMinutes,
  newBlockId,
  reconcileMinutes,
  scheduleBlocks,
  sumMinutes,
} from '@/lib/agenda';
import { ArrowDown, ArrowUp, CalendarPlus, Loader2, Plus, Scale, Sparkles, Timer, Trash2 } from 'lucide-react';

const STORAGE_KEY = 'agenda-generator:v1';
const DURATION_PRESETS = [30, 45, 60, 75, 90, 120];

type Persisted = { sessionType: AgendaSessionType; goal: string; totalMinutes: number; agenda: Agenda | null };

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function defaultStart(): { date: string; time: string } {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, time: `${pad(d.getHours())}:00` };
}

const fmtTime = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function loadDraft(): Persisted | null {
  if (typeof window === 'undefined') return null;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') as Persisted | null;
    if (!saved || !(saved.sessionType in AGENDA_TEMPLATES)) return null;
    return {
      sessionType: saved.sessionType,
      goal: saved.goal || '',
      totalMinutes: clampTotalMinutes(saved.totalMinutes),
      agenda: saved.agenda && Array.isArray(saved.agenda.blocks) ? saved.agenda : null,
    };
  } catch {
    return null; // ignore corrupt draft
  }
}

export default function AgendaWorkspace() {
  // Mounted only after a client-side workspace switch, so lazy initializers can read localStorage
  // (edits survive switching workspaces / reloads).
  const [draft] = useState(loadDraft);
  const [initialStart] = useState(defaultStart);
  const [sessionType, setSessionType] = useState<AgendaSessionType>(draft?.sessionType ?? 'fc843_practice');
  const [goal, setGoal] = useState(draft?.goal ?? '');
  const [totalMinutes, setTotalMinutes] = useState<number>(
    draft?.totalMinutes ?? AGENDA_TEMPLATES.fc843_practice.defaultMinutes
  );
  const [agenda, setAgenda] = useState<Agenda | null>(draft?.agenda ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [startDate, setStartDate] = useState(initialStart.date);
  const [startTime, setStartTime] = useState(initialStart.time);
  const [icsMode, setIcsMode] = useState<IcsMode>('blocks');

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionType, goal, totalMinutes, agenda } satisfies Persisted));
    } catch {
      /* storage full / private mode */
    }
  }, [sessionType, goal, totalMinutes, agenda]);

  const start = useMemo(() => {
    if (!startDate || !startTime) return null;
    const d = new Date(`${startDate}T${startTime}`); // parsed as browser-local time
    return Number.isNaN(d.getTime()) ? null : d;
  }, [startDate, startTime]);

  const scheduled = useMemo(() => (agenda && start ? scheduleBlocks(agenda.blocks, start) : []), [agenda, start]);
  const blockTotal = agenda ? sumMinutes(agenda.blocks) : 0;
  const drift = agenda ? blockTotal - agenda.totalMinutes : 0;
  const hasInvalidBlock = !!agenda?.blocks.some((b) => !b.title.trim() || !Number.isInteger(b.minutes) || b.minutes < 1);

  const handleSelectType = (t: AgendaSessionType) => {
    setSessionType(t);
    if (!agenda) setTotalMinutes(AGENDA_TEMPLATES[t].defaultMinutes);
  };

  const handleGenerate = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!goal.trim() || loading) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/agenda', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionType, goal: goal.trim(), totalMinutes: clampTotalMinutes(totalMinutes) }),
      });
      const json = await res.json();
      if (!res.ok || !json.agenda) throw new Error(json.error || `Request failed (${res.status})`);
      setAgenda(json.agenda as Agenda);
      setTotalMinutes((json.agenda as Agenda).totalMinutes);
      if (json.warning) setNotice(json.warning);
      else if (json.reconciled) setNotice('AI block lengths were adjusted so the agenda fits your time limit exactly.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const updateBlock = (id: string, patch: Partial<{ title: string; minutes: number; notes: string }>) => {
    setAgenda((a) => (a ? { ...a, blocks: a.blocks.map((b) => (b.id === id ? { ...b, ...patch } : b)) } : a));
  };

  const moveBlock = (idx: number, dir: -1 | 1) => {
    setAgenda((a) => {
      if (!a) return a;
      const j = idx + dir;
      if (j < 0 || j >= a.blocks.length) return a;
      const blocks = [...a.blocks];
      [blocks[idx], blocks[j]] = [blocks[j], blocks[idx]];
      return { ...a, blocks };
    });
  };

  const removeBlock = (id: string) => {
    setAgenda((a) => (a && a.blocks.length > 1 ? { ...a, blocks: a.blocks.filter((b) => b.id !== id) } : a));
  };

  const addBlock = () => {
    setAgenda((a) =>
      a && a.blocks.length < MAX_BLOCKS
        ? { ...a, blocks: [...a.blocks, { id: newBlockId(), title: 'New block', minutes: 5, notes: '' }] }
        : a
    );
  };

  const fitToTotal = () => {
    setAgenda((a) => {
      if (!a) return a;
      const total = clampTotalMinutes(totalMinutes);
      if (a.blocks.length > total) return a;
      return { ...a, totalMinutes: total, blocks: reconcileMinutes(a.blocks, total) };
    });
  };

  const handleExport = () => {
    if (!agenda || !start) return;
    const ics = agendaToIcs(agenda, start, icsMode);
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = AGENDA_TEMPLATES[agenda.sessionType].label.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = url;
    a.download = `${slug}-${startDate}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const inputCls =
    'w-full rounded-lg bg-[#0d0f14] border border-white/[0.08] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500/60';

  return (
    <main className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#111318]">
      <header className="px-4 md:px-5 py-3 border-b border-white/[0.06] flex items-center gap-2 shrink-0">
        <Timer className="h-4 w-4 text-indigo-400" aria-hidden="true" />
        <h1 className="text-sm font-semibold text-white">Timed Agenda Generator</h1>
        <span className="text-[11px] text-slate-500 hidden sm:inline">843 FC · SYNAPSE Dojo</span>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 md:px-5 py-4 pb-28 xl:pb-6">
        <div className="max-w-3xl mx-auto space-y-5">
          {/* ---------- INPUTS ---------- */}
          <form onSubmit={handleGenerate} className="rounded-2xl bg-[#151820] border border-white/[0.06] p-4 space-y-4">
            <div role="radiogroup" aria-label="Session type" className="grid grid-cols-3 gap-2">
              {AGENDA_SESSION_TYPES.map((t) => (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={sessionType === t}
                  onClick={() => handleSelectType(t)}
                  className={`min-h-[44px] rounded-xl px-2 py-2 text-xs font-semibold transition-colors ${
                    sessionType === t
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'bg-white/[0.04] text-slate-300 hover:bg-white/[0.08]'
                  }`}
                >
                  {AGENDA_TEMPLATES[t].label}
                </button>
              ))}
            </div>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-400">Session goal</span>
              <textarea
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                rows={3}
                maxLength={600}
                placeholder={
                  sessionType === 'synapse_dojo'
                    ? 'e.g. Practice catching and reframing all-or-nothing thoughts before hard conversations'
                    : sessionType === 'fc843_mentorship'
                    ? 'e.g. Help U14 captains handle pressure from parents and teammates'
                    : 'e.g. U12 — playing out of pressure with quick combination passing'
                }
                className={inputCls}
              />
            </label>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-slate-400">Total time limit (minutes)</span>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  inputMode="numeric"
                  min={MIN_TOTAL_MINUTES}
                  max={MAX_TOTAL_MINUTES}
                  step={5}
                  value={totalMinutes}
                  onChange={(e) => setTotalMinutes(Number(e.target.value))}
                  onBlur={() => setTotalMinutes(clampTotalMinutes(totalMinutes))}
                  aria-label="Total minutes"
                  className={`${inputCls} !w-24`}
                />
                {DURATION_PRESETS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setTotalMinutes(m)}
                    className={`min-h-[36px] px-2.5 rounded-lg text-xs font-medium ${
                      totalMinutes === m ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40' : 'bg-white/[0.04] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m}m
                  </button>
                ))}
              </div>
            </div>

            <button
              type="submit"
              disabled={!goal.trim() || loading}
              className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-semibold text-white"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {loading ? 'Generating…' : agenda ? 'Regenerate agenda' : 'Generate agenda'}
            </button>

            {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
            {notice && <p className="text-xs text-amber-300">{notice}</p>}
          </form>

          {/* ---------- AGENDA EDITOR ---------- */}
          {agenda && (
            <section className="rounded-2xl bg-[#151820] border border-white/[0.06] p-4 space-y-3" aria-label="Agenda blocks">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <input
                  value={agenda.title}
                  onChange={(e) => setAgenda({ ...agenda, title: e.target.value })}
                  aria-label="Agenda title"
                  className="flex-1 min-w-[12rem] bg-transparent text-base font-semibold text-white focus:outline-none border-b border-transparent focus:border-indigo-500/60"
                />
                <span
                  className={`text-xs font-semibold px-2 py-1 rounded-md ${
                    drift === 0 ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {blockTotal} / {agenda.totalMinutes} min
                  {drift !== 0 && ` (${drift > 0 ? '+' : ''}${drift})`}
                </span>
              </div>

              {(drift !== 0 || clampTotalMinutes(totalMinutes) !== agenda.totalMinutes) && (
                <button
                  type="button"
                  onClick={fitToTotal}
                  className="flex items-center gap-1.5 text-xs font-medium text-amber-200 hover:text-amber-100"
                >
                  <Scale className="h-3.5 w-3.5" /> Fit blocks to {clampTotalMinutes(totalMinutes)} min
                </button>
              )}

              <ol className="space-y-2">
                {agenda.blocks.map((b, idx) => (
                  <li key={b.id} className="rounded-xl bg-[#0d0f14] border border-white/[0.06] p-3 space-y-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-500 w-24 shrink-0">
                        {scheduled[idx] ? `${fmtTime(scheduled[idx].start)}–${fmtTime(scheduled[idx].end)}` : `#${idx + 1}`}
                      </span>
                      <input
                        value={b.title}
                        onChange={(e) => updateBlock(b.id, { title: e.target.value })}
                        aria-label={`Block ${idx + 1} title`}
                        className="flex-1 min-w-0 bg-transparent text-sm font-medium text-slate-100 focus:outline-none border-b border-transparent focus:border-indigo-500/60"
                      />
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        value={b.minutes}
                        onChange={(e) => updateBlock(b.id, { minutes: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
                        aria-label={`Block ${idx + 1} minutes`}
                        className="w-14 rounded-md bg-white/[0.04] border border-white/[0.08] px-1.5 py-1 text-sm text-right text-slate-100 focus:outline-none focus:border-indigo-500/60"
                      />
                      <span className="text-[11px] text-slate-500">m</span>
                    </div>
                    <textarea
                      value={b.notes}
                      onChange={(e) => updateBlock(b.id, { notes: e.target.value })}
                      rows={2}
                      aria-label={`Block ${idx + 1} notes`}
                      className="w-full bg-transparent text-xs text-slate-400 focus:text-slate-200 focus:outline-none resize-y"
                    />
                    <div className="flex items-center justify-end gap-1">
                      <button type="button" onClick={() => moveBlock(idx, -1)} disabled={idx === 0} aria-label="Move up" className="p-1.5 rounded-md text-slate-500 hover:text-slate-200 hover:bg-white/[0.05] disabled:opacity-30">
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" onClick={() => moveBlock(idx, 1)} disabled={idx === agenda.blocks.length - 1} aria-label="Move down" className="p-1.5 rounded-md text-slate-500 hover:text-slate-200 hover:bg-white/[0.05] disabled:opacity-30">
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" onClick={() => removeBlock(b.id)} disabled={agenda.blocks.length <= 1} aria-label="Delete block" className="p-1.5 rounded-md text-slate-500 hover:text-rose-300 hover:bg-rose-500/10 disabled:opacity-30">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </li>
                ))}
              </ol>

              {agenda.blocks.length < MAX_BLOCKS && (
                <button type="button" onClick={addBlock} className="flex items-center gap-1.5 text-xs font-medium text-indigo-300 hover:text-indigo-200">
                  <Plus className="h-3.5 w-3.5" /> Add block
                </button>
              )}
            </section>
          )}

          {/* ---------- CALENDAR EXPORT ---------- */}
          {agenda && (
            <section className="rounded-2xl bg-[#151820] border border-white/[0.06] p-4 space-y-3" aria-label="Export to calendar">
              <h2 className="text-sm font-semibold text-white">Export to Calendar</h2>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">Date</span>
                  <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={inputCls} />
                </label>
                <label className="space-y-1">
                  <span className="text-xs text-slate-400">Start time</span>
                  <input type="time" step={300} value={startTime} onChange={(e) => setStartTime(e.target.value)} className={inputCls} />
                </label>
              </div>
              <div role="radiogroup" aria-label="Export format" className="flex flex-wrap gap-2">
                {(
                  [
                    ['blocks', 'One event per block'],
                    ['single', 'Single session event'],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={icsMode === mode}
                    onClick={() => setIcsMode(mode)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-medium ${
                      icsMode === mode ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40' : 'bg-white/[0.04] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {start && scheduled.length > 0 && (
                <p className="text-xs text-slate-500">
                  {fmtTime(scheduled[0].start)} – {fmtTime(scheduled[scheduled.length - 1].end)} ({Intl.DateTimeFormat().resolvedOptions().timeZone})
                </p>
              )}
              <button
                type="button"
                onClick={handleExport}
                disabled={!start || hasInvalidBlock}
                className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-semibold text-white"
              >
                <CalendarPlus className="h-4 w-4" /> Download .ics
              </button>
              {hasInvalidBlock && <p className="text-xs text-amber-300">Every block needs a title and at least 1 minute before exporting.</p>}
              <p className="text-[11px] text-slate-500">
                Opens in Apple Calendar on Mac/iPhone; import into Google Calendar (Settings → Import) or Outlook.
              </p>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
