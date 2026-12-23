'use strict';

/**
 * First Shift Monday Points & Pay Sign-Off — prior-week (Mon–Fri) points + $9/pt pay cards for the 3 First Shift
 * centers (#t90-charleston-ops, #t90-columbia-ops, #t90-spartanburg-ops).
 *
 *  1. Monday 8:00 AM ET (sync.js): each center gets a Block Kit card listing every active / prior-week First Shift
 *     participant with Mon..Fri Apricot points, weekly total and pay (total × $9), plus anomaly flags
 *     (⚠️ >10 pts in one day = likely duplicate Apricot entry, ⚠️ 0 pts).
 *  2. Center staff tap ✅ Sign Off (points correct) or ✏️ Fix Points & Sign Off (modal: RecordID=WeeklyPoints
 *     overrides + required reason). Sign-offs + overrides persist in data/fs-pay-signoff-state.json; the card is
 *     updated in place and #justin-hq gets a receipt. When all 3 centers are signed off, #justin-hq gets a
 *     "Payroll Ready" rollup.
 *  3. Monday 11:30 AM ET (sync.js): gentle in-thread reminder for any center that has not signed off.
 *
 * Non-negotiables enforced here:
 *  - U02AGAUDSFL (Amy) is never served and never configured into any #t90-*-ops center.
 *  - No SSN / DOB / home address is ever read: fs_pay_points_loader.py reads ONLY whitelisted columns of
 *    "Points - Rows" and "Enrollments and Exits - Rows" (never "Bio Info - Rows").
 *  - --preview makes ZERO Slack / network calls.
 *
 * Runtime file (git-ignored, mac-daemon/data/):
 *  - fs-pay-signoff-state.json   per-week card ts, sign-offs, overrides, totals snapshot (no PII)
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const AMY_USER_ID = 'U02AGAUDSFL';
const EXCLUDED_USER_IDS = new Set([AMY_USER_ID]);
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const PROGRAM_CHANNEL_ID = process.env.TURN90_PROGRAM_CHANNEL_ID || 'C05EMJNGJNR'; // #program
const FIRST_SHIFT_PAYMENTS_CHANNEL_ID = process.env.TURN90_FIRST_SHIFT_PAYMENTS_CHANNEL_ID || 'C0BA0AUGNKB'; // #first-shift-payments
const PAY_REPORTS_DIR = '/Users/justinevans/Desktop/Programs/Pay Reports';
const TZ = 'America/New_York';
const RATE_PER_POINT = 9;
const MAX_DAY_POINTS = 10;
const MAX_WEEK_OVERRIDE_POINTS = 50;
const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

const TURN90_PIPELINE_DIR = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report';
const DEFAULT_XLSX_PATH = path.join(TURN90_PIPELINE_DIR, 'apricot_exports', 'apricot_latest.xlsx');
const PAY_PDF_SCRIPT = path.join(TURN90_PIPELINE_DIR, 'generate_first_shift_pay_pdf.py');
const LOADER_PATH = path.join(__dirname, 'fs_pay_points_loader.py');
const FRAMEWORK_PYTHON = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const PYTHON = fs.existsSync(FRAMEWORK_PYTHON) ? FRAMEWORK_PYTHON : 'python3';

const DATA_DIR = path.join(__dirname, 'data');
const STATE_PATH = process.env.FS_PAY_SIGNOFF_STATE_PATH || path.join(DATA_DIR, 'fs-pay-signoff-state.json');
const CHANNELS_PATH = path.join(__dirname, 'center-ops-channels.json');

const ACTION_PREFIX = 'fs_pay_signoff_';
const APPROVE_ACTION_ID = 'fs_pay_signoff_approve';
const EDIT_ACTION_ID = 'fs_pay_signoff_edit';
const MODAL_CALLBACK_ID = 'fs_pay_signoff_modal';
const ACTIONS_BLOCK_ID = 'fs_pay_signoff_actions';
const STATUS_BLOCK_ID = 'fs_pay_signoff_status';
const WEEK_HISTORY_KEEP = 12;

const FIRST_SHIFT_CENTER_DEFS = Object.freeze([
    { key: 'charleston', label: 'Charleston', channelName: 't90-charleston-ops', defaultChannelId: 'C0CQP05T0QN' },
    { key: 'columbia', label: 'Columbia', channelName: 't90-columbia-ops', defaultChannelId: 'C0CRK9URSSU' },
    { key: 'spartanburg', label: 'Spartanburg', channelName: 't90-spartanburg-ops', defaultChannelId: 'C0CQJMNCL4T' },
]);
const CENTER_KEYS = FIRST_SHIFT_CENTER_DEFS.map((c) => c.key);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function escapeMrkdwn(text) {
    return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function plain(text, max = 150) {
    return { type: 'plain_text', text: clip(text, max) || ' ', emoji: true };
}

function money(n) {
    return `$${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
}

function isExcludedUser(userId) {
    return EXCLUDED_USER_IDS.has(String(userId || ''));
}

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        console.warn(`[FS Pay Sign-Off] Could not parse ${path.basename(filePath)}:`, e.message);
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Dates (all calendar math on ISO strings at UTC noon — no DST edge cases)
// ---------------------------------------------------------------------------
function isIsoDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
    const d = new Date(`${s}T12:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(iso, n) {
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function mondayOf(iso) {
    const dow = new Date(`${iso}T12:00:00Z`).getUTCDay();
    return addDays(iso, dow === 0 ? -6 : 1 - dow);
}

function etDate(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function formatEtTimestamp(now = new Date()) {
    const s = new Intl.DateTimeFormat('en-US', {
        timeZone: TZ,
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    }).format(now);
    return `${s.replace(/[  ]/g, ' ')} ET`;
}

function shortDayLabel(iso) {
    const d = new Date(`${iso}T12:00:00Z`);
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(d);
}

/**
 * Prior completed Mon–Fri payroll week in America/New_York (same convention as generate_first_shift_pay_pdf.py:
 * Monday of the current ET week minus 7 days). `weekOverride` (any YYYY-MM-DD) selects the Mon–Fri week containing it.
 */
function computePriorWeek(now = new Date(), weekOverride = null) {
    let weekMonday;
    if (weekOverride) {
        if (!isIsoDate(weekOverride)) throw new Error(`--week must be YYYY-MM-DD (got "${weekOverride}")`);
        weekMonday = mondayOf(weekOverride);
    } else {
        weekMonday = addDays(mondayOf(etDate(now)), -7);
    }
    const days = [0, 1, 2, 3, 4].map((i) => addDays(weekMonday, i));
    return { weekMonday, weekFriday: days[4], days, label: `${shortDayLabel(days[0])} to ${shortDayLabel(days[4])}` };
}

// ---------------------------------------------------------------------------
// Centers + authorization (Amy always stripped, Justin always included)
// ---------------------------------------------------------------------------
let channelsCache = { at: 0, data: null };

function readCenterChannels() {
    if (!channelsCache.data || Date.now() - channelsCache.at > 60_000) {
        channelsCache = { at: Date.now(), data: readJson(CHANNELS_PATH, {}) || {} };
    }
    return channelsCache.data;
}

function getFirstShiftCenter(centerKey) {
    const def = FIRST_SHIFT_CENTER_DEFS.find((c) => c.key === String(centerKey || '').toLowerCase());
    if (!def) return null;
    const cfg = readCenterChannels()[def.key] || {};
    const members = Array.from(new Set([JUSTIN_USER_ID, ...(cfg.members || []).map(String)])).filter((m) => !isExcludedUser(m));
    return { ...def, channelId: cfg.channelId || def.defaultChannelId, members };
}

function getFirstShiftCenters() {
    return CENTER_KEYS.map(getFirstShiftCenter);
}

function getFirstShiftCenterByChannel(channelId) {
    return getFirstShiftCenters().find((c) => c.channelId === channelId) || null;
}

/** Justin or a configured member of that First Shift center — never Amy. */
function canUserSignOff(centerKey, userId) {
    if (!userId || isExcludedUser(userId)) return false;
    const center = getFirstShiftCenter(centerKey);
    if (!center) return false;
    return userId === JUSTIN_USER_ID || center.members.includes(userId);
}

function parseActionValue(value) {
    const [centerKey = '', weekMonday = ''] = String(value || '').split('|');
    const key = centerKey.trim().toLowerCase();
    const wk = weekMonday.trim();
    if (!CENTER_KEYS.includes(key) || !isIsoDate(wk)) return null;
    return { centerKey: key, weekMonday: mondayOf(wk) };
}

// ---------------------------------------------------------------------------
// State (data/fs-pay-signoff-state.json — atomic tmp + rename)
// ---------------------------------------------------------------------------
function readState(statePath = STATE_PATH) {
    const s = readJson(statePath, null);
    return s && typeof s === 'object' && s.weeks ? s : { version: 1, weeks: {} };
}

function mutateState(fn, statePath = STATE_PATH) {
    const state = readState(statePath);
    const out = fn(state);
    const weeks = Object.keys(state.weeks).sort();
    for (const w of weeks.slice(0, Math.max(0, weeks.length - WEEK_HISTORY_KEEP))) delete state.weeks[w];
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(statePath, state);
    return out;
}

function getCenterWeekState(state, weekMonday, centerKey) {
    return state.weeks?.[weekMonday]?.centers?.[centerKey] || null;
}

function ensureCenterWeek(state, weekMonday, centerKey) {
    state.weeks[weekMonday] = state.weeks[weekMonday] || { centers: {} };
    state.weeks[weekMonday].centers = state.weeks[weekMonday].centers || {};
    state.weeks[weekMonday].centers[centerKey] = state.weeks[weekMonday].centers[centerKey] || { status: 'pending', overrides: {} };
    return state.weeks[weekMonday].centers[centerKey];
}

// ---------------------------------------------------------------------------
// Apricot loader (Python helper — whitelisted non-PII columns only)
// ---------------------------------------------------------------------------
function childEnv() {
    const env = { ...process.env, PYTHONUNBUFFERED: '1' };
    for (const key of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']) {
        if (env[key] && !fs.existsSync(env[key])) delete env[key];
    }
    return env;
}

function parseLastJsonLine(stdout) {
    const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].startsWith('{')) continue;
        try {
            return JSON.parse(lines[i]);
        } catch {
            /* keep looking */
        }
    }
    return null;
}

const loaderCache = new Map();

/** Resolves { points, enrollments, xlsx, xlsxMtime } for the Mon–Fri week. Cached per (xlsx mtime, week) for 5 min. */
function loadApricotRows({ weekMonday, weekFriday, xlsxPath = process.env.FS_PAY_SIGNOFF_XLSX || DEFAULT_XLSX_PATH, timeoutMs = 120_000 } = {}) {
    let mtimeMs = 0;
    try {
        mtimeMs = fs.statSync(xlsxPath).mtimeMs;
    } catch {
        return Promise.reject(new Error(`Apricot export not found: ${xlsxPath}`));
    }
    const key = `${xlsxPath}|${mtimeMs}|${weekMonday}`;
    const hit = loaderCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.promise;
    const promise = new Promise((resolve, reject) => {
        execFile(
            PYTHON,
            ['-I', LOADER_PATH, '--xlsx', xlsxPath, '--start', weekMonday, '--end', weekFriday],
            { cwd: __dirname, env: childEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const parsed = parseLastJsonLine(stdout);
                if (parsed?.ok) return resolve({ ...parsed, xlsxMtime: new Date(mtimeMs).toISOString() });
                const why = parsed?.error || (err ? (err.killed ? `timed out after ${Math.round(timeoutMs / 1000)}s` : err.message) : 'no JSON output');
                reject(new Error(`fs_pay_points_loader failed: ${clip(why, 300)} ${clip(String(stderr || '').trim().split('\n').pop(), 200)}`));
            }
        );
    });
    loaderCache.set(key, { at: Date.now(), promise });
    promise.catch(() => loaderCache.delete(key));
    return promise;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------
function centerLabelToKey(label) {
    const low = String(label || '').toLowerCase();
    return CENTER_KEYS.find((k) => low.includes(k)) || '';
}

/**
 * Aggregate Apricot rows for one center + week.
 * Includes anyone with prior-week points at that center, plus First Shift enrollments active during the week.
 * Points rows are de-duplicated on (Record ID, Date, Points) exactly like generate_first_shift_pay_pdf.py, so a
 * day > 10 pts means two DIFFERENT entries were logged for the same day (likely duplicate Apricot entry).
 */
function aggregateCenterWeek(raw, centerKey, week) {
    const { weekMonday, weekFriday, days } = week;
    const seen = new Set();
    const byRid = new Map();
    const ridCenter = new Map();
    const ridName = new Map();

    for (const e of raw.enrollments || []) {
        if (!e.record_id) continue;
        if (e.center && !ridCenter.has(e.record_id)) ridCenter.set(e.record_id, centerLabelToKey(e.center));
        if (e.name && !ridName.has(e.record_id)) ridName.set(e.record_id, e.name);
    }

    const weekPointRows = [];
    for (const p of raw.points || []) {
        if (!p.record_id || !p.date || p.date < weekMonday || p.date > weekFriday) continue;
        const k = `${p.record_id}|${p.date}|${p.points}`;
        if (seen.has(k)) continue;
        seen.add(k);
        weekPointRows.push(p);
        if (p.center) ridCenter.set(p.record_id, centerLabelToKey(p.center));
        if (p.name) ridName.set(p.record_id, p.name);
    }

    const ensure = (rid) => {
        if (!byRid.has(rid)) byRid.set(rid, { recordId: rid, name: ridName.get(rid) || `Record #${rid}`, days: [0, 0, 0, 0, 0] });
        return byRid.get(rid);
    };

    for (const p of weekPointRows) {
        if (ridCenter.get(p.record_id) !== centerKey) continue;
        const idx = days.indexOf(p.date);
        if (idx < 0) continue;
        ensure(p.record_id).days[idx] += Number(p.points) || 0;
    }

    for (const e of raw.enrollments || []) {
        if (!e.record_id || ridCenter.get(e.record_id) !== centerKey) continue;
        const started = e.start_date && e.start_date <= weekFriday;
        const notEnded = !e.end_date || e.end_date >= weekMonday;
        if (started && notEnded) ensure(e.record_id);
    }

    const participants = [...byRid.values()].map((p) => {
        const apricotTotal = p.days.reduce((a, b) => a + b, 0);
        const overTenDays = p.days.map((v, i) => (v > MAX_DAY_POINTS ? { day: DAY_LABELS[i], points: v } : null)).filter(Boolean);
        return {
            ...p,
            apricotTotal,
            totalPoints: apricotTotal,
            payment: apricotTotal * RATE_PER_POINT,
            overridden: false,
            anomalies: { overTenDays, zeroTotal: apricotTotal === 0 },
        };
    });
    participants.sort((a, b) => b.totalPoints - a.totalPoints || a.name.localeCompare(b.name));
    return summarize({ centerKey, weekMonday, weekFriday, participants });
}

function summarize(s) {
    const totalPoints = s.participants.reduce((a, p) => a + p.totalPoints, 0);
    return {
        ...s,
        totals: {
            participants: s.participants.length,
            totalPoints,
            totalPay: totalPoints * RATE_PER_POINT,
            anomalyCount: s.participants.filter((p) => p.anomalies.overTenDays.length || p.anomalies.zeroTotal).length,
        },
    };
}

/** Apply { recordId: weeklyPoints } overrides. Unknown Record IDs are appended as override-only rows. */
function applyOverrides(summary, overrides = {}) {
    const participants = summary.participants.map((p) => ({ ...p, anomalies: { ...p.anomalies } }));
    for (const [rid, pts] of Object.entries(overrides || {})) {
        let p = participants.find((x) => x.recordId === String(rid));
        if (!p) {
            p = {
                recordId: String(rid),
                name: `Record #${rid}`,
                days: [0, 0, 0, 0, 0],
                apricotTotal: 0,
                notInApricot: true,
                anomalies: { overTenDays: [], zeroTotal: false },
            };
            participants.push(p);
        }
        p.totalPoints = Number(pts);
        p.payment = p.totalPoints * RATE_PER_POINT;
        p.overridden = true;
        p.anomalies.zeroTotal = p.totalPoints === 0;
    }
    participants.sort((a, b) => b.totalPoints - a.totalPoints || a.name.localeCompare(b.name));
    return summarize({ ...summary, participants, overrides: { ...(overrides || {}) } });
}

/** Parse "RecordID=WeeklyPoints" lines (0 ≤ pts ≤ 50). Returns { overrides, errors }. */
function parseOverrides(text) {
    const overrides = {};
    const errors = [];
    const lines = String(text || '')
        .split(/[\n,;]+/)
        .map((l) => l.trim())
        .filter(Boolean);
    for (const line of lines) {
        const m = line.match(/^#?(\d{2,10})\s*[=:]\s*(-?\d+(?:\.\d+)?)\s*(?:pts?|points?)?$/i);
        if (!m) {
            errors.push(`"${clip(line, 40)}" is not RecordID=Points`);
            continue;
        }
        const pts = Number(m[2]);
        if (!Number.isInteger(pts) || pts < 0 || pts > MAX_WEEK_OVERRIDE_POINTS) {
            errors.push(`${m[1]}: points must be a whole number from 0 to ${MAX_WEEK_OVERRIDE_POINTS}`);
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(overrides, m[1]) && overrides[m[1]] !== pts) {
            errors.push(`${m[1]} is listed more than once with different points`);
            continue;
        }
        overrides[m[1]] = pts;
    }
    return { overrides, errors };
}

function formatOverridesText(overrides = {}) {
    return Object.entries(overrides)
        .map(([rid, pts]) => `${rid}=${pts}`)
        .join('\n');
}

async function buildCenterSummary(centerKey, week, { loader = loadApricotRows, statePath = STATE_PATH } = {}) {
    const raw = await loader({ weekMonday: week.weekMonday, weekFriday: week.weekFriday });
    const base = aggregateCenterWeek(raw, centerKey, week);
    const saved = getCenterWeekState(readState(statePath), week.weekMonday, centerKey);
    const summary = applyOverrides(base, saved?.overrides || {});
    summary.xlsxMtime = raw.xlsxMtime || null;
    return summary;
}

// ---------------------------------------------------------------------------
// Block Kit — center card
// ---------------------------------------------------------------------------
function participantLine(p) {
    const days = p.days.map((v, i) => `${DAY_LABELS[i]} ${v}`).join(' · ');
    const tags = [];
    if (p.anomalies.overTenDays.length) tags.push(`⚠️ >10 pt/day (${p.anomalies.overTenDays.map((d) => `${d.day} ${d.points}`).join(', ')})`);
    if (p.overridden) tags.push(`✏️ Overridden (Apricot: ${p.apricotTotal} pts${p.notInApricot ? ', not in Apricot this week' : ''})`);
    if (p.anomalies.zeroTotal) tags.push('⚠️ 0 pts');
    return `• *${escapeMrkdwn(p.name)}* (#${escapeMrkdwn(p.recordId)}): ${days} = *Total ${p.totalPoints} pts (${money(p.payment)})*${tags.length ? `  ${tags.join('  ')}` : ''}`;
}

function chunkLines(lines, max = 2900) {
    const chunks = [];
    let cur = '';
    for (const line of lines) {
        const l = clip(line, max);
        if (cur && cur.length + 1 + l.length > max) {
            chunks.push(cur);
            cur = l;
        } else {
            cur = cur ? `${cur}\n${l}` : l;
        }
    }
    if (cur) chunks.push(cur);
    return chunks;
}

function cardTitle(center, week) {
    return `📋 Monday Points & Pay Sign-Off — ${center.label} (${week.label})`;
}

/** signoff: the center-week state record (status / signedOffBy / signedOffAtEt / notes), or null. */
function buildCenterCardBlocks(centerKey, summary, signoff = null) {
    const center = getFirstShiftCenter(centerKey);
    const week = computePriorWeek(new Date(), summary.weekMonday);
    const value = `${center.key}|${week.weekMonday}`;
    const blocks = [
        { type: 'header', text: plain(cardTitle(center, week), 150) },
        {
            type: 'context',
            elements: [
                {
                    type: 'mrkdwn',
                    text:
                        `Prior-week First Shift points from Apricot · $${RATE_PER_POINT}/pt · Please confirm each total before payroll.` +
                        (summary.xlsxMtime ? ` _Apricot export updated ${formatEtTimestamp(new Date(summary.xlsxMtime))}._` : ''),
                },
            ],
        },
    ];

    const lines = summary.participants.map(participantLine);
    if (!lines.length) {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '_No First Shift points or active enrollments found in Apricot for this center and week._' } });
    } else {
        for (const chunk of chunkLines(lines).slice(0, 40)) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } });
    }

    const t = summary.totals;
    blocks.push(
        { type: 'divider' },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text:
                    `*Center Total:* ${t.participants} participant${t.participants === 1 ? '' : 's'} · ${t.totalPoints} pts · *${money(t.totalPay)}*` +
                    (t.anomalyCount ? `\n⚠️ ${t.anomalyCount} row${t.anomalyCount === 1 ? '' : 's'} flagged — >10 pts in one day usually means a duplicate Apricot entry.` : ''),
            },
        }
    );

    if (signoff?.status === 'approved') {
        const extra = [];
        if (signoff.overrides && Object.keys(signoff.overrides).length) extra.push(`${Object.keys(signoff.overrides).length} point override(s)`);
        if (signoff.notes) extra.push(`Notes: ${escapeMrkdwn(clip(signoff.notes, 500))}`);
        blocks.push(
            {
                type: 'context',
                block_id: STATUS_BLOCK_ID,
                elements: [{ type: 'mrkdwn', text: `✅ Signed off by <@${signoff.signedOffBy}> on ${signoff.signedOffAtEt}${extra.length ? ` · ${extra.join(' · ')}` : ''}` }],
            },
            {
                type: 'actions',
                block_id: ACTIONS_BLOCK_ID,
                elements: [{ type: 'button', text: plain('✏️ Amend Sign-Off', 75), action_id: EDIT_ACTION_ID, value }],
            }
        );
    } else {
        blocks.push({
            type: 'actions',
            block_id: ACTIONS_BLOCK_ID,
            elements: [
                { type: 'button', text: plain('✅ Sign Off — Points & Pay Correct', 75), action_id: APPROVE_ACTION_ID, value, style: 'primary' },
                { type: 'button', text: plain('✏️ Fix Points & Sign Off', 75), action_id: EDIT_ACTION_ID, value },
            ],
        });
    }
    return blocks.slice(0, 50);
}

function buildEditModal({ centerKey, weekMonday, channelId = '', messageTs = '' }, existing = null) {
    const center = getFirstShiftCenter(centerKey);
    const week = computePriorWeek(new Date(), weekMonday);
    const overridesEl = {
        type: 'plain_text_input',
        action_id: 'value',
        multiline: true,
        placeholder: plain('78777=36', 150),
    };
    const initial = formatOverridesText(existing?.overrides || {});
    if (initial) overridesEl.initial_value = initial;
    const notesEl = { type: 'plain_text_input', action_id: 'value', multiline: true, max_length: 1500 };
    if (existing?.notes) notesEl.initial_value = String(existing.notes);
    return {
        type: 'modal',
        callback_id: MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ centerKey: center.key, weekMonday: week.weekMonday, channelId, messageTs }),
        title: plain(`${center.label} Pay Fix`, 24),
        submit: plain('Save & Sign Off', 24),
        close: plain('Cancel', 24),
        blocks: [
            {
                type: 'context',
                elements: [{ type: 'mrkdwn', text: `*${escapeMrkdwn(center.label)}* · ${week.label} · $${RATE_PER_POINT}/pt. The list below replaces any earlier overrides for this week.` }],
            },
            {
                type: 'input',
                block_id: 'overrides_input',
                optional: true,
                label: plain('Corrected weekly points (optional)'),
                hint: plain('One per line: RecordID=WeeklyPoints (e.g. 78777=36)', 2000),
                element: overridesEl,
            },
            {
                type: 'input',
                block_id: 'notes_input',
                optional: false,
                label: plain('What was corrected / reason for adjustment'),
                element: notesEl,
            },
        ],
    };
}

// ---------------------------------------------------------------------------
// Slack clients
// ---------------------------------------------------------------------------
let botClient = null;

function getBotClient(slackClient) {
    if (slackClient) return slackClient;
    if (!botClient) {
        const token = process.env.SLACK_BOT_TOKEN;
        if (!token) throw new Error('SLACK_BOT_TOKEN is not set');
        const { WebClient } = require('@slack/web-api');
        botClient = new WebClient(token);
    }
    return botClient;
}

function makeDefaultPostToHq(slackClient) {
    return (payload) => getBotClient(slackClient).chat.postMessage({ unfurl_links: false, unfurl_media: false, ...payload, channel: JUSTIN_HQ_CHANNEL_ID });
}

async function safeHq(postToHq, text) {
    try {
        await postToHq({ text: clip(text, 3900) });
        return true;
    } catch (e) {
        console.warn('[FS Pay Sign-Off] #justin-hq notice failed:', e.data?.error || e.message);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------
async function postCenterCard(centerKey, { slackClient = null, force = false, week = null, loader, statePath = STATE_PATH, now = new Date() } = {}) {
    const center = getFirstShiftCenter(centerKey);
    if (!center) throw new Error(`Unknown First Shift center: ${centerKey}`);
    const wk = week || computePriorWeek(now);
    const prior = getCenterWeekState(readState(statePath), wk.weekMonday, center.key);
    if (prior?.card?.ts && !force) return { skipped: true, reason: 'already_posted_for_week', center: center.key, weekMonday: wk.weekMonday, ts: prior.card.ts };
    const summary = await buildCenterSummary(center.key, wk, { loader, statePath });
    const web = getBotClient(slackClient);
    const res = await web.chat.postMessage({
        channel: center.channelId,
        text: cardTitle(center, wk),
        blocks: buildCenterCardBlocks(center.key, summary, prior),
        unfurl_links: false,
        unfurl_media: false,
    });
    mutateState((state) => {
        const cw = ensureCenterWeek(state, wk.weekMonday, center.key);
        cw.card = { channel: res.channel || center.channelId, ts: res.ts, postedAt: new Date().toISOString(), forced: Boolean(force) };
        cw.apricotTotals = { participants: summary.totals.participants, totalPoints: summary.totals.totalPoints, totalPay: summary.totals.totalPay };
    }, statePath);
    return { posted: true, center: center.key, channel: center.channelId, ts: res.ts, weekMonday: wk.weekMonday, totals: summary.totals };
}

async function postAllCenterCards(opts = {}) {
    const results = [];
    for (const key of CENTER_KEYS) {
        try {
            results.push(await postCenterCard(key, opts));
        } catch (e) {
            console.error(`[FS Pay Sign-Off] Card for ${key} failed:`, e.data?.error || e.message);
            results.push({ center: key, error: e.data?.error || e.message });
        }
    }
    return results;
}

async function remindUnsignedCenters({ slackClient = null, postToHq = null, week = null, statePath = STATE_PATH, now = new Date() } = {}) {
    const wk = week || computePriorWeek(now);
    const web = getBotClient(slackClient);
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    const state = readState(statePath);
    const results = [];
    for (const center of getFirstShiftCenters()) {
        const cw = getCenterWeekState(state, wk.weekMonday, center.key);
        if (cw?.status === 'approved') {
            results.push({ center: center.key, status: 'approved' });
            continue;
        }
        if (!cw?.card?.ts) {
            results.push({ center: center.key, status: 'no_card' });
            continue;
        }
        try {
            await web.chat.postMessage({
                channel: cw.card.channel || center.channelId,
                thread_ts: cw.card.ts,
                text: `👋 Friendly reminder — the *${center.label}* prior-week points & pay (${wk.label}) still need a sign-off so First Shift payroll can go out. Tap *✅ Sign Off* if everything looks right, or *✏️ Fix Points & Sign Off* to correct a total.`,
                unfurl_links: false,
                unfurl_media: false,
            });
            results.push({ center: center.key, status: 'reminded' });
        } catch (e) {
            results.push({ center: center.key, status: 'error', error: e.data?.error || e.message });
        }
    }
    const open = results.filter((r) => r.status !== 'approved');
    if (open.length) {
        mutateState((s) => {
            for (const r of open.filter((x) => x.status === 'reminded')) ensureCenterWeek(s, wk.weekMonday, r.center).remindedAt = new Date().toISOString();
        }, statePath);
        const labels = open.map((r) => `${getFirstShiftCenter(r.center).label}${r.status === 'no_card' ? ' (card never posted)' : r.status === 'error' ? ` (reminder failed: ${r.error})` : ''}`);
        await safeHq(hq, `⏰ First Shift pay sign-off (${wk.label}) still open for: ${labels.join(', ')}. In-thread reminders sent.`);
    }
    return { weekMonday: wk.weekMonday, results };
}

async function maybePostAllSignedOffRollup(weekMonday, { postToHq, statePath = STATE_PATH } = {}) {
    let rollup = null;
    mutateState((state) => {
        const wk = state.weeks[weekMonday];
        if (!wk || wk.rollupPostedAt) return;
        const centers = CENTER_KEYS.map((k) => ({ key: k, cw: wk.centers?.[k] }));
        if (!centers.every((c) => c.cw?.status === 'approved')) return;
        wk.rollupPostedAt = new Date().toISOString();
        rollup = centers;
    }, statePath);
    if (!rollup) return { posted: false };
    const week = computePriorWeek(new Date(), weekMonday);
    let pts = 0;
    let pay = 0;
    let n = 0;
    const lines = rollup.map(({ key, cw }) => {
        const t = cw.totals || {};
        pts += t.totalPoints || 0;
        pay += t.totalPay || 0;
        n += t.participants || 0;
        return `• *${getFirstShiftCenter(key).label}:* ${t.participants || 0} participants · ${t.totalPoints || 0} pts · ${money(t.totalPay)} — <@${cw.signedOffBy}> (${cw.signedOffAtEt})`;
    });
    const ok = await safeHq(
        postToHq,
        `✅ All 3 Centers Signed Off — Prior-Week First Shift Payroll Ready (${week.label})\n${lines.join('\n')}\n*Total:* ${n} participants · ${pts} pts · *${money(pay)}*`
    );
    return { posted: ok };
}

// ---------------------------------------------------------------------------
// Sign-off recording
// ---------------------------------------------------------------------------
function recordSignoff({ centerKey, weekMonday, userId, summary, overrides = null, notes = '', statePath = STATE_PATH, now = new Date() }) {
    return mutateState((state) => {
        const cw = ensureCenterWeek(state, weekMonday, centerKey);
        if (overrides) cw.overrides = { ...overrides };
        cw.status = 'approved';
        cw.signedOffBy = userId;
        cw.signedOffAtEt = formatEtTimestamp(now);
        cw.signedOffAtIso = now.toISOString();
        cw.notes = clip(notes, 1500);
        cw.totals = { participants: summary.totals.participants, totalPoints: summary.totals.totalPoints, totalPay: summary.totals.totalPay };
        cw.participantTotals = summary.participants.map((p) => ({ recordId: p.recordId, name: p.name, totalPoints: p.totalPoints, payment: p.payment, overridden: p.overridden }));
        cw.history = [...(cw.history || []), { by: userId, at: cw.signedOffAtIso, overrides: { ...(cw.overrides || {}) }, notes: cw.notes }].slice(-20);
        return { ...cw };
    }, statePath);
}

function money2(n) {
    return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function regeneratePayPdf(weekMonday, overrides = {}, { timeoutMs = 300_000 } = {}) {
    // generate_first_shift_pay_pdf.py treats --date as "today" and reports the week BEFORE it.
    const refDate = addDays(weekMonday, 7);
    const weekFriday = addDays(weekMonday, 4);
    const expectedPath = path.join(PAY_REPORTS_DIR, `First_Shift_Pay_Report_${weekMonday}_to_${weekFriday}.pdf`);
    const args = [PAY_PDF_SCRIPT, '--date', refDate, ...Object.entries(overrides || {}).flatMap(([rid, pts]) => ['--point-override', `${rid}=${pts}`])];
    return new Promise((resolve) => {
        execFile(PYTHON, args, { cwd: TURN90_PIPELINE_DIR, env: childEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            const summary = String(stdout || '').split('\n').find((l) => l.startsWith('SUMMARY:')) || '';
            if (err) {
                return resolve({
                    ok: false,
                    pdfPath: expectedPath,
                    error: clip(err.killed ? 'timed out' : String(stderr || err.message).trim().split('\n').pop(), 300),
                });
            }
            if (!fs.existsSync(expectedPath)) {
                return resolve({ ok: false, pdfPath: expectedPath, summary: summary.replace(/^SUMMARY:\s*/, ''), error: 'Pay report PDF output file was not created.' });
            }
            resolve({ ok: true, pdfPath: expectedPath, summary: summary.replace(/^SUMMARY:\s*/, '') });
        });
    });
}

function generateProgramReviewPayPdf(weekMonday, overrides = {}, { timeoutMs = 120_000 } = {}) {
    // generate_first_shift_pay_pdf.py treats --date as "today" and reports the week BEFORE it.
    const refDate = addDays(weekMonday, 7);
    const args = [
        PAY_PDF_SCRIPT,
        '--date',
        refDate,
        '--program-review',
        ...Object.entries(overrides || {}).flatMap(([rid, pts]) => ['--point-override', `${rid}=${pts}`]),
    ];
    return new Promise((resolve) => {
        execFile(PYTHON, args, { cwd: TURN90_PIPELINE_DIR, env: childEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            const lines = String(stdout || '').split('\n');
            const summary = (lines.find((l) => l.startsWith('SUMMARY:')) || '').replace(/^SUMMARY:\s*/, '');
            const pdfLine = lines.find((l) => l.startsWith('PROGRAM_REVIEW_PDF:')) || '';
            const pdfPath = pdfLine.replace(/^PROGRAM_REVIEW_PDF:\s*/, '').trim();
            if (err) {
                return resolve({
                    ok: false,
                    pdfPath: '',
                    summary,
                    error: clip(err.killed ? 'timed out' : String(stderr || err.message).trim().split('\n').pop(), 300),
                });
            }
            if (!pdfPath || !fs.existsSync(pdfPath)) {
                return resolve({ ok: false, pdfPath, summary, error: 'Program review PDF output file was not created.' });
            }
            resolve({ ok: true, pdfPath, summary });
        });
    });
}

/** Collect current-week/today First Shift New Starts (currMonday..startEndDate) & Exits (weekMonday..exitEndDate). */
function summarizeWeekStartsAndExits(raw, week, { throughDate = null } = {}) {
    const currMonday = addDays(week.weekMonday, 7);
    const currFriday = addDays(currMonday, 4);
    const startEndDate = !throughDate || throughDate < currMonday ? currMonday : throughDate > currFriday ? currFriday : throughDate;
    const exitEndDate = !throughDate || throughDate <= week.weekFriday ? week.weekFriday : throughDate > currFriday ? currFriday : throughDate;

    const starts = [];
    const exits = [];
    const seenStarts = new Set();
    const seenExits = new Set();
    for (const e of Array.isArray(raw?.enrollments) ? raw.enrollments : []) {
        const recordId = String(e.record_id || '').trim();
        if (!recordId) continue;
        const name = String(e.name || '').trim() || `#${recordId}`;
        const center = String(e.center || '').trim() || 'Unknown';
        const sd = String(e.start_date || '').trim();
        const ed = String(e.end_date || '').trim();
        const exitReason = String(e.exit_reason || '').trim() || 'Unspecified';

        if (sd && sd >= currMonday && sd <= startEndDate) {
            const key = `${recordId}:${sd}`;
            if (!seenStarts.has(key)) {
                seenStarts.add(key);
                starts.push({ recordId, name, center, date: sd, exitDate: ed || null });
            }
        }
        if (ed && ed >= week.weekMonday && ed <= exitEndDate) {
            const key = `${recordId}:${ed}`;
            if (!seenExits.has(key)) {
                seenExits.add(key);
                exits.push({ recordId, name, center, date: ed, exitReason });
            }
        }
    }
    const byDate = (a, b) => a.date.localeCompare(b.date) || a.center.localeCompare(b.center) || a.name.localeCompare(b.name);
    starts.sort(byDate);
    exits.sort(byDate);
    return { starts, exits, currMonday, startEndDate, exitEndDate };
}

/**
 * Stage last week's PII-free 1-page First Shift Payment Report PDF to #program (C05EMJNGJNR) as a 1-tap
 * `needs_approval` slack_message card (agent_jobs). Never posts directly to #program.
 */
async function stageProgramPayReviewReport({
    week = null,
    now = new Date(),
    force = false,
    supabase: sbIn = null,
    loader = loadApricotRows,
    statePath = STATE_PATH,
    pdfGenerator = generateProgramReviewPayPdf,
} = {}) {
    const sb = sbIn || require('./supabase').supabase;
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    const wk = week || computePriorWeek(now);
    const { data: existingRows, error: exErr } = await sb
        .from('agent_jobs')
        .select('id, status, output_payload')
        .eq('job_type', 'slack_message')
        .eq('output_payload->>subType', 'program_pay_review')
        .eq('output_payload->>weekMonday', wk.weekMonday)
        .in('status', ['needs_approval', 'approved', 'executed'])
        .order('created_at', { ascending: false })
        .limit(5);
    if (exErr) throw new Error(exErr.message);
    const existingList = existingRows || [];
    const pendingRow = existingList.find((r) => r.status === 'needs_approval') || null;
    if (!force && existingList.length) {
        return { skipped: true, reason: 'already_staged', jobId: existingList[0].id, status: existingList[0].status, weekMonday: wk.weekMonday };
    }
    const hasExecuted = existingList.some((r) => r.status === 'executed' || r.status === 'approved');
    const isRerun = force && hasExecuted;

    const raw = await loader({ weekMonday: wk.weekMonday, weekFriday: wk.weekFriday });
    const state = readState(statePath);
    const centerLines = [];
    let totalN = 0;
    let totalPts = 0;
    let totalPay = 0;
    const zeroPtNotes = [];
    for (const def of FIRST_SHIFT_CENTER_DEFS) {
        const saved = getCenterWeekState(state, wk.weekMonday, def.key);
        const summary = applyOverrides(aggregateCenterWeek(raw, def.key, wk), saved?.overrides || {});
        const paidRows = summary.participants.filter((p) => p.totalPoints > 0);
        const zeroRows = summary.participants.filter((p) => p.totalPoints === 0);
        const t = summary.totals;
        totalN += paidRows.length;
        totalPts += t.totalPoints || 0;
        totalPay += t.totalPay || 0;
        centerLines.push(`• *${def.label}:* ${paidRows.length} paid · ${t.totalPoints || 0} pts · ${money(t.totalPay)}`);
        for (const z of zeroRows) zeroPtNotes.push(`${z.name} (${def.label}, 0 pts)`);
    }

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const se = summarizeWeekStartsAndExits(raw, wk, { throughDate: todayStr });
    const startsWindowLabel = se.startEndDate === se.currMonday ? `Today, ${se.currMonday}` : `${se.currMonday} to ${se.startEndDate}`;
    const startLines = se.starts.length
        ? se.starts.map((s) => `• ${s.name} (#${s.recordId}, ${s.center}) — started ${s.date}${s.exitDate ? ` _(exited ${s.exitDate})_` : ''}`)
        : ['• None'];
    const exitLines = se.exits.length
        ? se.exits.map((e) => `• ${e.name} (#${e.recordId}, ${e.center}) — exited ${e.date} (${e.exitReason})`)
        : ['• None'];

    const overrides = allOverridesForWeek(wk.weekMonday, statePath);
    const pdfRes = await pdfGenerator(wk.weekMonday, overrides);
    if (!pdfRes || !pdfRes.ok || !pdfRes.pdfPath || !fs.existsSync(pdfRes.pdfPath)) {
        throw new Error(`Program review PDF generation failed: ${pdfRes?.error || 'missing file'}`);
    }

    const heading = isRerun
        ? `📊 *Updated First Shift Prior-Week Payment Report (${wk.label}) — For Review*`
        : `📊 *First Shift Prior-Week Payment Report (${wk.label}) — For Review*`;
    const messageText = [
        heading,
        `Team (<@U05Q28J97FH> <@U02AUUYQMSM> <@U095JP2TY85> <@U0AL7RCBKCG> <@U09GUAS9VHA>) — attached is last week's First Shift points & pay report (${wk.weekMonday} to ${wk.weekFriday}) for review:`,
        ...centerLines,
        `*Total:* ${totalN} paid · ${totalPts} pts · *${money(totalPay)}*` + (zeroPtNotes.length ? `\n_0 pts excluded from pay: ${zeroPtNotes.join(', ')}_` : ''),
        '',
        `📥 *New Starts (${startsWindowLabel}) — ${se.starts.length}:*`,
        ...startLines,
        '',
        `📤 *Exits (${wk.weekMonday} to ${se.exitEndDate}) — ${se.exits.length}:*`,
        ...exitLines,
        '',
        `Please review your center's daily points breakdown in the attached PDF and confirm or submit any point fixes on your center's sign-off card in \`#t90-*-ops\`.`,
    ].join('\n');

    const nowIso = new Date().toISOString();
    const filename = path.basename(pdfRes.pdfPath);
    const title = isRerun
        ? `Post Updated First Shift Payment Report (${wk.label}) to #program`
        : `Post First Shift Payment Report (${wk.label}) to #program`;
    const outputMarkdown = `**Slack to:** #program\n**Attachment:** ${filename}\n\n---\n\n${messageText}`;
    const outputPayload = {
        isSlack: true,
        subType: 'program_pay_review',
        weekMonday: wk.weekMonday,
        weekFriday: wk.weekFriday,
        recipientName: '#program',
        recipientQuery: '#program',
        slackUserId: null,
        slackChannelId: PROGRAM_CHANNEL_ID,
        slackHandle: 'program',
        resolveError: null,
        filePath: pdfRes.pdfPath,
        messageText,
    };

    if (pendingRow) {
        const mergedPayload = pendingRow.output_payload?.slackHqMessageTs
            ? {
                  ...outputPayload,
                  slackHqChannelId: pendingRow.output_payload.slackHqChannelId,
                  slackHqMessageTs: pendingRow.output_payload.slackHqMessageTs,
              }
            : outputPayload;
        const { error: updErr } = await sb
            .from('agent_jobs')
            .update({ title, prompt: messageText, output_markdown: outputMarkdown, output_payload: mergedPayload, updated_at: nowIso })
            .eq('id', pendingRow.id);
        if (updErr) throw new Error(updErr.message);
        console.log(`[FS Pay Sign-Off] Updated pending #program pay review report (${wk.label}) (${pendingRow.id}).`);
        return {
            staged: true,
            updated: true,
            jobId: pendingRow.id,
            weekMonday: wk.weekMonday,
            pdfPath: pdfRes.pdfPath,
            totals: { participants: totalN, totalPoints: totalPts, totalPay },
            starts: se.starts.length,
            exits: se.exits.length,
        };
    }

    const crypto = require('crypto');
    const id = crypto.randomUUID();
    const { error: insErr } = await sb.from('agent_jobs').insert([
        {
            id,
            agent_role: 'outreach',
            job_type: 'slack_message',
            title,
            prompt: messageText,
            status: 'needs_approval',
            output_markdown: outputMarkdown,
            output_payload: outputPayload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (insErr) throw new Error(insErr.message);
    console.log(`[FS Pay Sign-Off] Staged #program pay review report (${wk.label}) → Needs Approval (1-Tap) (${id}).`);
    return {
        staged: true,
        rerun: isRerun,
        jobId: id,
        weekMonday: wk.weekMonday,
        pdfPath: pdfRes.pdfPath,
        totals: { participants: totalN, totalPoints: totalPts, totalPay },
        starts: se.starts.length,
        exits: se.exits.length,
    };
}

/**
 * Stage the full 2-page First Shift Payroll Report PDF (incl. Page 2 PEX/W-9 setup Bio Info for current-week starts)
 * to #first-shift-payments (C0BA0AUGNKB) as a 1-tap `needs_approval` slack_message card (agent_jobs).
 * Raw SSN/DOB/address remain strictly inside Page 2 of the PDF — never in messageText / output_markdown / Trello.
 */
async function stageFirstShiftPaymentsReport({
    week = null,
    now = new Date(),
    force = false,
    supabase: sbIn = null,
    loader = loadApricotRows,
    statePath = STATE_PATH,
    pdfGenerator = regeneratePayPdf,
} = {}) {
    const sb = sbIn || require('./supabase').supabase;
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    const wk = week || computePriorWeek(now);
    const { data: existingRows, error: exErr } = await sb
        .from('agent_jobs')
        .select('id, status, output_payload')
        .eq('job_type', 'slack_message')
        .eq('output_payload->>subType', 'first_shift_payments_report')
        .eq('output_payload->>weekMonday', wk.weekMonday)
        .in('status', ['needs_approval', 'approved', 'executed'])
        .order('created_at', { ascending: false })
        .limit(5);
    if (exErr) throw new Error(exErr.message);
    const existingList = existingRows || [];
    const pendingRow = existingList.find((r) => r.status === 'needs_approval') || null;
    if (!force && existingList.length) {
        return { skipped: true, reason: 'already_staged', jobId: existingList[0].id, status: existingList[0].status, weekMonday: wk.weekMonday };
    }
    const hasExecuted = existingList.some((r) => r.status === 'executed' || r.status === 'approved');
    const isRerun = force && hasExecuted;

    const raw = await loader({ weekMonday: wk.weekMonday, weekFriday: wk.weekFriday });
    const state = readState(statePath);
    const centerLines = [];
    let totalN = 0;
    let totalPts = 0;
    let totalPay = 0;
    for (const def of FIRST_SHIFT_CENTER_DEFS) {
        const saved = getCenterWeekState(state, wk.weekMonday, def.key);
        const summary = applyOverrides(aggregateCenterWeek(raw, def.key, wk), saved?.overrides || {});
        const paidRows = summary.participants.filter((p) => p.totalPoints > 0);
        const t = summary.totals;
        totalN += paidRows.length;
        totalPts += t.totalPoints || 0;
        totalPay += t.totalPay || 0;
        centerLines.push(`• ${def.label}: ${paidRows.length} paid · ${t.totalPoints || 0} pts · ${money2(t.totalPay)}`);
    }

    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const se = summarizeWeekStartsAndExits(raw, wk, { throughDate: todayStr });
    const startsWindowLabel = se.startEndDate === se.currMonday ? `Today, ${se.currMonday}` : `${se.currMonday} to ${se.startEndDate}`;
    const mmdd = (iso) => String(iso || '').slice(5).replace('-', '/');

    const overrides = allOverridesForWeek(wk.weekMonday, statePath);
    const pdfRes = await pdfGenerator(wk.weekMonday, overrides);
    if (!pdfRes || !pdfRes.ok || !pdfRes.pdfPath || !fs.existsSync(pdfRes.pdfPath)) {
        throw new Error(`Pay report PDF generation failed: ${pdfRes?.error || 'missing file'}`);
    }

    const startsBullet = `• New Starts (${startsWindowLabel} — ${se.starts.length}${se.starts.length ? ', Page 2 PEX / W-9 setup info included' : ''}): ${
        se.starts.length ? se.starts.map((s) => `${s.name} (#${s.recordId}, ${s.center} ${mmdd(s.date)})`).join(', ') : 'None'
    }`;
    const exitsBullet = `• Exits (${wk.weekMonday} to ${se.exitEndDate} — ${se.exits.length}): ${
        se.exits.length ? se.exits.map((e) => `${e.name} (#${e.recordId}, ${e.center} ${mmdd(e.date)} — ${e.exitReason})`).join(', ') : 'None'
    }`;
    const messageText = [
        `${isRerun ? 'Updated ' : ''}First Shift Payroll Report for last week (${wk.label}, ${wk.weekFriday.slice(0, 4)}):`,
        `• Total Payroll: ${money2(totalPay)} (${totalPts} points across ${totalN} participants at $9.00/pt)`,
        ...centerLines,
        startsBullet,
        exitsBullet,
    ].join('\n');

    const nowIso = new Date().toISOString();
    const filename = path.basename(pdfRes.pdfPath);
    const title = `Post ${isRerun ? 'Updated ' : ''}First Shift Payroll Report (${wk.label}) to #first-shift-payments`;
    const outputMarkdown = `**Slack to:** #first-shift-payments\n**Attachment:** ${filename}\n\n---\n\n${messageText}`;
    const outputPayload = {
        isSlack: true,
        subType: 'first_shift_payments_report',
        weekMonday: wk.weekMonday,
        weekFriday: wk.weekFriday,
        recipientName: '#first-shift-payments',
        recipientQuery: '#first-shift-payments',
        slackUserId: null,
        slackChannelId: FIRST_SHIFT_PAYMENTS_CHANNEL_ID,
        slackHandle: 'first-shift-payments',
        resolveError: null,
        filePath: pdfRes.pdfPath,
        messageText,
    };

    if (pendingRow) {
        const mergedPayload = pendingRow.output_payload?.slackHqMessageTs
            ? {
                  ...outputPayload,
                  slackHqChannelId: pendingRow.output_payload.slackHqChannelId,
                  slackHqMessageTs: pendingRow.output_payload.slackHqMessageTs,
              }
            : outputPayload;
        const { error: updErr } = await sb
            .from('agent_jobs')
            .update({ title, prompt: messageText, output_markdown: outputMarkdown, output_payload: mergedPayload, updated_at: nowIso })
            .eq('id', pendingRow.id);
        if (updErr) throw new Error(updErr.message);
        console.log(`[FS Pay Sign-Off] Updated pending #first-shift-payments payroll report (${wk.label}) (${pendingRow.id}).`);
        return {
            staged: true,
            updated: true,
            jobId: pendingRow.id,
            weekMonday: wk.weekMonday,
            pdfPath: pdfRes.pdfPath,
            totals: { participants: totalN, totalPoints: totalPts, totalPay },
            starts: se.starts.length,
            exits: se.exits.length,
        };
    }

    const crypto = require('crypto');
    const id = crypto.randomUUID();
    const { error: insErr } = await sb.from('agent_jobs').insert([
        {
            id,
            agent_role: 'outreach',
            job_type: 'slack_message',
            title,
            prompt: messageText,
            status: 'needs_approval',
            output_markdown: outputMarkdown,
            output_payload: outputPayload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (insErr) throw new Error(insErr.message);
    console.log(`[FS Pay Sign-Off] Staged #first-shift-payments payroll report (${wk.label}) → Needs Approval (1-Tap) (${id}).`);
    return {
        staged: true,
        rerun: isRerun,
        jobId: id,
        weekMonday: wk.weekMonday,
        pdfPath: pdfRes.pdfPath,
        totals: { participants: totalN, totalPoints: totalPts, totalPay },
        starts: se.starts.length,
        exits: se.exits.length,
    };
}

function allOverridesForWeek(weekMonday, statePath = STATE_PATH) {
    const wk = readState(statePath).weeks[weekMonday];
    const merged = {};
    for (const k of CENTER_KEYS) Object.assign(merged, wk?.centers?.[k]?.overrides || {});
    return merged;
}

async function updateCardInPlace(web, { channel, ts, centerKey, summary, signoff }) {
    if (!channel || !ts) return false;
    const center = getFirstShiftCenter(centerKey);
    await web.chat.update({
        channel,
        ts,
        text: `${cardTitle(center, computePriorWeek(new Date(), summary.weekMonday))} — signed off`,
        blocks: buildCenterCardBlocks(centerKey, summary, signoff),
    });
    return true;
}

// ---------------------------------------------------------------------------
// Slack interaction entry points (called from slack-hq.js onInteractive, BEFORE the Justin-only gate)
// ---------------------------------------------------------------------------
function isPaySignoffCallback(callbackId) {
    return callbackId === MODAL_CALLBACK_ID;
}

function isPaySignoffAction(actionId) {
    return String(actionId || '').startsWith(ACTION_PREFIX);
}

async function denyEphemeral(web, body, text) {
    const channel = body.channel?.id || body.container?.channel_id;
    if (!channel || !body.user?.id) return;
    await web.chat.postEphemeral({ channel, user: body.user.id, text }).catch(() => {});
}

/** block_actions with action_id fs_pay_signoff_*. Caller has already acked. */
async function handlePaySignoffBlockAction(body, action, { slackClient = null, postToHq = null, loader, statePath = STATE_PATH, now = new Date() } = {}) {
    const web = getBotClient(slackClient);
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    const parsed = parseActionValue(action.value);
    const userId = body.user?.id;
    if (!parsed) return { handled: false, reason: 'bad_value' };
    if (!canUserSignOff(parsed.centerKey, userId)) {
        await denyEphemeral(web, body, '🔒 Only this center’s staff (or Justin) can sign off First Shift points & pay.');
        return { handled: false, reason: 'unauthorized' };
    }
    const { centerKey, weekMonday } = parsed;
    const channel = body.channel?.id || body.container?.channel_id || '';
    const messageTs = body.message?.ts || body.container?.message_ts || '';

    if (action.action_id === EDIT_ACTION_ID) {
        const existing = getCenterWeekState(readState(statePath), weekMonday, centerKey);
        await web.views.open({ trigger_id: body.trigger_id, view: buildEditModal({ centerKey, weekMonday, channelId: channel, messageTs }, existing) });
        return { handled: true, opened: true };
    }
    if (action.action_id !== APPROVE_ACTION_ID) return { handled: false };

    const week = computePriorWeek(now, weekMonday);
    const summary = await buildCenterSummary(centerKey, week, { loader, statePath });
    const signoff = recordSignoff({ centerKey, weekMonday, userId, summary, statePath, now });
    await updateCardInPlace(web, { channel, ts: messageTs, centerKey, summary, signoff }).catch((e) =>
        console.warn('[FS Pay Sign-Off] chat.update failed:', e.data?.error || e.message)
    );
    const center = getFirstShiftCenter(centerKey);
    await safeHq(
        hq,
        `✅ *${center.label}* First Shift points & pay signed off by <@${userId}> (${week.label}): ${summary.totals.participants} participants · ${summary.totals.totalPoints} pts · *${money(summary.totals.totalPay)}*` +
            (summary.totals.anomalyCount ? ` · ⚠️ ${summary.totals.anomalyCount} flagged row(s) approved as-is` : '')
    );
    const rollup = await maybePostAllSignedOffRollup(weekMonday, { postToHq: hq, statePath });
    return { handled: true, signoff, rollup };
}

/**
 * Sync pre-ack step for the fix modal. Returns { errors } (ack with response_action: 'errors'),
 * or { run } — call ack() first, then run({ slackClient, postToHq }).
 */
function preparePaySignoffSubmission(body, { loader, statePath = STATE_PATH, regenPdf = regeneratePayPdf } = {}) {
    const view = body?.view || {};
    let meta = {};
    try {
        meta = JSON.parse(view.private_metadata || '{}');
    } catch {
        meta = {};
    }
    const centerKey = String(meta.centerKey || '').toLowerCase();
    const weekMonday = isIsoDate(meta.weekMonday) ? mondayOf(meta.weekMonday) : null;
    const userId = body?.user?.id;
    if (!CENTER_KEYS.includes(centerKey) || !weekMonday) return { errors: { notes_input: 'This form is missing its center/week — re-open it from the card.' } };
    if (!canUserSignOff(centerKey, userId)) return { errors: { notes_input: 'You are not authorized to sign off pay for this center.' } };

    const values = view.state?.values || {};
    const { overrides, errors } = parseOverrides(values.overrides_input?.value?.value || '');
    const notes = String(values.notes_input?.value?.value || '').trim();
    const errs = {};
    if (errors.length) errs.overrides_input = clip(errors.join('; '), 1900);
    if (!notes) errs.notes_input = 'Describe what was corrected (or why the totals are approved as-is).';
    if (Object.keys(errs).length) return { errors: errs };

    return {
        run: async ({ slackClient = null, postToHq = null, now = new Date() } = {}) => {
            const web = getBotClient(slackClient);
            const hq = postToHq || makeDefaultPostToHq(slackClient);
            const center = getFirstShiftCenter(centerKey);
            const week = computePriorWeek(now, weekMonday);
            const raw = await (loader || loadApricotRows)({ weekMonday: week.weekMonday, weekFriday: week.weekFriday });
            const summary = applyOverrides(aggregateCenterWeek(raw, centerKey, week), overrides);
            summary.xlsxMtime = raw.xlsxMtime || null;
            const signoff = recordSignoff({ centerKey, weekMonday, userId, summary, overrides, notes, statePath, now });
            const saved = getCenterWeekState(readState(statePath), weekMonday, centerKey);
            const channel = meta.channelId || saved?.card?.channel || '';
            const ts = meta.messageTs || saved?.card?.ts || '';
            await updateCardInPlace(web, { channel, ts, centerKey, summary, signoff }).catch((e) =>
                console.warn('[FS Pay Sign-Off] chat.update failed:', e.data?.error || e.message)
            );

            const changed = summary.participants.filter((p) => p.overridden);
            const overrideLines = changed.map((p) => `• ${escapeMrkdwn(p.name)} (#${p.recordId}): ${p.apricotTotal} → *${p.totalPoints} pts* (${money(p.payment)})${p.notInApricot ? ' _(not in Apricot this week)_' : ''}`);
            let pdfLine = '';
            const weekOverrides = allOverridesForWeek(weekMonday, statePath);
            if (Object.keys(weekOverrides).length && regenPdf && process.env.FS_PAY_SIGNOFF_SKIP_PDF !== '1') {
                const pdf = await regenPdf(weekMonday, weekOverrides);
                pdfLine = pdf.ok ? `\n📄 First Shift Pay PDF regenerated with ${Object.keys(weekOverrides).length} override(s)${pdf.summary ? ` — ${pdf.summary}` : ''}` : `\n⚠️ Pay PDF regeneration failed: ${pdf.error}`;
            }
            await safeHq(
                hq,
                `✏️ *${center.label}* First Shift points corrected & signed off by <@${userId}> (${week.label})\n` +
                    (overrideLines.length ? `${overrideLines.join('\n')}\n` : '_No point overrides — approved with notes._\n') +
                    `*Notes:* ${escapeMrkdwn(clip(notes, 800))}\n` +
                    `*Center Total:* ${summary.totals.participants} participants · ${summary.totals.totalPoints} pts · *${money(summary.totals.totalPay)}*` +
                    pdfLine
            );
            const rollup = await maybePostAllSignedOffRollup(weekMonday, { postToHq: hq, statePath });
            return { signoff, summary, rollup };
        },
    };
}

// ---------------------------------------------------------------------------
// Preview (ZERO Slack / network calls)
// ---------------------------------------------------------------------------
async function buildPreview({ week, loader = loadApricotRows, statePath = STATE_PATH } = {}) {
    const raw = await loader({ weekMonday: week.weekMonday, weekFriday: week.weekFriday });
    const state = readState(statePath);
    return CENTER_KEYS.map((key) => {
        const saved = getCenterWeekState(state, week.weekMonday, key);
        const summary = applyOverrides(aggregateCenterWeek(raw, key, week), saved?.overrides || {});
        summary.xlsxMtime = raw.xlsxMtime || null;
        const center = getFirstShiftCenter(key);
        return { center: key, channelId: center.channelId, summary, blocks: buildCenterCardBlocks(key, summary, saved) };
    });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseFlags(argv) {
    return Object.fromEntries(
        argv
            .filter((a) => a.startsWith('--'))
            .map((a) => {
                const [k, ...v] = a.replace(/^--/, '').split('=');
                return [k, v.length ? v.join('=') : true];
            })
    );
}

async function cli(argv) {
    const flags = parseFlags(argv);
    const week = computePriorWeek(new Date(), typeof flags.week === 'string' ? flags.week : null);
    if (flags.preview) {
        const preview = await buildPreview({ week });
        console.log(`Monday Points & Pay Sign-Off PREVIEW — week ${week.weekMonday} to ${week.weekFriday} (no Slack calls)\n`);
        for (const p of preview) {
            const t = p.summary.totals;
            console.log(`== ${p.center} (${p.channelId}): ${t.participants} participants · ${t.totalPoints} pts · ${money(t.totalPay)} · ${t.anomalyCount} flagged`);
            for (const row of p.summary.participants) {
                const flagsTxt = [row.anomalies.overTenDays.length ? '>10/day' : '', row.anomalies.zeroTotal ? '0 pts' : '', row.overridden ? 'overridden' : ''].filter(Boolean).join(',');
                console.log(`   #${row.recordId} ${row.name}: ${row.days.join('/')} = ${row.totalPoints} (${money(row.payment)})${flagsTxt ? ` [${flagsTxt}]` : ''}`);
            }
        }
        console.log('\n--- Block Kit JSON ---');
        console.log(JSON.stringify(preview.map((p) => ({ center: p.center, channel: p.channelId, blocks: p.blocks })), null, 2));
        return 0;
    }
    if (flags['post-all']) {
        console.log(JSON.stringify(await postAllCenterCards({ force: Boolean(flags.force), week }), null, 2));
        return 0;
    }
    if (flags['post-center']) {
        console.log(JSON.stringify(await postCenterCard(String(flags['post-center']), { force: Boolean(flags.force), week }), null, 2));
        return 0;
    }
    if (flags['remind-unsigned']) {
        console.log(JSON.stringify(await remindUnsignedCenters({ week }), null, 2));
        return 0;
    }
    if (flags['stage-program-review']) {
        console.log(JSON.stringify(await stageProgramPayReviewReport({ week, force: Boolean(flags.force) }), null, 2));
        return 0;
    }
    if (flags['stage-payments-report']) {
        console.log(JSON.stringify(await stageFirstShiftPaymentsReport({ week, force: Boolean(flags.force) }), null, 2));
        return 0;
    }
    console.log(
        'Usage: node monday-pay-signoff.js --preview [--week=YYYY-MM-DD] | --post-all [--force] [--week=…] | ' +
            '--post-center=<charleston|columbia|spartanburg> [--force] [--week=…] | --remind-unsigned [--week=…] | --stage-program-review [--force] [--week=…] | --stage-payments-report [--force] [--week=…]'
    );
    return 1;
}

if (require.main === module) {
    cli(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((e) => {
            console.error('[FS Pay Sign-Off] CLI error:', e.data?.error || e.message || e);
            process.exit(1);
        });
}

module.exports = {
    // config
    JUSTIN_USER_ID,
    AMY_USER_ID,
    JUSTIN_HQ_CHANNEL_ID,
    PROGRAM_CHANNEL_ID,
    FIRST_SHIFT_PAYMENTS_CHANNEL_ID,
    RATE_PER_POINT,
    FIRST_SHIFT_CENTER_DEFS,
    CENTER_KEYS,
    APPROVE_ACTION_ID,
    EDIT_ACTION_ID,
    MODAL_CALLBACK_ID,
    STATE_PATH,
    getFirstShiftCenter,
    getFirstShiftCenters,
    getFirstShiftCenterByChannel,
    canUserSignOff,
    isExcludedUser,
    // dates
    computePriorWeek,
    formatEtTimestamp,
    // data
    loadApricotRows,
    aggregateCenterWeek,
    applyOverrides,
    parseOverrides,
    buildCenterSummary,
    readState,
    recordSignoff,
    // Block Kit
    buildCenterCardBlocks,
    buildEditModal,
    participantLine,
    // posting
    postCenterCard,
    postAllCenterCards,
    remindUnsignedCenters,
    maybePostAllSignedOffRollup,
    regeneratePayPdf,
    generateProgramReviewPayPdf,
    summarizeWeekStartsAndExits,
    stageProgramPayReviewReport,
    stageFirstShiftPaymentsReport,
    // interactions
    isPaySignoffCallback,
    isPaySignoffAction,
    handlePaySignoffBlockAction,
    preparePaySignoffSubmission,
    // preview
    buildPreview,
};
