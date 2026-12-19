'use strict';

/**
 * Automated Recurring VR Headset & Staff Check-Ins (Card P5).
 *
 * Reads staff-checkins-config.json and, for every check-in whose scheduled occurrence is due, stages ONE
 * needs_approval `slack_message` card per recipient in Supabase agent_jobs → Trello "Needs Approval (1-Tap)".
 * Nothing is ever auto-sent: Justin approves (or edits in-card / archives) each DM.
 *
 * Dedupe: state.json → recurringStaffCheckins { [checkinId]: { [periodKey]: { stagedAt, jobIds: { recipient: jobId } } } }
 * (sync.js saveState() preserves it) + a Supabase guard on output_payload.checkinKey.
 *
 * Scheduled weekdays 9:05 AM ET in sync.js. Stages up to `leadMinutes` (15) early and catches up for up to
 * `catchUpDays` (3) if the daemon was down at the scheduled time.
 *
 * CLI:
 *   node recurring-staff-checkins.js --list               → config + next occurrence + last staged
 *   node recurring-staff-checkins.js --preview            → what --run-due would stage now (ZERO writes)
 *   node recurring-staff-checkins.js --run-due            → stage everything due now
 *   node recurring-staff-checkins.js --stage-now <id>     → stage <id> immediately for the current period
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const TZ = 'America/New_York';
const CONFIG_PATH = process.env.STAFF_CHECKINS_CONFIG_PATH || path.join(__dirname, 'staff-checkins-config.json');
const STATE_PATH = process.env.MAC_DAEMON_STATE_PATH || path.join(__dirname, 'state.json');
const STATE_KEY = 'recurringStaffCheckins';
const LEAD_MINUTES = 15;
const CATCH_UP_DAYS = 3;
const BANNED_RE = /\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/i;

// ---------------------------------------------------------------------------
// Config + state
// ---------------------------------------------------------------------------
function loadConfig(configPath = CONFIG_PATH) {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.checkins) ? raw.checkins : [];
    return list.filter((c) => c && c.id && c.schedule && Array.isArray(c.recipients));
}

function readState(statePath = STATE_PATH) {
    try {
        return fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) || {} : {};
    } catch (e) {
        console.warn('[Staff Check-Ins] Could not parse state.json:', e.message);
        return null; // unreadable — never overwrite it
    }
}

/** Read-modify-write only our key, atomically, so other modules' state is never clobbered. */
function writeCheckinState(mutator, statePath = STATE_PATH) {
    const state = readState(statePath);
    if (state === null) return false;
    const mine = { ...(state[STATE_KEY] || {}) };
    mutator(mine);
    state[STATE_KEY] = mine;
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
    return true;
}

// ---------------------------------------------------------------------------
// Schedule math (America/New_York)
// ---------------------------------------------------------------------------
function etDay(date) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** UTC instant for dateIso + "HH:MM" in America/New_York (EST/EDT aware). */
function etDateTime(dateIso, hhmm = '09:00') {
    const [h, m] = String(hhmm).split(':').map((x) => Number(x) || 0);
    const t = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
    for (const off of ['-05:00', '-04:00']) {
        const d = new Date(`${dateIso}T${t}${off}`);
        const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
        if (etDay(d) === dateIso && parts === t.slice(0, 5)) return d;
    }
    return new Date(`${dateIso}T${t}-05:00`);
}

function weekdayOf(dateIso) {
    return new Date(`${dateIso}T12:00:00Z`).getUTCDay();
}

function addDays(dateIso, n) {
    const d = new Date(`${dateIso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
    return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

function occursOn(schedule, dateIso) {
    const s = schedule || {};
    if (weekdayOf(dateIso) !== Number(s.weekday)) return false;
    if (s.type === 'weekly') return true;
    if (s.type === 'biweekly') {
        const anchor = s.anchorDate || '2026-12-14';
        const weeks = Math.floor(daysBetween(anchor, dateIso) / 7);
        return ((weeks % 2) + 2) % 2 === 0;
    }
    if (s.type === 'monthly_nth_weekday') {
        const dom = Number(dateIso.slice(8, 10));
        return Math.ceil(dom / 7) === Number(s.nth || 1);
    }
    return false;
}

/** Most recent occurrence whose (time − lead) ≤ now. → { dateIso, at } | null (searches back 62 days). */
function latestOccurrence(schedule, now = new Date(), leadMinutes = LEAD_MINUTES) {
    let day = etDay(now);
    for (let i = 0; i < 62; i++, day = addDays(day, -1)) {
        if (!occursOn(schedule, day)) continue;
        const at = etDateTime(day, schedule.time);
        if (at.getTime() - leadMinutes * 60_000 <= now.getTime()) return { dateIso: day, at };
    }
    return null;
}

function nextOccurrence(schedule, now = new Date()) {
    let day = etDay(now);
    for (let i = 0; i < 62; i++, day = addDays(day, 1)) {
        if (!occursOn(schedule, day)) continue;
        const at = etDateTime(day, schedule.time);
        if (at.getTime() > now.getTime()) return { dateIso: day, at };
    }
    return null;
}

/** Due occurrence for a check-in (not yet fully staged, within catch-up window) or null. */
function dueOccurrence(checkin, { now = new Date(), state = {}, catchUpDays = CATCH_UP_DAYS } = {}) {
    if (checkin.enabled === false) return null;
    const occ = latestOccurrence(checkin.schedule, now);
    if (!occ) return null;
    if (now.getTime() - occ.at.getTime() > catchUpDays * 86_400_000) return null;
    const periodKey = occ.dateIso;
    const done = state?.[checkin.id]?.[periodKey]?.jobIds || {};
    const pending = checkin.recipients.filter((r) => !done[r]);
    return pending.length ? { ...occ, periodKey, pendingRecipients: pending } : null;
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------
function renderMessage(checkin, recipient) {
    const firstName = String(recipient || '').trim().split(/\s+/)[0] || 'there';
    const text = String(checkin.message || '')
        .replace(/\{firstName\}/g, firstName)
        .replace(/\{label\}/g, checkin.label || checkin.id)
        .trim();
    if (BANNED_RE.test(text)) throw new Error(`Check-in "${checkin.id}" message contains a banned term.`);
    if (/\bmodule\s*7\b/i.test(text)) throw new Error(`Check-in "${checkin.id}" references Module 7 (Turn90 has Modules 1–6, 8, and 9 only).`);
    return text;
}

async function stageOne({ sb, resolve, checkin, recipient, periodKey }) {
    const checkinKey = `${checkin.id}:${periodKey}:${recipient}`;
    const { data: existing, error: exErr } = await sb
        .from('agent_jobs')
        .select('id')
        .eq('job_type', 'slack_message')
        .eq('output_payload->>checkinKey', checkinKey)
        .limit(1);
    if (exErr) throw new Error(exErr.message);
    if (existing && existing[0]) return { jobId: existing[0].id, existed: true };

    const text = renderMessage(checkin, recipient);
    const resolved = await resolve(recipient).catch((e) => ({ ok: false, error: e.message }));
    const recipientName = resolved.displayName || recipient;
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const { error } = await sb.from('agent_jobs').insert([
        {
            id,
            agent_role: 'outreach',
            job_type: 'slack_message',
            title: `Slack ${recipient}: ${checkin.label || checkin.id}`,
            prompt: text,
            status: 'needs_approval',
            output_markdown: `**Slack DM to:** ${recipientName}${resolved.ok ? '' : ' _(recipient not resolved — edit before approving)_'}\n\n---\n\n${text}`,
            output_payload: {
                isSlack: true,
                recipientName,
                recipientQuery: recipient,
                slackUserId: resolved.userId || null,
                slackChannelId: resolved.channelId || null,
                slackHandle: resolved.handle || '',
                resolveError: resolved.ok ? null : resolved.error || 'unresolved',
                messageText: text,
                source: 'recurring_staff_checkin',
                checkinId: checkin.id,
                checkinLabel: checkin.label || checkin.id,
                periodKey,
                checkinKey,
            },
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(error.message);
    return { jobId: id, existed: false };
}

async function stageCheckin(checkin, { periodKey, recipients = checkin.recipients, sb, resolve, statePath = STATE_PATH } = {}) {
    const staged = [];
    const errors = [];
    for (const recipient of recipients) {
        try {
            const r = await stageOne({ sb, resolve, checkin, recipient, periodKey });
            staged.push({ recipient, ...r });
            writeCheckinState((mine) => {
                const byPeriod = { ...(mine[checkin.id] || {}) };
                const entry = byPeriod[periodKey] || { jobIds: {} };
                entry.jobIds = { ...(entry.jobIds || {}), [recipient]: r.jobId };
                entry.stagedAt = entry.stagedAt || new Date().toISOString();
                byPeriod[periodKey] = entry;
                // Keep only the 8 most recent periods per check-in.
                mine[checkin.id] = Object.fromEntries(Object.entries(byPeriod).sort(([a], [b]) => a.localeCompare(b)).slice(-8));
            }, statePath);
        } catch (e) {
            errors.push(`${checkin.id} → ${recipient}: ${e.message || e}`);
        }
    }
    return { staged, errors };
}

function defaultDeps(deps = {}) {
    return {
        sb: deps.supabase !== undefined ? deps.supabase : require('./supabase').supabase,
        resolve: deps.resolveSlackRecipient || require('./slack').resolveSlackRecipient,
        configPath: deps.configPath || CONFIG_PATH,
        statePath: deps.statePath || STATE_PATH,
    };
}

/** Cron entry point: stage every due check-in. */
async function runDueStaffCheckins({ now = new Date(), preview = false, ...deps } = {}) {
    const { sb, resolve, configPath, statePath } = defaultDeps(deps);
    const config = loadConfig(configPath);
    const state = (readState(statePath) || {})[STATE_KEY] || {};
    const result = { due: [], staged: [], errors: [] };
    for (const checkin of config) {
        const due = dueOccurrence(checkin, { now, state });
        if (!due) continue;
        result.due.push({ id: checkin.id, periodKey: due.periodKey, recipients: due.pendingRecipients });
        if (preview) continue;
        if (!sb) {
            result.errors.push('no_supabase');
            break;
        }
        const res = await stageCheckin(checkin, { periodKey: due.periodKey, recipients: due.pendingRecipients, sb, resolve, statePath });
        result.staged.push(...res.staged.map((s) => ({ id: checkin.id, periodKey: due.periodKey, ...s })));
        result.errors.push(...res.errors);
    }
    if (result.staged.length) console.log(`[Staff Check-Ins] Staged ${result.staged.length} 1-tap Slack check-in card(s).`);
    if (result.errors.length) console.warn('[Staff Check-Ins] Errors:', result.errors.join(' | '));
    return result;
}

/** Stage one check-in right now for its current (or today's) period, regardless of schedule. */
async function stageCheckinNow(id, { now = new Date(), ...deps } = {}) {
    const { sb, resolve, configPath, statePath } = defaultDeps(deps);
    const checkin = loadConfig(configPath).find((c) => c.id === id);
    if (!checkin) throw new Error(`Unknown check-in id "${id}"`);
    if (!sb) throw new Error('no_supabase');
    const occ = latestOccurrence(checkin.schedule, now, 0);
    const periodKey = occ && now.getTime() - occ.at.getTime() <= CATCH_UP_DAYS * 86_400_000 ? occ.dateIso : `manual-${etDay(now)}`;
    return { id, periodKey, ...(await stageCheckin(checkin, { periodKey, sb, resolve, statePath })) };
}

module.exports = {
    CONFIG_PATH,
    STATE_KEY,
    loadConfig,
    occursOn,
    latestOccurrence,
    nextOccurrence,
    dueOccurrence,
    etDateTime,
    renderMessage,
    runDueStaffCheckins,
    stageCheckinNow,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    (async () => {
        if (args.includes('--list')) {
            const state = (readState() || {})[STATE_KEY] || {};
            for (const c of loadConfig()) {
                const next = nextOccurrence(c.schedule);
                const periods = Object.keys(state[c.id] || {}).sort();
                console.log(
                    `${c.enabled === false ? '⏸ ' : '✅'} ${c.id} — ${c.label}\n` +
                        `   schedule: ${JSON.stringify(c.schedule)} · recipients: ${c.recipients.join(', ')}\n` +
                        `   next: ${next ? next.at.toLocaleString('en-US', { timeZone: TZ }) + ' ET' : '—'} · last staged period: ${periods.pop() || 'never'}`
                );
            }
            return;
        }
        if (args.includes('--stage-now')) {
            const id = args[args.indexOf('--stage-now') + 1];
            console.log(JSON.stringify(await stageCheckinNow(id), null, 2));
            return;
        }
        if (args.includes('--run-due')) {
            console.log(JSON.stringify(await runDueStaffCheckins(), null, 2));
            return;
        }
        // --preview (default): ZERO writes.
        const res = await runDueStaffCheckins({ preview: true });
        console.log(JSON.stringify(res, null, 2));
        for (const d of res.due) {
            const c = loadConfig().find((x) => x.id === d.id);
            for (const r of d.recipients) console.log(`\n--- ${d.id} → ${r} (${d.periodKey}) ---\n${renderMessage(c, r)}`);
        }
    })().catch((e) => {
        console.error('[Staff Check-Ins] Error:', e.message || e);
        process.exitCode = 1;
    });
}
