'use strict';

/**
 * 1-Tap Report Approval Gate (Card A6).
 *
 * Staff-facing reports (#t90-master-ops + the #t90-*-ops center channels) are never auto-posted. Instead a
 * `report_dispatch` agent_jobs row is staged in status 'needs_approval' so trello-sync.js surfaces it in
 * Trello "Needs Approval (1-Tap)". Justin can edit the control lines directly in the card (or comment) and
 * then drag it to "Approved / Send" → agent-worker.js executeApprovedJob() dispatches to the approved channels.
 *
 * Editable control lines (top of the card):
 *   **Include Master Ops (#t90-master-ops):** yes
 *   **Centers:** Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program
 *   **Include Classroom Evals:** yes
 *
 * Turn90 rules: 5 canonical centers only, Modules 1–6, 8 & 9 (no Module 7), zero numeric classroom scores.
 */

const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const REPORT_DISPATCH_JOB_TYPE = 'report_dispatch';
const SUBTYPE_DAILY = 'daily_supervision_and_evals';
const SUBTYPE_PRE_ORIENTATION = 'pre_orientation_audit';
const ACTIVE_STATUSES = ['needs_approval', 'approved', 'executed'];

const CANONICAL_CENTERS = Object.freeze(['Charleston', 'Columbia', 'Spartanburg', 'Reentry Navigation', 'Prison Program']);
const PRE_ORIENTATION_CENTERS = Object.freeze(['Charleston', 'Columbia', 'Spartanburg', 'Reentry Navigation']);
const CENTER_KEY_BY_LABEL = Object.freeze({
    Charleston: 'charleston',
    Columbia: 'columbia',
    Spartanburg: 'spartanburg',
    'Reentry Navigation': 'reentry_nav',
    'Prison Program': 'prison',
});
const CENTER_ALIASES = Object.freeze({
    charleston: 'Charleston',
    chs: 'Charleston',
    columbia: 'Columbia',
    cola: 'Columbia',
    spartanburg: 'Spartanburg',
    spb: 'Spartanburg',
    'reentry navigation': 'Reentry Navigation',
    'reentry nav': 'Reentry Navigation',
    reentry_nav: 'Reentry Navigation',
    reentry: 'Reentry Navigation',
    rn: 'Reentry Navigation',
    'prison program': 'Prison Program',
    prison: 'Prison Program',
});

const CONTROL_LABELS = Object.freeze({
    includeMasterOps: 'Include Master Ops (#t90-master-ops)',
    centers: 'Centers',
    includeClassroomEvals: 'Include Classroom Evals',
});

function getSupabase(sb) {
    if (sb) return sb;
    return require('./supabase').supabase;
}

function todayEastern(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** "yes"/"no"/"true"/"false"/"y"/"n"/"on"/"off" → boolean (fallback when unrecognized). */
function parseYesNo(value, fallback = true) {
    const s = String(value ?? '').replace(/[*_`]/g, '').trim().toLowerCase();
    if (/^(yes|y|true|on|1|include|✅)$/.test(s)) return true;
    if (/^(no|n|false|off|0|exclude|skip|❌)$/.test(s)) return false;
    return fallback;
}

/** "Charleston, cola & RN" → ['Charleston', 'Columbia', 'Reentry Navigation'] (canonical order, deduped, allowed only). */
function parseCenterList(text, allowed = CANONICAL_CENTERS) {
    const raw = String(text ?? '').replace(/[*_`]/g, '').trim();
    if (!raw) return [];
    if (/^(all|all centers|everyone)$/i.test(raw)) return [...allowed];
    if (/^(none|no|-)$/i.test(raw)) return [];
    const picked = new Set();
    for (const token of raw.split(/\s*(?:,|;|\/|\band\b|&|\n)\s*/i)) {
        const t = token.trim().toLowerCase().replace(/\s+/g, ' ');
        if (!t) continue;
        const label = CENTER_ALIASES[t] || allowed.find((c) => c.toLowerCase() === t);
        if (label && allowed.includes(label)) picked.add(label);
    }
    return allowed.filter((c) => picked.has(c));
}

function centerKeysFromLabels(labels) {
    return (Array.isArray(labels) ? labels : []).map((l) => CENTER_KEY_BY_LABEL[l] || CENTER_KEY_BY_LABEL[CENTER_ALIASES[String(l).toLowerCase()]]).filter(Boolean);
}

function allowedCentersFor(subType) {
    return subType === SUBTYPE_PRE_ORIENTATION ? PRE_ORIENTATION_CENTERS : CANONICAL_CENTERS;
}

/** The editable control lines rendered at the top of the card / output_markdown. */
function buildReportControlLines(payload = {}) {
    const p = payload || {};
    const allowed = allowedCentersFor(p.subType);
    const centers = Array.isArray(p.centers) ? p.centers.filter((c) => allowed.includes(c)) : [...allowed];
    const lines = [];
    if (p.subType !== SUBTYPE_PRE_ORIENTATION) lines.push(`**${CONTROL_LABELS.includeMasterOps}:** ${p.includeMasterOps === false ? 'no' : 'yes'}`);
    lines.push(`**${CONTROL_LABELS.centers}:** ${centers.length ? centers.join(', ') : 'none'}`);
    if (p.subType !== SUBTYPE_PRE_ORIENTATION) lines.push(`**${CONTROL_LABELS.includeClassroomEvals}:** ${p.includeClassroomEvals === false ? 'no' : 'yes'}`);
    return lines;
}

function buildReportDispatchMarkdown(payload = {}) {
    const summary = String(payload.summaryMarkdown || '').trim();
    return [...buildReportControlLines(payload), '', '---', '', summary || '_(no summary)_'].join('\n');
}

/**
 * Parse control lines out of free text (Trello card description). Only keys whose line is present are returned.
 * → { includeMasterOps?, centers?, includeClassroomEvals? }
 */
function parseReportControls(text, subType = SUBTYPE_DAILY) {
    const s = String(text || '');
    const out = {};
    const master = /^\s*\*\*Include Master Ops(?: \(#t90-master-ops\))?:\*\*\s*(.*)$/im.exec(s);
    if (master && subType !== SUBTYPE_PRE_ORIENTATION) out.includeMasterOps = parseYesNo(master[1], true);
    const centers = /^\s*\*\*Centers:\*\*\s*(.*)$/im.exec(s);
    if (centers) out.centers = parseCenterList(centers[1], allowedCentersFor(subType));
    const evals = /^\s*\*\*Include Classroom Evals:\*\*\s*(.*)$/im.exec(s);
    if (evals && subType !== SUBTYPE_PRE_ORIENTATION) out.includeClassroomEvals = parseYesNo(evals[1], true);
    return out;
}

/** Normalize payload controls from loosely-typed input (AI revisions return strings). */
function normalizeReportControls(payload = {}, revised = {}) {
    const p = { ...(payload || {}) };
    const allowed = allowedCentersFor(p.subType);
    if (revised.includeMasterOps !== undefined && p.subType !== SUBTYPE_PRE_ORIENTATION) {
        p.includeMasterOps = typeof revised.includeMasterOps === 'boolean' ? revised.includeMasterOps : parseYesNo(revised.includeMasterOps, true);
    }
    if (revised.includeClassroomEvals !== undefined && p.subType !== SUBTYPE_PRE_ORIENTATION) {
        p.includeClassroomEvals =
            typeof revised.includeClassroomEvals === 'boolean' ? revised.includeClassroomEvals : parseYesNo(revised.includeClassroomEvals, true);
    }
    if (revised.centers !== undefined) {
        p.centers = Array.isArray(revised.centers) ? revised.centers.filter((c) => allowed.includes(c)) : parseCenterList(revised.centers, allowed);
    }
    return p;
}

async function findExistingReportJob(sb, { subType, reportDate, mode = null }) {
    let q = sb
        .from('agent_jobs')
        .select('id, status, output_payload')
        .eq('job_type', REPORT_DISPATCH_JOB_TYPE)
        .eq('output_payload->>subType', subType)
        .eq('output_payload->>reportDate', reportDate)
        .in('status', ACTIVE_STATUSES);
    if (mode) q = q.eq('output_payload->>mode', mode);
    const { data, error } = await q.limit(1);
    if (error) throw new Error(error.message);
    return (data && data[0]) || null;
}

async function insertReportJob(sb, { title, prompt, payload }) {
    const nowIso = new Date().toISOString();
    const row = {
        id: crypto.randomUUID(),
        agent_role: 'ceo',
        job_type: REPORT_DISPATCH_JOB_TYPE,
        title,
        prompt,
        status: 'needs_approval',
        output_markdown: buildReportDispatchMarkdown(payload),
        output_payload: payload,
        revision_feedback: '',
        execution_result: {},
        execution_error: '',
        created_at: nowIso,
        updated_at: nowIso,
    };
    const { error } = await sb.from('agent_jobs').insert([row]);
    if (error) throw new Error(error.message);
    return row;
}

function oneLine(text, max = 140) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Today's classroom_center training_brief jobs (rejected ones are never dispatched). */
async function fetchClassroomEvalJobs(sb, { sinceHours = 36 } = {}) {
    const since = new Date(Date.now() - sinceHours * 3600_000).toISOString();
    const { data, error } = await sb
        .from('agent_jobs')
        .select('id, title, status, output_payload, created_at')
        .eq('job_type', 'training_brief')
        .eq('output_payload->>briefScope', 'classroom_center')
        .in('status', ACTIVE_STATUSES)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(10);
    if (error) throw new Error(error.message);
    return data || [];
}

function buildDailySummaryMarkdown({ reportDate, centersData = [], evalJobs = [], scrub = (s) => s }) {
    const lines = [`**Supervision report:** ${reportDate}`, '', '**Per-center flags:**'];
    for (const d of centersData) {
        const label = d?.center?.label || '?';
        if (!d?.found) {
            lines.push(`- **${label}:** report not found`);
            continue;
        }
        const open = Array.isArray(d.open) ? d.open : [];
        const resolved = Array.isArray(d.resolved) ? d.resolved : [];
        lines.push(`- **${label}:** ${open.length} open · ${resolved.length} handled`);
        for (const f of open.slice(0, 3)) lines.push(`  - ${scrub(oneLine(f.title || f.category || 'flag'))}${f.repeat ? ' _(repeat)_' : ''}`);
        if (open.length > 3) lines.push(`  - …and ${open.length - 3} more`);
    }
    lines.push('', '**Classroom evals (qualitative only — no numeric scores):**');
    if (!evalJobs.length) lines.push('- None generated for today yet.');
    for (const j of evalJobs) {
        lines.push(`- ${scrub(oneLine(j.title || 'Classroom Feedback'))} — _${j.status}_`);
    }
    lines.push(
        '',
        '_If approved: posts the Master Ops Roll-Up (if included) and each listed center\'s unified Daily Game Plan card (folding in its classroom feedback if included) to the #t90-*-ops channels. Rejected evals are never sent._'
    );
    return lines.join('\n');
}

/**
 * Stage the daily supervision + classroom eval dispatch for 1-tap approval. Never posts to Slack.
 * Returns { staged, jobId } | { skipped, reason, jobId? }.
 */
async function stageDailySupervisionReportApproval({ reportDate, supabase: sbIn = null, centerOps = null } = {}) {
    const sb = getSupabase(sbIn);
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    const co = centerOps || require('./center-ops');
    const date = reportDate || co.findLatestReportDate();
    if (!date) return { skipped: true, reason: 'no_report' };
    const existing = await findExistingReportJob(sb, { subType: SUBTYPE_DAILY, reportDate: date });
    if (existing) return { skipped: true, reason: 'already_staged', jobId: existing.id, status: existing.status };

    let centersData = [];
    try {
        centersData = co.loadAllCenterFlags(date) || [];
    } catch (e) {
        console.warn('[Report Approval] Could not load center flags:', e.message || e);
    }
    let evalJobs = [];
    try {
        evalJobs = await fetchClassroomEvalJobs(sb);
    } catch (e) {
        console.warn('[Report Approval] Could not load classroom eval jobs:', e.message || e);
    }
    const scrub = typeof co.scrubClassroomScores === 'function' ? co.scrubClassroomScores : (s) => s;
    const payload = {
        subType: SUBTYPE_DAILY,
        reportDate: date,
        includeMasterOps: true,
        centers: [...CANONICAL_CENTERS],
        includeClassroomEvals: true,
        classroomEvalJobIds: evalJobs.map((j) => j.id),
        openFlagCounts: Object.fromEntries(centersData.filter((d) => d?.center).map((d) => [d.center.key, (d.open || []).length])),
        summaryMarkdown: buildDailySummaryMarkdown({ reportDate: date, centersData, evalJobs, scrub }),
        source: 'report_approval_gate',
    };
    const row = await insertReportJob(sb, {
        title: `Dispatch Daily Supervision Flags & Classroom Evals — ${date}`,
        prompt: `Approve dispatch of the ${date} supervision flags (Master Ops + center channels) and classroom evals.`,
        payload,
    });
    console.log(`[Report Approval] Staged daily supervision dispatch for ${date} → Needs Approval (1-Tap) (${row.id}).`);
    return { staged: true, jobId: row.id, reportDate: date };
}

/**
 * Stage the Pre-Orientation Gate 1 / Queue check dispatch for 1-tap approval. Never posts to Slack.
 */
async function stagePreOrientationReportApproval({ mode = 'manual', reportDate, previewText = '', auditSummary = '', supabase: sbIn = null } = {}) {
    const sb = getSupabase(sbIn);
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    const date = reportDate || todayEastern();
    const existing = await findExistingReportJob(sb, { subType: SUBTYPE_PRE_ORIENTATION, reportDate: date, mode });
    if (existing) return { skipped: true, reason: 'already_staged', jobId: existing.id, status: existing.status };
    const summary = [
        `**Pre-Orientation audit:** ${date} · ${mode}`,
        '',
        String(auditSummary || '').trim() || '_(no audit summary)_',
        ...(previewText ? ['', '**Preview (as center channels will see it):**', '', String(previewText).trim().slice(0, 6000)] : []),
        '',
        '_If approved: posts each listed First Shift center\'s Gate 1 & Queue card to its #t90-*-ops channel, plus the statewide roll-up to #t90-reentry-nav-ops when Reentry Navigation is listed._',
    ].join('\n');
    const payload = {
        subType: SUBTYPE_PRE_ORIENTATION,
        reportDate: date,
        mode,
        centers: [...PRE_ORIENTATION_CENTERS],
        summaryMarkdown: summary,
        source: 'report_approval_gate',
    };
    const row = await insertReportJob(sb, {
        title: `Dispatch Pre-Orientation Gate 1 & Queue Check — ${date} (${mode})`,
        prompt: `Approve dispatch of the ${date} Pre-Orientation check (${mode}) to the center ops channels.`,
        payload,
    });
    console.log(`[Report Approval] Staged pre-orientation dispatch (${mode}) for ${date} → Needs Approval (1-Tap) (${row.id}).`);
    return { staged: true, jobId: row.id, reportDate: date };
}

/** Mark matching needs_approval report_dispatch jobs executed (e.g. Justin dispatched from the #justin-hq button). */
async function markReportDispatchExecuted({ subType = SUBTYPE_DAILY, reportDate, via = 'justin_hq_button', result = {}, supabase: sbIn = null } = {}) {
    const sb = getSupabase(sbIn);
    if (!sb || !reportDate) return 0;
    const nowIso = new Date().toISOString();
    const { data, error } = await sb
        .from('agent_jobs')
        .update({
            status: 'executed',
            executed_at: nowIso,
            execution_error: '',
            execution_result: { action: 'report_dispatched', via, ...result },
            updated_at: nowIso,
        })
        .eq('job_type', REPORT_DISPATCH_JOB_TYPE)
        .eq('status', 'needs_approval')
        .eq('output_payload->>subType', subType)
        .eq('output_payload->>reportDate', reportDate)
        .select('*');
    if (error) {
        console.warn('[Report Approval] Could not mark report_dispatch executed:', error.message);
        return 0;
    }
    // Justin's direct #justin-hq dispatch tap is a reviewer decision — record it in the Approval Queue supervision log.
    try {
        const approvalQueue = require('./approval-queue');
        for (const row of data || []) {
            const decider = { source: via, identity: 'justin' };
            approvalQueue.audit('approve', row, { decision: 'approve', decider, reason: 'Direct dispatch from reviewer button' });
            approvalQueue.audit('execute_succeeded', row, { decider, result: { status: 'executed', via, ...result } });
        }
    } catch (e) {
        console.warn('[Report Approval] Supervision log failed:', e.message || e);
    }
    return (data || []).length;
}

module.exports = {
    REPORT_DISPATCH_JOB_TYPE,
    SUBTYPE_DAILY,
    SUBTYPE_PRE_ORIENTATION,
    CANONICAL_CENTERS,
    PRE_ORIENTATION_CENTERS,
    CENTER_KEY_BY_LABEL,
    parseYesNo,
    parseCenterList,
    centerKeysFromLabels,
    buildReportControlLines,
    buildReportDispatchMarkdown,
    parseReportControls,
    normalizeReportControls,
    stageDailySupervisionReportApproval,
    stagePreOrientationReportApproval,
    markReportDispatchExecuted,
};
