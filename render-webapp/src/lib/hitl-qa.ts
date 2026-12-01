import type { HitlQaEntry, TrainingBriefHitlItem, TrainingBriefHitlListKey } from './supabase';

export const HITL_LIST_KEYS: readonly TrainingBriefHitlListKey[] = ['classroomHitlItems', 'cmHitlItems'];

/**
 * TS port of mac-daemon/training-brief.js `stripScores` — removes numeric score lines and "x/5", "x/10", "x/100"
 * fragments. Classroom answers are always passed through this (Turn90: zero numeric classroom scores).
 */
export function stripScores(text: string | null | undefined): string {
  return String(text || '')
    .split('\n')
    .filter((line) => !/\bscore\b[^\n]*\d/i.test(line) && !/\b\d{1,3}\s*\/\s*100\b/.test(line))
    .join('\n')
    .replace(/\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5)\b/g, '')
    .trim();
}

const rank = (qa: HitlQaEntry) => (qa.status === 'pending' ? 0 : 1);

/** Pick the more complete copy of one entry: answered/error beats pending; otherwise the later answer wins. */
function pickEntry(a: HitlQaEntry, b: HitlQaEntry): HitlQaEntry {
  if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b;
  return String(b.answeredAt || '') > String(a.answeredAt || '') ? b : a;
}

/** Union two qaThreads by id (never drops an entry), ordered by askedAt. */
export function mergeQaThread(local?: HitlQaEntry[], server?: HitlQaEntry[]): HitlQaEntry[] {
  const byId = new Map<string, HitlQaEntry>();
  for (const qa of [...(Array.isArray(local) ? local : []), ...(Array.isArray(server) ? server : [])]) {
    if (!qa || !qa.id) continue;
    const prev = byId.get(qa.id);
    byId.set(qa.id, prev ? pickEntry(prev, qa) : qa);
  }
  return [...byId.values()].sort((x, y) => String(x.askedAt || '').localeCompare(String(y.askedAt || '')));
}

function sameThread(a?: HitlQaEntry[], b?: HitlQaEntry[]): boolean {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  return x.length === y.length && x.every((qa, i) => qa === y[i]);
}

/**
 * Merge `source` qaThreads into `target` HITL items (matched by index + evalId), leaving every other field of
 * `target` untouched (so unsaved decisions/notes survive). Returns `target` itself when nothing changed.
 */
export function mergePayloadQaThreads<T extends Record<string, unknown>>(target: T, source: Record<string, unknown> | null | undefined): T {
  if (!target || !source) return target;
  let changed = false;
  const next: Record<string, unknown> = { ...target };
  for (const key of HITL_LIST_KEYS) {
    const tItems = Array.isArray(target[key]) ? (target[key] as TrainingBriefHitlItem[]) : null;
    const sItems = Array.isArray(source[key]) ? (source[key] as TrainingBriefHitlItem[]) : null;
    if (!tItems || !sItems) continue;
    let listChanged = false;
    const merged = tItems.map((item, idx) => {
      const src = sItems[idx];
      if (!item || !src || src.evalId !== item.evalId || !Array.isArray(src.qaThread)) return item;
      const thread = mergeQaThread(item.qaThread, src.qaThread);
      if (sameThread(thread, item.qaThread)) return item;
      listChanged = true;
      return { ...item, qaThread: thread };
    });
    if (listChanged) {
      next[key] = merged;
      changed = true;
    }
  }
  return (changed ? next : target) as T;
}

export function hasPendingQa(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  return HITL_LIST_KEYS.some(
    (key) =>
      Array.isArray(payload[key]) &&
      (payload[key] as TrainingBriefHitlItem[]).some((item) => item?.qaThread?.some((qa) => qa?.status === 'pending'))
  );
}

/** Client-side optimistic entries use a `tmp-` id until /api/agents/hitl-ask returns — never persist them. */
export function stripTempQaEntries<T extends Record<string, unknown>>(payload: T): T {
  if (!payload) return payload;
  const next: Record<string, unknown> = { ...payload };
  for (const key of HITL_LIST_KEYS) {
    if (!Array.isArray(payload[key])) continue;
    next[key] = (payload[key] as TrainingBriefHitlItem[]).map((item) =>
      Array.isArray(item?.qaThread) && item.qaThread.some((qa) => String(qa?.id || '').startsWith('tmp-'))
        ? { ...item, qaThread: item.qaThread.filter((qa) => !String(qa?.id || '').startsWith('tmp-')) }
        : item
    );
  }
  return next as T;
}
