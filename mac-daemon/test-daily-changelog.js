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

// CONTEXT.md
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

// Git repos: one dirty with a fresh commit, one non-git dir, one missing.
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const REPO = path.join(TMP, 'RepoA');
fs.mkdirSync(path.join(REPO, 'mac-daemon'), { recursive: true });
git(REPO, 'init', '-q');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'a');
fs.writeFileSync(path.join(REPO, 'mac-daemon', 'sync.js'), '//');
git(REPO, 'add', '.');
git(REPO, 'commit', '-q', '-m', 'feat: ship the thing');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'changed');
fs.writeFileSync(path.join(REPO, 'new.txt'), 'n');
fs.writeFileSync(path.join(REPO, '.DS_Store'), 'x');
fs.writeFileSync(path.join(REPO, 'mac-daemon', 'state.json'), '{}');
const NOT_GIT = path.join(TMP, 'NotGit');
fs.mkdirSync(NOT_GIT);
const REPOS = [
    { name: 'RepoA', dir: REPO, area: 'Turn90' },
    { name: 'NotGit', dir: NOT_GIT, area: 'Turn90' },
    { name: 'Missing', dir: path.join(TMP, 'nope'), area: '843FC & SYNAPSE' },
];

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
                then: (res, rej) => Promise.resolve({ data: (tables[table] || []).filter((r) => !filters.status || r.status === filters.status), error: null }).then(res, rej),
            };
            return q;
        },
    };
}
const SB = mockSupabase({
    agent_jobs: [
        { id: 'j1', job_type: 'gmail_draft', title: 'Reply to sponsor about gala', status: 'needs_approval', created_at: iso(1000) },
        { id: 'j2', job_type: 'slack_draft', title: 'Ping Center Director', status: 'needs_approval', created_at: iso(2000) },
        { id: 'j3', job_type: 'blog_post', title: 'Turn90 graduation recap', status: 'executed', executed_at: iso(5000), execution_result: { action: 'published' } },
    ],
    tasks: [{ id: 't1', title: 'Call SYNAPSE vendor', list_name: 'Inbox', status: 'completed', updated_at: iso(4000) }],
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
        assert.strictEqual(done.totalUserTurns, 2);
        assert.strictEqual(done.outcomeSummary, 'Summary');
        assert.strictEqual(done.isScheduledAutomation, false);

        assert.strictEqual(byId['conv-open'].status, 'open');
        assert.strictEqual(byId['conv-open'].outcomeSummary, 'In progress / awaiting follow-up in Antigravity');
        assert.strictEqual(byId['conv-running'].status, 'open');
        assert.strictEqual(byId['conv-sched'].isScheduledAutomation, true);

        for (let i = 1; i < chats.length; i++) assert.ok(chats[i - 1].lastActiveAt <= chats[i].lastActiveAt, 'sorted ascending');
        assert.deepStrictEqual(dc.scanAntigravityChats(WINDOW, { brainDir: path.join(TMP, 'no-brain') }), []);
    });

    await test('outcomeSummary strips markdown links/bold/backticks and clips to first sentence', () => {
        const dir = path.join(TMP, 'brain2');
        writeTranscript(dir, 'c', [user('x', 1000), plannerFinal('**Updated** [the file](file:///a/b.js) and `fixed` it. Second sentence.', 500)]);
        const [c] = dc.scanAntigravityChats(WINDOW, { brainDir: dir });
        assert.strictEqual(c.outcomeSummary, 'Updated the file and fixed it.');
    });

    await test('readContextOpenFlags returns up to 4 unresolved Open Items', () => {
        assert.deepStrictEqual(dc.readContextOpenFlags(CONTEXT), [
            'Renew 843FC insurance',
            'Follow up with Center Director on scorecard',
            'Hire ops coordinator',
            'Fifth item',
        ]);
        assert.deepStrictEqual(dc.readContextOpenFlags(path.join(TMP, 'missing.md')), []);
    });

    await test('scanDirtyRepos counts modified/untracked, ignores noise, skips non-git', async () => {
        const dirty = await dc.scanDirtyRepos(REPOS);
        assert.deepStrictEqual(dirty, [{ name: 'RepoA', modifiedCount: 1, untrackedCount: 1, totalFiles: 2 }]);
    });

    await test('fetchPendingApprovals handles missing supabase and mocked rows', async () => {
        assert.deepStrictEqual(await dc.fetchPendingApprovals(null), { count: 0, items: [], error: 'no_supabase' });
        const res = await dc.fetchPendingApprovals(SB);
        assert.strictEqual(res.count, 2);
    });

    await test('buildDailyChangelog renders the K2 Daily Digest', async () => {
        const log = await dc.buildDailyChangelog({ now: WINDOW.end, supabase: SB, repos: REPOS, docDirs: [], brainDir: BRAIN, contextPath: CONTEXT });
        const md = log.markdown;
        assert.ok(log.title.startsWith('K2 Daily Digest — '), log.title);
        assert.ok(md.includes('## 🤖 K2 Daily Digest — '));
        assert.ok(md.includes('### 💬 What You Asked K2 Today'));
        assert.ok(md.includes('### 👀 Waiting on You & Open Loops'));
        assert.ok(md.includes('- ✅ **"Also add a regression test"** _(2 prompts)_ — Summary'), md);
        assert.ok(md.includes('- ⏳ **"Draft the board memo"** — In progress / awaiting follow-up in Antigravity'));
        assert.ok(md.includes('⏰ **"Run the weekly Saturday Google AI Ultra'));
        assert.ok(md.includes('- ⏳ **Open K2 chat:** "Draft the board memo"'));
        assert.ok(md.includes('- ⏳ **Open K2 chat:** "Refactor the SYNAPSE login"'));
        assert.ok(md.includes('- 🔔 **2 1-Tap Approval(s) waiting:** `[gmail_draft]` Reply to community support about gala; `[slack_draft]` Ping Center Director'), md);
        assert.ok(md.includes('- 🔧 **Uncommitted repo work:** **RepoA** (2 files)'));
        assert.ok(md.includes('- 📌 **Active flag:** Renew 843FC insurance'));
        assert.strictEqual((md.match(/📌 \*\*Active flag:\*\*/g) || []).length, 3);
        assert.ok(/_Window: .* · 4 K2 chat\(s\) · 1 commit\(s\) · 1 AI job\(s\) · 1 task\(s\) done · 2 waiting on you_/.test(md), md);
        assert.ok(md.includes('### Turn90'));
        assert.ok(/\*\*RepoA\*\* `[0-9a-f]+` feat: ship the thing/.test(md));
        assert.ok(md.includes('🤖 Turn90 graduation recap _(blog_post · published)_'));
        assert.ok(md.includes('### 843FC & SYNAPSE') && md.includes('✅ Call SYNAPSE vendor'));
        assert.ok(!/QA review the uncommitted/.test(md));

        assert.deepStrictEqual(
            { chats: log.counts.chats, openChats: log.counts.openChats, pendingApprovals: log.counts.pendingApprovals, dirtyRepos: log.counts.dirtyRepos, commits: log.counts.commits },
            { chats: 4, openChats: 2, pendingApprovals: 2, dirtyRepos: 1, commits: 1 }
        );
        assert.strictEqual(log.chats.length, 4);
        assert.ok(log.openLoops && Array.isArray(log.openLoops.contextOpenItems));
        assert.deepStrictEqual(log.errors, [], `non-git/missing repos must not be errors: ${log.errors}`);
        for (const k of ['title', 'markdown', 'sections', 'counts', 'dateIso', 'window', 'errors']) assert.ok(k in log, k);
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
        assert.ok(log.markdown.includes('- _No direct Antigravity chat sessions recorded in this window._'));
        assert.ok(log.markdown.includes('- ✅ **1-Tap Approvals:** Inbox clear (0 waiting).'));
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
