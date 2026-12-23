'use strict';

/**
 * Offline unit tests for the K2 Daily Digest (daily-changelog.js).
 *   node test-daily-changelog.js
 * No network: Supabase is mocked, Antigravity brain dir / CONTEXT.md / git repos live in os.tmpdir().
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const dc = require('./daily-changelog');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'k2-digest-test-'));
const NOW = new Date();
const WINDOW = { start: new Date(NOW.getTime() - 24 * 3600_000), end: new Date(NOW.getTime() + 60_000) };
const iso = (msAgo) => new Date(NOW.getTime() - msAgo).toISOString();

let passed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`✓ ${name}`);
    } catch (e) {
        console.error(`✗ ${name}\n  ${e.stack || e}`);
        process.exitCode = 1;
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function writeTranscript(brainDir, convId, entries, trailing = '') {
    const dir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n' + trailing;
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), body);
}

const user = (content, msAgo) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content, created_at: iso(msAgo) });
const plannerTool = (name, msAgo) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name, args: {} }], created_at: iso(msAgo) });
const plannerFinal = (content, msAgo) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content, created_at: iso(msAgo) });

const BRAIN = path.join(TMP, 'brain');
fs.mkdirSync(BRAIN, { recursive: true });

// Done chat with <USER_REQUEST> + <ADDITIONAL_METADATA>, 2 prompts, malformed trailing line.
writeTranscript(
    BRAIN,
    'conv-done',
    [
        user('<USER_REQUEST>\nFix the   Trello sync bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>cursor=foo</ADDITIONAL_METADATA>', 3 * 3600_000),
        plannerTool('read_file', 3 * 3600_000 - 1000),
        plannerFinal('Done.', 3 * 3600_000 - 2000),
        user('<ADDITIONAL_METADATA>secret meta</ADDITIONAL_METADATA>Also add a regression test', 2 * 3600_000),
        plannerTool('write_file', 2 * 3600_000 - 1000),
        plannerFinal('## Summary\n**Added** the [regression test](file:///tmp/x.js) for `trello-sync`. More details follow here.', 2 * 3600_000 - 2000),
    ],
    '{"type":"PLANNER_RESPONSE","content":"half-writ'
);

// Open chat: last planner response asks a question.
writeTranscript(BRAIN, 'conv-open', [
    user('<USER_REQUEST>Draft the board memo</USER_REQUEST>', 1 * 3600_000),
    plannerFinal('Working on it.', 1 * 3600_000 - 500),
    plannerTool('ask_question', 1 * 3600_000 - 1000),
]);

// Open chat: still running tools.
writeTranscript(BRAIN, 'conv-running', [user('Refactor the SYNAPSE login', 30 * 60_000), plannerTool('run_command', 29 * 60_000)]);

// Subagent child transcript (no USER_EXPLICIT input).
writeTranscript(BRAIN, 'conv-subagent', [
    { type: 'USER_INPUT', source: 'SUBAGENT', content: 'child task', created_at: iso(3600_000) },
    plannerFinal('child done', 3500_000),
]);

// Headless QA prompt.
writeTranscript(BRAIN, 'conv-qa', [
    user('<USER_REQUEST>QA review the uncommitted changes in the ToDo App repo made by Claude Code and report</USER_REQUEST>', 3600_000),
    plannerFinal('QA OK.', 3500_000),
]);

// Scheduled automation sidecar.
writeTranscript(BRAIN, 'conv-sched', [user('Run the weekly Saturday Google AI Ultra benefits check', 4 * 3600_000), plannerFinal('Checked benefits.', 4 * 3600_000 - 1000)]);

// Out-of-window chat (old user turn, file mtime recent).
writeTranscript(BRAIN, 'conv-old', [user('Ancient request', 48 * 3600_000), plannerFinal('Old reply.', 48 * 3600_000 - 1000)]);

// Empty file.
fs.mkdirSync(path.join(BRAIN, 'conv-empty', '.system_generated', 'logs'), { recursive: true });
fs.writeFileSync(path.join(BRAIN, 'conv-empty', '.system_generated', 'logs', 'transcript.jsonl'), '');

// CONTEXT.md (classic heading)
const CONTEXT = path.join(TMP, 'CONTEXT.md');
fs.writeFileSync(
    CONTEXT,
    [
        '# Context',
        '',
        '- **Open Items:**',
        '  - **Renew 843FC insurance** — due Friday',
        '  - **Old DNS migration** (Resolved Dec 1)',
        '  - Follow up with Center Director on scorecard',
        '  - **Hire ops coordinator**: posting live',
        '  - **Fifth item**',
        '  - **Sixth item**',
        '- **Other:** stuff',
    ].join('\n')
);

// CONTEXT.md (updated heading variant)
const CONTEXT_URGENT = path.join(TMP, 'CONTEXT_URGENT.md');
fs.writeFileSync(
    CONTEXT_URGENT,
    [
        '# Context',
        '',
        '- **Open Items & Urgent Catches:**',
        '  - **Claude Code token expiring** — renew today',
        '  - **Turn90 RLS check**: pending',
        '  - **Resolved flag** (Resolved Dec 19)',
        '- **Next Section:** done',
    ].join('\n')
);

// Git repos: one dirty with important + low-signal commits, one non-git dir, one missing.
const git = (dir, ...args) =>
    execFileSync('git', ['-C', dir, ...args], {
        stdio: 'pipe',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
const REPO = path.join(TMP, 'RepoA');
fs.mkdirSync(path.join(REPO, 'mac-daemon'), { recursive: true });
fs.mkdirSync(path.join(REPO, 'render-webapp', 'src', 'lib'), { recursive: true });
git(REPO, 'init', '-q');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'a');
fs.writeFileSync(path.join(REPO, 'mac-daemon', 'sync.js'), '//');
fs.writeFileSync(path.join(REPO, 'render-webapp', 'src', 'lib', 'fallback-calendar.json'), '{}');
git(REPO, 'add', '.');
git(REPO, 'commit', '-q', '-m', 'feat: ship the thing');
fs.writeFileSync(path.join(REPO, 'b.txt'), 'b');
git(REPO, 'add', 'b.txt');
git(REPO, 'commit', '-q', '-m', 'chore(webapp): sync fallback-todos snapshot');
fs.writeFileSync(path.join(REPO, 'c.txt'), 'c');
git(REPO, 'add', 'c.txt');
git(REPO, 'commit', '-q', '-m', 'fix(auth): enforce RLS policy on sponsor table');
fs.writeFileSync(path.join(REPO, 'd.txt'), 'd');
git(REPO, 'add', 'd.txt');
git(REPO, 'commit', '-q', '-m', 'docs(context): record today notes');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'changed');
fs.writeFileSync(path.join(REPO, 'new.txt'), 'n');
fs.writeFileSync(path.join(REPO, '.DS_Store'), 'x');
fs.writeFileSync(path.join(REPO, 'mac-daemon', 'state.json'), '{}');
fs.writeFileSync(path.join(REPO, 'render-webapp', 'src', 'lib', 'fallback-calendar.json'), '{"x":1}');

const NOT_GIT = path.join(TMP, 'NotGit');
fs.mkdirSync(NOT_GIT);
const REPOS = [
    { name: 'RepoA', dir: REPO, area: 'Turn90' },
    { name: 'NotGit', dir: NOT_GIT, area: 'Turn90' },
    { name: 'Missing', dir: path.join(TMP, 'nope'), area: '843FC & SYNAPSE' },
];

// Docs fixture dir (duplicates + noise)
const DOC_DIR_1 = path.join(TMP, 'docs1');
const DOC_DIR_2 = path.join(TMP, 'docs2');
fs.mkdirSync(DOC_DIR_1, { recursive: true });
fs.mkdirSync(DOC_DIR_2, { recursive: true });
for (const [dir, name] of [
    [DOC_DIR_1, 'First_Shift_Monday_Points_SOP.pdf'],
    [DOC_DIR_2, 'First_Shift_Monday_Points_SOP.docx'],
    [DOC_DIR_1, 'Master_Ecosystem_Change_Log_2026-12-19.pdf'],
    [DOC_DIR_1, 'First_Shift_Pay_Report_2026-12-14_to_2026-12-18.pdf'],
    [DOC_DIR_1, 'WIN_Assessment_SOP.pdf'],
    [DOC_DIR_2, 'WIN_Assessment_SOP.pdf'],
    [DOC_DIR_1, 'Pending_Charge_Policy.docx'],
    [DOC_DIR_1, 'Placement_Analysis_2026-12-19.pdf'],
]) {
    fs.writeFileSync(path.join(dir, name), 'fixture');
}

// Mock Supabase (chainable + thenable).
function mockSupabase(tables) {
    return {
        from(table) {
            const filters = {};
            const q = {
                select: () => q,
                eq: (k, v) => ((filters[k] = v), q),
                not: () => q,
                gte: () => q,
                lt: () => q,
                order: () => q,
                limit: () => q,
                then: (res, rej) =>
                    Promise.resolve({
                        data: (tables[table] || []).filter((r) => !filters.status || r.status === filters.status),
                        error: null,
                    }).then(res, rej),
            };
            return q;
        },
    };
}
const SB = mockSupabase({
    agent_jobs: [
        { id: 'j1', job_type: 'gmail_draft', title: 'Reply to sponsor about gala', status: 'needs_approval', created_at: iso(1000) },
        { id: 'j2', job_type: 'slack_draft', title: 'Ping Center Director', status: 'needs_approval', created_at: iso(2000) },
        { id: 'j3', job_type: 'blog_post', title: '843FC post one', status: 'executed', executed_at: iso(5000), execution_result: { action: 'published' } },
        { id: 'j4', job_type: 'blog_post', title: '843FC post two', status: 'executed', executed_at: iso(4000), execution_result: { action: 'published' } },
        { id: 'j5', job_type: 'rerun_coworker', title: 'AppSumo Daily Scout - 2026-12-19', status: 'executed', executed_at: iso(3500), execution_result: {} },
        { id: 'j6', job_type: 'email_draft', title: 'Reply: Signed MOU', status: 'executed', executed_at: iso(3000), execution_result: { action: 'gmail_sent' } },
        { id: 'j7', job_type: 'code_change', title: 'Turn90 RLS supervision query layer', status: 'executed', executed_at: iso(2500), execution_result: {} },
    ],
    tasks: [
        { id: 't1', title: 'Order 9x12 white envelopes', list_name: 'Inbox', status: 'completed', updated_at: iso(4000) },
        { id: 't2', title: 'Call SYNAPSE vendor', list_name: 'Inbox', status: 'completed', updated_at: iso(3000) },
    ],
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
(async () => {
    await test('scanAntigravityChats parses, cleans, classifies, and filters chats', () => {
        const chats = dc.scanAntigravityChats(WINDOW, { brainDir: BRAIN });
        const ids = chats.map((c) => c.id);
        assert.deepStrictEqual(ids.sort(), ['conv-done', 'conv-open', 'conv-running', 'conv-sched'].sort());
        const byId = Object.fromEntries(chats.map((c) => [c.id, c]));

        const done = byId['conv-done'];
        assert.strictEqual(done.status, 'done');
        assert.strictEqual(done.firstAsk, 'Fix the Trello sync bug');
        assert.strictEqual(done.latestAsk, 'Also add a regression test');
        assert.ok(!/ADDITIONAL_METADATA|secret meta/.test(done.latestAsk));
        assert.strictEqual(done.turnCountInWindow, 2);
        assert.strictEqual(done.outcomeSummary, 'Summary');
        assert.strictEqual(done.isScheduledAutomation, false);
        assert.strictEqual(byId['conv-open'].status, 'open');
        assert.strictEqual(byId['conv-sched'].isScheduledAutomation, true);
        assert.deepStrictEqual(dc.scanAntigravityChats(WINDOW, { brainDir: path.join(TMP, 'no-brain') }), []);
    });

    await test('isImportantCommit and cleanCommitSubject filter noise and humanize titles', () => {
        assert.strictEqual(dc.isImportantCommit({ subject: 'feat(first-shift): add pay sign-off' }), true);
        assert.strictEqual(dc.isImportantCommit({ subject: 'fix(auth): remove hardcoded PINs' }), true);
        assert.strictEqual(dc.isImportantCommit({ subject: 'chore(security): tighten RLS grants' }), true);
        assert.strictEqual(dc.isImportantCommit({ subject: 'Version 1.2.0: integrate 90-Day Journal' }), true);
        assert.strictEqual(dc.isImportantCommit({ subject: 'chore(webapp): sync fallback-todos snapshot' }), false);
        assert.strictEqual(dc.isImportantCommit({ subject: 'test: add unit tests for helper' }), false);
        assert.strictEqual(dc.isImportantCommit({ subject: 'docs(context): update open flags' }), false);
        assert.strictEqual(dc.isImportantCommit({ subject: 'Merge branch main' }), false);

        assert.strictEqual(dc.cleanCommitSubject('feat(first-shift): add pay sign-off'), 'Add pay sign-off');
        assert.strictEqual(dc.cleanCommitSubject('fix(auth): enforce sponsor RLS'), 'Enforce community support RLS');
        assert.strictEqual(dc.cleanCommitSubject('Version 1.2.0: integrate 90-Day Journal'), 'Version 1.2.0: integrate 90-Day Journal');
    });

    await test('dedupeImportantDocs collapses pdf/docx/mirrors and drops routine reports', () => {
        const docs = dc.scanDocs(WINDOW, [
            { dir: DOC_DIR_1, depth: 0 },
            { dir: DOC_DIR_2, depth: 0 },
        ]);
        const unique = dc.dedupeImportantDocs(docs);
        const names = unique.map((d) => d.displayName).sort();
        assert.deepStrictEqual(names, [
            'First Shift Monday Points SOP',
            'Pending Charge Policy',
            'Placement Analysis 2026-12-19',
            'WIN Assessment SOP',
        ]);
    });

    await test('readContextOpenFlags matches both Open Items heading styles', () => {
        assert.deepStrictEqual(dc.readContextOpenFlags(CONTEXT), [
            'Renew 843FC insurance',
            'Follow up with Center Director on scorecard',
            'Hire ops coordinator',
            'Fifth item',
        ]);
        assert.deepStrictEqual(dc.readContextOpenFlags(CONTEXT_URGENT), [
            'Claude Code token expiring',
            'Turn90 RLS check',
        ]);
        assert.deepStrictEqual(dc.readContextOpenFlags(path.join(TMP, 'missing.md')), []);
    });

    await test('scanDirtyRepos ignores state.json, fallback-calendar.json, and .DS_Store', async () => {
        const dirty = await dc.scanDirtyRepos(REPOS);
        assert.deepStrictEqual(dirty, [{ name: 'RepoA', modifiedCount: 1, untrackedCount: 1, totalFiles: 2 }]);
    });

    await test('fetchPendingApprovals handles missing supabase and mocked rows', async () => {
        assert.deepStrictEqual(await dc.fetchPendingApprovals(null), { count: 0, items: [], error: 'no_supabase' });
        const res = await dc.fetchPendingApprovals(SB);
        assert.strictEqual(res.count, 2);
    });

    await test('buildDailyChangelog renders concise executive overview without tasks or chat spam', async () => {
        const log = await dc.buildDailyChangelog({
            now: WINDOW.end,
            supabase: SB,
            repos: REPOS,
            docDirs: [
                { dir: DOC_DIR_1, depth: 0 },
                { dir: DOC_DIR_2, depth: 0 },
            ],
            brainDir: BRAIN,
            contextPath: CONTEXT_URGENT,
        });
        const md = log.markdown;
        assert.ok(log.title.startsWith('K2 Daily Digest — '), log.title);
        assert.ok(md.includes('## 🤖 K2 Daily Digest — '));
        assert.ok(md.includes('### ⭐ Important Changes'));
        assert.ok(md.includes('### 👀 Needs Attention'));

        // Important commits included, humanized, no raw hashes, no low-signal commits.
        assert.ok(md.includes('**Turn90:** Enforce RLS policy on community support table'), md);
        assert.ok(md.includes('**Turn90:** Ship the thing'), md);
        assert.ok(!/fallback-todos|record today notes/i.test(md), md);
        assert.ok(!/`[0-9a-f]{7}`/.test(md), md);

        // Blog posts collapsed; routine scout & executed email_draft excluded; code_change kept.
        assert.ok(md.includes('**843FC & SYNAPSE:** Published/scheduled 2 blog posts'), md);
        assert.ok(md.includes('**Turn90:** Turn90 RLS supervision query layer'), md);
        assert.ok(!/Daily Scout|Reply: Signed MOU/i.test(md), md);

        // Docs consolidated into 1 line with noise filtered out.
        assert.strictEqual((md.match(/\*\*Docs & SOPs:\*\*/g) || []).length, 1, md);
        assert.ok(md.includes('_(+1 more)_'), md);
        assert.ok(!/Change Log|Pay Report/i.test(md), md);

        // Completed tasks & chat transcripts completely omitted from markdown.
        assert.ok(!/What You Asked K2 Today|Open K2 chat|Order 9x12|Call SYNAPSE vendor|task\(s\) done/i.test(md), md);

        // Needs Attention compact summary present & sanitized.
        assert.ok(md.includes('🔔 **2 1-Tap Approval(s) waiting:** Reply to community support about gala; Ping Center Director'), md);
        assert.ok(md.includes('🔧 **Uncommitted repo work:** **RepoA** (2 files)'), md);
        assert.ok(md.includes('📌 **Open flags:** Claude Code token expiring · Turn90 RLS check'), md);

        assert.strictEqual(log.counts.commits, 2);
        assert.strictEqual(log.counts.tasks, 0);
        assert.strictEqual(log.counts.docs, 4);
        assert.strictEqual(log.counts.pendingApprovals, 2);
        assert.deepStrictEqual(log.errors, [], `non-git/missing repos must not be errors: ${log.errors}`);
    });

    await test('buildDailyChangelog empty-state + inbox clear', async () => {
        const log = await dc.buildDailyChangelog({
            now: WINDOW.end,
            supabase: mockSupabase({}),
            repos: [],
            docDirs: [],
            brainDir: path.join(TMP, 'no-brain'),
            contextPath: path.join(TMP, 'missing.md'),
        });
        assert.ok(log.markdown.includes('- _No major code, automation, or SOP changes recorded today._'));
        assert.ok(log.markdown.includes('- ✅ **Inbox & repos clear** (0 approvals waiting).'));
    });

    await test('dual-routing invariant: daily_changelog is Trello Today read-only, not a Trello brief', () => {
        const trelloSync = require('./trello-sync');
        assert.strictEqual(trelloSync.TODAY_READONLY_JOB_TYPES.has('daily_changelog'), true);
        assert.strictEqual(trelloSync.BRIEF_JOB_TYPES.includes('daily_changelog'), false);
    });

    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\n${passed} test(s) passed${process.exitCode ? ' — FAILURES above' : ''}.`);
    process.exit(process.exitCode || 0);
})();
