/**
 * Instant Turn90 Program Exit Alerts — First Shift (FS) & Reentry Navigation (RN).
 *
 * Reads Program_Exits_Latest.json (written by Turn90 generate_combined_report.py) and posts one #justin-hq
 * card listing every FS / RN exit that has not been alerted yet (ledger: data/seen-program-exits.json).
 *
 * Wiring:
 *   - slack-hq.js postCenterOpsRollup()   → checkAndAlertProgramExits({ slackClient: web }) after each daily dispatch
 *   - slack-hq.js #justin-hq chat command → "recent exits" / "program exits" / "rn exits" / "fs exits" / "check exits"
 *   - sync.js runFirstShiftRosterPrep()    → Fridays 3:45 PM ET with refreshFirst: true
 *
 * First run seeds every exit dated before today (ET) as already seen so historical exits never spam;
 * exits dated today or later stay unseen and alert immediately. Only exits from the last 14 days ever alert.
 * Never includes SSN / DOB / home address (snippets are SSN-redacted defensively).
 *
 * CLI:
 *   node program-exit-alerts.js --preview [--refresh]   → prints the alert that WOULD post, ZERO Slack calls, no ledger writes
 *   node program-exit-alerts.js --send-now [--refresh]  → posts live to #justin-hq and records the ledger
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const TZ = 'America/New_York';
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const PIPELINE_DIR = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report';
const EXITS_JSON_PATH = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/reports/Program_Exits_Latest.json';
const SEEN_LEDGER_PATH = path.join(__dirname, 'data', 'seen-program-exits.json');
const PYTHON_BIN = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const ALERT_WINDOW_DAYS = 14;
const LEDGER_RETENTION_DAYS = 90;
const MAX_EXITS_PER_MESSAGE = 20;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** YYYY-MM-DD + n days (calendar math in UTC so DST never shifts the date). */
function addDays(isoDate, n) {
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function escapeMrkdwn(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function redactSsn(txt) {
    return String(txt ?? '').replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED-SSN]');
}

function exitKey(e) {
    return `${e.record_id}|${e.program}|${e.exit_date}`;
}

function section(text) {
    return { type: 'section', text: { type: 'mrkdwn', text: clip(text, 2900) || ' ' } };
}

function context(text) {
    return { type: 'context', elements: [{ type: 'mrkdwn', text: clip(text, 2900) || ' ' }] };
}

function header(text) {
    return { type: 'header', text: { type: 'plain_text', text: clip(text, 150), emoji: true } };
}

function blocksToText(blocks) {
    return blocks
        .map((b) => {
            if (b.type === 'header') return `== ${b.text.text} ==`;
            if (b.type === 'section') return b.text.text;
            if (b.type === 'context') return b.elements.map((el) => el.text).join(' ');
            if (b.type === 'divider') return '---';
            return '';
        })
        .filter(Boolean)
        .join('\n');
}

function writeJsonAtomic(filePath, obj) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
function readExitsJson() {
    try {
        if (!fs.existsSync(EXITS_JSON_PATH)) return null;
        const data = JSON.parse(fs.readFileSync(EXITS_JSON_PATH, 'utf8'));
        return data && Array.isArray(data.exits) ? data : null;
    } catch (e) {
        console.warn('[Program Exits] Could not parse exits JSON:', e.message);
        return null;
    }
}

function refreshExitsJson() {
    return new Promise((resolve) => {
        execFile(
            PYTHON_BIN,
            ['generate_combined_report.py', '--no-ai'],
            { cwd: PIPELINE_DIR, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
            (err, _stdout, stderr) => {
                if (err) console.warn('[Program Exits] Report refresh failed:', clip(err.message || stderr, 400));
                resolve(!err);
            }
        );
    });
}

/** Returns { ledger, newlySeeded, unreadable }. First run seeds exits dated before today as seen. */
function loadOrSeedLedger(exits, today = todayEt()) {
    if (fs.existsSync(SEEN_LEDGER_PATH)) {
        try {
            const ledger = JSON.parse(fs.readFileSync(SEEN_LEDGER_PATH, 'utf8')) || {};
            if (!ledger.seen || typeof ledger.seen !== 'object') ledger.seen = {};
            return { ledger, newlySeeded: false, unreadable: false };
        } catch (e) {
            console.warn('[Program Exits] Ledger unreadable — refusing to alert/overwrite:', e.message);
            return { ledger: { seen: {} }, newlySeeded: false, unreadable: true };
        }
    }
    const seen = {};
    for (const e of exits) {
        if (e.exit_date < today) seen[exitKey(e)] = { seeded: true, exit_date: e.exit_date, fullname: e.fullname };
    }
    return { ledger: { seededAt: new Date().toISOString(), seen }, newlySeeded: true, unreadable: false };
}

function pruneLedger(ledger, today = todayEt()) {
    const floor = addDays(today, -LEDGER_RETENTION_DAYS);
    for (const [k, v] of Object.entries(ledger.seen || {})) {
        if (v && v.exit_date && v.exit_date < floor) delete ledger.seen[k];
    }
    return ledger;
}

// ---------------------------------------------------------------------------
// Block builders
// ---------------------------------------------------------------------------
function exitLines(e) {
    const icon = e.program === 'First Shift' ? '🏗️' : '🧭';
    const reason = /unspecified/i.test(e.exit_reason || '')
        ? '⚠️ *Unspecified (No exit reason in Apricot)*'
        : `*${escapeMrkdwn(e.exit_reason)}*`;
    const lines = [
        `*${icon} ${e.program} Exit — ${escapeMrkdwn(e.fullname)}* (#${e.record_id} · ${escapeMrkdwn(e.center)} · CM: ${escapeMrkdwn(e.case_manager)})`,
        `Enrolled: ${e.start_date || '—'} → Exited: *${e.exit_date}*`,
        `Reason: ${reason}`,
    ];
    if (e.last_note) {
        lines.push(
            `Last note (${e.last_note.date}, ${escapeMrkdwn(e.last_note.staff)}): _"${escapeMrkdwn(redactSsn(clip(e.last_note.snippet, 120)))}"_`
        );
    }
    return lines.join('\n');
}

function buildExitAlertBlocks(unseen, auditMeta = {}) {
    const shown = unseen.slice(0, MAX_EXITS_PER_MESSAGE);
    const blocks = [
        header(`🚪 Turn90 Program Exit Alert — ${unseen.length} New Exit${unseen.length === 1 ? '' : 's'} (RN & FS)`),
        context(`Apricot Report ${auditMeta.report_date || '—'} · First Shift & Reentry Navigation exits detected`),
        { type: 'divider' },
    ];
    for (const e of shown) blocks.push(section(exitLines(e)));
    if (unseen.length > shown.length) {
        blocks.push(context(`+${unseen.length - shown.length} more exit(s) — see the Reentry Navigation report (Section 8).`));
    }
    return blocks.slice(0, 50);
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------
function getSlackClient(slackClient) {
    if (slackClient) return slackClient;
    const token = process.env.SLACK_BOT_TOKEN;
    if (!token) throw new Error('SLACK_BOT_TOKEN not configured.');
    const { WebClient } = require('@slack/web-api');
    return new WebClient(token);
}

async function checkAndAlertProgramExits({ slackClient = null, refreshFirst = false, dryRun = false } = {}) {
    if (refreshFirst) await refreshExitsJson();
    const data = readExitsJson();
    if (!data) return { alerted: 0, skipped: true, reason: 'no_exits_json', exits: [] };

    const today = todayEt();
    const windowFloor = addDays(today, -ALERT_WINDOW_DAYS);
    const { ledger, newlySeeded, unreadable } = loadOrSeedLedger(data.exits, today);
    if (unreadable) return { alerted: 0, skipped: true, reason: 'ledger_unreadable', exits: [] };

    const unseen = data.exits.filter((e) => e.exit_date >= windowFloor && !ledger.seen[exitKey(e)]);
    const auditMeta = { report_date: data.report_date, generated_at: data.generated_at, source_xlsx: data.source_xlsx };

    if (!unseen.length) {
        if (newlySeeded && !dryRun) writeJsonAtomic(SEEN_LEDGER_PATH, pruneLedger(ledger, today));
        return { alerted: 0, seeded: newlySeeded, exits: [] };
    }

    const blocks = buildExitAlertBlocks(unseen, auditMeta);
    const message = blocksToText(blocks);
    if (dryRun) return { dryRun: true, alerted: unseen.length, seeded: newlySeeded, exits: unseen, message, blocks };

    const web = getSlackClient(slackClient);
    const channel = process.env.SLACK_HQ_CHANNEL_ID || JUSTIN_HQ_CHANNEL_ID;
    const res = await web.chat.postMessage({
        channel,
        text: clip(`🚪 Turn90 Program Exit Alert — ${unseen.length} new RN/FS exit(s)`, 3000),
        blocks,
        unfurl_links: false,
        unfurl_media: false,
    });
    const alertedAt = new Date().toISOString();
    for (const e of unseen) {
        ledger.seen[exitKey(e)] = { alertedAt, exit_date: e.exit_date, fullname: e.fullname, program: e.program };
    }
    writeJsonAtomic(SEEN_LEDGER_PATH, pruneLedger(ledger, today));
    return { alerted: unseen.length, seeded: newlySeeded, channel, ts: res?.ts, exits: unseen };
}

/** #justin-hq on-demand: formatted list of FS & RN exits in the last `days` days (from Program_Exits_Latest.json). */
function getRecentExitsSummary(days = 7) {
    const data = readExitsJson();
    if (!data) return '⚠️ Program_Exits_Latest.json not found — run the supervision report first.';
    const floor = addDays(data.report_date || todayEt(), -days);
    const recent = data.exits.filter((e) => e.exit_date >= floor);
    const fsCount = recent.filter((e) => e.program === 'First Shift').length;
    const rnCount = recent.length - fsCount;
    const head = `🚪 *FS & RN Exits — Last ${days} Days* (Apricot report ${data.report_date}): *${recent.length}* total · 🏗️ FS ${fsCount} · 🧭 RN ${rnCount}`;
    if (!recent.length) return `${head}\n_No First Shift or Reentry Navigation exits in this window._`;
    const lines = recent.slice(0, 30).map((e) => {
        const icon = e.program === 'First Shift' ? '🏗️' : '🧭';
        const reason = /unspecified/i.test(e.exit_reason || '') ? '⚠️ Unspecified' : escapeMrkdwn(e.exit_reason);
        return `• ${e.exit_date} ${icon} *${escapeMrkdwn(e.fullname)}* (#${e.record_id} · ${escapeMrkdwn(e.center)} · CM: ${escapeMrkdwn(e.case_manager)}) — ${reason}`;
    });
    if (recent.length > 30) lines.push(`_+${recent.length - 30} more_`);
    return clip([head, ...lines].join('\n'), 3800);
}

module.exports = {
    EXITS_JSON_PATH,
    SEEN_LEDGER_PATH,
    exitKey,
    redactSsn,
    readExitsJson,
    buildExitAlertBlocks,
    checkAndAlertProgramExits,
    getRecentExitsSummary,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    (async () => {
        const refreshFirst = args.includes('--refresh');
        if (args.includes('--send-now')) {
            const res = await checkAndAlertProgramExits({ refreshFirst, dryRun: false });
            console.log(JSON.stringify({ ...res, exits: (res.exits || []).map(exitKey) }, null, 2));
            return;
        }
        // Default / --preview: ZERO Slack calls, no ledger writes.
        const res = await checkAndAlertProgramExits({ refreshFirst, dryRun: true });
        console.log(
            JSON.stringify({ dryRun: true, alerted: res.alerted, seeded: res.seeded ?? false, reason: res.reason, exits: (res.exits || []).map(exitKey) }, null, 2)
        );
        if (res.message) {
            console.log('\n--- #justin-hq alert preview ---');
            console.log(res.message);
        }
        console.log('\n--- Recent exits summary (last 7 days) ---');
        console.log(getRecentExitsSummary(7));
    })().catch((e) => {
        console.error('[Program Exits] Error:', e.message || e);
        process.exitCode = 1;
    });
}
