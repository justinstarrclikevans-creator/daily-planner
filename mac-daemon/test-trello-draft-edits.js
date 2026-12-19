'use strict';

/**
 * Unit tests — Card A2: Trello in-card draft edits → Supabase (never overwritten, always applied before send).
 * Fully offline: mocked Supabase (test-mocks.js) + mocked Trello REST (global.fetch) + temp trello-map.json.
 *
 *   node test-trello-draft-edits.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Point trello-sync at a temp map BEFORE requiring it (never touch the live trello-map.json).
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'trello-draft-edits-'));
const MAP_PATH = path.join(TMP_DIR, 'trello-map.json');
process.env.TRELLO_MAP_PATH = MAP_PATH;
fs.writeFileSync(
    MAP_PATH,
    JSON.stringify({
        board: { id: 'board1' },
        lists: { done: 'listDone', today: 'listToday', needsApproval: 'listNA', approved: 'listAP' },
        cardsByJobId: {},
        approvalCommentsSince: new Date().toISOString(),
    })
);

const { createMockSupabase, createHarness } = require('./test-mocks');
const ts = require('./trello-sync');
const { parseRerunEmailDraft } = require('./rerun');

const h = createHarness('test-trello-draft-edits');
const CREDS = { key: 'k', token: 't' };

// ---------------------------------------------------------------------------
// Fake Trello REST API
// ---------------------------------------------------------------------------
const trello = { cards: [], puts: [], posts: [], comments: [] };
let cardSeq = 0;
global.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const p = u.pathname.replace(/^\/1/, '');
    const body = init.body ? JSON.parse(init.body) : {};
    const json = (data) => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) });
    if (method === 'GET' && p === '/boards/board1/lists') {
        return json([
            { id: 'listNA', name: 'Needs Approval (1-Tap)', closed: false },
            { id: 'listAP', name: 'Approved / Send', closed: false },
            { id: 'listToday', name: '🎯 Today (Max 5)', closed: false },
            { id: 'listDone', name: 'Done', closed: false },
        ]);
    }
    if (method === 'GET' && p === '/boards/board1/cards') return json(trello.cards.map((c) => ({ ...c })));
    if (method === 'GET' && p === '/boards/board1/actions') return json([]);
    if (method === 'POST' && p === '/cards') {
        const card = { id: `card${++cardSeq}`, name: body.name, desc: body.desc, idList: body.idList, closed: false, dueComplete: false, labels: [] };
        trello.cards.push(card);
        trello.posts.push({ path: p, body });
        return json(card);
    }
    let m = /^\/cards\/([^/]+)\/actions\/comments$/.exec(p);
    if (method === 'POST' && m) {
        trello.comments.push({ cardId: m[1], text: body.text });
        return json({ id: `c${trello.comments.length}` });
    }
    m = /^\/cards\/([^/]+)$/.exec(p);
    if (method === 'PUT' && m) {
        const card = trello.cards.find((c) => c.id === m[1]);
        trello.puts.push({ cardId: m[1], body });
        if (card) Object.assign(card, body);
        return json(card || {});
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => `no route ${method} ${p}` };
};

function cardForJob(jobId) {
    const ref = (JSON.parse(fs.readFileSync(MAP_PATH, 'utf8')).cardsByJobId || {})[jobId];
    return trello.cards.find((c) => c.id === String(ref || '').split('/').pop());
}

function editCard(card, edits) {
    let d = card.desc;
    for (const [from, to] of edits) {
        if (!d.includes(from)) throw new Error(`edit anchor not found: ${from}`);
        d = d.replace(from, to);
    }
    card.desc = d;
}

const iso = (minAgo) => new Date(Date.now() - minAgo * 60_000).toISOString();

function emailJob(id, overrides = {}) {
    return {
        id,
        job_type: 'email_draft',
        title: 'Re: Friday schedule',
        prompt: '',
        status: 'needs_approval',
        output_markdown: '**To:** director@turnninety.com\n**Subject:** Re: Friday schedule\n\n---\n\nHi,\n\nThanks for the note — Friday works.\n\nJustin',
        output_payload: {
            to: 'director@turnninety.com',
            cc: '',
            subject: 'Re: Friday schedule',
            body: 'Hi,\n\nThanks for the note — Friday works.\n\nJustin',
            accountEmail: 'justin@turnninety.com',
            source: 'turn90_email_triage',
            inboundFrom: 'Director <director@turnninety.com>',
            inboundExcerpt: 'Can we move the meeting to Friday?',
        },
        revision_feedback: '',
        created_at: iso(30),
        updated_at: iso(30),
        ...overrides,
    };
}

(async () => {
    // -----------------------------------------------------------------------
    await h.test('1. Email reply edited in Needs Approval (1-Tap), kept there across 2 poll cycles', async () => {
        const jobId = '11111111-1111-4111-8111-111111111111';
        const sb = createMockSupabase({ agent_jobs: [emailJob(jobId)] });

        let r = await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        h.check('poll 0 creates the approval card', r.created === 1, JSON.stringify(r));
        const card = cardForJob(jobId);
        h.check('card is in Needs Approval (1-Tap)', card && card.idList === 'listNA');

        editCard(card, [
            ['**To:** director@turnninety.com', '**To:** newperson@turnninety.com\n**CC (Reply All):** cc1@turnninety.com, cc2@turnninety.com'],
            ['**Subject:** Re: Friday schedule', '**Subject:** Re: Friday schedule (moved to 2pm)'],
            ['Hi,\n\nThanks for the note — Friday works.\n\nJustin', 'Hi team,\n\nFriday at 2pm works — see you then.\n\nJustin'],
        ]);
        const editedDesc = card.desc;
        const putsBefore = trello.puts.length;

        r = await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        const row = sb.tables.agent_jobs.find((j) => j.id === jobId);
        h.check('poll 1: Supabase output_payload.to updated', row.output_payload.to === 'newperson@turnninety.com', row.output_payload.to);
        h.check('poll 1: Supabase output_payload.cc updated', row.output_payload.cc === 'cc1@turnninety.com, cc2@turnninety.com', row.output_payload.cc);
        h.check('poll 1: Supabase output_payload.subject updated', row.output_payload.subject === 'Re: Friday schedule (moved to 2pm)', row.output_payload.subject);
        h.check('poll 1: Supabase output_payload.body updated', row.output_payload.body === 'Hi team,\n\nFriday at 2pm works — see you then.\n\nJustin', JSON.stringify(row.output_payload.body));
        h.check('poll 1: output_markdown rebuilt from edits', /\*\*To:\*\* newperson@turnninety\.com\n\*\*CC:\*\* cc1@/.test(row.output_markdown));
        h.check('poll 1: result counts 1 in-card edit sync', r.cardEdits === 1, JSON.stringify(r));
        h.check(
            'poll 1: card description NOT overwritten',
            card.desc === editedDesc && !trello.puts.slice(putsBefore).some((x) => x.cardId === card.id && 'desc' in x.body)
        );

        const opsAfter1 = sb.ops.filter((o) => o.action === 'update').length;
        r = await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        h.check('poll 2: card description still NOT overwritten', card.desc === editedDesc && !trello.puts.slice(putsBefore).some((x) => x.cardId === card.id && 'desc' in x.body));
        h.check('poll 2: no redundant Supabase update', sb.ops.filter((o) => o.action === 'update').length === opsAfter1);
        h.check('poll 2: job still needs_approval', sb.tables.agent_jobs.find((j) => j.id === jobId).status === 'needs_approval');
        const synced = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8')).syncedCardStateByJobId?.[jobId];
        h.check('syncedCardStateByJobId persisted in trello-map.json', synced && synced.descHash === ts.hashCardDesc(editedDesc) && synced.edited === true, JSON.stringify(synced));

        // Supabase updated elsewhere (webapp / @comment) while the card is untouched → Trello gets refreshed.
        const row2 = sb.tables.agent_jobs.find((j) => j.id === jobId);
        row2.output_payload = { ...row2.output_payload, body: 'Webapp-edited body.' };
        row2.updated_at = new Date(Date.now() + 1000).toISOString();
        await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        h.check('newer Supabase draft (webapp edit) refreshes the untouched card', card.desc.includes('Webapp-edited body.'));
        h.check('webapp edit was NOT reverted by the stale card', sb.tables.agent_jobs.find((j) => j.id === jobId).output_payload.body === 'Webapp-edited body.');
    });

    // -----------------------------------------------------------------------
    await h.test('2. Email reply edited and moved to Approved / Send → Supabase updated BEFORE approveAndExecuteJob', async () => {
        const jobId = '22222222-2222-4222-8222-222222222222';
        const sb = createMockSupabase({ agent_jobs: [emailJob(jobId, { title: 'Re: Budget', output_payload: { ...emailJob(jobId).output_payload, subject: 'Re: Budget' } })] });
        await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        const card = cardForJob(jobId);
        editCard(card, [
            ['**To:** director@turnninety.com', '**To:** finance@turnninety.com'],
            ['Thanks for the note — Friday works.', 'Approved — please process the budget today.'],
        ]);
        card.idList = 'listAP'; // Justin drags the card to Approved / Send
        sb.ops.length = 0;

        const r = await ts.syncNeedsApprovalToTrello({ supabase: sb, creds: CREDS, executeInline: false });
        const updates = sb.ops.filter((o) => o.action === 'update' && o.ids.includes(jobId));
        const editIdx = updates.findIndex((o) => o.patch.output_payload);
        const approveIdx = updates.findIndex((o) => o.patch.status === 'approved');
        h.check('edit sync update happened', editIdx >= 0, JSON.stringify(updates));
        h.check('approve update happened', approveIdx >= 0 && r.approved === 1, JSON.stringify(r));
        h.check('edits written BEFORE status → approved', editIdx >= 0 && approveIdx > editIdx);
        const row = sb.tables.agent_jobs.find((j) => j.id === jobId);
        h.check('approved row carries edited To', row.output_payload.to === 'finance@turnninety.com', row.output_payload.to);
        h.check('approved row carries edited body', row.output_payload.body.includes('Approved — please process the budget today.'));
        h.check('approved row status', row.status === 'approved', row.status);
    });

    // -----------------------------------------------------------------------
    await h.test('3. Slack DM recipient + message edited', async () => {
        const jobId = '33333333-3333-4333-8333-333333333333';
        const job = {
            id: jobId,
            job_type: 'slack_message',
            title: 'Slack Kat: follow-up',
            prompt: 'Original message',
            status: 'needs_approval',
            output_markdown: '**Slack DM to:** Kat Norsworthy\n\n---\n\nOriginal message',
            output_payload: { isSlack: true, recipientName: 'Kat Norsworthy', recipientQuery: 'Kat', slackUserId: 'U08DCV62X7D', messageText: 'Original message' },
            created_at: iso(10),
            updated_at: iso(10),
        };
        const sb = createMockSupabase({ agent_jobs: [job] });
        const desc = ts
            .approvalCardDesc(job)
            .replace('**Slack to:** Kat Norsworthy', '**Slack to:** Brenda')
            .replace('\n\nOriginal message', '\n\nHey Brenda — can you confirm the warehouse doors were locked last night?\nThanks!');
        const extracted = ts.extractEditedDraftFromCardDesc(job, desc);
        h.check('extract: recipientName parsed', extracted?.patch.output_payload.recipientName === 'Brenda', JSON.stringify(extracted?.patch.output_payload));
        h.check('extract: recipientEdited: true', extracted?.patch.output_payload.recipientEdited === true);
        const card = { id: 'cardSlack', desc, idList: 'listNA' };
        const kept = await ts.syncCardEditsToSupabaseIfEdited(sb, { ...job }, card, undefined, { stillPending: true, onRecord: () => {} });
        const row = sb.tables.agent_jobs[0];
        h.check('sync returns true (keep card)', kept === true);
        h.check('Supabase recipientName = Brenda', row.output_payload.recipientName === 'Brenda');
        h.check('Supabase recipientEdited = true', row.output_payload.recipientEdited === true);
        h.check(
            'Supabase messageText persisted',
            row.output_payload.messageText === 'Hey Brenda — can you confirm the warehouse doors were locked last night?\nThanks!',
            JSON.stringify(row.output_payload.messageText)
        );
        h.check('output_markdown mirrors the edit', row.output_markdown.startsWith('**Slack DM to:** Brenda'));
    });

    // -----------------------------------------------------------------------
    await h.test('4a. Social reply edited', async () => {
        const jobId = '44444444-4444-4444-8444-444444444444';
        const job = {
            id: jobId,
            job_type: 'social_reply',
            title: 'Bluesky reply',
            prompt: 'When are tryouts?',
            status: 'needs_approval',
            output_markdown: '',
            output_payload: { platform: 'bluesky', channelType: 'mention', senderHandle: 'parent.bsky.social', inboundText: 'When are tryouts?', replyText: 'Tryouts are coming soon!' },
            created_at: iso(5),
            updated_at: iso(5),
        };
        const sb = createMockSupabase({ agent_jobs: [job] });
        const desc = ts.approvalCardDesc(job).replace('Tryouts are coming soon!', 'Thanks for asking! Tryout dates will be posted on 843FC.org — player scholarships are available.');
        await ts.syncCardEditsToSupabaseIfEdited(sb, { ...job }, { id: 'cardSocial', desc }, undefined, { onRecord: () => {} });
        const row = sb.tables.agent_jobs[0];
        h.check(
            'Supabase replyText persisted',
            row.output_payload.replyText === 'Thanks for asking! Tryout dates will be posted on 843FC.org — player scholarships are available.',
            row.output_payload.replyText
        );
        h.check('output_markdown rebuilt', String(row.output_markdown).includes('player scholarships'));
    });

    await h.test('4b. Rerun coworker email draft edited', async () => {
        const jobId = '55555555-5555-4555-8555-555555555555';
        const job = {
            id: jobId,
            job_type: 'rerun_coworker',
            title: 'Partner follow-up',
            prompt: '',
            status: 'needs_approval',
            output_markdown: '**To:** partner@example.org\n**Subject:** Following up\n\nHi Pat,\n\nJust following up on our call.\n\nJustin',
            output_payload: { coworkerName: 'Outreach Coworker' },
            created_at: iso(5),
            updated_at: iso(5),
        };
        const sb = createMockSupabase({ agent_jobs: [job] });
        const before = ts.approvalCardDesc(job);
        h.check('rerun email renders as an email card', before.includes('**Drafted Reply:**'));
        const desc = before.replace('**Subject:** Following up', '**Subject:** Great talking today').replace('Just following up on our call.', 'Great talking today — sending the deck now.');
        await ts.syncCardEditsToSupabaseIfEdited(sb, { ...job }, { id: 'cardRerun', desc }, undefined, { onRecord: () => {} });
        const row = sb.tables.agent_jobs[0];
        h.check('payload.subject persisted', row.output_payload.subject === 'Great talking today', row.output_payload.subject);
        h.check('payload.body persisted', String(row.output_payload.body).includes('sending the deck now'), row.output_payload.body);
        const parsed = parseRerunEmailDraft(row);
        h.check('parseRerunEmailDraft (send path) sees the edited draft', parsed.isEmail && parsed.subject === 'Great talking today' && parsed.body.includes('sending the deck now'), JSON.stringify(parsed));
    });

    // -----------------------------------------------------------------------
    await h.test('5. report_dispatch controls edited in-card', async () => {
        const ra = require('./report-approval');
        const payload = {
            subType: ra.SUBTYPE_DAILY,
            reportDate: '2026-12-18',
            includeMasterOps: true,
            centers: [...ra.CANONICAL_CENTERS],
            includeClassroomEvals: true,
            summaryMarkdown: '**Supervision report:** 2026-12-18',
        };
        const job = {
            id: '66666666-6666-4666-8666-666666666666',
            job_type: 'report_dispatch',
            title: 'Dispatch Daily Supervision Flags & Classroom Evals — 2026-12-18',
            status: 'needs_approval',
            output_markdown: ra.buildReportDispatchMarkdown(payload),
            output_payload: payload,
            created_at: iso(5),
            updated_at: iso(5),
        };
        const desc = ts
            .approvalCardDesc(job)
            .replace('**Include Master Ops (#t90-master-ops):** yes', '**Include Master Ops (#t90-master-ops):** no')
            .replace('**Centers:** Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program', '**Centers:** Charleston, Columbia');
        const ex = ts.extractEditedDraftFromCardDesc(job, desc);
        h.check('includeMasterOps → false', ex?.patch.output_payload.includeMasterOps === false, JSON.stringify(ex?.patch.output_payload));
        h.check('centers → [Charleston, Columbia]', JSON.stringify(ex?.patch.output_payload.centers) === JSON.stringify(['Charleston', 'Columbia']));
        h.check('includeClassroomEvals unchanged (true)', ex?.patch.output_payload.includeClassroomEvals === true);
        h.check('changedFields exact', JSON.stringify(ex?.changedFields) === JSON.stringify(['includeMasterOps', 'centers']), JSON.stringify(ex?.changedFields));
        h.check('output_markdown shows edited controls', /\*\*Include Master Ops \(#t90-master-ops\):\*\* no\n\*\*Centers:\*\* Charleston, Columbia\n/.test(ex?.patch.output_markdown || ''));
        h.check('unedited card → no edits', ts.extractEditedDraftFromCardDesc(job, ts.approvalCardDesc(job)) === null);
        const aliasEx = ts.extractEditedDraftFromCardDesc(job, desc.replace('**Centers:** Charleston, Columbia', '**Centers:** chs, cola & RN'));
        h.check('center aliases parsed (chs, cola & RN)', JSON.stringify(aliasEx?.patch.output_payload.centers) === JSON.stringify(['Charleston', 'Columbia', 'Reentry Navigation']));
    });

    await h.test('Guards: unedited cards and read-only cards are never treated as edits', async () => {
        const job = emailJob('77777777-7777-4777-8777-777777777777');
        h.check('canonical email card → null', ts.extractEditedDraftFromCardDesc(job, ts.approvalCardDesc(job)) === null);
        const lit = { id: '88888888-8888-4888-8888-888888888888', job_type: 'liturgy_brief', output_markdown: 'Readings', output_payload: {} };
        h.check('liturgy card → null', ts.extractEditedDraftFromCardDesc(lit, 'changed text\njobId: 88888888-8888-4888-8888-888888888888') === null);
        h.check('hashCardDesc ignores CRLF / trailing spaces', ts.hashCardDesc('a  \r\nb\n') === ts.hashCardDesc('a\nb'));
    });

    h.finish();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
