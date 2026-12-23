'use strict';

/**
 * Turn90 Center Ops — center/staff config, supervision report parser, Tier 1 overrides, Block Kit builders,
 * and the Combined Turn90 Issues Roll-Up for #justin-hq.
 *
 * Non-negotiables enforced here:
 *  - Amy (U02AGAUDSFL) is never a configured member of any #t90-*-ops channel (asserted at load).
 *  - Flag cards carry names / record ids / case managers only — never SSN, DOB, address, or numeric classroom scores.
 *  - Center channels only receive flag cards when Justin taps "🚀 Dispatch Today's Flags" in #justin-hq.
 *
 * Files (git-ignored runtime state):
 *  - center-ops-channels.json  centerKey → { channelId, channelName, members, updatedAt }
 *  - center-overrides.json     Tier 1 overrides + resolved flags + Tier 2 proposal references
 *  - state.json → centerOps    per report date: Roll-Up message, dispatch status, dispatched center messages
 */

const fs = require('fs');
const path = require('path');
const { appendFileSafe } = require('./icloud-fs');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const BOT_USER_ID = 'U0CQQBKNMUY';
const AMY_USER_ID = 'U02AGAUDSFL';
const EXCLUDED_USER_IDS = new Set([AMY_USER_ID]);
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';

const REPORTS_ROOT = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/reports';
const CHANNELS_PATH = path.join(__dirname, 'center-ops-channels.json');
// CENTER_OVERRIDES_PATH lets unit tests use a temp overrides file (never set in the daemon).
const OVERRIDES_PATH = process.env.CENTER_OVERRIDES_PATH || path.join(__dirname, 'center-overrides.json');
// MAC_DAEMON_STATE_PATH lets unit tests use a temp state file (never set in the daemon).
const STATE_PATH = process.env.MAC_DAEMON_STATE_PATH || path.join(__dirname, 'state.json');
const HITL_FEEDBACK_LOG_PATH =
    process.env.CENTER_OPS_HITL_LOG_PATH ||
    '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/hitl-feedback-log.md';
// Monday Points & Pay sign-off state (owned by monday-pay-signoff.js — read-only here).
const FS_PAY_SIGNOFF_STATE_PATH = process.env.FS_PAY_SIGNOFF_STATE_PATH || path.join(__dirname, 'data', 'fs-pay-signoff-state.json');
const GEMINI_MODEL = 'gemini-3.8-flash';
const TZ = 'America/New_York';

/** Turn90 curriculum modules — there is NO Module 7. */
const TURN90_MODULES = [1, 2, 3, 4, 5, 6, 8, 9];
const MODULE_RULE_TEXT = 'Turn90 Modules 1–6, 8, and 9 only — there is no Module 7. Never reference a "Module 7".';

const CENTERS = Object.freeze([
    {
        key: 'columbia',
        label: 'Columbia',
        channelName: 't90-columbia-ops',
        members: ['U02AGGN2E1Z', 'U02AUUYQMSM', 'U095JP2TY85'],
        staffLabel: 'Terrance Ferrell + Jenn',
        reportSlug: 'Columbia',
        evalLocation: 'Columbia',
        evalProgram: null,
        director: { userId: 'U02AUUYQMSM', label: 'Terrance', name: 'Terrance Ferrell' },
        programManager: { userId: 'U095JP2TY85', label: 'Jenn', name: 'Jenn Jeanquart', cmAliases: ['jenn', 'jenn jeanquart', 'jennifer jeanquart'] },
        combinedOwner: false,
        hasClassroom: true,
    },
    {
        key: 'spartanburg',
        label: 'Spartanburg',
        channelName: 't90-spartanburg-ops',
        members: ['U02AGGN2E1Z', 'U0AL7RCBKCG', 'U09GUAS9VHA'],
        staffLabel: 'Matt Carlisle + Diyoung Dantzler',
        reportSlug: 'Spartanburg',
        evalLocation: 'Spartanburg',
        evalProgram: null,
        director: { userId: 'U0AL7RCBKCG', label: 'Matt', name: 'Matt Carlisle' },
        programManager: { userId: 'U09GUAS9VHA', label: 'Diyoung', name: 'Diyoung Dantzler', cmAliases: ['diyoung', 'diyoung dantzler'] },
        combinedOwner: false,
        hasClassroom: true,
    },
    {
        key: 'charleston',
        label: 'Charleston',
        channelName: 't90-charleston-ops',
        members: ['U02AGGN2E1Z', 'U05Q28J97FH'],
        staffLabel: 'Terrence Brown (TB)',
        reportSlug: 'Charleston',
        evalLocation: 'Charleston',
        evalProgram: null,
        director: { userId: 'U05Q28J97FH', label: 'TB', name: 'Terrence Brown' },
        programManager: { userId: 'U05Q28J97FH', label: 'TB', name: 'Terrence Brown', cmAliases: ['tb', 'terrence brown', 'terrence', 'terry brooks'] },
        combinedOwner: true,
        hasClassroom: true,
    },
    {
        key: 'reentry_nav',
        label: 'Reentry Navigation',
        channelName: 't90-reentry-nav-ops',
        members: ['U02AGGN2E1Z', 'U09899UUBAS'],
        staffLabel: 'Daisy Boynton',
        reportSlug: 'Reentry_Navigation',
        evalLocation: null,
        evalProgram: 'Reentry Navigation',
        director: null,
        programManager: { userId: 'U09899UUBAS', label: 'Daisy', name: 'Daisy Boynton', cmAliases: ['daisy', 'daisy boynton'] },
        combinedOwner: true,
        hasClassroom: false,
    },
    {
        key: 'prison',
        label: 'Prison Program',
        channelName: 't90-prison-ops',
        members: ['U02AGGN2E1Z', 'U08DCV62X7D'],
        staffLabel: 'Kat',
        reportSlug: 'Prison_and_Kat',
        evalLocation: null,
        evalProgram: 'Pre-Release',
        director: null,
        programManager: { userId: 'U08DCV62X7D', label: 'Kat', name: 'Kat', cmAliases: ['kat', 'kat norsworthy', 'kathryn norsworthy'] },
        combinedOwner: true,
        hasClassroom: false,
    },
]);

// Hard guard: Amy must never be configured into any center ops channel (as a member, Director, or Program Manager).
for (const c of CENTERS) {
    if (
        c.members.some((m) => EXCLUDED_USER_IDS.has(m)) ||
        EXCLUDED_USER_IDS.has(c.director?.userId) ||
        EXCLUDED_USER_IDS.has(c.programManager?.userId)
    ) {
        throw new Error(`[Center Ops] FATAL: excluded user configured as a member/owner of #${c.channelName}`);
    }
}

const CENTER_BY_KEY = new Map(CENTERS.map((c) => [c.key, c]));

/**
 * Executive master channel: Justin + Amy ONLY, Master Supervision Reports ONLY (zero classroom evaluations).
 * Deliberately NOT part of CENTERS, so the Amy-exclusion guard above still applies to every #t90-*-ops center channel.
 */
const MASTER_OPS_CHANNEL = Object.freeze({
    key: 'master_ops',
    label: 'Turn90 Master Ops',
    channelName: 't90-master-ops',
    members: Object.freeze([JUSTIN_USER_ID, AMY_USER_ID]),
});

function getCenter(key) {
    return CENTER_BY_KEY.get(key) || null;
}

function isExcludedUser(userId) {
    return EXCLUDED_USER_IDS.has(String(userId || ''));
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        console.warn(`[Center Ops] Could not parse ${path.basename(filePath)}:`, e.message);
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
}

function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function escapeMrkdwn(text) {
    return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function todayEastern(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** 0=Sun … 6=Sat for a YYYY-MM-DD report date. */
function weekdayOf(reportDate) {
    const d = new Date(`${reportDate}T12:00:00Z`);
    return Number.isNaN(d.getTime()) ? -1 : d.getUTCDay();
}

const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;

/** Remove every line carrying an SSN (enrollment/exit tables), so report text can be shown to an LLM safely. */
function redactReportPii(md) {
    return String(md || '')
        .split('\n')
        .filter((line) => !SSN_RE.test(line))
        .map((line) => line.replace(/\|\s*DOB\s*\|\s*SSN\s*\|\s*Address\s*\|/i, '|'))
        .join('\n');
}

/**
 * Zero numeric classroom scores: drop score lines and strip "N/5", "N/10", "N/100", "rated N", "score: N".
 * Mirrors training-brief.stripScores, with extra rating patterns for LLM output.
 */
function scrubClassroomScores(text) {
    return String(text || '')
        .split('\n')
        .filter((line) => !/\bscores?\b[^\n]*\d/i.test(line) && !/\b\d{1,3}\s*\/\s*100\b/.test(line))
        .join('\n')
        .replace(/\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5|4|3)\b/g, '')
        .replace(/\b(?:rated|rating(?: of)?|scored)\s*:?\s*\d+(?:\.\d+)?\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

// ---------------------------------------------------------------------------
// Channel registry (center-ops-channels.json)
// ---------------------------------------------------------------------------
function readCenterChannels() {
    const data = readJson(CHANNELS_PATH, {});
    return data && typeof data === 'object' ? data : {};
}

function writeCenterChannels(data) {
    writeJsonAtomic(CHANNELS_PATH, data);
}

/** Map channelId → center config (only for the 5 provisioned channels). */
function getCenterChannelIndex() {
    const out = new Map();
    const reg = readCenterChannels();
    for (const c of CENTERS) {
        const entry = reg[c.key];
        if (entry && entry.channelId) out.set(entry.channelId, { ...c, channelId: entry.channelId });
    }
    return out;
}

function getCenterByChannelId(channelId) {
    return getCenterChannelIndex().get(channelId) || null;
}

/** Channel id of #t90-master-ops (registry.master_ops), or null if not provisioned. */
function getMasterOpsChannelId() {
    return readCenterChannels().master_ops?.channelId || null;
}

// ---------------------------------------------------------------------------
// Overrides (center-overrides.json)
// ---------------------------------------------------------------------------
const EMPTY_OVERRIDES = () => ({
    participantOverrides: {},
    resolvedFlags: {},
    staffRosterNotes: [],
    tier2Proposals: [],
    suppressedCategories: {},
    updatedAt: null,
});

function readCenterOverrides() {
    const data = readJson(OVERRIDES_PATH, null);
    return { ...EMPTY_OVERRIDES(), ...(data && typeof data === 'object' ? data : {}) };
}

function writeCenterOverrides(data) {
    writeJsonAtomic(OVERRIDES_PATH, { ...EMPTY_OVERRIDES(), ...data, updatedAt: new Date().toISOString() });
}

/** Read-modify-write so concurrent writers (Slack HQ, agent-worker) never clobber each other's keys. */
function mutateCenterOverrides(fn) {
    const data = readCenterOverrides();
    const result = fn(data);
    writeCenterOverrides(data);
    return result;
}

function flagKey(reportDate, flagId) {
    return `${reportDate}:${flagId}`;
}

function resolveFlag({ reportDate, flagId, centerKey, userId, note = '', actionType = '', peopleNames = [], via = 'modal' }) {
    if (!reportDate || !flagId) throw new Error('resolveFlag requires reportDate + flagId');
    return mutateCenterOverrides((data) => {
        const entry = {
            centerKey,
            by: userId || null,
            at: new Date().toISOString(),
            note: clip(note, 1000),
            actionType: String(actionType || ''),
            peopleNames: Array.isArray(peopleNames) ? peopleNames.slice(0, 30) : [],
            via,
        };
        data.resolvedFlags[flagKey(reportDate, flagId)] = entry;
        return entry;
    });
}

/**
 * Tier 1 (factual) override: applies immediately.
 *  - participantName + categories (or ['*']) → hide that person from those flag categories
 *    (scope 'this_report' limits it to reportDate; 'permanent' e.g. discharged).
 *  - no participantName → staff/roster note on the center.
 */
function applyTier1Override({ centerKey, participantName = '', categories = ['*'], scope = 'this_report', reportDate = null, note = '', userId = null }) {
    const at = new Date().toISOString();
    return mutateCenterOverrides((data) => {
        const name = String(participantName || '').trim();
        if (!name) {
            const entry = { centerKey, note: clip(note, 1500), by: userId, at, reportDate };
            data.staffRosterNotes.push(entry);
            data.staffRosterNotes = data.staffRosterNotes.slice(-300);
            return { kind: 'staff_roster_note', entry };
        }
        const cats = (Array.isArray(categories) && categories.length ? categories : ['*']).map(String);
        const key = `${centerKey}:${normName(name)}`;
        const prior = data.participantOverrides[key];
        const entry = {
            centerKey,
            participantName: name,
            categories: Array.from(new Set([...(prior?.categories || []), ...cats])),
            scope: scope === 'permanent' ? 'permanent' : 'this_report',
            reportDate: scope === 'permanent' ? null : reportDate,
            note: clip(note, 1500),
            by: userId,
            at,
            history: [...(prior?.history || []), { note: clip(note, 500), by: userId, at }].slice(-20),
        };
        data.participantOverrides[key] = entry;
        return { kind: 'participant_override', entry };
    });
}

function recordTier2Proposal({ jobId, centerKey, ruleText, userId, channel, threadTs, suppressCategories = [] }) {
    return mutateCenterOverrides((data) => {
        const entry = {
            jobId,
            centerKey,
            ruleText: clip(ruleText, 2000),
            by: userId,
            channel,
            threadTs,
            suppressCategories,
            status: 'needs_approval',
            at: new Date().toISOString(),
        };
        data.tier2Proposals.push(entry);
        data.tier2Proposals = data.tier2Proposals.slice(-300);
        return entry;
    });
}

/** Called by agent-worker after Justin approves a director_rule_proposal on Trello. */
function markTier2ProposalApproved({ jobId, centerKey, suppressCategories = [] }) {
    return mutateCenterOverrides((data) => {
        const p = data.tier2Proposals.find((x) => x.jobId === jobId);
        if (p) {
            p.status = 'approved';
            p.approvedAt = new Date().toISOString();
        }
        const cats = (suppressCategories || []).filter((c) => FLAG_CATEGORY_LABELS[c]);
        if (centerKey && cats.length) {
            const prior = data.suppressedCategories[centerKey] || [];
            data.suppressedCategories[centerKey] = Array.from(new Set([...prior, ...cats]));
        }
        return p || null;
    });
}

/** Append a Director correction to the HITL feedback log (same file the training brief HITL writes to). */
function appendCenterHitlLog({ centerLabel, kind, text, userId, reportDate, flagTitle }) {
    try {
        fs.mkdirSync(path.dirname(HITL_FEEDBACK_LOG_PATH), { recursive: true });
        if (!fs.existsSync(HITL_FEEDBACK_LOG_PATH)) {
            fs.writeFileSync(HITL_FEEDBACK_LOG_PATH, '# HITL Feedback Log — Turn90 & SYNAPSE Trainer\n\n');
        }
        const lines = [
            `### ${todayEastern()} — Center Ops (${centerLabel}) — ${kind}`,
            `- **Director:** <@${userId || 'unknown'}> | **Report date:** ${reportDate || 'n/a'}${flagTitle ? ` | **Flag:** ${flagTitle}` : ''}`,
            `- **Correction (verbatim):** ${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000)}`,
        ];
        appendFileSafe(HITL_FEEDBACK_LOG_PATH, `\n${lines.join('\n')}\n`);
        return true;
    } catch (e) {
        console.warn('[Center Ops] Could not append HITL feedback log:', e.message);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Ops state (state.json → centerOps) — read-modify-write only the centerOps key
// ---------------------------------------------------------------------------
function readCenterOpsState() {
    const state = readJson(STATE_PATH, {}) || {};
    return state.centerOps && typeof state.centerOps === 'object' ? state.centerOps : {};
}

function mutateCenterOpsState(fn) {
    const state = readJson(STATE_PATH, {}) || {};
    const ops = state.centerOps && typeof state.centerOps === 'object' ? state.centerOps : {};
    const result = fn(ops);
    // Keep the last 21 report dates.
    const dates = Object.keys(ops).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
    for (const d of dates.slice(0, Math.max(0, dates.length - 21))) delete ops[d];
    state.centerOps = ops;
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    return result;
}

function getDayState(reportDate) {
    return readCenterOpsState()[reportDate] || { rollup: null, dispatched: null, centerMessages: {}, evalMessages: {} };
}

/** Find which dispatched center message (flag card or eval card) a Slack thread belongs to. */
function findCenterThread(channel, threadTs) {
    const ops = readCenterOpsState();
    for (const [reportDate, day] of Object.entries(ops)) {
        if (day?.rollup && day.rollup.channel === channel && day.rollup.ts === threadTs) {
            return { type: 'rollup', reportDate };
        }
        if (day?.masterRollup && day.masterRollup.channel === channel && day.masterRollup.ts === threadTs) {
            return { type: 'master_rollup', reportDate };
        }
        for (const [centerKey, m] of Object.entries(day?.centerMessages || {})) {
            if (m && m.channel === channel && m.ts === threadTs) {
                return { type: 'flags', reportDate, centerKey, jobId: m.evalJobId || null };
            }
        }
        for (const [centerKey, list] of Object.entries(day?.evalMessages || {})) {
            for (const m of Array.isArray(list) ? list : []) {
                if (m && m.channel === channel && m.ts === threadTs) return { type: 'eval', reportDate, centerKey, jobId: m.jobId };
            }
        }
    }
    return null;
}

/** True when reportDate (YYYY-MM-DD) is within [0, maxAgeDays] calendar days of America/New_York today. */
function isRecentReportDate(reportDate, maxAgeDays = 3) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(reportDate || ''))) return false;
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [ry, rm, rd] = reportDate.split('-').map(Number);
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const diffDays = (Date.UTC(ty, tm - 1, td) - Date.UTC(ry, rm - 1, rd)) / 86_400_000;
    return diffDays >= 0 && diffDays <= maxAgeDays;
}

// ---------------------------------------------------------------------------
// Supervision report parser
// ---------------------------------------------------------------------------
const FLAG_CATEGORY_LABELS = {
    behavior_concern_case_note: 'Behavior / conduct issue logged in case notes',
    zero_points: 'No points entered (cohort-wide)',
    missing_points: 'Missing points',
    missing_cm: 'Missing Case Management session',
    missing_drug_test: 'Missing drug test',
    missing_case_plan: 'Missing Case Plan',
    incomplete_case_plan: 'Case Plan incomplete (specific fields missing)',
    missing_briefcase: 'Missing / light Briefcase',
    briefcase_pace: 'Briefcase not on pace (Week 4)',
    skillcat_stall: 'SkillCat stalled (0 lessons last 5 days)',
    rn_no_contact: 'Reentry Nav >7 days without check-in',
    job_checkin: 'Employed — no job check-in 30 days',
    bio_info_payroll: 'Bio Info incomplete in Apricot',
    waitlist_queue_jump: 'Waitlist queue jump (skipped earlier candidate without outreach note)',
    waitlist_orientation_conflict: 'On active Waitlist while scheduled/completed Orientation or enrolled',
    dual_program_enrollment: 'Enrolled in two programs at once (missing exit date)',
    waitlist_unready_gate1: 'On active First Shift Waitlist below 9/9 Gate 1 readiness',
    release_handoff: 'Upcoming release — handoff checklist',
    missing_release_date: 'No projected release date on file',
    out_of_area_relocation: 'Out-of-area move / relocation mentioned',
    missing_weekly_cp_review: 'Weekly CD/PM Case Plan review pending (Friday 100% Scorecard)',
    missing_employer_options: 'Week 4+ First Shift missing 2–4 Employer Partner options',
};

const FLAG_EMOJI = {
    behavior_concern_case_note: '🚨',
    zero_points: '🛑',
    missing_points: '🔢',
    missing_cm: '🗂️',
    missing_drug_test: '🧪',
    missing_case_plan: '📋',
    incomplete_case_plan: '📝',
    missing_briefcase: '💼',
    briefcase_pace: '⏳',
    skillcat_stall: '🐢',
    rn_no_contact: '📵',
    job_checkin: '🏭',
    bio_info_payroll: '🪪',
    waitlist_queue_jump: '⏭️',
    waitlist_orientation_conflict: '🚦',
    dual_program_enrollment: '🔀',
    waitlist_unready_gate1: '🚧',
    release_handoff: '🚪',
    missing_release_date: '📅',
    out_of_area_relocation: '🚚',
    missing_weekly_cp_review: '📊',
    missing_employer_options: '🎯',
};

const TITLE_RULES = [
    { re: /behavior\s*\/\s*conduct\s+issue.*case\s+notes/i, category: 'behavior_concern_case_note' },
    // Waitlist / enrollment integrity rules first: the queue-jump title also contains "Waitlist … Orientation".
    { re: /waitlist\s+queue\s+jump/i, category: 'waitlist_queue_jump' },
    { re: /on\s+active\s+waitlist\s+while\s+scheduled|waitlist.*orientation/i, category: 'waitlist_orientation_conflict' },
    { re: /enrolled\s+in\s+two\s+programs\s+at\s+once/i, category: 'dual_program_enrollment' },
    { re: /on\s+active\s+first\s+shift\s+waitlist\s+below.*gate\s*1/i, category: 'waitlist_unready_gate1' },
    { re: /missing\s*>?\s*\d+%.*points/i, category: 'missing_points' },
    { re: /missing\s+cm\s+session/i, category: 'missing_cm' },
    { re: /missing\s+drug\s+test/i, category: 'missing_drug_test' },
    // "Case Plan Incomplete (Specific Fields Missing)" must match before the missing-case-plan rule.
    { re: /case\s+plan\s+incomplete/i, category: 'incomplete_case_plan' },
    { re: /no\s+case\s+plan\s+on\s+file|missing\s+case\s+plan/i, category: 'missing_case_plan' },
    { re: /bio\s+info\s+incomplete/i, category: 'bio_info_payroll' },
    { re: /missing\s+briefcase/i, category: 'missing_briefcase' },
    { re: /not\s+on\s+pace.*briefcase/i, category: 'briefcase_pace' },
    { re: /no\s+contact\s+in\s+last\s+7\s+days/i, category: 'rn_no_contact' },
    { re: /without\s+job\s+check-?in/i, category: 'job_checkin' },
    { re: /out-of-area\s+(?:move|relocation)|relocat(?:ing|ion)\s+out\s+of\s+area/i, category: 'out_of_area_relocation' },
];

function categoryForTitle(title) {
    const rule = TITLE_RULES.find((r) => r.re.test(title));
    return rule ? rule.category : null;
}

function programTag(title) {
    if (/reentry\s+nav/i.test(title)) return 'rn';
    if (/first\s+shift/i.test(title)) return 'fs';
    return '';
}

function splitSections(md) {
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    const sections = [];
    let current = { level: 0, title: '', lines: [] };
    for (const line of lines) {
        const m = line.match(/^(#{1,6})\s+(.*?)\s*$/);
        if (m) {
            sections.push(current);
            current = { level: m[1].length, title: m[2], lines: [] };
        } else {
            current.lines.push(line);
        }
    }
    sections.push(current);
    return sections;
}

function parseTable(lines) {
    const rows = [];
    let header = null;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('|')) {
            if (header && rows.length) break;
            continue;
        }
        const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        if (!header) {
            header = cells;
            continue;
        }
        if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
        const row = {};
        header.forEach((h, i) => {
            row[h] = cells[i] ?? '';
        });
        rows.push(row);
    }
    return rows;
}

/** "Robert Taylor (Columbia) — China Jushi (Last check-in: 2026-10-23)" / "Reante Baylock (CM: TB)" */
function parsePersonText(text) {
    const s = String(text || '').replace(/\*\*/g, '').trim();
    if (!s || /^none$/i.test(s)) return null;
    const m = s.match(/^([^()—]+?)\s*(?:\(([^)]*)\))?\s*(?:—\s*(.*))?$/);
    if (!m) return { name: s };
    const name = m[1].trim();
    const paren = (m[2] || '').trim();
    const person = { name };
    const cm = paren.match(/^CM:\s*(.+)$/i);
    if (cm) person.cm = cm[1].trim();
    else if (paren) person.center = paren;
    if (m[3]) person.detail = m[3].trim();
    return person;
}

function makeFlag(center, { idBase, category, title, people = [], note = '', severity = 'normal' }) {
    return {
        id: `${center.key}.${idBase}`,
        centerKey: center.key,
        category,
        label: FLAG_CATEGORY_LABELS[category] || title,
        title,
        people,
        note,
        severity,
    };
}

const HIGH_SEVERITY_INTEGRITY_CATEGORIES = new Set(['behavior_concern_case_note', 'waitlist_queue_jump', 'waitlist_orientation_conflict', 'dual_program_enrollment']);

// Flags whose people may legitimately be absent from the active FS/RN dashboard tables (waitlist / orientation candidates).
const ACTIVE_ROSTER_FILTER_EXEMPT = new Set([
    'zero_points',
    'waitlist_queue_jump',
    'waitlist_orientation_conflict',
    'dual_program_enrollment',
    'waitlist_unready_gate1',
]);

function parseOperationalFlagSections(center, sections, reportDate) {
    const flags = [];
    const weekday = weekdayOf(reportDate);
    const opsIdx = sections.findIndex((s) => s.level === 2 && /operational flags/i.test(s.title));
    if (opsIdx < 0) return flags;
    for (let i = opsIdx + 1; i < sections.length && sections[i].level > 2; i++) {
        const sec = sections[i];
        const tm = sec.title.match(/^(.*?)\s*\((\d+)\)\s*$/);
        const title = (tm ? tm[1] : sec.title).trim();
        const category = categoryForTitle(title);
        if (!category) continue;
        const people = sec.lines
            .filter((l) => /^\s*-\s+/.test(l))
            .map((l) => parsePersonText(l.replace(/^\s*-\s+/, '')))
            .filter(Boolean);
        if (!people.length) continue;
        let severity = 'normal';
        let displayTitle = title;
        if (category === 'missing_points' && weekday === 1) continue; // Monday: 0 completed workdays this week
        if (category === 'missing_cm' || category === 'missing_drug_test') {
            // Mid-week noise reduction: CM sessions / drug tests are due by Friday.
            if (weekday >= 1 && weekday <= 3) continue; // Mon–Wed: omit from daily Slack cards
            const isCm = category === 'missing_cm';
            if (weekday === 4) {
                displayTitle = isCm ? 'CM session still needed by Friday' : 'Drug test still needed by Friday';
            } else if (weekday === 5) {
                severity = 'high';
                displayTitle = isCm ? 'Missing CM session this week' : 'Missing drug test this week';
            }
        }
        if (HIGH_SEVERITY_INTEGRITY_CATEGORIES.has(category)) severity = 'high';
        const tag = programTag(title);
        flags.push(makeFlag(center, { idBase: `${category}${tag ? `-${tag}` : ''}`, category, title: displayTitle, people, severity }));
    }
    return flags;
}

function parseRnFlagBullets(center, sections) {
    const byCategory = new Map();
    const sec = sections.find((s) => s.level === 2 && /RN Flags/i.test(s.title));
    if (!sec) return [];
    for (const line of sec.lines) {
        const m = line.match(/^\s*-\s+\*\*(.+?)(?:\s*\(cont\.\))?\s*\((\d*)\):\*\*\s*(.*)$/i);
        if (!m) continue;
        const title = m[1].replace(/\s*\(cont\.\)\s*$/i, '').trim();
        const category = categoryForTitle(title);
        if (!category || category === 'bio_info_payroll') continue;
        const people = m[3]
            .split(/,\s*(?![^()]*\))/)
            .map((p) => parsePersonText(p))
            .filter(Boolean);
        if (!people.length) continue;
        const existing = byCategory.get(category);
        if (!existing) {
            byCategory.set(category, { title, people: [...people] });
            continue;
        }
        const seen = new Set(existing.people.map((p) => normName(p.name)));
        for (const p of people) {
            const k = normName(p.name);
            if (!seen.has(k)) {
                seen.add(k);
                existing.people.push(p);
            }
        }
    }
    return [...byCategory.entries()].map(([category, v]) =>
        makeFlag(center, { idBase: `${category}-rn`, category, title: v.title, people: v.people })
    );
}

function parseDashboardFlags(center, sections, reportDate) {
    const flags = [];
    const dash = sections.find((s) => /First Shift Active Dashboard/i.test(s.title));
    if (!dash) return { flags, activeNames: [] };
    const rows = parseTable(dash.lines);
    const activeNames = rows.map((r) => r.Name).filter(Boolean);

    const ptsKey = Object.keys(rows[0] || {}).find((k) => /^pts/i.test(k));
    const weekday = weekdayOf(reportDate);
    if (weekday !== 1 && rows.length && ptsKey && rows.every((r) => Number(String(r[ptsKey]).replace(/[^\d.]/g, '')) === 0)) {
        flags.push(
            makeFlag(center, {
                idBase: 'zero_points-fs',
                category: 'zero_points',
                title: 'No points entered for ANY active First Shift participant',
                people: [{ name: `Entire active cohort (${rows.length})` }],
                severity: 'high',
            })
        );
    }

    const bioKey = Object.keys(rows[0] || {}).find((k) => /bio\s*info/i.test(k));
    if (bioKey) {
        const people = rows
            .filter((r) => /^no\b/i.test(String(r[bioKey] || '')))
            .map((r) => {
                const detail = (String(r[bioKey]).match(/\(([^)]+)\)/) || [])[1] || '';
                return { name: r.Name, recordId: r['Record ID'], detail };
            });
        if (people.length) {
            flags.push(
                makeFlag(center, {
                    idBase: 'bio_info_payroll-fs',
                    category: 'bio_info_payroll',
                    title: 'Bio Info incomplete in Apricot',
                    people,
                    severity: 'normal',
                })
            );
        }
    }
    return { flags, activeNames };
}

function parseSkillCatStalls(center, sections, activeNames) {
    const sec = sections.find((s) => /SkillCat Modules Progress/i.test(s.title));
    if (!sec || !activeNames.length) return [];
    // A stale SkillCat SSO snapshot would make every participant look stalled — skip individual stall flags.
    if (sec.lines.some((l) => /STALE SNAPSHOT/i.test(l))) return [];
    const rows = parseTable(sec.lines);
    const byName = new Map(rows.map((r) => [normName(r.Participant), r]));
    const recentKey = Object.keys(rows[0] || {}).find((k) => /last\s*5/i.test(k));
    const people = [];
    for (const name of activeNames) {
        const r = byName.get(normName(name));
        if (!r) {
            people.push({ name, detail: 'no SkillCat activity on file' });
            continue;
        }
        const recent = recentKey ? Number(String(r[recentKey]).replace(/[^\d]/g, '')) : NaN;
        if (recent === 0) people.push({ name, detail: r['Latest Completion'] ? `last lesson ${r['Latest Completion']}` : '' });
    }
    if (!people.length) return [];
    return [makeFlag(center, { idBase: 'skillcat_stall-fs', category: 'skillcat_stall', title: 'SkillCat stalls — active First Shift', people })];
}

const FIRST_SHIFT_CENTER_KEYS = ['columbia', 'spartanburg', 'charleston'];

function isBlankCell(v) {
    return /^(?:|—|-|none)$/i.test(String(v ?? '').trim());
}

/** Active First Shift roster rows → [{ recordId, name, weeks, pointsWeek }]. */
function parseFirstShiftRoster(sections) {
    const dash = sections.find((s) => /First Shift Active Dashboard/i.test(s.title));
    if (!dash) return [];
    const rows = parseTable(dash.lines);
    const keys = Object.keys(rows[0] || {});
    const wksKey = keys.find((k) => /^wks?\b|^weeks?\b/i.test(k));
    const ptsKey = keys.find((k) => /^pts/i.test(k));
    return rows
        .filter((r) => !isBlankCell(r.Name))
        .map((r) => ({
            recordId: isBlankCell(r['Record ID']) ? '' : String(r['Record ID']).trim(),
            name: String(r.Name).trim(),
            weeks: wksKey && !isBlankCell(r[wksKey]) ? String(r[wksKey]).trim() : '—',
            pointsWeek: ptsKey && !isBlankCell(r[ptsKey]) ? String(r[ptsKey]).trim() : '0',
        }));
}

const PORTAL_PARTICIPANTS_DIR = '/Users/justinevans/Desktop/Turn90/apps/first-shift/data/participants';
const PORTAL_INDEX_TTL_MS = 5 * 60_000;
let portalIndexCache = { dir: null, at: 0, index: null };

function readJsonSafe(p) {
    try {
        return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
    } catch {
        return null;
    }
}

/** CENTER_OPS_PORTAL_DIR lets unit tests point at a temp participants fixture (never set in the daemon). */
function portalParticipantsDir() {
    return process.env.CENTER_OPS_PORTAL_DIR || PORTAL_PARTICIPANTS_DIR;
}

/**
 * Turn90 portal participants indexed by Apricot record id and normalized name → { dir, cp, briefcase, profile }.
 * Shared by the Case Plan flag checks and participant-discussion enrichment; cached for 5 minutes per directory.
 */
function loadPortalIndex() {
    const dirPath = portalParticipantsDir();
    if (portalIndexCache.index && portalIndexCache.dir === dirPath && Date.now() - portalIndexCache.at < PORTAL_INDEX_TTL_MS) {
        return portalIndexCache.index;
    }
    const index = { byId: new Map(), byName: new Map() };
    let dirs = [];
    try {
        if (fs.existsSync(dirPath)) dirs = fs.readdirSync(dirPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch (e) {
        console.warn('[Center Ops] Could not list portal participants:', e.message);
    }
    for (const d of dirs) {
        const dir = path.join(dirPath, d.name);
        const profile = readJsonSafe(path.join(dir, 'profile.json')) || {};
        const briefcase = readJsonSafe(path.join(dir, 'briefcase.json')) || {};
        const cpRaw = briefcase.case_plan;
        const cp = cpRaw && typeof cpRaw === 'object' ? cpRaw : {};
        const entry = { dir, cp, briefcase, profile };
        const ids = [profile.apricot_id, cp.apricot_id, cp.record_id, cp.apricot_record_id]
            .map((v) => String(v ?? '').replace(/^#/, '').trim())
            .filter(Boolean);
        for (const id of ids) if (!index.byId.has(id)) index.byId.set(id, entry);
        const n = normName(profile.name || briefcase.participant_name || d.name.replace(/_/g, ' '));
        if (n && !index.byName.has(n)) index.byName.set(n, entry);
    }
    portalIndexCache = { dir: dirPath, at: Date.now(), index };
    return index;
}

function findPortalEntry(index, { recordId, name }) {
    const rid = String(recordId || '').replace(/^#/, '').trim();
    return (rid && index.byId.get(rid)) || index.byName.get(normName(name)) || null;
}

const CHRONIC_NO_RE = /^(?:no|none|n\/?a|not\s+applicable|false|0|no[_\s-]*chronic[\w\s-]*|na[_\s-]*no[_\s-]*chronic[\w\s-]*|not[_\s-]*applicable)$/i;
const CHRONIC_YES_RE = /^(?:yes|y|true|1|yes[_\s-].*|has[_\s-]*chronic[\w\s-]*)$/i;

function chronicAnswer(v) {
    if (v === false || v === 0) return 'no';
    if (v === true || v === 1) return 'yes';
    if (v && typeof v === 'object') return chronicAnswer(v.value ?? v.answer ?? v.status);
    const s = String(v ?? '').trim();
    if (!s) return '';
    if (CHRONIC_NO_RE.test(s)) return 'no';
    if (CHRONIC_YES_RE.test(s)) return 'yes';
    return '';
}

/**
 * Conditional Medical Rule: true only when the portal briefcase (or profile fallback) EXPLICITLY says the participant has
 * no chronic health condition / no daily medication. Any explicit "yes" wins (false). Missing data → false (never strip).
 */
function hasNoChronicHealth(briefcase, profile = null) {
    const answers = [];
    for (const src of [briefcase, profile]) {
        if (!src || typeof src !== 'object') continue;
        answers.push(
            src.has_chronic_health_condition,
            src.chronic_health_condition,
            src.chronic_health_conditions,
            src.has_chronic_health,
            src.chronic_health,
            src.daily_medication,
            src.daily_medications,
            src.needs_daily_meds,
            src.medical_appointments_applicable,
            src.gate_1?.chronic_health,
            src.gate1?.chronic_health,
            src.items?.chronic_health_and_meds?.value
        );
    }
    const norm = answers.map(chronicAnswer).filter(Boolean);
    if (!norm.length || norm.includes('yes')) return false;
    return norm.includes('no');
}

/** Monday (YYYY-MM-DD) of the week containing reportDate. */
function mondayOfWeek(reportDate) {
    const d = new Date(`${reportDate}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return null;
    const offset = (d.getUTCDay() + 6) % 7; // Mon=0 … Sun=6
    d.setUTCDate(d.getUTCDate() - offset);
    return d.toISOString().slice(0, 10);
}

/**
 * Turn90 portal briefcase.json → case_plan checks for the active First Shift roster:
 *  - Week 4+ participants need ≥ 2 Employer Partner options (employer_option_1…4).
 *  - Thu/Fri: case_plan.last_cd_pm_review_at must be on/after Monday of the report week (Friday 100% Scorecard).
 */
function parsePortalCasePlanFlags(center, firstShiftRoster, reportDate) {
    if (!FIRST_SHIFT_CENTER_KEYS.includes(center.key) || !Array.isArray(firstShiftRoster) || firstShiftRoster.length === 0) return [];
    const index = loadPortalIndex();
    if (!index.byId.size && !index.byName.size) return [];

    const weekday = weekdayOf(reportDate);
    const checkReview = weekday === 4 || weekday === 5;
    const monday = checkReview ? mondayOfWeek(reportDate) : null;
    const missingEmployerPeople = [];
    const missingReviewPeople = [];

    for (const rosterPerson of firstShiftRoster) {
        const match = findPortalEntry(index, rosterPerson);
        if (!match) continue;
        const cp = match.cp;

        if (Number(rosterPerson.weeks) >= 4) {
            const optCount = [cp.employer_option_1, cp.employer_option_2, cp.employer_option_3, cp.employer_option_4].filter(
                (v) => String(v ?? '').trim() !== ''
            ).length;
            if (optCount < 2) {
                missingEmployerPeople.push({
                    name: rosterPerson.name,
                    recordId: rosterPerson.recordId,
                    detail: 'Wk ' + rosterPerson.weeks + ' · ' + optCount + '/2+ options',
                });
            }
        }

        if (checkReview && monday) {
            const last = String(cp.last_cd_pm_review_at ?? '').trim();
            const lastDate = /^\d{4}-\d{2}-\d{2}/.test(last) ? last.slice(0, 10) : '';
            if (!lastDate || lastDate < monday) {
                missingReviewPeople.push({
                    name: rosterPerson.name,
                    recordId: rosterPerson.recordId,
                    detail: cp.last_cd_pm_review_at ? 'last reviewed ' + cp.last_cd_pm_review_at : 'not yet reviewed',
                });
            }
        }
    }

    const flags = [];
    if (missingEmployerPeople.length) {
        flags.push(
            makeFlag(center, {
                idBase: 'missing_employer_options-fs',
                category: 'missing_employer_options',
                title: 'Week 4+ First Shift — fewer than 2 Employer Partner options on Case Plan',
                people: missingEmployerPeople,
            })
        );
    }
    if (missingReviewPeople.length) {
        flags.push(
            makeFlag(center, {
                idBase: 'missing_weekly_cp_review-fs',
                category: 'missing_weekly_cp_review',
                title: 'Weekly CD/PM Case Plan review not logged since Monday ' + monday,
                people: missingReviewPeople,
                severity: weekday === 5 ? 'high' : 'normal',
            })
        );
    }
    return flags;
}

const LOCAL_METRO_CITIES = {
    charleston: /^(?:Charleston|North Charleston|Summerville|Mount Pleasant|Goose Creek|Hanahan|Ladson|Moncks Corner)$/i,
    columbia: /^(?:Columbia|West Columbia|Cayce|Lexington|Irmo|Blythewood|Elgin|Hopkins)$/i,
    spartanburg: /^(?:Spartanburg|Greer|Duncan|Lyman|Wellford|Boiling Springs|Roebuck|Inman)$/i,
};

// Capitalized program/status phrases that follow "transfer/move to" but are not places.
const NON_PLACE_WORDS = /^(?:Home|Work|Phase|Gate|Week|Module|Reentry|First|Prison|Apricot|Briefcase|Case|Level|Step|Stage|Program|Job|The)\b/;

const RELOCATION_RE = /\b(?:[Mm]ov(?:e|ing)|[Rr]elocat(?:e|ing|ion)|[Tt]ransfer(?:ring)?)\s+(?:back\s+)?to\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/g;

/** Flag active First Shift participants whose Case Plan / Briefcase feedback mentions moving outside the center's metro. */
function parseRelocationFlags(center, sections, activeNames) {
    if (!activeNames?.length) return [];
    const idx = sections.findIndex((s) => s.level === 2 && /^5\.\s*Case Plan\s*&\s*Briefcase Feedback/i.test(s.title));
    if (idx < 0) return [];
    const lines = [...sections[idx].lines];
    for (let i = idx + 1; i < sections.length && sections[i].level > 2; i++) lines.push(...sections[i].lines);

    const localRe = LOCAL_METRO_CITIES[center.key] || null;
    const activeByNorm = new Map(activeNames.map((n) => [normName(n), n]));
    const people = new Map();
    for (const raw of lines) {
        const line = String(raw || '');
        if (!line.trim()) continue;
        // Identify the participant: bolded "**Name (#id, …):**" prefix first, else any active name in the line.
        const lead = line.match(/^\s*-\s+\*\*([^()*:]+?)\s*(?:\((?:#?(\d+))?[^)]*\))?:?\*\*/);
        let name = lead ? activeByNorm.get(normName(lead[1])) : null;
        const recordId = lead?.[2] || '';
        if (!name) {
            const normLine = ` ${normName(line)} `;
            name = activeNames.find((n) => normLine.includes(` ${normName(n)} `)) || null;
        }
        if (!name) continue;
        for (const m of line.matchAll(RELOCATION_RE)) {
            const place = m[1].trim();
            if (NON_PLACE_WORDS.test(place)) continue;
            if (localRe && localRe.test(place)) continue;
            if (!people.has(normName(name))) {
                people.set(normName(name), { name, recordId, detail: `mentions ${m[0].trim()}` });
            }
            break;
        }
    }
    if (!people.size) return [];
    return [
        makeFlag(center, {
            idBase: 'out_of_area_relocation-fs',
            category: 'out_of_area_relocation',
            title: 'Out-of-area move / relocation mentioned in case notes',
            people: [...people.values()],
            severity: 'high',
        }),
    ];
}

function parseBriefcaseSummary(sections) {
    const out = [];
    for (const s of sections) {
        const m = s.title.match(/^Active (First Shift|Reentry Navigation) Briefcases \((.+)\)$/i);
        if (m) out.push(`${m[1]}: ${m[2]}`);
    }
    return out;
}

function parsePrisonReport(center, md) {
    const flags = [];
    const sections = splitSections(md);

    const roster = sections.find((s) => /Active Pre-Release Roster/i.test(s.title));
    const rosterRows = roster ? parseTable(roster.lines) : [];

    const releases = sections.find((s) => /Upcoming Releases/i.test(s.title));
    if (releases) {
        const rows = parseTable(releases.lines).filter((r) => r.Name && !/^none$/i.test(r.Name));
        if (rows.length) {
            flags.push(
                makeFlag(center, {
                    idBase: 'release_handoff-p1',
                    category: 'release_handoff',
                    title: 'Part 1 — Upcoming releases (≤ 60 days) need handoff checklist',
                    people: rows.map((r) => ({ name: r.Name, recordId: r.ID, detail: [r['Projected Release'], r['Handoff Checklist']].filter(Boolean).join(' · ') })),
                    severity: 'high',
                })
            );
        }
        const missingLine = releases.lines.find((l) => /have no projected release date/i.test(l));
        if (missingLine) {
            const people = rosterRows
                .filter((r) => /^(—|-|)$/.test(String(r['Projected Release'] || '').trim()) || /not on file/i.test(String(r.Countdown || '')))
                .map((r) => ({ name: r.Name, recordId: r.ID }));
            flags.push(
                makeFlag(center, {
                    idBase: 'missing_release_date-p1',
                    category: 'missing_release_date',
                    title: 'Part 1 — Pre-release participants with no projected release date',
                    people: people.length ? people : [{ name: missingLine.replace(/[_*]/g, '').trim() }],
                })
            );
        }
    }

    const partTwoIdx = sections.findIndex((s) => /Part 2/i.test(s.title));
    if (partTwoIdx >= 0) {
        const rows = parseTable(sections[partTwoIdx].lines);
        const byCategory = new Map();
        for (const r of rows) {
            const raw = String(r.Flags || '').trim();
            if (!raw || /^none$/i.test(raw)) continue;
            for (const part of raw.split(/;\s*/)) {
                const category = categoryForTitle(part);
                if (!category) continue;
                const key = `${category}-${programTag(part) || 'kat'}`;
                if (!byCategory.has(key)) byCategory.set(key, { category, title: `Part 2 (Kat) — ${part.trim()}`, people: [] });
                byCategory.get(key).people.push({ name: r.Name, recordId: r.ID, detail: r['Last Contact'] ? `last contact ${r['Last Contact']}` : '' });
            }
        }
        for (const [key, v] of byCategory) {
            flags.push(makeFlag(center, { idBase: `p2-${key}`, category: v.category, title: v.title, people: v.people }));
        }
    }
    return flags;
}

/** Strip redundant prefixes from a person's flag detail ("Case Plan on file (FA1: …) — ", "First Shift — "). */
function cleanPersonDetail(detail) {
    let s = String(detail ?? '').trim();
    for (let i = 0; i < 3; i++) {
        const next = s
            .replace(/^Case\s+Plan\s+on\s+file\b(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*—\s*/i, '')
            .replace(/^(?:First\s+Shift|Reentry\s+Nav(?:igation)?)\s*—\s*/i, '')
            .trim();
        if (next === s) break;
        s = next;
    }
    return s;
}

/**
 * The Bio Info flag can come from both the FS dashboard "Bio Info" column and the "Bio Info Incomplete in Apricot"
 * Operational Flags section. Merge them into one card entry per center, keeping the richer (longer) detail per person.
 */
function mergeBioInfoFlags(flags) {
    const bio = flags.filter((f) => f.category === 'bio_info_payroll');
    if (bio.length < 2) return flags;
    const primary = bio[0];
    const byName = new Map();
    for (const f of bio) {
        for (const p of f.people) {
            const key = normName(p.name);
            const prev = byName.get(key);
            if (!prev) {
                byName.set(key, { ...p });
                continue;
            }
            const prevDetail = cleanPersonDetail(prev.detail);
            const nextDetail = cleanPersonDetail(p.detail);
            const merged = { ...p, ...prev };
            merged.detail = nextDetail.length > prevDetail.length ? p.detail : prev.detail;
            if (!merged.recordId && p.recordId) merged.recordId = p.recordId;
            byName.set(key, merged);
        }
    }
    const mergedFlag = {
        ...primary,
        title: 'Bio Info incomplete in Apricot',
        people: [...byName.values()],
        severity: bio.some((f) => f.severity === 'high') ? 'high' : primary.severity,
        note: '',
    };
    const out = [];
    for (const f of flags) {
        if (f.category !== 'bio_info_payroll') out.push(f);
        else if (f === primary) out.push(mergedFlag);
    }
    return out;
}

function dedupeFlagIds(flags) {
    const seen = new Map();
    for (const f of flags) {
        const n = seen.get(f.id) || 0;
        seen.set(f.id, n + 1);
        if (n > 0) f.id = `${f.id}-${n + 1}`;
    }
    return flags;
}

/** Merge flags that share the exact same id (e.g. cross-report RN no-contact bullets), keeping the richer detail per person. */
function mergeSameIdFlags(flags) {
    const out = [];
    const byId = new Map();
    for (const f of flags) {
        const existing = byId.get(f.id);
        if (!existing) {
            const copy = { ...f, people: (f.people || []).map((p) => ({ ...p })) };
            byId.set(f.id, copy);
            out.push(copy);
            continue;
        }
        if (f.severity === 'high') existing.severity = 'high';
        const peopleByName = new Map(existing.people.map((p) => [normName(p.name), p]));
        for (const p of f.people || []) {
            const k = normName(p.name);
            const prev = peopleByName.get(k);
            if (!prev) {
                const pCopy = { ...p };
                peopleByName.set(k, pCopy);
                existing.people.push(pCopy);
                continue;
            }
            const prevDetail = cleanPersonDetail(prev.detail);
            const nextDetail = cleanPersonDetail(p.detail);
            if (nextDetail.length > prevDetail.length) prev.detail = p.detail;
            if (!prev.recordId && p.recordId) prev.recordId = p.recordId;
            if (!prev.cm && p.cm) prev.cm = p.cm;
        }
    }
    return out;
}

/** Read & PII-redact the statewide Reentry Navigation report sections for reportDate (used to route PM-assigned RN clients). */
function readStatewideRnSections(reportDate) {
    const rnCenter = getCenter('reentry_nav');
    if (!rnCenter || !reportDate) return [];
    const rnMd = readCenterReportMarkdown(rnCenter, reportDate);
    return rnMd ? splitSections(redactReportPii(rnMd)) : [];
}

/** Collect normalized names of actively enrolled participants (no Program Exit Date) in scope for this center. */
function collectActiveRosterNames(center, sections) {
    const names = new Set();
    for (const s of sections) {
        const isRnTable = /Reentry Navigation Active Dashboard|Active RN Caseload Dashboard/i.test(s.title);
        const isOtherTable = /First Shift Active Dashboard|Active Pre-Release Roster|Part 2 — Kat's Community Caseload/i.test(s.title);
        if (!isRnTable && !isOtherTable) continue;
        for (const r of parseTable(s.lines)) {
            const raw = String(r.Name || '').trim();
            if (!raw || /^(?:—|-|none)$/i.test(raw)) continue;
            if (isRnTable && center) {
                const cm = cellByKey(r, /case\s*manager/i);
                if (!isRnCmInScope(center, cm)) continue;
            }
            names.add(normName(raw));
        }
    }
    return names;
}

/**
 * Parse one center's Markdown report into structured exception flags (before overrides) + participant discussions.
 * options.withDiscussions=false skips the discussion pass (used for prior-day repeat-streak parsing).
 */
function parseCenterReport(center, md, reportDate, { withDiscussions = true } = {}) {
    const sections = splitSections(md);
    const extraRnSections = FIRST_SHIFT_CENTER_KEYS.includes(center.key) ? readStatewideRnSections(reportDate) : [];
    const activeNameSet = collectActiveRosterNames(center, sections);
    if (extraRnSections.length) {
        for (const n of collectActiveRosterNames(center, extraRnSections)) activeNameSet.add(n);
    }
    let flags;
    if (center.key === 'prison') {
        flags = parsePrisonReport(center, md);
    } else {
        flags = [];
        const { flags: dashFlags, activeNames } = parseDashboardFlags(center, sections, reportDate);
        flags.push(...dashFlags);
        flags.push(...parseOperationalFlagSections(center, sections, reportDate));
        flags.push(...parseRnFlagBullets(center, sections));
        if (extraRnSections.length) flags.push(...parseRnFlagBullets(center, extraRnSections));
        flags.push(...parseSkillCatStalls(center, sections, activeNames));
        if (activeNames.length > 0) flags.push(...parseRelocationFlags(center, sections, activeNames));
        const firstShiftRoster = center.key === 'reentry_nav' ? [] : parseFirstShiftRoster(sections);
        flags.push(...parsePortalCasePlanFlags(center, firstShiftRoster, reportDate));
        // The 9/9 Gate 1 waitlist wall belongs on the Reentry Nav card only — First Shift center cards omit it.
        if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) flags = flags.filter((f) => f.category !== 'waitlist_unready_gate1');
        flags = mergeSameIdFlags(mergeBioInfoFlags(flags));
    }
    if (activeNameSet.size > 0) {
        flags = flags
            .map((f) => {
                if (ACTIVE_ROSTER_FILTER_EXEMPT.has(f.category)) return f;
                const people = f.people.filter(
                    (p) => /\bactive pre-release participant/i.test(p.name) || activeNameSet.has(normName(p.name))
                );
                return { ...f, people };
            })
            .filter((f) => f.people.length > 0);
    }
    flags = dedupeFlagIds(mergeSameIdFlags(flags));
    const participantDiscussions = withDiscussions
        ? parseParticipantDiscussions({
              center,
              sections: splitSections(redactReportPii(md)),
              extraSections: extraRnSections,
              reportDate,
              flags,
          })
        : null;
    return {
        flags,
        briefcaseSummary: center.key === 'prison' ? [] : parseBriefcaseSummary(sections),
        firstShiftRoster: center.key === 'prison' || center.key === 'reentry_nav' ? [] : parseFirstShiftRoster(sections),
        participantDiscussions,
        activeCounts: participantDiscussions?.activeCounts || null,
    };
}

// ---------------------------------------------------------------------------
// Participant Discussions (Block 3) — case-note / case-plan talking points per active participant
// ---------------------------------------------------------------------------
const MAX_MAIN_DISCUSSIONS = 8;
const MODULE7_RE = /\bmodule\s*7\b/i;
const PHONE_RE = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g;
const STREET_RE =
    /\b\d{2,6}\s+(?:[NSEW]\.?\s+)?[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,3}\s+(?:St|Street|Rd|Road|Ave|Avenue|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|Way|Hwy|Highway|Pkwy|Parkway|Cir|Circle|Pl|Place|Ter|Terrace)\b\.?/g;
const DOB_RE = /\b(?:DOB|D\.O\.B\.|date of birth|born(?:\s+on)?)\s*[:\-]?\s*\d{1,4}[/-]\d{1,2}[/-]\d{1,4}/gi;

/** Inline PII scrub for a single talking point: SSNs, phone numbers, DOBs, street addresses. */
function redactInlinePii(text) {
    return String(text ?? '')
        .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[redacted]')
        .replace(DOB_RE, '[DOB on file]')
        .replace(PHONE_RE, '[phone on file]')
        .replace(STREET_RE, '[address on file]');
}

/** Drop any sentence that references the (non-existent) Module 7. */
function stripModule7(text) {
    const s = String(text ?? '');
    if (!MODULE7_RE.test(s)) return s;
    return s
        .split('\n')
        .map((line) =>
            MODULE7_RE.test(line)
                ? line
                      .split(/(?<=[.!?])\s+/)
                      .filter((sent) => !MODULE7_RE.test(sent))
                      .join(' ')
                : line
        )
        .filter((line, i, arr) => line.trim() || !MODULE7_RE.test(s.split('\n')[i] || ''))
        .join('\n')
        .trim();
}

/** Remove Chronic Health / Daily Meds list items and medical-appointment prompts (participant has no chronic condition). */
function stripMedicalPrompts(text) {
    const TOKEN = '\u0000';
    let s = String(text ?? '').replace(/Chronic\s+Health(?:\s*\/\s*Daily\s+Med(?:ication)?s?)?/gi, TOKEN);
    s = s
        .replace(new RegExp(`${TOKEN}\\s*(?:,|\\band\\b|;)\\s*`, 'g'), '')
        .replace(new RegExp(`\\s*(?:,|\\band\\b|;)\\s*${TOKEN}`, 'g'), '')
        .replace(new RegExp(TOKEN, 'g'), '');
    s = s
        .split(/(?<=[.!?])\s+/)
        .filter((sent) => !/medical\s+appointments?|daily\s+med(?:s|ications?)\b|chronic\s+(?:health|conditions?)/i.test(sent))
        .join(' ');
    return s
        .replace(/\(\s*(?:,|and|;)\s*/g, '(')
        .replace(/\s*(?:,|and|;)\s*\)/g, ')')
        .replace(/\(\s*\)/g, '')
        .replace(/\s+,/g, ',')
        .replace(/,\s*,/g, ',')
        .replace(/\band\s*,/g, 'and')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([.;:])/g, '$1')
        .trim();
}

const STAFF_NAME_ALT = 'Jenn(?:ifer)?(?:\\s+Jeanquart)?|Terrance(?:\\s+Ferrell)?|Matt(?:\\s+Carlisle)?|Di[Yy]oung(?:\\s+Dantzler)?|Terrence(?:\\s+Brown)?|TB|Daisy(?:\\s+Boynton)?|Kat(?:\\s+Norsworthy)?|the\\s+case\\s+manager';
const STAFF_MODAL_RE = new RegExp(`^(?:Have\\s+)?(?:Case\\s+Manager\\s+)?(?:${STAFF_NAME_ALT})\\s+(?:must|should|needs?\\s+to|will)\\s+(?:immediately\\s+)?`, 'i');
const STAFF_VERB_RE = new RegExp(
    `^(?:Have\\s+)?(?:${STAFF_NAME_ALT})\\s+(?=(?:follow\\s+up|assist|complete|contact|continue|verify|update|schedule|conduct|monitor|review|help|ensure|call|reach|obtain|attempt|document|resolve|finalize|re-?establish|confirm|support)\\b)`,
    'i'
);

/** "Daisy must follow up …" / "Have Daisy assist …" → "Follow up …" / "Assist …" (reads directly to staff). */
function directStaffPrompt(step) {
    let s = String(step ?? '').trim().replace(/^[*_\s:]+/, '');
    s = s.replace(STAFF_MODAL_RE, '').replace(STAFF_VERB_RE, '');
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

function firstSentence(text) {
    const m = String(text ?? '').match(/^(.+?[.!?])(?:\s|$)/);
    return (m ? m[1] : String(text ?? '')).trim();
}

/** Pull the actionable "Immediate Next Step" out of one feedback bullet body. */
function extractNextStep(body) {
    const s = String(body ?? '');
    let m = s.match(/\bImmediate\s+next\s+step\s*(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/i);
    if (m && m[1].trim()) return m[1].trim();
    m = s.match(/The\s+immediate\s+next\s+step\s+is\s+(?:for\s+[A-Za-z .]+?\s+)?to\s+(.+?[.!?])(?:\s|$)/i) || s.match(/The\s+immediate\s+next\s+step\s+is\s+(?:for\s+[A-Za-z .]+?\s+)?to\s+(.+)$/i);
    if (m) return m[1].trim();
    m = s.match(/Supervisory\s+feedback\s+is\s+to\s+(.+?[.!?])(?:\s|$)/i) || s.match(/Supervisory\s+feedback\s+is\s+to\s+(.+)$/i);
    if (m) return m[1].trim();
    m = s.match(/Latest\s+note\s*\(([^)]*)\)\s*:\s*(.+)$/i);
    if (m) {
        const when = (m[1].match(/\d{4}-\d{2}-\d{2}/) || [m[1]])[0];
        return `Check in and log progress since the ${when} note ("${clip(m[2].trim().replace(/\s+/g, ' '), 140)}").`;
    }
    const sentences = s.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
    return sentences.length ? sentences[sentences.length - 1] : s.trim();
}

/** Collect feedback bullets from the Case Plan / RN Case Note / Kat coaching sections → Map(normName → { body, cm, recordId }). */
function parseFeedbackBullets(sections) {
    const out = new Map();
    const START_RE = /^(?:5\.\s*Case\s+Plan\s*&\s*Briefcase\s+Feedback|6\.\s*RN\s+Case\s+Note\s+Feedback|Case\s+Note\s+Coaching\s+Feedback)/i;
    for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        if (!START_RE.test(sec.title)) continue;
        let cm = '';
        for (let j = i; j < sections.length && (j === i || sections[j].level > sec.level); j++) {
            const sub = sections[j];
            const cmM = sub.title.match(/^Case\s+Manager:\s*(.+)$/i);
            if (cmM) cm = cmM[1].trim();
            for (const line of sub.lines) {
                const m = line.match(/^\s*-\s+\*\*(.+?)\*\*\s*:?\s*(.*)$/);
                if (!m) continue;
                const lead = m[1].replace(/:\s*$/, '').trim();
                const nm = lead.match(/^([^(:]+?)\s*(?:\(([^)]*)\))?\s*$/);
                const name = (nm ? nm[1] : lead).trim();
                const recordId = ((nm?.[2] || '').match(/#?\s*(\d{3,})/) || [])[1] || '';
                if (!name) continue;
                const key = normName(name);
                if (!out.has(key)) out.set(key, { name, recordId, cm, body: m[2].trim() });
            }
        }
    }
    return out;
}

function cellByKey(row, re) {
    const k = Object.keys(row || {}).find((h) => re.test(h));
    return k && !isBlankCell(row[k]) ? String(row[k]).trim() : '';
}

function cleanGate1Items(raw) {
    return String(raw ?? '')
        .replace(/…$/, '')
        .split(/,\s*/)
        .map((x) => x.trim())
        .filter((x) => x && !/^(?:waitlist ready|—|-|none)$/i.test(x));
}

function cmTokens(cm) {
    return String(cm ?? '')
        .split(/\s*(?:,|\/|&|\+|;|\band\b)\s*/i)
        .map(normName)
        .filter((x) => x && x !== '—');
}

/** Lower-case aliases of the center's Director + Program Manager (for RN caseload scoping). */
function centerStaffAliases(center) {
    const set = new Set();
    for (const p of [center.director, center.programManager]) {
        if (!p) continue;
        for (const a of [p.label, p.name, String(p.name || '').split(/\s+/)[0], ...(p.cmAliases || [])]) if (a) set.add(normName(a));
    }
    return set;
}

const DAISY_RN_ALIASES = new Set(['daisy', 'daisy boynton']);

/** True when an RN participant's Case Manager belongs on this center's card (FS centers: center CD/PM; RN: Daisy or unassigned). */
function isRnCmInScope(center, cm) {
    const tokens = cmTokens(cm);
    if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) {
        const aliases = centerStaffAliases(center);
        return tokens.some((t) => aliases.has(t));
    }
    if (center.key === 'reentry_nav') {
        return tokens.length === 0 || tokens.some((t) => DAISY_RN_ALIASES.has(t));
    }
    return true;
}

function isActiveOverrideExcluded(overrides, center, name, reportDate) {
    const entry = overrides?.participantOverrides?.[`${center.key}:${normName(name)}`];
    if (!entry) return false;
    if (!(entry.categories || []).includes('*')) return false;
    return entry.scope === 'permanent' || !entry.reportDate || entry.reportDate === reportDate;
}

function daysBetween(fromDate, toDate) {
    const a = Date.parse(`${fromDate}T12:00:00Z`);
    const b = Date.parse(`${toDate}T12:00:00Z`);
    return Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.round((b - a) / 86_400_000);
}

const ALSO_NOTES = {
    skillcat_stall: { text: 'SkillCat stalled (0 lessons in 5 days)', seen: /skillcat/i },
    missing_employer_options: { text: 'needs ≥2 Employer Partner options on Case Plan (Wk 4+)', seen: /employer\s+partner|employer\s+option/i },
    missing_cm: { text: 'CM session due by Friday', seen: /\bCM\b|case\s+management\s+session|coaching\s+session/i },
    missing_drug_test: { text: 'drug screen due by Friday', seen: /drug\s+(?:test|screen)/i },
    bio_info_payroll: { text: 'Bio Info incomplete in Apricot', seen: /bio\s+info/i },
    behavior_concern_case_note: { text: 'conduct issue logged in case notes', seen: /conduct|behavio/i },
    out_of_area_relocation: { text: 'out-of-area move mentioned', seen: /relocat|out[- ]of[- ]area|mov(?:e|ing)\s+to/i },
    missing_case_plan: { text: 'no Case Plan on file', seen: /case\s+plan/i },
    incomplete_case_plan: { text: 'Case Plan fields incomplete', seen: /case\s+plan/i },
    briefcase_pace: { text: 'Briefcase behind Week 4 pace', seen: /briefcase/i },
    missing_briefcase: { text: 'no Briefcase initialized', seen: /briefcase/i },
    rn_no_contact: { text: 'no contact in 7+ days', seen: /contact|reach|unanswered/i },
    job_checkin: { text: 'job check-in overdue (30 days)', seen: /job\s+check/i },
    missing_weekly_cp_review: { text: 'weekly CD/PM Case Plan review pending', seen: /weekly\s+(?:cd|case\s+plan)\s+review/i },
    release_handoff: { text: 'release handoff checklist due', seen: /handoff/i },
    missing_release_date: { text: 'no projected release date on file', seen: /release\s+date/i },
    waitlist_queue_jump: { text: 'waitlist queue-jump note needed', seen: /queue/i },
    waitlist_orientation_conflict: { text: 'Waitlist status conflicts with Orientation/enrollment', seen: /waitlist/i },
    dual_program_enrollment: { text: 'enrolled in two programs (missing exit date)', seen: /exit\s+date/i },
    waitlist_unready_gate1: { text: 'on Waitlist below 9/9 Gate 1', seen: /gate\s*1/i },
};

const SUSPENSION_INQUIRY_RE = /(?:DMV|license|licen[cs]e|DL|driver'?s\s+license)\s+suspension(?:\s+inquiry)?|suspension\s+inquiry|suspended\s+(?:license|DL)|license\s+(?:is\s+)?suspended/gi;
const CONDUCT_RE = /\b(?:conduct|attendance|suspen(?:ded|sions?)|dismiss(?:al|ed)?|relocat\w*|out[- ]of[- ]area|crisis|theft|overdose|tardiness|tardy|infractions?|final\s+warning)\b/i;
const WARNING_RE = /\b(?:conduct|attendance|suspen(?:ded|sions?)|dismiss(?:al|ed)?|tardiness|tardy|crisis|unanswered|phone\s+(?:errors?|issues?)|relocat\w*|out[- ]of[- ]area|pending\s+charges?|theft|overdose|voicemail|undelivered)\b/i;
const NO_REACH_RE = /unanswered|voicemail|undelivered|phone\s+(?:errors?|issues?|broke)|unable\s+to\s+reach|unsuccessful|communication\s+(?:issues?|roadblocks?|lapsed)|sporadic/i;
const ROUTINE_STEP_RE = /^(?:continue|maintain)\s+(?:structured\s+coaching|monitoring|ongoing|regular|weekly\s+check)/i;

/**
 * Build the per-participant "Needs Discussion" list (sorted by priority) + "On Track" list for one center's report.
 * flags should be the post-override flags (resolved ones are ignored). Returns
 * { priority, overflow, onTrack, discussions, activeCounts }.
 */
function parseParticipantDiscussions({ center, md = '', sections = null, extraSections = [], reportDate, flags = [], overrides = null, asOfDate = null }) {
    const secs = sections || splitSections(redactReportPii(md));
    const allRnSecs = extraSections.length ? [...secs, ...extraSections] : secs;
    const portal = loadPortalIndex();
    const feedback = parseFeedbackBullets(allRnSecs);
    const isFsCenter = FIRST_SHIFT_CENTER_KEYS.includes(center.key);
    const people = new Map(); // normName → participant
    const add = (p) => {
        const key = normName(p.name);
        if (!key || isActiveOverrideExcluded(overrides, center, p.name, reportDate)) return;
        const prev = people.get(key);
        people.set(key, prev ? { ...p, ...prev, recordId: prev.recordId || p.recordId } : p);
    };

    // 1. First Shift dashboard (all active FS participants at a First Shift center).
    if (isFsCenter) {
        const dash = secs.find((s) => /First Shift Active Dashboard/i.test(s.title));
        for (const r of dash ? parseTable(dash.lines) : []) {
            if (isBlankCell(r.Name)) continue;
            add({
                program: 'First Shift',
                recordId: cellByKey(r, /^record\s*id$/i),
                name: String(r.Name).trim(),
                weeks: cellByKey(r, /^wks?\b|^weeks?\b/i) || '—',
                pointsWeek: cellByKey(r, /^pts/i),
                casePlanStatus: cellByKey(r, /^case\s*plan/i),
                gate1: cellByKey(r, /^gate\s*1/i),
                gate2: cellByKey(r, /^gate\s*2/i),
                drugTest: cellByKey(r, /drug/i),
                cmSession: cellByKey(r, /cm\s*session/i),
            });
        }
    }

    // 2. Reentry Navigation dashboards, scoped to this center's own staff (FS centers) or Daisy / unassigned (RN).
    if (center.key !== 'prison') {
        for (const s of allRnSecs) {
            if (!/Reentry Navigation Active Dashboard|Active RN Caseload Dashboard/i.test(s.title)) continue;
            for (const r of parseTable(s.lines)) {
                if (isBlankCell(r.Name)) continue;
                const cm = cellByKey(r, /case\s*manager/i);
                if (!isRnCmInScope(center, cm)) continue;
                add({
                    program: 'Reentry Navigation',
                    recordId: cellByKey(r, /^record\s*id$/i),
                    name: String(r.Name).trim(),
                    cm,
                    casePlanStatus: cellByKey(r, /^case\s*plan/i),
                    gate1: cellByKey(r, /^gate\s*1/i),
                    gate2: cellByKey(r, /^gate\s*2/i),
                    lastContact: cellByKey(r, /last\s*contact/i),
                });
            }
        }
    }

    // 3. Prison: Kat's community caseload (all) + Pre-Release participants with a ≤ 60d release or no release date.
    let preReleaseCount = 0;
    if (center.key === 'prison') {
        const p2 = secs.find((s) => /Part 2\b.*Kat/i.test(s.title));
        for (const r of p2 ? parseTable(p2.lines) : []) {
            if (isBlankCell(r.Name)) continue;
            add({
                program: cellByKey(r, /^program$/i) || 'Reentry Navigation',
                recordId: cellByKey(r, /^(?:record\s*)?id$/i),
                name: String(r.Name).trim(),
                cm: 'Kat',
                casePlanStatus: cellByKey(r, /^case\s*plan/i),
                gate1: cellByKey(r, /^gate\s*1/i),
                gate2: cellByKey(r, /^gate\s*2/i),
                lastContact: cellByKey(r, /last\s*contact/i),
                flagsText: cellByKey(r, /^flags$/i),
            });
        }
        const roster = secs.find((s) => /Active Pre-Release Roster/i.test(s.title));
        const upcoming = secs.find((s) => /Upcoming Releases/i.test(s.title));
        const upcomingRows = (upcoming ? parseTable(upcoming.lines) : []).filter((r) => !isBlankCell(r.Name));
        const upcomingByName = new Map(upcomingRows.map((r) => [normName(r.Name), r]));
        const rosterRows = (roster ? parseTable(roster.lines) : []).filter((r) => !isBlankCell(r.Name));
        preReleaseCount = rosterRows.length;
        const seen = new Set();
        for (const r of [...upcomingRows, ...rosterRows]) {
            const key = normName(r.Name);
            if (seen.has(key)) continue;
            seen.add(key);
            const projected = cellByKey(r, /projected\s*release/i);
            const countdown = cellByKey(r, /countdown/i);
            const days = parseInt((countdown.match(/(-?\d+)\s*d/) || [])[1], 10);
            const missingDate = !projected || /not on file/i.test(countdown);
            const up = upcomingByName.get(key);
            if (!(up || missingDate || (!Number.isNaN(days) && days <= 60))) continue;
            add({
                program: 'Pre-Release',
                recordId: cellByKey(r, /^(?:record\s*)?id$/i),
                name: String(r.Name).trim(),
                projectedRelease: projected,
                countdown: missingDate ? '' : countdown,
                releaseDays: Number.isNaN(days) ? null : days,
                missingReleaseDate: missingDate,
                handoffChecklist: up ? cellByKey(up, /handoff/i) : '',
            });
        }
    }

    // 4. Briefcase metadata (open Gate 1 items + 90-day goal).
    const briefcaseRows = new Map();
    for (const s of allRnSecs) {
        if (!/Active (?:First Shift|Reentry Navigation) Briefcases|Gate 1 Waitlist Readiness & Missing Barriers/i.test(s.title)) continue;
        for (const r of parseTable(s.lines)) {
            if (isBlankCell(r.Name)) continue;
            const key = normName(r.Name);
            const prev = briefcaseRows.get(key) || {};
            briefcaseRows.set(key, {
                openGate1Items: prev.openGate1Items?.length ? prev.openGate1Items : cleanGate1Items(cellByKey(r, /open\s*gate\s*1|missing\s*barriers/i)),
                goal90Day: prev.goal90Day || cellByKey(r, /90-?day\s*goal/i),
            });
        }
    }

    // 5. Talking points + flag merge + classification.
    const openFlags = (flags || []).filter((f) => !f.resolved);
    const weekday = weekdayOf(asOfDate || reportDate);
    const discussions = [];
    const onTrack = [];
    for (const p of people.values()) {
        const key = normName(p.name);
        const bc = briefcaseRows.get(key) || {};
        const portalEntry = findPortalEntry(portal, p);
        const noChronic = portalEntry ? hasNoChronicHealth(portalEntry.briefcase, portalEntry.profile) : false;
        let openGate1Items = bc.openGate1Items || [];
        if (noChronic) openGate1Items = openGate1Items.filter((x) => !/chronic\s+health|daily\s+med/i.test(x));

        const fb = feedback.get(key);
        let body = fb ? fb.body : '';
        body = stripModule7(scrubClassroomScores(redactInlinePii(body)));
        if (noChronic) body = stripMedicalPrompts(body);
        let step = body ? extractNextStep(body) : '';
        if (noChronic) step = stripMedicalPrompts(step);
        let prompt = directStaffPrompt(step);
        if (!prompt) {
            if (p.program === 'Pre-Release') {
                prompt = p.missingReleaseDate
                    ? 'Confirm the projected release date with the facility and log it in Apricot.'
                    : `Work the release handoff checklist${p.handoffChecklist ? ` (${p.handoffChecklist})` : ''} and confirm the target center.`;
            } else if (openGate1Items.length) {
                prompt = `Clear open Gate 1 items: ${openGate1Items.join(', ')}.`;
            } else {
                prompt = 'Check in and log a case note today.';
            }
        }
        prompt = stripModule7(scrubClassroomScores(redactInlinePii(prompt)));

        const myFlags = openFlags.filter((f) => (f.people || []).some((fp) => normName(fp.name) === key));
        const categories = new Set(myFlags.map((f) => f.category));
        const also = [];
        for (const f of myFlags) {
            const def = ALSO_NOTES[f.category];
            const text = def ? def.text : f.label || f.title;
            if (def && def.seen.test(prompt)) continue;
            if (noChronic && /medical|chronic|daily\s+med/i.test(text)) continue;
            if (!also.includes(text)) also.push(text);
        }
        const alsoNote = also.slice(0, 4).join('; ');

        const scanText = `${body} ${step}`.replace(SUSPENSION_INQUIRY_RE, '');
        const gate1Done = /^9\s*\/\s*9$/.test(p.gate1 || '') || /waitlist\s+ready/i.test(p.gate1 || '');
        const isOnTrack =
            p.program !== 'Pre-Release' &&
            myFlags.length === 0 &&
            /^yes$/i.test(p.casePlanStatus || '') &&
            gate1Done &&
            !WARNING_RE.test(scanText) &&
            ROUTINE_STEP_RE.test(prompt);

        const item = {
            name: p.name,
            recordId: p.recordId || fb?.recordId || '',
            program: p.program,
            cm: p.cm || fb?.cm || '',
            weeks: p.weeks || '',
            countdown: p.countdown || '',
            gate1: p.gate1 || '',
            casePlanStatus: p.casePlanStatus || '',
            lastContact: p.lastContact || '',
            openGate1Items,
            goal90Day: bc.goal90Day || '',
            noChronicHealth: noChronic,
            prompt,
            alsoNote,
            flagCategories: [...categories],
        };
        if (isOnTrack) {
            onTrack.push(item);
            continue;
        }

        let score = 0;
        if (CONDUCT_RE.test(scanText) || categories.has('behavior_concern_case_note') || categories.has('out_of_area_relocation')) score += 100;
        if (Number(p.weeks) === 1 || /^1\b/.test(String(p.weeks || '')) || /^no$/i.test(p.casePlanStatus || '') || categories.has('missing_case_plan') || (p.program === 'Pre-Release' && p.releaseDays !== null && p.releaseDays <= 60) || categories.has('release_handoff')) score += 70;
        const contactGap = p.lastContact && /^\d{4}-\d{2}-\d{2}$/.test(p.lastContact) ? daysBetween(p.lastContact, reportDate) : NaN;
        if (categories.has('rn_no_contact') || contactGap > 7 || NO_REACH_RE.test(scanText)) score += 60;
        if (/^8\s*\/\s*9$/.test(p.gate1 || '') || /^partial$/i.test(p.casePlanStatus || '') || categories.has('incomplete_case_plan')) score += 50;
        if (
            (p.gate1 && !gate1Done) ||
            categories.has('missing_employer_options') ||
            categories.has('skillcat_stall') ||
            ((weekday === 4 || weekday === 5) && (categories.has('missing_cm') || categories.has('missing_drug_test'))) ||
            p.missingReleaseDate ||
            categories.has('missing_release_date')
        ) {
            score += 30;
        }
        item.score = score;
        discussions.push(item);
    }
    discussions.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    onTrack.sort((a, b) => a.name.localeCompare(b.name));
    return {
        priority: discussions.slice(0, MAX_MAIN_DISCUSSIONS),
        overflow: discussions.slice(MAX_MAIN_DISCUSSIONS),
        onTrack,
        discussions,
        activeCounts: {
            firstShift: [...people.values()].filter((x) => x.program === 'First Shift').length,
            rn: [...people.values()].filter((x) => x.program !== 'First Shift' && x.program !== 'Pre-Release').length,
            preRelease: preReleaseCount,
        },
    };
}

function reportPathFor(center, reportDate) {
    return path.join(REPORTS_ROOT, reportDate, `Turn90_Combined_Report_${center.reportSlug}_${reportDate}.md`);
}

/** Latest YYYY-MM-DD directory that contains at least one center Combined Report (optionally ≤ onOrBefore). */
function findLatestReportDate({ onOrBefore = null } = {}) {
    try {
        const dirs = fs
            .readdirSync(REPORTS_ROOT, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
            .map((d) => d.name)
            .filter((d) => !onOrBefore || d <= onOrBefore)
            .sort()
            .reverse();
        for (const d of dirs) {
            if (CENTERS.some((c) => fs.existsSync(reportPathFor(c, d)))) return d;
        }
    } catch (e) {
        console.warn('[Center Ops] Could not list supervision reports:', e.message);
    }
    return null;
}

/** True when reportDate (YYYY-MM-DD) is within [0, maxAgeDays] calendar days of America/New_York today. */
function isRecentReportDate(reportDate, maxAgeDays = 3) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(reportDate || ''))) return false;
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [ry, rm, rd] = reportDate.split('-').map(Number);
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const diffDays = (Date.UTC(ty, tm - 1, td) - Date.UTC(ry, rm - 1, rd)) / 86_400_000;
    return diffDays >= 0 && diffDays <= maxAgeDays;
}

function readCenterReportMarkdown(center, reportDate) {
    const p = reportPathFor(center, reportDate);
    try {
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    } catch {
        return '';
    }
}

function overrideAppliesTo(entry, category, reportDate) {
    if (!entry) return false;
    if (entry.scope !== 'permanent' && entry.reportDate && entry.reportDate !== reportDate) return false;
    const cats = entry.categories || ['*'];
    return cats.includes('*') || cats.includes(category);
}

/** Apply Tier 1 participant overrides, approved Tier 2 suppressions, and resolution status. */
function applyOverrides(center, flags, reportDate, overrides = readCenterOverrides()) {
    const suppressed = new Set(overrides.suppressedCategories?.[center.key] || []);
    const out = [];
    for (const flag of flags) {
        if (suppressed.has(flag.category)) continue;
        const hiddenPeople = [];
        const people = flag.people.filter((p) => {
            const entry = overrides.participantOverrides?.[`${center.key}:${normName(p.name)}`];
            if (overrideAppliesTo(entry, flag.category, reportDate)) {
                hiddenPeople.push({ name: p.name, note: entry.note });
                return false;
            }
            return true;
        });
        if (flag.people.length && !people.length) continue; // every person was corrected away
        const resolved = overrides.resolvedFlags?.[flagKey(reportDate, flag.id)] || null;
        out.push({ ...flag, people, hiddenPeople, resolved });
    }
    return out;
}

// ---------------------------------------------------------------------------
// Repeat / Unresolved-in-Apricot streak tracking
// ---------------------------------------------------------------------------
const PRIOR_PARSED_CACHE_MAX = 60;
const priorParsedCache = new Map(); // `${centerKey}:${date}:${mtimeMs}` → parsed flags (LRU by insertion order)
const REPEAT_LOOKBACK_DAYS = 7;
const PRIOR_HANDLED_LOOKBACK = 5;

/** Prior YYYY-MM-DD report directories (< reportDate), newest-first, up to maxDays. */
function listPriorReportDates(reportDate, maxDays = REPEAT_LOOKBACK_DAYS) {
    try {
        return fs
            .readdirSync(REPORTS_ROOT, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name) && d.name < reportDate)
            .map((d) => d.name)
            .sort()
            .reverse()
            .slice(0, maxDays);
    } catch {
        return [];
    }
}

/** Parsed (pre-override) flags for a prior report, or null when that center has no report that day. */
function getPriorParsedFlags(center, reportDate) {
    const p = reportPathFor(center, reportDate);
    let mtimeMs;
    try {
        mtimeMs = fs.statSync(p).mtimeMs;
    } catch {
        return null;
    }
    const key = `${center.key}:${reportDate}:${mtimeMs}`;
    if (priorParsedCache.has(key)) {
        const v = priorParsedCache.get(key);
        priorParsedCache.delete(key);
        priorParsedCache.set(key, v);
        return v;
    }
    let flags = null;
    try {
        flags = parseCenterReport(center, fs.readFileSync(p, 'utf8'), reportDate, { withDiscussions: false }).flags;
    } catch (e) {
        console.warn(`[Center Ops] Could not parse prior report ${center.key} ${reportDate}:`, e.message);
        flags = [];
    }
    priorParsedCache.set(key, flags);
    while (priorParsedCache.size > PRIOR_PARSED_CACHE_MAX) priorParsedCache.delete(priorParsedCache.keys().next().value);
    return flags;
}

function flagProgramSuffix(id) {
    const m = String(id || '').match(/-(fs|rn)(?:-\d+)?$/);
    return m ? m[1] : '';
}

/** Same underlying issue? Same category (+ same id when program-tagged) and ≥1 shared participant (zero_points: category match suffices). */
function flagsOverlap(currFlag, prevFlag) {
    if (!currFlag || !prevFlag || currFlag.category !== prevFlag.category) return false;
    if (flagProgramSuffix(currFlag.id) && currFlag.id !== prevFlag.id) return false;
    if (currFlag.category === 'zero_points') return true;
    const prevNames = new Set((prevFlag.people || []).map((p) => normName(p.name)).filter(Boolean));
    return (currFlag.people || []).some((p) => prevNames.has(normName(p.name)));
}

/** Annotate flags with repeatDays + priorHandledButUnfixed; escalate severity of open repeat flags. Mutates + returns flags. */
function annotateRepeatFlags(center, flags, reportDate, overrides = readCenterOverrides()) {
    const priorDates = listPriorReportDates(reportDate, REPEAT_LOOKBACK_DAYS);
    const prior = priorDates
        .map((d) => ({ d, flags: getPriorParsedFlags(center, d) }))
        .filter((x) => x.flags !== null); // skip days without a report for this center
    for (const flag of flags) {
        let repeatDays = 1;
        let streakOpen = true;
        let priorHandledButUnfixed = null;
        prior.forEach(({ d, flags: priorFlags }, idx) => {
            const matched = priorFlags.find((pf) => flagsOverlap(flag, pf));
            if (streakOpen) {
                if (matched) repeatDays += 1;
                else streakOpen = false;
            }
            if (!priorHandledButUnfixed && matched && idx < PRIOR_HANDLED_LOOKBACK) {
                const entry = overrides.resolvedFlags?.[flagKey(d, matched.id)] || overrides.resolvedFlags?.[flagKey(d, flag.id)];
                if (entry) priorHandledButUnfixed = { reportDate: d, ...entry };
            }
        });
        flag.repeatDays = repeatDays;
        flag.priorHandledButUnfixed = priorHandledButUnfixed;
        if (!flag.resolved && (priorHandledButUnfixed || repeatDays >= 4)) flag.severity = 'high';
    }
    return flags;
}

/**
 * Load + parse + apply overrides for one center. Returns { center, reportDate, found, flags, open, resolved, briefcaseSummary,
 * firstShiftRoster, participantDiscussions: { priority, overflow, onTrack }, activeCounts, activeRosterCounts }.
 */
function loadCenterFlags(centerKey, reportDate) {
    const center = getCenter(centerKey);
    if (!center) throw new Error(`Unknown center ${centerKey}`);
    const md = readCenterReportMarkdown(center, reportDate);
    const emptyDiscussions = { priority: [], overflow: [], onTrack: [] };
    if (!md) {
        return {
            center,
            reportDate,
            found: false,
            flags: [],
            open: [],
            resolved: [],
            briefcaseSummary: [],
            firstShiftRoster: [],
            participantDiscussions: emptyDiscussions,
            activeCounts: null,
            activeRosterCounts: null,
        };
    }
    const parsed = parseCenterReport(center, md, reportDate, { withDiscussions: false });
    const overrides = readCenterOverrides();
    const flags = annotateRepeatFlags(center, applyOverrides(center, parsed.flags, reportDate, overrides), reportDate, overrides);
    const firstShiftRoster = (parsed.firstShiftRoster || []).filter((p) => {
        const entry = overrides.participantOverrides?.[`${center.key}:${normName(p.name)}`];
        return !(entry && entry.scope === 'permanent' && (entry.categories || []).includes('*'));
    });
    let participantDiscussions = emptyDiscussions;
    let activeCounts = null;
    try {
        // Post-override flags: corrected/discharged people are excluded and open flags merge into talking points.
        const extraSections = FIRST_SHIFT_CENTER_KEYS.includes(center.key) ? readStatewideRnSections(reportDate) : [];
        const pd = parseParticipantDiscussions({ center, md, extraSections, reportDate, flags, overrides, asOfDate: reportDate });
        participantDiscussions = { priority: pd.priority, overflow: pd.overflow, onTrack: pd.onTrack };
        activeCounts = pd.activeCounts;
    } catch (e) {
        console.warn(`[Center Ops] Participant discussions failed for ${center.key} ${reportDate}:`, e.message);
    }
    return {
        center,
        reportDate,
        found: true,
        flags,
        open: flags.filter((f) => !f.resolved),
        resolved: flags.filter((f) => f.resolved),
        briefcaseSummary: parsed.briefcaseSummary,
        firstShiftRoster,
        participantDiscussions,
        activeCounts,
        activeRosterCounts: activeCounts,
    };
}

function loadAllCenterFlags(reportDate) {
    return CENTERS.map((c) => loadCenterFlags(c.key, reportDate));
}

/** Redacted report text for Q&A grounding (no SSN rows, no exited-participant tables). */
function getCenterReportContext(centerKey, reportDate, maxChars = 30000) {
    const center = getCenter(centerKey);
    if (!center || !reportDate) return '';
    const cleaned = redactReportPii(readCenterReportMarkdown(center, reportDate))
        .replace(/### Previous Week Exits[\s\S]*?(?=\n## |\n---|\n### |$)/gi, '')
        .replace(/## 1d\. Pre-Release Exit Outcomes[\s\S]*?(?=\n---|\n# |$)/gi, '');
    const directive = '[Active-Only Rule: Only give feedback on actively enrolled participants listed in the Active Dashboards below (those with no Program Exit Date).]\n\n';
    return clip(`${directive}${cleaned}`, maxChars);
}

/** Paths for the all-centers Master (Universal) Supervision Report + optional SkillCat PDF for reportDate. */
function universalReportPathsFor(reportDate) {
    return {
        universalMd: path.join(REPORTS_ROOT, reportDate, 'Turn90_Combined_Report_Universal_' + reportDate + '.md'),
        universalPdf: path.join(REPORTS_ROOT, reportDate, 'Turn90_Combined_Report_Universal_' + reportDate + '.pdf'),
        skillcatPdf: path.join(path.dirname(REPORTS_ROOT), 'SkillCat_Supervision_Report_' + reportDate + '.pdf'),
    };
}

/** Redacted Master (Universal) Supervision Report text for #t90-master-ops Q&A grounding. */
function getUniversalReportContext(reportDate, maxChars = 28000) {
    if (!reportDate) return '';
    let md = '';
    try {
        md = fs.readFileSync(universalReportPathsFor(reportDate).universalMd, 'utf8');
    } catch {
        return '';
    }
    const cleaned = redactReportPii(md)
        .replace(/### Previous Week Exits[\s\S]*?(?=\n## |\n---|\n### |$)/gi, '')
        .replace(/## 1d\. Pre-Release Exit Outcomes[\s\S]*?(?=\n---|\n# |$)/gi, '');
    return clip(cleaned, maxChars);
}

// ---------------------------------------------------------------------------
// Block Kit builders
// ---------------------------------------------------------------------------
const SECTION_LIMIT = 2900;
const MAX_FLAGS_PER_CARD = 20; // header + context + 20×(section+actions) + overflow + footer ≤ 50
const MAX_PEOPLE_SHOWN = 6;

function section(text, blockId) {
    const b = { type: 'section', text: { type: 'mrkdwn', text: clip(text, SECTION_LIMIT) || ' ' } };
    if (blockId) b.block_id = blockId;
    return b;
}

function context(text, blockId) {
    const b = { type: 'context', elements: [{ type: 'mrkdwn', text: clip(text, SECTION_LIMIT) || ' ' }] };
    if (blockId) b.block_id = blockId;
    return b;
}

function btn(text, actionId, value, style) {
    const b = { type: 'button', text: { type: 'plain_text', text: clip(text, 75), emoji: true }, action_id: actionId, value: clip(value, 2000) };
    if (style) b.style = style;
    return b;
}

/** `• *Name* (#id · CM: X) — missing …` */
function personLine(p) {
    const meta = [];
    if (p.recordId) meta.push(`#${escapeMrkdwn(p.recordId)}`);
    if (p.cm) meta.push(`CM: ${escapeMrkdwn(p.cm)}`);
    let s = `*${escapeMrkdwn(p.name)}*${meta.length ? ` (${meta.join(' · ')})` : ''}`;
    const detail = cleanPersonDetail(p.detail);
    if (detail) s += ` — ${escapeMrkdwn(clip(detail, 160))}`;
    return `• ${s}`;
}

/** Compact inline "Who (exact what)" for Roll-Up lines: up to 4 people. */
function rollupWhoText(people, maxPeople = 4) {
    const list = Array.isArray(people) ? people : [];
    const shown = list.slice(0, maxPeople).map((p) => {
        const detail = cleanPersonDetail(p.detail);
        return `${p.name}${detail ? ` (${clip(detail, 60)})` : ''}`;
    });
    return shown.join(', ') + (list.length > maxPeople ? ` +${list.length - maxPeople} more` : '');
}

function repeatBadgeText(flag) {
    if (flag.priorHandledButUnfixed) {
        const ph = flag.priorHandledButUnfixed;
        const who = ph.by ? ` by <@${ph.by}>` : '';
        const dayTag = flag.repeatDays >= 2 ? ` · Day ${flag.repeatDays}` : '';
        return `🔁 *Still firing in Apricot* _(marked ✓ Handled on ${escapeMrkdwn(ph.reportDate)}${who}${ph.note ? `: "${escapeMrkdwn(clip(ph.note, 90))}"` : ''}${dayTag})_`;
    }
    if (flag.repeatDays >= 3) return `🔁 _Day ${flag.repeatDays} consecutive in Apricot_`;
    return '';
}

function flagSectionText(flag) {
    const emoji = FLAG_EMOJI[flag.category] || '🚩';
    const count = flag.people.length;
    if (flag.resolved) {
        const who = flag.resolved.by ? `<@${flag.resolved.by}>` : 'staff';
        return `✅ ~${escapeMrkdwn(flag.title)}~ — handled by ${who}${flag.resolved.note ? `: _${escapeMrkdwn(clip(flag.resolved.note, 300))}_` : ''}`;
    }
    const lines = [`${flag.severity === 'high' ? '⚠️ ' : ''}*${emoji} ${escapeMrkdwn(flag.title)}* (${count})`];
    const repeatLine = repeatBadgeText(flag);
    if (repeatLine) lines.push(repeatLine);
    for (const p of flag.people.slice(0, MAX_PEOPLE_SHOWN)) lines.push(personLine(p));
    if (count > MAX_PEOPLE_SHOWN) lines.push(`_+${count - MAX_PEOPLE_SHOWN} more in the full report._`);
    if (flag.hiddenPeople?.length) lines.push(`_${flag.hiddenPeople.length} corrected by staff and hidden._`);
    return lines.join('\n');
}

function flagActionValue(reportDate, flagId) {
    return JSON.stringify({ d: reportDate, f: flagId });
}

/** Accepts legacy per-flag values { d, f, c? } and the unified footer value { d, c } (flagId null). */
function parseFlagActionValue(value) {
    try {
        const v = JSON.parse(value);
        if (!v || !v.d) return null;
        return { reportDate: v.d, flagId: v.f || null, centerKey: v.c || null };
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Daily Game Plan — role split, day-of-week rhythm, classroom folding
// ---------------------------------------------------------------------------
/** Flags owned by the Center Director (conduct / integrity / repeat offenders); everything else goes to the PM. */
const CD_FLAG_CATEGORIES = new Set([
    'behavior_concern_case_note',
    'zero_points',
    'out_of_area_relocation',
    'waitlist_queue_jump',
    'waitlist_orientation_conflict',
    'dual_program_enrollment',
    'missing_weekly_cp_review',
]);

function isRepeatFlag(f) {
    return Boolean(f.priorHandledButUnfixed) || (f.repeatDays || 0) >= 3;
}

function sortTasks(list) {
    return list
        .map((f, i) => ({ f, i }))
        .sort(
            (a, b) =>
                (b.f.severity === 'high') - (a.f.severity === 'high') ||
                isRepeatFlag(b.f) - isRepeatFlag(a.f) ||
                a.i - b.i
        )
        .map((x) => x.f);
}

/** Split open flags into Center Director vs Program Manager tasks (or a single owner list for combined-owner centers). */
function partitionTasksByRole(center, flags = []) {
    const openFlags = sortTasks((flags || []).filter((f) => !f.resolved));
    const resolvedFlags = (flags || []).filter((f) => f.resolved);
    if (center.combinedOwner) return { ownerTasks: openFlags, cdTasks: [], pmTasks: [], openFlags, resolvedFlags };
    const cdTasks = [];
    const pmTasks = [];
    for (const f of openFlags) {
        if (CD_FLAG_CATEGORIES.has(f.category) || Boolean(f.priorHandledButUnfixed) || (f.repeatDays || 0) >= 4) cdTasks.push(f);
        else pmTasks.push(f);
    }
    return { ownerTasks: [], cdTasks, pmTasks, openFlags, resolvedFlags };
}

/** True when monday-pay-signoff.js already recorded this center's sign-off within ~2 days of asOfDate (read-only, never throws). */
function isPaySignedOff(centerKey, asOfDate) {
    try {
        const state = readJsonSafe(FS_PAY_SIGNOFF_STATE_PATH);
        if (!state || typeof state !== 'object' || !state.weeks || typeof state.weeks !== 'object') return false;
        const ref = Date.parse(`${asOfDate}T17:00:00Z`);
        if (Number.isNaN(ref)) return false;
        for (const wk of Object.values(state.weeks)) {
            const cw = wk?.centers?.[centerKey];
            if (!cw || typeof cw !== 'object') continue;
            const signed = Boolean(cw.signedOff || cw.signed_off) || ['approved', 'signed_off', 'signedoff'].includes(String(cw.status || '').toLowerCase());
            if (!signed) continue;
            const at = Date.parse(cw.signedOffAtIso || cw.signedOffAt || cw.signed_off_at || cw.at || '');
            if (!Number.isNaN(at) && Math.abs(ref - at) <= 2 * 86_400_000) return true;
        }
    } catch {
        /* missing / malformed state → show the reminder */
    }
    return false;
}

/** Day-of-week operating rhythm reminders → [{ role: 'cd'|'pm'|'owner', text }]. */
function buildDailyRhythmReminders(center, asOfDate) {
    const weekday = weekdayOf(asOfDate);
    const isFs = FIRST_SHIFT_CENTER_KEYS.includes(center.key);
    const leadRole = center.combinedOwner ? 'owner' : 'cd';
    const out = [];
    if (weekday === 1 && isFs && !isPaySignedOff(center.key, asOfDate)) {
        out.push({ role: leadRole, text: '• *Payroll Sign-Off (Due 11:30 AM):* Review & sign off prior-week First Shift Points & Pay card.' });
    }
    if ((weekday === 2 || weekday === 3) && (isFs || center.key === 'reentry_nav')) {
        out.push({ role: leadRole, text: '• *Wed Afternoon Orientation:* Verify ~3:1 Call→20s VM→SMS confirmations & 9/9 Gate 1 readiness.' });
    }
    if (weekday === 5 && isFs) {
        out.push({ role: leadRole, text: '• *4:00 PM Friday Roster:* Submit Friday Roster & Seat-Saving SkillCat form when posted at 4:00 PM.' });
    }
    return out;
}

/** One qualitative classroom line: zero numeric scores, no Module 7, no markdown markers, ≤ ~180 chars. */
function cleanEvalLine(text, stripScoresFn = null) {
    let s = String(text ?? '');
    s = scrubClassroomScores(stripScoresFn ? stripScoresFn(s) : s);
    s = stripModule7(s);
    if (/\bscores?\b[^\n]*\d/i.test(s) || /\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5)\b/.test(s) || /\b\d{1,3}(?:\.\d+)?\s*%/.test(s)) return '';
    s = s
        .replace(/^\s*#{1,6}\s*/, '')
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/[*_`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return clip(s, 180);
}

/** Classroom eval job → 2–3 qualitative Game Plan lines ("Keep Doing" / "Adjust Today"). [] when no eval. */
function summarizeClassroomEvalForGamePlan(evalJob, stripScoresFn = null, center = null) {
    if (!evalJob) return [];
    const raw = String(evalJob.output_markdown || evalJob.output_payload?.briefMarkdown || '');
    // Scrub the whole text first so any score line is gone before sectioning.
    const cleaned = stripModule7(scrubClassroomScores(stripScoresFn ? stripScoresFn(raw) : raw))
        .split('\n')
        .filter((l) => !MODULE7_RE.test(l))
        .join('\n');
    const well = [];
    const improve = [];
    const anyBullets = [];
    let bucket = null;
    for (const line of cleaned.split('\n')) {
        const heading = line.match(/^\s*(?:#{1,6}\s*|\*\*|__)?\s*([^*_#:]+?)\s*(?:\*\*|__)?\s*:?\s*(?:\*\*)?\s*$/);
        const isBullet = /^\s*(?:[-*•]|\d+[.)])\s+/.test(line);
        if (!isBullet && heading && /^(?:#|\*\*|__)/.test(line.trim())) {
            const h = heading[1];
            bucket = /what\s+went\s+well|strengths|keep\s+doing|glows?/i.test(h)
                ? 'well'
                : /how\s+to\s+improve|do[’']?s\s*(?:&|and)\s*don[’']?ts|improve|adjust|grows?/i.test(h)
                ? 'improve'
                : null;
            continue;
        }
        if (!isBullet) continue;
        const text = cleanEvalLine(line, null);
        if (!text) continue;
        anyBullets.push(text);
        if (bucket === 'well' && well.length < 2) well.push(text);
        if (bucket === 'improve' && improve.length < 2) improve.push(text);
    }
    const label = center?.label ? `Classroom Feedback — ${center.label}` : 'Classroom Feedback';
    const lines = [`_🎓 ${escapeMrkdwn(clip(evalJob.title || label, 120))} (qualitative, zero numeric scores)_`];
    if (well.length) lines.push(`• *Class — Keep Doing:* ${well.map(escapeMrkdwn).join(' · ')}`);
    if (improve.length) lines.push(`• *Class — Adjust Today:* ${improve.map(escapeMrkdwn).join(' · ')}`);
    if (!well.length && !improve.length && anyBullets.length) lines.push(`• *Class Coaching:* ${anyBullets.slice(0, 2).map(escapeMrkdwn).join(' · ')}`);
    return lines;
}

function flagPeopleNames(flags, category, max = 4) {
    const f = (flags || []).find((x) => !x.resolved && x.category === category);
    if (!f || !f.people?.length) return '';
    const names = f.people.map((p) => p.name);
    return names.slice(0, max).join(', ') + (names.length > max ? ` +${names.length - max} more` : '');
}

/** Block 2 lines: folded classroom feedback + 1–2 data-driven floor focus bullets (classroom centers only). */
function buildItemsToCoverLines({ center, flags = [], firstShiftRoster = [], evalJob = null, includeClassroomEvals = true, stripScoresFn = null, asOfDate }) {
    if (!center.hasClassroom) return [];
    const lines = [];
    if (includeClassroomEvals !== false) {
        if (evalJob) lines.push(...summarizeClassroomEvalForGamePlan(evalJob, stripScoresFn, center));
        else lines.push('_Class coaching: No classroom recording evaluation in the last 36h._');
    }
    const weekday = weekdayOf(asOfDate);
    const employerNames = flagPeopleNames(flags, 'missing_employer_options');
    if (employerNames) {
        lines.push(`• *Floor Focus:* Confirm Week 4+ participants (${escapeMrkdwn(employerNames)}) each have ≥2 Employer Partner options on their Case Plan ahead of Friday review.`);
    } else {
        const wk4 = (firstShiftRoster || []).filter((p) => parseInt(p.weeks, 10) >= 4).map((p) => p.name);
        if (wk4.length) {
            lines.push(`• *Floor Focus:* Launch prep for Week 4+ participants (${escapeMrkdwn(wk4.slice(0, 4).join(', '))}${wk4.length > 4 ? ` +${wk4.length - 4} more` : ''}) — interviews, resumes & Employer Partner follow-ups.`);
        }
    }
    const stalled = flagPeopleNames(flags, 'skillcat_stall');
    if (stalled) lines.push(`• *SkillCat Lab:* Get stalled participants (${escapeMrkdwn(stalled)}) logged into Week 1 - Turn90 today.`);
    if (weekday === 3) lines.push('• *Orientation Prep:* Confirm afternoon orientation seats & Day 1 onboarding paperwork.');
    if (weekday === 4 || weekday === 5) {
        const pending = (flags || []).filter((f) => !f.resolved && ['missing_cm', 'missing_drug_test', 'missing_weekly_cp_review'].includes(f.category)).length;
        if (pending) lines.push('• *End-of-Week Closeout:* Finish pending weekly CM sessions, drug screens, and CD/PM Case Plan reviews by Friday.');
    }
    return lines;
}

/** Push lines as ≤ SECTION_LIMIT section blocks, splitting only on line boundaries. */
function pushChunkedSections(blocks, lines, prefix) {
    const chunks = [];
    let cur = '';
    for (const rawLine of lines) {
        const line = String(rawLine ?? '').length > SECTION_LIMIT ? clip(rawLine, SECTION_LIMIT) : String(rawLine ?? '');
        const next = cur ? `${cur}\n${line}` : line;
        if (next.length > SECTION_LIMIT && cur) {
            chunks.push(cur);
            cur = line;
        } else {
            cur = next;
        }
    }
    if (cur) chunks.push(cur);
    chunks.forEach((c, idx) => blocks.push(section(c, `${prefix}_${idx}`)));
    return chunks.length;
}

function safeCardText(text) {
    return stripModule7(scrubClassroomScores(redactInlinePii(text)));
}

/** `⚠️ 🧪 *Title* (2): Name (detail), Name` + inline repeat badge. */
function compactFlagBullet(flag) {
    const people = flag.people || [];
    const repeat = isRepeatFlag(flag) ? ` ${repeatBadgeText(flag)}` : '';
    const line =
        `${flag.severity === 'high' ? '⚠️ ' : ''}${FLAG_EMOJI[flag.category] || '•'} *${escapeMrkdwn(clip(flag.title, 100))}* (${people.length})` +
        `${people.length ? `: ${escapeMrkdwn(rollupWhoText(people, 5))}` : ''}${repeat}`;
    return redactInlinePii(line);
}

/** `• *Name* (Wk 3 · #123) — prompt · _Also: …_` */
function formatDiscussionLine(d) {
    const rid = d.recordId ? ` · #${d.recordId}` : '';
    const tag =
        d.program === 'First Shift'
            ? `(Wk ${d.weeks || '—'}${rid})`
            : d.program === 'Pre-Release'
            ? `(${d.countdown || 'No release date'}${rid})`
            : `(Gate 1 ${d.gate1 || '—'}${rid})`;
    const line =
        `• *${escapeMrkdwn(d.name)}* ${escapeMrkdwn(tag)} — ${escapeMrkdwn(clip(safeCardText(d.prompt), 260))}` +
        (d.alsoNote ? ` · _Also: ${escapeMrkdwn(clip(safeCardText(d.alsoNote), 120))}_` : '');
    return safeCardText(line);
}

function roleMention(p) {
    return p?.userId && p.userId !== JUSTIN_USER_ID && !isExcludedUser(p.userId) ? `<@${p.userId}>` : '';
}

/**
 * Unified per-center Daily Game Plan card (#t90-*-ops):
 *  1. Tasks to Complete Today (CD vs PM, or one owner list) · 2. Items to Cover Today (classroom centers) ·
 *  3. Participant Discussions (case notes & case plans) · one footer action bar.
 */
function buildCenterGamePlanBlocks({
    center,
    reportDate,
    asOfDate = reportDate,
    flags = [],
    briefcaseSummary = [],
    firstShiftRoster = [],
    participantDiscussions = null,
    evalJob = null,
    includeClassroomEvals = true,
    stripScoresFn = null,
    activeCounts = null,
}) {
    const { ownerTasks, cdTasks, pmTasks, openFlags, resolvedFlags } = partitionTasksByRole(center, flags);
    const rhythm = buildDailyRhythmReminders(center, asOfDate || reportDate);

    // Header + context
    const owners = [];
    if (!center.combinedOwner) {
        const cd = roleMention(center.director);
        const pm = roleMention(center.programManager);
        if (cd) owners.push(`${cd} (CD)`);
        if (pm) owners.push(`${pm} (PM)`);
    } else {
        const o = roleMention(center.programManager || center.director);
        if (o) owners.push(o);
    }
    const counts = [];
    if (activeCounts) {
        if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) counts.push(`Active First Shift: ${activeCounts.firstShift || 0}`);
        if (center.key === 'reentry_nav' || activeCounts.rn) counts.push(`Active RN: ${activeCounts.rn || 0}`);
        if (center.key === 'prison') counts.push(`Active Pre-Release: ${activeCounts.preRelease || 0}`);
    } else if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) {
        counts.push(`Active First Shift: ${(firstShiftRoster || []).length}`);
    }
    const blocks = [
        { type: 'header', text: { type: 'plain_text', text: clip(`📋 ${center.label} Daily Game Plan — ${reportDate}`, 150), emoji: true } },
        context(
            [owners.length ? `For ${owners.join(' & ')}` : '', ...counts, `${openFlags.length} open · ${resolvedFlags.length} handled`].filter(Boolean).join(' · ') +
                (briefcaseSummary.length ? `\n💼 ${briefcaseSummary.map(escapeMrkdwn).join(' · ')}` : ''),
            'gp_context'
        ),
    ];

    // Block 1 — Tasks
    const block1 = ['*✅ 1. Tasks to Complete Today*'];
    if (!center.combinedOwner) {
        const cdRhythm = rhythm.filter((r) => r.role === 'cd' || r.role === 'owner').map((r) => r.text);
        const pmRhythm = rhythm.filter((r) => r.role === 'pm').map((r) => r.text);
        block1.push(`*Center Director (${roleMention(center.director) || escapeMrkdwn(center.director?.label || 'CD')})*`);
        block1.push(...cdRhythm, ...cdTasks.map(compactFlagBullet));
        if (!cdRhythm.length && !cdTasks.length) block1.push('_All CD items clear._');
        block1.push(`*Program Manager (${roleMention(center.programManager) || escapeMrkdwn(center.programManager?.label || 'PM')})*`);
        block1.push(...pmRhythm, ...pmTasks.map(compactFlagBullet));
        if (!pmRhythm.length && !pmTasks.length) block1.push('_All PM items clear._');
    } else {
        block1.push(`*Today's Priorities (${roleMention(center.programManager || center.director) || escapeMrkdwn(center.programManager?.label || 'Owner')})*`);
        block1.push(...rhythm.map((r) => r.text), ...ownerTasks.map(compactFlagBullet));
        if (!rhythm.length && !ownerTasks.length) block1.push('🎉 All operational tasks clear for today.');
    }
    if (resolvedFlags.length) {
        const names = resolvedFlags.map((f) => `~${escapeMrkdwn(clip(f.title, 60))}~${f.resolved?.by ? ` (<@${f.resolved.by}>)` : ''}`);
        block1.push(`✅ *Handled today (${resolvedFlags.length}):* ${names.slice(0, 8).join(' · ')}${names.length > 8 ? ` +${names.length - 8} more` : ''}`);
    }
    pushChunkedSections(blocks, block1, 'gp_tasks');

    // Block 2 — Items to Cover (classroom centers only)
    const itemsLines = buildItemsToCoverLines({ center, flags, firstShiftRoster, evalJob, includeClassroomEvals, stripScoresFn, asOfDate: asOfDate || reportDate }).map(
        (l) => stripModule7(scrubClassroomScores(stripScoresFn ? stripScoresFn(l) : l))
    ).filter(Boolean);
    if (itemsLines.length) {
        blocks.push({ type: 'divider' });
        pushChunkedSections(blocks, ['*🎯 2. Items to Cover Today*', ...itemsLines], 'gp_cover');
    }

    // Block 3 — Participant Discussions
    const pd = participantDiscussions || { priority: [], overflow: [], onTrack: [] };
    const priority = (pd.priority || []).slice(0, MAX_MAIN_DISCUSSIONS);
    const overflow = pd.overflow || [];
    const onTrack = pd.onTrack || [];
    const block3 = ['*💬 3. Participant Discussions Today — Case Notes & Case Plans*', ...priority.map(formatDiscussionLine)];
    if (!priority.length && !overflow.length && !onTrack.length) block3.push('_No active participant case-note updates on file for today._');
    if (overflow.length) block3.push(`_+${overflow.length} more active caseload check-ins posted in thread ⤵_`);
    if (onTrack.length) {
        block3.push(
            `_On track today (${onTrack.length}): ${onTrack.slice(0, 8).map((p) => escapeMrkdwn(p.name)).join(', ')}${onTrack.length > 8 ? ` +${onTrack.length - 8} more` : ''}._`
        );
    }
    blocks.push({ type: 'divider' });
    pushChunkedSections(blocks, block3.map((l) => stripModule7(scrubClassroomScores(l))), 'gp_disc');

    // Footer — always fits under Slack's 50-block cap.
    const footerVal = JSON.stringify({ d: reportDate, c: center.key });
    const footer = [
        {
            type: 'actions',
            block_id: 'gp_actions',
            elements: openFlags.length
                ? [btn('✓ Mark Task Handled', 'center_flag_handled', footerVal, 'primary'), btn('✏️ Correct Report', 'center_flag_correct', footerVal)]
                : [btn('✏️ Correct Report', 'center_flag_correct', footerVal)],
        },
        context('💬 Reply in thread for [MM:SS] class transcript examples, case note Q&A, or report corrections.', 'gp_footer'),
    ];
    const body = blocks.length > 48 ? [...blocks.slice(0, 47), context('_…trimmed to fit Slack — see the full PDF report._')] : blocks;
    return [...body, ...footer];
}

/** Backward-compatible alias: the per-center flag card IS the Daily Game Plan card now. */
function buildCenterFlagCardBlocks(args) {
    return buildCenterGamePlanBlocks(args);
}

const OVERFLOW_TEXT_LIMIT = 11500;

/** Thread reply text for Needs-Discussion participants beyond MAX_MAIN_DISCUSSIONS. '' when none. */
function buildOverflowDiscussionsText({ center, reportDate, overflow = [] }) {
    if (!overflow || !overflow.length) return '';
    const header = `*💬 Remaining ${escapeMrkdwn(center.label)} Caseload Check-Ins (${overflow.length}) — ${escapeMrkdwn(reportDate)}*`;
    const tail = '_…more in the full PDF report._';
    let out = header;
    for (const d of overflow) {
        const line = formatDiscussionLine(d);
        if (out.length + line.length + 1 > OVERFLOW_TEXT_LIMIT - tail.length - 1) {
            out += `\n${tail}`;
            break;
        }
        out += `\n${line}`;
    }
    return safeCardText(out);
}

// ---------------------------------------------------------------------------
// ✓ Mark Task Handled resolution modal (multi-select)
// ---------------------------------------------------------------------------
const HANDLED_MODAL_CALLBACK_ID = 'center_flag_handled_modal';
const HANDLED_ACTION_OPTIONS = [
    ['updated_apricot', 'Updated in Apricot (entered record / date / note)'],
    ['contacted_logged', 'Contacted participant & logged Apricot case note'],
    ['scheduled_this_week', 'Scheduled this week (will log in Apricot)'],
    ['other_see_note', 'Other (explained in note below)'],
];

function buildFlagHandledModal({ center, reportDate, flag = null, openFlags = null, channel, messageTs }) {
    let choices = Array.isArray(openFlags) ? openFlags.slice() : loadCenterFlags(center.key, reportDate).open;
    if (flag && flag.id && !choices.some((f) => f.id === flag.id)) choices = [flag, ...choices];
    const options = choices.slice(0, 100).map((f) => ({
        text: { type: 'plain_text', text: clip(`${FLAG_EMOJI[f.category] || '•'} ${f.title || f.id} (${(f.people || []).length})`, 75), emoji: true },
        value: clip(String(f.id), 150),
    }));
    const matched = flag ? options.find((o) => o.value === flag.id) : null;
    const initial = matched ? [matched] : options.length === 1 ? [options[0]] : null;
    const selectEl = {
        type: 'multi_static_select',
        action_id: 'value',
        placeholder: { type: 'plain_text', text: 'Choose one or more tasks' },
        options: options.length ? options : [{ text: { type: 'plain_text', text: 'No open tasks' }, value: 'none' }],
    };
    if (initial) selectEl.initial_options = initial;
    return {
        type: 'modal',
        callback_id: HANDLED_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({
            channel,
            messageTs,
            centerKey: center.key,
            reportDate,
            flagId: flag?.id || null,
            flagTitle: flag ? clip(flag.title || flag.id, 180) : '',
        }),
        title: { type: 'plain_text', text: 'Mark Task Handled' },
        submit: { type: 'plain_text', text: 'Mark Handled' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
            context(`*${escapeMrkdwn(center.label)}* · Report ${escapeMrkdwn(reportDate)}\nSelect the task(s) you completed in Apricot.`),
            {
                type: 'input',
                block_id: 'selected_flags',
                label: { type: 'plain_text', text: 'Which task(s) were handled?' },
                element: selectEl,
            },
            {
                type: 'input',
                block_id: 'action_taken',
                label: { type: 'plain_text', text: 'What action was taken?' },
                element: {
                    type: 'static_select',
                    action_id: 'value',
                    placeholder: { type: 'plain_text', text: 'Choose one' },
                    options: HANDLED_ACTION_OPTIONS.map(([value, text]) => ({ text: { type: 'plain_text', text }, value })),
                },
            },
            {
                type: 'input',
                block_id: 'resolution_note',
                label: { type: 'plain_text', text: 'What was updated or scheduled? (1-line note)' },
                element: {
                    type: 'plain_text_input',
                    action_id: 'value',
                    multiline: true,
                    min_length: 6,
                    max_length: 500,
                    placeholder: { type: 'plain_text', text: 'e.g. Logged Tuesday CM session note in Apricot; entered RN exit date 12/14' },
                },
            },
        ],
    };
}

/** Per-center Roll-Up sections (FS Active seats, open vs. handled flags) shared by #justin-hq and #t90-master-ops. */
function buildRollupCenterSections({ centersData, channels, dayState, linkChannels = true }) {
    const out = [];
    for (const c of centersData) {
        const ch = channels[c.center.key];
        const chLabel = linkChannels && ch?.channelId ? `<#${ch.channelId}>` : `#${c.center.channelName}${linkChannels ? ' _(not provisioned)_' : ''}`;
        const sent = dayState.centerMessages?.[c.center.key];
        const fsSnippet = FIRST_SHIFT_CENTER_KEYS.includes(c.center.key) && c.firstShiftRoster?.length ? ' · FS Active: ' + c.firstShiftRoster.length : '';
        const status = !c.found ? '_report not found_' : `${c.open.length} open · ${c.resolved.length} handled${fsSnippet}${sent ? ' · 📨 dispatched' : ''}`;
        const top = c.open
            .slice(0, 5)
            .map((f) => {
                // Compact "Who (exact what)": e.g. "• Bio Info incomplete in Apricot (1): Willie Brown (Missing: SSN)"
                const who = rollupWhoText(f.people);
                const line = clip(`${f.label} (${f.people.length})${who ? `: ${who}` : ''}`, 160);
                return (
                    `   ${f.severity === 'high' ? '⚠️' : '•'} ${escapeMrkdwn(line)}` +
                    (f.priorHandledButUnfixed || f.repeatDays >= 3 ? ` · 🔁 Day ${f.repeatDays}` : '')
                );
            })
            .join('\n');
        const resolvedLines = c.resolved
            .slice(0, 3)
            .map((f) => `   ✅ ${escapeMrkdwn(f.label)}${f.resolved?.by ? ` — <@${f.resolved.by}>` : ''}`)
            .join('\n');
        out.push(section(`*${escapeMrkdwn(c.center.label)}* · ${chLabel} — ${status}${top ? `\n${top}` : ''}${resolvedLines ? `\n${resolvedLines}` : ''}`));
    }
    return out;
}

/** Justin's Combined Turn90 Issues Roll-Up (posted to #justin-hq only). */
function buildCombinedRollupBlocks({ reportDate, centersData = loadAllCenterFlags(reportDate), dayState = getDayState(reportDate) }) {
    const channels = readCenterChannels();
    const totalOpen = centersData.reduce((n, c) => n + c.open.length, 0);
    const totalResolved = centersData.reduce((n, c) => n + c.resolved.length, 0);
    const blocks = [
        { type: 'header', text: { type: 'plain_text', text: clip(`🧭 Turn90 Combined Issues Roll-Up — ${reportDate}`, 150), emoji: true } },
        context(`${totalOpen} open · ${totalResolved} handled across 5 centers · Supervision report ${reportDate}`),
        ...buildRollupCenterSections({ centersData, channels, dayState }),
    ];
    if (dayState.dispatched) {
        const who = dayState.dispatched.by === 'auto'
            ? 'auto-scheduled morning run'
            : `<@${dayState.dispatched.by || JUSTIN_USER_ID}>`;
        blocks.push(context(`📨 Dispatched to 5 center channels (${who}) · this Roll-Up updates live as Directors resolve flags.`, 'cops_dispatch_status'));
    } else {
        blocks.push({
            type: 'actions',
            block_id: 'cops_dispatch',
            elements: [btn("🚀 Dispatch Today's Flags to 5 Center Channels", 'dispatch_center_flags', reportDate, 'primary')],
        });
    }
    blocks.push(context('Reply in this thread to ask about any center (scoped to the supervision report + Classroom/CM evals — qualitative only, no numeric scores).'));
    return blocks.slice(0, 50);
}

// ---------------------------------------------------------------------------
// Slack posting (callers pass their own WebClient)
// ---------------------------------------------------------------------------
function hqChannelId() {
    return String(process.env.SLACK_HQ_CHANNEL_ID || JUSTIN_HQ_CHANNEL_ID).trim();
}

/** Post (or refresh in place) today's Roll-Up in #justin-hq. Saves { channel, ts } in state.json → centerOps. */
async function postCombinedRollup({ slackClient, reportDate = findLatestReportDate(), forceNew = false } = {}) {
    if (!slackClient) throw new Error('postCombinedRollup requires slackClient');
    if (!reportDate) return { skipped: true, reason: 'no_report' };
    const day = getDayState(reportDate);
    const blocks = buildCombinedRollupBlocks({ reportDate, dayState: day });
    const text = `🧭 Turn90 Combined Issues Roll-Up — ${reportDate}`;
    if (day.rollup?.ts && !forceNew) {
        await slackClient.chat.update({ channel: day.rollup.channel, ts: day.rollup.ts, text, blocks });
        return { updated: true, reportDate, ...day.rollup };
    }
    const channel = hqChannelId();
    const res = await slackClient.chat.postMessage({ channel, text, blocks, unfurl_links: false, unfurl_media: false });
    mutateCenterOpsState((ops) => {
        ops[reportDate] = { centerMessages: {}, evalMessages: {}, dispatched: null, ...(ops[reportDate] || {}), rollup: { channel: res.channel || channel, ts: res.ts, postedAt: new Date().toISOString() } };
    });
    return { posted: true, reportDate, channel: res.channel || channel, ts: res.ts };
}

/** Re-render Justin's Roll-Up in place (chat.update). No-op if it was never posted for reportDate. */
async function updateCombinedRollupInJustinHq({ slackClient, reportDate }) {
    if (!slackClient || !reportDate) return false;
    const day = getDayState(reportDate);
    if (!day.rollup?.ts) return false;
    try {
        await slackClient.chat.update({
            channel: day.rollup.channel,
            ts: day.rollup.ts,
            text: `🧭 Turn90 Combined Issues Roll-Up — ${reportDate}`,
            blocks: buildCombinedRollupBlocks({ reportDate, dayState: day }),
        });
        return true;
    } catch (e) {
        console.warn('[Center Ops] Roll-Up chat.update failed:', e.data?.error || e.message);
        return false;
    }
}

// ---------------------------------------------------------------------------
// #t90-master-ops (Justin + Amy) — Master Supervision Reports ONLY, zero classroom evaluations
// ---------------------------------------------------------------------------
const MASTER_OPS_FOOTER =
    '💬 Reply in this thread (or @mention the bot) to ask operational questions across all centers from the Master Supervision Report. (Classroom evaluations are excluded from this channel.)';

/** Executive Roll-Up for #t90-master-ops: same per-center layout as #justin-hq, no Dispatch button, no eval content. */
function buildMasterOpsBlocks({ reportDate, centersData = loadAllCenterFlags(reportDate), dayState = getDayState(reportDate) }) {
    const channels = readCenterChannels();
    const totalOpen = centersData.reduce((n, c) => n + c.open.length, 0);
    const totalResolved = centersData.reduce((n, c) => n + c.resolved.length, 0);
    const blocks = [
        { type: 'header', text: { type: 'plain_text', text: clip(`🧭 Turn90 Master Ops Roll-Up — ${reportDate}`, 150), emoji: true } },
        context(`${totalOpen} open · ${totalResolved} handled across 5 centers · Master Supervision Report ${reportDate}`),
        // Center channels are private (Amy is excluded from them), so render plain names rather than channel links.
        ...buildRollupCenterSections({ centersData, channels, dayState, linkChannels: false }),
    ];
    if (dayState.dispatched) {
        blocks.push(context('📨 Flags dispatched to the 5 center channels · this Roll-Up updates live as Directors resolve flags.'));
    }
    blocks.push(context(MASTER_OPS_FOOTER));
    return blocks.slice(0, 50);
}

/**
 * Post (or chat.update in place) the Master Ops Roll-Up in #t90-master-ops, then — once per reportDate — upload the
 * Universal Master Supervision Report PDF (+ SkillCat Supervision PDF if present). Never posts classroom evaluations.
 */
async function postMasterOpsReport({ slackClient, reportDate = findLatestReportDate(), forceNew = false } = {}) {
    if (!slackClient) throw new Error('postMasterOpsReport requires slackClient');
    const channel = getMasterOpsChannelId();
    if (!channel) return { skipped: true, reason: 'no_master_channel' };
    if (!reportDate) return { skipped: true, reason: 'no_report' };

    let day = getDayState(reportDate);
    const blocks = buildMasterOpsBlocks({ reportDate, dayState: day });
    const text = `🧭 Turn90 Master Ops Roll-Up — ${reportDate}`;
    const result = { reportDate, channel };

    if (day.masterRollup?.ts && day.masterRollup.channel === channel && !forceNew) {
        await slackClient.chat.update({ channel: day.masterRollup.channel, ts: day.masterRollup.ts, text, blocks });
        Object.assign(result, { updated: true, ts: day.masterRollup.ts });
    } else {
        const res = await slackClient.chat.postMessage({ channel, text, blocks, unfurl_links: false, unfurl_media: false });
        const masterRollup = { channel: res.channel || channel, ts: res.ts, postedAt: new Date().toISOString() };
        mutateCenterOpsState((ops) => {
            ops[reportDate] = { centerMessages: {}, evalMessages: {}, dispatched: null, rollup: null, ...(ops[reportDate] || {}), masterRollup };
        });
        Object.assign(result, { posted: true, ts: res.ts });
    }

    day = getDayState(reportDate);
    if (!day.masterFilesUploaded) {
        const { universalPdf, skillcatPdf } = universalReportPathsFor(reportDate);
        const files = [
            { p: universalPdf, title: `Turn90 Master Supervision Report — ${reportDate}` },
            { p: skillcatPdf, title: `SkillCat Supervision Report — ${reportDate}` },
        ].filter((f) => fs.existsSync(f.p));
        const { WebClient } = require('@slack/web-api');
        const userTok = String(process.env.SLACK_ADMIN_USER_TOKEN || process.env.SLACK_USER_TOKEN || '').trim();
        const uploadClient = userTok ? new WebClient(userTok) : slackClient;
        const uploaded = [];
        for (const f of files) {
            await uploadClient.filesUploadV2({
                channel_id: channel,
                file: fs.readFileSync(f.p),
                filename: path.basename(f.p),
                title: f.title,
            });
            uploaded.push(path.basename(f.p));
        }
        // Only mark done once the Universal PDF exists, so a late-rendered PDF still gets uploaded on the next run.
        if (fs.existsSync(universalPdf)) {
            mutateCenterOpsState((ops) => {
                const d = ops[reportDate] || {};
                d.masterFilesUploaded = { files: uploaded, uploadedAt: new Date().toISOString() };
                ops[reportDate] = d;
            });
        }
        result.filesUploaded = uploaded;
    }
    return result;
}

/** Re-render the #t90-master-ops Roll-Up in place (chat.update). No-op if it was never posted for reportDate. */
async function updateMasterOpsInSlack({ slackClient, reportDate }) {
    if (!slackClient || !reportDate) return false;
    const day = getDayState(reportDate);
    if (!day.masterRollup?.ts) return false;
    try {
        await slackClient.chat.update({
            channel: day.masterRollup.channel,
            ts: day.masterRollup.ts,
            text: `🧭 Turn90 Master Ops Roll-Up — ${reportDate}`,
            blocks: buildMasterOpsBlocks({ reportDate, dayState: day }),
        });
        return true;
    } catch (e) {
        console.warn('[Center Ops] Master Ops chat.update failed:', e.data?.error || e.message);
        return false;
    }
}

/** Best-effort fetch of one agent_jobs eval row (never throws; null when offline / stubbed / missing). */
async function fetchEvalJobById(jobId) {
    if (!jobId || !supabase) return null;
    try {
        const { data, error } = await supabase
            .from('agent_jobs')
            .select('id, title, status, output_markdown, output_payload')
            .eq('id', jobId)
            .maybeSingle();
        return error ? null : data || null;
    } catch {
        return null;
    }
}

function gamePlanFallbackText(center, reportDate, openCount, evalJob) {
    return `📋 ${center.label} Daily Game Plan (${reportDate}): ${openCount} open${evalJob ? ` · ${evalJob.title || `Classroom Feedback — ${center.label}`}` : ''}`;
}

/** Re-render one center's dispatched Daily Game Plan card (and its overflow thread reply) in place. */
async function refreshCenterFlagCard({ slackClient, reportDate, centerKey, stripScoresFn = null }) {
    const day = getDayState(reportDate);
    const msg = day.centerMessages?.[centerKey];
    if (!slackClient || !msg?.ts) return false;
    const data = loadCenterFlags(centerKey, reportDate);
    const includeClassroomEvals = msg.includeClassroomEvals !== false;
    const evalJob = includeClassroomEvals && msg.evalJobId ? await fetchEvalJobById(msg.evalJobId) : null;
    try {
        await slackClient.chat.update({
            channel: msg.channel,
            ts: msg.ts,
            text: gamePlanFallbackText(data.center, reportDate, data.open.length, evalJob),
            blocks: buildCenterGamePlanBlocks({
                center: data.center,
                reportDate,
                asOfDate: todayEastern(),
                flags: data.flags,
                briefcaseSummary: data.briefcaseSummary,
                firstShiftRoster: data.firstShiftRoster,
                participantDiscussions: data.participantDiscussions,
                evalJob,
                includeClassroomEvals,
                stripScoresFn,
                activeCounts: data.activeCounts,
            }),
        });
    } catch (e) {
        console.warn('[Center Ops] Game Plan card chat.update failed:', e.data?.error || e.message);
        return false;
    }
    if (msg.overflowTs && data.participantDiscussions?.overflow?.length > 0) {
        try {
            await slackClient.chat.update({
                channel: msg.channel,
                ts: msg.overflowTs,
                text: buildOverflowDiscussionsText({ center: data.center, reportDate, overflow: data.participantDiscussions.overflow }),
            });
        } catch (e) {
            console.warn('[Center Ops] Overflow reply chat.update failed:', e.data?.error || e.message);
        }
    }
    return true;
}

/** Center-scoped classroom eval jobs (training_brief, briefScope classroom_center) awaiting review today. */
async function fetchCenterEvalJobs(center) {
    if (!supabase || !['columbia', 'spartanburg', 'charleston'].includes(center.key)) return [];
    const since = new Date(Date.now() - 36 * 3600_000).toISOString();
    const { data, error } = await supabase
        .from('agent_jobs')
        .select('id, title, status, output_markdown, output_payload, created_at')
        .eq('job_type', 'training_brief')
        .in('status', ['needs_approval', 'approved', 'executed'])
        .gte('created_at', since)
        .eq('output_payload->>center', center.label)
        .order('created_at', { ascending: false })
        .limit(1);
    if (error) {
        console.warn('[Center Ops] Eval job lookup failed:', error.message);
        return [];
    }
    return data || [];
}

function buildCenterEvalBlocks(job, stripScoresFn) {
    const raw = String(job.output_markdown || job.output_payload?.briefMarkdown || '');
    const scrubbed = scrubClassroomScores(stripScoresFn ? stripScoresFn(raw) : raw);
    const text = scrubbed
        .replace(/^#{1,6}\s+(.*)$/gm, '*$1*')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const chunks = [];
    for (let i = 0; i < text.length && chunks.length < 12; i += SECTION_LIMIT) chunks.push(text.slice(i, i + SECTION_LIMIT));
    return [
        { type: 'header', text: { type: 'plain_text', text: clip(`🎓 ${job.title || 'Classroom Feedback'}`, 150), emoji: true } },
        context('What Went Well + How to Improve (Do\'s & Don\'ts) only — qualitative, no numeric scores. Reply in this thread for [MM:SS] transcript examples.'),
        ...chunks.map((c) => section(c)),
    ].slice(0, 50);
}

/**
 * Post each center's unified Daily Game Plan card (classroom feedback folded in) to its #t90-*-ops channel,
 * plus one threaded overflow reply when more than MAX_MAIN_DISCUSSIONS participants need discussion.
 * Idempotent per center per reportDate. auto=true is used by the approved 1-tap report_dispatch job.
 * Optional centers: array of center keys (or labels) to limit the dispatch; includeClassroomEvals=false skips evals.
 * Returns { posted, skipped, errors }.
 */
async function dispatchCenterFlags({ slackClient, reportDate, userId = JUSTIN_USER_ID, stripScoresFn = null, auto = false, centers = null, includeClassroomEvals = true }) {
    if (!slackClient) throw new Error('dispatchCenterFlags requires slackClient');
    if (!auto && userId !== JUSTIN_USER_ID) throw new Error('Only Justin can dispatch center flags.');
    const channels = readCenterChannels();
    const result = { posted: [], skipped: [], errors: [] };
    const wanted = Array.isArray(centers)
        ? new Set(centers.map((c) => String(c).trim().toLowerCase()))
        : null;
    for (const center of CENTERS) {
        if (wanted && !wanted.has(center.key) && !wanted.has(center.label.toLowerCase())) continue;
        const ch = channels[center.key];
        if (!ch?.channelId) {
            result.errors.push(`${center.label}: channel not provisioned`);
            continue;
        }
        const day = getDayState(reportDate);
        if (day.centerMessages?.[center.key]?.ts) {
            result.skipped.push(center.label);
            continue;
        }
        try {
            const data = loadCenterFlags(center.key, reportDate);
            if (!data.found) {
                result.errors.push(`${center.label}: report not found`);
                continue;
            }
            // Classroom feedback folds into the ONE Game Plan card (no separate eval post).
            const evalJobs = includeClassroomEvals === false ? [] : await fetchCenterEvalJobs(center);
            const evalJob = evalJobs[0] || null;
            const res = await slackClient.chat.postMessage({
                channel: ch.channelId,
                text: gamePlanFallbackText(center, reportDate, data.open.length, evalJob),
                blocks: buildCenterGamePlanBlocks({
                    center,
                    reportDate,
                    asOfDate: todayEastern(),
                    flags: data.flags,
                    briefcaseSummary: data.briefcaseSummary,
                    firstShiftRoster: data.firstShiftRoster,
                    participantDiscussions: data.participantDiscussions,
                    evalJob,
                    includeClassroomEvals,
                    stripScoresFn,
                    activeCounts: data.activeCounts,
                }),
                unfurl_links: false,
                unfurl_media: false,
            });
            let overflowTs = null;
            if (data.participantDiscussions?.overflow?.length > 0) {
                const overflowText = buildOverflowDiscussionsText({ center, reportDate, overflow: data.participantDiscussions.overflow });
                try {
                    const ovRes = await slackClient.chat.postMessage({
                        channel: res.channel || ch.channelId,
                        thread_ts: res.ts,
                        text: overflowText,
                        unfurl_links: false,
                        unfurl_media: false,
                    });
                    overflowTs = ovRes?.ts || null;
                } catch (e) {
                    console.warn(`[Center Ops] Overflow thread reply failed for ${center.label}:`, e.data?.error || e.message);
                }
            }
            mutateCenterOpsState((ops) => {
                const d = (ops[reportDate] = { centerMessages: {}, evalMessages: {}, rollup: null, dispatched: null, ...(ops[reportDate] || {}) });
                d.centerMessages = {
                    ...(d.centerMessages || {}),
                    [center.key]: {
                        channel: res.channel || ch.channelId,
                        ts: res.ts,
                        at: new Date().toISOString(),
                        evalJobId: evalJob?.id || null,
                        includeClassroomEvals: includeClassroomEvals !== false,
                        overflowTs,
                    },
                };
            });
            result.posted.push(center.label);
        } catch (e) {
            result.errors.push(`${center.label}: ${e.data?.error || e.message}`);
        }
    }
    if (result.posted.length || result.skipped.length) {
        mutateCenterOpsState((ops) => {
            const d = (ops[reportDate] = { centerMessages: {}, evalMessages: {}, rollup: null, ...(ops[reportDate] || {}) });
            if (!d.dispatched) d.dispatched = { by: auto ? 'auto' : userId, at: new Date().toISOString() };
        });
    }
    await updateCombinedRollupInJustinHq({ slackClient, reportDate });
    return result;
}

// ---------------------------------------------------------------------------
// Director reply classification (Gemini) + Tier 2 proposals
// ---------------------------------------------------------------------------
function parseModelJson(text) {
    const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try {
        return JSON.parse(s);
    } catch {
        const a = s.indexOf('{');
        const b = s.lastIndexOf('}');
        if (a >= 0 && b > a) {
            try {
                return JSON.parse(s.slice(a, b + 1));
            } catch {
                return null;
            }
        }
        return null;
    }
}

const INTENTS = new Set(['qa', 'resolve', 'tier1_override', 'tier2_rule_proposal']);

/**
 * Classify a Director's thread reply. Returns
 * { intent, flagId, participantName, categories, scope, note, ruleText, ruleScope, suppressCategories }.
 * Falls back to 'qa' when Gemini is unavailable or the output is malformed.
 */
async function classifyDirectorReply({ text, center, flags = [], threadType = 'flags' }) {
    const flagList = flags.map((f) => `- ${f.id}: ${f.title} [${f.category}] — ${f.people.map((p) => p.name).slice(0, 25).join(', ')}`).join('\n');
    const prompt = `You triage a Turn90 Center Director's Slack thread reply for the ${center ? center.label : 'all-centers'} ops channel.
Thread type: ${threadType === 'eval' ? 'classroom/case-management evaluation' : threadType === 'rollup' ? 'Justin\'s combined roll-up' : 'daily exception flag card'}.

Classify into exactly ONE intent:
- "qa": a question (about participants, flags, the report, classes, transcripts) or anything unclear.
- "resolve": says a flag is handled/done/fixed/followed up WITHOUT claiming the report data is wrong.
- "tier1_override": a FACTUAL correction to data/roster/sessions — e.g. "John Doe was discharged", "Points were entered under X", "We held CM on Tuesday", "Drug test was done Monday". Applies to specific people or the roster.
- "tier2_rule_proposal": a BROAD change to AI rules, rubric, flagging logic, or coaching standards — e.g. "Stop flagging Y for Columbia", "Change the coaching rule for Module 3".

Allowed flag categories: ${Object.keys(FLAG_CATEGORY_LABELS).join(', ')}.
${MODULE_RULE_TEXT}

Current flags:
${flagList || '(none)'}

Reply ONLY with JSON:
{"intent":"qa|resolve|tier1_override|tier2_rule_proposal",
 "flagId":"<id from the list or empty>",
 "participantName":"<full name if a tier1 correction is about one person, else empty>",
 "categories":["<categories the tier1 correction clears, or * for all>"],
 "scope":"this_report|permanent",
 "note":"<one-line summary of what they said>",
 "ruleText":"<for tier2: the proposed rule restated in the Director's own words>",
 "ruleScope":"classroom|case_management|both",
 "suppressCategories":["<for tier2 'stop flagging' rules: categories to stop flagging for this center>"]}

Director's message:
"""${String(text || '').slice(0, 4000)}"""`;
    try {
        const { callGeminiWithRetry } = require('./gemini-helper');
        const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0 } }, 2);
        const j = parseModelJson(res?.text);
        if (!j || !INTENTS.has(j.intent)) return { intent: 'qa', note: '' };
        const flagIds = new Set(flags.map((f) => f.id));
        return {
            intent: j.intent,
            flagId: flagIds.has(j.flagId) ? j.flagId : '',
            participantName: String(j.participantName || '').trim(),
            categories: (Array.isArray(j.categories) ? j.categories : ['*']).filter((c) => c === '*' || FLAG_CATEGORY_LABELS[c]),
            scope: j.scope === 'permanent' ? 'permanent' : 'this_report',
            note: String(j.note || '').trim(),
            ruleText: String(j.ruleText || '').trim(),
            ruleScope: ['classroom', 'case_management', 'both'].includes(j.ruleScope) ? j.ruleScope : 'both',
            suppressCategories: (Array.isArray(j.suppressCategories) ? j.suppressCategories : []).filter((c) => FLAG_CATEGORY_LABELS[c]),
        };
    } catch (e) {
        console.warn('[Center Ops] Reply classification failed; treating as Q&A:', e.message || e);
        return { intent: 'qa', note: '' };
    }
}

/** Insert a director_rule_proposal (needs_approval) so it lands on Justin's Trello "Needs Approval (1-Tap)" list. */
async function createDirectorRuleProposal({ center, ruleText, originalText, ruleScope = 'both', suppressCategories = [], userId, channel, threadTs, messageTs, reportDate, flagId }) {
    if (!supabase) throw new Error('Supabase not configured');
    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const mentionsModule7 = /\bmodule\s*7\b/i.test(`${ruleText} ${originalText}`);
    const warn = mentionsModule7 ? `\n\n> ⚠️ ${MODULE_RULE_TEXT}` : '';
    const rule = String(ruleText || originalText || '').trim();
    const { error } = await supabase.from('agent_jobs').insert([
        {
            id,
            agent_role: 'training',
            job_type: 'director_rule_proposal',
            title: clip(`Rule proposal — ${center.label}: ${rule.replace(/\s+/g, ' ')}`, 200),
            prompt: String(originalText || '').trim(),
            status: 'needs_approval',
            output_markdown:
                `**Center:** ${center.label} (#${center.channelName})\n**Proposed by:** <@${userId}>\n**Scope:** ${ruleScope}\n` +
                (suppressCategories.length ? `**Stops flagging:** ${suppressCategories.map((c) => FLAG_CATEGORY_LABELS[c] || c).join(', ')}\n` : '') +
                `\n---\n\n**Proposed rule:**\n${rule}\n\n**Director's original message (verbatim):**\n> ${String(originalText || '').replace(/\n/g, '\n> ')}${warn}`,
            output_payload: {
                centerKey: center.key,
                centerLabel: center.label,
                ruleText: rule,
                originalText: String(originalText || ''),
                ruleScope,
                suppressCategories,
                directorUserId: userId,
                slackChannelId: channel,
                slackThreadTs: threadTs,
                slackMessageTs: messageTs,
                reportDate: reportDate || null,
                flagId: flagId || null,
                mentionsModule7,
            },
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(error.message);
    recordTier2Proposal({ jobId: id, centerKey: center.key, ruleText: rule, userId, channel, threadTs, suppressCategories });
    return id;
}

module.exports = {
    // config
    JUSTIN_USER_ID,
    BOT_USER_ID,
    AMY_USER_ID,
    EXCLUDED_USER_IDS,
    JUSTIN_HQ_CHANNEL_ID,
    CENTERS,
    MASTER_OPS_CHANNEL,
    TURN90_MODULES,
    MODULE_RULE_TEXT,
    FLAG_CATEGORY_LABELS,
    REPORTS_ROOT,
    CHANNELS_PATH,
    OVERRIDES_PATH,
    getCenter,
    isExcludedUser,
    // channels
    readCenterChannels,
    writeCenterChannels,
    getCenterChannelIndex,
    getCenterByChannelId,
    getMasterOpsChannelId,
    // overrides
    readCenterOverrides,
    writeCenterOverrides,
    resolveFlag,
    annotateRepeatFlags,
    flagsOverlap,
    listPriorReportDates,
    applyTier1Override,
    recordTier2Proposal,
    markTier2ProposalApproved,
    appendCenterHitlLog,
    // state
    readCenterOpsState,
    getDayState,
    findCenterThread,
    // reports
    findLatestReportDate,
    isRecentReportDate,
    parseCenterReport,
    loadCenterFlags,
    loadAllCenterFlags,
    getCenterReportContext,
    universalReportPathsFor,
    getUniversalReportContext,
    redactReportPii,
    scrubClassroomScores,
    // blocks + slack
    MAX_MAIN_DISCUSSIONS,
    CD_FLAG_CATEGORIES,
    parseParticipantDiscussions,
    hasNoChronicHealth,
    partitionTasksByRole,
    buildDailyRhythmReminders,
    summarizeClassroomEvalForGamePlan,
    buildItemsToCoverLines,
    buildCenterGamePlanBlocks,
    buildOverflowDiscussionsText,
    buildCenterFlagCardBlocks,
    buildCombinedRollupBlocks,
    parseFlagActionValue,
    HANDLED_MODAL_CALLBACK_ID,
    buildFlagHandledModal,
    postCombinedRollup,
    updateCombinedRollupInJustinHq,
    refreshCenterFlagCard,
    dispatchCenterFlags,
    // #t90-master-ops
    buildMasterOpsBlocks,
    postMasterOpsReport,
    updateMasterOpsInSlack,
    // director replies
    classifyDirectorReply,
    createDirectorRuleProposal,
};
