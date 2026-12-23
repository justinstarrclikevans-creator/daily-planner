'use strict';

/**
 * Unit tests — Unified Turn90 Daily Ops Game Plan (#t90-*-ops).
 *
 * Covers: CD vs PM role split, classroom-feedback folding (zero numeric scores / no Module 7), participant discussions
 * + center-staff scoping on the real 2026-12-18 supervision reports, the threaded overflow reply, the Conditional
 * Medical Rule (temp portal fixture), PII / Amy / Slack-limit guardrails, and the multi-select ✓ Mark Task Handled
 * modal driven end-to-end through slack-hq.js's Socket Mode interactive handler.
 *
 * Offline + side-effect free: Supabase, Slack (@slack/web-api + @slack/socket-mode), Trello sync and program-exit
 * alerts are stubbed, global.fetch is blocked, and state.json / center-overrides.json / the HITL log / pay sign-off
 * state are temp files. Supervision reports + portal participants are only READ.
 *
 *   node test-center-ops-game-plan.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'center-game-plan-'));
process.env.MAC_DAEMON_STATE_PATH = path.join(TMP_DIR, 'state.json');
process.env.CENTER_OVERRIDES_PATH = path.join(TMP_DIR, 'center-overrides.json');
process.env.CENTER_OPS_HITL_LOG_PATH = path.join(TMP_DIR, 'hitl-feedback-log.md');
process.env.FS_PAY_SIGNOFF_STATE_PATH = path.join(TMP_DIR, 'fs-pay-signoff-state.json');
process.env.TRELLO_MAP_PATH = path.join(TMP_DIR, 'trello-map.json');
// Isolate from the live portal participants dir (its briefcases drift daily and change on-track / medical outcomes).
// center-ops.js portalParticipantsDir() honors CENTER_OPS_PORTAL_DIR; Section 4 swaps in its own fixture temporarily.
// No live briefcases — only ONE pinned case-plan fixture (Week 12 Columbia roster member, review never logged) so the
// Friday weekly CD/PM Case Plan review flag stays deterministic for the CD/PM role-split assertion.
const EMPTY_PORTAL_DIR = path.join(TMP_DIR, 'empty-portal-participants');
fs.mkdirSync(path.join(EMPTY_PORTAL_DIR, 'Fixture_79620'), { recursive: true });
fs.writeFileSync(path.join(EMPTY_PORTAL_DIR, 'Fixture_79620', 'profile.json'), JSON.stringify({ apricot_id: '79620' }));
fs.writeFileSync(
    path.join(EMPTY_PORTAL_DIR, 'Fixture_79620', 'briefcase.json'),
    JSON.stringify({ case_plan: { apricot_id: '79620', employer_option_1: 'Fixture Employer A', employer_option_2: 'Fixture Employer B' } })
);
process.env.CENTER_OPS_PORTAL_DIR = EMPTY_PORTAL_DIR;
process.env.SLACK_BOT_TOKEN = 'xoxb-test-offline';
process.env.SLACK_APP_TOKEN = 'xapp-test-offline';
fs.writeFileSync(process.env.MAC_DAEMON_STATE_PATH, '{}');
fs.writeFileSync(process.env.TRELLO_MAP_PATH, '{}');

const REAL_OVERRIDES = path.join(__dirname, 'center-overrides.json');
const realOverridesBefore = fs.existsSync(REAL_OVERRIDES) ? fs.readFileSync(REAL_OVERRIDES, 'utf8') : null;
const REAL_STATE = path.join(__dirname, 'state.json');
const realStateMtime = fs.existsSync(REAL_STATE) ? fs.statSync(REAL_STATE).mtimeMs : null;

// Block all network access — any real HTTP call fails the test loudly.
const networkCalls = [];
global.fetch = async (url) => {
    networkCalls.push(String(url));
    throw new Error(`network blocked in test: ${url}`);
};

const { createMockSupabase, createMockSlack, stubModule, createHarness } = require('./test-mocks');

const REPORT_DATE = '2026-12-18';
const nowIso = new Date().toISOString();
const EVAL_MD = [
    '### What Went Well',
    '- Strong opener that tied the lesson to Friday employer interviews',
    '- Score: 88/100 overall delivery',
    '- Rated 4.5/5 for energy and warm call-outs',
    '### How to Improve',
    '- Reference Module 7 content during the wrap-up',
    '- Check for understanding before moving to the next slide',
    '- Slow down transitions between activities',
].join('\n');
const sb = createMockSupabase({
    agent_jobs: [
        { id: 'eval-cola', job_type: 'training_brief', title: 'Classroom Feedback — Columbia', status: 'executed', output_markdown: EVAL_MD, output_payload: { briefScope: 'classroom_center', center: 'Columbia' }, created_at: nowIso },
        { id: 'eval-chs', job_type: 'training_brief', title: 'Classroom Feedback — Charleston', status: 'executed', output_markdown: EVAL_MD, output_payload: { briefScope: 'classroom_center', center: 'Charleston' }, created_at: nowIso },
    ],
    agent_settings: [],
    agent_ventures: [],
    projects: [],
    tasks: [],
});

// slack-hq's start-up Needs You sweep uses .is(); the shared mock lacks it, so add a no-op filter here.
const origFrom = sb.from;
sb.from = (table) => {
    const qb = origFrom(table);
    qb.is = () => qb;
    return qb;
};

// Slack mock: recorded chat.* / views.open calls + a permissive fallback for anything else slack-hq touches at start-up.
const base = createMockSlack();
const viewsOpened = [];
function permissive(target, prefix) {
    return new Proxy(target, {
        get(obj, prop) {
            if (prop in obj) return obj[prop];
            if (typeof prop === 'symbol' || prop === 'then') return undefined;
            const fn = async () => ({ ok: true, channels: [], messages: [], members: [], items: [], user: {}, response_metadata: {} });
            return permissive(Object.assign(fn, {}), `${prefix}.${String(prop)}`);
        },
    });
}
const slack = permissive(
    {
        calls: base.calls,
        chat: base.chat,
        filesUploadV2: base.filesUploadV2,
        views: permissive(
            {
                open: async (args) => {
                    viewsOpened.push(args);
                    return { ok: true };
                },
                publish: async () => ({ ok: true }),
                update: async () => ({ ok: true }),
            },
            'views'
        ),
        conversations: permissive({ open: base.conversations.open, replies: async () => ({ ok: true, messages: [] }) }, 'conversations'),
    },
    'web'
);

const socketHandlers = {};
stubModule('./supabase', { supabase: sb, syncTaskToSupabase: async () => null, getCompletedTasksFromSupabase: async () => [] });
stubModule('@slack/web-api', { WebClient: function WebClient() { return slack; } });
stubModule('@slack/socket-mode', {
    LogLevel: { WARN: 'warn' },
    SocketModeClient: function SocketModeClient() {
        return { on: (ev, fn) => { socketHandlers[ev] = fn; }, start: async () => ({ ok: true }) };
    },
});
stubModule('./trello-sync', {
    syncNeedsApprovalToTrello: async () => ({ skipped: true, reason: 'stubbed' }),
    isAppSumoScoutJob: () => false,
    BRIEF_JOB_TYPES: ['training_brief', 'l10_brief', 'friday_admin_brief', 'friday_lscmi_brief'],
    JOB_ID_RE: /jobId:\s*([0-9a-f-]{36})/i,
});
stubModule('./program-exit-alerts', { checkAndAlertProgramExits: async () => ({ skipped: true }), getRecentExitsSummary: () => '' });

const co = require('./center-ops');
const slackHq = require('./slack-hq');

const h = createHarness('test-center-ops-game-plan');
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
const AMY = co.AMY_USER_ID;
const channels = co.readCenterChannels();
const CH = Object.fromEntries(co.CENTERS.map((c) => [c.key, channels[c.key]?.channelId]));
const MASTER = co.getMasterOpsChannelId();
const posts = () => base.calls.filter((c) => c.method === 'chat.postMessage');
const blocksText = (blocks) => (blocks || []).map((b) => [b.text?.text, ...(b.elements || []).map((e) => e.text?.text || e.text || '')].filter(Boolean).join('\n')).join('\n');
const blockSection = (blocks, prefix) => (blocks || []).filter((b) => String(b.block_id || '').startsWith(prefix)).map((b) => b.text?.text || '').join('\n');
const allText = (c) => `${c.text || ''}\n${JSON.stringify(c.blocks || [])}`;

function checkSlackLimits(label, blocks) {
    const overSections = (blocks || []).filter((b) => (b.text?.text || '').length > 3000 || (b.elements || []).some((e) => String(e.text?.text || e.text || '').length > 3000));
    h.check(`${label}: ≤ 50 blocks`, (blocks || []).length <= 50, String((blocks || []).length));
    h.check(`${label}: every section/context ≤ 3000 chars`, overSections.length === 0);
    const header = (blocks || []).find((b) => b.type === 'header');
    h.check(`${label}: header ≤ 150 chars`, !header || header.text.text.length <= 150);
}

function gamePlan(centerKey, extra = {}) {
    const data = co.loadCenterFlags(centerKey, REPORT_DATE);
    const blocks = co.buildCenterGamePlanBlocks({
        center: data.center,
        reportDate: REPORT_DATE,
        asOfDate: REPORT_DATE,
        flags: data.flags,
        briefcaseSummary: data.briefcaseSummary,
        firstShiftRoster: data.firstShiftRoster,
        participantDiscussions: data.participantDiscussions,
        activeCounts: data.activeCounts,
        ...extra,
    });
    return { data, blocks };
}

(async () => {
    const reportsOk = co.CENTERS.every((c) => co.loadCenterFlags(c.key, REPORT_DATE).found);
    h.check(`real ${REPORT_DATE} supervision reports available for all 5 centers`, reportsOk);
    h.check('channel registry has 5 center channels + master ops', Object.values(CH).filter(Boolean).length === 5 && Boolean(MASTER), JSON.stringify(CH));

    await h.test('0. Config: role metadata + Amy never a member / Director / PM', async () => {
        const col = co.getCenter('columbia');
        h.check('Columbia CD Terrance + PM Jenn', col.director.userId === 'U02AUUYQMSM' && col.programManager.userId === 'U095JP2TY85' && !col.combinedOwner);
        h.check('Charleston / Reentry Nav / Prison are combined-owner', ['charleston', 'reentry_nav', 'prison'].every((k) => co.getCenter(k).combinedOwner));
        h.check('only classroom centers have hasClassroom', co.CENTERS.filter((c) => c.hasClassroom).map((c) => c.key).join(',') === 'columbia,spartanburg,charleston');
        h.check(
            'Amy absent from every CENTERS member/director/programManager',
            co.CENTERS.every((c) => !c.members.includes(AMY) && c.director?.userId !== AMY && c.programManager?.userId !== AMY)
        );
        const v = co.parseFlagActionValue(JSON.stringify({ d: REPORT_DATE, c: 'charleston' }));
        h.check('parseFlagActionValue accepts unified footer { d, c }', v && v.flagId === null && v.centerKey === 'charleston' && v.reportDate === REPORT_DATE);
        const legacy = co.parseFlagActionValue(JSON.stringify({ d: REPORT_DATE, f: 'columbia.missing_cm-fs' }));
        h.check('parseFlagActionValue keeps legacy { d, f }', legacy && legacy.flagId === 'columbia.missing_cm-fs');
        h.check('buildCenterFlagCardBlocks delegates to the Game Plan builder', /Daily Game Plan/.test(co.buildCenterFlagCardBlocks({ center: col, reportDate: REPORT_DATE, flags: [] })[0].text.text));
    });

    await h.test('1. Role split — CD vs PM (Columbia, Spartanburg) and single owner list (Charleston, RN, Prison)', async () => {
        const col = blockSection(gamePlan('columbia').blocks, 'gp_tasks');
        h.check('Columbia: Center Director <@U02AUUYQMSM> sub-section', col.includes('*Center Director (<@U02AUUYQMSM>)*'));
        h.check('Columbia: Program Manager <@U095JP2TY85> sub-section', col.includes('*Program Manager (<@U095JP2TY85>)*'));
        const spb = blockSection(gamePlan('spartanburg').blocks, 'gp_tasks');
        h.check('Spartanburg: CD <@U0AL7RCBKCG> + PM <@U09GUAS9VHA> sub-sections', spb.includes('*Center Director (<@U0AL7RCBKCG>)*') && spb.includes('*Program Manager (<@U09GUAS9VHA>)*'));
        h.check('Spartanburg: conduct flag routed to the CD list', spb.indexOf('Behavior') > spb.indexOf('Center Director') && spb.indexOf('Behavior') < spb.indexOf('Program Manager'));
        for (const [key, uid] of [['charleston', 'U05Q28J97FH'], ['reentry_nav', 'U09899UUBAS'], ['prison', 'U08DCV62X7D']]) {
            const t = blockSection(gamePlan(key).blocks, 'gp_tasks');
            h.check(`${key}: single "Today's Priorities (<@${uid}>)" list, no CD/PM headings`, t.includes(`*Today's Priorities (<@${uid}>)*`) && !/Center Director|Program Manager/.test(t));
        }
        const p = co.partitionTasksByRole(co.getCenter('columbia'), co.loadCenterFlags('columbia', REPORT_DATE).flags);
        h.check('partitionTasksByRole: Columbia CD gets weekly CP review / waitlist integrity', p.cdTasks.some((f) => f.category === 'missing_weekly_cp_review') && p.cdTasks.some((f) => f.category === 'waitlist_orientation_conflict'));
        h.check('partitionTasksByRole: high severity first', p.pmTasks.every((f, i, a) => i === 0 || !(f.severity === 'high' && a[i - 1].severity !== 'high')));
        const fri = co.buildDailyRhythmReminders(co.getCenter('columbia'), REPORT_DATE);
        h.check('Friday rhythm: 4:00 PM Friday Roster reminder (CD)', fri.some((r) => r.role === 'cd' && /Friday Roster/.test(r.text)));
        const mon = co.buildDailyRhythmReminders(co.getCenter('charleston'), '2026-12-21');
        h.check('Monday rhythm: payroll sign-off reminder when sign-off state is missing', mon.some((r) => r.role === 'owner' && /Payroll Sign-Off/.test(r.text)));
        fs.writeFileSync(
            process.env.FS_PAY_SIGNOFF_STATE_PATH,
            JSON.stringify({ version: 1, weeks: { '2026-12-14': { centers: { charleston: { status: 'approved', signedOffBy: 'U05Q28J97FH', signedOffAtIso: '2026-12-21T14:05:00.000Z' } } } } })
        );
        h.check('Monday rhythm: no payroll reminder once signed off', !co.buildDailyRhythmReminders(co.getCenter('charleston'), '2026-12-21').some((r) => /Payroll/.test(r.text)));
        fs.writeFileSync(process.env.FS_PAY_SIGNOFF_STATE_PATH, '{not json');
        h.check('malformed sign-off state never crashes', co.buildDailyRhythmReminders(co.getCenter('columbia'), '2026-12-21').some((r) => /Payroll/.test(r.text)));
        fs.rmSync(process.env.FS_PAY_SIGNOFF_STATE_PATH, { force: true });
        h.check('Wednesday rhythm on Reentry Nav: orientation reminder', co.buildDailyRhythmReminders(co.getCenter('reentry_nav'), '2026-12-23').some((r) => /Orientation/.test(r.text)));
        h.check('Prison: no rhythm reminders', co.buildDailyRhythmReminders(co.getCenter('prison'), '2026-12-21').length === 0);
    });

    await h.test('2. Classroom feedback folding + exclusion', async () => {
        const evalJob = sb.tables.agent_jobs.find((j) => j.id === 'eval-cola');
        for (const key of ['columbia', 'spartanburg', 'charleston']) {
            const t = blockSection(gamePlan(key, { evalJob }).blocks, 'gp_cover');
            h.check(`${key}: Block 2 folds Keep Doing + Adjust Today`, /Class — Keep Doing:.*Strong opener/.test(t) && /Class — Adjust Today:.*Check for understanding/.test(t), t);
            h.check(`${key}: zero numeric scores / Module 7 in Block 2`, !/88|4\.5|\/\s*100|\/\s*5\b|module\s*7/i.test(t), t);
        }
        const off = gamePlan('columbia', { evalJob, includeClassroomEvals: false }).blocks;
        h.check('includeClassroomEvals:false → no classroom feedback anywhere', !/Classroom Feedback|Class —|Class coaching/.test(JSON.stringify(off)));
        const none = gamePlan('columbia').blocks;
        h.check('no eval job → no "Classroom Feedback" phrase', !/Classroom Feedback/.test(JSON.stringify(none)));
        for (const key of ['reentry_nav', 'prison']) {
            h.check(`${key}: Block 2 omitted entirely`, !gamePlan(key, { evalJob }).blocks.some((b) => String(b.block_id || '').startsWith('gp_cover')));
        }
        h.check('summarizeClassroomEvalForGamePlan(null) → []', co.summarizeClassroomEvalForGamePlan(null).length === 0);
    });

    await h.test('3. Participant discussions + center-staff scoping (real Dec 18 reports)', async () => {
        const colData = co.loadCenterFlags('columbia', REPORT_DATE);
        const col = colData.participantDiscussions;
        const colNames = col.priority.map((d) => d.name);
        h.check(
            'Columbia: talking points for Vincent, William, Kwatez, Brandon, Willie + Jermari Mills (CM: Jenn)',
            ['Vincent Gailliard', 'William Belk', 'Kwatez Carter', 'Brandon Jones', 'Willie Brown', 'Jermari Mills'].every((n) => colNames.includes(n)),
            colNames.join(', ')
        );
        h.check('Columbia: activeCounts.rn === 1 (Jermari Mills)', colData.activeCounts?.rn === 1, JSON.stringify(colData.activeCounts));
        const colRnNoContact = colData.flags.find((f) => f.category === 'rn_no_contact');
        h.check(
            'Columbia: Block 1 PM tasks include RN no-contact for Jermari Mills only',
            colRnNoContact && colRnNoContact.people.length === 1 && colRnNoContact.people[0].name === 'Jermari Mills',
            JSON.stringify(colRnNoContact?.people)
        );
        h.check('Columbia: Charlie Kennedy on track', col.onTrack.some((d) => d.name === 'Charlie Kennedy'));
        const colDisc = blockSection(gamePlan('columbia').blocks, 'gp_disc');
        h.check('Columbia card: "On track today" lists Charlie Kennedy', /On track today \(1\): Charlie Kennedy/.test(colDisc));
        h.check('Columbia card: open flags merged as "Also:" notes', /_Also: [^_]*SkillCat stalled/.test(colDisc));
        h.check('talking points read directly to staff (no "Jenn must")', !/\bJenn\s+(?:must|should)\b/.test(colDisc));
        const colTasks = blockSection(gamePlan('columbia').blocks, 'gp_tasks');
        h.check(
            'Columbia: Jermari Mills RN no-contact (Day 8 repeat) escalates under CD (<@U02AUUYQMSM>)',
            colRnNoContact.repeatDays >= 4 &&
                colTasks.indexOf('Active Reentry Nav No Contact') > colTasks.indexOf('Center Director (<@U02AUUYQMSM>)') &&
                colTasks.indexOf('Active Reentry Nav No Contact') < colTasks.indexOf('Program Manager (<@U095JP2TY85>)'),
            `repeatDays=${colRnNoContact.repeatDays}`
        );

        const chsData = co.loadCenterFlags('charleston', REPORT_DATE);
        const chs = chsData.participantDiscussions;
        const chsNames = [...chs.priority, ...chs.overflow, ...chs.onTrack].map((d) => d.name);
        h.check(
            "Charleston: TB's 6 First Shift + RN client Asian Burton",
            ['Jayson Crisp', 'Chance Simmons', 'Dreshaun Carter', 'Marcus McMillan', 'Nat Lobengilo', 'Rayshad Prioleau', 'Asian Burton'].every((n) => chsNames.includes(n)) && chsNames.length === 7,
            chsNames.join(', ')
        );
        h.check(
            "Charleston: excludes Daisy's (Dwayne Robinson, Brandon James) and Kat's (Henry Anderson, Jeffrey Dingle) RN clients",
            !['Dwayne Robinson', 'Brandon James', 'Henry Anderson', 'Jeffrey Dingle', 'Jermari Mills'].some((n) => chsNames.includes(n))
        );
        const chsBio = chsData.flags.find((f) => f.category === 'bio_info_payroll');
        h.check(
            'Charleston Block 1: Bio Info scoped to TB only (Chance Simmons + Asian Burton)',
            chsBio && chsBio.people.length === 2 && ['Chance Simmons', 'Asian Burton'].every((n) => chsBio.people.some((p) => p.name === n)),
            JSON.stringify(chsBio?.people.map((p) => p.name))
        );
        const chsRnNoContact = chsData.flags.find((f) => f.category === 'rn_no_contact');
        h.check(
            'Charleston Block 1: RN no-contact scoped to TB only (Asian Burton)',
            chsRnNoContact && chsRnNoContact.people.length === 1 && chsRnNoContact.people[0].name === 'Asian Burton',
            JSON.stringify(chsRnNoContact?.people.map((p) => p.name))
        );
        h.check('Charleston: conduct/attendance participant ranked first', chs.priority[0]?.score >= 100, JSON.stringify(chs.priority[0]));

        const rnData = co.loadCenterFlags('reentry_nav', REPORT_DATE);
        const rn = rnData.participantDiscussions;
        h.check(`Reentry Nav: main card capped at MAX_MAIN_DISCUSSIONS (${co.MAX_MAIN_DISCUSSIONS})`, rn.priority.length === co.MAX_MAIN_DISCUSSIONS);
        h.check('Reentry Nav: remaining Daisy clients in overflow (> 20)', rn.overflow.length > 20, String(rn.overflow.length));
        const rnAll = [...rn.priority, ...rn.overflow, ...rn.onTrack];
        h.check("Reentry Nav: no Kat / TB / Jenn clients on Daisy's card", !['Henry Anderson', 'Jeffrey Dingle', 'Asian Burton', 'Jermari Mills'].some((n) => rnAll.some((d) => d.name === n)));
        const rnNoContact = rnData.flags.find((f) => f.category === 'rn_no_contact');
        const rnNoContactNames = (rnNoContact?.people || []).map((p) => p.name);
        h.check(
            'Reentry Nav Block 1: RN no-contact merges (cont.) lines for Daisy (includes Lorenzo Green, Brandon Stacks)',
            rnNoContactNames.includes('Lorenzo Green') && rnNoContactNames.includes('Brandon Stacks') && rnNoContactNames.length === 17,
            `${rnNoContactNames.length}: ${rnNoContactNames.join(', ')}`
        );
        h.check(
            'Reentry Nav Block 1: excludes TB/Jenn/Kat RN clients (Asian Burton, Jermari Mills, Jeffrey Dingle)',
            !['Asian Burton', 'Jermari Mills', 'Jeffrey Dingle'].some((n) => rnNoContactNames.includes(n)),
            rnNoContactNames.join(', ')
        );
        h.check('Reentry Nav: priority sorted by score desc', rn.priority.every((d, i, a) => i === 0 || a[i - 1].score >= d.score));
        const rnDisc = blockSection(gamePlan('reentry_nav').blocks, 'gp_disc');
        h.check('Reentry Nav card: "+N more … posted in thread" pointer', new RegExp(`\\+${rn.overflow.length} more active caseload check-ins posted in thread`).test(rnDisc));
        const ovText = co.buildOverflowDiscussionsText({ center: co.getCenter('reentry_nav'), reportDate: REPORT_DATE, overflow: rn.overflow });
        h.check('overflow text ≤ 11,500 chars with header', ovText.length <= 11500 && /Remaining Reentry Navigation Caseload Check-Ins/.test(ovText));

        const pr = co.loadCenterFlags('prison', REPORT_DATE).participantDiscussions;
        const prNames = [...pr.priority, ...pr.overflow, ...pr.onTrack].map((d) => d.name);
        h.check("Prison: Kat's community caseload (Henry Anderson, Jeffrey Dingle)", prNames.includes('Henry Anderson') && prNames.includes('Jeffrey Dingle'), prNames.join(', '));
        h.check('Prison: header shows Active Pre-Release count', /Active Pre-Release: \d+/.test(JSON.stringify(gamePlan('prison').blocks[1])));
    });

    await h.test('3b. dispatchCenterFlags → 1 card per center + 1 threaded overflow reply (Reentry Nav)', async () => {
        const before = posts().length;
        const res = await co.dispatchCenterFlags({ slackClient: slack, reportDate: REPORT_DATE, auto: true, stripScoresFn: require('./training-brief').stripScores });
        h.check('all 5 centers posted', res.posted.length === 5, JSON.stringify(res));
        const sent = posts().slice(before);
        const to = (k) => sent.filter((c) => c.channel === CH[k]);
        for (const k of ['columbia', 'spartanburg', 'charleston', 'prison']) h.check(`${k}: exactly 1 post`, to(k).length === 1, String(to(k).length));
        const rnPosts = to('reentry_nav');
        h.check('Reentry Nav: main card + 1 overflow reply', rnPosts.length === 2, String(rnPosts.length));
        const mainTs = base.calls.filter((c) => c.method === 'chat.postMessage' && c.channel === CH.reentry_nav && !c.thread_ts).slice(-1)[0];
        h.check('overflow reply threaded under the main card', rnPosts[1]?.thread_ts && rnPosts[0] && !rnPosts[0].thread_ts && mainTs);
        const day = co.getDayState(REPORT_DATE);
        h.check('state saves overflowTs + evalJobId', Boolean(day.centerMessages.reentry_nav?.overflowTs) && day.centerMessages.columbia?.evalJobId === 'eval-cola');
        h.check('thread lookup returns flags + eval jobId', co.findCenterThread(day.centerMessages.columbia.channel, day.centerMessages.columbia.ts)?.jobId === 'eval-cola');
        h.check('Columbia card folds "Classroom Feedback — Columbia" (text + blocks)', /Classroom Feedback — Columbia/.test(to('columbia')[0].text) && /Classroom Feedback — Columbia/.test(JSON.stringify(to('columbia')[0].blocks)));
        h.check('no separate top-level eval post', !sent.some((c) => /^🎓/.test(c.text || '')));
        h.check('Reentry Nav / Prison cards: no classroom feedback', !/Classroom Feedback/.test(allText(to('reentry_nav')[0])) && !/Classroom Feedback/.test(allText(to('prison')[0])));
        for (const c of sent.filter((x) => x.blocks)) checkSlackLimits(`card ${Object.keys(CH).find((k) => CH[k] === c.channel)}`, c.blocks);
    });

    await h.test('4. Safety guardrails — SSN / Amy / master ops / Medical Rule', async () => {
        const centerPosts = posts().filter((c) => Object.values(CH).includes(c.channel));
        h.check('zero SSNs across all 5 cards + overflow text', !centerPosts.some((c) => SSN.test(allText(c))));
        h.check('Amy absent from every #t90-*-ops post', !centerPosts.some((c) => allText(c).includes(AMY)));
        // Blocks 2 + 3 and the overflow thread text (the header's "5/5 Initialized" Briefcase counts are not scores).
        const scoreRe = /\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5)\b|\bscores?\b[^\n]*\d/i;
        h.check(
            'zero numeric classroom / CM scores in Block 2, Block 3 and overflow replies',
            !centerPosts.some((c) => scoreRe.test(`${blockSection(c.blocks, 'gp_cover')}\n${blockSection(c.blocks, 'gp_disc')}\n${c.thread_ts ? c.text : ''}`))
        );
        h.check('no "Module 7" anywhere in center posts', !centerPosts.some((c) => /module\s*7/i.test(allText(c))));

        const before = posts().length;
        const m = await co.postMasterOpsReport({ slackClient: slack, reportDate: REPORT_DATE });
        const masterPosts = posts().slice(before).filter((c) => c.channel === MASTER);
        h.check('#t90-master-ops Roll-Up posted', m.posted === true && masterPosts.length === 1);
        h.check('#t90-master-ops: zero classroom feedback', !masterPosts.some((c) => /Classroom Feedback|Class —|Keep Doing|Adjust Today/.test(allText(c))));

        // Conditional Medical Rule — temp portal fixture + synthetic report.
        const portal = path.join(TMP_DIR, 'portal');
        for (const [dir, bc] of [
            ['Test_Alpha', { participant_name: 'Test Alpha', has_chronic_health_condition: 'no', medical_appointments_applicable: false, items: { chronic_health_and_meds: { value: 'no_chronic_conditions_na' } } }],
            ['Test_Beta', { participant_name: 'Test Beta', has_chronic_health_condition: 'yes' }],
        ]) {
            fs.mkdirSync(path.join(portal, dir), { recursive: true });
            fs.writeFileSync(path.join(portal, dir, 'briefcase.json'), JSON.stringify(bc));
            fs.writeFileSync(path.join(portal, dir, 'profile.json'), JSON.stringify({ name: bc.participant_name, apricot_id: dir === 'Test_Alpha' ? '90001' : '90002' }));
        }
        const md = [
            '# Turn90 Reentry Navigation Statewide Report',
            '## 2. Gate 1 Waitlist Readiness & Missing Barriers (0/2 Ready at 9/9)',
            '| Record ID | Name | Center | Case Manager | Gate 1 (Waitlist X/9) | Missing Barriers |',
            '|---|---|---|---|---:|---|',
            '| 90001 | Test Alpha | Charleston | Daisy | 7/9 | Chronic Health / Daily Meds, Supervision Information |',
            '| 90002 | Test Beta | Charleston | Daisy | 7/9 | Chronic Health / Daily Meds, Supervision Information |',
            '## 3. Active RN Caseload Dashboard (2 Active)',
            '| Record ID | Name | Center | Case Plan | Gate 1 (Waitlist X/9) | Gate 2 (Launch %) | Last Contact | Case Manager |',
            '|---|---|---|---|---:|---:|---|---|',
            '| 90001 | Test Alpha | Charleston | Yes | 7/9 | 0% | 2026-12-17 | Daisy |',
            '| 90002 | Test Beta | Charleston | Yes | 7/9 | 0% | 2026-12-17 | Daisy |',
            '| 90003 | Test Gamma | Charleston | Yes | 7/9 | 0% | 2026-12-17 | Kat |',
            '## 6. RN Case Note Feedback (Batched by Case Manager)',
            '### Case Manager: Daisy',
            '- **Test Alpha (#90001, Charleston):** Daisy is supporting employment. Gate 1 has open items (Chronic Health / Daily Meds, Supervision Information). Ask whether he needs medical appointments scheduled.   **Immediate Next Step:** Daisy must confirm whether Test Alpha needs medical appointments and close the open Gate 1 items (Chronic Health / Daily Meds and Supervision Information).',
            '- **Test Beta (#90002, Charleston):** Daisy is supporting employment.   **Immediate Next Step:** Daisy must schedule medical appointments and close the open Gate 1 items (Chronic Health / Daily Meds and Supervision Information).',
        ].join('\n');
        const prevPortalDir = process.env.CENTER_OPS_PORTAL_DIR;
        process.env.CENTER_OPS_PORTAL_DIR = portal;
        try {
            const pd = co.parseParticipantDiscussions({ center: co.getCenter('reentry_nav'), md, reportDate: REPORT_DATE, flags: [] });
            const all = [...pd.priority, ...pd.overflow, ...pd.onTrack];
            const alpha = all.find((d) => d.name === 'Test Alpha');
            const beta = all.find((d) => d.name === 'Test Beta');
            h.check('Medical Rule: no-chronic participant prompt has no medical / chronic-health nag', alpha && !/medical|chronic|daily\s+med/i.test(alpha.prompt), alpha?.prompt);
            h.check('Medical Rule: prompt keeps the remaining Gate 1 item', /Supervision Information/.test(alpha?.prompt || ''), alpha?.prompt);
            h.check('Medical Rule: Chronic Health removed from openGate1Items', alpha && !alpha.openGate1Items.some((x) => /chronic/i.test(x)) && alpha.openGate1Items.includes('Supervision Information'));
            h.check('Medical Rule: participant WITH a chronic condition keeps the medical prompt', beta && /medical appointments/i.test(beta.prompt) && beta.openGate1Items.some((x) => /chronic/i.test(x)));
            h.check('Reentry Nav scoping: Kat-assigned RN client excluded', !all.some((d) => d.name === 'Test Gamma'));
            const line = blocksText(co.buildCenterGamePlanBlocks({ center: co.getCenter('reentry_nav'), reportDate: REPORT_DATE, participantDiscussions: pd }));
            h.check('Medical Rule: rendered card line for Test Alpha has no medical prompt', !/Test Alpha[^\n]*medical/i.test(line));
        } finally {
            if (prevPortalDir === undefined) delete process.env.CENTER_OPS_PORTAL_DIR;
            else process.env.CENTER_OPS_PORTAL_DIR = prevPortalDir;
        }
        h.check('hasNoChronicHealth: "No" / false / "N/A" → true', co.hasNoChronicHealth({ chronic_health: 'No' }) && co.hasNoChronicHealth({ daily_medication: false }) && co.hasNoChronicHealth({ chronic_health_conditions: 'N/A' }));
        h.check('hasNoChronicHealth: explicit yes wins / missing data → false', !co.hasNoChronicHealth({ chronic_health: 'no', daily_medications: 'yes' }) && !co.hasNoChronicHealth(null) && !co.hasNoChronicHealth({}));
        h.check('hasNoChronicHealth: profile fallback', co.hasNoChronicHealth({}, { has_chronic_health_condition: 'none' }));
    });

    await h.test('5. Multi-select ✓ Mark Task Handled (via slack-hq Socket Mode handlers)', async () => {
        await slackHq.startSlackHq();
        h.check('slack-hq started with stubbed Socket Mode', typeof socketHandlers.interactive === 'function');
        const rollup = await co.postCombinedRollup({ slackClient: slack, reportDate: REPORT_DATE });
        h.check('#justin-hq Roll-Up posted (temp state)', rollup.posted === true);

        const chs = co.loadCenterFlags('charleston', REPORT_DATE);
        h.check('Charleston has > 10 open tasks (beyond Slack checkbox limit)', chs.open.length > 10, String(chs.open.length));
        const modal = co.buildFlagHandledModal({ center: chs.center, reportDate: REPORT_DATE, openFlags: chs.open, channel: CH.charleston, messageTs: 'x' });
        const sel = modal.blocks.find((b) => b.block_id === 'selected_flags')?.element;
        h.check('modal uses multi_static_select with every open task', sel?.type === 'multi_static_select' && sel.options.length === chs.open.length);
        h.check('modal option labels ≤ 75 chars', sel.options.every((o) => o.text.text.length <= 75));

        const msg = co.getDayState(REPORT_DATE).centerMessages.charleston;
        const TB = 'U05Q28J97FH';
        const footerVal = JSON.stringify({ d: REPORT_DATE, c: 'charleston' });
        let acked = [];
        const ack = async (a) => acked.push(a || null);
        await socketHandlers.interactive({
            body: { type: 'block_actions', user: { id: TB }, trigger_id: 'trig-1', channel: { id: CH.charleston }, message: { ts: msg.ts }, actions: [{ action_id: 'center_flag_handled', value: footerVal }] },
            ack,
        });
        const opened = viewsOpened.slice(-1)[0];
        h.check('footer ✓ Mark Task Handled opens the multi-select modal', opened?.trigger_id === 'trig-1' && opened.view.blocks.some((b) => b.element?.type === 'multi_static_select'));
        const meta = JSON.parse(opened.view.private_metadata);
        h.check('modal metadata flagId null for footer button', meta.flagId === null && meta.centerKey === 'charleston');

        acked = [];
        const submit = (selected, note) =>
            socketHandlers.interactive({
                body: {
                    type: 'view_submission',
                    user: { id: TB },
                    view: {
                        callback_id: co.HANDLED_MODAL_CALLBACK_ID,
                        private_metadata: opened.view.private_metadata,
                        state: {
                            values: {
                                selected_flags: { value: { selected_options: selected.map((value) => ({ value })) } },
                                action_taken: { value: { selected_option: { value: 'updated_apricot', text: { text: 'Updated in Apricot (entered record / date / note)' } } } },
                                resolution_note: { value: { value: note } },
                            },
                        },
                    },
                },
                ack,
            });
        await submit([], 'ok');
        h.check('empty selection + trivial note → inline errors for both fields', acked[0]?.response_action === 'errors' && acked[0].errors.selected_flags && acked[0].errors.resolution_note, JSON.stringify(acked));

        const pick = chs.open.slice(0, 3).map((f) => f.id);
        const updatesBefore = base.calls.length;
        acked = [];
        await submit(pick, 'Logged CM sessions and drug screens in Apricot for the cohort');
        h.check('valid submission acked without errors', acked.length === 1 && acked[0] === null);
        const ov = JSON.parse(fs.readFileSync(process.env.CENTER_OVERRIDES_PATH, 'utf8'));
        h.check('all 3 selected tasks resolved (temp overrides)', pick.every((id) => ov.resolvedFlags[`${REPORT_DATE}:${id}`]?.by === TB));
        h.check('HITL log written to the temp path', fs.existsSync(process.env.CENTER_OPS_HITL_LOG_PATH) && /Task Handled \(Modal\)/.test(fs.readFileSync(process.env.CENTER_OPS_HITL_LOG_PATH, 'utf8')));
        const after = base.calls.slice(updatesBefore);
        const confirm = after.find((c) => c.method === 'chat.postMessage' && c.channel === CH.charleston && c.thread_ts === msg.ts);
        h.check('one consolidated thread confirmation listing 3 tasks', confirm && /3 tasks marked handled/.test(confirm.text) && pick.every((id) => confirm.text.includes(chs.open.find((f) => f.id === id).title.slice(0, 20))));
        const cardUpd = after.find((c) => c.method === 'chat.update' && c.channel === CH.charleston && c.ts === msg.ts);
        h.check('Game Plan card updated in place', Boolean(cardUpd));
        h.check('updated card shows "Handled today (3)"', /Handled today \(3\)/.test(JSON.stringify(cardUpd?.blocks || [])));
        h.check('updated card preserves the folded classroom summary', /Classroom Feedback — Charleston/.test(JSON.stringify(cardUpd?.blocks || [])) && /Keep Doing/.test(JSON.stringify(cardUpd?.blocks || [])));
        checkSlackLimits('updated Charleston card', cardUpd?.blocks);
        const hqUpd = after.find((c) => c.method === 'chat.update' && c.ts === rollup.ts);
        h.check('#justin-hq Roll-Up counts updated', hqUpd && new RegExp(`${chs.open.length - 3} open · 3 handled`).test(JSON.stringify(hqUpd.blocks)), JSON.stringify(hqUpd?.blocks?.[1]));
        h.check('Amy absent from modal + updates', !JSON.stringify([opened, cardUpd, confirm]).includes(AMY));
    });

    await h.test('6. Monday suppression — zero_points, missing_points, missing_cm, missing_drug_test omitted on Mondays', async () => {
        const monDate = '2026-12-21';
        const monMd = [
            '# Turn90 Combined Supervision & Operational Report — Columbia',
            `**Report Date:** ${monDate}`,
            '## 3. Active Program Dashboards',
            '### First Shift Active Dashboard',
            '| Record ID | Name | Center | Wks | Pts (Wk) | Case Plan | Gate 1 (Waitlist X/9) | Gate 2 (Launch %) | Drug Test | CM Session | LS/CMI | Bio Info |',
            '|---|---|---|---:|---:|---|---:|---:|---|---|---|---|',
            '| 82462 | Brandon Jones | Columbia | 3 | 0 | Yes | 9/9 | 30% | No | No | 0 | Yes |',
            '## 8. Operational Flags',
            '### First Shift Missing >75% of Expected Points This Week (Expected: 10) (1)',
            '- Brandon Jones (Columbia)',
            '### Active First Shift Missing CM Session This Week (1)',
            '- Brandon Jones (Columbia)',
            '### Active First Shift Missing Drug Test This Week (1)',
            '- Brandon Jones (Columbia)',
        ].join('\n');
        const parsed = co.parseCenterReport(co.getCenter('columbia'), monMd, monDate, { withDiscussions: false });
        const cats = new Set(parsed.flags.map((f) => f.category));
        h.check('Monday suppresses zero_points', !cats.has('zero_points'), [...cats].join(', '));
        h.check('Monday suppresses missing_points', !cats.has('missing_points'), [...cats].join(', '));
        h.check('Monday suppresses missing_cm', !cats.has('missing_cm'), [...cats].join(', '));
        h.check('Monday suppresses missing_drug_test', !cats.has('missing_drug_test'), [...cats].join(', '));
    });

    h.check('real center-overrides.json untouched', (fs.existsSync(REAL_OVERRIDES) ? fs.readFileSync(REAL_OVERRIDES, 'utf8') : null) === realOverridesBefore);
    h.check('real state.json untouched', (fs.existsSync(REAL_STATE) ? fs.statSync(REAL_STATE).mtimeMs : null) === realStateMtime);
    h.check('no real network calls were attempted', networkCalls.length === 0, networkCalls.join(', '));
    h.finish();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 50).unref();
});
