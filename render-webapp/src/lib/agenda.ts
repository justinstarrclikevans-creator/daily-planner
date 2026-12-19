// Timed Agenda Generator — shared (client + server) types, session templates, schema validation,
// duration reconciliation, deterministic fallback, and RFC 5545 (.ics) export.
// Keep this file free of `@/` imports and non-erasable TS syntax so `node --experimental-strip-types`
// can run scripts/agenda.test.mjs against it directly.

export type AgendaSessionType = 'fc843_practice' | 'fc843_mentorship' | 'synapse_dojo';

export type AgendaBlock = {
  id: string;
  title: string;
  minutes: number;
  notes: string;
};

export type Agenda = {
  sessionType: AgendaSessionType;
  goal: string;
  totalMinutes: number;
  title: string;
  blocks: AgendaBlock[];
};

type SkeletonBlock = { title: string; weight: number; notes: string; minMinutes: number };

export type AgendaTemplate = {
  id: AgendaSessionType;
  label: string;
  shortLabel: string;
  defaultMinutes: number;
  /** Domain pacing rules injected into the LLM system prompt. */
  rules: string[];
  /** Deterministic skeleton used when the LLM is unavailable or returns unusable output. */
  skeleton: SkeletonBlock[];
};

export const MIN_TOTAL_MINUTES = 10;
export const MAX_TOTAL_MINUTES = 480;
export const MAX_BLOCKS = 16;
const MAX_TITLE_CHARS = 80;
const MAX_NOTES_CHARS = 400;
const MAX_GOAL_CHARS = 600;

// 843 FC public-copy policy (mirrors mac-daemon BANNED_TERMS_RE): never use these words in generated copy.
const FC843_BANNED_TERMS_RE = /\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/gi;

export const AGENDA_TEMPLATES: Record<AgendaSessionType, AgendaTemplate> = {
  fc843_practice: {
    id: 'fc843_practice',
    label: '843 FC Practice',
    shortLabel: 'Practice',
    defaultMinutes: 90,
    rules: [
      '843 FC is a youth/community soccer & futsal club. Plan an on-field practice session.',
      'Always open with a dynamic warm-up (activation, mobility, ball touches) — never static stretching first.',
      'Progress drills from unopposed technical work → small-sided/opposed activities → an expressive game/scrimmage that applies the goal.',
      'Every drill block names the drill, space/setup (e.g. 20x30 yd grid, cones, pinnies), and 1–2 coaching points tied to the goal.',
      'Insert a short water/hydration break roughly every 20–25 minutes of active work (2–5 minutes).',
      'Keep single drill blocks between 8 and 20 minutes so attention and intensity stay high.',
      'Close with a cool-down and a 3–5 minute team huddle (recap, one takeaway, logistics).',
    ],
    skeleton: [
      { title: 'Arrival & dynamic warm-up', weight: 12, minMinutes: 5, notes: 'Activation, mobility, ball-mastery touches.' },
      { title: 'Technical drill (unopposed)', weight: 18, minMinutes: 5, notes: 'Isolate the core skill for the goal; high reps.' },
      { title: 'Water break', weight: 4, minMinutes: 2, notes: 'Hydrate; quick check-in.' },
      { title: 'Opposed / small-sided activity', weight: 22, minMinutes: 5, notes: 'Add pressure and decisions around the goal.' },
      { title: 'Water break', weight: 4, minMinutes: 2, notes: 'Hydrate.' },
      { title: 'Expressive game / scrimmage', weight: 28, minMinutes: 5, notes: 'Conditioned game that rewards the goal behavior.' },
      { title: 'Cool-down & team huddle', weight: 12, minMinutes: 3, notes: 'Recap, one takeaway, logistics.' },
    ],
  },
  fc843_mentorship: {
    id: 'fc843_mentorship',
    label: '843 FC Mentorship',
    shortLabel: 'Mentorship',
    defaultMinutes: 60,
    rules: [
      '843 FC mentorship sessions develop players as people: character, school, goals, and leadership — not drills.',
      'Open with a relational check-in (wins, lows, how school/home is going) before any content.',
      'Review commitments from the previous session before introducing new material.',
      'Core block is a conversation or activity tied to the goal; use open questions, stories, and reflection — not lecturing.',
      'Include a short practical skill or role-play block when the goal allows (e.g. communication, goal setting).',
      'End with one concrete commitment the mentee owns before next session, plus encouragement.',
      'Keep it warm and age-appropriate; no single block longer than 25 minutes.',
    ],
    skeleton: [
      { title: 'Relational check-in', weight: 15, minMinutes: 3, notes: 'Wins, lows, school and home pulse.' },
      { title: 'Review last commitment', weight: 12, minMinutes: 3, notes: 'What happened? What did you learn?' },
      { title: 'Core conversation', weight: 35, minMinutes: 5, notes: 'Open questions and stories tied to the goal.' },
      { title: 'Practice / role-play', weight: 20, minMinutes: 3, notes: 'Rehearse the skill in a real scenario.' },
      { title: 'Commitment & encouragement', weight: 18, minMinutes: 3, notes: 'One concrete action before next session.' },
    ],
  },
  synapse_dojo: {
    id: 'synapse_dojo',
    label: 'SYNAPSE Dojo',
    shortLabel: 'Dojo',
    defaultMinutes: 90,
    rules: [
      'SYNAPSE Dojo is a deliberate-practice / deep-work session grounded in SYNAPSE (CBT-informed training; NAME framework: Necessity, Aptitude, Motive, Enjoyment).',
      'Open with a short anchor: state the session intent and connect it to the NAME framework (why this matters).',
      'Use focused practice rounds (typically 20–30 min, never under 10 or over 45) each with ONE explicit target skill and a measurable rep or output.',
      'Follow each practice round with a short feedback/reflection block (what worked, one adjustment) — this is the deliberate-practice loop.',
      'Insert a 5-minute recovery break after roughly every 50 minutes of focused work.',
      'Close with an integration block: capture insights, note a thought pattern to reframe, and set the next Dojo target.',
    ],
    skeleton: [
      { title: 'Anchor & intent (NAME)', weight: 8, minMinutes: 3, notes: 'State the target; connect to Necessity, Aptitude, Motive, Enjoyment.' },
      { title: 'Practice round 1', weight: 30, minMinutes: 5, notes: 'One explicit target skill; count reps or outputs.' },
      { title: 'Feedback & adjust', weight: 8, minMinutes: 2, notes: 'What worked? One adjustment for the next round.' },
      { title: 'Recovery break', weight: 6, minMinutes: 2, notes: 'Step away; breathe; no screens.' },
      { title: 'Practice round 2', weight: 30, minMinutes: 5, notes: 'Apply the adjustment; raise difficulty slightly.' },
      { title: 'Integration & next target', weight: 18, minMinutes: 3, notes: 'Capture insights, reframe one thought, set next Dojo target.' },
    ],
  },
};

export const AGENDA_SESSION_TYPES = Object.keys(AGENDA_TEMPLATES) as AgendaSessionType[];

export function isAgendaSessionType(v: unknown): v is AgendaSessionType {
  return typeof v === 'string' && v in AGENDA_TEMPLATES;
}

export function clampTotalMinutes(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 60;
  return Math.min(MAX_TOTAL_MINUTES, Math.max(MIN_TOTAL_MINUTES, n));
}

let idCounter = 0;
export function newBlockId(): string {
  idCounter += 1;
  return `blk_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

function cleanText(v: unknown, max: number, sessionType: AgendaSessionType): string {
  let s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (sessionType !== 'synapse_dojo') s = s.replace(FC843_BANNED_TERMS_RE, 'community support').replace(/\s+/g, ' ').trim();
  return s.slice(0, max);
}

// ---------- Prompt ----------

export function buildAgendaPrompt(sessionType: AgendaSessionType, goal: string, totalMinutes: number): string {
  const t = AGENDA_TEMPLATES[sessionType];
  return `You are an expert session designer building a timed agenda for Justin's "${t.label}" session.

Session type rules (follow ALL of them):
${t.rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}

Hard constraints:
- Total session length is EXACTLY ${totalMinutes} minutes. The "minutes" of all blocks MUST sum to exactly ${totalMinutes}.
- Use whole minutes only (integers, minimum 1 per block). Between 3 and ${MAX_BLOCKS} blocks.
- Blocks are sequential with no gaps or overlaps.
- "title": short action label (max ${MAX_TITLE_CHARS} chars). "notes": 1–2 concrete sentences (setup, coaching points, or prompts) — max ${MAX_NOTES_CHARS} chars.
- Never use the words sponsor, sponsors, sponsored, sponsorship, sponsorships, or backline.
- Do not invent specific player names, addresses, or prices.

Session goal:
"""
${goal}
"""

Respond with ONLY valid JSON matching:
{
  "title": "Short agenda title",
  "blocks": [
    { "title": "Block label", "minutes": 10, "notes": "Concrete details" }
  ]
}`;
}

// ---------- Validation & reconciliation ----------

export type AgendaValidation = { ok: true; agenda: Agenda; reconciled: boolean } | { ok: false; error: string };

/**
 * Strictly validate untrusted (LLM or client) agenda JSON, then reconcile block minutes so they sum
 * exactly to `totalMinutes`. Returns ok:false if the shape is unusable (caller should fall back).
 */
export function validateAgenda(
  raw: unknown,
  sessionType: AgendaSessionType,
  goal: string,
  totalMinutes: number
): AgendaValidation {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Response is not an object.' };
  const obj = raw as { title?: unknown; blocks?: unknown };
  if (!Array.isArray(obj.blocks)) return { ok: false, error: 'Missing "blocks" array.' };

  const blocks: AgendaBlock[] = [];
  for (const b of obj.blocks.slice(0, MAX_BLOCKS)) {
    if (!b || typeof b !== 'object') continue;
    const rec = b as { title?: unknown; minutes?: unknown; notes?: unknown };
    const title = cleanText(rec.title, MAX_TITLE_CHARS, sessionType);
    const minutes = Number(rec.minutes);
    if (!title || !Number.isFinite(minutes) || minutes <= 0) continue;
    blocks.push({ id: newBlockId(), title, minutes, notes: cleanText(rec.notes, MAX_NOTES_CHARS, sessionType) });
  }
  if (blocks.length < 2) return { ok: false, error: 'Fewer than 2 valid blocks.' };
  if (blocks.length > totalMinutes) return { ok: false, error: 'More blocks than minutes available.' };

  const before = blocks.map((b) => b.minutes);
  const reconciledBlocks = reconcileMinutes(blocks, totalMinutes);
  const reconciled = reconciledBlocks.some((b, i) => b.minutes !== before[i]);
  const title = cleanText(obj.title, MAX_TITLE_CHARS, sessionType) || `${AGENDA_TEMPLATES[sessionType].label} — ${totalMinutes} min`;

  return {
    ok: true,
    reconciled,
    agenda: { sessionType, goal: goal.slice(0, MAX_GOAL_CHARS), totalMinutes, title, blocks: reconciledBlocks },
  };
}

/**
 * Scale block durations proportionally to hit `total` exactly using integer minutes (largest-remainder
 * method), guaranteeing every block keeps at least 1 minute. Requires blocks.length <= total.
 */
export function reconcileMinutes<T extends { minutes: number }>(blocks: T[], total: number): T[] {
  if (!blocks.length) return blocks;
  const n = blocks.length;
  const sum = blocks.reduce((s, b) => s + Math.max(0, b.minutes), 0);
  const weights = sum > 0 ? blocks.map((b) => Math.max(0, b.minutes) / sum) : blocks.map(() => 1 / n);
  // Reserve 1 minute per block, distribute the rest proportionally.
  const spare = total - n;
  const exact = weights.map((w) => w * spare);
  const floors = exact.map(Math.floor);
  let remainder = spare - floors.reduce((s, v) => s + v, 0);
  const order = exact.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; remainder > 0; k = (k + 1) % n, remainder--) floors[order[k].i] += 1;
  return blocks.map((b, i) => ({ ...b, minutes: floors[i] + 1 }));
}

/** Deterministic, rule-compliant agenda from the template skeleton — used when the LLM fails. */
export function fallbackAgenda(sessionType: AgendaSessionType, goal: string, totalMinutes: number): Agenda {
  const t = AGENDA_TEMPLATES[sessionType];
  // Drop optional (shortest-weight) blocks until every remaining block can meet its minimum.
  let skeleton = [...t.skeleton];
  while (skeleton.length > 2 && skeleton.reduce((s, b) => s + b.minMinutes, 0) > totalMinutes) {
    let dropIdx = 0;
    skeleton.forEach((b, i) => {
      if (b.weight < skeleton[dropIdx].weight) dropIdx = i;
    });
    skeleton = skeleton.filter((_, i) => i !== dropIdx);
  }
  const focus = goal.trim() ? ` Focus: ${cleanText(goal, 120, sessionType)}` : '';
  const blocks = reconcileMinutes(
    skeleton.map((b) => ({ id: newBlockId(), title: b.title, minutes: b.weight, notes: `${b.notes}${focus}`.slice(0, MAX_NOTES_CHARS) })),
    totalMinutes
  );
  return { sessionType, goal: goal.slice(0, MAX_GOAL_CHARS), totalMinutes, title: `${t.label} — ${totalMinutes} min`, blocks };
}

export function sumMinutes(blocks: { minutes: number }[]): number {
  return blocks.reduce((s, b) => s + (Number.isFinite(b.minutes) ? b.minutes : 0), 0);
}

// ---------- Scheduling & .ics export ----------

export type ScheduledBlock = AgendaBlock & { start: Date; end: Date };

/** Lay blocks back-to-back from `start` (an absolute instant). */
export function scheduleBlocks(blocks: AgendaBlock[], start: Date): ScheduledBlock[] {
  let cursor = start.getTime();
  return blocks.map((b) => {
    const s = new Date(cursor);
    cursor += Math.max(0, Math.round(b.minutes)) * 60_000;
    return { ...b, start: s, end: new Date(cursor) };
  });
}

function icsDate(d: Date): string {
  // UTC form (YYYYMMDDTHHMMSSZ) — imports without timezone shift in Apple Calendar, Google Calendar, Outlook.
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Fold content lines to 75 octets (RFC 5545 §3.1) without splitting UTF-8 sequences. */
function foldLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of line) {
    const len = enc.encode(ch).length;
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (curBytes + len > limit) {
      out.push(cur);
      cur = '';
      curBytes = 0;
    }
    cur += ch;
    curBytes += len;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export type IcsMode = 'blocks' | 'single';

/**
 * Build an RFC 5545 VCALENDAR. `mode: 'blocks'` = one VEVENT per agenda block; `'single'` = one event
 * spanning the whole session with the timed agenda in the description.
 */
export function agendaToIcs(agenda: Agenda, start: Date, mode: IcsMode = 'blocks', now: Date = new Date()): string {
  const scheduled = scheduleBlocks(agenda.blocks, start);
  const stamp = icsDate(now);
  const label = AGENDA_TEMPLATES[agenda.sessionType].label;
  const fmt = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const uidBase = `${start.getTime().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  const event = (uid: string, s: Date, e: Date, summary: string, description: string) => [
    'BEGIN:VEVENT',
    `UID:${uid}@daily-planner-agenda`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${icsDate(s)}`,
    `DTEND:${icsDate(e)}`,
    `SUMMARY:${icsEscape(summary)}`,
    `DESCRIPTION:${icsEscape(description)}`,
    `CATEGORIES:${icsEscape(label)}`,
    'TRANSP:OPAQUE',
    'END:VEVENT',
  ];

  const lines: string[] = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Daily Planner//Timed Agenda Generator//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];

  if (mode === 'single' && scheduled.length) {
    const desc = [
      agenda.goal ? `Goal: ${agenda.goal}` : '',
      '',
      ...scheduled.map((b) => `${fmt(b.start)}–${fmt(b.end)} (${b.minutes}m) ${b.title}${b.notes ? ` — ${b.notes}` : ''}`),
    ]
      .filter((l, i) => l || i > 0)
      .join('\n');
    lines.push(...event(`${uidBase}-session`, scheduled[0].start, scheduled[scheduled.length - 1].end, `${label}: ${agenda.title}`, desc));
  } else {
    scheduled.forEach((b, i) => {
      const desc = [b.notes, agenda.goal ? `Session goal: ${agenda.goal}` : '', `Block ${i + 1} of ${scheduled.length} · ${agenda.title}`]
        .filter(Boolean)
        .join('\n\n');
      lines.push(...event(`${uidBase}-${i + 1}`, b.start, b.end, `${label} · ${b.title}`, desc));
    });
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}
