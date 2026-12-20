import { NextRequest, NextResponse } from 'next/server';
import { guardApiMutation, MAX_API_BODY_BYTES } from '@/lib/apiGuard';
import { supabaseFetch } from '@/lib/supabaseServer';
import { stripScores } from '@/lib/hitl-qa';
import type { HitlQaEntry, TrainingBriefHitlItem, TrainingBriefHitlListKey } from '@/lib/supabase';

export const dynamic = 'force-dynamic';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const DAEMON_ONLINE_WINDOW_MS = 180_000;
const MAX_QUESTION_CHARS = 2000;
const LIST_KEYS: TrainingBriefHitlListKey[] = ['classroomHitlItems', 'cmHitlItems'];

type AgentJobRow = { id: string; job_type: string; output_payload: Record<string, unknown> | null };

async function fetchJob(jobId: string): Promise<AgentJobRow | null> {
  const res = await supabaseFetch(`/agent_jobs?id=eq.${encodeURIComponent(jobId)}&select=id,job_type,output_payload&limit=1`);
  if (!res || !res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows[0] ? (rows[0] as AgentJobRow) : null;
}

async function fetchDaemonOnline(): Promise<boolean> {
  const res = await supabaseFetch('/agent_settings?id=eq.default&select=daemon_heartbeat_at&limit=1');
  if (!res || !res.ok) return false;
  const rows = await res.json();
  const ts = new Date(rows?.[0]?.daemon_heartbeat_at || '').getTime();
  return !Number.isNaN(ts) && Date.now() - ts < DAEMON_ONLINE_WINDOW_MS;
}

/**
 * Re-read the latest row, apply `mutate` to the target item's qaThread, and PATCH — so concurrent daemon answers
 * and Justin's HITL decision/note edits written in the meantime are preserved.
 */
async function writeQaThread(
  jobId: string,
  listKey: TrainingBriefHitlListKey,
  itemIdx: number,
  mutate: (thread: HitlQaEntry[]) => HitlQaEntry[]
): Promise<{ job: AgentJobRow | null } | { error: string; status: number }> {
  const latest = await fetchJob(jobId);
  if (!latest) return { error: 'Job not found.', status: 404 };
  const payload = latest.output_payload || {};
  const items = Array.isArray(payload[listKey]) ? [...(payload[listKey] as TrainingBriefHitlItem[])] : [];
  const item = items[itemIdx];
  if (!item) return { error: 'Review item no longer exists.', status: 409 };
  items[itemIdx] = { ...item, qaThread: mutate(Array.isArray(item.qaThread) ? item.qaThread : []) };

  const res = await supabaseFetch(`/agent_jobs?id=eq.${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ output_payload: { ...payload, [listKey]: items }, updated_at: new Date().toISOString() }),
  });
  if (!res || !res.ok) {
    return { error: res ? await res.text() : 'Supabase unreachable', status: res?.status || 502 };
  }
  const updated = await res.json();
  return { job: Array.isArray(updated) ? updated[0] : null };
}

function buildFallbackPrompt(
  listKey: TrainingBriefHitlListKey,
  item: TrainingBriefHitlItem,
  question: string,
  entryId: string,
  reason: 'daemon_offline' | 'quick_summary'
): string {
  const isClassroom = listKey === 'classroomHitlItems';
  const fullDay = (item.evalIds?.length ?? 0) > 1;
  const scrub = (t?: string) => (isClassroom ? stripScores(t) : String(t || '').trim());
  const blocks: [string, string][] = isClassroom
    ? [
        ['AI evaluation summary', scrub(item.summary)],
        ['AI coaching feedback', scrub(item.coachingFeedback)],
      ]
    : [
        ['AI evaluation summary', scrub(item.summary)],
        ['AI feedback', scrub(item.feedback)],
        ['Next-session recommendations', scrub(item.nextSessionRecommendations)],
      ];
  const feedback = blocks
    .filter(([, v]) => v)
    .map(([label, v]) => `### ${label}\n${v.slice(0, 8000)}`)
    .join('\n\n');
  const prior = (item.qaThread || [])
    .filter((q) => q && q.id !== entryId && q.status === 'answered' && q.answer)
    .slice(-4)
    .map((q) => `Q: ${q.question}\nA: ${scrub(q.answer)}`)
    .join('\n\n');
  const why =
    reason === 'daemon_offline'
      ? 'the Mac daemon is offline, so the full session transcript could not be read'
      : 'Justin requested a quick summary-only answer instead of waiting for the full transcript';

  const rules = [
    `The full session transcript is NOT available (${why}). Begin your answer with one short sentence saying the answer is based on the stored AI summary/feedback only, not the full transcript.`,
    'Answer ONLY from the stored evaluation summary and feedback below. Do not use outside knowledge or guess.',
    'Only quote [MM:SS] lines if they appear verbatim in the stored feedback below — copy them character-for-character. Never invent quotes or timestamps.',
    'If the stored feedback does not contain the answer, say so clearly and note that the full transcript (Mac daemon online) would be needed.',
    isClassroom
      ? 'ZERO numeric scores: never mention points, ratings, "/5", "/10", "/100", percentages, rubric numbers, or any numeric score — describe performance qualitatively only.'
      : '',
    fullDay
      ? 'This is a full-day combined evaluation: preserve the (AM) / (PM) label that follows any quoted [MM:SS] timestamp, e.g. [08:21] (AM) "…".'
      : '',
    'Zero example leakage: never pull examples, scripts, or wording from manuals, playbooks, curricula, or reference documents.',
    'Tone: concise and direct, written for a supervisor. 2–6 sentences or a few short bullets. No preamble.',
  ].filter(Boolean);

  const person = isClassroom ? `Facilitator: ${item.facilitator || 'Unknown'}` : `Case manager: ${item.caseManager || 'Unknown'}`;
  return `You are the Turn90 SYNAPSE training assistant answering a supervisor's clarifying question about one ${
    isClassroom ? 'class facilitation' : 'case management'
  } session's AI coaching feedback.

RULES:
${rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}

## Session
${person}
Location: ${item.location || 'Unknown'}
Session title: ${item.sessionTitle || 'Unknown'}
Date: ${item.sessionDate || 'Unknown'}${
    fullDay ? `\nFull-day combined evaluation (${item.evalIds!.length} classes — AM & PM)` : ''
  }${!isClassroom && item.sessionType ? `\nSession type: ${item.sessionType}` : ''}

## Stored evaluation feedback
${feedback || '(none recorded)'}
${prior ? `\n## Earlier Q&A on this session\n${prior}\n` : ''}
## Supervisor question
${question}

Answer:`;
}

async function callGemini(prompt: string): Promise<string> {
  if (!GEMINI_API_KEY) throw new Error('Missing GEMINI_API_KEY on the server.');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } }),
        signal: controller.signal,
      }
    );
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const json = await res.json();
    const parts: { text?: string }[] = json?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini returned an empty response.');
    return text;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function POST(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const jobId = String(body.jobId || '').trim();
    const listKey = String(body.listKey || '') as TrainingBriefHitlListKey;
    const itemIdx = Number(body.itemIdx);
    const fallbackOnly = body.fallbackOnly === true;
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    const question = String(body.question || '').trim().slice(0, MAX_QUESTION_CHARS);
    const isRetry = Boolean(entryId) && fallbackOnly;

    if (!jobId) return NextResponse.json({ ok: false, error: 'jobId is required.' }, { status: 400 });
    if (!LIST_KEYS.includes(listKey)) {
      return NextResponse.json({ ok: false, error: 'listKey must be classroomHitlItems or cmHitlItems.' }, { status: 400 });
    }
    if (!Number.isInteger(itemIdx) || itemIdx < 0) {
      return NextResponse.json({ ok: false, error: 'itemIdx must be a non-negative integer.' }, { status: 400 });
    }
    if (!question && !isRetry) return NextResponse.json({ ok: false, error: 'Question is required.' }, { status: 400 });

    const [job, daemonOnline] = await Promise.all([fetchJob(jobId), fetchDaemonOnline()]);
    if (!job) return NextResponse.json({ ok: false, error: 'Job not found.' }, { status: 404 });
    if (job.job_type !== 'training_brief') {
      return NextResponse.json({ ok: false, error: 'Q&A is only available on training briefs.' }, { status: 400 });
    }
    const item = (job.output_payload?.[listKey] as TrainingBriefHitlItem[] | undefined)?.[itemIdx];
    if (!item) return NextResponse.json({ ok: false, error: 'Review item not found.' }, { status: 404 });

    const nowIso = new Date().toISOString();
    let entry: HitlQaEntry;
    if (isRetry) {
      const existing = (item.qaThread || []).find((q) => q?.id === entryId);
      if (!existing) return NextResponse.json({ ok: false, error: 'Question not found.' }, { status: 404 });
      if (existing.status === 'answered') {
        // The daemon already answered from the full transcript — keep that richer answer.
        return NextResponse.json({ ok: true, entry: existing, mode: 'already_answered', job });
      }
      entry = existing;
    } else {
      entry = { id: crypto.randomUUID(), question, status: 'pending', askedAt: nowIso };
    }

    // Primary path: queue for mac-daemon (full transcript).
    if (daemonOnline && !fallbackOnly) {
      const result = await writeQaThread(jobId, listKey, itemIdx, (thread) => [...thread, entry]);
      if ('error' in result) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
      return NextResponse.json({ ok: true, entry, mode: 'daemon_queued', job: result.job });
    }

    // Fallback path: answer now on Render from the stored summary/feedback.
    const reason = fallbackOnly ? 'quick_summary' : 'daemon_offline';
    let answered: HitlQaEntry;
    try {
      let answer = await callGemini(buildFallbackPrompt(listKey, item, entry.question, entry.id, reason));
      if (listKey === 'classroomHitlItems') answer = stripScores(answer);
      if (!answer) throw new Error('Answer was empty after removing numeric scores.');
      answered = {
        ...entry,
        status: 'answered',
        answer,
        source: 'brief_summary_fallback',
        answeredAt: new Date().toISOString(),
        error: undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      answered = { ...entry, status: 'error', error: message, answeredAt: new Date().toISOString() };
    }

    const result = await writeQaThread(jobId, listKey, itemIdx, (thread) => {
      const pos = thread.findIndex((q) => q?.id === answered.id);
      if (pos === -1) return [...thread, answered];
      // The daemon may have answered from the full transcript while Gemini was running — keep that answer.
      if (thread[pos].status === 'answered') {
        answered = thread[pos];
        return thread;
      }
      const next = [...thread];
      next[pos] = answered;
      return next;
    });
    if ('error' in result) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    return NextResponse.json({ ok: answered.status !== 'error', entry: answered, mode: 'summary_fallback', job: result.job });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
