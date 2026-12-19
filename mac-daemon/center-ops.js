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
const OVERRIDES_PATH = path.join(__dirname, 'center-overrides.json');
// MAC_DAEMON_STATE_PATH lets unit tests use a temp state file (never set in the daemon).
const STATE_PATH = process.env.MAC_DAEMON_STATE_PATH || path.join(__dirname, 'state.json');
const HITL_FEEDBACK_LOG_PATH =
    '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/hitl-feedback-log.md';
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
    },
]);

// Hard guard: Amy must never be configured into any center ops channel.
for (const c of CENTERS) {
    if (c.members.some((m) => EXCLUDED_USER_IDS.has(m))) {
        throw new Error(`[Center Ops] FATAL: excluded user configured as a member of #${c.channelName}`);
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
            if (m && m.channel === channel && m.ts === threadTs) return { type: 'flags', reportDate, centerKey };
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
    const flags = [];
    const sec = sections.find((s) => s.level === 2 && /RN Flags/i.test(s.title));
    if (!sec) return flags;
    for (const line of sec.lines) {
        const m = line.match(/^\s*-\s+\*\*(.+?)\s*\((\d+)\):\*\*\s*(.*)$/);
        if (!m) continue;
        const title = m[1].trim();
        const category = categoryForTitle(title);
        if (!category) continue;
        const people = m[3]
            .split(/,\s*(?![^()]*\))/)
            .map((p) => parsePersonText(p))
            .filter(Boolean);
        if (!people.length) continue;
        flags.push(makeFlag(center, { idBase: `${category}-rn`, category, title, people }));
    }
    return flags;
}

function parseDashboardFlags(center, sections, reportDate) {
    const flags = [];
    const dash = sections.find((s) => /First Shift Active Dashboard/i.test(s.title));
    if (!dash) return { flags, activeNames: [] };
    const rows = parseTable(dash.lines);
    const activeNames = rows.map((r) => r.Name).filter(Boolean);

    const ptsKey = Object.keys(rows[0] || {}).find((k) => /^pts/i.test(k));
    if (rows.length && ptsKey && rows.every((r) => Number(String(r[ptsKey]).replace(/[^\d.]/g, '')) === 0)) {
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

function readJsonSafe(p) {
    try {
        return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
    } catch {
        return null;
    }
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
    let dirs;
    try {
        if (!fs.existsSync(PORTAL_PARTICIPANTS_DIR)) return [];
        dirs = fs.readdirSync(PORTAL_PARTICIPANTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch (e) {
        console.warn('[Center Ops] Could not list portal participants:', e.message);
        return [];
    }

    // Index portal participants by Apricot record id and normalized name.
    const byId = new Map();
    const byName = new Map();
    for (const d of dirs) {
        const dir = path.join(PORTAL_PARTICIPANTS_DIR, d.name);
        const profile = readJsonSafe(path.join(dir, 'profile.json')) || {};
        const cpRaw = (readJsonSafe(path.join(dir, 'briefcase.json')) || {}).case_plan;
        const cp = cpRaw && typeof cpRaw === 'object' ? cpRaw : {};
        const entry = { dir, cp };
        const ids = [profile.apricot_id, cp.apricot_id, cp.record_id, cp.apricot_record_id]
            .map((v) => String(v ?? '').replace(/^#/, '').trim())
            .filter(Boolean);
        for (const id of ids) if (!byId.has(id)) byId.set(id, entry);
        const n = normName(profile.name || d.name.replace(/_/g, ' '));
        if (n && !byName.has(n)) byName.set(n, entry);
    }

    const weekday = weekdayOf(reportDate);
    const checkReview = weekday === 4 || weekday === 5;
    const monday = checkReview ? mondayOfWeek(reportDate) : null;
    const missingEmployerPeople = [];
    const missingReviewPeople = [];

    for (const rosterPerson of firstShiftRoster) {
        const rid = String(rosterPerson.recordId || '').replace(/^#/, '').trim();
        const match = (rid && byId.get(rid)) || byName.get(normName(rosterPerson.name));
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

/** Collect normalized names of actively enrolled participants (no Program Exit Date) from dashboard tables. */
function collectActiveRosterNames(sections) {
    const names = new Set();
    for (const s of sections) {
        if (!/First Shift Active Dashboard|Reentry Navigation Active Dashboard|Active RN Caseload Dashboard|Active Pre-Release Roster|Part 2 — Kat's Community Caseload/i.test(s.title)) {
            continue;
        }
        for (const r of parseTable(s.lines)) {
            const raw = String(r.Name || '').trim();
            if (!raw || /^(?:—|-|none)$/i.test(raw)) continue;
            names.add(normName(raw));
        }
    }
    return names;
}

/** Parse one center's Markdown report into structured exception flags (before overrides). */
function parseCenterReport(center, md, reportDate) {
    const sections = splitSections(md);
    const activeNameSet = collectActiveRosterNames(sections);
    let flags;
    if (center.key === 'prison') {
        flags = parsePrisonReport(center, md);
    } else {
        flags = [];
        const { flags: dashFlags, activeNames } = parseDashboardFlags(center, sections, reportDate);
        flags.push(...dashFlags);
        flags.push(...parseOperationalFlagSections(center, sections, reportDate));
        flags.push(...parseRnFlagBullets(center, sections));
        flags.push(...parseSkillCatStalls(center, sections, activeNames));
        if (activeNames.length > 0) flags.push(...parseRelocationFlags(center, sections, activeNames));
        const firstShiftRoster = center.key === 'reentry_nav' ? [] : parseFirstShiftRoster(sections);
        flags.push(...parsePortalCasePlanFlags(center, firstShiftRoster, reportDate));
        // The 9/9 Gate 1 waitlist wall belongs on the Reentry Nav card only — First Shift center cards omit it.
        if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) flags = flags.filter((f) => f.category !== 'waitlist_unready_gate1');
        flags = mergeBioInfoFlags(flags);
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
    return {
        flags: dedupeFlagIds(flags),
        briefcaseSummary: center.key === 'prison' ? [] : parseBriefcaseSummary(sections),
        firstShiftRoster: center.key === 'prison' || center.key === 'reentry_nav' ? [] : parseFirstShiftRoster(sections),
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
        flags = parseCenterReport(center, fs.readFileSync(p, 'utf8'), reportDate).flags;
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

/** Load + parse + apply overrides for one center. Returns { center, reportDate, found, flags, open, resolved, briefcaseSummary, firstShiftRoster }. */
function loadCenterFlags(centerKey, reportDate) {
    const center = getCenter(centerKey);
    if (!center) throw new Error(`Unknown center ${centerKey}`);
    const md = readCenterReportMarkdown(center, reportDate);
    if (!md) return { center, reportDate, found: false, flags: [], open: [], resolved: [], briefcaseSummary: [], firstShiftRoster: [] };
    const parsed = parseCenterReport(center, md, reportDate);
    const overrides = readCenterOverrides();
    const flags = annotateRepeatFlags(center, applyOverrides(center, parsed.flags, reportDate, overrides), reportDate, overrides);
    const firstShiftRoster = (parsed.firstShiftRoster || []).filter((p) => {
        const entry = overrides.participantOverrides?.[`${center.key}:${normName(p.name)}`];
        return !(entry && entry.scope === 'permanent' && (entry.categories || []).includes('*'));
    });
    return {
        center,
        reportDate,
        found: true,
        flags,
        open: flags.filter((f) => !f.resolved),
        resolved: flags.filter((f) => f.resolved),
        briefcaseSummary: parsed.briefcaseSummary,
        firstShiftRoster,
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

function parseFlagActionValue(value) {
    try {
        const v = JSON.parse(value);
        return v && v.d && v.f ? { reportDate: v.d, flagId: v.f } : null;
    } catch {
        return null;
    }
}

/** Per-center Exception Flag card (posted to the center's #t90-*-ops channel). */
function buildCenterFlagCardBlocks({ center, reportDate, flags, briefcaseSummary = [], firstShiftRoster = [] }) {
    const staff = center.members.filter((m) => m !== JUSTIN_USER_ID && !isExcludedUser(m)).map((m) => `<@${m}>`);
    const open = flags.filter((f) => !f.resolved).length;
    const blocks = [
        { type: 'header', text: { type: 'plain_text', text: clip(`🚩 ${center.label} — Exception Flags (${reportDate})`, 150), emoji: true } },
        context(
            `${staff.length ? `For ${staff.join(' ')} · ` : ''}${open} open · ${flags.length - open} handled` +
                (briefcaseSummary.length ? `\n💼 ${briefcaseSummary.map(escapeMrkdwn).join(' · ')}` : '')
        ),
    ];
    if (FIRST_SHIFT_CENTER_KEYS.includes(center.key)) {
        const rosterLines = firstShiftRoster.length
            ? firstShiftRoster.map(
                  (p) =>
                      '• *' + escapeMrkdwn(p.name) + '*' +
                      (p.recordId ? ' (#' + escapeMrkdwn(p.recordId) + ')' : '') +
                      ' — Wk ' + escapeMrkdwn(p.weeks) + ' · *' + escapeMrkdwn(p.pointsWeek) + ' pts* this wk'
              )
            : ['_No active First Shift participants enrolled._'];
        blocks.push(section(['*📋 Active First Shift Roster (' + firstShiftRoster.length + ')*', ...rosterLines].join('\n'), 'cof_fs_roster'));
    }
    if (!flags.length) {
        blocks.push(section('🎉 No exception flags in today\'s supervision report.'));
    }
    flags.slice(0, MAX_FLAGS_PER_CARD).forEach((flag, i) => {
        blocks.push(section(flagSectionText(flag), `cof_sec_${i}`));
        if (!flag.resolved) {
            blocks.push({
                type: 'actions',
                block_id: `cof_act_${i}`,
                elements: [
                    btn('✓ Handled', 'center_flag_handled', flagActionValue(reportDate, flag.id), 'primary'),
                    btn('✏️ Correct Report', 'center_flag_correct', flagActionValue(reportDate, flag.id)),
                ],
            });
        }
    });
    if (flags.length > MAX_FLAGS_PER_CARD) {
        blocks.push(context(`…plus ${flags.length - MAX_FLAGS_PER_CARD} more flags — see the full supervision report.`));
    }
    blocks.push(
        context('💬 Reply in thread to ask, mark handled, or correct the report.')
    );
    return blocks.slice(0, 50);
}

// ---------------------------------------------------------------------------
// ✓ Handled resolution modal
// ---------------------------------------------------------------------------
const HANDLED_MODAL_CALLBACK_ID = 'center_flag_handled_modal';
const HANDLED_ACTION_OPTIONS = [
    ['updated_apricot', 'Updated in Apricot (entered record / date / note)'],
    ['contacted_logged', 'Contacted participant & logged Apricot case note'],
    ['scheduled_this_week', 'Scheduled this week (will log in Apricot)'],
    ['other_see_note', 'Other (explained in note below)'],
];

function buildFlagHandledModal({ center, reportDate, flag, channel, messageTs }) {
    const people = Array.isArray(flag?.people) ? flag.people : [];
    const title = String(flag?.title || flag?.id || 'Flag');
    return {
        type: 'modal',
        callback_id: HANDLED_MODAL_CALLBACK_ID,
        private_metadata: JSON.stringify({ channel, messageTs, centerKey: center.key, reportDate, flagId: flag?.id, flagTitle: clip(title, 180) }),
        title: { type: 'plain_text', text: 'Mark Flag Handled' },
        submit: { type: 'plain_text', text: 'Mark Handled' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
            context(
                `*${escapeMrkdwn(center.label)}* · Report ${escapeMrkdwn(reportDate)}\n*Flag:* ${escapeMrkdwn(clip(title, 160))}` +
                    (people.length ? `\n*Flagged:* ${escapeMrkdwn(clip(people.slice(0, 6).map((p) => p.name).join(', '), 200))}` : '')
            ),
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

/** Re-render one center's dispatched flag card in place. */
async function refreshCenterFlagCard({ slackClient, reportDate, centerKey }) {
    const day = getDayState(reportDate);
    const msg = day.centerMessages?.[centerKey];
    if (!slackClient || !msg?.ts) return false;
    const data = loadCenterFlags(centerKey, reportDate);
    try {
        await slackClient.chat.update({
            channel: msg.channel,
            ts: msg.ts,
            text: `🚩 ${data.center.label} — Exception Flags (${reportDate})`,
            blocks: buildCenterFlagCardBlocks({ center: data.center, reportDate, flags: data.flags, briefcaseSummary: data.briefcaseSummary, firstShiftRoster: data.firstShiftRoster }),
        });
        return true;
    } catch (e) {
        console.warn('[Center Ops] Flag card chat.update failed:', e.data?.error || e.message);
        return false;
    }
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
 * Post each center's open flag card (+ center-scoped classroom eval) to its #t90-*-ops channel.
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
            const res = await slackClient.chat.postMessage({
                channel: ch.channelId,
                text: `🚩 ${center.label} — Exception Flags (${reportDate}): ${data.open.length} open`,
                blocks: buildCenterFlagCardBlocks({ center, reportDate, flags: data.flags, briefcaseSummary: data.briefcaseSummary, firstShiftRoster: data.firstShiftRoster }),
                unfurl_links: false,
                unfurl_media: false,
            });
            mutateCenterOpsState((ops) => {
                const d = (ops[reportDate] = { centerMessages: {}, evalMessages: {}, rollup: null, dispatched: null, ...(ops[reportDate] || {}) });
                d.centerMessages = { ...(d.centerMessages || {}), [center.key]: { channel: res.channel || ch.channelId, ts: res.ts, at: new Date().toISOString() } };
            });
            result.posted.push(center.label);

            for (const job of includeClassroomEvals === false ? [] : await fetchCenterEvalJobs(center)) {
                const evalRes = await slackClient.chat.postMessage({
                    channel: ch.channelId,
                    text: `🎓 ${job.title || 'Classroom Feedback'}`,
                    blocks: buildCenterEvalBlocks(job, stripScoresFn),
                    unfurl_links: false,
                    unfurl_media: false,
                });
                mutateCenterOpsState((ops) => {
                    const d = ops[reportDate];
                    const list = Array.isArray(d.evalMessages?.[center.key]) ? d.evalMessages[center.key] : [];
                    d.evalMessages = { ...(d.evalMessages || {}), [center.key]: [...list, { channel: evalRes.channel || ch.channelId, ts: evalRes.ts, jobId: job.id }] };
                });
            }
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
