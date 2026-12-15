'use strict';

/**
 * Friday 3:00 PM ET First Shift Curriculum Module Printing Reminder → #program.
 *
 * Turn90 curriculum rotates through Modules 1–6, 8, 9 (there is NO Module 7) on an 8-week cycle.
 * Each Friday the three First Shift Program Managers are reminded to print next week's module.
 *
 * CLI:
 *   node curriculum-print-reminder.js --preview    # print schedule + message JSON (no Slack send)
 *   node curriculum-print-reminder.js --send-now   # force-post this Friday's reminder to #program
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const TZ = 'America/New_York';
const STATE_PATH = path.join(__dirname, 'state.json');
const PROGRAM_CHANNEL_ID = process.env.TURN90_PROGRAM_CHANNEL_ID || 'C05EMJNGJNR'; // #program
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const DAY_MS = 86_400_000;

const PROGRAM_MANAGERS = Object.freeze([
    { center: 'Charleston', label: 'TB', userId: 'U05Q28J97FH' },
    { center: 'Columbia', label: 'Jenn', userId: 'U095JP2TY85' },
    { center: 'Spartanburg', label: 'Diyoung', userId: 'U09GUAS9VHA' },
]);

// 8-module cycle — STRICTLY skipping Module 7 (no Module 7 exists).
const CURRICULUM_MODULES = Object.freeze([
    { num: 1, title: 'Thinking' },
    { num: 2, title: 'Feelings' },
    { num: 3, title: 'Thinking Errors' },
    { num: 4, title: 'Personality' },
    { num: 5, title: 'Low Frustration Tolerance' },
    { num: 6, title: 'Control' },
    { num: 8, title: 'Support Network' },
    { num: 9, title: 'Ideal Self' },
]);
const ANCHOR_FRIDAY = '2026-12-18'; // Friday 2026-12-18 -> Module 9 (index 7)
const ANCHOR_INDEX = 7;

// ---------------------------------------------------------------------------
// Date helpers (pure YYYY-MM-DD arithmetic in UTC to avoid DST drift)
// ---------------------------------------------------------------------------
function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function assertDateStr(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw new Error(`Invalid date (expected YYYY-MM-DD): ${dateStr}`);
}

function utcMs(dateStr) {
    assertDateStr(dateStr);
    const [y, m, d] = dateStr.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
}

function addDays(dateStr, days) {
    return new Date(utcMs(dateStr) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Snap any date to its target Friday: Fri → same day, Sun–Thu → this week's Friday, Sat → next Friday. */
function resolveTargetFriday(dateStr = todayEt()) {
    const dow = new Date(utcMs(dateStr)).getUTCDay(); // 0=Sun..6=Sat
    if (dow === 5) return dateStr;
    if (dow === 6) return addDays(dateStr, 6);
    return addDays(dateStr, 5 - dow);
}

function getModuleForFriday(fridayDateStr) {
    const friday = resolveTargetFriday(fridayDateStr);
    const weeks = Math.round((utcMs(friday) - utcMs(ANCHOR_FRIDAY)) / (7 * DAY_MS));
    const n = CURRICULUM_MODULES.length;
    const idx = (((ANCHOR_INDEX + weeks) % n) + n) % n;
    const nextIdx = (idx + 1) % n;
    return {
        friday,
        module: CURRICULUM_MODULES[idx],
        nextModule: CURRICULUM_MODULES[nextIdx],
        classWeekMonday: addDays(friday, 3),
        classWeekFriday: addDays(friday, 7),
        nextReminderFriday: addDays(friday, 7),
        weeksFromAnchor: weeks,
    };
}

function getUpcomingSchedule(count = 8, fromDate = todayEt()) {
    const start = resolveTargetFriday(fromDate);
    return Array.from({ length: count }, (_, i) => getModuleForFriday(addDays(start, i * 7)));
}

// ---------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------
function buildCurriculumPrintMessage(info) {
    const m = info.module;
    const pmLine = PROGRAM_MANAGERS.map((pm) => `<@${pm.userId}> (${pm.center})`).join(' • ');
    const mentions = PROGRAM_MANAGERS.map((pm) => `<@${pm.userId}>`).join(' ');
    const header = `🖨️ Friday Curriculum Printing Reminder — Module ${m.num}: ${m.title}`;
    const body =
        `Program Managers: ${pmLine}` +
        `\n\nPlease print *Module ${m.num}: ${m.title}* materials this afternoon for next week's First Shift classes ` +
        `(*${info.classWeekMonday}* – *${info.classWeekFriday}*):` +
        `\n• *Participant Workbooks* — Module ${m.num} (${m.title})` +
        `\n• *Afternoon Role-Play / Case Studies* — Module ${m.num}` +
        '\n• *Source Folder:* `Shared drives → Program → First Shift Materials`';
    const footer =
        `8-Week Rotation: Modules 1–6, 8, 9 (skipping 7) • Following Friday (${info.nextReminderFriday}): ` +
        `Module ${info.nextModule.num}: ${info.nextModule.title}`;
    return {
        text: `${mentions} ${header} — please print Module ${m.num} (${m.title}) for ${info.classWeekMonday} – ${info.classWeekFriday}.`,
        blocks: [
            { type: 'header', text: { type: 'plain_text', text: header.slice(0, 150), emoji: true } },
            { type: 'section', text: { type: 'mrkdwn', text: body } },
            { type: 'context', elements: [{ type: 'mrkdwn', text: footer }] },
        ],
    };
}

function formatScheduleText(schedule) {
    return schedule
        .map((s) => `• *${s.friday}* → Module ${s.module.num}: ${s.module.title} (classes ${s.classWeekMonday} – ${s.classWeekFriday})`)
        .join('\n');
}

// ---------------------------------------------------------------------------
// State (state.json → curriculumPrintReminder; sync.js saveState preserves this key)
// ---------------------------------------------------------------------------
function readState() {
    try {
        return fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {} : {};
    } catch (e) {
        console.warn('[Curriculum Print] Could not parse state.json:', e.message);
        return null; // unreadable — never overwrite it
    }
}

function writeReminderState(entry) {
    const state = readState();
    if (state === null) return;
    state.curriculumPrintReminder = entry;
    const tmp = `${STATE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_PATH);
}

// ---------------------------------------------------------------------------
// Slack posting (bot is NOT in #program → prefer user tokens that are members)
// ---------------------------------------------------------------------------
const FALLTHROUGH_ERRORS = new Set(['not_in_channel', 'channel_not_found', 'invalid_auth', 'not_authed', 'token_revoked', 'account_inactive']);

async function postWithTokenFallback(payload) {
    const { WebClient } = require('@slack/web-api');
    const tokens = [process.env.SLACK_ADMIN_USER_TOKEN, process.env.SLACK_USER_TOKEN, process.env.SLACK_BOT_TOKEN].filter(Boolean);
    if (!tokens.length) throw new Error('No Slack token configured (SLACK_ADMIN_USER_TOKEN / SLACK_USER_TOKEN / SLACK_BOT_TOKEN).');
    let lastErr = null;
    for (const token of tokens) {
        try {
            const web = new WebClient(token);
            return await web.chat.postMessage({ unfurl_links: false, unfurl_media: false, ...payload });
        } catch (e) {
            const code = e?.data?.error || '';
            lastErr = e;
            if (FALLTHROUGH_ERRORS.has(code)) continue;
            throw e;
        }
    }
    throw lastErr || new Error('All Slack tokens failed to post.');
}

async function postFridayCurriculumPrintReminder({ force = false, fridayDate = null } = {}) {
    const targetFriday = fridayDate ? resolveTargetFriday(fridayDate) : resolveTargetFriday(todayEt());
    const info = getModuleForFriday(targetFriday);
    if (!force) {
        const prev = (readState() || {}).curriculumPrintReminder;
        if (prev && prev.lastSentFriday === targetFriday) return { skipped: true, reason: 'already_sent', ...info };
    }
    const msg = buildCurriculumPrintMessage(info);
    const res = await postWithTokenFallback({ channel: PROGRAM_CHANNEL_ID, ...msg });
    writeReminderState({
        lastSentFriday: targetFriday,
        lastSentAt: new Date().toISOString(),
        channel: PROGRAM_CHANNEL_ID,
        ts: res.ts,
        moduleNum: info.module.num,
        moduleTitle: info.module.title,
    });
    return { ok: true, ts: res.ts, channel: PROGRAM_CHANNEL_ID, ...info };
}

module.exports = {
    TZ,
    PROGRAM_CHANNEL_ID,
    JUSTIN_HQ_CHANNEL_ID,
    PROGRAM_MANAGERS,
    CURRICULUM_MODULES,
    ANCHOR_FRIDAY,
    ANCHOR_INDEX,
    todayEt,
    resolveTargetFriday,
    getModuleForFriday,
    getUpcomingSchedule,
    buildCurriculumPrintMessage,
    formatScheduleText,
    postFridayCurriculumPrintReminder,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    (async () => {
        if (args.includes('--send-now')) {
            const res = await postFridayCurriculumPrintReminder({ force: true });
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        // Default / --preview: never sends to Slack.
        const info = getModuleForFriday(resolveTargetFriday(todayEt()));
        const msg = buildCurriculumPrintMessage(info);
        console.log(JSON.stringify({ info, message: msg }, null, 2));
        console.log('\n--- Formatted Preview ---');
        console.log(msg.blocks[0].text.text);
        console.log(msg.blocks[1].text.text);
        console.log(msg.blocks[2].elements[0].text);
        console.log('\n--- Upcoming 9-Week Rotation ---');
        console.log('Friday      | Module');
        console.log('------------|---------------------------------');
        for (const s of getUpcomingSchedule(9)) {
            console.log(`${s.friday}  | Module ${s.module.num}: ${s.module.title}`);
        }
    })().catch((e) => {
        console.error('[Curriculum Print] Error:', e.message || e);
        process.exitCode = 1;
    });
}
