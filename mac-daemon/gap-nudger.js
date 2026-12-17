'use strict';

/**
 * Calendar Gap Nudger — one calm card in #justin-hq when there's a real free pocket.
 *
 * Every 20 min (Mon–Fri, 8:30 AM–5:30 PM America/New_York) this checks justin@turnninety.com's
 * primary Google Calendar. If Justin is not in a meeting and has >= 20 free minutes before the next
 * busy event (or 5:30 PM ET), it suggests exactly ONE pending task:
 *   (a) oldest untouched "calls" area task that is >= 24h old
 *   (b) any "calls" area task
 *   (c) oldest overdue / due-today task
 *
 * Guardrails (persisted in state.json under `gapNudges` = { date, countToday, lastNudgeAt, snoozedUntil }):
 *   - max 2 nudges per Eastern calendar day
 *   - min 2.5 hours between nudges
 *   - tasks snoozed from the card (slack-hq.js → hq_snooze_nudge) are skipped until snoozedUntil
 * dryRun skips the window + rate-limit checks and never posts or writes state.
 *
 * Personal approvals never generate their own #justin-hq alert: tasks that are really approval items
 * (carry a "jobId:" marker or read like "Approve …") are skipped, and pending needs_approval jobs are only
 * mentioned as one context line pointing at Trello "Needs Approval (1-Tap)".
 */

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { findTurn90JustinCalendar } = require('./google');
const { classifyTaskArea } = require('./work-areas');
const { todayEastern } = require('./vault-notes');

const TZ = 'America/New_York';
const STATE_FILE = path.join(__dirname, 'state.json');
const TRELLO_MAP_PATH = path.join(__dirname, 'trello-map.json');
const DEFAULT_TRELLO_BOARD_URL = 'https://trello.com/b/RYikLjpL/justin-hq-daily-flow';

const WINDOW_START_MIN = 8 * 60 + 30; // 8:30 AM ET
const WINDOW_END_MIN = 17 * 60 + 30; // 5:30 PM ET
const MAX_NUDGES_PER_DAY = 2;
const MIN_GAP_BETWEEN_NUDGES_MS = 9000000; // 2.5 hours
const MIN_FREE_MINUTES = 20;
const CALL_MIN_AGE_MS = 24 * 3600_000;
const SELF_EMAIL = 'justin@turnninety.com';

let gapNudgeRunning = false;

// ---------------------------------------------------------------------------
// Eastern time helpers
// ---------------------------------------------------------------------------
function easternParts(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
    }).formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value;
    return {
        year: Number(get('year')),
        month: Number(get('month')),
        day: Number(get('day')),
        hour: Number(get('hour')),
        minute: Number(get('minute')),
        second: Number(get('second')),
        weekday: get('weekday'),
    };
}

/** Offset (ms) of America/New_York from UTC at the given instant (negative, e.g. -5h / -4h). */
function easternOffsetMs(ms) {
    const p = easternParts(new Date(ms));
    const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return wallAsUtc - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms for an Eastern wall-clock time on the Eastern date of `date`. DST-safe. */
function easternWallTimeMs(date, hour, minute) {
    const p = easternParts(date);
    const guess = Date.UTC(p.year, p.month - 1, p.day, hour, minute, 0);
    let ms = guess - easternOffsetMs(guess);
    ms = guess - easternOffsetMs(ms); // second pass settles DST edges
    return ms;
}

function isWithinGapWindow(date = new Date()) {
    const p = easternParts(date);
    if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
    const mins = p.hour * 60 + p.minute;
    return mins >= WINDOW_START_MIN && mins < WINDOW_END_MIN;
}

// ---------------------------------------------------------------------------
// State (only ever touches the `gapNudges` key; re-reads disk before writing)
// ---------------------------------------------------------------------------
function readState() {
    try {
        if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {}
    return {};
}

function getGapState(today) {
    const raw = readState().gapNudges || {};
    return {
        date: today,
        countToday: raw.date === today ? Number(raw.countToday) || 0 : 0,
        lastNudgeAt: Number(raw.lastNudgeAt) || 0,
        lastTaskId: raw.lastTaskId || null,
        snoozedUntil: raw.snoozedUntil && typeof raw.snoozedUntil === 'object' ? raw.snoozedUntil : {},
    };
}

function writeGapState(patch) {
    const onDisk = readState();
    const prev = onDisk.gapNudges && typeof onDisk.gapNudges === 'object' ? onDisk.gapNudges : {};
    const now = Date.now();
    // Snoozes are written by slack-hq.js; always take the on-disk copy and prune expired entries.
    const snoozedUntil = {};
    for (const [id, until] of Object.entries(prev.snoozedUntil || {})) {
        if (Number(until) > now) snoozedUntil[id] = Number(until);
    }
    onDisk.gapNudges = { ...prev, ...patch, snoozedUntil };
    fs.writeFileSync(STATE_FILE, JSON.stringify(onDisk, null, 2));
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------
/** True when a Google Calendar event actually blocks Justin's time. */
function isBusyEvent(ev) {
    if (!ev) return false;
    if (ev.status === 'cancelled') return false;
    if (ev.transparency === 'transparent') return false;
    if (!ev.start?.dateTime || !ev.end?.dateTime) return false; // all-day / date-only
    const self = (ev.attendees || []).find(
        (a) => a && (a.self === true || String(a.email || '').toLowerCase() === SELF_EMAIL)
    );
    if (self && self.responseStatus === 'declined') return false;
    return true;
}

/**
 * Given raw Google Calendar events, the current time and the end of the workday, figure out the
 * free window starting now.
 * @returns {{ inMeeting: boolean, currentEvent: object|null, freeMinutes: number, nextEvent: object|null }}
 */
function computeFreeGapMinutes(events, now, workdayEnd) {
    const nowMs = new Date(now).getTime();
    const endMs = new Date(workdayEnd).getTime();
    const busy = (events || [])
        .filter(isBusyEvent)
        .map((ev) => ({ ev, start: new Date(ev.start.dateTime).getTime(), end: new Date(ev.end.dateTime).getTime() }))
        .filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end) && b.end > nowMs)
        .sort((a, b) => a.start - b.start);

    const current = busy.find((b) => b.start <= nowMs && b.end > nowMs);
    if (current) {
        return { inMeeting: true, currentEvent: current.ev, freeMinutes: 0, nextEvent: null };
    }

    const next = busy.find((b) => b.start > nowMs && b.start < endMs) || null;
    const gapEnd = next ? next.start : endMs;
    const freeMinutes = Math.max(0, Math.floor((gapEnd - nowMs) / 60000));
    return { inMeeting: false, currentEvent: null, freeMinutes, nextEvent: next ? next.ev : null };
}

async function fetchTodaysBusyCandidates(nowMs, workdayEndMs) {
    const { calendar } = await findTurn90JustinCalendar();
    if (!calendar) throw new Error('No OAuth token whose primary calendar is justin@turnninety.com');
    // timeMin = now still returns in-progress events (events.list filters on end > timeMin).
    const res = await calendar.events.list({
        calendarId: 'primary',
        timeMin: new Date(nowMs).toISOString(),
        timeMax: new Date(Math.max(workdayEndMs, nowMs + 60000)).toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 100,
    });
    return res.data.items || [];
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------
const APPROVAL_TASK_RE = /^\s*(?:approve|needs?\s+approval|review\s+(?:and|&)\s+approve)\b/i;
const JOB_ID_MARKER_RE = /jobId:\s*[0-9a-f-]{36}/i;
// Same set trello-sync.js keeps out of Trello (briefs stay in #justin-hq).
const BRIEF_JOB_TYPES = ['training_brief', 'l10_brief', 'friday_admin_brief', 'liturgy_brief', 'friday_lscmi_brief'];

/** Approval items belong on Trello "Needs Approval (1-Tap)", never in a gap nudge. */
function isApprovalTask(row) {
    return APPROVAL_TASK_RE.test(String(row?.title || '')) || JOB_ID_MARKER_RE.test(String(row?.description || ''));
}

/** Count of personal approvals waiting on Trello (0 on any error — this is a hint line only). */
async function countPendingPersonalApprovals() {
    try {
        const { count, error } = await supabase
            .from('agent_jobs')
            .select('id', { count: 'exact', head: true })
            .eq('status', 'needs_approval')
            .not('job_type', 'in', `(${BRIEF_JOB_TYPES.join(',')})`);
        return error ? 0 : Number(count || 0);
    } catch {
        return 0;
    }
}

async function fetchPendingTasks() {
    const { data, error } = await supabase
        .from('tasks')
        .select('*')
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .limit(1000);
    if (error) throw new Error(error.message);
    return data || [];
}

function createdMs(row) {
    const t = new Date(row.created_at || row.updated_at || 0).getTime();
    return Number.isFinite(t) ? t : 0;
}

/** Pick ONE task: (a) oldest calls task >= 24h old, (b) any calls task, (c) oldest overdue/due-today. */
function pickNudgeTask(rows, { nowMs, snoozedUntil = {}, avoidTaskId = null }) {
    const today = todayEastern(new Date(nowMs));
    const eligible = rows.filter((row) => {
        if (!row || !row.id || !String(row.title || '').trim()) return false;
        if (String(row.description || '').includes('[Calendar Event]')) return false;
        if (isApprovalTask(row)) return false;
        if (Number(snoozedUntil[row.id]) > nowMs) return false;
        return true;
    });

    const pickFrom = (list) => {
        if (list.length === 0) return null;
        // Don't repeat the exact task from the previous nudge if there's an alternative in this tier.
        return list.find((r) => String(r.id) !== String(avoidTaskId)) || list[0];
    };

    const byOldest = (a, b) => createdMs(a) - createdMs(b);
    const calls = eligible.filter((row) => classifyTaskArea(row).id === 'calls').sort(byOldest);

    const oldCalls = calls.filter((row) => nowMs - createdMs(row) >= CALL_MIN_AGE_MS);
    let task = pickFrom(oldCalls);
    if (task) return { task, reason: 'old_call' };

    task = pickFrom(calls);
    if (task) return { task, reason: 'call' };

    const due = eligible
        .filter((row) => row.due_date && todayEastern(new Date(row.due_date)) <= today)
        .sort((a, b) => new Date(a.due_date).getTime() - new Date(b.due_date).getTime() || byOldest(a, b));
    task = pickFrom(due);
    if (task) return { task, reason: 'due' };

    return { task: null, reason: null };
}

function readTrelloBoardUrl() {
    try {
        if (fs.existsSync(TRELLO_MAP_PATH)) {
            const map = JSON.parse(fs.readFileSync(TRELLO_MAP_PATH, 'utf8'));
            if (map?.board?.url) return String(map.board.url);
        }
    } catch (e) {}
    return DEFAULT_TRELLO_BOARD_URL;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function runCalendarGapNudge({ dryRun = false } = {}) {
    if (gapNudgeRunning) return { skipped: true, reason: 'already_running' };
    gapNudgeRunning = true;
    try {
        if (!supabase) return { skipped: true, reason: 'no_supabase' };

        const now = new Date();
        const nowMs = now.getTime();
        if (!dryRun && !isWithinGapWindow(now)) return { skipped: true, reason: 'outside_window' };

        const today = todayEastern(now);
        const state = getGapState(today);
        if (!dryRun) {
            if (state.countToday >= MAX_NUDGES_PER_DAY) return { skipped: true, reason: 'daily_cap', countToday: state.countToday };
            if (nowMs - state.lastNudgeAt < MIN_GAP_BETWEEN_NUDGES_MS) return { skipped: true, reason: 'min_gap' };
        }

        const workdayEndMs = easternWallTimeMs(now, 17, 30);
        const events = await fetchTodaysBusyCandidates(nowMs, workdayEndMs);
        const gap = computeFreeGapMinutes(events, nowMs, workdayEndMs);
        if (gap.inMeeting) {
            return { skipped: true, reason: 'in_meeting', currentEvent: gap.currentEvent?.summary || null };
        }
        if (gap.freeMinutes < MIN_FREE_MINUTES) {
            return { skipped: true, reason: 'gap_too_short', freeMinutes: gap.freeMinutes };
        }

        const rows = await fetchPendingTasks();
        const { task, reason } = pickNudgeTask(rows, { nowMs, snoozedUntil: state.snoozedUntil, avoidTaskId: state.lastTaskId });
        if (!task) return { skipped: true, reason: 'no_candidate_task', freeMinutes: gap.freeMinutes };

        const ageDays = Math.floor((nowMs - createdMs(task)) / 86400000);
        const payload = {
            task,
            freeMinutes: gap.freeMinutes,
            nextEventTitle: gap.nextEvent ? gap.nextEvent.summary || '(busy)' : null,
            nextEventStartIso: gap.nextEvent ? gap.nextEvent.start.dateTime : null,
            ageDays,
            trelloBoardUrl: readTrelloBoardUrl(),
            pendingApprovals: await countPendingPersonalApprovals(),
        };

        if (dryRun) {
            return {
                dryRun: true,
                wouldPost: true,
                pickReason: reason,
                taskId: task.id,
                taskTitle: task.title,
                freeMinutes: payload.freeMinutes,
                nextEventTitle: payload.nextEventTitle,
                nextEventStartIso: payload.nextEventStartIso,
                ageDays,
                trelloBoardUrl: payload.trelloBoardUrl,
                pendingApprovals: payload.pendingApprovals,
            };
        }

        // Lazy require avoids a load-order cycle with slack-hq.js.
        const { postGapNudgeCard } = require('./slack-hq');
        await postGapNudgeCard(payload);

        writeGapState({ date: today, countToday: state.countToday + 1, lastNudgeAt: Date.now(), lastTaskId: task.id });
        console.log(`[Gap Nudger] Posted nudge (${reason}, ${gap.freeMinutes} min free): "${task.title}"`);
        return { posted: true, taskId: task.id, pickReason: reason, freeMinutes: gap.freeMinutes };
    } catch (e) {
        console.error('[Gap Nudger] Error:', e.data?.error || e.message || e);
        return { skipped: true, reason: 'error', error: e.message || String(e) };
    } finally {
        gapNudgeRunning = false;
    }
}

module.exports = {
    runCalendarGapNudge,
    computeFreeGapMinutes,
    isBusyEvent,
    isWithinGapWindow,
    pickNudgeTask,
    isApprovalTask,
};
