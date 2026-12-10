// Important To-Do SMS / iMessage nudges.
// Every 30 min during 8:30 AM–8:00 PM America/New_York, texts Justin a calm, short
// list of the top 1–3 urgent pending tasks (high priority, due today, or overdue).
// Guardrails (persisted in state.json under `todoNudges`):
//   - max 1 nudge per task per calendar day (Eastern)
//   - min 2 hours between any two nudge texts
//   - respects agent_settings.sms_nudges_enabled (default true)
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { sendIMessage } = require('./imessage');
const { todayEastern } = require('./vault-notes');

const STATE_FILE = path.join(__dirname, 'state.json');
const LITURGY_CONFIG_PATH = '/Users/justinevans/LiturgyApp/config.json';
const MIN_GAP_MS = 2 * 60 * 60 * 1000;
const MAX_ITEMS = 3;
const WINDOW_START_MIN = 8 * 60 + 30; // 8:30 AM ET
const WINDOW_END_MIN = 20 * 60; // 8:00 PM ET

let nudgeRunning = false;
let unconfiguredWarned = false;

function easternMinutesNow(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const h = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const m = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    return h * 60 + m;
}

function isWithinNudgeWindow(date = new Date()) {
    const mins = easternMinutesNow(date);
    return mins >= WINDOW_START_MIN && mins <= WINDOW_END_MIN;
}

/** Justin's number from .env, else LiturgyApp config phone_numbers[0]. Never hardcoded. */
function resolveNudgeTarget() {
    const fromEnv = [process.env.JUSTIN_PHONE_NUMBER, process.env.MY_PHONE_NUMBER, process.env.IMESSAGE_TARGET]
        .map((v) => String(v || '').trim())
        .find(Boolean);
    if (fromEnv) return fromEnv;
    try {
        if (fs.existsSync(LITURGY_CONFIG_PATH)) {
            const cfg = JSON.parse(fs.readFileSync(LITURGY_CONFIG_PATH, 'utf8'));
            const first = Array.isArray(cfg.phone_numbers) ? String(cfg.phone_numbers[0] || '').trim() : '';
            if (first) return first;
        }
    } catch (e) {
        // fall through to unconfigured
    }
    return null;
}

function readState() {
    try {
        if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {}
    return {};
}

/** Re-read state.json right before writing and only replace our own key, so other writers aren't clobbered. */
function writeNudgeState(nudgeState) {
    const onDisk = readState();
    onDisk.todoNudges = nudgeState;
    fs.writeFileSync(STATE_FILE, JSON.stringify(onDisk, null, 2));
}

function getNudgeState(today) {
    const raw = readState().todoNudges || {};
    return {
        date: raw.date === today ? raw.date : today,
        nudgedTaskIds: raw.date === today && Array.isArray(raw.nudgedTaskIds) ? raw.nudgedTaskIds : [],
        lastSentAt: Number(raw.lastSentAt) || 0,
    };
}

async function isNudgingEnabled() {
    // SMS nudges are OFF by default: require BOTH the env opt-in and an explicit agent_settings opt-in.
    if (process.env.ENABLE_SMS_NUDGES !== 'true') return false;
    if (!supabase) return false;
    const { data, error } = await supabase.from('agent_settings').select('*').eq('id', 'default').maybeSingle();
    if (error) return false;
    return data?.sms_nudges_enabled === true;
}

function derivePriority(row) {
    if (row.priority === 'high' || row.priority === 'low') return row.priority;
    const desc = String(row.description || '').toLowerCase();
    if (desc.includes('[🔥 high]') || desc.includes('priority: high')) return 'high';
    if (desc.includes('[🌱 low]') || desc.includes('priority: low')) return 'low';
    return 'medium';
}

function deriveFirstFive(row) {
    if (row.first_five_minutes) return String(row.first_five_minutes).trim();
    const m = String(row.description || '').match(/⚡ First 5 Minutes:\s*(.+)/i);
    return m && m[1] ? m[1].trim() : '';
}

function cleanTitle(title) {
    return String(title || '')
        .replace(/!+/g, '')
        .replace(/#\w[\w-]*/g, '')
        .replace(/\[⏱\s*\d+m\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

async function getUrgentTasks(today) {
    const { data, error } = await supabase
        .from('tasks')
        .select('*')
        .eq('status', 'pending')
        .order('due_date', { ascending: true, nullsFirst: false })
        .limit(500);
    if (error || !Array.isArray(data)) {
        if (error) console.error('[Todo Nudger] Could not load tasks:', error.message);
        return [];
    }

    const urgent = [];
    for (const row of data) {
        if (String(row.description || '').includes('[Calendar Event]')) continue;
        const title = cleanTitle(row.title);
        if (!title) continue;
        const priority = derivePriority(row);
        const dueKey = row.due_date ? todayEastern(new Date(row.due_date)) : null;
        const overdue = Boolean(dueKey && dueKey < today);
        const dueToday = dueKey === today;
        if (priority !== 'high' && !overdue && !dueToday) continue;
        // Rank: overdue → high + due today → due today → high priority
        const rank = overdue ? 0 : priority === 'high' && dueToday ? 1 : dueToday ? 2 : 3;
        urgent.push({
            id: String(row.id),
            title,
            firstFive: deriveFirstFive(row),
            overdue,
            dueToday,
            rank,
            dueMs: row.due_date ? new Date(row.due_date).getTime() : Number.MAX_SAFE_INTEGER,
        });
    }
    urgent.sort((a, b) => a.rank - b.rank || a.dueMs - b.dueMs);
    return urgent;
}

function buildNudgeText(items) {
    const lines = items.map((t) => {
        const tag = t.overdue ? ' (overdue)' : t.dueToday ? ' (today)' : '';
        const starter = t.firstFive ? `\n   Start: ${t.firstFive}` : '';
        return `• ${t.title}${tag}${starter}`;
    });
    const intro = items.length === 1 ? 'Gentle nudge — one thing worth your attention:' : 'Gentle nudge — the few things that matter most right now:';
    return `${intro}\n${lines.join('\n')}\n\nJust pick one and do the first 5 minutes.`;
}

async function runTodoNudge({ force = false } = {}) {
    if (nudgeRunning) return { sent: false, reason: 'already_running' };
    nudgeRunning = true;
    try {
        if (!supabase) return { sent: false, reason: 'no_supabase' };
        if (!force && !isWithinNudgeWindow()) return { sent: false, reason: 'outside_window' };
        if (!(await isNudgingEnabled())) return { sent: false, reason: 'disabled' };

        const target = resolveNudgeTarget();
        if (!target) {
            if (!unconfiguredWarned) {
                console.log('[Todo Nudger] No phone number configured. Set JUSTIN_PHONE_NUMBER (or MY_PHONE_NUMBER / IMESSAGE_TARGET) in mac-daemon/.env to enable To-Do nudges.');
                unconfiguredWarned = true;
            }
            return { sent: false, reason: 'unconfigured' };
        }

        const today = todayEastern();
        const state = getNudgeState(today);
        if (Date.now() - state.lastSentAt < MIN_GAP_MS) return { sent: false, reason: 'min_gap' };

        const already = new Set(state.nudgedTaskIds);
        const items = (await getUrgentTasks(today)).filter((t) => !already.has(t.id)).slice(0, MAX_ITEMS);
        if (items.length === 0) return { sent: false, reason: 'nothing_urgent' };

        const ok = await sendIMessage(target, buildNudgeText(items));
        if (!ok) return { sent: false, reason: 'send_failed' };

        writeNudgeState({
            date: today,
            nudgedTaskIds: [...state.nudgedTaskIds, ...items.map((t) => t.id)].slice(-200),
            lastSentAt: Date.now(),
        });
        console.log(`[Todo Nudger] Sent nudge for ${items.length} task(s): ${items.map((t) => `"${t.title}"`).join(', ')}`);
        return { sent: true, count: items.length };
    } catch (e) {
        console.error('[Todo Nudger] Error:', e.message);
        return { sent: false, reason: 'error', error: e.message };
    } finally {
        nudgeRunning = false;
    }
}

module.exports = {
    runTodoNudge,
    isWithinNudgeWindow,
    resolveNudgeTarget,
    buildNudgeText,
};
