'use strict';

/**
 * Agent Action Approval Queue — the single interception gate between an agent's proposed action and its side effects.
 *
 * Every AI CEO / agent action lives in Supabase `agent_jobs` (the durable store shared with render-webapp). This module
 * owns every transition that authorizes or starts a side effect:
 *
 *   logical state   DB representation
 *   pending      →  status 'needs_approval'
 *   approved     →  status 'approved' + output_payload.approvalGate { approvedHash, decidedAt, source }
 *   executing    →  status 'approved' + execution_result.gate { phase: 'executing', claimId, bootId }
 *   succeeded    →  status 'executed'
 *   failed       →  status 'failed'
 *   rejected     →  status 'rejected'
 *   expired      →  status 'expired'
 *
 * (`executing` deliberately keeps DB status 'approved' so every existing dedupe list / webapp badge keeps working.)
 *
 * Invariants:
 *  - Only approveJob() (daemon reviewer surfaces: Slack HQ buttons, Trello drag) and the webapp PATCH 'approve' action
 *    may move a job to 'approved'. Agent runtime code never calls approveJob().
 *  - Approval authorizes the exact reviewed content: approvedHash = sha256(job_type, title, output_markdown,
 *    output_payload minus bookkeeping keys). claimApprovedJob() re-hashes and refuses to run on drift.
 *  - claimApprovedJob() is an atomic compare-and-set on (id, status='approved', updated_at) → at most one executor.
 *  - A claim left 'executing' by an earlier daemon process (crash / restart mid-send) is never re-run automatically —
 *    it is held as 'failed' for manual inspection.
 *  - Approvals older than APPROVAL_EXECUTE_WINDOW_HOURS (default 24h) expire instead of executing stale actions.
 *  - Every enqueue / approve / reject / expire / claim / outcome is appended (redacted) to
 *    data/approval-decisions.jsonl for supervision & feedback loops. Rotated at 5 MB, 12 archives retained.
 *
 * NOTE: computeActionHash() MUST stay byte-identical to render-webapp/src/lib/approvalGate.ts.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const GATE_KEY = 'approvalGate';
const BOOT_ID = crypto.randomUUID();
const AUDIT_DIR = process.env.APPROVAL_AUDIT_DIR || path.join(__dirname, 'data');
const AUDIT_LOG_PATH = path.join(AUDIT_DIR, 'approval-decisions.jsonl');
const STATE_PATH = path.join(AUDIT_DIR, 'approval-queue-state.json');
const AUDIT_MAX_BYTES = Number(process.env.APPROVAL_AUDIT_MAX_BYTES) || 5 * 1024 * 1024;
const AUDIT_KEEP_ARCHIVES = 12;
const LOGGED_KEYS_MAX = 5000;
const HOUR_MS = 3600 * 1000;

function executeWindowMs() {
  const h = Number(process.env.APPROVAL_EXECUTE_WINDOW_HOURS);
  return (Number.isFinite(h) && h > 0 ? h : 24) * HOUR_MS;
}
/** Optional: expire pending (needs_approval) cards untouched for N hours. 0 / unset = never expire pending cards. */
function pendingTtlMs() {
  const h = Number(process.env.APPROVAL_PENDING_TTL_HOURS);
  return Number.isFinite(h) && h > 0 ? h * HOUR_MS : 0;
}
/** When '1', approved jobs without a reviewer hash stamp (legacy webapp deploy) are sent back for re-review. */
function requireStamp() {
  return String(process.env.APPROVAL_GATE_REQUIRE_STAMP || '') === '1';
}

// ---------------------------------------------------------------------------
// Payload integrity
// ---------------------------------------------------------------------------

/** Bookkeeping keys written by delivery surfaces (not reviewed content) — excluded from the integrity hash. */
const VOLATILE_KEY_RE = /^(approvalGate|slackHq[A-Za-z]*|trello[A-Za-z]*|qaThreads|creditEstimate)$/;

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== 'function' && !VOLATILE_KEY_RE.test(k))
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value);
}

function computeActionHash(job) {
  const canonical = stableStringify({
    job_type: String(job?.job_type || ''),
    title: String(job?.title || ''),
    output_markdown: String(job?.output_markdown || ''),
    output_payload: job?.output_payload && typeof job.output_payload === 'object' ? job.output_payload : {},
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Redaction + payload summaries
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /(token|secret|passw(or)?d|api[_-]?key|authorization|cookie|credential|private[_-]?key|session|signature|webhook[_-]?url)/i;
const SECRET_VALUE_RES = [
  /xox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /https:\/\/hooks\.slack\.com\/[^\s"')]+/g,
];

function redactString(s) {
  let out = String(s);
  for (const re of SECRET_VALUE_RES) out = out.replace(re, '[REDACTED]');
  return out;
}

function redact(value, depth = 0) {
  if (depth > 6) return '[…]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 25).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    return out;
  }
  return value;
}

function clip(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Concise, redacted, diff-friendly summary of what the reviewer saw — never the full payload. */
function summarizePayload(job) {
  const p = job?.output_payload && typeof job.output_payload === 'object' ? job.output_payload : {};
  const target = {};
  for (const k of ['to', 'cc', 'recipientName', 'slackChannelId', 'channelName', 'platform', 'subject', 'subType', 'center']) {
    if (p[k] !== undefined && p[k] !== null && p[k] !== '') target[k] = typeof p[k] === 'string' ? clip(p[k], 120) : p[k];
  }
  return redact({
    title: clip(job?.title, 160),
    target,
    payloadKeys: Object.keys(p).filter((k) => !VOLATILE_KEY_RE.test(k)).sort().slice(0, 40),
    markdownChars: String(job?.output_markdown || '').length,
    markdownPreview: clip(job?.output_markdown, 240),
  });
}

function summarizeResult(row) {
  const r = row?.execution_result && typeof row.execution_result === 'object' ? { ...row.execution_result } : {};
  delete r.gate;
  const s = JSON.stringify(redact(r));
  return s.length > 600 ? { truncated: clip(s, 600) } : JSON.parse(s);
}

// ---------------------------------------------------------------------------
// Append-only audit log + small persisted state (dedupe of observed decisions, sweep cursor)
// ---------------------------------------------------------------------------

let seq = 0;
let stateCache = null;

function loadState() {
  if (stateCache) return stateCache;
  try {
    stateCache = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    stateCache = {};
  }
  if (!stateCache.logged || typeof stateCache.logged !== 'object') stateCache.logged = {};
  return stateCache;
}

function saveState() {
  const st = loadState();
  const keys = Object.keys(st.logged);
  if (keys.length > LOGGED_KEYS_MAX) {
    keys.sort((a, b) => String(st.logged[a]).localeCompare(String(st.logged[b])));
    for (const k of keys.slice(0, keys.length - LOGGED_KEYS_MAX)) delete st.logged[k];
  }
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, STATE_PATH);
  } catch (e) {
    console.warn('[Approval Queue] Could not persist state:', e.message || e);
  }
}

function rotateIfNeeded() {
  try {
    const { size } = fs.statSync(AUDIT_LOG_PATH);
    if (size < AUDIT_MAX_BYTES) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    fs.renameSync(AUDIT_LOG_PATH, path.join(AUDIT_DIR, `approval-decisions-${stamp}.jsonl`));
    const archives = fs
      .readdirSync(AUDIT_DIR)
      .filter((f) => /^approval-decisions-\d{8}T\d{6}\.jsonl$/.test(f))
      .sort();
    for (const f of archives.slice(0, Math.max(0, archives.length - AUDIT_KEEP_ARCHIVES))) fs.unlinkSync(path.join(AUDIT_DIR, f));
  } catch {
    /* no log yet */
  }
}

function eventKey(event, job, hash) {
  return `${job?.id}:${event}:${hash || ''}`;
}

/**
 * Append one supervision record. Returns the record (or null if already logged under `dedupeKey`).
 * Fields: ts, seq, bootId, event, actionId, jobType, agentRole, idempotencyKey, payloadHash, decision, decider,
 * reason, decisionLatencyMs, result, payloadSummary.
 */
function audit(event, job, extra = {}, { dedupeKey = null } = {}) {
  const st = loadState();
  if (dedupeKey && st.logged[dedupeKey]) return null;
  const payloadHash = extra.payloadHash || computeActionHash(job);
  const record = {
    ts: new Date().toISOString(),
    seq: ++seq,
    bootId: BOOT_ID,
    event,
    actionId: job?.id || null,
    jobType: job?.job_type || null,
    agentRole: job?.agent_role || null,
    requester: redact({ ventureId: job?.venture_id || null, projectId: job?.project_id || null, sourceTaskId: job?.source_task_id || null }),
    idempotencyKey: `${job?.id}:${payloadHash.slice(0, 16)}`,
    payloadHash,
    decision: extra.decision || null,
    decider: extra.decider || null,
    reason: extra.reason ? redactString(clip(extra.reason, 500)) : null,
    decisionLatencyMs: Number.isFinite(extra.decisionLatencyMs) ? extra.decisionLatencyMs : null,
    result: extra.result !== undefined ? redact(extra.result) : null,
    payloadSummary: summarizePayload(job),
  };
  try {
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    rotateIfNeeded();
    fs.appendFileSync(AUDIT_LOG_PATH, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (e) {
    console.warn('[Approval Queue] Audit append failed:', e.message || e);
  }
  if (dedupeKey) {
    st.logged[dedupeKey] = record.ts;
    saveState();
  }
  return record;
}

function enqueuedAtMs(job) {
  const st = loadState();
  const k = Object.keys(st.logged).find((key) => key.startsWith(`${job?.id}:enqueue:`));
  const t = Date.parse((k && st.logged[k]) || job?.created_at || '');
  return Number.isFinite(t) ? t : null;
}

function latencySince(job, atIso) {
  const start = enqueuedAtMs(job);
  const end = Date.parse(atIso || '') || Date.now();
  return start ? Math.max(0, end - start) : null;
}

// ---------------------------------------------------------------------------
// Reviewer decisions (Slack HQ buttons / Trello drag). The webapp stamps the same gate in its PATCH route.
// ---------------------------------------------------------------------------

function normalizeDecider(decider = {}) {
  return { source: String(decider.source || 'unknown'), identity: decider.identity ? String(decider.identity) : null };
}

/** pending → approved. Atomic; binds the approval to the current content hash. */
async function approveJob(sb, jobId, decider = {}, { reason = '' } = {}) {
  const { data: rows, error } = await sb.from('agent_jobs').select('*').eq('id', jobId).limit(1);
  if (error) throw new Error(error.message);
  const job = rows && rows[0];
  if (!job || job.status !== 'needs_approval') return { ok: false, status: job?.status || 'missing' };
  const who = normalizeDecider(decider);
  const decidedAt = new Date().toISOString();
  const approvedHash = computeActionHash(job);
  const output_payload = {
    ...(job.output_payload || {}),
    [GATE_KEY]: { approvedHash, decidedAt, source: who.source, identity: who.identity },
  };
  let q = sb
    .from('agent_jobs')
    .update({ status: 'approved', execution_error: '', output_payload, updated_at: decidedAt })
    .eq('id', jobId)
    .eq('status', 'needs_approval');
  if (job.updated_at) q = q.eq('updated_at', job.updated_at);
  const { data: updated, error: upErr } = await q.select('*');
  if (upErr) throw new Error(upErr.message);
  if (!updated || updated.length === 0) {
    const { data: cur } = await sb.from('agent_jobs').select('status').eq('id', jobId).limit(1);
    return { ok: false, status: cur?.[0]?.status || 'missing' };
  }
  audit(
    'approve',
    job,
    { payloadHash: approvedHash, decision: 'approve', decider: who, reason, decisionLatencyMs: latencySince(job, decidedAt) },
    { dedupeKey: eventKey('approve', job, approvedHash) }
  );
  return { ok: true, job: updated[0] };
}

/** pending → rejected. Atomic; a rejected job can never be claimed for execution. */
async function rejectJob(sb, jobId, decider = {}, { reason = '' } = {}) {
  const { data: rows, error } = await sb.from('agent_jobs').select('*').eq('id', jobId).limit(1);
  if (error) throw new Error(error.message);
  const job = rows && rows[0];
  if (!job || job.status !== 'needs_approval') return { ok: false, status: job?.status || 'missing' };
  const decidedAt = new Date().toISOString();
  const { data: updated, error: upErr } = await sb
    .from('agent_jobs')
    .update({ status: 'rejected', updated_at: decidedAt })
    .eq('id', jobId)
    .eq('status', 'needs_approval')
    .select('*');
  if (upErr) throw new Error(upErr.message);
  if (!updated || updated.length === 0) {
    const { data: cur } = await sb.from('agent_jobs').select('status').eq('id', jobId).limit(1);
    return { ok: false, status: cur?.[0]?.status || 'missing' };
  }
  const hash = computeActionHash(job);
  audit(
    'reject',
    job,
    { payloadHash: hash, decision: 'reject', decider: normalizeDecider(decider), reason, decisionLatencyMs: latencySince(job, decidedAt) },
    { dedupeKey: eventKey('reject', job, hash) }
  );
  return { ok: true, job: updated[0] };
}

// ---------------------------------------------------------------------------
// Execution claim (approved → executing) and release (→ succeeded / failed / reverted)
// ---------------------------------------------------------------------------

const activeClaims = new Map(); // jobId -> claimId (this process only)

async function casUpdate(sb, row, patch) {
  let q = sb.from('agent_jobs').update(patch).eq('id', row.id).eq('status', 'approved');
  if (row.updated_at) q = q.eq('updated_at', row.updated_at);
  const { data, error } = await q.select('*');
  if (error) throw new Error(error.message);
  return (data && data[0]) || null;
}

/**
 * The ONLY entry point to side effects. Returns the claimed row (status 'approved', gate phase 'executing') or null
 * when the job must not run (not approved, already claimed, orphaned in-flight, stale, or payload drift).
 */
async function claimApprovedJob(sb, jobOrId) {
  const jobId = typeof jobOrId === 'string' ? jobOrId : jobOrId?.id;
  if (!sb || !jobId) return null;
  if (activeClaims.has(jobId)) return null;
  activeClaims.set(jobId, 'pending'); // reserve before any await so a same-process racer can't mistake our claim for an orphan
  let claimed = null;
  try {
    claimed = await claimApprovedJobInner(sb, jobId);
    return claimed;
  } finally {
    if (claimed) activeClaims.set(jobId, claimed.execution_result.gate.claimId);
    else activeClaims.delete(jobId);
  }
}

async function claimApprovedJobInner(sb, jobId) {
  const { data: rows, error } = await sb.from('agent_jobs').select('*').eq('id', jobId).eq('status', 'approved').limit(1);
  if (error) throw Object.assign(new Error(error.message), { supabaseError: error });
  const row = rows && rows[0];
  if (!row) return null;

  const nowIso = new Date().toISOString();
  const gate = row.execution_result?.gate || null;
  const stamp = row.output_payload?.[GATE_KEY] || null;
  const currentHash = computeActionHash(row);

  // 1. In-flight claim from an earlier process (or a crashed executor) → hold for manual inspection, never re-run.
  if (gate && gate.phase === 'executing') {
    const held = await casUpdate(sb, row, {
      status: 'failed',
      execution_error:
        'Held for manual inspection: the daemon stopped while this action was executing, so it may or may not have gone out. Verify, then Retry only if it did not send.',
      execution_result: { ...(row.execution_result || {}), gate: { ...gate, phase: 'held', heldAt: nowIso, heldBy: BOOT_ID } },
      updated_at: nowIso,
    });
    if (held) audit('held_for_inspection', row, { payloadHash: currentHash, result: { priorClaimId: gate.claimId, priorBootId: gate.bootId } });
    return null;
  }

  // 2. Observe the approval decision (webapp approvals are logged here, once).
  const decidedAt = stamp?.decidedAt || row.updated_at || nowIso;
  audit(
    'approve',
    row,
    {
      payloadHash: stamp?.approvedHash || currentHash,
      decision: 'approve',
      decider: stamp ? normalizeDecider(stamp) : { source: 'webapp(unstamped)', identity: null },
      decisionLatencyMs: latencySince(row, decidedAt),
    },
    { dedupeKey: eventKey('approve', row, stamp?.approvedHash || currentHash) }
  );

  // 3. Stale approval → expire instead of executing an old action.
  const freshest = Math.max(Date.parse(decidedAt) || 0, Date.parse(row.updated_at || '') || 0);
  if (freshest && Date.now() - freshest > executeWindowMs()) {
    const expired = await casUpdate(sb, row, {
      status: 'expired',
      execution_error: `Approval expired: not executed within ${Math.round(executeWindowMs() / HOUR_MS)}h of approval. Re-approve to send.`,
      updated_at: nowIso,
    });
    if (expired) audit('expire', row, { payloadHash: currentHash, reason: 'approval older than execute window' });
    return null;
  }

  // 4. Payload integrity: approval covers only the exact reviewed content.
  if ((stamp && stamp.approvedHash !== currentHash) || (!stamp && requireStamp())) {
    const payload = { ...(row.output_payload || {}) };
    delete payload[GATE_KEY];
    const reverted = await casUpdate(sb, row, {
      status: 'needs_approval',
      output_payload: payload,
      execution_error: stamp
        ? 'Content changed after approval — re-review and approve again.'
        : 'Approval was not hash-stamped by a reviewer surface — re-review and approve again.',
      updated_at: nowIso,
    });
    if (reverted) {
      audit('integrity_blocked', row, {
        payloadHash: currentHash,
        result: { approvedHash: stamp?.approvedHash || null, currentHash },
      });
    }
    return null;
  }

  // 5. Atomic claim (compare-and-set on status + updated_at): at most one executor wins.
  const claimId = crypto.randomUUID();
  const claimed = await casUpdate(sb, row, {
    execution_result: {
      ...(row.execution_result || {}),
      gate: { phase: 'executing', claimId, bootId: BOOT_ID, claimedAt: nowIso, payloadHash: currentHash },
    },
    updated_at: nowIso,
  });
  if (!claimed) return null;
  audit('execute_started', row, { payloadHash: currentHash, result: { claimId, integrity: stamp ? 'verified' : 'unstamped' } });
  return claimed;
}

const OUTCOME_BY_STATUS = {
  executed: ['execute_succeeded', 'succeeded'],
  failed: ['execute_failed', 'failed'],
  needs_approval: ['execute_reverted', 'reverted'],
  rejected: ['execute_rejected', 'rejected'],
  expired: ['execute_expired', 'expired'],
  approved: ['execute_released', 'released'],
};

/** Close a claim and log the execution outcome. Call in a finally{} after executing a claimed row. */
async function releaseClaim(sb, claimedRow) {
  const jobId = claimedRow?.id;
  if (!sb || !jobId) return;
  const claimId = activeClaims.get(jobId) || claimedRow.execution_result?.gate?.claimId;
  try {
    const { data: rows } = await sb.from('agent_jobs').select('*').eq('id', jobId).limit(1);
    const row = rows && rows[0];
    const status = row?.status || 'missing';
    const [event, phase] = OUTCOME_BY_STATUS[status] || [`execute_${status}`, status];
    const gate = row?.execution_result?.gate;
    if (row && gate && gate.claimId === claimId && gate.phase === 'executing') {
      await sb
        .from('agent_jobs')
        .update({ execution_result: { ...row.execution_result, gate: { ...gate, phase, finishedAt: new Date().toISOString() } } })
        .eq('id', jobId)
        .eq('status', status);
    }
    audit(event, row || claimedRow, {
      payloadHash: claimedRow.execution_result?.gate?.payloadHash,
      result: { status, claimId, executionError: row?.execution_error ? clip(redactString(row.execution_error), 300) : '', ...summarizeResult(row) },
    });
  } catch (e) {
    console.warn(`[Approval Queue] releaseClaim(${jobId}) failed:`, e.message || e);
  } finally {
    activeClaims.delete(jobId);
  }
}

// ---------------------------------------------------------------------------
// Supervision sweep: log enqueues + externally-made rejects, optional pending TTL expiry.
// ---------------------------------------------------------------------------

async function superviseQueue(sb) {
  if (!sb) return { logged: 0, expired: 0 };
  const st = loadState();
  const since = st.cursor || new Date(Date.now() - HOUR_MS).toISOString();
  const overlapIso = new Date((Date.parse(since) || Date.now()) - 60 * 1000).toISOString();
  const { data: rows, error } = await sb
    .from('agent_jobs')
    .select('*')
    .in('status', ['needs_approval', 'rejected', 'expired'])
    .gte('updated_at', overlapIso)
    .order('updated_at', { ascending: true })
    .limit(200);
  if (error) throw Object.assign(new Error(error.message), { supabaseError: error });

  let logged = 0;
  let cursor = since;
  for (const row of rows || []) {
    const hash = computeActionHash(row);
    const event = row.status === 'needs_approval' ? 'enqueue' : row.status === 'rejected' ? 'reject' : 'expire';
    const extra = { payloadHash: hash };
    if (event === 'reject') {
      Object.assign(extra, { decision: 'reject', decider: { source: 'webapp', identity: null }, decisionLatencyMs: latencySince(row, row.updated_at) });
    }
    if (event === 'expire') extra.reason = clip(row.execution_error || 'expired', 200);
    if (audit(event, row, extra, { dedupeKey: eventKey(event, row, hash) })) logged++;
    if (String(row.updated_at || '') > String(cursor)) cursor = row.updated_at;
  }

  let expired = 0;
  const ttl = pendingTtlMs();
  if (ttl) {
    const cutoff = new Date(Date.now() - ttl).toISOString();
    const nowIso = new Date().toISOString();
    const { data: stale } = await sb
      .from('agent_jobs')
      .update({ status: 'expired', execution_error: 'Pending approval expired (APPROVAL_PENDING_TTL_HOURS).', updated_at: nowIso })
      .eq('status', 'needs_approval')
      .lt('updated_at', cutoff)
      .select('*');
    for (const row of stale || []) {
      const hash = computeActionHash(row);
      audit('expire', row, { payloadHash: hash, reason: 'pending TTL' }, { dedupeKey: eventKey('expire', row, hash) });
      expired++;
    }
  }

  st.cursor = cursor;
  saveState();
  return { logged, expired };
}

/** Read recent supervision records (newest last) — for CLI / review loops. */
function readAuditLog({ limit = 200, actionId = null } = {}) {
  let lines = [];
  try {
    lines = fs.readFileSync(AUDIT_LOG_PATH, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const out = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line);
      if (!actionId || r.actionId === actionId) out.push(r);
    } catch {
      /* skip torn line */
    }
  }
  return out.slice(-limit);
}

module.exports = {
  GATE_KEY,
  BOOT_ID,
  AUDIT_LOG_PATH,
  STATE_PATH,
  stableStringify,
  computeActionHash,
  redact,
  summarizePayload,
  audit,
  approveJob,
  rejectJob,
  claimApprovedJob,
  releaseClaim,
  superviseQueue,
  readAuditLog,
  _resetStateCacheForTests: () => {
    stateCache = null;
  },
};
