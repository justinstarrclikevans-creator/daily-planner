'use client';

import React, { useState } from 'react';
import { ChevronDown, ChevronRight, ClipboardList } from 'lucide-react';
import { L10HitlItem, L10HitlItems, L10HitlListKey } from '@/lib/supabase';

type Props = {
  jobId: string;
  items: L10HitlItems;
  onChange: (next: L10HitlItems) => void;
  /** Archived / executed briefs render read-only. */
  readOnly?: boolean;
};

type DecisionOption = { value: string; label: string; active: string };

const SECTIONS: { key: L10HitlListKey; title: string; options: DecisionOption[]; notePlaceholder: string }[] = [
  {
    key: 'idsIssues',
    title: 'Issues to Discuss (IDS)',
    options: [
      { value: 'keep', label: 'Discuss This Week', active: 'bg-emerald-600 border-emerald-500 text-white' },
      { value: 'defer', label: 'Save for Next Week', active: 'bg-amber-600 border-amber-500 text-white' },
      { value: 'drop', label: 'Remove (Not Needed)', active: 'bg-rose-600 border-rose-500 text-white' },
    ],
    notePlaceholder: 'Optional note for the discussion...',
  },
  {
    key: 'suggestedTodos',
    title: 'Suggested Tasks',
    options: [
      { value: 'add_todo', label: 'Add to My Tasks', active: 'bg-emerald-600 border-emerald-500 text-white' },
      { value: 'stage_outreach', label: "Create Slack Draft (Won't Send Yet)", active: 'bg-fuchsia-600 border-fuchsia-500 text-white' },
      { value: 'skip', label: "Don't Add", active: 'bg-slate-600 border-slate-500 text-white' },
    ],
    notePlaceholder: 'Optional note (used word-for-word as the Slack draft message)...',
  },
  {
    key: 'openLoops',
    title: 'Follow-Ups by Person',
    options: [
      { value: 'stage_checkin', label: 'Create Slack Check-In Draft', active: 'bg-fuchsia-600 border-fuchsia-500 text-white' },
      { value: 'resolved', label: 'Already Handled', active: 'bg-emerald-600 border-emerald-500 text-white' },
      { value: 'keep_open', label: 'Check Again Next Week', active: 'bg-amber-600 border-amber-500 text-white' },
    ],
    notePlaceholder: 'Optional note (used word-for-word as the check-in message)...',
  },
  {
    key: 'rocksHeadlines',
    title: 'Goals & Updates',
    options: [
      { value: 'acknowledge', label: 'Looks Right', active: 'bg-emerald-600 border-emerald-500 text-white' },
      { value: 'add_correction', label: 'Add Correction Note', active: 'bg-amber-600 border-amber-500 text-white' },
    ],
    notePlaceholder: 'Correction (what is actually true)...',
  },
];

function L10ItemRow({
  jobId,
  sectionKey,
  item,
  idx,
  options,
  notePlaceholder,
  readOnly,
  onUpdate,
}: {
  jobId: string;
  sectionKey: L10HitlListKey;
  item: L10HitlItem;
  idx: number;
  options: DecisionOption[];
  notePlaceholder: string;
  readOnly?: boolean;
  onUpdate: (patch: Partial<L10HitlItem>) => void;
}) {
  const baseId = `l10-${jobId}-${sectionKey}-${idx}`;
  const needsNote = item.decision === 'add_correction' && !item.note.trim();
  const [noteOpen, setNoteOpen] = useState(Boolean(item.note));
  const showNote = noteOpen || item.decision === 'add_correction';

  return (
    <li className="rounded-lg bg-[#1B1E26] border border-white/[0.06] p-3 space-y-2">
      <p id={`${baseId}-text`} className="text-xs text-slate-200">
        {item.person && <span className="font-semibold text-fuchsia-300 mr-1">{item.person}:</span>}
        {item.text}
      </p>
      <div role="group" aria-labelledby={`${baseId}-text`} className="flex flex-wrap items-center gap-1.5">
        {options.map((o) => {
          const active = item.decision === o.value;
          return (
            <button
              key={o.value}
              type="button"
              aria-pressed={active}
              disabled={readOnly}
              onClick={() => {
                onUpdate({ decision: o.value as L10HitlItem['decision'] });
                if (o.value === 'add_correction') setNoteOpen(true);
              }}
              className={`inline-flex items-center min-h-[30px] px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors disabled:cursor-default ${
                active ? o.active : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.09] disabled:hover:bg-white/[0.04]'
              }`}
            >
              {o.label}
            </button>
          );
        })}
        {!showNote && !readOnly && (
          <button
            type="button"
            onClick={() => setNoteOpen(true)}
            className="min-h-[30px] px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200"
          >
            + Add note
          </button>
        )}
      </div>
      {(showNote || (readOnly && item.note)) && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${baseId}-note`} className="sr-only">
            Note for: {item.text}
          </label>
          <input
            id={`${baseId}-note`}
            type="text"
            value={item.note}
            readOnly={readOnly}
            aria-invalid={needsNote}
            onChange={(e) => onUpdate({ note: e.target.value })}
            placeholder={notePlaceholder}
            className="w-full bg-[#111318] border border-white/[0.08] rounded-lg px-3 py-1.5 text-base sm:text-xs text-white focus:outline-none focus:border-amber-400"
          />
          {needsNote && !readOnly && <span className="text-[11px] text-amber-400">Add the correction before approving.</span>}
        </div>
      )}
    </li>
  );
}

export default function L10BriefHitlPanel({ jobId, items, onChange, readOnly }: Props) {
  const [open, setOpen] = useState(true);
  const total = SECTIONS.reduce((n, s) => n + items[s.key].length, 0);
  if (total === 0) return null;
  const regionId = `l10-hitl-panel-${jobId}`;
  const todoCount = items.suggestedTodos.filter((i) => i.decision === 'add_todo').length;
  const stagedCount =
    items.suggestedTodos.filter((i) => i.decision === 'stage_outreach').length +
    items.openLoops.filter((i) => i.decision === 'stage_checkin').length;

  return (
    <section className="rounded-xl bg-[#111318] border border-amber-500/20">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left"
      >
        <span className="inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
          <ClipboardList className="h-3.5 w-3.5 text-amber-400" />
          Your Decisions for This Meeting
        </span>
        <span className="inline-flex items-center gap-2 text-[11px] text-slate-400 shrink-0">
          {todoCount} task{todoCount === 1 ? '' : 's'} · {stagedCount} Slack draft{stagedCount === 1 ? '' : 's'}
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {open && (
        <div id={regionId} className="px-3 pb-3 space-y-4">
          {SECTIONS.filter((s) => items[s.key].length > 0).map((section) => (
            <div key={section.key} className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                {section.title} ({items[section.key].length})
              </h4>
              <ul className="space-y-2">
                {(items[section.key] as L10HitlItem[]).map((item, idx) => (
                  <L10ItemRow
                    key={`${section.key}-${item.id}`}
                    jobId={jobId}
                    sectionKey={section.key}
                    item={item}
                    idx={idx}
                    options={section.options}
                    notePlaceholder={section.notePlaceholder}
                    readOnly={readOnly}
                    onUpdate={(patch) => {
                      const list = [...(items[section.key] as L10HitlItem[])];
                      list[idx] = { ...item, ...patch };
                      onChange({ ...items, [section.key]: list } as L10HitlItems);
                    }}
                  />
                ))}
              </ul>
            </div>
          ))}
          {!readOnly && (
            <p className="text-[11px] text-slate-500">
              Your choices save as you go and take effect when you tap Approve &amp; Save Brief. &ldquo;Add to My Tasks&rdquo;
              adds tasks to your list (and Reminders). Slack drafts show up as separate cards for you to review — nothing is
              sent automatically.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
