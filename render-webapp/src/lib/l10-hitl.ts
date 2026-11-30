// Structured L10 HITL items — mirrors buildL10HitlItems() in mac-daemon/l10-brief.js.
// Used as a graceful fallback for older l10_brief jobs that lack output_payload.l10HitlItems.
import { L10HitlDecision, L10HitlItems, L10HitlListKey } from './supabase';

export const L10_DEFAULT_DECISIONS: { [K in L10HitlListKey]: L10HitlDecision[K] } = {
  idsIssues: 'keep',
  suggestedTodos: 'add_todo',
  openLoops: 'keep_open',
  rocksHeadlines: 'acknowledge',
};

const VALID: { [K in L10HitlListKey]: readonly L10HitlDecision[K][] } = {
  idsIssues: ['keep', 'defer', 'drop'],
  suggestedTodos: ['add_todo', 'stage_outreach', 'skip'],
  openLoops: ['stage_checkin', 'resolved', 'keep_open'],
  rocksHeadlines: ['acknowledge', 'add_correction'],
};

const BULLET_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;

const cleanItemText = (text: string) =>
  String(text || '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();

const stripMd = (text: string) => String(text || '').replace(/\*\*|__|`/g, '').trim();

type Section = { heading: string; lines: string[] };

function splitSections(markdown: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  for (const line of String(markdown || '').split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*#*\s*$/);
    if (h && !line.startsWith('###')) {
      current = { heading: h[1].trim(), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return sections;
}

const findSection = (sections: Section[], re: RegExp) => sections.find((s) => re.test(s.heading)) || null;

function topLevelBullets(lines: string[] | undefined): string[] {
  const out: string[] = [];
  let baseIndent: number | null = null;
  for (const line of lines || []) {
    const m = line.match(BULLET_RE);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    const text = cleanItemText(m[2]);
    if (!text) continue;
    if (baseIndent === null || indent <= baseIndent) {
      baseIndent = baseIndent === null ? indent : Math.min(baseIndent, indent);
      out.push(text);
    } else if (out.length) {
      out[out.length - 1] = `${out[out.length - 1]} — ${text}`;
    }
  }
  return out;
}

function parseOpenLoops(lines: string[] | undefined): { person: string; text: string }[] {
  const loops: { person: string; text: string }[] = [];
  let headingPerson = '';
  let bulletPerson = '';
  let baseIndent: number | null = null;
  for (const line of lines || []) {
    const sub = line.match(/^#{3,6}\s+(.+?)\s*$/);
    if (sub) {
      headingPerson = stripMd(sub[1]).replace(/^#/, '').replace(/:$/, '').trim();
      bulletPerson = '';
      baseIndent = null;
      continue;
    }
    const m = line.match(BULLET_RE);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, '    ').length;
    if (baseIndent === null) baseIndent = indent;
    const raw = cleanItemText(m[2]);
    if (!raw) continue;
    const labeled = raw.match(/^(?:\*\*|__)?#?([A-Za-z][A-Za-z .'/-]{0,40}?)(?::\s*(?:\*\*|__)|(?:\*\*|__)\s*:|:)\s*(.*)$/);
    if (indent <= baseIndent && labeled) {
      const person = labeled[1].trim();
      const rest = stripMd(labeled[2]);
      if (rest) {
        loops.push({ person, text: rest });
        bulletPerson = '';
      } else {
        bulletPerson = person;
      }
      continue;
    }
    if (indent > baseIndent && bulletPerson) {
      loops.push({ person: bulletPerson, text: stripMd(raw) });
      continue;
    }
    if (indent > baseIndent && loops.length) {
      const last = loops[loops.length - 1];
      last.text = `${last.text} — ${stripMd(raw)}`;
      continue;
    }
    loops.push({ person: headingPerson || bulletPerson || '', text: stripMd(raw) });
  }
  return loops.filter((l) => l.text);
}

/** Parse an L10 brief's markdown into structured HITL items with default decisions. */
export function parseL10HitlItemsFromMarkdown(markdown: string, l10Type: string = 'program'): L10HitlItems {
  const sections = splitSections(markdown);
  const ids = findSection(sections, /\bIDS\b|Issues to/i);
  const todosSection = findSection(sections, /To-?Dos?|Headlines/i);
  const loops = findSection(sections, /Open Loops/i);
  const rocks =
    l10Type === 'leadership'
      ? findSection(sections, /Rocks/i)
      : findSection(sections, /Rocks/i) || findSection(sections, /Scorecard/i);

  const suggested: string[] = [];
  const headlines: string[] = [];
  for (const raw of topLevelBullets(todosSection?.lines)) {
    const plain = stripMd(raw);
    const headline = plain.match(/^Headline\s*[:\-—]\s*(.*)$/i);
    if (headline) {
      headlines.push(headline[1].trim() || plain);
      continue;
    }
    const todo = plain.match(/^To-?Do\s*[:\-—]\s*(.*)$/i);
    suggested.push(todo ? todo[1].trim() || plain : plain);
  }
  const rockLines = rocks && rocks !== todosSection ? topLevelBullets(rocks.lines).map(stripMd) : [];

  return {
    idsIssues: topLevelBullets(ids?.lines)
      .map(stripMd)
      .filter(Boolean)
      .map((text, i) => ({ id: `ids-${i + 1}`, text, decision: 'keep', note: '' })),
    suggestedTodos: suggested
      .filter(Boolean)
      .map((text, i) => ({ id: `todo-${i + 1}`, text, decision: 'add_todo', note: '' })),
    openLoops: parseOpenLoops(loops?.lines).map((l, i) => ({
      id: `loop-${i + 1}`,
      person: l.person,
      text: l.text,
      decision: 'keep_open',
      note: '',
    })),
    rocksHeadlines: [...rockLines, ...headlines]
      .filter(Boolean)
      .map((text, i) => ({ id: `rock-${i + 1}`, text, decision: 'acknowledge', note: '' })),
  };
}

/** Normalize whatever is stored on the job (or fall back to parsing the markdown). */
export function getL10HitlItems(payload: Record<string, any> | undefined, markdown: string): L10HitlItems {
  const raw = payload?.l10HitlItems;
  if (!raw || typeof raw !== 'object') {
    return parseL10HitlItemsFromMarkdown(markdown, payload?.l10Type);
  }
  const normalize = <K extends L10HitlListKey>(key: K) =>
    (Array.isArray(raw[key]) ? raw[key] : [])
      .filter((i: any) => i && String(i.text || '').trim())
      .map((i: any, idx: number) => ({
        ...i,
        id: String(i.id || `${key}-${idx + 1}`),
        text: String(i.text),
        note: String(i.note || ''),
        decision: (VALID[key] as readonly string[]).includes(i.decision) ? i.decision : L10_DEFAULT_DECISIONS[key],
        ...(key === 'openLoops' ? { person: String(i.person || '') } : {}),
      }));
  return {
    idsIssues: normalize('idsIssues'),
    suggestedTodos: normalize('suggestedTodos'),
    openLoops: normalize('openLoops'),
    rocksHeadlines: normalize('rocksHeadlines'),
  } as L10HitlItems;
}
