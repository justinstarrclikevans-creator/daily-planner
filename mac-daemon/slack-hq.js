'use strict';

/**
 * Justin HQ — Slack Command Center (Socket Mode).
 *
 *  A. App Home tab: open tasks grouped by Work Area with 1-tap ✓ Done, ➕ Add Task modal, 🔄 Refresh.
 *  B. Needs You → HQ channel: ONLY Morning Liturgy + Classroom/Program Evals (brief job types) and the Turn90
 *     Combined Issues Roll-Up. Personal needs_approval drafts (Gmail/Slack/blog/…) go to Trello
 *     "Needs Approval (1-Tap)" (trello-sync.js) — posted here only as a fallback when Trello isn't configured.
 *  C. Thread replies on a training brief → full-transcript Q&A (verbatim [MM:SS] quotes, ZERO numeric scores).
 *  D. Top-level chat commands in HQ channel / bot DM: "todos", or natural language → one Gemini JSON intent call
 *     (complete_task | add_task | schedule_solo | schedule_meeting). Meeting invites NEVER go out without a 1-tap
 *     confirmation button.
 *
 *  E. Turn90 Center Ops (#t90-*-ops, see center-ops.js): Justin's 🚀 Dispatch button posts per-center flag cards;
 *     Directors tap ✓ Handled / ✏️ Correct Report and reply in threads (Q&A, resolve, Tier 1 correction applied
 *     immediately, Tier 2 rule proposal → Justin's Trello 1-tap approval). The Roll-Up updates in place.
 *
 * Everything in #justin-hq / DMs is hard-gated to Justin (JUSTIN_USER_ID). In #t90-*-ops only that center's configured
 * members (and Justin) are served, and only for flag buttons + thread replies. U02AGAUDSFL is ignored everywhere.
 * Bot messages are ignored.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { WORK_AREAS, classifyTaskArea, formatAreaListName, getAreaEmoji, getWorkAreaById } = require('./work-areas');

const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const TZ = 'America/New_York';
const HQ_CHANNEL_NAME = 'justin-hq';
const GEMINI_MODEL = 'gemini-3.8-flash';

const HOME_BLOCK_LIMIT = 95; // Slack hard limit is 100
const MESSAGE_BLOCK_LIMIT = 48; // Slack hard limit is 50
const SECTION_TEXT_LIMIT = 2900; // Slack hard limit is 3000
const MAX_BRIEF_SECTIONS = 12;
const MAX_STAGE_BUTTONS = 10;
const BOARD_STATE_PATH = path.join(__dirname, 'slack-hq-board.json');
const NEEDS_YOU_INTERVAL_MS = 20_000;
const NEEDS_YOU_MAX_PER_SWEEP = 8;
const NEEDS_YOU_LOOKBACK_MS = 72 * 3600_000;
const MAX_QA_TRANSCRIPT_CHARS = 150_000;
const MAX_QA_ROWS = 8;
const DIRECTORY_TTL_MS = 6 * 3600_000;
const TASK_SOURCE = 'justin-hq'; // deliberately NOT containing "slack" so classifyTaskArea doesn't force the Slack area

const DRAFT_JOB_TYPES = ['slack_message', 'email_draft', 'email_outreach'];
const BRIEF_JOB_TYPES = ['training_brief', 'l10_brief', 'liturgy_brief', 'friday_admin_brief', 'friday_lscmi_brief', 'daily_changelog'];
const ELDERS_COUNCIL_PATH = path.join(__dirname, 'elders-council.json');
const EMAIL_JOB_TYPES = new Set(['email_draft', 'email_outreach']);
const LETTERLY_PROPOSALS_JOB_TYPE = 'letterly_todo_proposals';
const PUBLISH_JOB_TYPES = new Set(['blog_post', 'social_schedule']);
const MAX_SOCIAL_EDIT_POSTS = 6;
const LETTERLY_PROPOSALS_MAX_ITEMS = 12; // 1 header + 12×2 + overflow + bulk + status ≤ MESSAGE_BLOCK_LIMIT

let web = null;
const getHqWebClient = () => web;
let socket = null;
let started = false;
let hqChannelId = null;
let hqChannelPromise = null;

let sweepRunning = false;
let sweepQueued = false;
let sweepTimer = null;
const postingJobIds = new Set();

let homePublishRunning = false;
let homePublishQueued = false;
let homeDebounceTimer = null;
let lastHomeSignature = '';
let boardSyncRunning = false;
let boardSyncQueued = false;
let lastBoardSignature = '';

const seenEventKeys = new Map(); // socket-mode retry dedupe
const inFlightActions = new Set();
const letterlyJobLocks = new Map(); // jobId -> Promise (serializes per-card read-modify-write of proposedTasks)

let directoryCache = { at: 0, people: [] };

// ---------------------------------------------------------------------------
// Lazy requires (avoid circular boot with sync.js / agent-worker.js and heavy modules)
// ---------------------------------------------------------------------------
const lazy = {
    sync: () => require('./sync'),
    reminders: () => require('./reminders'),
    google: () => require('./google'),
    gemini: () => require('./gemini-helper'),
    turn90: () => require('./turn90-db'),
    trainingBrief: () => require('./training-brief'),
    coachingRules: () => require('./coaching-rules'),
    agentWorker: () => require('./agent-worker'),
    trelloSync: () => require('./trello-sync'),
    rerun: () => require('./rerun'),
    centerOps: () => require('./center-ops'),
    remio: () => require('./remio-vault'),
    firstShiftRoster: () => require('./first-shift-roster'),
    mondayPaySignoff: () => require('./monday-pay-signoff'),
    curriculumPrintReminder: () => require('./curriculum-print-reminder'),
    preOrientationCheck: () => require('./pre-orientation-check'),
    programExitAlerts: () => require('./program-exit-alerts'),
    reportApproval: () => require('./report-approval'),
    dailyChangelog: () => require('./daily-changelog'),
};

const FS_ROSTER_CENTER_KEYS = new Set(['charleston', 'columbia', 'spartanburg']);
const FS_ROSTER_TRIGGER_RE = /^(?:friday\s+(?:form|roster)|roster(?:\s+form|\s+changes)?|new\s+participant(?:\s+form)?|skillcat\s+form)$/i;
const FS_PAY_SIGNOFF_TRIGGER_RE = /^(?:monday|pay)\s+sign[\s-]?off$/i;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function escapeMrkdwn(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function plain(text, max = 150) {
    return { type: 'plain_text', text: clip(text, max) || ' ', emoji: true };
}

function mrkdwnSection(text, accessory) {
    const block = { type: 'section', text: { type: 'mrkdwn', text: clip(text, SECTION_TEXT_LIMIT) || ' ' } };
    if (accessory) block.accessory = accessory;
    return block;
}

function contextBlock(text) {
    return { type: 'context', elements: [{ type: 'mrkdwn', text: clip(text, SECTION_TEXT_LIMIT) || ' ' }] };
}

function button(text, actionId, value, style) {
    const b = { type: 'button', text: plain(text, 75), action_id: actionId };
    if (value != null) b.value = clip(String(value), 2000);
    if (style) b.style = style;
    return b;
}

function formatEt(iso, { withWeekday = true } = {}) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', {
        timeZone: TZ,
        ...(withWeekday ? { weekday: 'short' } : {}),
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    }).format(d);
}

/** Current time as ISO-8601 with the explicit America/New_York offset, plus a human label. */
function easternNow() {
    const now = new Date();
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
            timeZone: TZ,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
            timeZoneName: 'longOffset',
        })
            .formatToParts(now)
            .map((p) => [p.type, p.value])
    );
    const offset = String(parts.timeZoneName || 'GMT-05:00').replace('GMT', '') || '-05:00';
    const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
    const human = new Intl.DateTimeFormat('en-US', {
        timeZone: TZ,
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    }).format(now);
    return { iso, human };
}

/** Same cleaning addReminder applies, so sync.js can backfill apple_reminder_id by normalized title. */
function cleanTaskTitle(title) {
    return String(title || '')
        .replace(/!+/g, '')
        .replace(/#\w[\w-]*/g, '')
        .replace(/\[⏱\s*\d+m\]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 250);
}

function isJustin(userId) {
    return userId === JUSTIN_USER_ID;
}

function safeJsonParse(raw, fallback = null) {
    try {
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

/** Parse a Gemini JSON response even if it came back fenced or with chatter around it. */
function parseModelJson(text) {
    const s = String(text || '').trim();
    const direct = safeJsonParse(s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
    if (direct) return direct;
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) return safeJsonParse(s.slice(start, end + 1));
    return null;
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ''));
}

/** Remember a key for 10 minutes; returns true if it was already seen. */
function alreadySeen(key) {
    const now = Date.now();
    if (seenEventKeys.size > 500) {
        for (const [k, t] of seenEventKeys) if (now - t > 600_000) seenEventKeys.delete(k);
    }
    if (seenEventKeys.has(key)) return true;
    seenEventKeys.set(key, now);
    return false;
}

// ---------------------------------------------------------------------------
// Markdown → Slack mrkdwn
// ---------------------------------------------------------------------------
function markdownToMrkdwn(md) {
    const out = [];
    let inFence = false;
    for (const rawLine of String(md || '').replace(/\r\n/g, '\n').split('\n')) {
        if (/^\s*```/.test(rawLine)) {
            inFence = !inFence;
            out.push('```');
            continue;
        }
        if (inFence) {
            out.push(escapeMrkdwn(rawLine));
            continue;
        }
        let line = escapeMrkdwn(rawLine);

        const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
        if (heading) {
            const text = heading[1].replace(/\*\*|__/g, '').replace(/\*/g, '').trim();
            out.push(text ? `*${text}*` : '');
            continue;
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
            out.push('──────────');
            continue;
        }

        line = line.replace(/^(\s*)[-*+]\s+/, (_, indent) => `${indent}• `);
        line = line.replace(/\*\*(.+?)\*\*/g, '\u0001$1\u0001').replace(/__(.+?)__/g, '\u0001$1\u0001');
        line = line.replace(/(^|[^*\w])\*([^*\n]+?)\*(?=[^*\w]|$)/g, '$1_$2_');
        line = line.replace(/\u0001/g, '*');
        line = line.replace(/~~(.+?)~~/g, '~$1~');
        line = line.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>');
        out.push(line);
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Split text into chunks <= max chars on line boundaries (hard-splitting any single oversized line). */
function splitIntoChunks(text, max = SECTION_TEXT_LIMIT) {
    const chunks = [];
    let current = '';
    const pushCurrent = () => {
        if (current.trim()) chunks.push(current.replace(/\n+$/, ''));
        current = '';
    };
    for (const line of String(text || '').split('\n')) {
        if (line.length > max) {
            pushCurrent();
            for (let i = 0; i < line.length; i += max) chunks.push(line.slice(i, i + max));
            continue;
        }
        if (current.length + line.length + 1 > max) pushCurrent();
        current += `${line}\n`;
    }
    pushCurrent();
    return chunks;
}

// ---------------------------------------------------------------------------
// HQ channel resolution
// ---------------------------------------------------------------------------
async function resolveHqChannel() {
    if (process.env.SLACK_HQ_CHANNEL_ID) return process.env.SLACK_HQ_CHANNEL_ID.trim();
    try {
        let cursor;
        do {
            const res = await web.conversations.list({
                types: 'private_channel',
                exclude_archived: true,
                limit: 200,
                cursor,
            });
            const match = (res.channels || []).find((c) => c && c.name === HQ_CHANNEL_NAME);
            if (match) return match.id;
            cursor = res.response_metadata?.next_cursor || undefined;
        } while (cursor);
    } catch (e) {
        console.warn(`[Slack HQ] conversations.list failed (${e.data?.error || e.message}); falling back to DM.`);
    }
    try {
        const res = await web.conversations.open({ users: JUSTIN_USER_ID });
        return res.channel?.id || null;
    } catch (e) {
        console.error('[Slack HQ] Could not open DM with Justin:', e.data?.error || e.message);
        return null;
    }
}

async function getHqChannelId() {
    if (hqChannelId) return hqChannelId;
    if (!web) return null;
    if (!hqChannelPromise) {
        hqChannelPromise = resolveHqChannel()
            .then((id) => {
                if (id) {
                    hqChannelId = id;
                    console.log(`[Slack HQ] HQ channel resolved: ${id}`);
                }
                return id;
            })
            .finally(() => {
                hqChannelPromise = null;
            });
    }
    return hqChannelPromise;
}

// ---------------------------------------------------------------------------
// Tasks (Supabase public.tasks)
// ---------------------------------------------------------------------------
async function fetchPendingTasks(limit = 400) {
    if (!supabase) return [];
    const { data, error } = await supabase
        .from('tasks')
        .select('id, title, description, list_name, source, due_date, estimated_minutes, created_at')
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(limit);
    if (error) throw new Error(error.message);
    return data || [];
}

function groupTasksByArea(tasks) {
    const byArea = new Map(WORK_AREAS.map((a) => [a.id, []]));
    for (const task of tasks) {
        const area = classifyTaskArea(task);
        byArea.get(area.id).push(task);
    }
    return WORK_AREAS.map((area) => ({ area, tasks: byArea.get(area.id) })).filter((g) => g.tasks.length > 0);
}

function taskRowText(task) {
    const due = task.due_date ? formatEt(task.due_date) : '';
    return `• ${escapeMrkdwn(clip(task.title, 280))}${due ? `  _🕒 ${due} ET_` : ''}`;
}

function taskRowBlock(task) {
    return mrkdwnSection(taskRowText(task), button('✓ Done', 'hq_complete_task', task.id));
}

/** Area-grouped task blocks that never exceed `budget` blocks (one slot reserved for an overflow note). */
function buildTaskGroupBlocks(tasks, budget) {
    const blocks = [];
    let remaining = budget - 1;
    let hidden = 0;
    for (const { area, tasks: areaTasks } of groupTasksByArea(tasks)) {
        if (remaining < 2) {
            hidden += areaTasks.length;
            continue;
        }
        blocks.push(mrkdwnSection(`*${getAreaEmoji(area.id)} ${escapeMrkdwn(area.name)} (${areaTasks.length})*`));
        remaining--;
        for (const task of areaTasks) {
            if (remaining < 1) {
                hidden++;
                continue;
            }
            blocks.push(taskRowBlock(task));
            remaining--;
        }
    }
    if (hidden > 0) {
        blocks.push(contextBlock(`…plus ${hidden} more open task${hidden === 1 ? '' : 's'} — open the webapp for the full list.`));
    }
    return blocks;
}

async function createTask({ title, areaId = null, dueIso = null, estimatedMinutes = 15, description = '' }) {
    if (!supabase) throw new Error('Supabase is not configured');
    const cleanTitle = cleanTaskTitle(title);
    if (!cleanTitle) throw new Error('Empty task title');
    const validArea = areaId && WORK_AREAS.some((a) => a.id === areaId) ? areaId : null;
    const due = dueIso && !Number.isNaN(new Date(dueIso).getTime()) ? new Date(dueIso).toISOString() : null;
    const nowIso = new Date().toISOString();
    const row = {
        id: crypto.randomUUID(),
        title: cleanTitle,
        description: String(description || ''),
        list_name: validArea ? formatAreaListName(validArea) : 'General',
        status: 'pending',
        due_date: due,
        source: TASK_SOURCE,
        estimated_minutes: Math.max(5, Number(estimatedMinutes) || 15),
        in_play_queue: false,
        subtasks: [],
        created_at: nowIso,
        updated_at: nowIso,
    };
    const { error } = await supabase.from('tasks').insert([row]);
    if (error) throw new Error(error.message);
    // Apple Reminders mirror; sync.js links apple_reminder_id back by normalized title on its next pass.
    try {
        await lazy.reminders().addReminder('General', cleanTitle, row.description, 'none', due);
    } catch (e) {
        console.warn('[Slack HQ] addReminder failed (task still saved):', e.message || e);
    }
    return row;
}

async function completeTasks(taskIds) {
    const ids = [...new Set((taskIds || []).map(String).filter(Boolean))];
    if (!supabase || ids.length === 0) return [];
    const { data, error } = await supabase
        .from('tasks')
        .update({ status: 'completed', updated_at: new Date().toISOString() })
        .in('id', ids)
        .eq('status', 'pending')
        .select('id, title');
    if (error) throw new Error(error.message);
    try {
        const { syncWebCompletionsToAppleReminders } = lazy.sync();
        if (typeof syncWebCompletionsToAppleReminders === 'function') {
            Promise.resolve(syncWebCompletionsToAppleReminders()).catch((e) =>
                console.warn('[Slack HQ] Apple Reminders completion sync failed:', e.message || e)
            );
        }
    } catch (e) {
        console.warn('[Slack HQ] Could not load sync.js for completion sync:', e.message || e);
    }
    scheduleHomeRefresh(0);
    return data || [];
}

// ---------------------------------------------------------------------------
// A. App Home tab
// ---------------------------------------------------------------------------
async function buildHomeView() {
    const tasks = await fetchPendingTasks();
    const header = [
        { type: 'header', text: plain('🏠 Justin HQ') },
        {
            type: 'actions',
            block_id: 'hq_home_actions',
            elements: [
                button('➕ Add Task', 'hq_open_add_task_modal', 'home', 'primary'),
                button('🔄 Refresh', 'hq_refresh_home', 'home'),
            ],
        },
        contextBlock(`${tasks.length} open task${tasks.length === 1 ? '' : 's'} · Updated ${formatEt(new Date().toISOString())} ET`),
        { type: 'divider' },
    ];
    const body =
        tasks.length === 0
            ? [mrkdwnSection('🎉 *No open tasks.* Add one with ➕ Add Task or type in #justin-hq.')]
            : buildTaskGroupBlocks(tasks, HOME_BLOCK_LIMIT - header.length);
    const blocks = [...header, ...body].slice(0, HOME_BLOCK_LIMIT);
    // Signature ignores the "Updated …" context so unchanged lists skip the publish.
    const signature = JSON.stringify(blocks.filter((b, i) => i !== 2));
    return { view: { type: 'home', blocks }, signature };
}

async function publishHomeTab({ force = false } = {}) {
    if (!web || !supabase) return false;
    if (homePublishRunning) {
        homePublishQueued = true;
        return false;
    }
    homePublishRunning = true;
    try {
        const { view, signature } = await buildHomeView();
        if (!force && signature === lastHomeSignature) return true;
        await web.views.publish({ user_id: JUSTIN_USER_ID, view });
        lastHomeSignature = signature;
        return true;
    } catch (e) {
        console.error('[Slack HQ] Home tab publish failed:', e.data?.error || e.message);
        return false;
    } finally {
        homePublishRunning = false;
        if (homePublishQueued) {
            homePublishQueued = false;
            setTimeout(() => publishHomeTab({ force }), 250);
        }
    }
}

function readBoardState() {
    try {
        const parsed = JSON.parse(fs.readFileSync(BOARD_STATE_PATH, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function writeBoardState(state) {
    try {
        fs.writeFileSync(BOARD_STATE_PATH, JSON.stringify(state, null, 2));
    } catch (e) {
        console.warn('[Slack HQ] Failed saving board state:', e.message);
    }
}

async function buildPinnedBoardPayload() {
    const tasks = await fetchPendingTasks();
    const header = [
        mrkdwnSection(`*📋 Open To-Dos (${tasks.length})*  ·  _Updated ${formatEt(new Date().toISOString())} ET_`),
        {
            type: 'actions',
            block_id: 'hq_board_actions',
            elements: [
                button('➕ Add Task', 'hq_open_add_task_modal', 'board', 'primary'),
                button('🔄 Refresh', 'hq_refresh_home', 'board'),
            ],
        },
        { type: 'divider' },
    ];
    const body =
        tasks.length === 0
            ? [mrkdwnSection('🎉 *No open tasks.* Click ➕ Add Task or type `add ...` below.')]
            : buildTaskGroupBlocks(tasks, MESSAGE_BLOCK_LIMIT - header.length);
    const blocks = [...header, ...body].slice(0, MESSAGE_BLOCK_LIMIT);
    const signature = JSON.stringify(blocks.slice(1));
    return { text: `Open To-Dos (${tasks.length})`, blocks, signature };
}

async function findExistingPinnedBoard(channel) {
    try {
        const pins = await web.pins.list({ channel });
        for (const item of pins.items || []) {
            const msg = item?.message;
            if (msg?.ts && (String(msg.text || '').startsWith('Open To-Dos (') || String(msg.blocks?.[0]?.text?.text || '').includes('Open To-Dos ('))) {
                return msg.ts;
            }
        }
    } catch (e) {
        console.warn('[Slack HQ] pins.list skipped:', e.data?.error || e.message);
    }
    return null;
}

/**
 * MANUAL-ONLY. The pinned "Open To-Dos" wall is retired from #justin-hq — calm 1-card gap nudges
 * (postGapNudgeCard) replace it. Every automatic caller is a no-op; pass { manual: true } to run it
 * deliberately (e.g. from a one-off script).
 */
async function syncPinnedTodoBoard({ force = false, manual = false } = {}) {
    if (!manual) return false;
    if (!web || !supabase) return false;
    if (boardSyncRunning) {
        boardSyncQueued = true;
        return false;
    }
    boardSyncRunning = true;
    try {
        const channel = await getHqChannelId();
        if (!channel) return false;
        const { text, blocks, signature } = await buildPinnedBoardPayload();
        if (!force && signature === lastBoardSignature) return true;

        const saved = readBoardState();
        let ts = saved.channelId === channel && saved.ts ? saved.ts : null;
        if (!ts) {
            ts = await findExistingPinnedBoard(channel);
            if (ts) writeBoardState({ channelId: channel, ts });
        }

        if (ts) {
            try {
                await web.chat.update({ channel, ts, text, blocks });
                lastBoardSignature = signature;
                return true;
            } catch (e) {
                if (e.data?.error !== 'message_not_found') {
                    console.warn('[Slack HQ] Pinned board update failed:', e.data?.error || e.message);
                    return false;
                }
                ts = null;
            }
        }

        const postRes = await postToHq({ channel, text, blocks });
        if (postRes?.ts) {
            writeBoardState({ channelId: channel, ts: postRes.ts });
            try {
                await web.pins.add({ channel, timestamp: postRes.ts });
            } catch (pinErr) {
                if (pinErr.data?.error !== 'already_pinned') {
                    console.warn('[Slack HQ] pins.add failed:', pinErr.data?.error || pinErr.message);
                }
            }
            lastBoardSignature = signature;
            return true;
        }
        return false;
    } catch (e) {
        console.error('[Slack HQ] Pinned board sync failed:', e.data?.error || e.message);
        return false;
    } finally {
        boardSyncRunning = false;
        if (boardSyncQueued) {
            boardSyncQueued = false;
            setTimeout(() => syncPinnedTodoBoard({ force, manual }), 250);
        }
    }
}

function scheduleHomeRefresh(delayMs = 3000) {
    if (homeDebounceTimer) clearTimeout(homeDebounceTimer);
    homeDebounceTimer = setTimeout(() => {
        homeDebounceTimer = null;
        publishHomeTab();
        lazy.trelloSync().syncTrelloBoard().catch((e) => console.warn('[Slack HQ] Trello sync failed:', e.message || e));
        // Pinned To-Do board auto-sync intentionally disabled (no more 42-task wall in #justin-hq).
    }, delayMs);
}

// ---------------------------------------------------------------------------
// Calendar gap nudges (one calm card at a time; snooze state lives in state.json → gapNudges)
// ---------------------------------------------------------------------------
const STATE_FILE = path.join(__dirname, 'state.json');
const DEFAULT_TRELLO_BOARD_URL = 'https://trello.com/b/RYikLjpL/justin-hq-daily-flow';
const GAP_NUDGE_ACTIONS_BLOCK_ID = 'hq_gap_nudge_actions';

/** Re-read state.json right before writing and only touch gapNudges.snoozedUntil, so other writers aren't clobbered. */
function persistGapNudgeSnooze(taskId, untilMs) {
    let onDisk = {};
    try {
        if (fs.existsSync(STATE_FILE)) onDisk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {
        onDisk = {};
    }
    const gap = onDisk.gapNudges && typeof onDisk.gapNudges === 'object' ? onDisk.gapNudges : {};
    const now = Date.now();
    const snoozed = {};
    for (const [id, until] of Object.entries(gap.snoozedUntil || {})) {
        if (Number(until) > now) snoozed[id] = Number(until); // prune expired snoozes
    }
    snoozed[String(taskId)] = untilMs;
    onDisk.gapNudges = { ...gap, snoozedUntil: snoozed };
    fs.writeFileSync(STATE_FILE, JSON.stringify(onDisk, null, 2));
}

async function handleSnoozeGapNudge(body, action) {
    let parsed = {};
    try {
        parsed = JSON.parse(action.value || '{}');
    } catch (e) {
        parsed = { taskId: action.value };
    }
    const taskId = parsed.taskId ? String(parsed.taskId) : '';
    const daysNum = Number(parsed.days);
    const days = Number.isFinite(daysNum) && daysNum > 0 ? daysNum : 2;
    if (!taskId) return;
    persistGapNudgeSnooze(taskId, Date.now() + days * 86400000);
    await updateMessageStatus(body, { removeBlockIds: [GAP_NUDGE_ACTIONS_BLOCK_ID], statusText: 'Snoozed for ' + days + ' days' });
}

function formatEtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(d);
}

function cleanNudgeTitle(title) {
    return String(title || '')
        .replace(/\[⏱\s*\d+m\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Post ONE calm Block Kit card to #justin-hq suggesting a single task for the current free window. */
async function postGapNudgeCard({ task, freeMinutes, nextEventTitle, nextEventStartIso, ageDays, trelloBoardUrl, pendingApprovals = 0 } = {}) {
    if (!web) throw new Error('Slack HQ not started');
    if (!task || !task.id) throw new Error('postGapNudgeCard requires a task with an id');

    const isCall = classifyTaskArea(task).id === 'calls';
    const header = isCall
        ? '📞 *10-Min Pocket — ' + freeMinutes + ' min free*'
        : '🎯 *Next Up — ' + freeMinutes + ' min free*';

    const title = cleanNudgeTitle(task.title) || 'Untitled task';
    const age = Number(ageDays) >= 1 ? `  _${Math.floor(Number(ageDays))}d old_` : '';

    const contextParts = [];
    if (nextEventTitle) {
        const at = nextEventStartIso ? formatEtTime(nextEventStartIso) : '';
        contextParts.push(`Next: ${escapeMrkdwn(clip(nextEventTitle, 120))}${at ? ` at ${at} ET` : ''}`);
    } else {
        contextParts.push('Clear until 5:30 PM ET');
    }
    if (Number(pendingApprovals) > 0) {
        // Personal approvals live on Trello — mention them once here instead of posting separate HQ cards.
        contextParts.push(`📥 ${Number(pendingApprovals)} waiting in Trello → Needs Approval (1-Tap)`);
    }

    const blocks = [
        mrkdwnSection(header),
        mrkdwnSection(`*${escapeMrkdwn(clip(title, 280))}*${age}`),
        contextBlock(contextParts.join('  ·  ')),
        {
            type: 'actions',
            block_id: GAP_NUDGE_ACTIONS_BLOCK_ID,
            elements: [
                button('✓ Done', 'hq_complete_task', task.id, 'primary'),
                button('Snooze 2 Days', 'hq_snooze_nudge', JSON.stringify({ taskId: task.id, days: 2 })),
                {
                    type: 'button',
                    text: plain('Open Trello Board', 75),
                    action_id: 'hq_open_trello_board',
                    url: trelloBoardUrl || DEFAULT_TRELLO_BOARD_URL,
                },
            ],
        },
    ];

    const text = `${isCall ? '📞 10-Min Pocket' : '🎯 Next Up'} — ${freeMinutes} min free: ${title}`;
    return postToHq({ text: clip(text, 3900), blocks });
}

function buildAddTaskModal(prefillTitle = '') {
    const titleElement = { type: 'plain_text_input', action_id: 'value', max_length: 250, placeholder: plain('e.g. Call Matt about the Columbia schedule') };
    if (prefillTitle) titleElement.initial_value = clip(prefillTitle, 250);
    return {
        type: 'modal',
        callback_id: 'hq_add_task_modal',
        title: plain('Add Task', 24),
        submit: plain('Add', 24),
        close: plain('Cancel', 24),
        blocks: [
            { type: 'input', block_id: 'title', label: plain('Title'), element: titleElement },
            {
                type: 'input',
                block_id: 'area',
                optional: true,
                label: plain('Work Area'),
                hint: plain('Leave blank to auto-detect from the title.'),
                element: {
                    type: 'static_select',
                    action_id: 'value',
                    placeholder: plain('Auto-detect'),
                    options: WORK_AREAS.map((a) => ({ text: plain(`${getAreaEmoji(a.id)} ${a.name}`, 75), value: a.id })),
                },
            },
        ],
    };
}

/** Replace a clicked ✓ Done row in a chat message with a completed line. */
function markTaskRowDone(blocks, taskId) {
    return (blocks || []).map((b) => {
        if (b?.accessory?.action_id === 'hq_complete_task' && b.accessory.value === taskId) {
            const text = String(b.text?.text || '').replace(/^•\s*/, '');
            return mrkdwnSection(`✅ ~${text}~`);
        }
        return b;
    });
}

// ---------------------------------------------------------------------------
// Messaging helpers
// ---------------------------------------------------------------------------
async function postToHq(payload) {
    const channel = payload.channel || (await getHqChannelId());
    if (!channel) throw new Error('No HQ channel available');
    return web.chat.postMessage({ unfurl_links: false, unfurl_media: false, ...payload, channel });
}

async function reply(channel, threadTs, text, blocks) {
    return web.chat.postMessage({
        channel,
        text: clip(text, 3900),
        ...(blocks ? { blocks } : {}),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
    });
}

/** Update a message: drop the given action block ids, append a status context line. */
async function updateMessageStatus(body, { removeBlockIds = ['hq_job_actions'], statusText, replaceBlocks }) {
    const channel = body.channel?.id || body.container?.channel_id;
    const ts = body.message?.ts || body.container?.message_ts;
    if (!channel || !ts) return;
    let blocks = replaceBlocks || (body.message?.blocks || []).filter((b) => !removeBlockIds.includes(b.block_id));
    blocks = blocks.filter((b) => b.block_id !== 'hq_status');
    if (statusText) blocks.push({ ...contextBlock(statusText), block_id: 'hq_status' });
    try {
        await web.chat.update({
            channel,
            ts,
            text: clip(statusText || body.message?.text || 'Updated', 3900),
            blocks: blocks.slice(0, 50),
        });
    } catch (e) {
        console.warn('[Slack HQ] chat.update failed:', e.data?.error || e.message);
    }
}

async function postTaskList(channel, threadTs) {
    const tasks = await fetchPendingTasks();
    if (tasks.length === 0) {
        await reply(channel, threadTs, '🎉 No open tasks.');
        return;
    }
    const header = mrkdwnSection(`*📋 Open tasks (${tasks.length})*`);
    const blocks = [header, ...buildTaskGroupBlocks(tasks, MESSAGE_BLOCK_LIMIT - 1)];
    await reply(channel, threadTs, `Open tasks (${tasks.length})`, blocks);
}

// ---------------------------------------------------------------------------
// B. Needs You → HQ channel
// ---------------------------------------------------------------------------
function draftDetails(job) {
    const p = job.output_payload || {};
    if (PUBLISH_JOB_TYPES.has(job.job_type)) {
        return {
            kind: job.job_type === 'blog_post' ? 'blog' : 'social',
            recipient: job.job_type === 'blog_post' ? `843fc.org/blog/${p.slug || ''}` : 'RobinReach (all profiles)',
            subject: String(p.title || job.title || '').trim(),
            text: String(p.excerpt || '').trim(),
            socialPosts: Array.isArray(p.robinReachPosts) ? p.robinReachPosts : [],
        };
    }
    if (job.job_type === 'rerun_coworker') {
        const parsed = lazy.rerun().parseRerunEmailDraft(job);
        if (parsed.isEmail) {
            return { kind: 'email', recipient: parsed.to, subject: parsed.subject, text: parsed.body };
        }
    }
    if (EMAIL_JOB_TYPES.has(job.job_type) || p.isEmail) {
        return {
            kind: 'email',
            recipient: String(p.to || p.recipientEmail || p.recipientName || '').trim(),
            subject: String(p.subject || job.title || '').trim(),
            text: String(p.body || job.output_markdown || '').trim(),
        };
    }
    return {
        kind: 'slack',
        recipient: String(p.recipientName || p.slackHandle || p.recipientQuery || '').trim(),
        subject: '',
        text: String(p.messageText || job.prompt || '').trim(),
    };
}

function buildDraftCardBlocks(job, { note } = {}) {
    const p = job.output_payload || {};
    const d = draftDetails(job);
    const quoted = escapeMrkdwn(d.text || '(empty draft)')
        .split('\n')
        .map((l) => `>${l}`)
        .join('\n');
    const lines = [
        `*${escapeMrkdwn(job.title || (d.kind === 'email' ? 'Email draft' : 'Slack draft'))}*`,
        `*To:* ${escapeMrkdwn(d.recipient || '_(no recipient yet)_')}`,
    ];
    if (d.kind === 'email' && d.subject) lines.push(`*Subject:* ${escapeMrkdwn(d.subject)}`);
    const blocks = [
        { type: 'header', text: plain(d.kind === 'email' ? '📧 Needs You — Email draft' : '💬 Needs You — Slack draft') },
        mrkdwnSection(lines.join('\n')),
        ...splitIntoChunks(quoted, SECTION_TEXT_LIMIT).slice(0, 6).map((c) => mrkdwnSection(c)),
    ];
    if (d.kind === 'slack' && p.resolveError) {
        blocks.push(contextBlock(`⚠️ Recipient not resolved (${escapeMrkdwn(p.resolveError)}) — edit in the webapp before approving.`));
    }
    blocks.push({
        type: 'actions',
        block_id: 'hq_job_actions',
        elements: [
            button('✓ Approve & Send', 'hq_approve_job', job.id, 'primary'),
            button('✏️ Edit', 'hq_edit_job', job.id),
            button('Skip', 'hq_skip_job', job.id),
        ],
    });
    if (note) blocks.push({ ...contextBlock(note), block_id: 'hq_status' });
    return blocks;
}

function buildBlogPostCardBlocks(job, { note } = {}) {
    const p = job.output_payload || {};
    const isSocial = job.job_type === 'social_schedule';
    const posts = (Array.isArray(p.robinReachPosts) ? p.robinReachPosts : []).filter((x) => x && x.content);
    const blocks = [
        {
            type: 'header',
            text: plain(isSocial ? '🎬 Needs You — 843FC Viral Reels Schedule' : '📝 Needs You — Blog Post + Incremental RobinReach'),
        },
    ];
    const lines = [`*Title:* ${escapeMrkdwn(p.title || job.title || '(untitled)')}`];
    if (!isSocial) lines.push(`*Path / Tag:* /blog/${escapeMrkdwn(p.slug || '(no slug)')} · ${escapeMrkdwn(p.tag || '843 FC')}`);
    if (p.excerpt) lines.push(`*Excerpt:* ${escapeMrkdwn(p.excerpt)}`);
    if (p.hostingerPublishedUrl) lines.push(`*Live:* ${escapeMrkdwn(p.hostingerPublishedUrl)}`);
    blocks.push(mrkdwnSection(lines.join('\n')));

    if (!isSocial) {
        const body = String(p.contentMarkdown || '').trim() || String(p.contentHtml || '').replace(/<[^>]+>/g, ' ');
        const preview = clip(body.replace(/\s+/g, ' ').trim(), 700);
        if (preview) blocks.push(mrkdwnSection(`*Article preview:*\n>${escapeMrkdwn(preview)}`));
    }

    if (posts.length) {
        const done = new Set(Array.isArray(p.robinReachScheduledIndexes) ? p.robinReachScheduledIndexes : []);
        const items = posts.slice(0, 10).map(
            (x, i) =>
                `${i + 1}. *${escapeMrkdwn(x.slotLabel || `Share ${i + 1}`)}*${done.has(i) ? ' ✅ _scheduled_' : ''}\n>${escapeMrkdwn(
                    clip(String(x.content).replace(/\s+/g, ' ').trim(), 220)
                )}`
        );
        blocks.push(
            mrkdwnSection(
                `*RobinReach — ${posts.length} spaced post${posts.length === 1 ? '' : 's'} (09:30 / 17:30 ET, ≥20h apart):*\n${items.join('\n')}`
            )
        );
    }
    const warn = p.lastExecutionError || (Array.isArray(p.policyWarnings) && p.policyWarnings.length ? `Policy check flagged: ${p.policyWarnings.join(', ')}` : '');
    if (warn) blocks.push(contextBlock(`⚠️ ${escapeMrkdwn(warn)}`));

    blocks.push({
        type: 'actions',
        block_id: 'hq_job_actions',
        elements: [
            button(isSocial ? '✓ Schedule Incremental Reels' : '✓ Publish & Schedule RobinReach', 'hq_approve_job', job.id, 'primary'),
            button('✏️ Edit Excerpt / Social', 'hq_edit_job', job.id),
            button('Skip', 'hq_skip_job', job.id),
        ],
    });
    if (note) blocks.push({ ...contextBlock(note), block_id: 'hq_status' });
    return blocks.slice(0, MESSAGE_BLOCK_LIMIT);
}

/** Card blocks for any draft-style job (used on first post and on re-render after a Slack edit). */
function buildEditableCardBlocks(job, opts = {}) {
    return PUBLISH_JOB_TYPES.has(job.job_type) ? buildBlogPostCardBlocks(job, opts) : buildDraftCardBlocks(job, opts);
}

function buildBriefCardBlocks(job) {
    const p = job.output_payload || {};
    const isTraining = job.job_type === 'training_brief';
    const isLiturgy = job.job_type === 'liturgy_brief';
    const isFridayAdmin = job.job_type === 'friday_admin_brief';
    const isFridayLscmi = job.job_type === 'friday_lscmi_brief';
    const isDailyChangelog = job.job_type === 'daily_changelog';
    let markdown = String(job.output_markdown || p.briefMarkdown || '').trim();
    if (isLiturgy) {
        markdown = normalizeCouncilMarkdown(markdown);
    }
    if (isTraining) {
        try {
            markdown = lazy.trainingBrief().stripScores(markdown);
        } catch {
            /* keep as-is */
        }
    }
    const headerText = isLiturgy
        ? `🌅 ${job.title || 'Start Your Day Well'}`
        : isFridayAdmin
          ? `📬 ${job.title || 'Friday Admin Inbox Sweep'}`
          : isFridayLscmi
            ? `📋 ${job.title || 'Weekly LS/CMI & Scoring Feedback Report'}`
            : isDailyChangelog
              ? `🤖 ${job.title || 'K2 Daily Digest'}`
              : `${isTraining ? '🎓' : '🗓️'} ${job.title || (isTraining ? 'Training Brief' : 'L10 Brief')}`;
    const blocks = [{ type: 'header', text: plain(clip(headerText, 150)) }];
    if (isLiturgy) {
        blocks.push(mrkdwnSection(`<@${JUSTIN_USER_ID}> _Good morning — pause 60 seconds to start your day well._`));
    }
    if (isDailyChangelog) {
        blocks.push(mrkdwnSection(`<@${JUSTIN_USER_ID}> _Quick overview of today's important changes and items needing your attention._`));
    }
    const chunks = splitIntoChunks(markdownToMrkdwn(markdown) || '_(empty brief)_', SECTION_TEXT_LIMIT);
    const checkins = (Array.isArray(p.proposedSlackCheckins) ? p.proposedSlackCheckins : [])
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => c && c.recipientName && c.messageText)
        .slice(0, MAX_STAGE_BUTTONS);
    const checkinBlocks = Math.ceil(checkins.length / 5);
    // header + sections + overflow note + actions + checkin rows + context ≤ MESSAGE_BLOCK_LIMIT
    const maxSections = Math.min(MAX_BRIEF_SECTIONS, MESSAGE_BLOCK_LIMIT - blocks.length - 1 - 1 - checkinBlocks - 1);
    for (const chunk of chunks.slice(0, maxSections)) blocks.push(mrkdwnSection(chunk));
    if (chunks.length > maxSections) blocks.push(contextBlock('✂️ Brief truncated here — full brief is in the webapp (AI CEO → Needs You).'));

    blocks.push({
        type: 'actions',
        block_id: 'hq_job_actions',
        elements: [button(isLiturgy ? '✓ Started My Day Well' : '✓ Mark Reviewed', 'hq_approve_job', job.id, 'primary')],
    });
    for (let i = 0; i < checkins.length; i += 5) {
        blocks.push({
            type: 'actions',
            block_id: `hq_brief_checkins_${i / 5}`,
            elements: checkins.slice(i, i + 5).map(({ c, idx }) =>
                button(`💬 Stage Slack to ${clip(c.recipientName, 40)}`, 'hq_stage_brief_slack', JSON.stringify({ jobId: job.id, idx }))
            ),
        });
    }
    blocks.push(
        contextBlock(
            isLiturgy
                ? '🪑 Reply in this thread before any meeting or hard conversation today to confer with your Council of Elders (or ask for the full reading).'
                : isFridayAdmin
                  ? 'Reply in this thread to draft a reply or create a follow-up task.'
                  : isFridayLscmi
                    ? 'Reply in this thread to ask about any participant\'s LS/CMI domain scores or Center Director feedback.'
                    : isDailyChangelog
                      ? '💬 Reply in this thread to ask K2 about any chat, commit, open loop, or pending 1-tap approval (or type "k2 update" anytime).'
                      : 'Reply in this thread to ask for [MM:SS] transcript examples or details.'
        )
    );
    return blocks.slice(0, MESSAGE_BLOCK_LIMIT);
}

function buildLetterlyProposalsBlocks(job, { note } = {}) {
    const p = job.output_payload || {};
    const recordingTitle = String(p.recordingTitle || job.title || `Letterly #${p.letterlyNoteId || ''}`);
    const items = (Array.isArray(p.proposedTasks) ? p.proposedTasks : []).filter((t) => t && t.id && t.title);
    const blocks = [mrkdwnSection('*🎙️ Suggested To-Dos from Letterly — ' + escapeMrkdwn(recordingTitle) + '*')];
    for (const item of items.slice(0, LETTERLY_PROPOSALS_MAX_ITEMS)) {
        if (item.status === 'added') {
            blocks.push(mrkdwnSection('✅ *Added:* ' + escapeMrkdwn(item.title)));
        } else if (item.status === 'skipped') {
            blocks.push(mrkdwnSection('⏭️ ~Skipped: ' + escapeMrkdwn(item.title) + '~'));
        } else if (item.status === 'pending') {
            const area = classifyTaskArea({ title: item.title, description: item.verbatimQuote || '', source: 'letterly' });
            blocks.push(
                mrkdwnSection(
                    '*• ' + escapeMrkdwn(item.title) + '*  _(' + getAreaEmoji(area.id) + ' ' + escapeMrkdwn(area.name) + ')_\n> _"' +
                        escapeMrkdwn(clip(item.verbatimQuote, 350)) + '"_'
                )
            );
            blocks.push({
                type: 'actions',
                block_id: 'hq_lt_item_' + item.id,
                elements: [
                    button('✓ Add', 'hq_letterly_task_add', JSON.stringify({ jobId: job.id, id: item.id }), 'primary'),
                    button('Skip', 'hq_letterly_task_skip', JSON.stringify({ jobId: job.id, id: item.id })),
                ],
            });
        }
    }
    if (items.length > LETTERLY_PROPOSALS_MAX_ITEMS) {
        const hidden = items.length - LETTERLY_PROPOSALS_MAX_ITEMS;
        blocks.push(contextBlock(`…plus ${hidden} more suggestion${hidden === 1 ? '' : 's'} — see AI CEO → Needs You in the webapp.`));
    }
    const pendingCount = items.filter((t) => t.status === 'pending').length;
    if (pendingCount >= 2) {
        blocks.push({
            type: 'actions',
            block_id: 'hq_lt_bulk',
            elements: [
                button('✓ Add All Remaining', 'hq_letterly_task_add_all', job.id, 'primary'),
                button('Skip All Remaining', 'hq_letterly_task_skip_all', job.id),
            ],
        });
    }
    if (note) blocks.push({ ...contextBlock(note), block_id: 'hq_status' });
    return blocks.slice(0, MESSAGE_BLOCK_LIMIT);
}

function buildRerunDeliverableBlocks(job) {
    const blocks = [{ type: 'header', text: plain('🤖 ' + clip(job.title || 'Rerun Coworker Deliverable', 145)) }];
    const chunks = splitIntoChunks(markdownToMrkdwn(job.output_markdown || '') || '_(empty deliverable)_', SECTION_TEXT_LIMIT);
    // header + sections + overflow note + actions ≤ MESSAGE_BLOCK_LIMIT
    const maxSections = MESSAGE_BLOCK_LIMIT - blocks.length - 1 - 1;
    for (const chunk of chunks.slice(0, maxSections)) blocks.push(mrkdwnSection(chunk));
    if (chunks.length > maxSections) blocks.push(contextBlock('✂️ Deliverable truncated here — full text is in the webapp (AI CEO → Needs You).'));
    blocks.push({
        type: 'actions',
        block_id: 'hq_job_actions',
        elements: [
            button('✓ Save & Add to Trello', 'hq_rerun_add_trello', job.id, 'primary'),
            button('✓ Mark Reviewed', 'hq_approve_job', job.id),
            button('Skip', 'hq_skip_job', job.id),
        ],
    });
    return blocks.slice(0, MESSAGE_BLOCK_LIMIT);
}

async function postJobCard(job, channel) {
    const isBrief = BRIEF_JOB_TYPES.includes(job.job_type);
    const isLetterly = job.job_type === LETTERLY_PROPOSALS_JOB_TYPE;
    const isRerun = job.job_type === 'rerun_coworker';
    const blocks = isLetterly
        ? buildLetterlyProposalsBlocks(job)
        : isBrief
          ? buildBriefCardBlocks(job)
          : isRerun && !lazy.rerun().parseRerunEmailDraft(job).isEmail
            ? buildRerunDeliverableBlocks(job)
            : buildEditableCardBlocks(job);
    const text = isLetterly
        ? `Suggested To-Dos from Letterly — ${job.output_payload?.recordingTitle || job.title || ''}`
        : job.job_type === 'liturgy_brief'
        ? `<@${JUSTIN_USER_ID}> 🌅 ${job.title || 'Start Your Day Well'}`
        : job.job_type === 'daily_changelog'
        ? `<@${JUSTIN_USER_ID}> 🤖 ${job.title || 'K2 Daily Digest'}`
        : isBrief
        ? `${job.title || 'Brief'} — ready for review`
        : job.job_type === 'blog_post'
        ? `Needs You: publish blog post — ${job.output_payload?.title || job.title || ''}`
        : job.job_type === 'social_schedule'
        ? `Needs You: schedule reels — ${job.title || ''}`
        : `Needs You: ${job.title || 'draft'}`;
    const postRes = await web.chat.postMessage({ channel, text: clip(text, 3900), blocks, unfurl_links: false, unfurl_media: false });

    // Re-read before writing so concurrent webapp edits to output_payload are preserved.
    const { data: latest } = await supabase.from('agent_jobs').select('output_payload').eq('id', job.id).maybeSingle();
    const payload = latest?.output_payload || job.output_payload || {};
    const { error } = await supabase
        .from('agent_jobs')
        .update({ output_payload: { ...payload, slackHqChannelId: channel, slackHqMessageTs: postRes.ts } })
        .eq('id', job.id);
    if (error) console.error(`[Slack HQ] Posted job ${job.id} but failed to store slackHqMessageTs:`, error.message);
    return postRes.ts;
}

function personalApprovalsOnTrello() {
    try {
        return lazy.trelloSync().isTrelloApprovalSyncConfigured();
    } catch {
        return false;
    }
}

let trelloApprovalTimer = null;
/** Debounced push of new personal approvals to Trello (the 1-minute fast sync is the safety net). */
function scheduleTrelloApprovalSync(delayMs = 2000) {
    if (!personalApprovalsOnTrello()) return;
    if (trelloApprovalTimer) clearTimeout(trelloApprovalTimer);
    trelloApprovalTimer = setTimeout(() => {
        trelloApprovalTimer = null;
        lazy
            .trelloSync()
            .syncNeedsApprovalToTrello()
            .catch((e) => console.warn('[Slack HQ] Trello approval sync failed:', e.message || e));
    }, delayMs);
    if (trelloApprovalTimer.unref) trelloApprovalTimer.unref();
}

async function syncNeedsYouToSlackHq() {
    if (!web || !supabase) return 0;
    if (sweepRunning) {
        sweepQueued = true;
        return 0;
    }
    sweepRunning = true;
    let posted = 0;
    try {
        const channel = await getHqChannelId();
        if (!channel) return 0;
        const sinceIso = new Date(Date.now() - NEEDS_YOU_LOOKBACK_MS).toISOString();
        // #justin-hq is scoped to Morning Liturgy + Classroom/Program Evals (+ the Center Ops Roll-Up). Personal
        // approvals (Gmail/Slack/blog/Letterly/Rerun/…) live on Trello "Needs Approval (1-Tap)" instead. Only if
        // Trello isn't configured do we fall back to posting them here, so nothing is ever silently dropped.
        // Daily Liturgy is delivered as a Trello card in "Today" when Trello is configured, so it skips #justin-hq.
        const hqJobTypes = personalApprovalsOnTrello()
            ? BRIEF_JOB_TYPES.filter((t) => t !== 'liturgy_brief')
            : [...DRAFT_JOB_TYPES, ...BRIEF_JOB_TYPES, LETTERLY_PROPOSALS_JOB_TYPE, 'rerun_coworker', 'blog_post', 'social_schedule'];
        const { data, error } = await supabase
            .from('agent_jobs')
            .select('id, job_type, title, prompt, status, output_markdown, output_payload, created_at')
            .eq('status', 'needs_approval')
            .in('job_type', hqJobTypes)
            .gte('created_at', sinceIso)
            .is('output_payload->>slackHqMessageTs', null)
            .order('created_at', { ascending: true })
            .limit(NEEDS_YOU_MAX_PER_SWEEP);
        if (error) {
            console.warn('[Slack HQ] Needs You query failed:', error.message);
            return 0;
        }
        for (const job of data || []) {
            if (job.output_payload?.slackHqMessageTs || postingJobIds.has(job.id)) continue;
            postingJobIds.add(job.id);
            try {
                await postJobCard(job, channel);
                posted++;
            } catch (e) {
                console.error(`[Slack HQ] Failed to post job ${job.id}:`, e.data?.error || e.message);
            } finally {
                postingJobIds.delete(job.id);
            }
        }
        if (posted > 0) console.log(`[Slack HQ] Posted ${posted} Needs You card(s) to HQ.`);
    } catch (e) {
        console.error('[Slack HQ] Needs You sweep error:', e.message || e);
    } finally {
        sweepRunning = false;
        if (sweepQueued) {
            sweepQueued = false;
            setTimeout(() => syncNeedsYouToSlackHq(), 500);
        }
    }
    return posted;
}

/**
 * Reviewer decision from a Slack HQ button. Routed through the Approval Queue gate (atomic needs_approval → approved /
 * rejected, payload-hash stamp, supervision log). Only Justin's Slack user may decide; anyone else is refused + logged.
 */
async function transitionJob(jobId, nextStatus, body = null) {
    const approvalQueue = require('./approval-queue');
    const userId = body?.user?.id || null;
    const decider = { source: 'slack_hq', identity: userId };
    if (body && !isJustin(userId)) {
        approvalQueue.audit('decision_refused', { id: jobId }, { decision: nextStatus, decider, reason: 'Slack user is not the authorized reviewer' });
        return { ok: false, status: 'unauthorized reviewer' };
    }
    const res =
        nextStatus === 'approved'
            ? await approvalQueue.approveJob(supabase, jobId, decider)
            : await approvalQueue.rejectJob(supabase, jobId, decider);
    return res;
}

async function handleApproveJob(body, action) {
    const jobId = action.value;
    const res = await transitionJob(jobId, 'approved', body);
    if (!res.ok) {
        await updateMessageStatus(body, { statusText: `ℹ️ Already handled in the webapp (status: ${res.status}).` });
        return;
    }
    const isBrief = BRIEF_JOB_TYPES.includes(res.job.job_type);
    const isRerunDeliverable =
        res.job.job_type === 'rerun_coworker' && !lazy.rerun().parseRerunEmailDraft(res.job).isEmail;
    await updateMessageStatus(body, {
        statusText: isRerunDeliverable
            ? '✅ Marked reviewed & saved to Notes.'
            : isBrief
              ? '✅ Marked reviewed.'
              : res.job.job_type === 'blog_post'
                ? '✅ Approved — publishing to 843fc.org & scheduling RobinReach posts...'
                : res.job.job_type === 'social_schedule'
                  ? '✅ Approved — scheduling incremental reels on RobinReach...'
                  : '✅ Approved — sending now...',
    });
}

async function handleRerunAddTrello(body, action) {
    const jobId = action.value;
    const res = await transitionJob(jobId, 'approved', body);
    if (!res.ok) {
        await updateMessageStatus(body, { statusText: `ℹ️ Already handled in the webapp (status: ${res.status}).` });
        return;
    }
    try {
        await createTask({
            title: res.job.title || 'Rerun Deliverable',
            description: clip(String(res.job.output_markdown || ''), 3500),
        });
    } catch (e) {
        console.error('[Slack HQ] Rerun → Trello task create failed:', e.message || e);
        await updateMessageStatus(body, { statusText: `⚠️ Saved to Notes, but adding the Trello task failed: ${escapeMrkdwn(e.message || String(e))}` });
        return;
    }
    scheduleHomeRefresh(0);
    await updateMessageStatus(body, { statusText: '✅ Saved to Notes & added to Trello Inbox.' });
}

async function handleSkipJob(body, action) {
    const res = await transitionJob(action.value, 'rejected', body);
    await updateMessageStatus(body, {
        statusText: res.ok ? '⏭️ Skipped' : `ℹ️ Already handled in the webapp (status: ${res.status}).`,
    });
}

async function handleOpenEditJob(body, action) {
    const jobId = action.value;
    const { data: job, error } = await supabase
        .from('agent_jobs')
        .select('id, job_type, title, prompt, status, output_markdown, output_payload')
        .eq('id', jobId)
        .maybeSingle();
    if (error || !job) {
        await updateMessageStatus(body, { statusText: '⚠️ Could not load this draft.' });
        return;
    }
    if (job.status !== 'needs_approval') {
        await updateMessageStatus(body, { statusText: `ℹ️ Already handled in the webapp (status: ${job.status}).` });
        return;
    }
    const d = draftDetails(job);
    if (d.kind === 'blog' || d.kind === 'social') {
        await web.views.open({ trigger_id: body.trigger_id, view: buildPublishEditModal(job, d, body) });
        return;
    }
    if (d.text.length > 3000) {
        await updateMessageStatus(body, {
            removeBlockIds: [],
            statusText: '✏️ This draft is longer than Slack allows in a text box (3,000 chars) — edit it in the webapp.',
        });
        return;
    }
    const blocks = [];
    if (d.kind === 'email') {
        blocks.push({
            type: 'input',
            block_id: 'subject',
            label: plain('Subject'),
            element: { type: 'plain_text_input', action_id: 'value', max_length: 250, ...(d.subject ? { initial_value: clip(d.subject, 250) } : {}) },
        });
    }
    blocks.push({
        type: 'input',
        block_id: 'text',
        label: plain(d.kind === 'email' ? 'Body' : 'Message'),
        element: { type: 'plain_text_input', action_id: 'value', multiline: true, max_length: 3000, ...(d.text ? { initial_value: d.text } : {}) },
    });
    await web.views.open({
        trigger_id: body.trigger_id,
        view: {
            type: 'modal',
            callback_id: 'hq_edit_job_modal',
            private_metadata: JSON.stringify({ jobId, channel: body.channel?.id || null, ts: body.message?.ts || null }),
            title: plain(d.kind === 'email' ? 'Edit Email' : 'Edit Slack Draft', 24),
            submit: plain('Save', 24),
            close: plain('Cancel', 24),
            blocks: [contextBlock(`*To:* ${escapeMrkdwn(d.recipient || '(no recipient)')}`), ...blocks],
        },
    });
}

function buildPublishEditModal(job, d, body) {
    const textInput = (blockId, label, value, { multiline = false, max = 3000, optional = false } = {}) => ({
        type: 'input',
        block_id: blockId,
        optional,
        label: plain(label),
        element: {
            type: 'plain_text_input',
            action_id: 'value',
            multiline,
            max_length: max,
            ...(value ? { initial_value: clip(value, max) } : {}),
        },
    });
    const blocks = [
        contextBlock(`*Publishes to:* ${escapeMrkdwn(d.recipient)} — nothing goes live until you tap Approve on the card.`),
        textInput('title', d.kind === 'blog' ? 'Blog title' : 'Schedule title', d.subject, { max: 200 }),
    ];
    if (d.kind === 'blog') blocks.push(textInput('excerpt', 'Excerpt', d.text, { multiline: true, max: 500, optional: true }));
    d.socialPosts.slice(0, MAX_SOCIAL_EDIT_POSTS).forEach((post, i) => {
        blocks.push(
            textInput(`social_${i}`, clip(`Social ${i + 1} — ${post.slotLabel || 'RobinReach post'}`, 150), String(post.content || ''), {
                multiline: true,
                max: 3000,
                optional: true,
            })
        );
    });
    if (d.socialPosts.length) blocks.push(contextBlock('Keep `{{BLOG_URL}}` where the article link should go. Clear a box to drop that post.'));
    return {
        type: 'modal',
        callback_id: 'hq_edit_job_modal',
        private_metadata: JSON.stringify({ jobId: job.id, channel: body.channel?.id || null, ts: body.message?.ts || null }),
        title: plain(d.kind === 'blog' ? 'Edit Blog Post' : 'Edit Reels Schedule', 24),
        submit: plain('Save', 24),
        close: plain('Cancel', 24),
        blocks,
    };
}

function applyPublishEdits(job, values) {
    const payload = { ...(job.output_payload || {}) };
    const patch = {};
    const title = String(values.title?.value?.value || '').trim();
    if (title) {
        payload.title = title;
        patch.title = title;
    }
    if (values.excerpt) payload.excerpt = String(values.excerpt.value?.value || '').trim();
    const posts = Array.isArray(payload.robinReachPosts) ? payload.robinReachPosts : [];
    if (posts.length) {
        const done = new Set(Array.isArray(payload.robinReachScheduledIndexes) ? payload.robinReachScheduledIndexes : []);
        const edited = [];
        const keptDone = [];
        posts.forEach((post, i) => {
            const field = values[`social_${i}`];
            const content = field ? String(field.value?.value || '').trim() : String(post?.content || '');
            if (!content) return; // cleared → drop
            if (done.has(i)) keptDone.push(edited.length);
            edited.push({ ...post, content });
        });
        payload.robinReachPosts = edited;
        if (payload.robinReachScheduledIndexes) payload.robinReachScheduledIndexes = keptDone;
    }
    return { payload, patch };
}

async function handleEditJobSubmission(view) {
    const meta = safeJsonParse(view.private_metadata, {}) || {};
    const values = view.state?.values || {};
    const text = String(values.text?.value?.value || '').trim();
    const subject = values.subject ? String(values.subject.value?.value || '').trim() : null;

    const { data: job } = await supabase
        .from('agent_jobs')
        .select('id, job_type, title, prompt, status, output_markdown, output_payload')
        .eq('id', meta.jobId)
        .maybeSingle();
    if (!job) return;
    const d = draftDetails(job);
    const payload = { ...(job.output_payload || {}) };
    const patch = { updated_at: new Date().toISOString() };
    const rerunEmail = job.job_type === 'rerun_coworker' ? lazy.rerun().parseRerunEmailDraft(job) : null;
    if (d.kind === 'blog' || d.kind === 'social') {
        const edits = applyPublishEdits(job, values);
        Object.assign(payload, edits.payload);
        Object.assign(patch, edits.patch);
    } else if (rerunEmail && rerunEmail.isEmail) {
        const newSubject = subject != null && subject ? subject : rerunEmail.subject;
        payload.to = rerunEmail.to;
        payload.subject = newSubject;
        payload.body = text;
        patch.output_markdown = '**To:** ' + rerunEmail.to + '\n**Subject:** ' + newSubject + '\n\n---\n\n' + text;
    } else if (d.kind === 'email') {
        payload.body = text;
        if (subject != null) payload.subject = subject;
    } else {
        payload.messageText = text;
        patch.output_markdown = `**Slack DM to:** ${payload.recipientName || '_(no recipient yet)_'}${
            payload.resolveError ? ' _(recipient not resolved — edit before approving)_' : ''
        }\n\n---\n\n${text}`;
    }
    patch.output_payload = payload;
    const { data: updated, error } = await supabase
        .from('agent_jobs')
        .update(patch)
        .eq('id', job.id)
        .eq('status', 'needs_approval')
        .select('id, job_type, title, prompt, status, output_markdown, output_payload');
    if (!meta.channel || !meta.ts) return;
    if (error || !updated || updated.length === 0) {
        await web.chat
            .postMessage({ channel: meta.channel, thread_ts: meta.ts, text: `⚠️ Edit not saved — ${error ? error.message : 'this draft was already handled in the webapp.'}` })
            .catch(() => {});
        return;
    }
    const fresh = updated[0];
    await web.chat
        .update({
            channel: meta.channel,
            ts: meta.ts,
            text: `Needs You: ${fresh.title || 'draft'} (edited)`,
            blocks: buildEditableCardBlocks(fresh, { note: `✏️ Edited ${formatEt(new Date().toISOString())} ET` }),
        })
        .catch((e) => console.warn('[Slack HQ] chat.update after edit failed:', e.data?.error || e.message));
}

/** Serialize per-job work so concurrent taps on the same Letterly card don't clobber each other's statuses. */
function withLetterlyJobLock(jobId, fn) {
    const prev = letterlyJobLocks.get(jobId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    letterlyJobLocks.set(jobId, next);
    next.finally(() => {
        if (letterlyJobLocks.get(jobId) === next) letterlyJobLocks.delete(jobId);
    }).catch(() => {});
    return next;
}

async function handleLetterlyTaskAction(body, action) {
    const isAdd = action.action_id === 'hq_letterly_task_add' || action.action_id === 'hq_letterly_task_add_all';
    const isAll = action.action_id === 'hq_letterly_task_add_all' || action.action_id === 'hq_letterly_task_skip_all';
    let jobId = null;
    let itemId = null;
    if (isAll) {
        jobId = String(action.value || '');
    } else {
        const v = safeJsonParse(action.value, {}) || {};
        jobId = String(v.jobId || '');
        itemId = String(v.id || '');
    }
    if (!jobId) return;

    await withLetterlyJobLock(jobId, async () => {
        const { data: job, error: loadErr } = await supabase
            .from('agent_jobs')
            .select('id, job_type, title, status, output_payload')
            .eq('id', jobId)
            .maybeSingle();
        if (loadErr || !job) {
            await updateMessageStatus(body, { removeBlockIds: [], statusText: '⚠️ Could not load these suggestions.' });
            return;
        }
        const channel = body.channel?.id || body.container?.channel_id || job.output_payload?.slackHqChannelId;
        const ts = body.message?.ts || body.container?.message_ts || job.output_payload?.slackHqMessageTs;
        const refreshCard = async (fresh, note) => {
            if (!channel || !ts) return;
            await web.chat
                .update({
                    channel,
                    ts,
                    text: clip(`Suggested To-Dos from Letterly — ${fresh.output_payload?.recordingTitle || fresh.title || ''}`, 3900),
                    blocks: buildLetterlyProposalsBlocks(fresh, { note }),
                })
                .catch((e) => console.warn('[Slack HQ] chat.update (Letterly) failed:', e.data?.error || e.message));
        };
        if (job.status !== 'needs_approval') {
            await refreshCard(job, `ℹ️ Already handled in the webapp (status: ${job.status}).`);
            return;
        }

        const payload = job.output_payload || {};
        const proposedTasks = (Array.isArray(payload.proposedTasks) ? payload.proposedTasks : []).map((t) => ({ ...t }));
        const targets = proposedTasks.filter((t) => t && t.status === 'pending' && (isAll || String(t.id) === itemId));
        if (targets.length === 0) {
            await refreshCard(job);
            return;
        }

        let addedCount = 0;
        let skippedCount = 0;
        const errors = [];
        for (const item of targets) {
            if (isAdd) {
                try {
                    const row = await createTask({
                        title: item.title,
                        description: `Source: Letterly Voice Note "${payload.recordingTitle || `Letterly #${payload.letterlyNoteId || ''}`}"${payload.recordedAtEt ? ` (${payload.recordedAtEt})` : ''} [Letterly #${payload.letterlyNoteId || ''}]\nYour Verbatim Words: "${String(item.verbatimQuote || '').trim()}"`,
                    });
                    item.status = 'added';
                    item.taskId = row.id;
                    addedCount++;
                } catch (e) {
                    errors.push(`"${item.title}": ${e.message || e}`);
                }
            } else {
                item.status = 'skipped';
                skippedCount++;
            }
        }

        const nowIso = new Date().toISOString();
        const remaining = proposedTasks.filter((t) => t && t.status === 'pending').length;
        const patch = { output_payload: { ...payload, proposedTasks }, updated_at: nowIso };
        if (remaining === 0) {
            patch.status = 'executed';
            patch.executed_at = nowIso;
            patch.execution_error = '';
            patch.execution_result = {
                action: 'letterly_todos_resolved_in_slack',
                addedCount: proposedTasks.filter((t) => t?.status === 'added').length,
                skippedCount: proposedTasks.filter((t) => t?.status === 'skipped').length,
            };
        }
        const { data: updated, error: updErr } = await supabase
            .from('agent_jobs')
            .update(patch)
            .eq('id', job.id)
            .eq('status', 'needs_approval')
            .select('id, job_type, title, status, output_payload');
        const fresh = updated && updated[0] ? updated[0] : { ...job, ...patch };
        let note = null;
        if (updErr || !updated || updated.length === 0) {
            note = `⚠️ Could not save card state${updErr ? ` (${updErr.message})` : ' — it was handled in the webapp meanwhile'}.`;
        } else if (errors.length) {
            note = `⚠️ Failed to add ${errors.length}: ${errors.join('; ')}`;
        } else if (remaining === 0) {
            note = '✅ All suggestions handled.';
        }
        await refreshCard(fresh, note);

        if (addedCount > 0) {
            scheduleHomeRefresh(0);
        }
        if (addedCount || skippedCount) {
            console.log(`[Slack HQ] Letterly job ${job.id}: +${addedCount} added, ${skippedCount} skipped, ${remaining} pending.`);
        }
    });
}

async function handleStageBriefSlack(body, action) {
    const { jobId, idx } = safeJsonParse(action.value, {}) || {};
    const { data: job } = await supabase.from('agent_jobs').select('id, title, output_payload').eq('id', jobId).maybeSingle();
    const payload = job?.output_payload || {};
    const checkins = Array.isArray(payload.proposedSlackCheckins) ? payload.proposedSlackCheckins : [];
    const checkin = checkins[Number(idx)];
    if (!job || !checkin || !checkin.recipientName || !checkin.messageText) {
        await updateMessageStatus(body, { removeBlockIds: [], statusText: '⚠️ That check-in draft no longer exists.' });
        return;
    }
    const name = String(checkin.recipientName).trim();

    // Idempotent per brief + recipient (same rule agent-worker uses when the brief is approved).
    const { data: prior } = await supabase
        .from('agent_jobs')
        .select('id')
        .eq('job_type', 'slack_message')
        .contains('output_payload', { sourceJobId: job.id, recipientQuery: name })
        .limit(1);
    let staged = prior && prior.length > 0;
    if (!staged) {
        const { stageSlackApprovalCard } = lazy.agentWorker();
        const cardId = await stageSlackApprovalCard({
            recipientQuery: name,
            messageText: checkin.messageText,
            title: `Slack ${name}: training check-in`,
            sourceJobId: job.id,
        });
        staged = Boolean(cardId);
    }
    if (staged) {
        const next = checkins.map((c, i) => (i === Number(idx) ? { ...c, selected: true, stagedViaSlackHq: true } : c));
        await supabase.from('agent_jobs').update({ output_payload: { ...payload, proposedSlackCheckins: next } }).eq('id', job.id);
    }

    // Drop the clicked button; keep everything else on the card.
    const blocks = (body.message?.blocks || [])
        .map((b) => {
            if (b.type !== 'actions' || !String(b.block_id || '').startsWith('hq_brief_checkins_')) return b;
            const elements = (b.elements || []).filter((el) => !(el.action_id === 'hq_stage_brief_slack' && el.value === action.value));
            return elements.length ? { ...b, elements } : null;
        })
        .filter(Boolean);
    await updateMessageStatus(body, {
        replaceBlocks: blocks,
        statusText: staged
            ? `✅ Staged Slack draft to ${escapeMrkdwn(name)} — it will appear here for approval.`
            : `⚠️ Could not stage Slack draft to ${escapeMrkdwn(name)}.`,
    });
    if (staged) setTimeout(() => syncNeedsYouToSlackHq(), 500);
}

// ---------------------------------------------------------------------------
// C. Thread replies on briefs → full-transcript Q&A
// ---------------------------------------------------------------------------
const QA_COLUMNS = {
    classroomHitlItems: {
        table: 'class_facilitation_evaluations',
        kind: 'Class facilitation',
        // Deliberately excludes every numeric score column (total_score, *_score, scores_json).
        columns: ['id', 'location', 'session_title', 'facilitator_name', 'class_date', 'created_at', 'class_headcount', 'summary_markdown', 'coaching_feedback', 'transcript_text'],
        person: (r) => r.facilitator_name,
        feedback: (r) => r.coaching_feedback,
        date: (r) => r.class_date || r.created_at,
    },
    cmHitlItems: {
        table: 'case_management_evaluations',
        kind: 'Case management',
        // Deliberately excludes every numeric score column (total_score, rubric columns, scores_json).
        columns: ['id', 'location', 'session_title', 'cm_name', 'session_type', 'created_at', 'summary_markdown', 'feedback', 'next_session_recommendations', 'transcript_text', 'program'],
        person: (r) => r.cm_name,
        feedback: (r) => r.feedback,
        date: (r) => r.created_at,
    },
};

function evalIdsFor(item) {
    const ids = Array.isArray(item?.evalIds) && item.evalIds.length ? item.evalIds : [item?.evalId];
    return ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
}

/** Narrow HITL items to those whose facilitator / CM / location / title is mentioned in the question. */
function pickRelevantItems(items, question) {
    const q = String(question || '').toLowerCase();
    const matches = items.filter(({ item }) => {
        const fields = [item.facilitator, item.caseManager, item.location, item.sessionTitle, item.participantName]
            .map((f) => String(f || '').toLowerCase())
            .filter(Boolean);
        return fields.some((f) => f.split(/[\s,/()-]+/).some((tok) => tok.length >= 3 && q.includes(tok)));
    });
    return (matches.length ? matches : items).slice(0, MAX_QA_ROWS);
}

const TURN90_SQLITE_DB_PATH = '/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/app_database.sqlite';

// Read-only, WAL-safe SQLite query (sqlite3 timeout=5.0). Table/column names are validated in JS before use;
// every value is a bound parameter.
const SQLITE_EVAL_QUERY_PY = `
import sys, json, sqlite3
a = json.loads(sys.argv[2])
con = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True, timeout=5.0)
con.row_factory = sqlite3.Row
where, params = [], []
if a.get('ids'):
    where.append('id IN (%s)' % ','.join('?' * len(a['ids']))); params += a['ids']
if a.get('location'):
    where.append('lower(location) = lower(?)'); params.append(a['location'])
if a.get('program'):
    where.append("lower(coalesce(program, '')) LIKE lower(?)"); params.append('%' + a['program'] + '%')
if a.get('since'):
    where.append('created_at >= ?'); params.append(a['since'])
sql = 'SELECT ' + ', '.join(a['columns']) + ' FROM ' + a['table']
if where:
    sql += ' WHERE ' + ' AND '.join(where)
sql += ' ORDER BY ' + a['order'] + ' LIMIT ?'
params.append(int(a['limit']))
rows = [dict(r) for r in con.execute(sql, params)]
con.close()
sys.stdout.write(json.dumps(rows, default=str))
`;

function assertSafeEvalSpec(spec) {
    if (!['class_facilitation_evaluations', 'case_management_evaluations'].includes(spec.table)) throw new Error('bad eval table');
    for (const c of spec.columns) {
        // Zero numeric scores: never select a score column, even by accident.
        if (!/^[a-z_]+$/.test(c) || /score|rating/i.test(c)) throw new Error(`refusing to select column ${c}`);
    }
}

async function queryEvalRowsSqlite(spec, { ids = null, location = null, program = null, since = null, limit = MAX_QA_ROWS } = {}) {
    assertSafeEvalSpec(spec);
    if (!fs.existsSync(TURN90_SQLITE_DB_PATH)) throw new Error('Turn90 SQLite DB not found — transcripts are unavailable.');
    const { execFile } = require('child_process');
    const args = JSON.stringify({
        table: spec.table,
        columns: spec.columns,
        ids: ids && ids.length ? ids : null,
        location,
        program: program && spec.columns.includes('program') ? program : null,
        since,
        order: ids && ids.length ? 'id' : 'created_at DESC',
        limit,
    });
    const out = await new Promise((resolve, reject) => {
        execFile('python3', ['-I', '-c', SQLITE_EVAL_QUERY_PY, TURN90_SQLITE_DB_PATH, args], { timeout: 20000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
            err ? reject(new Error(`SQLite read failed: ${String(stderr || err.message).split('\n').filter(Boolean).pop()}`)) : resolve(stdout)
        );
    });
    return JSON.parse(out || '[]');
}

async function queryEvalRowsPostgres(spec, { ids = null, location = null, program = null, since = null, limit = MAX_QA_ROWS } = {}) {
    assertSafeEvalSpec(spec);
    const { queryTurn90 } = lazy.turn90();
    const where = [];
    const params = [];
    if (ids && ids.length) {
        params.push(ids);
        where.push(`id = ANY($${params.length}::bigint[])`);
    }
    if (location) {
        params.push(location);
        where.push(`lower(location) = lower($${params.length})`);
    }
    if (program && spec.columns.includes('program')) {
        params.push(`%${program}%`);
        where.push(`coalesce(program, '') ILIKE $${params.length}`);
    }
    if (since) {
        params.push(since);
        where.push(`created_at >= $${params.length}`);
    }
    params.push(limit);
    return queryTurn90(
        `SELECT ${spec.columns.join(', ')} FROM first_shift.${spec.table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ` +
            `ORDER BY ${ids && ids.length ? 'id' : 'created_at DESC'} LIMIT $${params.length}`,
        params
    );
}

/** Postgres (TURN90_DATABASE_URL) first; on missing config or error, fall back to the local SQLite DB. */
async function queryEvalRows(spec, opts) {
    const { isPostgresEnabled } = lazy.turn90();
    if (isPostgresEnabled()) {
        try {
            return await queryEvalRowsPostgres(spec, opts);
        } catch (e) {
            console.warn('[Slack HQ] Turn90 Postgres read failed; falling back to SQLite:', String(e.message || e).split('\n')[0]);
        }
    }
    return queryEvalRowsSqlite(spec, opts);
}

async function loadEvaluationRows(selected) {
    const idsByList = { classroomHitlItems: new Set(), cmHitlItems: new Set() };
    for (const { listKey, item } of selected) for (const id of evalIdsFor(item)) idsByList[listKey].add(id);

    const rows = [];
    for (const [listKey, idSet] of Object.entries(idsByList)) {
        if (idSet.size === 0) continue;
        const spec = QA_COLUMNS[listKey];
        const ids = [...idSet].slice(0, MAX_QA_ROWS);
        const result = await queryEvalRows(spec, { ids, limit: ids.length });
        for (const r of result) rows.push({ listKey, row: r });
    }
    return rows.slice(0, MAX_QA_ROWS);
}

/** Recent eval rows scoped to one center (location for classroom centers, program for RN / Prison). */
async function loadRecentCenterEvaluationRows(center, { days = 14, limit = 4 } = {}) {
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const rows = [];
    if (center.evalLocation) {
        for (const r of await queryEvalRows(QA_COLUMNS.classroomHitlItems, { location: center.evalLocation, since, limit })) {
            rows.push({ listKey: 'classroomHitlItems', row: r });
        }
        for (const r of await queryEvalRows(QA_COLUMNS.cmHitlItems, { location: center.evalLocation, since, limit: 2 })) {
            rows.push({ listKey: 'cmHitlItems', row: r });
        }
    } else if (center.evalProgram) {
        for (const r of await queryEvalRows(QA_COLUMNS.cmHitlItems, { program: center.evalProgram, since, limit })) {
            rows.push({ listKey: 'cmHitlItems', row: r });
        }
    }
    return rows.slice(0, MAX_QA_ROWS);
}

function clipTranscriptAtLine(text, max) {
    const s = String(text || '').trim();
    if (s.length <= max) return { text: s, truncated: false };
    const cut = s.lastIndexOf('\n', max);
    return { text: s.slice(0, cut > 0 ? cut : max), truncated: true };
}

async function fetchThreadContext(channel, threadTs, currentTs) {
    try {
        const res = await web.conversations.replies({ channel, ts: threadTs, limit: 30 });
        return (res.messages || [])
            .filter((m) => m.ts !== threadTs && m.ts !== currentTs && m.text)
            .slice(-6)
            .map((m) => `${m.user === JUSTIN_USER_ID ? 'Justin' : 'Assistant'}: ${clip(m.text, 1500)}`)
            .join('\n\n');
    } catch {
        return '';
    }
}

async function answerTrainingBriefQuestion(job, question, threadContext) {
    const { stripScores } = lazy.trainingBrief();
    const payload = job.output_payload || {};
    const items = [
        ...(Array.isArray(payload.classroomHitlItems) ? payload.classroomHitlItems : []).map((item) => ({ listKey: 'classroomHitlItems', item })),
        ...(Array.isArray(payload.cmHitlItems) ? payload.cmHitlItems : []).map((item) => ({ listKey: 'cmHitlItems', item })),
    ].filter(({ item }) => evalIdsFor(item).length > 0);

    let rows = [];
    let loadError = '';
    if (items.length > 0) {
        try {
            rows = await loadEvaluationRows(pickRelevantItems(items, question));
        } catch (e) {
            loadError = String(e.message || e).split('\n')[0];
            console.error('[Slack HQ] Turn90 evaluation read failed:', loadError);
        }
    }

    const budget = rows.length ? Math.floor(MAX_QA_TRANSCRIPT_CHARS / rows.length) : 0;
    let anyTruncated = false;
    const sessionBlocks = rows.map(({ listKey, row }) => {
        const spec = QA_COLUMNS[listKey];
        const { text: transcript, truncated } = clipTranscriptAtLine(row.transcript_text, budget);
        if (truncated) anyTruncated = true;
        return [
            `=== ${spec.kind} — ${row.session_title || 'Untitled session'} (eval #${row.id}) ===`,
            `${listKey === 'classroomHitlItems' ? 'Facilitator' : 'Case manager'}: ${spec.person(row) || 'Unknown'}`,
            `Location: ${row.location || 'Unknown'} · Date: ${spec.date(row) || 'Unknown'}`,
            `Stored summary:\n${clip(stripScores(row.summary_markdown), 4000) || '(none)'}`,
            `Stored feedback:\n${clip(stripScores(spec.feedback(row)), 4000) || '(none)'}`,
            `Transcript${truncated ? ' (clipped)' : ''}:\n${transcript || '(transcript unavailable)'}`,
        ].join('\n');
    });

    let coachingBlock = '';
    try {
        coachingBlock = lazy.coachingRules().coachingRulesPromptBlock() || '';
    } catch {
        /* optional */
    }

    const prompt = `You are the Turn90 SYNAPSE training assistant answering Justin's (a supervisor's) follow-up question about today's training brief.

RULES:
1. Answer ONLY from the stored session transcripts, evaluation feedback, and brief below. No outside knowledge.
2. Whenever the transcript has evidence, cite exact verbatim quotes (6–35 words) copied character-for-character, prefixed with their [MM:SS] timestamp and the facilitator/CM name, e.g. [12:04] (Matt, CHS): "…". Never paraphrase inside quotation marks and never invent timestamps.
3. If the transcripts do not contain the answer, say so plainly instead of guessing.${rows.length === 0 ? '\n4. NO transcripts could be loaded for this question. State that up front, answer only from the brief text, and do not fabricate quotes or timestamps.' : ''}
5. ZERO numeric scores: never mention points, ratings, "/5", "/10", "/100", percentages, rubric numbers, or any numeric score — describe performance qualitatively only.
6. Zero example leakage: never pull examples or wording from manuals, playbooks, or curricula — only what was actually said in these sessions.
7. Format for Slack: concise and direct, short paragraphs or "• " bullets, *single asterisks* for bold. No preamble.
${coachingBlock}

## Brief: ${job.title || 'Training Brief'}
${clip(stripScores(job.output_markdown || ''), 8000)}

${threadContext ? `## Earlier in this thread\n${threadContext}\n` : ''}
## Sessions${anyTruncated ? ' (some transcripts clipped — say so if the answer may be in the omitted part)' : ''}
${sessionBlocks.join('\n\n') || '(no session data available)'}

## Justin's question
${question}

Answer:`;

    const { callGeminiWithRetry } = lazy.gemini();
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2 } }, 2);
    let answer = stripScores(String(res?.text || '').trim());
    if (!answer) throw new Error('Gemini returned an empty answer.');
    if (loadError) answer = `_⚠️ Transcripts unavailable (${loadError}); answering from the brief only._\n\n${answer}`;
    return answer;
}

async function answerL10BriefQuestion(job, question, threadContext) {
    const isFridayAdmin = job.job_type === 'friday_admin_brief';
    const isFridayLscmi = job.job_type === 'friday_lscmi_brief';
    const isDailyChangelog = job.job_type === 'daily_changelog';
    const role = isFridayAdmin
        ? 'executive assistant for his Friday Admin Inbox Sweep. If he asks you to draft a reply, write a short ready-to-send draft grounded in the brief'
        : isFridayLscmi
          ? 'LS/CMI quality assistant for his Weekly LS/CMI & Center Director Scoring Report. Explain domain score changes (AI draft → final), risk levels, item flips, and Center Director feedback exactly as recorded; never invent scores or feedback, and never draft messages to staff unless he explicitly asks'
          : isDailyChangelog
            ? 'personal assistant K2 answering follow-up questions about his K2 Daily Digest. Answer concisely from the digest below; never auto-send outbound messages to staff or contacts'
            : 'L10 meeting assistant';
    const sourceLabel = isFridayAdmin ? 'inbox sweep' : isFridayLscmi ? 'LS/CMI scoring report' : isDailyChangelog ? 'K2 Daily Digest' : 'L10 brief';
    const defaultTitle = isFridayAdmin
        ? 'Friday Admin Inbox Sweep'
        : isFridayLscmi
          ? 'Weekly LS/CMI & Scoring Feedback Report'
          : isDailyChangelog
            ? 'K2 Daily Digest'
            : 'L10 Brief';
    const lscmiData =
        isFridayLscmi && job.output_payload
            ? `\n## Structured report data (JSON)\n${clip(JSON.stringify({ finalized: job.output_payload.finalized || [], pending: job.output_payload.pending || [] }), 20000)}\n`
            : '';
    const prompt = `You are Justin's ${role}. Answer his follow-up question ONLY from the ${sourceLabel} below. If the brief doesn't contain the answer, say so plainly. Format for Slack: concise, "• " bullets, *single asterisks* for bold. No preamble.

## Brief: ${job.title || defaultTitle}
${clip(job.output_markdown || '', 30000)}
${lscmiData}
${threadContext ? `## Earlier in this thread\n${threadContext}\n` : ''}
## Justin's question
${question}

Answer:`;
    const { callGeminiWithRetry } = lazy.gemini();
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2 } }, 2);
    const answer = String(res?.text || '').trim();
    if (!answer) throw new Error('Gemini returned an empty answer.');
    return answer;
}

const FULL_READING_SECTIONS = [
    { key: 'openingPrayer', label: 'Opening Prayer', re: /\bopening\b/i },
    { key: 'commonPrayer', label: 'Common Prayer', re: /\bcommon\s*prayer\b|\bclaiborne\b/i },
    { key: 'thichNhatHanh', label: 'Thich Nhat Hanh', re: /\bthich\b|\bnhat\s*hanh\b|\bthay\b/i },
    { key: 'personalReflection', label: 'Personal Reflection', re: /\bpersonal\b|\breflection\b/i },
    { key: 'cac', label: 'Richard Rohr (CAC)', re: /\brohr\b|\bcac\b|\brichard\b/i },
];

function normalizeCouncilMarkdown(md) {
    const text = String(md || '');
    const marker = /\*\*🪑 Confer with Your Council of Elders:\*\*/;
    const idx = text.search(marker);
    if (idx === -1) return text;
    const head = text.slice(0, idx);
    const tail = text.slice(idx).replace(/^•\s+\*\*[^*]+\*\*\s+—\s+/gm, '• **Elders** — ');
    return head + tail;
}

function loadEldersCouncil(job) {
    try {
        const parsed = JSON.parse(fs.readFileSync(ELDERS_COUNCIL_PATH, 'utf8'));
        if (Array.isArray(parsed) && parsed.length) {
            return parsed.map((e) => ({ ...e, name: 'Elders' }));
        }
    } catch {
        /* fall back to payload below */
    }
    const fromPayload = job.output_payload?.eldersCouncil;
    if (Array.isArray(fromPayload) && fromPayload.length) {
        return fromPayload.map((e) => ({ ...e, name: 'Elders' }));
    }
    return [];
}

/** If Justin asks for the full reading, return the requested raw section(s) verbatim; otherwise null. */
function getFullLiturgyReading(job, question) {
    if (!/\b(full|entire|whole|complete)\b.*\b(reading|readings|liturgy|text|prayer|section)\b|\bread (me )?the\b/i.test(question)) return null;
    const raw = job.output_payload?.rawSections || {};
    const requested = FULL_READING_SECTIONS.filter((s) => s.re.test(question) && raw[s.key]);
    const picks = requested.length ? requested : FULL_READING_SECTIONS.filter((s) => raw[s.key]);
    if (!picks.length) return '_The full reading isn\'t stored on this card — open the Liturgy companion page for today\'s text._';
    return picks.map((s) => `*${s.label}*\n${String(raw[s.key]).trim()}`).join('\n\n');
}

async function answerLiturgyEldersQuestion(job, question, threadContext) {
    const fullReading = getFullLiturgyReading(job, question);
    if (fullReading) return fullReading;

    const elders = loadEldersCouncil(job);
    const raw = job.output_payload?.rawSections || {};
    const eldersBlock = elders.map((e) => `- Lens: ${e.lens}. Signature question: ${e.prompt}`).join('\n');
    const readingsBlock = FULL_READING_SECTIONS.filter((s) => raw[s.key])
        .map((s) => `### ${s.label}\n${clip(String(raw[s.key]), 3000)}`)
        .join('\n\n');
    const prompt = `You are channeling Justin's personal Council of Elders to help him show up well before a meeting, decision, or hard conversation today.

HIS COUNCIL OF ELDERS LENSES:
${eldersBlock || '(roster unavailable)'}

RULES:
1. Speak strictly in the collective voice of *Elders* (start with *Elders* in bold, followed by 2–4 concise sentences drawing from the 2–3 most relevant lenses above). NEVER use "Mom", "Mother", "Grandpa", "Grandfather", "Grandma", "Grandmother", or individual persona names as speaker labels — always say *Elders*. Never invent biographical facts or quotes.
2. You may draw lightly on today's liturgy below where it genuinely fits; never fabricate quotes from it.
3. End with exactly one line: *30-second grounding:* a concrete breath or body move he can do right now before walking in.
4. Format for Slack mrkdwn: concise (under ~900 characters), *single asterisks* for bold, no preamble, no sign-off.

## Today's brief
${clip(normalizeCouncilMarkdown(job.output_markdown || ''), 3000)}

## Today's readings
${readingsBlock || '(not available)'}

${threadContext ? `## Earlier in this thread\n${threadContext}\n` : ''}
## Justin's message
${question}

Answer:`;
    const { callGeminiWithRetry } = lazy.gemini();
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.5 } }, 2);
    let answer = String(res?.text || '').trim();
    if (!answer) throw new Error('Gemini returned an empty answer.');
    answer = answer.replace(/^\*(?:Mom|Mother|Grandpa|Grandfather|Grandma|Grandmother)[^*]*\*/gim, '*Elders*');
    return answer;
}

/** Returns true if the thread belonged to an HQ job card and was handled. */
async function handleThreadReply(event, text) {
    const { data } = await supabase
        .from('agent_jobs')
        .select('id, job_type, title, output_markdown, output_payload')
        .eq('output_payload->>slackHqMessageTs', event.thread_ts)
        .limit(1);
    const job = data && data[0];
    if (!job) return false;
    if (job.output_payload?.slackHqChannelId && job.output_payload.slackHqChannelId !== event.channel) return false;
    if (!BRIEF_JOB_TYPES.includes(job.job_type)) {
        await reply(event.channel, event.thread_ts, 'ℹ️ Use the buttons on this card (✏️ Edit to change the draft). Thread Q&A works on training and L10 briefs.');
        return true;
    }

    const placeholderText =
        job.job_type === 'liturgy_brief'
            ? '🪑 Conferring with your Council of Elders…'
            : job.job_type === 'training_brief'
              ? '🔎 Reading the full transcripts…'
              : '🔎 Reading the brief…';
    const placeholder = await reply(event.channel, event.thread_ts, placeholderText);
    try {
        const threadContext = await fetchThreadContext(event.channel, event.thread_ts, event.ts);
        const answer =
            job.job_type === 'training_brief'
                ? await answerTrainingBriefQuestion(job, text, threadContext)
                : job.job_type === 'liturgy_brief'
                  ? await answerLiturgyEldersQuestion(job, text, threadContext)
                  : await answerL10BriefQuestion(job, text, threadContext);
        await web.chat.update({ channel: event.channel, ts: placeholder.ts, text: clip(markdownToMrkdwn(answer), 12000) });
    } catch (e) {
        console.error('[Slack HQ] Brief Q&A failed:', e.message || e);
        await web.chat
            .update({ channel: event.channel, ts: placeholder.ts, text: `⚠️ Couldn't answer that: ${clip(e.message || String(e), 300)}` })
            .catch(() => {});
    }
    return true;
}

// ---------------------------------------------------------------------------
// C2. Turn90 Center Ops — #t90-*-ops channels, flag buttons, Director Q&A + 2-tier AI training
// ---------------------------------------------------------------------------
let centerChannelCache = { at: 0, index: new Map() };

/** channelId → center config for the 5 provisioned #t90-*-ops channels (cached 60s). */
function getCenterForChannel(channelId) {
    if (!channelId) return null;
    if (Date.now() - centerChannelCache.at > 60_000) {
        try {
            centerChannelCache = { at: Date.now(), index: lazy.centerOps().getCenterChannelIndex() };
        } catch (e) {
            console.warn('[Slack HQ] Could not read center-ops-channels.json:', e.message || e);
            centerChannelCache = { at: Date.now(), index: new Map() };
        }
    }
    return centerChannelCache.index.get(channelId) || null;
}

function isExcludedUser(userId) {
    try {
        return lazy.centerOps().isExcludedUser(userId);
    } catch {
        return userId === 'U02AGAUDSFL';
    }
}

function canActInCenter(center, userId) {
    return Boolean(center) && !isExcludedUser(userId) && (isJustin(userId) || center.members.includes(userId));
}

async function fetchThreadContextNamed(channel, threadTs, currentTs) {
    try {
        const res = await web.conversations.replies({ channel, ts: threadTs, limit: 30 });
        return (res.messages || [])
            .filter((m) => m.ts !== threadTs && m.ts !== currentTs && m.text && !isExcludedUser(m.user))
            .slice(-6)
            .map((m) => `${m.bot_id ? 'Assistant' : m.user === JUSTIN_USER_ID ? 'Justin' : `Director <@${m.user}>`}: ${clip(m.text, 1500)}`)
            .join('\n\n');
    } catch {
        return '';
    }
}

/**
 * Answer a question scoped to one center (or all centers from the #justin-hq Roll-Up): supervision report data +
 * center-scoped Classroom/CM evaluation transcripts. Zero numeric scores; [MM:SS] verbatim quotes only.
 */
async function answerCenterQuestion({ center, reportDate, question, threadContext, evalJob = null, askerLabel = 'a Center Director', includeEvaluations = true }) {
    const co = lazy.centerOps();
    const { stripScores } = lazy.trainingBrief();
    const centers = center ? [center] : co.CENTERS;

    const reportBlocks = centers.map((c) => {
        const data = co.loadCenterFlags(c.key, reportDate);
        const flags = data.open.map((f) => `- ${f.title}: ${f.people.map((p) => p.name).join(', ')}`).join('\n') || '- (no open flags)';
        const report = co.getCenterReportContext(c.key, reportDate, center ? 30000 : 9000);
        return `### ${c.label} — open flags (${reportDate})\n${flags}\n\n#### ${c.label} supervision report (PII removed)\n${report || '(report not found)'}`;
    });
    if (includeEvaluations === false) {
        // #t90-master-ops: ground on the all-centers Master (Universal) Supervision Report first.
        const universal = co.getUniversalReportContext(reportDate, 18000);
        reportBlocks.unshift(`### Turn90 Master Supervision Report — all centers (${reportDate}, PII removed)\n${universal || '(master report not found)'}`);
        evalJob = null;
    }

    let rows = [];
    let loadError = '';
    try {
        if (includeEvaluations === false) {
            rows = []; // executive master channel: never load classroom/CM evaluation rows
        } else if (evalJob) {
            const payload = evalJob.output_payload || {};
            const items = [
                ...(Array.isArray(payload.classroomHitlItems) ? payload.classroomHitlItems : []).map((item) => ({ listKey: 'classroomHitlItems', item })),
                ...(Array.isArray(payload.cmHitlItems) ? payload.cmHitlItems : []).map((item) => ({ listKey: 'cmHitlItems', item })),
            ].filter(({ item }) => evalIdsFor(item).length > 0);
            if (items.length) rows = await loadEvaluationRows(pickRelevantItems(items, question));
        } else if (center) {
            rows = await loadRecentCenterEvaluationRows(center);
        }
    } catch (e) {
        loadError = String(e.message || e).split('\n')[0];
        console.error('[Slack HQ] Center eval read failed:', loadError);
    }

    const budget = rows.length ? Math.floor(MAX_QA_TRANSCRIPT_CHARS / 2 / rows.length) : 0;
    const sessionBlocks = rows.map(({ listKey, row }) => {
        const spec = QA_COLUMNS[listKey];
        const { text: transcript, truncated } = clipTranscriptAtLine(row.transcript_text, budget);
        return [
            `=== ${spec.kind} — ${row.session_title || 'Untitled session'} (eval #${row.id}) ===`,
            `${listKey === 'classroomHitlItems' ? 'Facilitator' : 'Case manager'}: ${spec.person(row) || 'Unknown'} · Location: ${row.location || 'Unknown'} · Date: ${spec.date(row) || 'Unknown'}`,
            `Stored feedback:\n${clip(co.scrubClassroomScores(stripScores(spec.feedback(row))), 3000) || '(none)'}`,
            `Transcript${truncated ? ' (clipped)' : ''}:\n${transcript || '(transcript unavailable)'}`,
        ].join('\n');
    });

    let coachingBlock = '';
    try {
        coachingBlock = lazy.coachingRules().coachingRulesPromptBlock() || '';
    } catch {
        /* optional */
    }

    const evalRule = includeEvaluations === false
        ? 'Classroom and case management session evaluations are NOT included in this executive master report channel. Answer strictly from the Master & Center Supervision Reports below; if asked about classroom evaluations, note that classroom evaluations are currently excluded from #t90-master-ops.'
        : `When discussing a class or session, use exactly two headings: *What Went Well* and *How to Improve (Do's & Don'ts)*, and support points with verbatim transcript quotes of 6–35 words copied character-for-character, prefixed with the [MM:SS] timestamp, e.g. [12:04] (Matt): "…". Never paraphrase inside quotes and never invent timestamps.`;
    const where = includeEvaluations === false
        ? '#t90-master-ops executive channel (all centers, Master Supervision Report)'
        : center ? `${center.label} ops channel` : 'combined all-centers roll-up';

    const prompt = `You are the Turn90 Center Ops assistant answering ${askerLabel}'s question in the ${where}.

RULES:
1. Answer ONLY from the supervision report data${includeEvaluations === false ? '' : ' and session transcripts/feedback'} below${center ? ` — and ONLY about ${center.label}. Never discuss other centers' participants or staff` : ''}. No outside knowledge.
2. ZERO numeric scores for classes or case management: never mention scores, ratings, "/5", "/10", "/100", or rubric numbers. Describe performance qualitatively.
3. ${evalRule}
4. ${co.MODULE_RULE_TEXT}
5. Never output SSNs, dates of birth, or home addresses.
6. If the data doesn't contain the answer, say so plainly.${rows.length === 0 ? ' No transcripts were loaded — do not fabricate quotes or timestamps.' : ''}
7. Slack format: concise, "• " bullets, *single asterisks* for bold, no preamble.
${coachingBlock}

## Supervision report data
${reportBlocks.join('\n\n')}

${evalJob ? `## Classroom feedback card\n${clip(co.scrubClassroomScores(stripScores(evalJob.output_markdown || '')), 6000)}\n` : ''}${includeEvaluations === false ? '' : `## Sessions\n${sessionBlocks.join('\n\n') || '(no session data available)'}\n`}

${threadContext ? `## Earlier in this thread\n${threadContext}\n` : ''}
## Question
${question}

Answer:`;
    const { callGeminiWithRetry } = lazy.gemini();
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2 } }, 2);
    let answer = co.scrubClassroomScores(stripScores(String(res?.text || '').trim()));
    if (!answer) throw new Error('Gemini returned an empty answer.');
    if (loadError) answer = `_⚠️ Transcripts unavailable (${loadError}); answering from the supervision report only._\n\n${answer}`;
    return answer;
}

async function refreshCenterViews(reportDate, centerKey) {
    const co = lazy.centerOps();
    let stripScoresFn = null;
    try {
        stripScoresFn = lazy.trainingBrief().stripScores || null;
    } catch {
        stripScoresFn = null;
    }
    if (centerKey) await co.refreshCenterFlagCard({ slackClient: web, reportDate, centerKey, stripScoresFn }).catch(() => {});
    await co.updateCombinedRollupInJustinHq({ slackClient: web, reportDate }).catch(() => {});
    await co.updateMasterOpsInSlack({ slackClient: web, reportDate }).catch(() => {});
}

/**
 * Thread reply on a center flag card / center eval card / the #justin-hq Roll-Up. Classifies the reply
 * (qa / resolve / tier1_override / tier2_rule_proposal) and acts. Returns true if handled.
 */
async function handleCenterThreadReply(event, text, channelCenter, thread = null) {
    const co = lazy.centerOps();
    const ct = thread || co.findCenterThread(event.channel, event.thread_ts);
    const botMentioned = String(event.text || '').includes(`<@${co.BOT_USER_ID}>`);
    const otherHumanMentioned = [...String(event.text || '').matchAll(/<@(U[A-Z0-9]+)>/g)].some((m) => m[1] !== co.BOT_USER_ID);
    // Human-to-human @mentions in ops threads are never hijacked by the bot.
    if (otherHumanMentioned && !botMentioned) return false;
    if (!ct && !botMentioned) return false; // staff side-conversations stay untouched
    const center = ct?.centerKey ? co.getCenter(ct.centerKey) : channelCenter || null;
    const reportDate = ct?.reportDate || co.findLatestReportDate();
    if (!reportDate) {
        await reply(event.channel, event.thread_ts, 'ℹ️ No supervision report found yet.');
        return true;
    }
    const askerLabel = isJustin(event.user) ? 'Justin (supervisor)' : 'a Center Director';

    const flags = center ? co.loadCenterFlags(center.key, reportDate).flags : [];
    const intent =
        center && ct?.type !== 'rollup'
            ? await co.classifyDirectorReply({ text, center, flags, threadType: ct?.type || 'flags' })
            : { intent: 'qa' };

    if (intent.intent === 'resolve' && ct?.type === 'flags') {
        const open = flags.filter((f) => !f.resolved);
        const flag = flags.find((f) => f.id === intent.flagId) || (open.length === 1 ? open[0] : null);
        if (!flag) {
            await reply(event.channel, event.thread_ts, 'Which task is handled? Tap *✓ Mark Task Handled* on the Game Plan card, or name it in your reply.');
            return true;
        }
        co.resolveFlag({ reportDate, flagId: flag.id, centerKey: center.key, userId: event.user, note: text, via: 'thread' });
        await reply(event.channel, event.thread_ts, `✅ *${escapeMrkdwn(flag.title)}* marked handled by <@${event.user}>.`);
        await refreshCenterViews(reportDate, center.key);
        return true;
    }

    if (intent.intent === 'tier1_override') {
        const flag = flags.find((f) => f.id === intent.flagId) || null;
        const res = co.applyTier1Override({
            centerKey: center.key,
            participantName: intent.participantName,
            categories: intent.categories && intent.categories.length ? intent.categories : flag ? [flag.category] : ['*'],
            scope: intent.scope,
            reportDate,
            note: text,
            userId: event.user,
        });
        if (!intent.participantName && flag) {
            co.resolveFlag({ reportDate, flagId: flag.id, centerKey: center.key, userId: event.user, note: text, via: 'tier1_override' });
        }
        co.appendCenterHitlLog({
            centerLabel: center.label,
            kind: 'Tier 1 Correction (applied)',
            text,
            userId: event.user,
            reportDate,
            flagTitle: flag?.title,
        });
        const what =
            res.kind === 'participant_override'
                ? `*${escapeMrkdwn(res.entry.participantName)}* — ${res.entry.categories.includes('*') ? 'removed from all flags' : `cleared from: ${res.entry.categories.map((c) => co.FLAG_CATEGORY_LABELS[c] || c).join(', ')}`}${res.entry.scope === 'permanent' ? ' (permanent)' : ` (report ${reportDate})`}`
                : `roster note saved${flag ? ` and *${escapeMrkdwn(flag.title)}* marked handled` : ''}`;
        await reply(event.channel, event.thread_ts, `📝 Correction applied by <@${event.user}>: ${what}. Logged to the HITL feedback log.`);
        await refreshCenterViews(reportDate, center.key);
        return true;
    }

    if (intent.intent === 'tier2_rule_proposal') {
        try {
            await co.createDirectorRuleProposal({
                center,
                ruleText: intent.ruleText || text,
                originalText: text,
                ruleScope: intent.ruleScope,
                suppressCategories: intent.suppressCategories || [],
                userId: event.user,
                channel: event.channel,
                threadTs: event.thread_ts,
                messageTs: event.ts,
                reportDate,
                flagId: intent.flagId || null,
            });
            scheduleTrelloApprovalSync(500);
            await reply(
                event.channel,
                event.thread_ts,
                `📨 That's a rule/standard change, so it was sent to Justin for 1-tap approval. Nothing changes until he approves — I'll confirm here when he does.`
            );
        } catch (e) {
            console.error('[Slack HQ] Tier 2 proposal insert failed:', e.message || e);
            await reply(event.channel, event.thread_ts, `⚠️ Couldn't send that proposal to Justin: ${clip(e.message || String(e), 300)}`);
        }
        return true;
    }

    // qa (default)
    const placeholder = await reply(event.channel, event.thread_ts, '🔎 Checking the report and transcripts…');
    try {
        let evalJob = null;
        if ((ct?.type === 'eval' || ct?.type === 'flags') && ct.jobId) {
            const { data } = await supabase
                .from('agent_jobs')
                .select('id, job_type, title, output_markdown, output_payload')
                .eq('id', ct.jobId)
                .maybeSingle();
            evalJob = data || null;
        }
        const threadContext = await fetchThreadContextNamed(event.channel, event.thread_ts, event.ts);
        const answer = await answerCenterQuestion({ center, reportDate, question: text, threadContext, evalJob, askerLabel });
        await web.chat.update({ channel: event.channel, ts: placeholder.ts, text: clip(markdownToMrkdwn(answer), 12000) });
    } catch (e) {
        console.error('[Slack HQ] Center Q&A failed:', e.message || e);
        await web.chat
            .update({ channel: event.channel, ts: placeholder.ts, text: `⚠️ Couldn't answer that: ${clip(e.message || String(e), 300)}` })
            .catch(() => {});
    }
    return true;
}

async function handleDispatchCenterFlags(body, action) {
    if (!isJustin(body.user?.id)) return;
    const co = lazy.centerOps();
    const reportDate = action.value || co.findLatestReportDate();
    if (!reportDate) return;
    // Justin's button tap IS the approval: post Master Ops too, then close the matching Trello 1-tap card.
    let masterRes = null;
    try {
        masterRes = await co.postMasterOpsReport({ slackClient: web, reportDate });
    } catch (e) {
        masterRes = { error: e.data?.error || e.message || String(e) };
    }
    const res = await co.dispatchCenterFlags({
        slackClient: web,
        reportDate,
        userId: body.user.id,
        stripScoresFn: lazy.trainingBrief().stripScores,
    });
    await co.updateMasterOpsInSlack({ slackClient: web, reportDate }).catch(() => {});
    const closedCards = await lazy
        .reportApproval()
        .markReportDispatchExecuted({
            reportDate,
            via: 'justin_hq_button',
            result: { masterOps: Boolean(masterRes?.posted || masterRes?.updated), posted: res.posted, skipped: res.skipped, errors: res.errors },
        })
        .catch(() => 0);
    if (closedCards) lazy.trelloSync().syncNeedsApprovalToTrello({ executeInline: false }).catch(() => {});
    const channel = body.channel?.id || body.container?.channel_id;
    const ts = body.message?.ts || body.container?.message_ts;
    const lines = [
        masterRes?.posted || masterRes?.updated ? '🧭 Master Ops Roll-Up posted to #t90-master-ops' : '',
        masterRes?.error ? `⚠️ Master Ops: ${escapeMrkdwn(masterRes.error)}` : '',
        res.posted.length ? `📨 Dispatched to: ${res.posted.join(', ')}` : '',
        res.skipped.length ? `↩️ Already dispatched: ${res.skipped.join(', ')}` : '',
        res.errors.length ? `⚠️ ${res.errors.map(escapeMrkdwn).join(' · ')}` : '',
    ].filter(Boolean);
    if (channel && ts) await reply(channel, ts, lines.join('\n') || 'Nothing to dispatch.');
}

async function handleCenterFlagAction(body, action) {
    const co = lazy.centerOps();
    const channel = body.channel?.id || body.container?.channel_id;
    const messageTs = body.message?.ts || body.container?.message_ts;
    const center = getCenterForChannel(channel);
    const userId = body.user?.id;
    if (!center || !canActInCenter(center, userId)) return;
    const parsed = co.parseFlagActionValue(action.value);
    if (!parsed) return;
    // Legacy per-flag buttons carry a flagId; the unified Game Plan footer carries only { d, c } (flagId null).
    const centerData = co.loadCenterFlags(center.key, parsed.reportDate);
    const flag = parsed.flagId ? centerData.flags.find((f) => f.id === parsed.flagId) || null : null;
    const planLabel = `today's *${escapeMrkdwn(center.label)} Daily Game Plan*`;

    if (action.action_id === 'center_flag_correct') {
        const what = flag ? `*${escapeMrkdwn(flag.title)}*` : parsed.flagId ? `*${escapeMrkdwn(parsed.flagId)}*` : planLabel;
        await reply(
            channel,
            messageTs,
            `<@${userId}> What needs correcting on ${what}? Reply in this thread.\n` +
                '• *Factual fix* (e.g. "John Doe was discharged", "Points were entered under X", "We held CM on Tuesday") → applied right away.\n' +
                '• *Rule/standard change* (e.g. "Stop flagging Y for this center") → sent to Justin for 1-tap approval.'
        );
        return;
    }

    if (action.action_id !== 'center_flag_handled') return;
    if (!flag && !centerData.open.length) {
        await reply(channel, messageTs, `✅ All tasks on ${planLabel} are already marked handled.`);
        return;
    }
    // ✓ Mark Task Handled → required resolution modal (multi-select tasks + action + note; no blind 1-click dismissal).
    if (!body.trigger_id) {
        const what = flag ? `*${escapeMrkdwn(flag.title)}*` : `a task on ${planLabel}`;
        await reply(
            channel,
            messageTs,
            `<@${userId}> To mark ${what} handled, reply in this thread with the task name and a 1-line note of what was updated or scheduled in Apricot.`
        );
        return;
    }
    const view = co.buildFlagHandledModal({
        center,
        reportDate: parsed.reportDate,
        flag,
        openFlags: centerData.open,
        channel,
        messageTs,
    });
    await web.views.open({ trigger_id: body.trigger_id, view });
}

const TRIVIAL_RESOLUTION_NOTE_RE = /^(?:ok|okay|done|handled|yes|fixed|na|n\/a|\.+|-+)$/i;

/** view_submission for the ✓ Mark Task Handled modal (center members + Justin). Returns true when handled (already acked). */
async function handleCenterFlagModalSubmission(body, ack) {
    const co = lazy.centerOps();
    if (body.type !== 'view_submission' || body.view?.callback_id !== co.HANDLED_MODAL_CALLBACK_ID) return false;
    let meta;
    try {
        meta = JSON.parse(body.view.private_metadata || '{}');
    } catch {
        meta = {};
    }
    const center = meta.centerKey ? co.getCenter(meta.centerKey) : null;
    const userId = body.user?.id;
    if (!center || !meta.reportDate || !canActInCenter(center, userId)) {
        await ack();
        return true;
    }
    const values = body.view.state?.values || {};
    const selectedOpts = values.selected_flags?.value?.selected_options;
    const selectedIds = (
        Array.isArray(selectedOpts) ? selectedOpts.map((o) => o.value).filter(Boolean) : meta.flagId ? [meta.flagId] : []
    ).filter((id) => id !== 'none');
    const actionOpt = values.action_taken?.value?.selected_option;
    const actionType = actionOpt?.value || '';
    const actionLabel = actionOpt?.text?.text || '';
    const rawNote = String(values.resolution_note?.value?.value || '').trim();
    const errors = {};
    if (!selectedIds.length) errors.selected_flags = 'Select at least one task you handled.';
    if (rawNote.length < 6 || TRIVIAL_RESOLUTION_NOTE_RE.test(rawNote)) {
        errors.resolution_note = 'Enter a brief 1-line note describing what was updated or scheduled in Apricot.';
    }
    if (Object.keys(errors).length) {
        await ack({ response_action: 'errors', errors });
        return true;
    }
    await ack();
    try {
        const allFlags = co.loadCenterFlags(center.key, meta.reportDate).flags;
        const note = `${actionLabel ? `[${actionLabel}] ` : ''}${rawNote}`;
        const titles = [];
        for (const flagId of [...new Set(selectedIds)]) {
            const flag = allFlags.find((f) => f.id === flagId) || null;
            const title = flag?.title || (flagId === meta.flagId && meta.flagTitle) || flagId;
            const peopleNames = (flag?.people || []).map((p) => p.name);
            co.resolveFlag({ reportDate: meta.reportDate, flagId, centerKey: center.key, userId, note, actionType, peopleNames, via: 'modal' });
            co.appendCenterHitlLog({
                centerLabel: center.label,
                kind: 'Task Handled (Modal)',
                text: note,
                userId,
                reportDate: meta.reportDate,
                flagTitle: title,
            });
            titles.push(title);
        }
        if (meta.channel) {
            const head =
                titles.length === 1
                    ? `✅ *${escapeMrkdwn(titles[0])}* marked handled by <@${userId}> — _${escapeMrkdwn(rawNote)}_`
                    : `✅ ${titles.length} tasks marked handled by <@${userId}> — _${escapeMrkdwn(rawNote)}_\n${titles.map((t) => `• *${escapeMrkdwn(t)}*`).join('\n')}`;
            await reply(
                meta.channel,
                meta.messageTs,
                head +
                    (actionType === 'scheduled_this_week' ? '\n_(Note: scheduled tasks will continue firing tomorrow until the record is logged in Apricot.)_' : '')
            );
        }
        await refreshCenterViews(meta.reportDate, center.key);
    } catch (e) {
        console.error('[Slack HQ] Task handled modal submission failed:', e.data?.error || e.message || e);
    }
    return true;
}

/**
 * Exported for sync.js: post/refresh the private Combined Roll-Up in #justin-hq ONLY and stage a 1-tap
 * `report_dispatch` approval card (Trello Needs Approval) for #t90-master-ops + the 5 center channels.
 * Staff channels are only posted after approval (or Justin's "🚀 Dispatch" button). autoDispatch=true is a
 * legacy explicit opt-in kept for manual use; nothing calls it by default.
 */
async function postCenterOpsRollup({ reportDate = null, onlyIfRecent = true, autoDispatch = false, slackClient = null } = {}) {
    const web = slackClient || getHqWebClient();
    if (!web) return { skipped: true, reason: 'slack_hq_not_started' };
    const co = lazy.centerOps();
    const date = reportDate || co.findLatestReportDate();
    if (!date) return { skipped: true, reason: 'no_report' };
    if (!reportDate && onlyIfRecent && !co.isRecentReportDate(date)) {
        return { skipped: true, reason: 'no_recent_report', latest: date };
    }
    let rollupRes = null;
    if (!co.getDayState(date).rollup?.ts) {
        rollupRes = await co.postCombinedRollup({ slackClient: web, reportDate: date });
    }
    let masterRes = null;
    let approvalRes = null;
    if (autoDispatch) {
        const masterDay = co.getDayState(date);
        if (!masterDay.masterRollup?.ts || !masterDay.masterFilesUploaded) {
            try {
                masterRes = await co.postMasterOpsReport({ slackClient: web, reportDate: date });
            } catch (e) {
                console.error('[Slack HQ] Master Ops post failed:', e.data?.error || e.message || e);
                masterRes = { error: e.data?.error || e.message || String(e) };
            }
        }
    } else if (!co.getDayState(date).dispatched) {
        try {
            approvalRes = await lazy.reportApproval().stageDailySupervisionReportApproval({ reportDate: date });
            if (approvalRes?.staged) lazy.trelloSync().syncNeedsApprovalToTrello({ executeInline: false }).catch(() => {});
        } catch (e) {
            console.error('[Slack HQ] Staging report approval failed:', e.message || e);
            approvalRes = { error: e.message || String(e) };
        }
    }
    let dispatchResult = null;
    if (autoDispatch && !co.getDayState(date).dispatched) {
        dispatchResult = await co.dispatchCenterFlags({
            slackClient: web,
            reportDate: date,
            stripScoresFn: lazy.trainingBrief().stripScores,
            auto: true,
        });
    }
    if (dispatchResult) await co.updateMasterOpsInSlack({ slackClient: web, reportDate: date }).catch(() => {});
    await lazy.programExitAlerts().checkAndAlertProgramExits({ slackClient: web }).catch((e) => console.warn('[Slack HQ] Program exit alerts failed:', e.message || e));
    return { reportDate: date, rollupPosted: Boolean(rollupRes?.posted), masterResult: masterRes, dispatchResult, approvalResult: approvalRes };
}

// ---------------------------------------------------------------------------
// D. Chat commands
// ---------------------------------------------------------------------------
async function getStaffDirectory() {
    if (directoryCache.people.length && Date.now() - directoryCache.at < DIRECTORY_TTL_MS) return directoryCache.people;
    const people = [];
    let rules = {};
    try {
        rules = JSON.parse(fs.readFileSync(path.join(__dirname, 'tagging-rules.json'), 'utf8'));
    } catch {
        /* optional */
    }
    for (const p of Array.isArray(rules.people) ? rules.people : []) {
        people.push({ name: p.fullName || p.label || p.tag, label: p.label || '', slackUserId: p.slackUserId || null, email: null });
    }
    // Real @turnninety.com emails: Slack profiles (best-effort; needs users:read.email) …
    await Promise.all(
        people
            .filter((p) => p.slackUserId)
            .map(async (p) => {
                try {
                    const res = await web.users.info({ user: p.slackUserId });
                    const email = String(res.user?.profile?.email || '').toLowerCase();
                    if (email.endsWith('@turnninety.com')) p.email = email;
                } catch {
                    /* scope may be missing */
                }
            })
    );
    // … plus staff calendars shared with justin@turnninety.com.
    try {
        const calendarStaff = await lazy.google().listTurn90StaffCalendarDirectory();
        for (const s of calendarStaff) {
            if (people.some((p) => p.email === s.email)) continue;
            const first = s.name.split(/\s+/)[0].toLowerCase();
            const match = people.find(
                (p) => !p.email && (String(p.name || '').toLowerCase() === s.name.toLowerCase() || String(p.label || '').toLowerCase() === first)
            );
            if (match) match.email = s.email;
            else people.push({ name: s.name, label: '', slackUserId: null, email: s.email });
        }
    } catch (e) {
        console.warn('[Slack HQ] Turn90 calendar directory unavailable:', e.message || e);
    }
    directoryCache = { at: Date.now(), people };
    return people;
}

const INTENT_SCHEMA_HINT = `{
  "intent": "complete_task" | "add_task" | "schedule_solo" | "schedule_meeting" | "ask_vault" | "clip_url" | "chat",
  "taskIds": ["<id of open task(s) to complete>"],
  "newTasks": [{ "title": "Imperative action sentence", "areaId": "coding|emails|slack|calls|admin|research|writing|personal|other|null", "dueIso": "ISO-8601 with offset or null" }],
  "schedule": { "taskId": "<existing open task id or null>", "title": "task title if new", "startIso": "ISO-8601 with America/New_York offset", "durationMinutes": 30 },
  "meeting": { "summary": "Meeting title", "startIso": "ISO-8601 with America/New_York offset", "durationMinutes": 30, "attendeeEmails": ["staff@turnninety.com"], "location": "", "description": "" },
  "vaultQuery": "question to answer from his Remio Vault (ask_vault only)",
  "prefer_email": true | false (ask_vault only — true when the question is about emails / Gmail threads / what someone emailed),
  "url": "https://… (clip_url only)",
  "note": "optional note to save with the clip",
  "reply": "One short sentence to Justin (always required)"
}`;

async function interpretCommand(text, tasks, people) {
    const now = easternNow();
    const taskLines = tasks
        .slice(0, 150)
        .map((t) => `- [${t.id}] ${clip(t.title, 140)} (area: ${classifyTaskArea(t).id}${t.due_date ? `, due ${formatEt(t.due_date)} ET` : ''})`)
        .join('\n');
    const directory = people
        .map((p) => `- ${p.name}${p.label && p.label !== p.name ? ` ("${p.label}")` : ''}${p.email ? ` <${p.email}>` : ' (no email on file)'}`)
        .join('\n');

    const prompt = `You are Justin Evans's Slack command assistant (Turn90). Classify his message into exactly ONE intent and return ONLY JSON.

Current time: ${now.human} (America/New_York) — ISO ${now.iso}

Intents:
- complete_task: he finished/did/cancelled something on his open task list → taskIds (only ids from the list below).
- add_task: he wants something added to his to-do list → newTasks (titles as active imperative sentences; no "!" characters).
- schedule_solo: he wants to block time for himself / put a task on his calendar (no other people invited) → schedule.
- schedule_meeting: he wants a meeting WITH other people → meeting. attendeeEmails ONLY from the directory below or emails he typed; never invent emails.
- ask_vault: he asks what his own notes/docs/SOPs/clipped pages/Slack huddles/EMAILS say, or to look something up / recall something ("what did we decide in the huddle about…", "find my SOP on…", "what did Sarah email me about the grant?", "did the county reply to my email?", "find the Gmail thread with…") → vaultQuery, and set prefer_email true when it's about emails/Gmail threads/what someone emailed. (Asking to SEND or WRITE an email is add_task, not ask_vault.)
- clip_url: he wants a web page saved/clipped/bookmarked for later → url (exactly as he typed it) and optional note.
- chat: anything else → just "reply".

Rules: resolve relative dates/times ("tomorrow at 2", "next Tuesday") in America/New_York and output ISO-8601 with the correct offset. Default durationMinutes 30. If no time was given for a schedule intent, pick the next reasonable working-hour slot (9:00–17:00 ET, weekdays) and say so in "reply".

Shape:
${INTENT_SCHEMA_HINT}

## Open tasks
${taskLines || '(none)'}

## Turn90 staff directory
${directory || '(none)'}

## Justin's message
${text}`;

    const { callGeminiWithRetry } = lazy.gemini();
    const res = await callGeminiWithRetry(
        { model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.1, responseMimeType: 'application/json' } },
        2
    );
    const parsed = parseModelJson(res?.text);
    if (!parsed || typeof parsed !== 'object') throw new Error('Could not parse the command.');
    return parsed;
}

async function getConflicts(startIso, durationMinutes, ignoreTaskId = null) {
    const startMs = new Date(startIso).getTime();
    const endMs = startMs + Math.max(5, Number(durationMinutes) || 30) * 60000;
    let events = [];
    try {
        events = await lazy.google().getTodaysCalendarEvents(7);
    } catch (e) {
        console.warn('[Slack HQ] Calendar read failed:', e.message || e);
        return { conflicts: [], error: true };
    }
    const conflicts = events.filter((ev) => {
        if (!ev || ev.isAllDay || !ev.start || !ev.end) return false;
        if (ignoreTaskId && String(ev.plannerTaskId || '') === String(ignoreTaskId)) return false;
        const s = new Date(ev.start).getTime();
        const e = new Date(ev.end).getTime();
        return s < endMs && e > startMs;
    });
    return { conflicts, error: false };
}

function conflictNote({ conflicts, error }) {
    if (error) return '⚠️ Could not check your calendar for conflicts.';
    if (!conflicts.length) return '✅ No conflicts on your calendar.';
    const list = conflicts
        .slice(0, 5)
        .map((c) => `• ${escapeMrkdwn(c.summary)} (${formatEt(c.start, { withWeekday: false })}–${formatEt(c.end, { withWeekday: false }).split(', ').pop()})`)
        .join('\n');
    return `⚠️ Overlaps with:\n${list}`;
}

function taskConfirmBlocks(intro, tasks) {
    return [mrkdwnSection(intro), ...tasks.slice(0, 20).map((t) => taskRowBlock(t))];
}

async function runIntent(intent, text, ctx) {
    const { channel, threadTs, tasks, people } = ctx;
    const openById = new Map(tasks.map((t) => [String(t.id), t]));
    const replyText = String(intent.reply || '').trim();

    switch (intent.intent) {
        case 'complete_task': {
            const ids = (Array.isArray(intent.taskIds) ? intent.taskIds : []).map(String).filter((id) => openById.has(id));
            if (!ids.length) {
                await reply(channel, threadTs, `🤔 I couldn't match that to an open task. ${replyText}`.trim());
                return;
            }
            const done = await completeTasks(ids);
            const titles = done.map((t) => `• ~${escapeMrkdwn(t.title)}~`).join('\n');
            await reply(channel, threadTs, done.length ? `✅ Completed ${done.length} task${done.length === 1 ? '' : 's'}:\n${titles}` : 'ℹ️ Already completed.');
            return;
        }

        case 'add_task': {
            const items = (Array.isArray(intent.newTasks) ? intent.newTasks : []).filter((t) => t && String(t.title || '').trim()).slice(0, 5);
            if (!items.length) {
                await reply(channel, threadTs, `🤔 I couldn't tell what to add. ${replyText}`.trim());
                return;
            }
            const created = [];
            for (const item of items) {
                try {
                    created.push(await createTask({ title: item.title, areaId: item.areaId, dueIso: item.dueIso }));
                } catch (e) {
                    console.error('[Slack HQ] add_task failed:', e.message || e);
                }
            }
            scheduleHomeRefresh(0);
            if (!created.length) {
                await reply(channel, threadTs, '⚠️ Could not save the task.');
                return;
            }
            const intro = `➕ Added ${created.length} task${created.length === 1 ? '' : 's'}${created
                .map((t) => ` · ${getAreaEmoji(classifyTaskArea(t).id)}`)
                .join('')}`;
            await reply(channel, threadTs, intro, taskConfirmBlocks(`*${intro}*`, created));
            return;
        }

        case 'schedule_solo': {
            const s = intent.schedule || {};
            if (!s.startIso || Number.isNaN(new Date(s.startIso).getTime())) {
                await reply(channel, threadTs, `🤔 I need a time to schedule that. ${replyText}`.trim());
                return;
            }
            const startIso = new Date(s.startIso).toISOString();
            const duration = Math.max(5, Number(s.durationMinutes) || 30);
            let task = s.taskId && openById.get(String(s.taskId));
            const conflicts = await getConflicts(startIso, duration, task?.id);

            if (task) {
                const { error } = await supabase
                    .from('tasks')
                    .update({ due_date: startIso, estimated_minutes: duration, updated_at: new Date().toISOString() })
                    .eq('id', task.id);
                if (error) throw new Error(error.message);
                task = { ...task, due_date: startIso, estimated_minutes: duration };
            } else {
                const title = String(s.title || '').trim();
                if (!title) {
                    await reply(channel, threadTs, `🤔 Which task should I schedule? ${replyText}`.trim());
                    return;
                }
                task = await createTask({ title, dueIso: startIso, estimatedMinutes: duration });
            }
            const cal = await lazy.google().upsertTaskCalendarEvent(task, null);
            scheduleHomeRefresh(0);
            const calLine = cal.ok
                ? '📅 On your justin@turnninety.com calendar.'
                : `⚠️ Saved the time, but the calendar event failed (${escapeMrkdwn(cal.error || 'unknown')}). The 1-minute sync will retry.`;
            const msg = `🗓️ Scheduled *${escapeMrkdwn(task.title)}* — ${formatEt(startIso)} ET (${duration} min)\n${calLine}\n${conflictNote(conflicts)}`;
            await reply(channel, threadTs, msg, [mrkdwnSection(msg, button('✓ Done', 'hq_complete_task', task.id))]);
            return;
        }

        case 'schedule_meeting': {
            const m = intent.meeting || {};
            if (!m.startIso || Number.isNaN(new Date(m.startIso).getTime()) || !String(m.summary || '').trim()) {
                await reply(channel, threadTs, `🤔 I need a title and time for the meeting. ${replyText}`.trim());
                return;
            }
            const knownEmails = new Set(people.map((p) => p.email).filter(Boolean));
            const typed = text.toLowerCase();
            const attendeeEmails = [
                ...new Set(
                    (Array.isArray(m.attendeeEmails) ? m.attendeeEmails : [])
                        .map((e) => String(e || '').trim().toLowerCase())
                        .filter((e) => isValidEmail(e) && e !== 'justin@turnninety.com' && (knownEmails.has(e) || typed.includes(e)))
                ),
            ].slice(0, 15);
            const startIso = new Date(m.startIso).toISOString();
            const durationMinutes = Math.max(5, Number(m.durationMinutes) || 30);
            const summary = clip(String(m.summary).trim(), 150);
            const conflicts = await getConflicts(startIso, durationMinutes);

            const value = JSON.stringify({ summary, startIso, durationMinutes, attendeeEmails });
            const lines = [
                '*📅 Meeting proposal — nothing sent yet*',
                `*${escapeMrkdwn(summary)}*`,
                `🕒 ${formatEt(startIso)} ET · ${durationMinutes} min`,
                `👥 ${attendeeEmails.length ? attendeeEmails.map(escapeMrkdwn).join(', ') : '_No attendees resolved — invite option disabled_'}`,
            ];
            const elements = [];
            if (attendeeEmails.length) elements.push(button('✓ Create & Send Invite', 'hq_confirm_meeting_invite', value, 'primary'));
            elements.push(button('Create Without Invite', 'hq_confirm_meeting_no_invite', value, attendeeEmails.length ? undefined : 'primary'));
            elements.push(button('Cancel', 'hq_cancel_meeting', 'cancel'));
            const blocks = [
                mrkdwnSection(lines.join('\n')),
                contextBlock(conflictNote(conflicts)),
                { type: 'actions', block_id: 'hq_meeting_actions', elements },
            ];
            await reply(channel, threadTs, `Meeting proposal: ${summary}`, blocks);
            return;
        }

        case 'ask_vault': {
            const q = String(intent.vaultQuery || text).trim();
            const preferEmail = intent.prefer_email === true || REMIO_EMAIL_INTENT_RE.test(q) || REMIO_EMAIL_INTENT_RE.test(text);
            await answerFromVault(channel, threadTs, q, { preferEmail });
            return;
        }

        case 'clip_url': {
            const url = String(intent.url || '').trim() || (text.match(/https?:\/\/[^>\s|]+/) || [])[0];
            if (!url) {
                await reply(channel, threadTs, `🤔 I couldn't find a URL to clip. ${replyText}`.trim());
                return;
            }
            await clipUrlForHq(channel, threadTs, url, String(intent.note || '').trim());
            return;
        }

        default:
            await reply(channel, threadTs, replyText || "🤔 I'm not sure what to do with that. Try “todos”, “add …”, “done with …”, or “schedule …”.");
    }
}

// ---------------------------------------------------------------------------
// Remio Vault (local knowledge base: files, clipped pages, Slack huddles)
// ---------------------------------------------------------------------------
const REMIO_DROP_EXTS = new Set(['.pdf', '.docx', '.md', '.txt']);
const REMIO_MAX_DROP_BYTES = 15 * 1024 * 1024;
const REMIO_EMAIL_INTENT_RE = /\b(email|emails|emailed|gmail|inbox|replied|reply|sent|thread|message from)\b/i;

function formatBytes(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
    if (v >= 1024) return `${Math.round(v / 1024)} KB`;
    return `${v} B`;
}

function formatVaultStats(stats) {
    const labels = { file: '📄 Files', web: '🌐 Clipped pages', huddle: '🎧 Huddles', gmail: '📧 Email threads' };
    const typeLines = Object.entries(stats.byType || {}).map(
        ([type, v]) => `• ${labels[type] || type}: ${v.documents.toLocaleString()} (${v.words.toLocaleString()} words)`
    );
    const last = stats.lastSync;
    const lastLine = last?.finishedAt ? `Last full sync: ${formatEt(last.finishedAt)} ET` : stats.lastIndexedAt ? `Last indexed: ${formatEt(stats.lastIndexedAt)} ET` : 'Not indexed yet';
    return [
        '*🗄️ Remio Vault*',
        `${stats.documents.toLocaleString()} documents · ${stats.chunks.toLocaleString()} chunks · ${formatBytes(stats.dbBytes)}`,
        ...typeLines,
        `_${lastLine} · drop files in ~/Desktop/Remio or here_`,
    ].join('\n');
}

function formatVaultSource(s) {
    const label = escapeMrkdwn(clip(s.title || 'Untitled', 120));
    const where = String(s.pathOrUrl || '');
    const meta = s.sourceType === 'gmail' ? [s.account, s.live ? 'live' : ''].filter(Boolean).join(' · ') : '';
    if (/^https?:\/\//i.test(where)) return `[${s.n}] ${s.sourceType === 'gmail' ? '📧 ' : ''}<${where}|${label}>${meta ? ` _${escapeMrkdwn(meta)}_` : ''}`;
    const shortPath = where.replace(/^\/Users\/justinevans\//, '~/');
    return `[${s.n}] ${label}${shortPath ? ` — \`${escapeMrkdwn(clip(shortPath, 120))}\`` : ''}`;
}

async function answerFromVault(channel, threadTs, question, { preferEmail = false } = {}) {
    if (!question) {
        await reply(channel, threadTs, preferEmail ? '🤔 What should I search your email for?' : '🤔 What should I look up in your Remio Vault?');
        return;
    }
    const { answer, sources } = await lazy.remio().askVault(question, { preferEmail });
    const sourceLines = sources.slice(0, 8).map(formatVaultSource).join('\n');
    const answerText = clip(answer, SECTION_TEXT_LIMIT);
    const blocks = [mrkdwnSection(answerText)];
    if (sourceLines) blocks.push(contextBlock(clip(`*Sources*\n${sourceLines}`, SECTION_TEXT_LIMIT)));
    await reply(channel, threadTs, `🗄️ ${answer}`, blocks);
}

async function clipUrlForHq(channel, threadTs, url, note = '') {
    const cleanUrl = String(url).replace(/&amp;/g, '&');
    try {
        const res = await lazy.remio().clipUrlToVault(cleanUrl, { note });
        await reply(
            channel,
            threadTs,
            `📎 Clipped *${escapeMrkdwn(res.title)}* into your Remio Vault (${res.wordCount.toLocaleString()} words).${note ? `\n📝 ${escapeMrkdwn(clip(note, 300))}` : ''}`
        );
    } catch (e) {
        await reply(channel, threadTs, `⚠️ Couldn't clip ${cleanUrl}: ${clip(e.message || String(e), 300)}`);
    }
}

/** Direct (no-LLM) Remio commands. Returns true when handled. */
async function handleRemioCommand(channel, threadTs, text) {
    if (/^(?:remio|vault)(?:\s+stats)?$/i.test(text)) {
        await reply(channel, threadTs, formatVaultStats(lazy.remio().getVaultStats()));
        return true;
    }
    if (/^(?:remio|vault)\s+sync$/i.test(text)) {
        await reply(channel, threadTs, '🔄 Syncing your Remio Vault…');
        const res = await lazy.remio().runRemioSync();
        const f = res.files || {};
        const h = res.huddles || {};
        const g = res.gmail || {};
        const lines = [
            `✅ Remio sync done in ${Math.round((res.durationMs || 0) / 1000)}s`,
            f.error
                ? `• Files: ⚠️ ${escapeMrkdwn(clip(f.error, 200))}`
                : `• Files: ${f.indexed || 0} indexed · ${f.unchanged || 0} unchanged · ${f.pruned || 0} pruned${f.failed ? ` · ${f.failed} failed` : ''}`,
            h.error
                ? `• Huddles: ⚠️ ${escapeMrkdwn(clip(h.error, 200))}`
                : h.skipped
                  ? `• Huddles: skipped (${escapeMrkdwn(h.skipped)})`
                  : `• Huddles: ${h.indexed || 0} indexed · ${h.unchanged || 0} unchanged${h.failed ? ` · ${h.failed} failed` : ''}`,
            g.error
                ? `• Email: ⚠️ ${escapeMrkdwn(clip(g.error, 200))}`
                : `• Email (${g.accounts || 0} accounts): ${g.indexed || 0} indexed · ${g.unchanged || 0} unchanged · ${g.skipped || 0} skipped · ${g.pruned || 0} pruned${g.failed ? ` · ${g.failed} failed` : ''}`,
        ];
        await reply(channel, threadTs, lines.join('\n'));
        return true;
    }
    const clipMatch =
        text.match(/^(?:save|clip|bookmark)\s+<?(https?:\/\/[^>\s|]+)(?:\|[^>]+)?>?(?:\s+([\s\S]*))?$/i) ||
        text.match(/^<?(https?:\/\/[^>\s|]+)(?:\|[^>]+)?>?$/);
    if (clipMatch) {
        await clipUrlForHq(channel, threadTs, clipMatch[1], String(clipMatch[2] || '').trim());
        return true;
    }
    const emailMatch = text.match(/^(?:emails?|gmail|inbox)\s+(?:search\s+|find\s+|about\s+)?(.+)$/i);
    if (emailMatch) {
        await answerFromVault(channel, threadTs, emailMatch[1].trim(), { preferEmail: true });
        return true;
    }
    const askMatch = text.match(/^(?:remio|vault)\s+(.+)$/i);
    if (askMatch) {
        await answerFromVault(channel, threadTs, askMatch[1].trim());
        return true;
    }
    return false;
}

function sanitizeDropFilename(name) {
    const base = path.basename(String(name || '')).normalize('NFC');
    const ext = path.extname(base).toLowerCase();
    const stem = path
        .basename(base, path.extname(base))
        .replace(/[^\w.\- ()&,+]+/g, '_')
        .replace(/^[.\s_]+/, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
    return `${stem || `slack-file-${Date.now()}`}${ext}`;
}

async function downloadSlackFile(url) {
    const tokens = [process.env.SLACK_BOT_TOKEN, process.env.SLACK_USER_TOKEN].filter(Boolean);
    let lastErr = 'no Slack token';
    for (const token of tokens) {
        try {
            const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000) });
            if (!resp.ok) {
                lastErr = `HTTP ${resp.status}`;
                continue;
            }
            // Slack answers unauthorized file downloads with a 200 HTML login page.
            if (/text\/html/i.test(String(resp.headers.get('content-type') || ''))) {
                lastErr = 'Slack returned a login page (missing files:read scope?)';
                continue;
            }
            return Buffer.from(await resp.arrayBuffer());
        } catch (e) {
            lastErr = e.message || String(e);
        }
    }
    throw new Error(lastErr);
}

/** Save Justin's dropped .pdf/.docx/.md/.txt files into ~/Desktop/Remio and index them. */
async function handleRemioFileDrop(event) {
    const remio = lazy.remio();
    const channel = event.channel;
    const threadTs = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    const saved = [];
    for (const f of event.files || []) {
        const filename = sanitizeDropFilename(f.name || f.title);
        const ext = path.extname(filename).toLowerCase();
        if (!REMIO_DROP_EXTS.has(ext)) continue;
        if (remio.isBlockedName(filename)) {
            await reply(channel, threadTs, `🚫 *${escapeMrkdwn(filename)}* matches a payroll/report pattern — not saved to the Remio Vault.`);
            continue;
        }
        if (Number(f.size) > REMIO_MAX_DROP_BYTES) {
            await reply(channel, threadTs, `⚠️ *${escapeMrkdwn(filename)}* is over 15 MB — not saved to the Remio Vault.`);
            continue;
        }
        const url = f.url_private_download || f.url_private;
        if (!url) continue;
        try {
            const buf = await downloadSlackFile(url);
            fs.mkdirSync(remio.DROP_DIR, { recursive: true });
            fs.writeFileSync(path.join(remio.DROP_DIR, filename), buf);
            saved.push(filename);
        } catch (e) {
            console.error(`[Slack HQ] Remio file drop failed for ${filename}:`, e.message || e);
            await reply(channel, threadTs, `⚠️ Couldn't save *${escapeMrkdwn(filename)}*: ${escapeMrkdwn(clip(e.message || String(e), 200))}`);
        }
    }
    if (!saved.length) return;
    try {
        await remio.syncLocalFolders();
    } catch (e) {
        console.error('[Slack HQ] Remio index after file drop failed:', e.message || e);
        await reply(channel, threadTs, `⚠️ Saved to ~/Desktop/Remio but indexing failed: ${escapeMrkdwn(clip(e.message || String(e), 200))}`);
        return;
    }
    for (const filename of saved) {
        await reply(channel, threadTs, `📥 Saved & indexed *${escapeMrkdwn(filename)}* into your Remio Vault.`);
    }
}

/** #justin-hq: "post friday roster forms" / "friday roster forms" → all 3 centers; "skillcat login" → refresh SSO; "drain skillcat" → run the SkillCat queue. */
async function handleFirstShiftRosterCommand(channel, threadTs, text) {
    if (/^(?:post\s+)?friday\s+roster\s+forms?$/i.test(text)) {
        const results = await lazy.firstShiftRoster().postAllFridayRosterPrompts({ slackClient: web, force: true });
        const lines = results.map((r) => (r.error ? `⚠️ ${r.center}: ${clip(r.error, 120)}` : `✅ ${r.center}`));
        await reply(channel, threadTs, `📋 Friday First Shift Roster forms posted:\n${lines.join('\n')}`);
        return true;
    }
    if (/^(?:skillcat\s+login|login\s+(?:to\s+)?skillcat|refresh\s+skillcat)$/i.test(text)) {
        lazy.firstShiftRoster()
            .launchSkillcatLoginAndDrain({ slackClient: web, postToHq: (payload) => postToHq({ ...payload, channel }) })
            .catch((e) => console.error('[Slack HQ] SkillCat login failed:', e.message || e));
        return true;
    }
    if (/^drain\s+skillcat(?:\s+queue)?$/i.test(text)) {
        const fsr = lazy.firstShiftRoster();
        const n = fsr.queueLength();
        if (!n) {
            await reply(channel, threadTs, '✅ SkillCat queue is empty — nothing to drain.');
            return true;
        }
        await reply(channel, threadTs, `🔁 Draining ${n} queued SkillCat action(s) (exits first, then enrollments)…`);
        fsr.drainSkillcatQueue({ slackClient: web, postToHq: (payload) => postToHq({ ...payload, channel }) }).catch((e) =>
            console.error('[Slack HQ] SkillCat drain failed:', e.message || e)
        );
        return true;
    }
    return false;
}

/** #justin-hq: "which module this friday" / "curriculum schedule" → preview; "post module print reminder" → force-post to #program. */
async function handleCurriculumPrintCommand(channel, threadTs, text) {
    if (/^(?:which\s+module(?:\s+this\s+friday|\s+next\s+week)?|module\s+print\s+schedule|curriculum\s+(?:print\s+)?schedule)$/i.test(text)) {
        const cpr = lazy.curriculumPrintReminder();
        const info = cpr.getModuleForFriday(cpr.resolveTargetFriday(cpr.todayEt()));
        const schedule = cpr.getUpcomingSchedule(8);
        await reply(
            channel,
            threadTs,
            `🖨️ *This Friday (${info.friday}):* Module ${info.module.num}: ${escapeMrkdwn(info.module.title)} ` +
                `(classes ${info.classWeekMonday} – ${info.classWeekFriday})\n\n*Upcoming 8-week print schedule (Modules 1–6, 8, 9 — no Module 7):*\n` +
                cpr.formatScheduleText(schedule)
        );
        return true;
    }
    if (/^(?:post|send)\s+(?:friday\s+)?(?:module|curriculum)\s+print\s+reminder$/i.test(text)) {
        try {
            const res = await lazy.curriculumPrintReminder().postFridayCurriculumPrintReminder({ force: true });
            await reply(
                channel,
                threadTs,
                `✅ Posted the curriculum print reminder (Module ${res.module.num}: ${escapeMrkdwn(res.module.title)}) to <#${res.channel}>.`
            );
        } catch (e) {
            await reply(channel, threadTs, `⚠️ Curriculum print reminder failed: ${clip(e.message || String(e), 200)}`);
        }
        return true;
    }
    return false;
}

/** #justin-hq: "recent exits" / "program exits" / "rn exits" / "fs exits" / "check exits" → alert any new FS/RN exits + list the last 7 days. */
async function handleProgramExitsCommand(channel, threadTs, text) {
    if (!/^(?:recent\s+exits|program\s+exits|rn\s+(?:and\s+fs\s+)?exits|fs\s+(?:and\s+rn\s+)?exits|check\s+exits)$/i.test(text)) return false;
    try {
        const pea = lazy.programExitAlerts();
        const res = await pea.checkAndAlertProgramExits({ slackClient: web });
        const prefix = res.alerted ? `✅ Posted alert for ${res.alerted} new exit(s).\n` : res.skipped ? `⚠️ Exit alert skipped (${escapeMrkdwn(res.reason)}).\n` : '';
        await reply(channel, threadTs, `${prefix}${pea.getRecentExitsSummary(7)}`);
    } catch (e) {
        await reply(channel, threadTs, `⚠️ Program exits check failed: ${clip(e.message || String(e), 200)}`);
    }
    return true;
}

/** #justin-hq: "pre-orientation check" → 3-center summary here; "post orientation check" → live cards to 3 center ops channels + #t90-reentry-nav-ops. */
async function handlePreOrientationCommand(channel, threadTs, text) {
    if (/^(?:pre[- ]?orientation\s+check|orientation\s+(?:gate\s+)?check|wednesday\s+orientation\s+check)$/i.test(text)) {
        try {
            const poc = lazy.preOrientationCheck();
            const audit = await poc.loadAudit({ refresh: true });
            if (!audit) {
                await reply(channel, threadTs, '⚠️ No Pre-Orientation audit found — run the supervision report first.');
                return true;
            }
            const msgs = poc.buildAllMessages(audit, 'manual');
            for (const c of msgs.centers) await reply(channel, threadTs, `Pre-Orientation Check — ${c.label}`, c.blocks);
            await reply(channel, threadTs, 'Statewide Pre-Orientation Roll-Up', msgs.statewide.blocks);
        } catch (e) {
            await reply(channel, threadTs, `⚠️ Pre-Orientation check failed: ${clip(e.message || String(e), 200)}`);
        }
        return true;
    }
    if (/^(?:post|send)\s+(?:pre[- ]?)?orientation\s+check$/i.test(text)) {
        try {
            const res = await lazy.preOrientationCheck().runPreOrientationCheck({ mode: 'manual', force: true, slackClient: web, includeJustinHq: false });
            if (res.skipped) {
                await reply(channel, threadTs, `⚠️ Pre-Orientation check skipped (${res.reason}).`);
                return true;
            }
            const lines = res.posted.map((p) => `✅ ${escapeMrkdwn(p.label)} → <#${p.channel}>`).concat(res.errors.map((e) => `⚠️ ${escapeMrkdwn(e)}`));
            await reply(channel, threadTs, `🚦 Pre-Orientation Gate 1 & Queue cards posted (report ${escapeMrkdwn(res.reportDate)}):\n${lines.join('\n')}`);
        } catch (e) {
            await reply(channel, threadTs, `⚠️ Pre-Orientation post failed: ${clip(e.message || String(e), 200)}`);
        }
        return true;
    }
    return false;
}

/** #justin-hq: "changelog" / "daily changelog" / "today's changelog" → today's bulleted changelog. */
async function handleChangelogCommand(channel, threadTs, text) {
    if (!/^(?:k2\s+(?:daily\s+)?(?:update|digest|brief|recap|status)|(?:today'?s\s+)?(?:daily\s+)?(?:change\s?log|update|digest|recap)|what\s+(?:changed|did\s+we\s+do|did\s+you\s+work\s+on)\s+today\??)$/i.test(text)) return false;
    try {
        const res = await lazy.dailyChangelog().buildDailyChangelog({});
        const md = String(res.markdown || '').trim() || '_No changes recorded in the last 24h._';
        const slackText = md.replace(/^#{1,6}\s+(.*)$/gm, '*$1*').replace(/\*\*(.+?)\*\*/g, '*$1*');
        await reply(channel, threadTs, clip(slackText, 3900));
    } catch (e) {
        await reply(channel, threadTs, `⚠️ Changelog failed: ${clip(e.message || String(e), 200)}`);
    }
    return true;
}

async function handleCommand(event, text) {
    const channel = event.channel;
    const threadTs = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
    if (/^(todos?|list|tasks|to-?dos)$/i.test(text.trim())) {
        await postTaskList(channel, threadTs);
        return;
    }
    if (await handleRemioCommand(channel, threadTs, text.trim())) return;
    if (await handleFirstShiftRosterCommand(channel, threadTs, text.trim())) return;
    if (await handleCurriculumPrintCommand(channel, threadTs, text.trim())) return;
    if (await handlePreOrientationCommand(channel, threadTs, text.trim())) return;
    if (await handleProgramExitsCommand(channel, threadTs, text.trim())) return;
    if (await handleChangelogCommand(channel, threadTs, text.trim())) return;
    const [tasks, people] = await Promise.all([fetchPendingTasks(), getStaffDirectory()]);
    let intent;
    try {
        intent = await interpretCommand(text, tasks, people);
    } catch (e) {
        console.error('[Slack HQ] Command interpretation failed:', e.message || e);
        await reply(channel, threadTs, `⚠️ Couldn't process that (${clip(e.message || String(e), 200)}).`);
        return;
    }
    try {
        await runIntent(intent, text, { channel, threadTs, tasks, people });
    } catch (e) {
        console.error(`[Slack HQ] Intent ${intent.intent} failed:`, e.message || e);
        await reply(channel, threadTs, `⚠️ ${intent.intent} failed: ${clip(e.message || String(e), 300)}`);
    }
}

async function handleMeetingConfirm(body, action, withInvite) {
    const lockKey = `meeting:${body.message?.ts}`;
    if (inFlightActions.has(lockKey)) return;
    inFlightActions.add(lockKey);
    try {
        const data = safeJsonParse(action.value, null);
        if (!data || !data.summary || !data.startIso) {
            await updateMessageStatus(body, { removeBlockIds: ['hq_meeting_actions'], statusText: '⚠️ Meeting details were unreadable — nothing created.' });
            return;
        }
        await updateMessageStatus(body, { removeBlockIds: ['hq_meeting_actions'], statusText: '⏳ Creating event…' });
        const res = await lazy.google().createTurn90CalendarEvent({
            summary: data.summary,
            startIso: data.startIso,
            durationMinutes: data.durationMinutes,
            attendeeEmails: withInvite ? data.attendeeEmails || [] : [],
        });
        const status = res.ok
            ? `✅ Created${res.htmlLink ? ` — <${res.htmlLink}|open in Calendar>` : ''}. ${
                  withInvite && (data.attendeeEmails || []).length ? `Invites sent to ${data.attendeeEmails.join(', ')}.` : 'No invites sent.'
              }`
            : `⚠️ Calendar event failed: ${escapeMrkdwn(res.error || 'unknown error')}`;
        await updateMessageStatus(body, { removeBlockIds: ['hq_meeting_actions'], statusText: status });
    } finally {
        inFlightActions.delete(lockKey);
    }
}

// ---------------------------------------------------------------------------
// Socket Mode wiring
// ---------------------------------------------------------------------------
async function onMessage({ event, ack }) {
    await ack();
    try {
        if (!event || event.bot_id || event.subtype === 'bot_message') return;
        if (event.subtype && !['thread_broadcast', 'file_share'].includes(event.subtype)) return;
        const isThreadReply = Boolean(event.thread_ts && event.thread_ts !== event.ts);

        // #t90-master-ops (Justin + Amy): Master Supervision Report Q&A only — zero classroom evaluations.
        // This is the ONLY place Amy is served; it must stay above the isExcludedUser() guard below.
        const masterCh = lazy.centerOps().getMasterOpsChannelId();
        if (masterCh && event.channel === masterCh) {
            const co = lazy.centerOps();
            if (event.user !== co.JUSTIN_USER_ID && event.user !== co.AMY_USER_ID) return;
            const botMentioned = String(event.text || '').includes('<@' + co.BOT_USER_ID + '>');
            const otherHumanMentioned = [...String(event.text || '').matchAll(/<@(U[A-Z0-9]+)>/g)].some((m) => m[1] !== co.BOT_USER_ID);
            const text = String(event.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
            // Quiet bot: without an explicit @bot mention, only answer question-like thread replies that aren't
            // addressed to another human.
            if (!botMentioned) {
                if (!isThreadReply) return;
                if (otherHumanMentioned) return;
                if (!/(\?|\b(?:who|what|why|which|where|when|how|show|list|check|tell|give|pull|are|is|did|does|can)\b)/i.test(text)) return;
            }
            if (alreadySeen('msg:' + event.channel + ':' + event.ts)) return;
            if (!text) return;
            const threadTs = event.thread_ts || event.ts;
            const ct = isThreadReply ? co.findCenterThread(event.channel, event.thread_ts) : null;
            const placeholder = await reply(event.channel, threadTs, '🔎 Checking the master supervision reports…');
            try {
                const reportDate = ct?.reportDate || co.findLatestReportDate();
                if (!reportDate) {
                    await web.chat.update({ channel: event.channel, ts: placeholder.ts, text: 'ℹ️ No supervision report found yet.' });
                    return;
                }
                const threadContext = isThreadReply ? await fetchThreadContextNamed(event.channel, event.thread_ts, event.ts) : '';
                const answer = await answerCenterQuestion({
                    center: null,
                    reportDate,
                    question: text,
                    threadContext,
                    evalJob: null,
                    includeEvaluations: false,
                    askerLabel: isJustin(event.user) ? 'Justin' : 'Amy',
                });
                await web.chat.update({ channel: event.channel, ts: placeholder.ts, text: clip(markdownToMrkdwn(answer), 12000) });
            } catch (e) {
                console.error('[Slack HQ] Master Ops Q&A failed:', e.message || e);
                await web.chat
                    .update({ channel: event.channel, ts: placeholder.ts, text: `⚠️ Couldn't answer that: ${clip(e.message || String(e), 300)}` })
                    .catch(() => {});
            }
            return;
        }

        if (isExcludedUser(event.user)) return; // Amy is never served anywhere else (#justin-hq, DMs, #t90-*-ops)

        // #t90-*-ops: Directors' thread replies on flag / eval cards (Q&A + 2-tier corrections).
        const center = getCenterForChannel(event.channel);
        if (center) {
            if (!canActInCenter(center, event.user)) return;
            // First Shift centers: a top-level "friday form" / "roster" / "new participant form" re-posts the roster card.
            if (!isThreadReply && FS_ROSTER_CENTER_KEYS.has(center.key)) {
                const cleaned = String(event.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
                if (FS_ROSTER_TRIGGER_RE.test(cleaned)) {
                    if (alreadySeen(`msg:${event.channel}:${event.ts}`)) return;
                    await lazy.firstShiftRoster().postFridayRosterPrompt(center.key, { slackClient: web, force: true });
                    return;
                }
                // "monday sign off" / "pay sign off" re-posts that center's prior-week Points & Pay Sign-Off card.
                if (FS_PAY_SIGNOFF_TRIGGER_RE.test(cleaned)) {
                    if (alreadySeen(`msg:${event.channel}:${event.ts}`)) return;
                    try {
                        await lazy.mondayPaySignoff().postCenterCard(center.key, { slackClient: web, force: true });
                    } catch (e) {
                        console.error('[Slack HQ] Pay sign-off re-post failed:', e.data?.error || e.message || e);
                        await reply(event.channel, event.ts, `⚠️ Couldn't load the pay sign-off card: ${clip(e.message || String(e), 300)}`).catch(() => {});
                    }
                    return;
                }
            }
            if (!isThreadReply) return;
            if (alreadySeen(`msg:${event.channel}:${event.ts}`)) return;
            const text = String(event.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
            if (text) await handleCenterThreadReply(event, text, center);
            return;
        }

        if (!isJustin(event.user)) return;
        if (alreadySeen(`msg:${event.channel}:${event.ts}`)) return;

        const hq = await getHqChannelId();
        const inScope = event.channel === hq || event.channel_type === 'im';
        if (!inScope) return;

        const text = String(event.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
        if (event.files?.length) {
            await handleRemioFileDrop(event);
            if (!text) return;
        }
        if (!text) return;

        if (isThreadReply) {
            // Combined Roll-Up thread → all-centers Q&A.
            const ct = lazy.centerOps().findCenterThread(event.channel, event.thread_ts);
            if (ct && (await handleCenterThreadReply(event, text, null, ct))) return;
            const handled = await handleThreadReply(event, text);
            if (handled) return;
        }
        await handleCommand(event, text);
    } catch (e) {
        console.error('[Slack HQ] message handler error:', e.message || e);
    }
}

async function onAppHomeOpened({ event, ack }) {
    await ack();
    if (!event || !isJustin(event.user) || event.tab !== 'home') return;
    publishHomeTab({ force: true });
}

/**
 * Returns true when the interaction was a First Shift Roster one (already acked + handled).
 * view_submission: sync authorization + validation BEFORE ack (inline errors), then the pipeline runs async.
 * block_actions: ack immediately, then views.open (trigger_id must be used within 3s) / views.update / status update.
 */
async function handleFirstShiftRosterInteraction(body, ack) {
    const fsr = lazy.firstShiftRoster();
    if (body.type === 'view_submission' && fsr.isRosterCallback(body.view?.callback_id)) {
        let prepared;
        try {
            prepared = fsr.prepareRosterSubmission(body);
        } catch (e) {
            console.error('[Slack HQ] Roster submission validation failed:', e.message || e);
            await ack();
            return true;
        }
        if (prepared.errors) {
            await ack({ response_action: 'errors', errors: prepared.errors });
            return true;
        }
        await ack();
        prepared.run({ slackClient: web, postToHq }).catch((e) => {
            console.error('[Slack HQ] First Shift roster submission failed:', e.data?.error || e.message || e);
            postToHq({ text: `⚠️ First Shift roster submission failed: ${clip(e.data?.error || e.message || String(e), 300)}` }).catch(() => {});
        });
        return true;
    }
    if (body.type === 'block_actions') {
        const actions = (body.actions || []).filter((a) => String(a.action_id || '').startsWith('fs_roster_'));
        if (!actions.length) return false;
        await ack();
        for (const action of actions) {
            try {
                await fsr.handleRosterBlockAction(body, action, { slackClient: web });
            } catch (e) {
                console.error(`[Slack HQ] Roster action ${action.action_id} failed:`, e.data?.error || e.message || e);
            }
        }
        return true;
    }
    return false;
}

/**
 * Returns true when the interaction was a Monday Points & Pay Sign-Off one (already acked + handled).
 * view_submission: sync authorization + RecordID=Points validation BEFORE ack (inline errors), then the save runs async.
 * block_actions: ack immediately, then views.open (trigger_id must be used within 3s) / sign-off + chat.update.
 */
async function handleMondayPaySignoffInteraction(body, ack) {
    const mps = lazy.mondayPaySignoff();
    if (body.type === 'view_submission' && mps.isPaySignoffCallback(body.view?.callback_id)) {
        let prepared;
        try {
            prepared = mps.preparePaySignoffSubmission(body);
        } catch (e) {
            console.error('[Slack HQ] Pay sign-off validation failed:', e.message || e);
            await ack();
            return true;
        }
        if (prepared.errors) {
            await ack({ response_action: 'errors', errors: prepared.errors });
            return true;
        }
        await ack();
        prepared.run({ slackClient: web, postToHq }).catch((e) => {
            console.error('[Slack HQ] Pay sign-off submission failed:', e.data?.error || e.message || e);
            postToHq({ text: `⚠️ First Shift pay sign-off failed: ${clip(e.data?.error || e.message || String(e), 300)}` }).catch(() => {});
        });
        return true;
    }
    if (body.type === 'block_actions') {
        const actions = (body.actions || []).filter((a) => mps.isPaySignoffAction(a.action_id));
        if (!actions.length) return false;
        await ack();
        for (const action of actions) {
            const lockKey = `${action.action_id}:${action.value}:${body.message?.ts || ''}`;
            if (inFlightActions.has(lockKey)) continue;
            inFlightActions.add(lockKey);
            try {
                await mps.handlePaySignoffBlockAction(body, action, { slackClient: web, postToHq });
            } catch (e) {
                console.error(`[Slack HQ] Pay sign-off action ${action.action_id} failed:`, e.data?.error || e.message || e);
                postToHq({ text: `⚠️ First Shift pay sign-off action failed: ${clip(e.data?.error || e.message || String(e), 300)}` }).catch(() => {});
            } finally {
                inFlightActions.delete(lockKey);
            }
        }
        return true;
    }
    return false;
}

async function onInteractive({ body, ack }) {
    if (!body || isExcludedUser(body.user?.id)) {
        await ack();
        return;
    }
    // First Shift Friday Roster forms — center members (and Justin) only; handled BEFORE the Justin-only gate.
    if (await handleFirstShiftRosterInteraction(body, ack)) return;
    // Monday Points & Pay Sign-Off — center members (and Justin) only; handled BEFORE the Justin-only gate.
    if (await handleMondayPaySignoffInteraction(body, ack)) return;
    // ✓ Handled resolution modal — center members (and Justin); handled BEFORE the Justin-only gate.
    if (await handleCenterFlagModalSubmission(body, ack)) return;
    if (!isJustin(body.user?.id)) {
        // Center Directors may only use ✓ Handled / ✏️ Correct Report on flag cards in their own #t90-*-ops channel.
        await ack();
        if (body.type !== 'block_actions') return;
        for (const action of body.actions || []) {
            if (action.action_id !== 'center_flag_handled' && action.action_id !== 'center_flag_correct') continue;
            const lockKey = `${action.action_id}:${action.value}:${body.message?.ts || ''}`;
            if (inFlightActions.has(lockKey)) continue;
            inFlightActions.add(lockKey);
            try {
                await handleCenterFlagAction(body, action);
            } catch (e) {
                console.error(`[Slack HQ] Action ${action.action_id} failed:`, e.data?.error || e.message || e);
            } finally {
                inFlightActions.delete(lockKey);
            }
        }
        return;
    }

    if (body.type === 'view_submission') {
        const cb = body.view?.callback_id;
        if (cb === 'hq_add_task_modal') {
            const values = body.view.state?.values || {};
            const title = cleanTaskTitle(values.title?.value?.value);
            if (!title) {
                await ack({ response_action: 'errors', errors: { title: 'Enter a task title.' } });
                return;
            }
            await ack();
            const areaId = values.area?.value?.selected_option?.value || null;
            try {
                const task = await createTask({ title, areaId });
                scheduleHomeRefresh(0);
                const area = areaId ? getWorkAreaById(areaId) : classifyTaskArea(task);
                const intro = `➕ Added *${escapeMrkdwn(task.title)}* → ${getAreaEmoji(area.id)} ${escapeMrkdwn(area.name)}`;
                await postToHq({ text: `Added task: ${task.title}`, blocks: [mrkdwnSection(intro, button('✓ Done', 'hq_complete_task', task.id))] });
            } catch (e) {
                console.error('[Slack HQ] Add task failed:', e.message || e);
                await postToHq({ text: `⚠️ Could not add "${title}": ${e.message || e}` }).catch(() => {});
            }
            return;
        }
        if (cb === 'hq_edit_job_modal') {
            const submitted = body.view.state?.values || {};
            if (submitted.title && !submitted.text) {
                // Blog post / social schedule modal: title is required, excerpt & social posts are optional.
                if (!String(submitted.title.value?.value || '').trim()) {
                    await ack({ response_action: 'errors', errors: { title: 'Title cannot be empty.' } });
                    return;
                }
                await ack();
                handleEditJobSubmission(body.view).catch((e) => console.error('[Slack HQ] Edit save failed:', e.message || e));
                return;
            }
            const text = String(submitted.text?.value?.value || '').trim();
            if (!text) {
                await ack({ response_action: 'errors', errors: { text: 'The draft cannot be empty.' } });
                return;
            }
            await ack();
            handleEditJobSubmission(body.view).catch((e) => console.error('[Slack HQ] Edit save failed:', e.message || e));
            return;
        }
        await ack();
        return;
    }

    await ack();
    if (body.type !== 'block_actions') return;

    for (const action of body.actions || []) {
        const lockKey = `${action.action_id}:${action.value}:${body.message?.ts || 'home'}`;
        if (inFlightActions.has(lockKey)) continue;
        inFlightActions.add(lockKey);
        try {
            switch (action.action_id) {
                case 'hq_complete_task': {
                    await completeTasks([action.value]);
                    // Pinned board auto-sync is retired: update the clicked message in place instead.
                    if (action.block_id === GAP_NUDGE_ACTIONS_BLOCK_ID && body.message) {
                        await updateMessageStatus(body, { removeBlockIds: [GAP_NUDGE_ACTIONS_BLOCK_ID], statusText: '✅ Done' });
                    } else if (body.container?.type === 'message' && body.message) {
                        await updateMessageStatus(body, { removeBlockIds: [], replaceBlocks: markTaskRowDone(body.message.blocks, action.value) });
                    }
                    break;
                }
                case 'hq_snooze_nudge':
                    await handleSnoozeGapNudge(body, action);
                    break;
                case 'hq_refresh_home':
                    await publishHomeTab({ force: true });
                    break;
                case 'hq_open_add_task_modal':
                    await web.views.open({ trigger_id: body.trigger_id, view: buildAddTaskModal() });
                    break;
                case 'hq_approve_job':
                    await handleApproveJob(body, action);
                    break;
                case 'hq_edit_job':
                    await handleOpenEditJob(body, action);
                    break;
                case 'hq_skip_job':
                    await handleSkipJob(body, action);
                    break;
                case 'hq_rerun_add_trello':
                    await handleRerunAddTrello(body, action);
                    break;
                case 'hq_stage_brief_slack':
                    await handleStageBriefSlack(body, action);
                    break;
                case 'hq_letterly_task_add':
                case 'hq_letterly_task_add_all':
                case 'hq_letterly_task_skip':
                case 'hq_letterly_task_skip_all':
                    await handleLetterlyTaskAction(body, action);
                    break;
                case 'hq_confirm_meeting_invite':
                    await handleMeetingConfirm(body, action, true);
                    break;
                case 'hq_confirm_meeting_no_invite':
                    await handleMeetingConfirm(body, action, false);
                    break;
                case 'dispatch_center_flags':
                    await handleDispatchCenterFlags(body, action);
                    break;
                case 'center_flag_handled':
                case 'center_flag_correct':
                    await handleCenterFlagAction(body, action);
                    break;
                case 'hq_cancel_meeting':
                    await updateMessageStatus(body, { removeBlockIds: ['hq_meeting_actions'], statusText: '❌ Cancelled — nothing created.' });
                    break;
                default:
                    break;
            }
        } catch (e) {
            console.error(`[Slack HQ] Action ${action.action_id} failed:`, e.data?.error || e.message || e);
        } finally {
            inFlightActions.delete(lockKey);
        }
    }
}

function startRealtimeListeners() {
    if (!supabase) return;
    try {
        supabase
            .channel('slack-hq-agent-jobs')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_jobs' }, (payload) => {
                if (payload?.new?.status === 'needs_approval') {
                    setTimeout(() => syncNeedsYouToSlackHq(), 500);
                    if (!BRIEF_JOB_TYPES.includes(payload.new.job_type) || payload.new.job_type === 'liturgy_brief' || payload.new.job_type === 'daily_changelog') scheduleTrelloApprovalSync();
                }
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'agent_jobs' }, (payload) => {
                const row = payload?.new;
                if (row?.status === 'needs_approval' && !row.output_payload?.slackHqMessageTs) setTimeout(() => syncNeedsYouToSlackHq(), 500);
            })
            .subscribe((status) => {
                if (status === 'SUBSCRIBED') console.log('[Slack HQ] Realtime agent_jobs listener active.');
            });
        supabase
            .channel('slack-hq-tasks')
            .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, () => scheduleHomeRefresh(3000))
            .subscribe();
    } catch (e) {
        console.warn('[Slack HQ] Realtime unavailable; relying on 20s polling:', e.message || e);
    }
}

async function startSlackHq() {
    if (started) return;
    const botToken = process.env.SLACK_BOT_TOKEN;
    const appToken = process.env.SLACK_APP_TOKEN;
    if (!botToken || !appToken) {
        console.log('[Slack HQ] SLACK_BOT_TOKEN / SLACK_APP_TOKEN not set — Slack HQ disabled.');
        return;
    }
    if (!supabase) {
        console.log('[Slack HQ] Supabase not configured — Slack HQ disabled.');
        return;
    }
    started = true;

    const { WebClient } = require('@slack/web-api');
    const { SocketModeClient, LogLevel } = require('@slack/socket-mode');
    web = new WebClient(botToken);
    socket = new SocketModeClient({ appToken, logLevel: LogLevel ? LogLevel.WARN : undefined });

    socket.on('message', onMessage);
    socket.on('app_home_opened', onAppHomeOpened);
    socket.on('interactive', onInteractive);
    socket.on('error', (e) => {
        // Socket Mode WebSocket drops are routine (Slack recycles connections); the client auto-reconnects.
        if (e?.code === 'slack_socket_mode_websocket_error' || e?.name === 'SMWebsocketError') {
            console.warn(`[Slack HQ] Transient WebSocket close (auto-reconnecting)${e?.message ? `: ${String(e.message).split('\n')[0].slice(0, 160)}` : ''}`);
            return;
        }
        console.error('[Slack HQ] Socket error:', e?.message || e);
    });

    try {
        await socket.start();
        console.log('[Slack HQ] Socket Mode connected.');
    } catch (e) {
        console.error('[Slack HQ] Socket Mode failed to start:', e?.data?.error || e?.message || e);
        started = false;
        web = null;
        socket = null;
        return;
    }

    await getHqChannelId();
    publishHomeTab({ force: true });
    // Pinned To-Do board is no longer auto-posted/synced (see syncPinnedTodoBoard — manual-only).
    startRealtimeListeners();
    syncNeedsYouToSlackHq();
    sweepTimer = setInterval(() => syncNeedsYouToSlackHq(), NEEDS_YOU_INTERVAL_MS);
    if (sweepTimer.unref) sweepTimer.unref();
}

module.exports = {
    startSlackHq,
    publishHomeTab,
    syncPinnedTodoBoard,
    syncNeedsYouToSlackHq,
    getHqChannelId,
    postGapNudgeCard,
    postCenterOpsRollup,
    loadEvaluationRows,
    transitionJob, // reviewer-decision gate (exported for offline tests)
};
