'use strict';

/**
 * Unit tests — Card P2: First Shift Monday Points & Pay Sign-Off (monday-pay-signoff.js).
 *
 * Covers: prior-week Mon–Fri date math (America/New_York), Apricot .xlsx aggregation through the real
 * fs_pay_points_loader.py on a generated fixture workbook (incl. a Bio Info sheet whose SSN / DOB / address must never
 * surface), >10 pt/day anomaly detection, RecordID=Points override parsing + $9/pt math, Amy (U02AGAUDSFL) exclusion,
 * Block Kit card generation, and the approve / fix-modal / reminder / all-3-signed-off rollup flows.
 *
 * Offline + side-effect free: @slack/web-api is stubbed (any WebClient construction fails the run), global.fetch is
 * blocked, the state file lives in a temp dir, and Pay PDF regeneration is a stub. ZERO live Slack API calls.
 *
 *   node test-monday-pay-signoff.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-pay-signoff-'));
const STATE_PATH = path.join(TMP_DIR, 'fs-pay-signoff-state.json');
const FIXTURE_XLSX = path.join(TMP_DIR, 'apricot_fixture.xlsx');
process.env.FS_PAY_SIGNOFF_STATE_PATH = STATE_PATH;

// --- network guards -------------------------------------------------------------------------------------------
const networkCalls = [];
const webApiPath = require.resolve('@slack/web-api');
require.cache[webApiPath] = {
    id: webApiPath,
    filename: webApiPath,
    loaded: true,
    exports: {
        WebClient: class {
            constructor() {
                networkCalls.push('WebClient constructed');
                throw new Error('Live Slack WebClient is forbidden in tests');
            }
        },
    },
};
global.fetch = async (url) => {
    networkCalls.push(`fetch ${url}`);
    throw new Error('network disabled in tests');
};

const mps = require('./monday-pay-signoff');

// --- tiny harness ---------------------------------------------------------------------------------------------
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
    if (cond) {
        passed++;
        console.log(`  ✅ ${name}`);
    } else {
        failed++;
        console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
    }
}
async function section(title, fn) {
    console.log(`\n${title}`);
    try {
        await fn();
    } catch (e) {
        failed++;
        console.log(`  ❌ threw: ${e.stack || e}`);
    }
}

function mockSlack() {
    const calls = { postMessage: [], update: [], postEphemeral: [], viewsOpen: [] };
    let n = 0;
    return {
        calls,
        chat: {
            postMessage: async (p) => {
                calls.postMessage.push(p);
                return { ok: true, channel: p.channel, ts: `1700000000.${String(++n).padStart(6, '0')}` };
            },
            update: async (p) => {
                calls.update.push(p);
                return { ok: true };
            },
            postEphemeral: async (p) => {
                calls.postEphemeral.push(p);
                return { ok: true };
            },
        },
        views: {
            open: async (p) => {
                calls.viewsOpen.push(p);
                return { ok: true };
            },
        },
    };
}

// --- fixture workbook -----------------------------------------------------------------------------------------
const FAKE_SSN = '123-45-6789';
const FAKE_DOB = '01/02/1990';
const FAKE_STREET = '123 Secret Street';
const FIXTURE_PY = `
import sys, datetime, openpyxl
wb = openpyxl.Workbook()
ws = wb.active; ws.title = "Points - Rows"
C = "At which Turn90 Center is the client..."
ws.append(["Record ID", "First", "Last", C, "Date", "Points"])
for d in range(14, 19):
    ws.append([1001, "Alpha", "Tester", "Charleston", f"12/{d}/2026", 10])
ws.append([1001, "Alpha", "Tester", "Charleston", "12/15/2026", 10])          # exact duplicate -> deduped
ws.append([1002, "Bravo", "Tester", "Charleston", "12/14/2026", 10])
ws.append([1002, "Bravo", "Tester", "Charleston", datetime.datetime(2026, 12, 16), 10])
ws.append([1002, "Bravo", "Tester", "Charleston", "12/16/2026", 9])           # distinct same-day entry -> 19 pts
for d in range(14, 19):
    ws.append([2001, "Charlie", "Tester", "Columbia", f"2026-12-{d}", 8])
ws.append([2001, "Charlie", "Tester", "Columbia", "12/11/2026", 10])          # prior week -> ignored
ws.append([2001, "Charlie", "Tester", "Columbia", "12/21/2026", 10])          # current week -> ignored
ws.append([3001, "Delta", "Tester", "Spartanburg", "12/17/2026", 6])
e = wb.create_sheet("Enrollments and Exits - Rows")
e.append(["Record ID", "First", "Last", "Which Program?", "Enrollment Start Date:", "Program Enrollment:", C, "At which facility are the classes taking...", "Date enrollment ended:"])
e.append([1001, "Alpha", "Tester", "First Shift", "11/30/2026", "First Shift", "Charleston", None, None])
e.append([1003, "Echo", "Tester", "First Shift", "12/01/2026", "First Shift", "Charleston", None, None])           # active, 0 pts
e.append([1004, "Foxtrot", "Tester", "First Shift", "11/01/2026", "First Shift", "Charleston", None, "12/10/2026"])  # exited before week
e.append([1005, "Golf", "Tester", "Reentry Navigation", "12/01/2026", "Reentry Navigation", "Charleston", None, None])
e.append([1006, "Hotel", "Tester", "First Shift", "12/21/2026", "First Shift", "Charleston", None, None])           # starts after week
b = wb.create_sheet("Bio Info - Rows")
b.append(["Record ID", "Social Security Number (SSN)", "Date of Birth (DOB)", "Street Address (Line 1)"])
b.append([1001, "${FAKE_SSN}", "${FAKE_DOB}", "${FAKE_STREET}"])
wb.save(sys.argv[1])
`;

const WEEK = mps.computePriorWeek(new Date('2026-12-21T13:00:00Z'));
const fixtureLoader = (args) => mps.loadApricotRows({ ...args, xlsxPath: FIXTURE_XLSX });
const NOW = new Date('2026-12-21T14:05:00Z');

(async () => {
    const FRAMEWORK_PYTHON = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
    const PY = fs.existsSync(FRAMEWORK_PYTHON) ? FRAMEWORK_PYTHON : 'python3';
    const pyScript = path.join(TMP_DIR, 'make_fixture.py');
    fs.writeFileSync(pyScript, FIXTURE_PY);
    execFileSync(PY, ['-I', pyScript, FIXTURE_XLSX]);

    await section('1. Prior-week Monday–Friday date calculation (America/New_York)', async () => {
        check('Mon 12/21 → week 12/14–12/18', WEEK.weekMonday === '2026-12-14' && WEEK.weekFriday === '2026-12-18', JSON.stringify(WEEK));
        check('days are Mon..Fri', JSON.stringify(WEEK.days) === JSON.stringify(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']));
        const sun = mps.computePriorWeek(new Date('2026-12-20T18:00:00Z'));
        check('Sun 12/20 → week 12/07–12/11', sun.weekMonday === '2026-12-07' && sun.weekFriday === '2026-12-11', JSON.stringify(sun));
        const lateSunEt = mps.computePriorWeek(new Date('2026-12-21T03:30:00Z')); // 10:30 PM Sunday ET
        check('UTC Monday but still Sunday in ET → week 12/07', lateSunEt.weekMonday === '2026-12-07', lateSunEt.weekMonday);
        const yearRoll = mps.computePriorWeek(new Date('2027-01-04T15:00:00Z'));
        check('year rollover Mon 1/4/2027 → 12/28–1/1', yearRoll.weekMonday === '2026-12-28' && yearRoll.weekFriday === '2027-01-01', JSON.stringify(yearRoll));
        check('--week=2026-12-09 (Wed) → Mon 12/07', mps.computePriorWeek(new Date(), '2026-12-09').weekMonday === '2026-12-07');
        let threw = false;
        try {
            mps.computePriorWeek(new Date(), '2026-13-40');
        } catch {
            threw = true;
        }
        check('invalid --week throws', threw);
        check('label reads Mon, Dec 14 to Fri, Dec 18', WEEK.label === 'Mon, Dec 14 to Fri, Dec 18', WEEK.label);
    });

    let raw;
    await section('2. Apricot .xlsx loader (fs_pay_points_loader.py) — whitelisted, non-PII columns only', async () => {
        raw = await fixtureLoader({ weekMonday: WEEK.weekMonday, weekFriday: WEEK.weekFriday });
        check('loader returned points + enrollments', Array.isArray(raw.points) && raw.points.length > 0 && Array.isArray(raw.enrollments));
        check('datetime + MM/DD/YYYY + ISO date cells all normalized', raw.points.every((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date)));
        check('only First Shift enrollments emitted', raw.enrollments.every((e) => e.record_id !== '1005'));
        const blob = JSON.stringify(raw);
        check('no SSN in loader output', !blob.includes(FAKE_SSN) && !/\b\d{3}-\d{2}-\d{4}\b/.test(blob));
        check('no DOB / street address in loader output', !blob.includes(FAKE_DOB) && !blob.includes(FAKE_STREET));
        const keys = new Set(raw.points.flatMap(Object.keys).concat(raw.enrollments.flatMap(Object.keys)));
        check('no PII keys', ![...keys].some((k) => /ssn|dob|birth|address|street|phone|email/i.test(k)), [...keys].join(','));
    });

    await section('3. Aggregation + >10 pt/day anomaly detection', async () => {
        const chs = mps.aggregateCenterWeek(raw, 'charleston', WEEK);
        const ids = chs.participants.map((p) => p.recordId).sort();
        check('Charleston = 1001, 1002, 1003 (exited / non-FS / future starts excluded)', JSON.stringify(ids) === JSON.stringify(['1001', '1002', '1003']), ids.join(','));
        const alpha = chs.participants.find((p) => p.recordId === '1001');
        check('exact duplicate entry de-duplicated (Alpha = 50, Tue 10)', alpha.totalPoints === 50 && alpha.days[1] === 10, JSON.stringify(alpha.days));
        check('Alpha pay = 50 × $9 = $450', alpha.payment === 450);
        const bravo = chs.participants.find((p) => p.recordId === '1002');
        check('Bravo Wed = 19 pts (two distinct entries)', bravo.days[2] === 19 && bravo.totalPoints === 29, JSON.stringify(bravo.days));
        check('Bravo flagged >10 pt/day on Wed', bravo.anomalies.overTenDays.length === 1 && bravo.anomalies.overTenDays[0].day === 'Wed');
        check('Alpha (10/day) NOT flagged', alpha.anomalies.overTenDays.length === 0 && !alpha.anomalies.zeroTotal);
        const echo = chs.participants.find((p) => p.recordId === '1003');
        check('active enrollee with no points flagged total 0', echo.totalPoints === 0 && echo.anomalies.zeroTotal);
        check('Charleston totals: 3 participants · 79 pts · $711 · 2 flagged', chs.totals.participants === 3 && chs.totals.totalPoints === 79 && chs.totals.totalPay === 711 && chs.totals.anomalyCount === 2, JSON.stringify(chs.totals));
        const col = mps.aggregateCenterWeek(raw, 'columbia', WEEK);
        check('Columbia: points outside Mon–Fri window ignored (Charlie = 40)', col.participants.length === 1 && col.participants[0].totalPoints === 40);
        const spb = mps.aggregateCenterWeek(raw, 'spartanburg', WEEK);
        check('Spartanburg: Delta Thu 6', spb.participants[0].days[3] === 6 && spb.totals.totalPay === 54);
    });

    await section('4. RecordID=Points override parsing + $9/pt math', async () => {
        const ok = mps.parseOverrides('78777=36\n#1002 = 20 pts\n\n1003:0');
        check('parses 3 valid lines (incl. "#", spaces, "pts", ":")', ok.errors.length === 0 && ok.overrides['78777'] === 36 && ok.overrides['1002'] === 20 && ok.overrides['1003'] === 0, JSON.stringify(ok));
        const bad = mps.parseOverrides('1002=51\n1003=-1\nabc\n1001=4.5');
        check('rejects >50, negative, non-numeric, decimal', bad.errors.length === 4 && Object.keys(bad.overrides).length === 0, JSON.stringify(bad.errors));
        check('50 is allowed (upper bound inclusive)', mps.parseOverrides('1001=50').errors.length === 0);
        check('conflicting duplicate Record ID rejected', mps.parseOverrides('1001=10\n1001=12').errors.length === 1);
        check('empty input → no overrides, no errors', (() => { const r = mps.parseOverrides(''); return !r.errors.length && !Object.keys(r.overrides).length; })());
        const base = mps.aggregateCenterWeek(raw, 'charleston', WEEK);
        const applied = mps.applyOverrides(base, { 1002: 20, 9999: 10 });
        const bravo = applied.participants.find((p) => p.recordId === '1002');
        check('override 1002=20 → $180, apricotTotal kept (29)', bravo.totalPoints === 20 && bravo.payment === 180 && bravo.apricotTotal === 29 && bravo.overridden);
        const ghost = applied.participants.find((p) => p.recordId === '9999');
        check('unknown Record ID appended as override-only row', ghost && ghost.notInApricot && ghost.payment === 90);
        check('center total recomputed: 50+20+0+10 = 80 pts · $720', applied.totals.totalPoints === 80 && applied.totals.totalPay === 720, JSON.stringify(applied.totals));
        check('base summary not mutated', base.participants.find((p) => p.recordId === '1002').totalPoints === 29);
    });

    await section('5. Amy (U02AGAUDSFL) exclusion', async () => {
        for (const key of mps.CENTER_KEYS) {
            const c = mps.getFirstShiftCenter(key);
            check(`${key}: Amy not in members, Justin is`, !c.members.includes(mps.AMY_USER_ID) && c.members.includes(mps.JUSTIN_USER_ID));
            check(`${key}: Amy cannot sign off`, mps.canUserSignOff(key, mps.AMY_USER_ID) === false);
        }
        check('Justin can sign off any center', mps.CENTER_KEYS.every((k) => mps.canUserSignOff(k, mps.JUSTIN_USER_ID)));
        check('random non-member cannot sign off', !mps.canUserSignOff('charleston', 'U00NOTAMEMBER'));
        const member = mps.getFirstShiftCenter('charleston').members.find((m) => m !== mps.JUSTIN_USER_ID);
        if (member) {
            check('Charleston member can sign off Charleston', mps.canUserSignOff('charleston', member));
            const otherCenterOnly = !mps.getFirstShiftCenter('columbia').members.includes(member);
            if (otherCenterOnly) check('Charleston member cannot sign off Columbia', !mps.canUserSignOff('columbia', member));
        }
        const slack = mockSlack();
        const res = await mps.handlePaySignoffBlockAction(
            { user: { id: mps.AMY_USER_ID }, channel: { id: 'C0CQP05T0QN' }, message: { ts: '1.1' }, trigger_id: 't' },
            { action_id: mps.APPROVE_ACTION_ID, value: `charleston|${WEEK.weekMonday}` },
            { slackClient: slack, postToHq: async () => {}, loader: fixtureLoader }
        );
        check('Amy approve click → unauthorized, no update / modal', res.reason === 'unauthorized' && !slack.calls.update.length && !slack.calls.viewsOpen.length);
        check('Amy gets an ephemeral denial only', slack.calls.postEphemeral.length === 1 && slack.calls.postEphemeral[0].user === mps.AMY_USER_ID);
        check('no sign-off recorded for Amy', !fs.existsSync(STATE_PATH) || !JSON.stringify(mps.readState(STATE_PATH)).includes(mps.AMY_USER_ID));
        const prep = mps.preparePaySignoffSubmission({
            user: { id: mps.AMY_USER_ID },
            view: { callback_id: mps.MODAL_CALLBACK_ID, private_metadata: JSON.stringify({ centerKey: 'charleston', weekMonday: WEEK.weekMonday }), state: { values: { notes_input: { value: { value: 'x' } } } } },
        });
        check('Amy modal submission rejected before ack', Boolean(prep.errors) && !prep.run);
    });

    await section('6. Block Kit card generation', async () => {
        const summary = mps.applyOverrides(mps.aggregateCenterWeek(raw, 'charleston', WEEK), { 1003: 12 });
        const blocks = mps.buildCenterCardBlocks('charleston', summary, null);
        check('header text', blocks[0].type === 'header' && blocks[0].text.text === '📋 Monday Points & Pay Sign-Off — Charleston (Mon, Dec 14 to Fri, Dec 18)', blocks[0].text.text);
        const text = blocks.filter((b) => b.type === 'section').map((b) => b.text.text).join('\n');
        check('participant line format', text.includes('• *Alpha Tester* (#1001): Mon 10 · Tue 10 · Wed 10 · Thu 10 · Fri 10 = *Total 50 pts ($450)*'), text);
        check('>10 pt/day tag', text.includes('⚠️ >10 pt/day (Wed 19)'));
        check('✏️ Overridden tag', text.includes('*Total 12 pts ($108)*') && text.includes('✏️ Overridden (Apricot: 0 pts)'));
        check('center total line', text.includes('*Center Total:* 3 participants · 91 pts · *$819*'), text.split('\n').slice(-2).join(' | '));
        const actions = blocks.find((b) => b.type === 'actions');
        const [approve, edit] = actions.elements;
        check('approve button', approve.action_id === 'fs_pay_signoff_approve' && approve.style === 'primary' && approve.value === 'charleston|2026-12-14' && approve.text.text === '✅ Sign Off — Points & Pay Correct');
        check('edit button', edit.action_id === 'fs_pay_signoff_edit' && edit.value === 'charleston|2026-12-14' && edit.text.text === '✏️ Fix Points & Sign Off');
        const signed = mps.buildCenterCardBlocks('charleston', summary, { status: 'approved', signedOffBy: 'U05Q28J97FH', signedOffAtEt: 'Mon, Dec 21, 2026, 9:05 AM ET' });
        const status = signed.find((b) => b.block_id === 'fs_pay_signoff_status');
        check('signed-off card shows receipt', status && status.elements[0].text.startsWith('✅ Signed off by <@U05Q28J97FH> on Mon, Dec 21, 2026, 9:05 AM ET'));
        const signedActions = signed.find((b) => b.type === 'actions');
        check('signed-off card keeps only ✏️ Amend Sign-Off', signedActions.elements.length === 1 && signedActions.elements[0].action_id === 'fs_pay_signoff_edit' && signedActions.elements[0].text.text === '✏️ Amend Sign-Off');
        check('≤ 50 blocks and every section ≤ 3000 chars', signed.length <= 50 && signed.every((b) => b.type !== 'section' || b.text.text.length <= 3000));
        const modal = mps.buildEditModal({ centerKey: 'charleston', weekMonday: WEEK.weekMonday, channelId: 'C1', messageTs: '2.2' }, { overrides: { 1002: 20 }, notes: 'prior' });
        const meta = JSON.parse(modal.private_metadata);
        check('modal callback + private_metadata', modal.callback_id === 'fs_pay_signoff_modal' && meta.centerKey === 'charleston' && meta.weekMonday === '2026-12-14' && meta.channelId === 'C1' && meta.messageTs === '2.2');
        const ov = modal.blocks.find((b) => b.block_id === 'overrides_input');
        const notes = modal.blocks.find((b) => b.block_id === 'notes_input');
        check('overrides_input optional multiline w/ instructions + prefill', ov.optional === true && ov.element.multiline && ov.hint.text.includes('RecordID=WeeklyPoints (e.g. 78777=36)') && ov.element.initial_value === '1002=20');
        check('notes_input required multiline', notes.optional === false && notes.element.multiline && notes.label.text === 'What was corrected / reason for adjustment');
        check('modal title ≤ 24 chars', modal.title.text.length <= 24);
    });

    await section('7. Post → approve → fix modal → reminder → all-3 rollup (mock Slack only)', async () => {
        const slack = mockSlack();
        const hq = [];
        const postToHq = async (p) => {
            hq.push(p.text);
            return { ok: true };
        };
        const posted = await mps.postAllCenterCards({ slackClient: slack, loader: fixtureLoader, week: WEEK });
        check('3 cards posted to the 3 center channels', posted.every((r) => r.posted) && JSON.stringify(slack.calls.postMessage.map((m) => m.channel).sort()) === JSON.stringify(['C0CQJMNCL4T', 'C0CQP05T0QN', 'C0CRK9URSSU']), JSON.stringify(posted));
        const again = await mps.postAllCenterCards({ slackClient: slack, loader: fixtureLoader, week: WEEK });
        check('re-post deduped per weekMonday', again.every((r) => r.skipped && r.reason === 'already_posted_for_week') && slack.calls.postMessage.length === 3);
        const forced = await mps.postCenterCard('spartanburg', { slackClient: slack, loader: fixtureLoader, week: WEEK, force: true });
        check('--force re-posts', forced.posted && slack.calls.postMessage.length === 4);

        const st = mps.readState(STATE_PATH);
        const chsCard = st.weeks[WEEK.weekMonday].centers.charleston.card;
        const member = mps.getFirstShiftCenter('charleston').members.find((m) => m !== mps.JUSTIN_USER_ID) || mps.JUSTIN_USER_ID;
        const r1 = await mps.handlePaySignoffBlockAction(
            { user: { id: member }, channel: { id: chsCard.channel }, message: { ts: chsCard.ts }, trigger_id: 't1' },
            { action_id: mps.APPROVE_ACTION_ID, value: `charleston|${WEEK.weekMonday}` },
            { slackClient: slack, postToHq, loader: fixtureLoader, now: NOW }
        );
        const saved = mps.readState(STATE_PATH).weeks[WEEK.weekMonday].centers.charleston;
        check('approve recorded (status, signedOffBy, signedOffAtEt)', saved.status === 'approved' && saved.signedOffBy === member && saved.signedOffAtEt === 'Mon, Dec 21, 2026, 9:05 AM ET', JSON.stringify(saved.signedOffAtEt));
        const upd = slack.calls.update.at(-1);
        check('card updated in place via chat.update', upd && upd.channel === chsCard.channel && upd.ts === chsCard.ts && JSON.stringify(upd.blocks).includes(`✅ Signed off by <@${member}>`));
        check('#justin-hq confirmation posted', hq.some((t) => t.includes('*Charleston* First Shift points & pay signed off') && t.includes('$711')));
        check('no rollup yet (1/3)', !r1.rollup.posted && !hq.some((t) => t.includes('All 3 Centers')));

        // Reminder: Columbia + Spartanburg unsigned.
        const rem = await mps.remindUnsignedCenters({ slackClient: slack, postToHq, week: WEEK });
        const threaded = slack.calls.postMessage.filter((m) => m.thread_ts);
        check('reminders threaded only on unsigned cards', rem.results.filter((r) => r.status === 'reminded').length === 2 && threaded.length === 2 && threaded.every((m) => m.channel !== 'C0CQP05T0QN'));
        check('#justin-hq told which centers are open', hq.some((t) => t.startsWith('⏰') && t.includes('Columbia') && t.includes('Spartanburg') && !t.includes('Charleston')));

        // Columbia via the fix modal (sync validation, then run).
        const colCard = mps.readState(STATE_PATH).weeks[WEEK.weekMonday].centers.columbia.card;
        const badPrep = mps.preparePaySignoffSubmission(
            { user: { id: mps.JUSTIN_USER_ID }, view: { callback_id: mps.MODAL_CALLBACK_ID, private_metadata: JSON.stringify({ centerKey: 'columbia', weekMonday: WEEK.weekMonday, channelId: colCard.channel, messageTs: colCard.ts }), state: { values: { overrides_input: { value: { value: '2001=99' } }, notes_input: { value: { value: '' } } } } } },
            { loader: fixtureLoader }
        );
        check('invalid modal → inline errors on both fields', badPrep.errors && badPrep.errors.overrides_input && badPrep.errors.notes_input);
        const pdfCalls = [];
        const prep = mps.preparePaySignoffSubmission(
            { user: { id: mps.JUSTIN_USER_ID }, view: { callback_id: mps.MODAL_CALLBACK_ID, private_metadata: JSON.stringify({ centerKey: 'columbia', weekMonday: WEEK.weekMonday, channelId: colCard.channel, messageTs: colCard.ts }), state: { values: { overrides_input: { value: { value: '2001=36' } }, notes_input: { value: { value: 'Charlie left early Friday' } } } } } },
            { loader: fixtureLoader, regenPdf: async (wk, ov) => { pdfCalls.push({ wk, ov }); return { ok: true, summary: 'participants=3' }; } }
        );
        check('valid modal → run()', typeof prep.run === 'function' && !prep.errors);
        const r2 = await prep.run({ slackClient: slack, postToHq, now: NOW });
        const colSaved = mps.readState(STATE_PATH).weeks[WEEK.weekMonday].centers.columbia;
        check('override + notes + sign-off saved', colSaved.status === 'approved' && colSaved.overrides['2001'] === 36 && colSaved.notes === 'Charlie left early Friday' && colSaved.totals.totalPay === 324);
        check('Pay PDF regen invoked with week + merged overrides', pdfCalls.length === 1 && pdfCalls[0].wk === '2026-12-14' && pdfCalls[0].ov['2001'] === 36);
        check('Columbia card updated in place', slack.calls.update.some((u) => u.ts === colCard.ts && JSON.stringify(u.blocks).includes('✏️ Overridden (Apricot: 40 pts)')));
        check('#justin-hq override summary', hq.some((t) => t.includes('*Columbia* First Shift points corrected') && t.includes('40 → *36 pts* ($324)') && t.includes('Charlie left early Friday')));
        check('still no rollup (2/3)', !r2.rollup.posted);

        // Spartanburg approve → rollup.
        const spbCard = mps.readState(STATE_PATH).weeks[WEEK.weekMonday].centers.spartanburg.card;
        const r3 = await mps.handlePaySignoffBlockAction(
            { user: { id: mps.JUSTIN_USER_ID }, channel: { id: spbCard.channel }, message: { ts: spbCard.ts }, trigger_id: 't3' },
            { action_id: mps.APPROVE_ACTION_ID, value: `spartanburg|${WEEK.weekMonday}` },
            { slackClient: slack, postToHq, loader: fixtureLoader, now: NOW }
        );
        const rollups = hq.filter((t) => t.startsWith('✅ All 3 Centers Signed Off — Prior-Week First Shift Payroll Ready'));
        check('all 3 signed off → rollup posted once', r3.rollup.posted && rollups.length === 1);
        check('rollup grand total 3+1+1 participants · 79+36+6 pts · $1,089', rollups[0].includes('*Total:* 5 participants · 121 pts · *$1,089*'), rollups[0]);
        const again2 = await mps.maybePostAllSignedOffRollup(WEEK.weekMonday, { postToHq, statePath: STATE_PATH });
        check('rollup not re-posted', !again2.posted && hq.filter((t) => t.startsWith('✅ All 3')).length === 1);

        // Edit button opens modal prefilled.
        const r4 = await mps.handlePaySignoffBlockAction(
            { user: { id: mps.JUSTIN_USER_ID }, channel: { id: colCard.channel }, message: { ts: colCard.ts }, trigger_id: 't4' },
            { action_id: mps.EDIT_ACTION_ID, value: `columbia|${WEEK.weekMonday}` },
            { slackClient: slack, postToHq, loader: fixtureLoader }
        );
        const opened = slack.calls.viewsOpen.at(-1);
        check('✏️ opens modal with trigger_id + existing overrides', r4.opened && opened.trigger_id === 't4' && JSON.stringify(opened.view).includes('2001=36'));
        const rem2 = await mps.remindUnsignedCenters({ slackClient: slack, postToHq, week: WEEK });
        check('no reminders once all signed off', rem2.results.every((r) => r.status === 'approved'));
    });

    await section('7b. Stage #program pay review report (1-tap approval + dedupe + PII-free)', async () => {
        const { createMockSupabase } = require('./test-mocks');
        const sb = createMockSupabase({ agent_jobs: [] });
        const fakePdfPath = path.join(TMP_DIR, 'First_Shift_Pay_Report_Program_Review_2026-12-14_to_2026-12-18.pdf');
        fs.writeFileSync(fakePdfPath, '%PDF-1.4 fake');
        let pdfCalls = 0;
        const pdfGenerator = async (wkMon, ov) => {
            pdfCalls += 1;
            return { ok: true, pdfPath: fakePdfPath, summary: `wk=${wkMon} ov=${Object.keys(ov).length}` };
        };
        const section7bLoader = async (args) => {
            const base = await fixtureLoader(args);
            return {
                ...base,
                enrollments: [
                    ...base.enrollments,
                    { record_id: '2098', name: 'LastWeek Starter', center: 'Columbia', start_date: '2026-12-14', end_date: '' },
                    { record_id: '82929', name: 'Tyler Kershaw', center: 'Columbia', start_date: '2026-12-21', end_date: '' },
                    { record_id: '81798', name: 'Davon Thompson', center: 'Columbia', start_date: '2026-11-10', end_date: '2026-12-15', exit_reason: 'Withdrew / Stopped Attending' },
                ],
            };
        };
        const r1 = await mps.stageProgramPayReviewReport({ week: WEEK, now: NOW, supabase: sb, loader: section7bLoader, statePath: STATE_PATH, pdfGenerator });
        check('stages needs_approval job', r1.staged === true && pdfCalls === 1 && sb.tables.agent_jobs.length === 1);
        const job = sb.tables.agent_jobs[0];
        check('job targets #program (C05EMJNGJNR) as slack_message with filePath', job.job_type === 'slack_message' && job.status === 'needs_approval' && job.output_payload.slackChannelId === mps.PROGRAM_CHANNEL_ID && job.output_payload.filePath === fakePdfPath && job.output_payload.subType === 'program_pay_review');
        check('message & markdown contain zero SSN / DOB / street address', !/\b\d{3}-\d{2}-\d{4}\b/.test(job.output_markdown) && !job.output_markdown.includes(FAKE_SSN) && !job.output_markdown.includes(FAKE_DOB) && !job.output_markdown.includes(FAKE_STREET));
        check('message includes center totals', job.output_payload.messageText.includes('*Charleston:*') && job.output_payload.messageText.includes('*Columbia:*') && job.output_payload.messageText.includes('*Spartanburg:*'));
        const startsSection = (job.output_payload.messageText.split('📤')[0] || '').split('📥')[1] || '';
        check('New Starts shows Today, 2026-12-21 (2 starts) including Tyler Kershaw', job.output_payload.messageText.includes('New Starts (Today, 2026-12-21) — 2:') && startsSection.includes('Hotel Tester (#1006, Charleston)') && startsSection.includes('Tyler Kershaw (#82929, Columbia)'));
        check('New Starts excludes last week (2026-12-14) starter', !startsSection.includes('LastWeek Starter'));
        check('Exits includes 2026-12-14 to 2026-12-21 window and Davon Thompson', job.output_payload.messageText.includes('Exits (2026-12-14 to 2026-12-21)') && job.output_payload.messageText.includes('Davon Thompson (#81798, Columbia)'));
        const r2 = await mps.stageProgramPayReviewReport({ week: WEEK, now: NOW, supabase: sb, loader: section7bLoader, statePath: STATE_PATH, pdfGenerator });
        check('second call dedupes (still 1 job, PDF not regenerated)', r2.skipped === true && r2.reason === 'already_staged' && pdfCalls === 1 && sb.tables.agent_jobs.length === 1);
        const r3 = await mps.stageProgramPayReviewReport({ week: WEEK, now: NOW, force: true, supabase: sb, loader: section7bLoader, statePath: STATE_PATH, pdfGenerator });
        check('force:true updates pending needs_approval job in place', r3.staged === true && r3.updated === true && r3.jobId === r1.jobId && sb.tables.agent_jobs.length === 1);
        sb.tables.agent_jobs[0].status = 'executed';
        const r4 = await mps.stageProgramPayReviewReport({ week: WEEK, now: NOW, force: true, supabase: sb, loader: section7bLoader, statePath: STATE_PATH, pdfGenerator });
        check('force:true after executed creates new rerun needs_approval job', r4.staged === true && r4.rerun === true && r4.jobId !== r1.jobId && sb.tables.agent_jobs.length === 2 && sb.tables.agent_jobs[1].title.includes('Updated'));
        sb.tables.agent_jobs[1].output_payload.slackHqChannelId = 'C_HQ';
        sb.tables.agent_jobs[1].output_payload.slackHqMessageTs = '1700000123.456';
        const r5 = await mps.stageProgramPayReviewReport({ week: WEEK, now: NOW, force: true, supabase: sb, loader: section7bLoader, statePath: STATE_PATH, pdfGenerator });
        check('force:true with executed + pending keeps Updated title & slackHqMessageTs', r5.staged === true && r5.updated === true && r5.jobId === r4.jobId && sb.tables.agent_jobs.length === 2 && sb.tables.agent_jobs[1].title.includes('Updated') && sb.tables.agent_jobs[1].output_payload.messageText.includes('Updated First Shift') && sb.tables.agent_jobs[1].output_payload.slackHqMessageTs === '1700000123.456');
    });

    await section('7c. Stage #first-shift-payments payroll report (1-tap approval + dedupe + zero PII in card text)', async () => {
        const { createMockSupabase } = require('./test-mocks');
        const sb = createMockSupabase({ agent_jobs: [] });
        const fakePdfPath = path.join(TMP_DIR, 'First_Shift_Pay_Report_2026-12-14_to_2026-12-18.pdf');
        fs.writeFileSync(fakePdfPath, '%PDF-1.4 fake 2-page');
        let pdfCalls = 0;
        const pdfGenerator = async (wkMon, ov) => {
            pdfCalls += 1;
            return { ok: true, pdfPath: fakePdfPath, summary: `wk=${wkMon} ov=${Object.keys(ov).length}` };
        };
        const section7cLoader = async (args) => {
            const base = await fixtureLoader(args);
            return {
                ...base,
                enrollments: [
                    ...base.enrollments,
                    { record_id: '2098', name: 'LastWeek Starter', center: 'Columbia', start_date: '2026-12-14', end_date: '' },
                    { record_id: '82929', name: 'Tyler Kershaw', center: 'Columbia', start_date: '2026-12-21', end_date: '' },
                    { record_id: '81798', name: 'Davon Thompson', center: 'Columbia', start_date: '2026-11-10', end_date: '2026-12-15', exit_reason: 'Withdrew / Stopped Attending' },
                ],
            };
        };
        const r1 = await mps.stageFirstShiftPaymentsReport({ week: WEEK, now: NOW, supabase: sb, loader: section7cLoader, statePath: STATE_PATH, pdfGenerator });
        check('stages needs_approval job', r1.staged === true && pdfCalls === 1 && sb.tables.agent_jobs.length === 1);
        const job = sb.tables.agent_jobs[0];
        check('job targets #first-shift-payments (C0BA0AUGNKB) with filePath', job.job_type === 'slack_message' && job.status === 'needs_approval' && job.output_payload.slackChannelId === 'C0BA0AUGNKB' && job.output_payload.recipientName === '#first-shift-payments' && job.output_payload.filePath === fakePdfPath && job.output_payload.subType === 'first_shift_payments_report');
        check('card text & markdown contain zero SSN / DOB / street address', !/\b\d{3}-\d{2}-\d{4}\b/.test(job.output_markdown) && !job.output_markdown.includes(FAKE_SSN) && !job.output_markdown.includes(FAKE_DOB) && !job.output_markdown.includes(FAKE_STREET));
        check('message includes Total Payroll & center lines', job.output_payload.messageText.includes('• Total Payroll:') && job.output_payload.messageText.includes('• Charleston:') && job.output_payload.messageText.includes('• Columbia:') && job.output_payload.messageText.includes('• Spartanburg:'));
        check('New Starts bullet includes Today 2026-12-21 (2) + Tyler Kershaw and excludes LastWeek Starter', job.output_payload.messageText.includes('New Starts (Today, 2026-12-21 — 2, Page 2 PEX / W-9 setup info included):') && job.output_payload.messageText.includes('Tyler Kershaw (#82929, Columbia 12/21)') && !job.output_payload.messageText.includes('LastWeek Starter'));
        check('Exits bullet includes 2026-12-14 to 2026-12-21 and Davon Thompson', job.output_payload.messageText.includes('Exits (2026-12-14 to 2026-12-21 — 1):') && job.output_payload.messageText.includes('Davon Thompson (#81798, Columbia 12/15 — Withdrew / Stopped Attending)'));
        const r2 = await mps.stageFirstShiftPaymentsReport({ week: WEEK, now: NOW, supabase: sb, loader: section7cLoader, statePath: STATE_PATH, pdfGenerator });
        check('second call dedupes (still 1 job, PDF not regenerated)', r2.skipped === true && r2.reason === 'already_staged' && pdfCalls === 1 && sb.tables.agent_jobs.length === 1);
        const r3 = await mps.stageFirstShiftPaymentsReport({ week: WEEK, now: NOW, force: true, supabase: sb, loader: section7cLoader, statePath: STATE_PATH, pdfGenerator });
        check('force:true updates pending job in place', r3.staged === true && r3.updated === true && r3.jobId === r1.jobId && sb.tables.agent_jobs.length === 1);
        sb.tables.agent_jobs[0].status = 'executed';
        const r4 = await mps.stageFirstShiftPaymentsReport({ week: WEEK, now: NOW, force: true, supabase: sb, loader: section7cLoader, statePath: STATE_PATH, pdfGenerator });
        check('force:true after executed creates Updated rerun job', r4.staged === true && r4.rerun === true && r4.jobId !== r1.jobId && sb.tables.agent_jobs.length === 2 && sb.tables.agent_jobs[1].title.includes('Updated') && sb.tables.agent_jobs[1].output_payload.messageText.startsWith('Updated First Shift Payroll Report'));
    });

    await section('8. Preview + no-PII / no-network guarantees', async () => {
        const preview = await mps.buildPreview({ week: WEEK, loader: fixtureLoader, statePath: STATE_PATH });
        check('preview builds 3 center cards', preview.length === 3 && preview.every((p) => p.blocks[0].type === 'header'));
        const stateText = fs.readFileSync(STATE_PATH, 'utf8');
        check('state file has no SSN / DOB / address', !stateText.includes(FAKE_SSN) && !stateText.includes(FAKE_DOB) && !stateText.includes(FAKE_STREET) && !/\b\d{3}-\d{2}-\d{4}\b/.test(stateText));
        check('no Amy anywhere in state', !stateText.includes(mps.AMY_USER_ID));
        check('ZERO live Slack / network calls', networkCalls.length === 0, networkCalls.join(', '));
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
})().catch((e) => {
    console.error(e);
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    process.exit(1);
});
