'use strict';

/**
 * Offline unit tests for the Agent Action Approval Queue (approval-queue.js) — no network, no live Supabase / Slack.
 *
 *  1. computeActionHash() byte-parity with render-webapp/src/lib/approvalGate.ts (transpiled in-process).
 *  2. approveJob → claimApprovedJob → releaseClaim happy path + redacted JSONL audit trail.
 *  3. Content tampering after approval → integrity_blocked, reverted to needs_approval, stamp cleared.
 *  4. Crash-orphaned 'executing' claim → held as failed (held_for_inspection), never re-run.
 *  5. Stale approval (>24h) → expired without executing.
 *  6. Slack HQ transitionJob refuses a non-Justin reviewer (decision_refused logged).
 *
 * Run: node mac-daemon/test-approval-queue.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// Isolated audit dir BEFORE approval-queue.js is loaded (it resolves AUDIT_DIR at require time).
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-queue-test-'));
process.env.APPROVAL_AUDIT_DIR = TMP_DIR;
delete process.env.APPROVAL_EXECUTE_WINDOW_HOURS;
delete process.env.APPROVAL_GATE_REQUIRE_STAMP;

const { createMockSupabase, stubModule, createHarness } = require('./test-mocks');

const sb = createMockSupabase({ agent_jobs: [] });
stubModule('./supabase', { supabase: sb, syncTaskToSupabase: async () => null, getCompletedTasksFromSupabase: async () => [] });

const aq = require('./approval-queue');
const slackHq = require('./slack-hq');

const h = createHarness('Approval Queue');
const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const HOUR_MS = 3600 * 1000;

/** Load render-webapp/src/lib/approvalGate.ts as CommonJS via the webapp's own TypeScript compiler. */
function loadWebappGate() {
    const tsPath = path.join(__dirname, '..', 'render-webapp', 'src', 'lib', 'approvalGate.ts');
    const ts = require(require.resolve('typescript', { paths: [path.join(__dirname, '..', 'render-webapp')] }));
    const { outputText } = ts.transpileModule(fs.readFileSync(tsPath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        fileName: tsPath,
    });
    const m = new Module(tsPath, module);
    m.filename = tsPath;
    m.paths = Module._nodeModulePaths(path.dirname(tsPath));
    m._compile(outputText, tsPath);
    return m.exports;
}

function auditLog() {
    return aq.readAuditLog({ limit: 10000 });
}
function eventsFor(id) {
    return auditLog().filter((r) => r.actionId === id).map((r) => r.event);
}
function row(id) {
    return sb.tables.agent_jobs.find((r) => r.id === id);
}
function addJob(job) {
    const nowIso = new Date().toISOString();
    const r = {
        agent_role: 'ceo',
        job_type: 'slack_message',
        title: 'Test action',
        status: 'needs_approval',
        output_markdown: 'Hello team',
        output_payload: {},
        execution_result: {},
        execution_error: '',
        created_at: nowIso,
        updated_at: nowIso,
        ...job,
    };
    sb.tables.agent_jobs.push(JSON.parse(JSON.stringify(r)));
    return r;
}

(async () => {
    await h.test('1. computeActionHash() is byte-identical between daemon and webapp', async () => {
        const web = loadWebappGate();
        const cases = [
            { job_type: 'slack_message', title: 'Hi', output_markdown: 'Body', output_payload: {} },
            {
                job_type: 'email_outreach',
                title: 'Nested ✉️ “quotes”  ',
                output_markdown: 'Line1\nLine2 — ünïcødé',
                output_payload: {
                    z: 1,
                    a: { y: [3, 2, { b: null, a: 'x' }], x: { deep: { deeper: [true, false, 0, -1.5] } } },
                    list: [[1, 2], [], {}, 'str', null],
                    undef: undefined,
                    nan: NaN,
                    slackHqTs: '1766000000.000001',
                    slackHqChannel: 'C123',
                    trelloCardId: 'abc123',
                    trelloListId: 'list9',
                    qaThreads: [{ id: 'q1', answer: 'volatile' }],
                    creditEstimate: { usd: 0.42 },
                    approvalGate: { approvedHash: 'deadbeef' },
                },
            },
            { job_type: undefined, title: null, output_markdown: undefined, output_payload: null },
            { job_type: 'x', title: 'y', output_markdown: 'z', output_payload: ['not', 'an', 'object-ish array'] },
        ];
        for (const [i, c] of cases.entries()) {
            const d = aq.computeActionHash(c);
            const w = web.computeActionHash(c);
            h.check(`case ${i}: hashes match (${d.slice(0, 12)}…)`, d === w, `daemon=${d} webapp=${w}`);
            h.check(`case ${i}: stableStringify identical`, aq.stableStringify(c) === web.stableStringify(c));
        }
        // Volatile keys must not affect the hash; reviewed content must.
        const base = cases[1];
        const stripped = { ...base, output_payload: { z: 1, a: base.output_payload.a, list: base.output_payload.list, nan: NaN } };
        h.check('volatile keys (slackHq*/trello*/qaThreads/creditEstimate/approvalGate) excluded', aq.computeActionHash(base) === aq.computeActionHash(stripped));
        const tampered = { ...base, output_payload: { ...base.output_payload, z: 2 } };
        h.check('content change alters hash', aq.computeActionHash(base) !== aq.computeActionHash(tampered));
        // Key order independence.
        const reversedPayload = Object.fromEntries(Object.entries(base.output_payload).reverse());
        const reordered = { output_payload: reversedPayload, output_markdown: base.output_markdown, title: base.title, job_type: base.job_type };
        h.check('key order does not affect hash', aq.computeActionHash(base) === web.computeActionHash(reordered));
        // A webapp stamp must verify on the daemon side.
        const stampedPayload = web.stampApproval(base, 'webapp_test');
        h.check('webapp stampApproval() hash verifies against daemon computeActionHash()', stampedPayload.approvalGate.approvedHash === aq.computeActionHash({ ...base, output_payload: stampedPayload }));
    });

    await h.test('2. approve → claim → release happy path with redacted audit', async () => {
        const id = 'job-happy';
        addJob({
            id,
            output_markdown: `Ping with key ${'sk-' + 'abcdefghijklmnopqrstuvwx'} and ${'xoxb-' + '1234567890-abcdefghij'}`,
            output_payload: { to: 'team@example.org', subject: 'Weekly update' },
        });
        const ap = await aq.approveJob(sb, id, { source: 'slack_hq', identity: JUSTIN_USER_ID });
        h.check('approveJob ok', ap.ok === true, JSON.stringify(ap));
        h.check('row approved + stamped', row(id).status === 'approved' && row(id).output_payload.approvalGate?.approvedHash === aq.computeActionHash(row(id)));

        // Delivery surface bookkeeping after approval must NOT trip the integrity gate.
        row(id).output_payload.slackHqTs = '1766000000.000009';
        const claimed = await aq.claimApprovedJob(sb, id);
        h.check('claimApprovedJob returns the row', Boolean(claimed) && claimed.execution_result?.gate?.phase === 'executing');
        h.check('second concurrent claim refused', (await aq.claimApprovedJob(sb, id)) === null);

        // Executor writes its outcome (incl. a secret it should never have logged).
        Object.assign(row(id), {
            status: 'executed',
            execution_result: { ...row(id).execution_result, messageTs: '1766.1', slackToken: 'xoxb-9999999999-zzzzzzzzzz', note: 'used sk-abcdefghijklmnopqrstuvwx' },
        });
        await aq.releaseClaim(sb, claimed);
        h.check('gate phase closed as succeeded', row(id).execution_result.gate.phase === 'succeeded');

        const ev = eventsFor(id);
        for (const e of ['approve', 'execute_started', 'execute_succeeded']) h.check(`audit has ${e}`, ev.includes(e), ev.join(','));
        h.check('approve logged once (dedupe on claim-time observation)', ev.filter((e) => e === 'approve').length === 1, ev.join(','));
        const raw = fs.readFileSync(aq.AUDIT_LOG_PATH, 'utf8');
        h.check('audit log lives in temp APPROVAL_AUDIT_DIR', aq.AUDIT_LOG_PATH.startsWith(TMP_DIR));
        h.check('no sk- secret in audit log', !raw.includes('sk-abcdefghijklmnopqrstuvwx'));
        h.check('no xoxb- secret in audit log', !raw.includes('xoxb-1234567890') && !raw.includes('xoxb-9999999999'));
        const succ = auditLog().find((r) => r.actionId === id && r.event === 'execute_succeeded');
        h.check('token key redacted in result', succ?.result?.slackToken === '[REDACTED]', JSON.stringify(succ?.result));
        h.check('[REDACTED] markers present', raw.includes('[REDACTED]'));
        h.check('approve decider recorded', auditLog().find((r) => r.actionId === id && r.event === 'approve')?.decider?.source === 'slack_hq');
    });

    await h.test('3. tampering after approval blocks execution', async () => {
        const id = 'job-tamper';
        addJob({ id, output_markdown: 'Original reviewed text', output_payload: { to: 'a@example.org' } });
        const ap = await aq.approveJob(sb, id, { source: 'slack_hq', identity: JUSTIN_USER_ID });
        h.check('approved', ap.ok);
        row(id).output_markdown = 'Sneaky edited text';
        const claimed = await aq.claimApprovedJob(sb, id);
        h.check('claim returns null', claimed === null);
        h.check('reverted to needs_approval', row(id).status === 'needs_approval');
        h.check('approval stamp cleared', !row(id).output_payload.approvalGate);
        h.check('execution_error explains drift', /Content changed after approval/.test(row(id).execution_error));
        h.check('integrity_blocked logged', eventsFor(id).includes('integrity_blocked'), eventsFor(id).join(','));
        h.check('never execute_started', !eventsFor(id).includes('execute_started'));
    });

    await h.test('4. crash-orphaned executing claim is held, never re-run', async () => {
        const id = 'job-orphan';
        const job = { id, job_type: 'email_outreach', title: 'Orphan', output_markdown: 'x', output_payload: { to: 'b@example.org' } };
        const stampHash = aq.computeActionHash(job);
        addJob({
            ...job,
            status: 'approved',
            output_payload: { ...job.output_payload, approvalGate: { approvedHash: stampHash, decidedAt: new Date().toISOString(), source: 'webapp' } },
            execution_result: { gate: { phase: 'executing', claimId: 'old-claim', bootId: 'previous-boot', claimedAt: new Date().toISOString() } },
        });
        const claimed = await aq.claimApprovedJob(sb, id);
        h.check('claim returns null', claimed === null);
        h.check('row held as failed', row(id).status === 'failed');
        h.check('gate phase held', row(id).execution_result.gate.phase === 'held' && row(id).execution_result.gate.heldBy === aq.BOOT_ID);
        h.check('held_for_inspection logged', eventsFor(id).includes('held_for_inspection'));
        h.check('never execute_started', !eventsFor(id).includes('execute_started'));
        h.check('subsequent claim still refused', (await aq.claimApprovedJob(sb, id)) === null && row(id).status === 'failed');
    });

    await h.test('5. stale approval (>24h) expires without executing', async () => {
        const id = 'job-stale';
        const old = new Date(Date.now() - 25 * HOUR_MS).toISOString();
        const job = { id, job_type: 'slack_message', title: 'Stale', output_markdown: 'old news', output_payload: {} };
        addJob({
            ...job,
            status: 'approved',
            created_at: old,
            updated_at: old,
            output_payload: { approvalGate: { approvedHash: aq.computeActionHash(job), decidedAt: old, source: 'webapp' } },
        });
        const claimed = await aq.claimApprovedJob(sb, id);
        h.check('claim returns null', claimed === null);
        h.check('status expired', row(id).status === 'expired');
        h.check('expire logged', eventsFor(id).includes('expire'));
        h.check('never execute_started', !eventsFor(id).includes('execute_started'));
    });

    await h.test('6. Slack HQ transitionJob refuses non-Justin reviewer', async () => {
        h.check('transitionJob exported', typeof slackHq.transitionJob === 'function');
        const id = 'job-slack';
        addJob({ id });
        const res = await slackHq.transitionJob(id, 'approved', { user: { id: 'U_INTRUDER' } });
        h.check('refused', res.ok === false && res.status === 'unauthorized reviewer', JSON.stringify(res));
        h.check('row still needs_approval', row(id).status === 'needs_approval' && !row(id).output_payload.approvalGate);
        const refused = auditLog().find((r) => r.actionId === id && r.event === 'decision_refused');
        h.check('decision_refused logged with decider identity', refused?.decider?.identity === 'U_INTRUDER');

        const rej = await slackHq.transitionJob(id, 'rejected', { user: { id: 'U_INTRUDER' } });
        h.check('reject by non-Justin also refused', rej.ok === false && row(id).status === 'needs_approval');

        const ok = await slackHq.transitionJob(id, 'approved', { user: { id: JUSTIN_USER_ID } });
        h.check('Justin approval accepted', ok.ok === true && row(id).status === 'approved' && row(id).output_payload.approvalGate?.source === 'slack_hq');
    });

    const passed = h.finish();
    try {
        fs.rmSync(TMP_DIR, { recursive: true, force: true });
    } catch {
        /* best effort */
    }
    process.exit(passed ? 0 : 1);
})();
