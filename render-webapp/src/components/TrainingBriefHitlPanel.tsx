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
};

const DECISIONS: { value: TrainingBriefHitlDecision; label: string; icon: React.ReactNode; active: string }[] = [
  {
    value: 'approve',
    label: 'Approve',
    icon: <Check className="h-3 w-3" />,
    active: 'bg-emerald-600 border-emerald-500 text-white',
  },
  {
    value: 'override',
    label: 'Override',
    icon: <Pencil className="h-3 w-3" />,
    active: 'bg-amber-600 border-amber-500 text-white',
  },
  {
    value: 'flag_retrain',
    label: 'Flag for Coaching',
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

function HitlQaSection({
  baseId,
  item,
  idx,
  listKey,
  onAskQuestion,
  daemonOnline,
}: {
  baseId: string;
  item: TrainingBriefHitlItem;
  idx: number;
  listKey: HitlListKey;
  onAskQuestion: AskQuestionFn;
  daemonOnline?: boolean;
}) {
  const thread = Array.isArray(item.qaThread) ? item.qaThread : [];
  const [open, setOpen] = useState(thread.length > 0);
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [seenCount, setSeenCount] = useState(thread.length);
  // Auto-expand when new entries arrive (e.g. a question asked from another device).
  if (thread.length !== seenCount) {
    setSeenCount(thread.length);
    if (thread.length > seenCount) setOpen(true);
  }
  const expanded = open;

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
    <div className="space-y-2">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={`${baseId}-qa`}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-[11px] text-indigo-300 hover:text-indigo-200"
      >
        <MessageSquare className="h-3 w-3" aria-hidden="true" />
        <span>Ask a question</span>
        {thread.length > 0 && (
          <span className="ml-0.5 px-1.5 rounded-full bg-indigo-500/20 text-indigo-200 text-[10px] font-semibold">
            {thread.length}
          </span>
        )}
      </button>

      {expanded && (
        <div id={`${baseId}-qa`} className="space-y-2">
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

      {onAskQuestion && (
        <HitlQaSection
          baseId={baseId}
          item={item}
          idx={idx}
          listKey={listKey}
          onAskQuestion={onAskQuestion}
          daemonOnline={daemonOnline}
        />
      )}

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
                ? 'What should the corrected feedback say? (appended to the evaluation record)'
                : 'Optional note for the AI Trainer log...'
            }
            className="w-full bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-2 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400"
          />
          {needsCorrection && (
            <span className="text-[11px] text-amber-400">
              Add a correction — overrides with no note are logged but not written to the evaluation.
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
              <span>Save correction to Training-Agent</span>
              <span id={`${baseId}-kb-hint`} className="sr-only">
                Saves your correction verbatim to the Training-Agent daily-briefs knowledge base when the brief is approved.
              </span>
            </label>
          )}
        </div>
      )}
    </li>
  );
}

export default function TrainingBriefHitlPanel({
  jobId,
  classroomItems,
  cmItems,
  onChange,
  onAskQuestion,
  daemonOnline,
}: Props) {
  const [open, setOpen] = useState(true);
  const total = classroomItems.length + cmItems.length;
  if (total === 0) return null;
  const reviewed = [...classroomItems, ...cmItems].filter((i) => i.decision).length;
  const regionId = `hitl-panel-${jobId}`;

  const renderList = (listKey: HitlListKey, items: TrainingBriefHitlItem[]) => (
    <ul className="space-y-2">
      {items.map((item, idx) => (
        <HitlItemCard
          key={`${listKey}-${item.evalId}-${idx}`}
          jobId={jobId}
          item={item}
          idx={idx}
          listKey={listKey}
          onAskQuestion={onAskQuestion}
          daemonOnline={daemonOnline}
          onUpdate={(patch) => {
            const next = [...items];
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
          Human-in-the-Loop Review (Class Facilitation &amp; Case Management)
        </span>
        <span className="inline-flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
          {reviewed}/{total} reviewed
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <div id={regionId} className="px-3 pb-3 space-y-4">
          {classroomItems.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Class Facilitation Reviews ({classroomItems.length})
              </h4>
              {renderList('classroomHitlItems', classroomItems)}
            </div>
          )}
          {cmItems.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Case Management Feedback Reviews ({cmItems.length})
              </h4>
              {renderList('cmHitlItems', cmItems)}
            </div>
          )}
          <p className="text-[11px] text-slate-500">
            Decisions are saved when you tap Approve &amp; Save Brief. Overrides with a correction are appended to the
            Turn90 evaluation record; every reviewed item is logged for the AI Trainer.
          </p>
        </div>
      )}
    </section>
  );
}
