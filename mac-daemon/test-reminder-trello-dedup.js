'use strict';

/**
 * Unit tests — Apple Reminders ⇄ Supabase ⇄ Trello duplicate prevention.
 *
 *  1. Concurrent syncTaskToSupabase() calls for the same apple_reminder_id → 1 row (in-process queue).
 *  2. Email-sourced row + Apple Reminder with the same (normalized) title merge into 1 row, both orders,
 *     keeping source 'email' and apple_reminder_id 'REM-1'.
 *  3. syncTrelloBoard() never creates a second card for duplicate rows (shared apple_reminder_id or
 *     normalized title), nor when an open card with that title already exists.
 *
 * Fully offline: @supabase/supabase-js is stubbed (createClient → in-memory mock from test-mocks.js),
 * Trello REST is a fake global.fetch, and trello-map.json is a temp file. Never touches live data.
 *
 *   node test-reminder-trello-dedup.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-trello-dedup-'));
const MAP_PATH = path.join(TMP_DIR, 'trello-map.json');
process.env.TRELLO_MAP_PATH = MAP_PATH;
// Set before any module loads dotenv (dotenv never overrides existing env vars) → no live credentials used.
process.env.SUPABASE_URL = 'http://supabase.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.TRELLO_API_KEY = 'k';
process.env.TRELLO_TOKEN = 't';

const { createMockSupabase, stubModule, createHarness } = require('./test-mocks');

// ---------------------------------------------------------------------------
// Supabase: swappable in-memory mock behind a stable client object.
// Adds ilike / range / is (post-filters on select results) and a small async delay per query so
// un-serialized callers WOULD interleave SELECT-then-INSERT.
// ---------------------------------------------------------------------------
let current = createMockSupabase({ tasks: [] });
function wrapBuilder(builder) {
    const post = [];
    let rangeArgs = null;
    builder.ilike = (col, pattern) => {
        const want = String(pattern).replace(/\\([\\%_])/g, '$1').toLowerCase();
        post.push((r) => String(r[col] ?? '').toLowerCase() === want);
        return builder;
    };
    builder.is = (col, val) => {
        post.push((r) => (r[col] ?? null) === val);
        return builder;
    };
    builder.range = (from, to) => {
        rangeArgs = [from, to];
        return builder;
    };
    const origThen = builder.then;
    builder.then = (resolve, reject) =>
        setTimeout(
            () =>
                origThen.call(
                    builder,
                    (res) => {
                        if (res && Array.isArray(res.data)) {
                            let data = res.data.filter((r) => post.every((f) => f(r)));
                            if (rangeArgs) data = data.slice(rangeArgs[0], rangeArgs[1] + 1);
                            res = { ...res, data };
                        }
                        resolve(res);
                    },
                    reject
                ),
            2
        );
    return builder;
}
const client = {
    from: (t) => wrapBuilder(current.from(t)),
    channel: () => ({ on() { return this; }, subscribe() { return this; } }),
};
stubModule('@supabase/supabase-js', { createClient: () => client });

const { syncTaskToSupabase, normalizeTaskTitle } = require('./supabase');
const ts = require('./trello-sync');

const h = createHarness('test-reminder-trello-dedup');

// ---------------------------------------------------------------------------
// Fake Trello REST API
// ---------------------------------------------------------------------------
const trello = { cards: [], posts: [] };
let cardSeq = 0;
global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const p = u.pathname.replace(/^\/1/, '');
    const body = init.body ? JSON.parse(init.body) : {};
    const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (u.hostname !== 'api.trello.com') throw new Error(`unexpected network call: ${url}`);
    if (method === 'GET' && p === '/boards/board1/cards') return json(trello.cards.map((c) => ({ ...c })));
    if (method === 'POST' && p === '/cards') {
        const card = { id: `card${++cardSeq}`, name: body.name, desc: body.desc, idList: body.idList, closed: false, dueComplete: false, labels: [] };
        trello.cards.push(card);
        trello.posts.push(body);
        return json(card);
    }
    const m = /^\/cards\/([^/]+)$/.exec(p);
    if (method === 'PUT' && m) {
        const card = trello.cards.find((c) => c.id === m[1]);
        if (card) Object.assign(card, body);
        return json(card || {});
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => `no route ${method} ${p}` };
};

function resetTrello(cards = [], cardsByTaskId = {}) {
    trello.cards = cards.map((c) => ({ closed: false, dueComplete: false, labels: [], desc: '', ...c }));
    trello.posts = [];
    fs.writeFileSync(
        MAP_PATH,
        JSON.stringify({
            board: { id: 'board1' },
            lists: { inbox: 'listInbox', done: 'listDone' },
            cardsByTaskId,
            cardsByJobId: {},
        })
    );
}
const readMap = () => JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'));

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (minAgo) => new Date(Date.now() - minAgo * 60_000).toISOString();
const taskRow = (n, title, extra = {}) => ({
    id: uuid(n),
    title,
    description: '',
    list_name: 'General',
    status: 'pending',
    source: 'apple-reminders',
    apple_reminder_id: null,
    created_at: iso(100 - n),
    ...extra,
});

(async () => {
    await h.test('0. normalizeTaskTitle', async () => {
        h.check('strips !, #tags, [⏱ Nm], punctuation', normalizeTaskTitle('  Call Bob!!! #work [⏱ 15m] — re: budget?') === 'call bob re budget', normalizeTaskTitle('  Call Bob!!! #work [⏱ 15m] — re: budget?'));
        h.check('null-safe', normalizeTaskTitle(null) === '');
    });

    // -----------------------------------------------------------------------
    await h.test('1. Concurrent syncTaskToSupabase with the same apple_reminder_id → 1 row', async () => {
        current = createMockSupabase({ tasks: [] });
        const t = { id: 'REM-1', title: 'Buy milk', description: '', listName: 'General', status: 'pending', source: 'apple-reminders' };
        const [a, b, c] = await Promise.all([syncTaskToSupabase({ ...t }, 'REM-1'), syncTaskToSupabase({ ...t }, 'REM-1'), syncTaskToSupabase({ ...t })]);
        h.check('exactly 1 row', current.tables.tasks.length === 1, JSON.stringify(current.tables.tasks));
        h.check('1 insert op', current.ops.filter((o) => o.action === 'insert').length === 1);
        h.check('all callers got the same row', a && b && c && a.id === b.id && b.id === c.id);
        h.check('row linked to REM-1', current.tables.tasks[0].apple_reminder_id === 'REM-1');

        // A completed row is never resurrected to pending (nor duplicated).
        current.tables.tasks[0].status = 'completed';
        const r = await syncTaskToSupabase({ ...t }, 'REM-1');
        h.check('completed row stays completed', current.tables.tasks[0].status === 'completed' && r && r.status === 'completed');
        h.check('still 1 row', current.tables.tasks.length === 1);
    });

    // -----------------------------------------------------------------------
    await h.test('2a. email row, then Apple Reminder with same normalized title → 1 merged row', async () => {
        current = createMockSupabase({ tasks: [] });
        await syncTaskToSupabase({ title: 'Email Dana about budget', description: 'From: dana@example.org — rich context', listName: 'General', source: 'email' });
        await syncTaskToSupabase({ id: 'REM-1', title: 'Email Dana about budget!', description: '', listName: 'General', status: 'pending', source: 'apple-reminders' }, 'REM-1');
        const rows = current.tables.tasks;
        h.check('exactly 1 row', rows.length === 1, JSON.stringify(rows));
        h.check("source stays 'email'", rows[0]?.source === 'email', rows[0]?.source);
        h.check('apple_reminder_id linked to REM-1', rows[0]?.apple_reminder_id === 'REM-1', rows[0]?.apple_reminder_id);
        h.check('rich description preserved', rows[0]?.description === 'From: dana@example.org — rich context');
    });

    await h.test('2b. Apple Reminder row, then email with same title → 1 merged row', async () => {
        current = createMockSupabase({ tasks: [] });
        await syncTaskToSupabase({ id: 'REM-1', title: 'Email Dana about budget', description: '', listName: 'General', status: 'pending', source: 'apple-reminders' }, 'REM-1');
        await syncTaskToSupabase({ title: 'email dana about budget', description: 'From: dana@example.org', listName: 'General', source: 'email' });
        const rows = current.tables.tasks;
        h.check('exactly 1 row', rows.length === 1, JSON.stringify(rows));
        h.check("source 'email'", rows[0]?.source === 'email', rows[0]?.source);
        h.check('apple_reminder_id REM-1 NOT overwritten with null', rows[0]?.apple_reminder_id === 'REM-1', rows[0]?.apple_reminder_id);
    });

    await h.test('2c. non-Apple caller with a bare id does not set apple_reminder_id', async () => {
        current = createMockSupabase({ tasks: [] });
        await syncTaskToSupabase({ id: 'slack-msg-123', title: 'Reply to Kat', listName: 'General', source: 'slack' });
        h.check('apple_reminder_id is null', current.tables.tasks[0]?.apple_reminder_id === null, current.tables.tasks[0]?.apple_reminder_id);
    });

    // -----------------------------------------------------------------------
    await h.test('3a. two unmapped pending rows sharing an apple_reminder_id → 1 Trello card', async () => {
        current = createMockSupabase({
            tasks: [taskRow(1, 'Renew car registration', { apple_reminder_id: 'REM-9' }), taskRow(2, 'Renew registration (car)', { apple_reminder_id: 'REM-9' })],
        });
        resetTrello();
        const r = await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('1 card created', trello.posts.length === 1 && r.createdInTrello === 1, JSON.stringify(r));
        h.check('second row not mapped to a new card', Object.keys(readMap().cardsByTaskId).length === 1);
        h.check('no rows force-completed', current.tables.tasks.every((t) => t.status === 'pending'));
        await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('next pass still creates nothing', trello.posts.length === 1);
    });

    await h.test('3b. two unmapped pending rows with the same normalized title → 1 Trello card', async () => {
        current = createMockSupabase({
            tasks: [taskRow(1, 'Call the plumber!', { source: 'email' }), taskRow(2, 'call the plumber', { apple_reminder_id: 'REM-7' })],
        });
        resetTrello();
        const r = await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('1 card created', trello.posts.length === 1 && r.createdInTrello === 1, JSON.stringify(r));
    });

    await h.test('3c. open unmapped card with that normalized title already on the board → 0 cards, task linked', async () => {
        current = createMockSupabase({ tasks: [taskRow(1, 'Call the plumber', { apple_reminder_id: 'REM-7' }), taskRow(2, 'CALL THE PLUMBER!!')] });
        resetTrello([{ id: 'cardExisting', name: 'Call the plumber', idList: 'listWaiting' }]);
        const r = await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('0 cards created', trello.posts.length === 0, JSON.stringify(trello.posts));
        const mapped = readMap().cardsByTaskId;
        h.check('first task linked to the existing card', mapped[uuid(1)] === 'cardExisting', JSON.stringify(mapped));
        h.check('second task not mapped (suppressed)', !mapped[uuid(2)]);
        h.check('result counts', r.linkedToExistingCard === 1 && r.suppressedDuplicates === 1, JSON.stringify(r));
    });

    await h.test('3d. open card already mapped to another task → 0 cards for the duplicate', async () => {
        current = createMockSupabase({ tasks: [taskRow(1, 'Pay water bill', { apple_reminder_id: 'REM-1' }), taskRow(2, 'Pay water bill!', { source: 'email' })] });
        resetTrello([{ id: 'cardA', name: 'Pay water bill', idList: 'listInbox', desc: `taskId: ${uuid(1)}` }], { [uuid(1)]: 'cardA' });
        await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('0 cards created', trello.posts.length === 0, JSON.stringify(trello.posts));
    });

    await h.test('3e. pending row whose apple_reminder_id belongs to an already-carded task (card Done) → 0 cards', async () => {
        current = createMockSupabase({
            tasks: [taskRow(1, 'Book dentist', { apple_reminder_id: 'REM-5', status: 'completed' }), taskRow(2, 'Book dentist appointment', { apple_reminder_id: 'REM-5' })],
        });
        resetTrello([{ id: 'cardD', name: 'Book dentist', idList: 'listDone', dueComplete: true, desc: `taskId: ${uuid(1)}` }], { [uuid(1)]: 'cardD' });
        await ts.syncTrelloBoard({ includeApprovals: false });
        h.check('0 cards created', trello.posts.length === 0, JSON.stringify(trello.posts));
    });

    h.finish();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
