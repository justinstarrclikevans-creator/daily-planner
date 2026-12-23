import crypto from 'node:crypto';

/**
 * Approval Queue gate — webapp side of mac-daemon/approval-queue.js.
 * computeActionHash() MUST stay byte-identical to the daemon's: the daemon refuses to execute an approved job whose
 * current content hash differs from the `approvalGate.approvedHash` stamped here at approval time.
 */

export const APPROVAL_GATE_KEY = 'approvalGate';

/** Bookkeeping keys written by delivery surfaces (not reviewed content) — excluded from the integrity hash. */
const VOLATILE_KEY_RE = /^(approvalGate|slackHq[A-Za-z]*|trello[A-Za-z]*|qaThreads|creditEstimate)$/;

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function' && !VOLATILE_KEY_RE.test(k))
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
  return JSON.stringify(value);
}

export function computeActionHash(job: {
  job_type?: unknown;
  title?: unknown;
  output_markdown?: unknown;
  output_payload?: unknown;
}): string {
  const canonical = stableStringify({
    job_type: String(job?.job_type || ''),
    title: String(job?.title || ''),
    output_markdown: String(job?.output_markdown || ''),
    output_payload: job?.output_payload && typeof job.output_payload === 'object' ? job.output_payload : {},
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Returns output_payload with a fresh reviewer stamp binding the approval to the exact content being approved. */
export function stampApproval(
  finalJob: { job_type?: unknown; title?: unknown; output_markdown?: unknown; output_payload?: unknown },
  source = 'webapp',
): Record<string, unknown> {
  const base =
    finalJob.output_payload && typeof finalJob.output_payload === 'object'
      ? { ...(finalJob.output_payload as Record<string, unknown>) }
      : {};
  delete base[APPROVAL_GATE_KEY];
  const approvedHash = computeActionHash({ ...finalJob, output_payload: base });
  return { ...base, [APPROVAL_GATE_KEY]: { approvedHash, decidedAt: new Date().toISOString(), source, identity: null } };
}
