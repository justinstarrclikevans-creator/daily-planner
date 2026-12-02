/**
 * HITL Clarification Q&A — answers Justin's "Ask a question" entries on Classroom / Case Management
 * HITL review cards (agent_jobs.output_payload[listKey][itemIdx].qaThread) using the FULL session
 * transcript from Turn90's SQLite database.
 *
 * Turn90 non-negotiables enforced here:
 *  - WAL-safe reads: Python sqlite3 with timeout=5.0 (never `sqlite3 -readonly` / immutable=1), parameterized SQL.
 *  - Classroom: ZERO numeric scores — score columns are never selected, feedback + answer pass through stripScores.
 *  - Answers grounded in verbatim [MM:SS] transcript quotes; say so plainly when the transcript lacks the answer.
 */
const fs = require('fs');
const { execFileSync } = require('child_process');

const { supabase } = require('./supabase');
const { callGeminiWithRetry } = require('./gemini-helper');
const { stripScores } = require('./training-brief');
const { coachingRulesPromptBlock } = require('./coaching-rules');

const TURN90_SQLITE_DB_PATH = '/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/app_database.sqlite';
const MAX_TRANSCRIPT_CHARS = 120000;
const MAX_FEEDBACK_CHARS = 8000;
const SCAN_LIMIT = 25;
// Spec lists needs_approval + completed; approved briefs actually land in 'executed' (Briefs → Archived),
// and the HITL panel renders there too, so scan those as well.
const SCANNED_STATUSES = ['needs_approval', 'completed', 'approved', 'executed'];

const LISTS = {
  classroomHitlItems: {
    kind: 'classroom',
    table: 'class_facilitation_evaluations',
    // Deliberately excludes every numeric score column (total_score, *_score, scores_json).
    columns: [
      'id',
      'location',
      'session_title',
      'facilitator_name',
      'class_date',
      'created_at',
      'class_headcount',
      'detected_session_type',
      'summary_markdown',
      'coaching_feedback',
      'transcript_text',
    ],
  },
  cmHitlItems: {
    kind: 'case_management',
    table: 'case_management_evaluations',
    columns: [
      'id',
      'location',
      'session_title',
      'cm_name',
      'session_type',
      'created_at',
      'summary_markdown',
      'feedback',
      'next_session_recommendations',
      'referrals_detected',
      'apricot_notes',
      'transcript_text',
      'participant_name',
      'program',
    ],
  },
};

const inFlightQaIds = new Set();
let isDrainingQa = false;
let drainRequested = false;

function clip(str, max) {
  const s = String(str || '').trim();
  return s.length > max ? `${s.slice(0, max)}… [truncated]` : s;
}

/** Clip a transcript at a line boundary so no [MM:SS] line is cut mid-quote. */
function clipTranscript(text) {
  const s = String(text || '').trim();
  if (s.length <= MAX_TRANSCRIPT_CHARS) return { text: s, truncated: false };
  const cut = s.lastIndexOf('\n', MAX_TRANSCRIPT_CHARS);
  return { text: s.slice(0, cut > 0 ? cut : MAX_TRANSCRIPT_CHARS), truncated: true };
}

/**
 * WAL-safe single-row read. SQL is built only from the fixed LISTS whitelist; evalId is bound as a parameter.
 * Returns the row object, or null when the DB / row is missing.
 */
function fetchEvaluationRow(listKey, evalId) {
  const spec = LISTS[listKey];
  if (!spec) throw new Error(`Unknown HITL list ${listKey}`);
  const id = Number(evalId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid evalId ${evalId}`);
  if (!fs.existsSync(TURN90_SQLITE_DB_PATH)) return null;

  const sql = `SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE id = ? LIMIT 1`;
  const py = [
    'import sqlite3, json, sys',
    'conn = sqlite3.connect(sys.argv[1], timeout=5.0)',
    'conn.row_factory = sqlite3.Row',
    'eval_id = int(sys.argv[3])',
    'row = conn.execute(sys.argv[2], (eval_id,)).fetchone()',
    'conn.close()',
    'print(json.dumps(dict(row) if row else None))',
  ].join('\n');
  const out = execFileSync('python3', ['-I', '-c', py, TURN90_SQLITE_DB_PATH, sql, String(id)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30000,
  });
  const trimmed = (out || '').trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

function priorTurns(qaThread, currentId) {
  return (Array.isArray(qaThread) ? qaThread : [])
    .filter((q) => q && q.id !== currentId && q.status === 'answered' && q.answer)
    .slice(-4);
}

function buildPrompt({ listKey, item, row, qa, transcript, transcriptTruncated }) {
  const isClassroom = listKey === 'classroomHitlItems';
  const scrub = (t) => (isClassroom ? stripScores(t) : String(t || ''));

  const meta = isClassroom
    ? [
        `Session type: Class facilitation`,
        `Facilitator: ${row?.facilitator_name || item.facilitator || 'Unknown'}`,
        `Location: ${row?.location || item.location || 'Unknown'}`,
        `Session title: ${row?.session_title || item.sessionTitle || 'Unknown'}`,
        `Class date: ${row?.class_date || item.sessionDate || 'Unknown'}`,
        row?.class_headcount != null ? `Headcount: ${row.class_headcount}` : '',
        row?.detected_session_type ? `Detected session type: ${row.detected_session_type}` : '',
      ]
    : [
        `Session type: Case management${row?.session_type || item.sessionType ? ` (${row?.session_type || item.sessionType})` : ''}`,
        `Case manager: ${row?.cm_name || item.caseManager || 'Unknown'}`,
        row?.participant_name ? `Participant: ${row.participant_name}` : '',
        row?.program ? `Program: ${row.program}` : '',
        `Location: ${row?.location || item.location || 'Unknown'}`,
        `Session title: ${row?.session_title || item.sessionTitle || 'Unknown'}`,
        `Date: ${row?.created_at || item.sessionDate || 'Unknown'}`,
      ];

  const feedbackBlocks = isClassroom
    ? [
        ['AI evaluation summary', scrub(row?.summary_markdown || item.summary)],
        ['AI coaching feedback', scrub(row?.coaching_feedback || item.coachingFeedback)],
      ]
    : [
        ['AI evaluation summary', row?.summary_markdown || item.summary],
        ['AI feedback', row?.feedback || item.feedback],
        ['Next-session recommendations', row?.next_session_recommendations || item.nextSessionRecommendations],
        ['Referrals detected', row?.referrals_detected],
        ['Apricot notes', row?.apricot_notes],
      ];

  const feedbackText = feedbackBlocks
    .filter(([, v]) => String(v || '').trim())
    .map(([label, v]) => `### ${label}\n${clip(v, MAX_FEEDBACK_CHARS)}`)
    .join('\n\n');

  const prior = priorTurns(item.qaThread, qa.id)
    .map((q) => `Q: ${q.question}\nA: ${scrub(q.answer)}`)
    .join('\n\n');

  const rules = [
    'Answer ONLY from the stored transcript and evaluation feedback for this one session below. Do not use outside knowledge.',
    'Whenever the transcript contains evidence, cite exact verbatim quotes (6–35 words each) copied character-for-character from the transcript, prefixed with their [MM:SS] timestamp, e.g. [12:04] Facilitator: "…". Never paraphrase inside quotation marks and never invent timestamps.',
    transcript
      ? 'If the transcript does not contain the answer, say so clearly (e.g. "The transcript does not show …") rather than guessing.'
      : 'The full transcript is NOT available for this session. State that clearly up front, answer only from the stored feedback, and do not fabricate quotes or timestamps.',
    isClassroom
      ? 'ZERO numeric scores: never mention points, ratings, "/5", "/10", "/100", percentages, rubric numbers, or any numeric score — describe performance qualitatively only.'
      : '',
    'Zero example leakage: never pull examples, scripts, or wording from manuals, playbooks, curricula, or reference documents — only what was actually said in this session.',
    'Tone: concise and direct, written for a supervisor. 2–6 sentences or a few short bullets. No preamble.',
  ].filter(Boolean);

  return `You are the Turn90 SYNAPSE training assistant answering a supervisor's clarifying question about one recorded ${
    isClassroom ? 'class facilitation' : 'case management'
  } session and its AI coaching feedback.

RULES:
${rules.map((r, i) => `${i + 1}. ${r}`).join('\n')}
${coachingRulesPromptBlock()}

## Session
${meta.filter(Boolean).join('\n')}

## Stored evaluation feedback
${feedbackText || '(none recorded)'}
${prior ? `\n## Earlier Q&A on this session (for follow-up context)\n${prior}\n` : ''}
## Full session transcript${transcriptTruncated ? ' (clipped — later portion of the session omitted; say so if the answer may be in the omitted part)' : ''}
${transcript || '(transcript unavailable)'}

## Supervisor question
${qa.question}

Answer:`;
}

async function answerQuestion({ listKey, item, qa }) {
  let row = null;
  try {
    row = fetchEvaluationRow(listKey, item.evalId);
  } catch (e) {
    console.error('[HITL Q&A] SQLite read failed:', String(e.message || e).split('\n')[0]);
  }
  const { text: transcript, truncated } = clipTranscript(row?.transcript_text);
  const transcriptFound = Boolean(transcript);

  const prompt = buildPrompt({ listKey, item, row, qa, transcript, transcriptTruncated: truncated });
  const res = await callGeminiWithRetry({ model: 'gemini-3.8-flash', contents: prompt, config: { temperature: 0.2 } }, 2);
  let answer = String(res?.text || '').trim();
  if (!answer) throw new Error('Gemini returned an empty response or credits are exhausted.');
  if (listKey === 'classroomHitlItems') answer = stripScores(answer);
  if (!answer) throw new Error('Answer was empty after removing numeric scores.');
  return { answer, transcriptFound };
}

/** Re-read the latest row and patch only the matching qa entry, preserving concurrent HITL edits. */
async function writeBackQa(jobId, listKey, itemIdx, qaId, patch) {
  const { data: latest, error } = await supabase.from('agent_jobs').select('id, output_payload').eq('id', jobId).maybeSingle();
  if (error) throw error;
  if (!latest) return false;
  const payload = latest.output_payload || {};
  const items = Array.isArray(payload[listKey]) ? [...payload[listKey]] : [];
  const item = items[itemIdx];
  const thread = Array.isArray(item?.qaThread) ? item.qaThread : [];
  const pos = thread.findIndex((q) => q && q.id === qaId);
  if (pos === -1) return false;
  // Never clobber an answer the Render summary fallback already wrote while we were working.
  if (thread[pos].status !== 'pending') return false;

  const nextThread = [...thread];
  nextThread[pos] = { ...thread[pos], ...patch };
  items[itemIdx] = { ...item, qaThread: nextThread };
  const nowIso = new Date().toISOString();
  const { error: upErr } = await supabase
    .from('agent_jobs')
    .update({ output_payload: { ...payload, [listKey]: items }, updated_at: nowIso })
    .eq('id', jobId);
  if (upErr) throw upErr;
  return true;
}

async function processOne(job, listKey, itemIdx, qa) {
  const key = `${job.id}:${qa.id}`;
  if (inFlightQaIds.has(key)) return;
  inFlightQaIds.add(key);
  try {
    const item = job.output_payload[listKey][itemIdx];
    let patch;
    try {
      const { answer, transcriptFound } = await answerQuestion({ listKey, item, qa });
      patch = {
        status: 'answered',
        answer,
        source: transcriptFound ? 'full_transcript' : 'brief_summary_fallback',
        answeredAt: new Date().toISOString(),
        error: undefined,
      };
    } catch (err) {
      console.error(`[HITL Q&A] Answer failed for ${key}:`, err?.message || err);
      patch = { status: 'error', error: String(err?.message || err), answeredAt: new Date().toISOString() };
    }
    const written = await writeBackQa(job.id, listKey, itemIdx, qa.id, patch);
    if (written) console.log(`[HITL Q&A] ${patch.status === 'answered' ? 'Answered' : 'Errored'} ${listKey}[${itemIdx}] question ${qa.id} on job ${job.id}.`);
  } catch (err) {
    console.error(`[HITL Q&A] Write-back failed for ${key}:`, err?.message || err);
  } finally {
    inFlightQaIds.delete(key);
  }
}

/** Answer every pending question on one training_brief job (row object or id). Never throws. */
async function processPendingHitlQuestions(jobOrId) {
  if (!supabase || !jobOrId) return;
  try {
    let job = jobOrId;
    if (typeof jobOrId === 'string') {
      const { data, error } = await supabase
        .from('agent_jobs')
        .select('id, job_type, status, output_payload')
        .eq('id', jobOrId)
        .maybeSingle();
      if (error || !data) return;
      job = data;
    }
    if (job.job_type && job.job_type !== 'training_brief') return;
    const payload = job.output_payload || {};
    const tasks = [];
    for (const listKey of Object.keys(LISTS)) {
      const items = Array.isArray(payload[listKey]) ? payload[listKey] : [];
      items.forEach((item, itemIdx) => {
        for (const qa of Array.isArray(item?.qaThread) ? item.qaThread : []) {
          if (qa && qa.id && qa.status === 'pending' && String(qa.question || '').trim()) {
            tasks.push(processOne(job, listKey, itemIdx, qa));
          }
        }
      });
    }
    await Promise.all(tasks);
  } catch (err) {
    console.error('[HITL Q&A] processPendingHitlQuestions error:', err?.message || err);
  }
}

/** Scan recent training_brief jobs for pending qaThread entries and answer them. Never throws. */
async function drainPendingHitlQuestions() {
  if (!supabase) return;
  if (isDrainingQa) {
    // A Realtime trigger arrived mid-drain — rescan once the current pass finishes.
    drainRequested = true;
    return;
  }
  isDrainingQa = true;
  try {
    do {
      drainRequested = false;
      await scanOnce();
    } while (drainRequested);
  } finally {
    isDrainingQa = false;
  }
}

async function scanOnce() {
  try {
    const { data: jobs, error } = await supabase
      .from('agent_jobs')
      .select('id, job_type, status, output_payload')
      .eq('job_type', 'training_brief')
      .in('status', SCANNED_STATUSES)
      .order('updated_at', { ascending: false })
      .limit(SCAN_LIMIT);
    if (error) {
      console.error('[HITL Q&A] Scan failed:', error.message || error);
      return;
    }
    for (const job of jobs || []) {
      await processPendingHitlQuestions(job);
    }
  } catch (err) {
    console.error('[HITL Q&A] Drain error:', err?.message || err);
  }
}

module.exports = {
  processPendingHitlQuestions,
  drainPendingHitlQuestions,
  _internals: { fetchEvaluationRow, buildPrompt, clipTranscript, LISTS },
};
