'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Flag,
  Loader2,
  MessageSquare,
  Pencil,
  RotateCcw,
  Send,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import {
  HitlQaEntry,
  TrainingBriefHitlDecision,
  TrainingBriefHitlItem,
  TrainingBriefHitlListKey as HitlListKey,
} from '@/lib/supabase';

type AskQuestionFn = (
  listKey: HitlListKey,
  itemIdx: number,
  question: string,
  opts?: { fallbackOnly?: boolean; entryId?: string }
) => Promise<void>;

type Props = {
  jobId: string;
  classroomItems: TrainingBriefHitlItem[];
  cmItems: TrainingBriefHitlItem[];
  onChange: (listKey: HitlListKey, nextItems: TrainingBriefHitlItem[]) => void;
  onAskQuestion?: AskQuestionFn;
  daemonOnline?: boolean;
  /** agent_jobs id of the brief (for coaching-rule provenance). Defaults to jobId without a "briefs-" prefix. */
  sourceJobId?: string;
};

type CenterTabId = 'all' | 'Charleston' | 'Columbia' | 'Spartanburg' | 'case_management';

const CLASSROOM_CENTER_TABS: { id: Exclude<CenterTabId, 'all' | 'case_management'>; aliases: string[] }[] = [
  { id: 'Charleston', aliases: ['charleston', 'chs', 'chas'] },
  { id: 'Columbia', aliases: ['columbia', 'col', 'cola'] },
  { id: 'Spartanburg', aliases: ['spartanburg', 'spb', 'sparta'] },
];

/** Canonical classroom center for a free-text location (name or short code), or null. */
function classroomCenterOf(location?: string): CenterTabId | null {
  const loc = String(location || '').trim().toLowerCase();
  if (!loc) return null;
  for (const c of CLASSROOM_CENTER_TABS) {
    const hit = c.aliases.some((alias) =>
      alias.length <= 4 ? new RegExp(`(^|[^a-z])${alias}([^a-z]|$)`).test(loc) : loc.includes(alias)
    );
    if (hit) return c.id;
  }
  return null;
}

type RuleScope = 'classroom' | 'case_management' | 'both';

const DECISIONS: { value: TrainingBriefHitlDecision; label: string; icon: React.ReactNode; active: string }[] = [
  {
    value: 'approve',
    label: 'Looks Good',
    icon: <Check className="h-3 w-3" />,
    active: 'bg-emerald-600 border-emerald-500 text-white',
  },
  {
    value: 'override',
    label: 'Rewrite This Feedback',
    icon: <Pencil className="h-3 w-3" />,
    active: 'bg-amber-600 border-amber-500 text-white',
  },
  {
    value: 'flag_retrain',
    label: 'Flag for 1-on-1 Coaching',
    icon: <Flag className="h-3 w-3" />,
    active: 'bg-rose-600 border-rose-500 text-white',
  },
];

function QaEntryView({
  qa,
  onFallback,
  onRetry,
}: {
  qa: HitlQaEntry;
  onFallback?: () => Promise<void>;
  onRetry?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (fn?: () => Promise<void>) => {
    if (!fn || busy) return;
    setBusy(true);
    try {
      await fn();
    } catch {
      // Error surfaced by the workspace status banner / entry state.
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="rounded-md bg-black/25 border border-white/[0.05] p-2 space-y-1.5">
      <div className="text-[11px] font-semibold text-slate-100 whitespace-pre-wrap">Q: {qa.question}</div>

      {qa.status === 'pending' && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400" role="status" aria-live="polite">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>Checking full session transcript…</span>
          {onFallback && (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(onFallback)}
              className="min-h-[26px] px-2 py-0.5 rounded-md border border-amber-500/30 text-amber-300 hover:bg-amber-500/10 disabled:opacity-50"
            >
              {busy ? 'Answering…' : 'Use quick summary instead'}
            </button>
          )}
        </div>
      )}

      {qa.status === 'answered' && (
        <>
          <span
            className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold ${
              qa.source === 'full_transcript'
                ? 'bg-emerald-500/15 text-emerald-300'
                : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {qa.source === 'full_transcript' ? 'Full Transcript' : 'Summary Fallback'}
          </span>
          <div className="text-[11px] text-slate-300 whitespace-pre-wrap">{qa.answer}</div>
        </>
      )}

      {qa.status === 'error' && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-rose-300" role="alert">
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          <span>{qa.error || 'Could not answer this question.'}</span>
          {onRetry && (
            <button
              type="button"
              disabled={busy}
              onClick={() => run(onRetry)}
              className="inline-flex items-center gap-1 min-h-[26px] px-2 py-0.5 rounded-md border border-white/[0.1] text-slate-200 hover:bg-white/[0.06] disabled:opacity-50"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              {busy ? 'Retrying…' : 'Retry'}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** Q&A thread + question box for one session card. Toggled by the indigo "Ask a Question" pill on the card. */
function HitlQaSection({
  baseId,
  item,
  idx,
  listKey,
  onAskQuestion,
  daemonOnline,
  expanded,
}: {
  baseId: string;
  item: TrainingBriefHitlItem;
  idx: number;
  listKey: HitlListKey;
  onAskQuestion: AskQuestionFn;
  daemonOnline?: boolean;
  expanded: boolean;
}) {
  const thread = Array.isArray(item.qaThread) ? item.qaThread : [];
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    const q = draft.trim();
    if (!q || submitting) return;
    setSubmitting(true);
    try {
      await onAskQuestion(listKey, idx, q);
      setDraft('');
    } catch {
      // Keep the typed question so Justin can resend; the workspace shows the error banner.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      {expanded && (
        <div id={`${baseId}-qa`} className="space-y-2 rounded-lg border border-indigo-500/25 bg-indigo-950/20 p-2">
          <p className="text-[10px] text-indigo-200/80">
            {(item.evalIds?.length ?? 0) > 1
              ? 'Reads full [MM:SS] AM & PM transcripts • Sends nothing externally'
              : 'Reads full [MM:SS] session transcript • Sends nothing externally'}
          </p>
          {thread.length > 0 && (
            <ul className="space-y-1.5">
              {thread.map((qa) => (
                <QaEntryView
                  key={qa.id}
                  qa={qa}
                  onFallback={
                    qa.id.startsWith('tmp-')
                      ? undefined
                      : () => onAskQuestion(listKey, idx, qa.question, { fallbackOnly: true, entryId: qa.id })
                  }
                  onRetry={() => onAskQuestion(listKey, idx, qa.question, { fallbackOnly: true, entryId: qa.id })}
                />
              ))}
            </ul>
          )}
          <div className="flex gap-1.5">
            <label htmlFor={`${baseId}-qa-input`} className="sr-only">
              Ask a clarifying question about this session
            </label>
            <input
              id={`${baseId}-qa-input`}
              type="text"
              value={draft}
              disabled={submitting}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder="Ask about a [MM:SS] quote, facilitator move, or participant response…"
              className="flex-1 min-w-0 bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-1.5 text-base sm:text-xs text-white focus:outline-none focus:border-indigo-400 disabled:opacity-60"
            />
            <button
              type="button"
              onClick={submit}
              disabled={submitting || !draft.trim()}
              className="inline-flex items-center gap-1 min-h-[30px] px-2.5 py-1 rounded-lg bg-indigo-600 border border-indigo-500 text-white text-[11px] font-semibold hover:bg-indigo-500 disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Send className="h-3 w-3" aria-hidden="true" />}
              <span>Ask</span>
            </button>
          </div>
          {daemonOnline === false && (
            <p className="text-[10px] text-amber-400/80">
              Mac daemon offline — answers will use the stored summary, not the full transcript.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function HitlItemCard({
  jobId,
  item,
  idx,
  listKey,
  onUpdate,
  onAskQuestion,
  daemonOnline,
}: {
  jobId: string;
  item: TrainingBriefHitlItem;
  idx: number;
  listKey: HitlListKey;
  onUpdate: (patch: Partial<TrainingBriefHitlItem>) => void;
  onAskQuestion?: AskQuestionFn;
  daemonOnline?: boolean;
}) {
  const isClassroom = listKey === 'classroomHitlItems';
  const [previewOpen, setPreviewOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(Boolean(item.supervisorCorrection));
  const showNote = noteOpen || item.decision === 'override' || item.decision === 'flag_retrain';
  const baseId = `hitl-${jobId}-${listKey}-${idx}`;
  const person = isClassroom ? item.facilitator : item.caseManager;
  const needsCorrection = item.decision === 'override' && !item.supervisorCorrection.trim();
  const thread = Array.isArray(item.qaThread) ? item.qaThread : [];
  const [qaOpen, setQaOpen] = useState(thread.length > 0);
  const [seenCount, setSeenCount] = useState(thread.length);
  // Auto-expand when new entries arrive (e.g. a question asked from the top bar or another device).
  if (thread.length !== seenCount) {
    setSeenCount(thread.length);
    if (thread.length > seenCount) setQaOpen(true);
  }

  return (
    <li className="rounded-lg bg-[#1B1E26] border border-white/[0.06] p-3 space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
        <span className="font-semibold text-slate-100">{person || 'Unknown staff'}</span>
        <span className="text-slate-500">•</span>
        <span className="text-slate-300">{item.location || 'Unknown location'}</span>
        <span className="text-slate-500">•</span>
        <span className="text-slate-400">{item.sessionDate || 'unknown date'}</span>
        {!isClassroom && item.sessionType && (
          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[10px] font-semibold">
            {item.sessionType}
          </span>
        )}
        {isClassroom && ((item.evalIds?.length ?? 0) > 1 || (item.sessionCount ?? 0) > 1) && (
          <span className="px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 text-[10px] font-semibold">
            Full Day ({item.evalIds?.length || item.sessionCount} classes)
          </span>
        )}
      </div>
      {item.sessionTitle && <div className="text-[11px] text-slate-400">{item.sessionTitle}</div>}

      <button
        type="button"
        aria-expanded={previewOpen}
        aria-controls={`${baseId}-preview`}
        onClick={() => setPreviewOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200"
      >
        {previewOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span>{isClassroom ? 'AI coaching feedback' : 'AI feedback & next-session recommendations'}</span>
      </button>
      <div
        id={`${baseId}-preview`}
        className={`text-[11px] text-slate-300 whitespace-pre-wrap bg-black/25 rounded-md p-2 ${
          previewOpen ? 'max-h-72 overflow-y-auto' : 'max-h-12 overflow-hidden [mask-image:linear-gradient(to_bottom,black_40%,transparent)]'
        }`}
      >
        {isClassroom ? (
          item.coachingFeedback || item.summary || 'No coaching feedback recorded.'
        ) : (
          <>
            {item.feedback || item.summary || 'No feedback recorded.'}
            {item.nextSessionRecommendations && (
              <>
                {'\n\n'}
                <span className="font-semibold text-slate-200">Next-session recommendations:</span>
                {'\n'}
                {item.nextSessionRecommendations}
              </>
            )}
          </>
        )}
      </div>

      <div role="group" aria-label="Supervisor decision" className="flex flex-wrap gap-1.5">
        {DECISIONS.map((d) => {
          const active = item.decision === d.value;
          return (
            <button
              key={d.value}
              type="button"
              aria-pressed={active}
              onClick={() => {
                const next = active ? null : d.value;
                onUpdate({ decision: next });
                if (next === 'override' || next === 'flag_retrain') setNoteOpen(true);
              }}
              className={`inline-flex items-center gap-1 min-h-[30px] px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors ${
                active ? d.active : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.09]'
              }`}
            >
              {d.icon}
              <span>{d.label}</span>
            </button>
          );
        })}
        {onAskQuestion && (
          <button
            type="button"
            aria-expanded={qaOpen}
            aria-controls={`${baseId}-qa`}
            onClick={() => setQaOpen((v) => !v)}
            className={`inline-flex items-center gap-1 min-h-[30px] px-3 py-1 rounded-full border text-[11px] font-semibold transition-colors ${
              qaOpen
                ? 'bg-indigo-500 border-indigo-400 text-white'
                : 'bg-indigo-600/90 border-indigo-500 text-white hover:bg-indigo-500'
            }`}
          >
            <MessageSquare className="h-3 w-3" aria-hidden="true" />
            <span>💬 Ask a Question</span>
            {thread.length > 0 && (
              <span className="ml-0.5 px-1.5 rounded-full bg-white/20 text-white text-[10px] font-bold">{thread.length}</span>
            )}
          </button>
        )}
        {!showNote && (
          <button
            type="button"
            onClick={() => setNoteOpen(true)}
            className="min-h-[30px] px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200"
          >
            + Add note
          </button>
        )}
      </div>

      {onAskQuestion && (
        <HitlQaSection
          baseId={baseId}
          item={item}
          idx={idx}
          listKey={listKey}
          onAskQuestion={onAskQuestion}
          daemonOnline={daemonOnline}
          expanded={qaOpen}
        />
      )}

      {showNote && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${baseId}-note`} className="text-[11px] text-slate-400">
            {isClassroom ? 'Supervisor Correction / Coaching Note' : 'Supervisor Correction / Note'}
          </label>
          <textarea
            id={`${baseId}-note`}
            rows={3}
            value={item.supervisorCorrection}
            aria-invalid={needsCorrection}
            onChange={(e) => onUpdate({ supervisorCorrection: e.target.value })}
            placeholder={
              item.decision === 'override'
                ? 'What should the corrected feedback say? (added to the staff feedback record)'
                : 'Optional note for the AI Coach...'
            }
            className="w-full bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-2 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400"
          />
          {needsCorrection && (
            <span className="text-[11px] text-amber-400">
              Add the rewritten feedback — without it, nothing is changed on the staff feedback record.
            </span>
          )}
          {(item.decision === 'override' || item.decision === 'flag_retrain') && (
            <label
              htmlFor={`${baseId}-kb`}
              className="inline-flex items-center gap-2 min-h-[30px] text-[11px] text-slate-300 cursor-pointer"
            >
              <input
                id={`${baseId}-kb`}
                type="checkbox"
                checked={item.saveToKnowledgeBase === true}
                onChange={(e) => onUpdate({ saveToKnowledgeBase: e.target.checked })}
                aria-describedby={`${baseId}-kb-hint`}
                className="h-4 w-4 accent-indigo-500"
              />
              <span>Teach AI Coach to remember this correction for future sessions</span>
              <span id={`${baseId}-kb-hint`} className="sr-only">
                Saves your correction word-for-word to your AI Coach rules when the brief is approved.
              </span>
            </label>
          )}
        </div>
      )}
    </li>
  );
}

type IndexedItem = { listKey: HitlListKey; idx: number; item: TrainingBriefHitlItem };

function itemLabel({ listKey, item }: IndexedItem): string {
  const person = (listKey === 'classroomHitlItems' ? item.facilitator : item.caseManager) || 'Unknown staff';
  const kind = listKey === 'classroomHitlItems' ? 'Class' : 'CM';
  return `${kind} · ${person} · ${item.location || 'Unknown location'} · ${item.sessionDate || 'unknown date'}`;
}

/** Top-level "Ask a Question About This Feedback": pick any session card in the brief, then ask. */
function TopAskBox({
  baseId,
  entries,
  onAskQuestion,
  daemonOnline,
  onClose,
}: {
  baseId: string;
  entries: IndexedItem[];
  onAskQuestion: AskQuestionFn;
  daemonOnline?: boolean;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(entries[0] ? `${entries[0].listKey}:${entries[0].idx}` : '');
  const [question, setQuestion] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    const target = entries.find((en) => `${en.listKey}:${en.idx}` === selected);
    if (!q || !target || submitting) return;
    setSubmitting(true);
    try {
      await onAskQuestion(target.listKey, target.idx, q);
      setQuestion('');
      setSent(itemLabel(target));
    } catch {
      // Workspace status banner shows the error; keep the typed question.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={submit} className="rounded-lg border border-indigo-500/30 bg-indigo-950/25 p-3 space-y-2">
      <p className="text-[11px] font-semibold text-indigo-200">
        Reads full [MM:SS] session transcript • Sends nothing externally
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${baseId}-ask-session`} className="text-[11px] text-slate-400">
          Session
        </label>
        <select
          id={`${baseId}-ask-session`}
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
          className="bg-[#1B1E26] border border-white/[0.08] rounded-lg px-2 py-1.5 text-base sm:text-xs text-slate-100 focus:outline-none focus:border-indigo-400"
        >
          {entries.map((en) => (
            <option key={`${en.listKey}:${en.idx}`} value={`${en.listKey}:${en.idx}`}>
              {itemLabel(en)}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${baseId}-ask-q`} className="text-[11px] text-slate-400">
          Question
        </label>
        <textarea
          id={`${baseId}-ask-q`}
          rows={2}
          value={question}
          disabled={submitting}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="e.g. Where did the facilitator model the skill before the role-play?"
          className="w-full bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-2 text-base sm:text-xs text-white focus:outline-none focus:border-indigo-400 disabled:opacity-60"
        />
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="submit"
          disabled={submitting || !question.trim() || !selected}
          className="inline-flex items-center gap-1 min-h-[30px] px-3 py-1 rounded-lg bg-indigo-600 border border-indigo-500 text-white text-[11px] font-semibold hover:bg-indigo-500 disabled:opacity-50"
        >
          {submitting ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Send className="h-3 w-3" aria-hidden="true" />}
          <span>Ask</span>
        </button>
        <button type="button" onClick={onClose} className="min-h-[30px] px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200">
          Close
        </button>
        {sent && (
          <span role="status" className="text-[11px] text-emerald-300">
            Asked — the answer appears on the {sent} card.
          </span>
        )}
      </div>
      {daemonOnline === false && (
        <p className="text-[10px] text-amber-400/80">
          Mac daemon offline — answers will use the stored summary, not the full transcript.
        </p>
      )}
    </form>
  );
}

/** "Change How Feedback Is Given": saves a permanent supervisor coaching rule (future AI feedback only). */
function CoachingRuleBox({
  baseId,
  sourceJobId,
  defaultScope,
  onClose,
}: {
  baseId: string;
  sourceJobId?: string;
  defaultScope: RuleScope;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<RuleScope>(defaultScope);
  const [ruleText, setRuleText] = useState('');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = ruleText.trim();
    if (!text || saving) return;
    setSaving(true);
    setResult(null);
    try {
      const res = await fetch('/api/agents/hitl-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ruleText: text, scope, ...(sourceJobId ? { sourceJobId } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      setRuleText('');
      setResult({
        ok: true,
        message: 'Coaching rule saved — your Mac will add it to the coaching rules files. Future briefs and Q&A follow it. Nothing was emailed or Slacked.',
      });
    } catch (err) {
      setResult({ ok: false, message: `Could not save rule: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={save} className="rounded-lg border border-amber-500/30 bg-amber-950/15 p-3 space-y-2">
      <fieldset className="flex flex-wrap items-center gap-3">
        <legend className="text-[11px] text-slate-400 mb-1">Applies to</legend>
        {(
          [
            ['classroom', 'Classroom'],
            ['case_management', 'Case Management'],
            ['both', 'Both'],
          ] as [RuleScope, string][]
        ).map(([value, label]) => (
          <label key={value} className="inline-flex items-center gap-1.5 min-h-[30px] text-[11px] text-slate-200 cursor-pointer">
            <input
              type="radio"
              name={`${baseId}-rule-scope`}
              value={value}
              checked={scope === value}
              onChange={() => setScope(value)}
              className="h-4 w-4 accent-amber-500"
            />
            <span>{label}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${baseId}-rule-text`} className="text-[11px] text-slate-400">
          Coaching rule (saved in your words)
        </label>
        <textarea
          id={`${baseId}-rule-text`}
          rows={3}
          value={ruleText}
          disabled={saving}
          onChange={(e) => setRuleText(e.target.value)}
          placeholder="e.g. Lead with one specific strength before any correction, and always tie feedback to a [MM:SS] moment."
          className="w-full bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-2 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400 disabled:opacity-60"
        />
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="submit"
          disabled={saving || !ruleText.trim()}
          className="inline-flex items-center gap-1 min-h-[30px] px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-bold disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : <Check className="h-3 w-3" aria-hidden="true" />}
          <span>Save Coaching Rule (Updates future AI feedback only — no emails/Slacks)</span>
        </button>
        <button type="button" onClick={onClose} className="min-h-[30px] px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200">
          Close
        </button>
      </div>
      {result && (
        <p role="status" className={`text-[11px] ${result.ok ? 'text-emerald-300' : 'text-rose-300'}`}>
          {result.message}
        </p>
      )}
    </form>
  );
}

export default function TrainingBriefHitlPanel({
  jobId,
  classroomItems,
  cmItems,
  onChange,
  onAskQuestion,
  daemonOnline,
  sourceJobId,
}: Props) {
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<CenterTabId>('all');
  const [topPanel, setTopPanel] = useState<'ask' | 'rule' | null>(null);
  const total = classroomItems.length + cmItems.length;
  if (total === 0) return null;
  const reviewed = [...classroomItems, ...cmItems].filter((i) => i.decision).length;
  const regionId = `hitl-panel-${jobId}`;
  const ruleSourceJobId = sourceJobId || jobId.replace(/^briefs-/, '');

  // Keep each item's ORIGINAL index — decisions and Q&A are written back by (listKey, idx).
  const classroomIndexed: IndexedItem[] = classroomItems.map((item, idx) => ({ listKey: 'classroomHitlItems', idx, item }));
  const cmIndexed: IndexedItem[] = cmItems.map((item, idx) => ({ listKey: 'cmHitlItems', idx, item }));
  const centerCount = (center: CenterTabId) =>
    classroomIndexed.filter((en) => classroomCenterOf(en.item.location) === center).length;
  const tabs: { id: CenterTabId; label: string; count: number }[] = [
    { id: 'all', label: 'All', count: total },
    ...CLASSROOM_CENTER_TABS.map((c) => ({ id: c.id as CenterTabId, label: c.id, count: centerCount(c.id) })),
    { id: 'case_management', label: 'Case Management', count: cmItems.length },
  ];
  const visibleClassroom =
    tab === 'all' ? classroomIndexed : tab === 'case_management' ? [] : classroomIndexed.filter((en) => classroomCenterOf(en.item.location) === tab);
  const visibleCm = tab === 'all' || tab === 'case_management' ? cmIndexed : [];
  const defaultRuleScope: RuleScope = tab === 'case_management' ? 'case_management' : tab === 'all' ? 'both' : 'classroom';

  const renderList = (listKey: HitlListKey, entries: IndexedItem[], fullItems: TrainingBriefHitlItem[]) => (
    <ul className="space-y-2">
      {entries.map(({ item, idx }) => (
        <HitlItemCard
          key={`${listKey}-${item.evalId}-${idx}`}
          jobId={jobId}
          item={item}
          idx={idx}
          listKey={listKey}
          onAskQuestion={onAskQuestion}
          daemonOnline={daemonOnline}
          onUpdate={(patch) => {
            const next = [...fullItems];
            next[idx] = { ...item, ...patch };
            onChange(listKey, next);
          }}
        />
      ))}
    </ul>
  );

  return (
    <section className="rounded-xl bg-[#111318] border border-indigo-500/20">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left"
      >
        <span className="inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          <ShieldCheck className="h-3.5 w-3.5 text-indigo-400" />
          Staff Coaching Feedback to Review
        </span>
        <span className="inline-flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
          {reviewed}/{total} reviewed
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <div id={regionId} className="px-3 pb-3 space-y-3">
          {/* Top bar: brief-wide actions */}
          <div className="flex flex-wrap gap-2">
            {onAskQuestion && (
              <button
                type="button"
                aria-expanded={topPanel === 'ask'}
                aria-controls={`${regionId}-top-ask`}
                onClick={() => setTopPanel((v) => (v === 'ask' ? null : 'ask'))}
                className="inline-flex items-center gap-1.5 min-h-[34px] px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 border border-indigo-500 text-white text-xs font-bold"
              >
                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                <span>💬 Ask a Question About This Feedback</span>
              </button>
            )}
            <button
              type="button"
              aria-expanded={topPanel === 'rule'}
              aria-controls={`${regionId}-top-rule`}
              onClick={() => setTopPanel((v) => (v === 'rule' ? null : 'rule'))}
              className="inline-flex items-center gap-1.5 min-h-[34px] px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-amber-500/40 text-amber-100 text-xs font-bold"
            >
              <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>⚙️ Change How Feedback Is Given</span>
            </button>
          </div>
          {topPanel === 'ask' && onAskQuestion && (
            <div id={`${regionId}-top-ask`}>
              <TopAskBox
                baseId={regionId}
                entries={[...visibleClassroom, ...visibleCm].length ? [...visibleClassroom, ...visibleCm] : [...classroomIndexed, ...cmIndexed]}
                onAskQuestion={onAskQuestion}
                daemonOnline={daemonOnline}
                onClose={() => setTopPanel(null)}
              />
            </div>
          )}
          {topPanel === 'rule' && (
            <div id={`${regionId}-top-rule`}>
              <CoachingRuleBox
                baseId={regionId}
                sourceJobId={ruleSourceJobId}
                defaultScope={defaultRuleScope}
                onClose={() => setTopPanel(null)}
              />
            </div>
          )}

          {/* Center / Track tabs */}
          <div role="group" aria-label="Filter by center or track" className="flex flex-wrap gap-1.5">
            {tabs.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTab(t.id)}
                  disabled={t.count === 0 && t.id !== 'all'}
                  className={`min-h-[30px] px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors disabled:opacity-40 ${
                    active
                      ? 'bg-indigo-600 border-indigo-500 text-white'
                      : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.09]'
                  }`}
                >
                  {t.label} ({t.count})
                </button>
              );
            })}
          </div>

          {visibleClassroom.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Class Facilitation Reviews{tab !== 'all' ? ` — ${tab}` : ''} ({visibleClassroom.length})
              </h4>
              {renderList('classroomHitlItems', visibleClassroom, classroomItems)}
            </div>
          )}
          {visibleCm.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Case Management Feedback Reviews ({visibleCm.length})
              </h4>
              {renderList('cmHitlItems', visibleCm, cmItems)}
            </div>
          )}
          {visibleClassroom.length === 0 && visibleCm.length === 0 && (
            <p className="text-[11px] text-slate-500">No sessions for this center in this brief.</p>
          )}
          <p className="text-[11px] text-slate-500">
            Your choices are saved when you tap Save Review. Rewritten feedback is added to the staff member&rsquo;s feedback
            record, and every item you review helps the AI Coach learn.
          </p>
        </div>
      )}
    </section>
  );
}
