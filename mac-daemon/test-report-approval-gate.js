'use strict';

/**
 * Unit tests — Card A6: 1-Tap Report Approval Gate.
 *
 * Verifies that postCenterOpsRollup() and runPreOrientationCheck() send ZERO messages to #t90-master-ops or any
 * #t90-*-ops channel, stage needs_approval `report_dispatch` jobs instead, and that staff channels are only posted
 * once executeApprovedJob() runs on an APPROVED job (respecting the edited Master Ops / Centers / Evals controls).
 *
 * Offline + side-effect free: Supabase, Slack (@slack/web-api), Trello sync and program-exit alerts are stubbed,
 * global.fetch is blocked, and state.json / the Pre-Orientation audit are temp copies. The real center-ops.js,
 * slack-hq.js, pre-orientation-check.js, report-approval.js and agent-worker.js code paths run.
 *
 *   node test-report-approval-gate.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'report-gate-'));
process.env.MAC_DAEMON_STATE_PATH = path.join(TMP_DIR, 'state.json');
process.env.TRELLO_MAP_PATH = path.join(TMP_DIR, 'trello-map.json');
fs.writeFileSync(process.env.MAC_DAEMON_STATE_PATH, '{}');
fs.writeFileSync(process.env.TRELLO_MAP_PATH, '{}');

const LIVE_AUDIT = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/reports/Pre_Orientation_Audit_Latest.json';
const TMP_AUDIT = path.join(TMP_DIR, 'Pre_Orientation_Audit_Latest.json');
const FIXTURE_AUDIT = {
    report_date: '2026-12-18',
    wednesday_orientation_date: '2026-12-23',
    curr_week: 51,
    reliability_scored: true,
    centers: {
        Charleston: { scheduled_candidates: [{ fullname: 'Test Candidate', gate1_met: 9, gate1_total: 9, queue_order_pass: true }], top_waitlist_queue: [] },
        Columbia: { scheduled_candidates: [], top_waitlist_queue: [] },
        Spartanburg: { scheduled_candidates: [], top_waitlist_queue: [] },
    },
};
let audit = FIXTURE_AUDIT;
try {
    if (fs.existsSync(LIVE_AUDIT)) audit = { ...JSON.parse(fs.readFileSync(LIVE_AUDIT, 'utf8')), reliability_scored: true };
} catch {
    /* fixture */
}
fs.writeFileSync(TMP_AUDIT, JSON.stringify(audit));
process.env.PRE_ORIENTATION_AUDIT_PATH = TMP_AUDIT;

// Block all network access — any real HTTP call fails the test loudly.
const networkCalls = [];
global.fetch = async (url) => {
    networkCalls.push(String(url));
    throw new Error(`network blocked in test: ${url}`);
};

const { createMockSupabase, createMockSlack, stubModule, createHarness } = require('./test-mocks');
const sb = createMockSupabase({ agent_jobs: [], agent_settings: [], agent_ventures: [], projects: [] });
const slack = createMockSlack();

stubModule('./supabase', { supabase: sb, syncTaskToSupabase: async () => null, getCompletedTasksFromSupabase: async () => [] });
stubModule('@slack/web-api', { WebClient: function WebClient() { return slack; } });
let trelloSyncCalls = 0;
stubModule('./trello-sync', {
    syncNeedsApprovalToTrello: async () => {
        trelloSyncCalls++;
        return { skipped: true, reason: 'stubbed' };
    },
    isAppSumoScoutJob: () => false,
    BRIEF_JOB_TYPES: ['training_brief', 'l10_brief', 'friday_admin_brief', 'friday_lscmi_brief'],
    JOB_ID_RE: /jobId:\s*([0-9a-f-]{36})/i,
});
stubModule('./program-exit-alerts', { checkAndAlertProgramExits: async () => ({ skipped: true }), getRecentExitsSummary: () => '' });

const co = require('./center-ops');
const ra = require('./report-approval');
const slackHq = require('./slack-hq');
const poc = require('./pre-orientation-check');
const worker = require('./agent-worker');

const h = createHarness('test-report-approval-gate');
const channels = co.readCenterChannels();
const HQ = co.JUSTIN_HQ_CHANNEL_ID;
const MASTER = channels.master_ops?.channelId || co.getMasterOpsChannelId();
const CENTER_CH = Object.fromEntries(co.CENTERS.map((c) => [c.key, channels[c.key]?.channelId]));
const STAFF = new Set([MASTER, ...Object.values(CENTER_CH)].filter(Boolean));
const posts = () => slack.calls.filter((c) => c.method === 'chat.postMessage' || c.method === 'filesUploadV2');
const chOf = (c) => c.channel || c.channel_id;
const staffPosts = (from = 0) => posts().slice(from).filter((c) => STAFF.has(chOf(c)));

async function approveAndRun(jobId) {
    const row = sb.tables.agent_jobs.find((j) => j.id === jobId);
    row.status = 'approved';
    await worker.executeApprovedJob({ id: jobId });
    return sb.tables.agent_jobs.find((j) => j.id === jobId);
}

(async () => {
    const reportDate = co.findLatestReportDate();
    h.check('channel config has #t90-master-ops + 5 center channels', MASTER && Object.values(CENTER_CH).filter(Boolean).length === 5, JSON.stringify(CENTER_CH));
    h.check('live supervision report available for the real center-ops path', Boolean(reportDate), 'no report found');

    let dailyJobId = null;
    await h.test('A. postCenterOpsRollup() → #justin-hq only + staged report_dispatch (0 staff messages)', async () => {
        const res = await slackHq.postCenterOpsRollup({ slackClient: slack, reportDate, onlyIfRecent: false });
        h.check('Combined Roll-Up posted', res.rollupPosted === true, JSON.stringify(res));
        h.check('Roll-Up went to #justin-hq', posts().some((c) => chOf(c) === HQ));
        h.check('0 messages to #t90-master-ops / #t90-*-ops', staffPosts().length === 0, JSON.stringify(staffPosts().map(chOf)));
        const jobs = sb.tables.agent_jobs.filter((j) => j.job_type === 'report_dispatch' && j.output_payload.subType === ra.SUBTYPE_DAILY);
        h.check('1 report_dispatch job staged', jobs.length === 1, String(jobs.length));
        h.check('staged as needs_approval', jobs[0]?.status === 'needs_approval');
        h.check('controls default: master ops yes, 5 canonical centers, evals yes', jobs[0]?.output_payload.includeMasterOps === true && jobs[0]?.output_payload.centers.join('|') === ra.CANONICAL_CENTERS.join('|') && jobs[0]?.output_payload.includeClassroomEvals === true);
        h.check('editable control lines at top of output_markdown', /^\*\*Include Master Ops \(#t90-master-ops\):\*\* yes\n\*\*Centers:\*\* Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program\n\*\*Include Classroom Evals:\*\* yes/.test(jobs[0]?.output_markdown || ''));
        h.check('no Module 7 / numeric score text in staged card', !/module\s*7/i.test(jobs[0]?.output_markdown || '') && !/\b\d+(\.\d+)?\s*\/\s*(5|10)\b/.test(jobs[0]?.output_markdown || ''));
        h.check('Trello approval sync nudged (stubbed)', trelloSyncCalls >= 1);
        dailyJobId = jobs[0]?.id;

        await slackHq.postCenterOpsRollup({ slackClient: slack, reportDate, onlyIfRecent: false });
        h.check('second run dedupes (still 1 job)', sb.tables.agent_jobs.filter((j) => j.job_type === 'report_dispatch' && j.output_payload.subType === ra.SUBTYPE_DAILY).length === 1);
        h.check('second run: still 0 staff messages', staffPosts().length === 0);
    });

    let preJobId = null;
    await h.test('B. runPreOrientationCheck() → #justin-hq preview only + staged report_dispatch (0 staff messages)', async () => {
        const before = posts().length;
        const res = await poc.runPreOrientationCheck({ mode: 'manual', force: false, slackClient: slack, refresh: false, supabase: sb });
        h.check('not skipped', !res.skipped, JSON.stringify(res));
        const newPosts = posts().slice(before);
        h.check('posted only to #justin-hq', newPosts.length >= 1 && newPosts.every((c) => chOf(c) === HQ), JSON.stringify(newPosts.map(chOf)));
        h.check('0 messages to #t90-*-ops', staffPosts(before).length === 0);
        h.check('staged result returned', res.staged?.staged === true, JSON.stringify(res.staged));
        const job = sb.tables.agent_jobs.find((j) => j.job_type === 'report_dispatch' && j.output_payload.subType === ra.SUBTYPE_PRE_ORIENTATION);
        h.check('pre_orientation_audit job needs_approval', job?.status === 'needs_approval');
        h.check('default centers = 4 Pre-Orientation centers', job?.output_payload.centers.join('|') === ra.PRE_ORIENTATION_CENTERS.join('|'));
        preJobId = job?.id;
        const again = await poc.runPreOrientationCheck({ mode: 'manual', force: false, slackClient: slack, refresh: false, supabase: sb });
        h.check('re-run dedupes the staged job', again.staged?.reason === 'already_staged', JSON.stringify(again.staged));
    });

    await h.test('C. executeApprovedJob does nothing while the job is still needs_approval', async () => {
        const before = posts().length;
        await worker.executeApprovedJob({ id: dailyJobId });
        h.check('0 Slack messages', posts().length === before);
        h.check('job still needs_approval', sb.tables.agent_jobs.find((j) => j.id === dailyJobId).status === 'needs_approval');
    });

    await h.test('D. Approved daily dispatch (edited: Centers = Charleston, Columbia) → only those channels + Master Ops', async () => {
        const nowIso = new Date().toISOString();
        sb.tables.agent_jobs.push(
            { id: 'eval-chs', job_type: 'training_brief', title: 'Classroom Feedback — Charleston', status: 'executed', output_markdown: '### What Went Well\n- Great pacing', output_payload: { briefScope: 'classroom_center', center: 'Charleston' }, created_at: nowIso },
            { id: 'eval-cola', job_type: 'training_brief', title: 'Classroom Feedback — Columbia', status: 'rejected', output_markdown: 'rejected eval', output_payload: { briefScope: 'classroom_center', center: 'Columbia' }, created_at: nowIso }
        );
        const job = sb.tables.agent_jobs.find((j) => j.id === dailyJobId);
        job.output_payload = ra.normalizeReportControls(job.output_payload, { centers: 'Charleston, Columbia' });
        const before = posts().length;
        const row = await approveAndRun(dailyJobId);
        const sent = posts().slice(before);
        const to = (ch) => sent.filter((c) => chOf(c) === ch);
        h.check('job executed', row.status === 'executed', `${row.status} ${row.execution_error || ''}`);
        h.check('#t90-master-ops posted', to(MASTER).length >= 1);
        h.check('#t90-charleston-ops posted (flags)', to(CENTER_CH.charleston).length >= 1);
        h.check('#t90-columbia-ops posted (flags)', to(CENTER_CH.columbia).length >= 1);
        h.check('Spartanburg / Reentry Nav / Prison NOT posted', ['spartanburg', 'reentry_nav', 'prison'].every((k) => to(CENTER_CH[k]).length === 0));
        h.check('Charleston: exactly 1 unified Game Plan post (no separate eval post)', to(CENTER_CH.charleston).length === 1, String(to(CENTER_CH.charleston).length));
        h.check(
            'Charleston classroom feedback folded into the Game Plan card (text + blocks)',
            /Classroom Feedback — Charleston/.test(to(CENTER_CH.charleston)[0]?.text || '') && /Classroom Feedback — Charleston/.test(JSON.stringify(to(CENTER_CH.charleston)[0]?.blocks || []))
        );
        h.check('Columbia: exactly 1 Game Plan post', to(CENTER_CH.columbia).length === 1, String(to(CENTER_CH.columbia).length));
        h.check(
            'rejected Columbia eval NOT posted (no Classroom Feedback in text or blocks)',
            !to(CENTER_CH.columbia).some((c) => /Classroom Feedback/.test(`${c.text || ''} ${JSON.stringify(c.blocks || [])}`))
        );
        h.check('execution_result lists posted centers', JSON.stringify(row.execution_result.posted) === JSON.stringify(['Columbia', 'Charleston']), JSON.stringify(row.execution_result));
    });

    await h.test('E. Approved dispatch with Master Ops = no, Evals = no (Spartanburg only)', async () => {
        sb.tables.agent_jobs.push({ id: 'eval-spb', job_type: 'training_brief', title: 'Classroom Feedback — Spartanburg', status: 'executed', output_markdown: 'eval', output_payload: { briefScope: 'classroom_center', center: 'Spartanburg' }, created_at: new Date().toISOString() });
        const payload = { subType: ra.SUBTYPE_DAILY, reportDate: `${reportDate}`, includeMasterOps: false, centers: ['Spartanburg'], includeClassroomEvals: false, summaryMarkdown: 'x' };
        const id = '99999999-9999-4999-8999-999999999999';
        sb.tables.agent_jobs.push({ id, job_type: 'report_dispatch', title: 'manual', status: 'needs_approval', output_markdown: ra.buildReportDispatchMarkdown(payload), output_payload: payload, created_at: new Date().toISOString() });
        const before = posts().length;
        const row = await approveAndRun(id);
        const sent = posts().slice(before);
        h.check('job executed', row.status === 'executed', `${row.status} ${row.execution_error || ''}`);
        h.check('#t90-master-ops NOT posted', !sent.some((c) => chOf(c) === MASTER && c.method === 'chat.postMessage'));
        h.check('#t90-spartanburg-ops Daily Game Plan posted', sent.some((c) => chOf(c) === CENTER_CH.spartanburg && /Daily Game Plan/.test(c.text || '')));
        h.check('Spartanburg classroom eval NOT posted', !sent.some((c) => /Classroom Feedback/.test(c.text || '')));
    });

    await h.test('F. Approved Pre-Orientation dispatch (edited: Centers = Charleston, Reentry Navigation)', async () => {
        const job = sb.tables.agent_jobs.find((j) => j.id === preJobId);
        job.output_payload = ra.normalizeReportControls(job.output_payload, { centers: 'Charleston, Reentry Navigation' });
        const before = posts().length;
        const row = await approveAndRun(preJobId);
        const sent = posts().slice(before);
        h.check('job executed', row.status === 'executed', `${row.status} ${row.execution_error || ''}`);
        h.check('#t90-charleston-ops posted', sent.some((c) => chOf(c) === CENTER_CH.charleston));
        h.check('#t90-reentry-nav-ops statewide roll-up posted', sent.some((c) => chOf(c) === CENTER_CH.reentry_nav));
        h.check('Columbia / Spartanburg NOT posted', !sent.some((c) => [CENTER_CH.columbia, CENTER_CH.spartanburg].includes(chOf(c))));
        h.check('#t90-master-ops NOT posted', !sent.some((c) => chOf(c) === MASTER));
    });

    await h.test('G. #justin-hq "🚀 Dispatch" button path closes the matching needs_approval card', async () => {
        const payload = { subType: ra.SUBTYPE_DAILY, reportDate: '2099-01-01', includeMasterOps: true, centers: [...ra.CANONICAL_CENTERS], includeClassroomEvals: true, summaryMarkdown: 'x' };
        sb.tables.agent_jobs.push({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', job_type: 'report_dispatch', status: 'needs_approval', output_payload: payload, created_at: new Date().toISOString() });
        const n = await ra.markReportDispatchExecuted({ reportDate: '2099-01-01', result: { posted: ['Charleston'] } });
        const row = sb.tables.agent_jobs.find((j) => j.id === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
        h.check('1 job marked executed', n === 1 && row.status === 'executed' && row.execution_result.via === 'justin_hq_button');
    });

    h.check('no real network calls were attempted', networkCalls.length === 0, networkCalls.join(', '));
    h.finish();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
