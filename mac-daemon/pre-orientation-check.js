/**
 * Pre-Orientation Gate 1 (9/9) & Waitlist Queue-Order Pass/Fail Check.
 *
 * Reads Pre_Orientation_Audit_Latest.json (written by Turn90 generate_combined_report.py).
 * Scheduled runs post a private preview to #justin-hq ONLY and stage a 1-tap `report_dispatch` card
 * (report-approval.js). Once Justin approves, dispatchApprovedPreOrientation() posts:
 *  - a per-center card to #t90-charleston-ops, #t90-columbia-ops, #t90-spartanburg-ops
 *  - a statewide roll-up to #t90-reentry-nav-ops
 *
 * Schedules (wired in sync.js, America/New_York): Tuesdays 4:00 PM (tuesday_eve) · Wednesdays 7:30 AM (wednesday_am).
 * Dedupe lives in state.json → preOrientationCheck { lastTueSentDate, lastWedSentDate } (sync.js saveState preserves it).
 * Never posts to #t90-master-ops and never tags or serves Amy (U02AGAUDSFL).
 *
 * CLI:
 *   node pre-orientation-check.js --preview [--refresh]   → prints JSON + formatted text, ZERO Slack calls
 *   node pre-orientation-check.js --send-now              → posts live to the center channels (force: true, bypasses the gate)
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const TZ = 'America/New_York';
const SUPERVISION_DIR = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report';
// Env overrides let unit tests use temp copies (never set in the daemon).
const AUDIT_PATH = process.env.PRE_ORIENTATION_AUDIT_PATH || path.join(SUPERVISION_DIR, 'reports', 'Pre_Orientation_Audit_Latest.json');
const APRICOT_LATEST_PATH = path.join(SUPERVISION_DIR, 'apricot_exports', 'apricot_latest.xlsx');
const PYTHON_BIN = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const STATE_PATH = process.env.MAC_DAEMON_STATE_PATH || path.join(__dirname, 'state.json');
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const AMY_USER_ID = 'U02AGAUDSFL';
const GATE1_TOTAL = 9;
const RELIABILITY_SCRIPT = 'waitlist_reliability.py';
const OVER_INVITE_PROTOCOL =
    '📞 *~3:1 Over-Invite & Call→VM→SMS Rule:* Work top-down (#1→#2→#3) to ~3:1 invite target (e.g. 12 for 4 seats). ' +
    'No answer → leave 20s VM + immediate SMS with 24h / Tue 2:00 PM deadline & log Apricot note before advancing. ' +
    'Positive drug screen → free Recovery Unplugged assessment (Chris Cherry) + non-conflicting treatment plan to re-enroll.';

const FS_CENTERS = Object.freeze([
    { key: 'charleston', label: 'Charleston', auditKey: 'Charleston' },
    { key: 'columbia', label: 'Columbia', auditKey: 'Columbia' },
    { key: 'spartanburg', label: 'Spartanburg', auditKey: 'Spartanburg' },
]);

const MODE_LABELS = {
    tuesday_eve: 'Tuesday 4:00 PM check',
    wednesday_am: 'Wednesday 7:30 AM final check',
    manual: 'On-demand check',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** Defensive: never let Amy's user id reach any posted text. */
function scrubAmy(text) {
    return String(text ?? '').split(`<@${AMY_USER_ID}>`).join('').split(AMY_USER_ID).join('');
}

function section(text) {
    return { type: 'section', text: { type: 'mrkdwn', text: clip(scrubAmy(text), 2900) || ' ' } };
}

function context(text) {
    return { type: 'context', elements: [{ type: 'mrkdwn', text: clip(scrubAmy(text), 2900) || ' ' }] };
}

function header(text) {
    return { type: 'header', text: { type: 'plain_text', text: clip(scrubAmy(text), 150), emoji: true } };
}

function plural(n, word) {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function gateText(met, total = GATE1_TOTAL) {
    return `${Number(met) || 0}/${Number(total) || GATE1_TOTAL}`;
}

// ---------------------------------------------------------------------------
// Audit loading / refresh
// ---------------------------------------------------------------------------
function readAudit() {
    try {
        return fs.existsSync(AUDIT_PATH) ? JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf8')) : null;
    } catch (e) {
        console.warn('[Pre-Orientation] Could not parse audit JSON:', e.message);
        return null;
    }
}

function isStale(audit, today = todayEt()) {
    return !audit || !audit.report_date || audit.report_date < today;
}

/** Score waitlist reliability into AUDIT_PATH via waitlist_reliability.py. Non-fatal (script may not exist yet or may error). */
function runReliabilityScoring() {
    return new Promise((resolve) => {
        if (!fs.existsSync(path.join(SUPERVISION_DIR, RELIABILITY_SCRIPT))) return resolve(false);
        execFile(PYTHON_BIN, [RELIABILITY_SCRIPT], { cwd: SUPERVISION_DIR, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, _stdout, stderr) => {
            if (err) console.warn('[Pre-Orientation] Reliability scoring failed (non-fatal):', clip(err.message || stderr, 400));
            resolve(!err);
        });
    });
}

function refreshAudit() {
    return new Promise((resolve) => {
        execFile(
            PYTHON_BIN,
            ['generate_combined_report.py', '--no-ai'],
            { cwd: SUPERVISION_DIR, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
            (err, _stdout, stderr) => {
                if (err) console.warn('[Pre-Orientation] Report refresh failed:', clip(err.message || stderr, 400));
                resolve(!err);
            }
        );
    }).then(async (ok) => {
        await runReliabilityScoring();
        return ok;
    });
}

/** Load the audit; refresh it via generate_combined_report.py --no-ai when missing/stale and the Apricot export exists. */
async function loadAudit({ refresh = true } = {}) {
    let audit = readAudit();
    if (refresh && isStale(audit) && fs.existsSync(APRICOT_LATEST_PATH)) {
        await refreshAudit();
        audit = readAudit();
    }
    if (audit && !audit.reliability_scored) {
        await runReliabilityScoring();
        audit = readAudit() || audit;
    }
    return audit;
}

// ---------------------------------------------------------------------------
// Block builders
// ---------------------------------------------------------------------------
function reliabilityBadge(score) {
    if (score === undefined || score === null || score === '') return '';
    const n = Number(score);
    if (!Number.isFinite(n)) return '';
    if (n >= 75) return ` · 🟢 Reliability ${n}/100 (High)`;
    if (n >= 50) return ` · 🟡 Reliability ${n}/100 (Mod)`;
    return ` · 🔴 Reliability ${n}/100 (At-Risk — double-confirm)`;
}

function candidatePasses(c) {
    return Boolean(c.gate1_ready) && Boolean(c.queue_order_pass);
}

function candidateLines(c) {
    const name = `*${esc(c.fullname || 'Unknown')}*${c.record_id ? ` (#${esc(c.record_id)})` : ''}`;
    const wl = c.waitlist_position ? ` · WL #${esc(c.waitlist_position)}${c.waitlist_added ? ` (${esc(c.waitlist_added)})` : ''}` : '';
    const src = c.source ? `\n   _${esc(clip(c.source, 160))}_` : '';
    const rel = reliabilityBadge(c.reliability_score);
    if (candidatePasses(c)) {
        return `✅ *PASS* — ${name}${wl} · Gate 1 ${gateText(c.gate1_met, c.gate1_total)} · Queue Order OK${rel}${src}`;
    }
    const lines = [`🛑 *HOLD / FIX BEFORE ORIENTATION* — ${name}${wl}${rel}${src}`];
    const missing = (c.gate1_missing || []).map(esc).join(', ');
    lines.push(`   • Gate 1: *${gateText(c.gate1_met, c.gate1_total)}*${c.gate1_ready ? ' ✅' : missing ? ` — missing: ${missing}` : ''}`);
    if (!c.queue_order_pass) {
        const ahead = (c.unexcused_ahead || []).slice(0, 5).map(esc).join('; ');
        lines.push(`   • Unexcused ahead (log outreach / no-response note in Apricot first): ${ahead || '_see queue below_'}`);
    } else {
        lines.push('   • Queue Order OK');
    }
    if (c.still_on_active_waitlist) lines.push('   • Still on active Waitlist — enter removal date');
    return lines.join('\n');
}

function queueLine(q) {
    const name = `#${esc(q.position)} ${esc(q.fullname || 'Unknown')} (#${esc(q.record_id || '?')}, WL ${esc(q.date_added || '?')})`;
    const gate = q.gate1_ready
        ? `Gate 1: ${gateText(q.gate1_met, q.gate1_total)} ✅ Ready`
        : `Gate 1: ${gateText(q.gate1_met, q.gate1_total)}${q.gate1_missing?.length ? ` — missing: ${q.gate1_missing.slice(0, 4).map(esc).join(', ')}${q.gate1_missing.length > 4 ? '…' : ''}` : ''}`;
    const status = q.excused_or_contacted
        ? `Status: Excused (${esc(clip(q.excuse_reason || 'contacted', 120))})`
        : '⚠️ Must contact / log no-response note before skipping';
    return `• ${name}${q.in_reentry_nav ? ' · _in Reentry Nav_' : ''} — ${gate} · ${status}${reliabilityBadge(q.reliability_score)}`;
}

function centerSummary(c) {
    const open = Number(c.open_seats) || 0;
    const seatsToFill = open + (Number(c.week7_8_exiting_count) || 0);
    const inviteTarget = c.recommended_invite_count ?? Math.max(1, seatsToFill) * 3;
    return (
        `Active First Shift: *${c.active_first_shift_count ?? 0}/${c.seat_cap ?? '?'}* (*${open}* open seat${open === 1 ? '' : 's'}) · ` +
        `Active Waitlist: *${c.active_waitlist_count ?? 0}*\n` +
        `Week 7–8 Upcoming Exits: *${c.week7_8_exiting_count ?? 0}* · ` +
        `~3:1 Invite Target: *${inviteTarget}* candidates (for ${seatsToFill} open + exiting seats) · Wed Afternoon Orientation Only`
    );
}

function buildCenterPreOrientationBlocks(centerDef, centerAudit, mode = 'manual', audit = {}) {
    const c = centerAudit || {};
    const blocks = [
        header(`🚦 ${centerDef.label} — Pre-Orientation Gate 1 & Queue Check (Wed ${audit.wednesday_orientation_date || '?'})`),
        context(`${MODE_LABELS[mode] || MODE_LABELS.manual} · Apricot report ${audit.report_date || '?'} · Week ${audit.curr_week || '?'}`),
        section(centerSummary(c)),
    ];
    const candidates = Array.isArray(c.scheduled_candidates) ? c.scheduled_candidates : [];
    if (!candidates.length) {
        blocks.push(
            section(
                '*🗓️ Scheduled Orientation Candidates*\n_No Wednesday Orientation candidates logged in Apricot yet — see Top Waitlist Queue below before pulling anyone in._'
            )
        );
    } else {
        const passCount = candidates.filter(candidatePasses).length;
        blocks.push(section(`*🗓️ Scheduled Orientation Candidates (${candidates.length})* — ${passCount} pass · ${candidates.length - passCount} hold`));
        for (const cand of candidates.slice(0, 12)) blocks.push(section(candidateLines(cand)));
    }
    const queue = (Array.isArray(c.top_waitlist_queue) ? c.top_waitlist_queue : []).slice(0, 5);
    blocks.push(
        section(
            ['*📋 Top Waitlist Queue (#1–#5)*', ...(queue.length ? queue.map(queueLine) : ['_No active waitlist entries for this center._'])].join('\n')
        )
    );
    blocks.push(
        context(
            'Gate 1 = all 9 First Shift Waitlist items. Pull from the queue in order — anyone skipped must have an outreach / no-response note logged in Apricot first. ' +
                'Enter the waitlist removal date once a participant is enrolled.'
        )
    );
    blocks.push(context(OVER_INVITE_PROTOCOL));
    return blocks.slice(0, 50);
}

function summarizeCenter(c = {}) {
    const candidates = Array.isArray(c.scheduled_candidates) ? c.scheduled_candidates : [];
    const pass = candidates.filter(candidatePasses).length;
    const queue = Array.isArray(c.top_waitlist_queue) ? c.top_waitlist_queue.slice(0, 5) : [];
    const needsOutreach = queue.filter((q) => !q.excused_or_contacted).length;
    const readyInQueue = queue.filter((q) => q.gate1_ready).length;
    return { candidates, pass, hold: candidates.length - pass, needsOutreach, readyInQueue };
}

function buildStatewidePreOrientationBlocks(audit, mode = 'manual') {
    const blocks = [
        header(`🚦 Statewide Pre-Orientation Gate 1 & Queue Roll-Up (Wed ${audit?.wednesday_orientation_date || '?'})`),
        context(`${MODE_LABELS[mode] || MODE_LABELS.manual} · Apricot report ${audit?.report_date || '?'} · Week ${audit?.curr_week || '?'}`),
    ];
    for (const def of FS_CENTERS) {
        const c = audit?.centers?.[def.auditKey];
        if (!c) {
            blocks.push(section(`*${def.label}* — _no audit data_`));
            continue;
        }
        const s = summarizeCenter(c);
        const candText = s.candidates.length
            ? s.candidates
                  .slice(0, 6)
                  .map((cand) => `${candidatePasses(cand) ? '✅' : '🛑'} ${esc(cand.fullname || 'Unknown')} (Gate 1 ${gateText(cand.gate1_met, cand.gate1_total)}${cand.queue_order_pass ? '' : ', queue ✗'})`)
                  .join(' · ')
            : '_No candidates logged in Apricot yet_';
        blocks.push(
            section(
                `*${def.label}* — ${centerSummary(c)}\n` +
                    `   Candidates: ${s.candidates.length ? `${s.pass} pass · ${s.hold} hold — ${candText}` : candText}\n` +
                    `   Top-5 queue: ${s.readyInQueue} Gate-1 ready · ${s.needsOutreach} need outreach note before skipping`
            )
        );
    }
    return blocks.slice(0, 50);
}

/** Plain-text rendering of blocks (CLI preview + #justin-hq text fallback). */
function blocksToText(blocks) {
    return blocks
        .map((b) => {
            if (b.type === 'header') return `== ${b.text.text} ==`;
            if (b.type === 'section') return b.text.text;
            if (b.type === 'context') return b.elements.map((e) => e.text).join(' ');
            return '';
        })
        .filter(Boolean)
        .join('\n');
}

function buildAllMessages(audit, mode = 'manual') {
    const centers = FS_CENTERS.map((def) => {
        const blocks = buildCenterPreOrientationBlocks(def, audit?.centers?.[def.auditKey], mode, audit || {});
        return { centerKey: def.key, label: def.label, blocks, text: blocksToText(blocks) };
    });
    const statewideBlocks = buildStatewidePreOrientationBlocks(audit || {}, mode);
    return { centers, statewide: { blocks: statewideBlocks, text: blocksToText(statewideBlocks) } };
}

/** Compact text summary for #justin-hq "pre-orientation check". */
function formatSummaryText(audit) {
    if (!audit) return '⚠️ Pre_Orientation_Audit_Latest.json not found — run the supervision report first.';
    const msgs = buildAllMessages(audit, 'manual');
    return [...msgs.centers.map((c) => c.text), msgs.statewide.text].join('\n\n');
}

// ---------------------------------------------------------------------------
// State + posting
// ---------------------------------------------------------------------------
function readState() {
    try {
        return fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {} : {};
    } catch (e) {
        console.warn('[Pre-Orientation] Could not parse state.json:', e.message);
        return null; // unreadable — never overwrite it
    }
}

function writeCheckState(patch) {
    const state = readState();
    if (state === null) return;
    state.preOrientationCheck = { ...(state.preOrientationCheck || {}), ...patch };
    const tmp = `${STATE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_PATH);
}

function getSlackClient(slackClient) {
    if (slackClient) return slackClient;
    const token = process.env.SLACK_BOT_TOKEN;
    if (!token) throw new Error('SLACK_BOT_TOKEN not configured.');
    const { WebClient } = require('@slack/web-api');
    return new WebClient(token);
}

function resolveChannels() {
    const channels = require('./center-ops').readCenterChannels() || {};
    return {
        charleston: channels.charleston?.channelId || null,
        columbia: channels.columbia?.channelId || null,
        spartanburg: channels.spartanburg?.channelId || null,
        reentry_nav: channels.reentry_nav?.channelId || null,
        justin_hq: JUSTIN_HQ_CHANNEL_ID,
    };
}

/** Post the per-center cards (+ statewide roll-up to #t90-reentry-nav-ops) to the listed center channels. */
async function postToCenterChannels({ web, channels, msgs, centerKeys = null, includeStatewideRn = true, includeJustinHq = false }) {
    const posted = [];
    const errors = [];
    const post = async (channel, label, blocks, text) => {
        if (!channel) {
            errors.push(`${label}: channel not provisioned`);
            return;
        }
        try {
            const res = await web.chat.postMessage({ channel, text: clip(scrubAmy(text), 3000), blocks, unfurl_links: false, unfurl_media: false });
            posted.push({ label, channel, ts: res.ts });
        } catch (e) {
            errors.push(`${label}: ${e.data?.error || e.message}`);
        }
    };
    for (const c of msgs.centers) {
        if (centerKeys && !centerKeys.includes(c.centerKey)) continue;
        await post(channels[c.centerKey], c.label, c.blocks, `Pre-Orientation Gate 1 & Queue Check — ${c.label}`);
    }
    if (includeStatewideRn) await post(channels.reentry_nav, 'Reentry Navigation (statewide)', msgs.statewide.blocks, 'Statewide Pre-Orientation Gate 1 & Queue Roll-Up');
    if (includeJustinHq) await post(channels.justin_hq, '#justin-hq (statewide)', msgs.statewide.blocks, 'Statewide Pre-Orientation Gate 1 & Queue Roll-Up');
    return { posted, errors };
}

/** Concise text summary used on the Trello 1-tap approval card. */
function buildAuditSummaryText(audit) {
    const lines = [];
    for (const def of FS_CENTERS) {
        const c = audit?.centers?.[def.auditKey];
        if (!c) {
            lines.push(`- **${def.label}:** no audit data`);
            continue;
        }
        const s = summarizeCenter(c);
        lines.push(
            `- **${def.label}:** ${s.candidates.length} candidate(s) · ${s.pass} pass · ${s.hold} hold · top-5 queue: ${s.readyInQueue} Gate-1 ready, ${s.needsOutreach} need outreach note`
        );
    }
    lines.push(`- **Wednesday orientation:** ${audit?.wednesday_orientation_date || '?'} · Apricot report ${audit?.report_date || '?'}`);
    return scrubAmy(lines.join('\n'));
}

/**
 * Scheduled / on-demand Pre-Orientation check. mode: 'tuesday_eve' | 'wednesday_am' | 'manual'.
 * Default (force=false): preview → #justin-hq ONLY + stage a 1-tap `report_dispatch` approval card; the
 * center channels are posted only once Justin approves (dispatchApprovedPreOrientation).
 * force=true (CLI --send-now / Justin's explicit "post orientation check" command): posts live immediately.
 * Dedupes per day for scheduled modes unless force.
 */
async function runPreOrientationCheck({ mode = 'manual', force = false, slackClient = null, refresh = true, includeJustinHq = true, supabase = null } = {}) {
    const today = todayEt();
    const stateKey = mode === 'tuesday_eve' ? 'lastTueSentDate' : mode === 'wednesday_am' ? 'lastWedSentDate' : null;
    if (!force && stateKey) {
        const prev = (readState() || {}).preOrientationCheck || {};
        if (prev[stateKey] === today) return { skipped: true, reason: 'already_sent', mode, date: today };
    }
    const audit = await loadAudit({ refresh });
    if (!audit) return { skipped: true, reason: 'no_audit', mode };
    const web = getSlackClient(slackClient);
    const channels = resolveChannels();
    const msgs = buildAllMessages(audit, mode);

    if (force) {
        const { posted, errors } = await postToCenterChannels({ web, channels, msgs, includeJustinHq });
        if (stateKey && posted.length) writeCheckState({ [stateKey]: today, lastSentAt: new Date().toISOString(), lastMode: mode });
        return { ok: errors.length === 0, mode, reportDate: audit.report_date, posted, errors };
    }

    // 1-tap gate: private preview in #justin-hq, staff channels wait for Justin's approval.
    const posted = [];
    const errors = [];
    try {
        const blocks = [
            ...msgs.statewide.blocks.slice(0, 48),
            context('🔒 Preview only — center channel cards are staged in Trello *Needs Approval (1-Tap)*. Move to Approved / Send to post them.'),
        ];
        const res = await web.chat.postMessage({
            channel: channels.justin_hq,
            text: clip(scrubAmy(`Pre-Orientation preview (awaiting 1-tap approval) — ${audit.report_date || today}`), 3000),
            blocks,
            unfurl_links: false,
            unfurl_media: false,
        });
        posted.push({ label: '#justin-hq (preview)', channel: channels.justin_hq, ts: res.ts });
    } catch (e) {
        errors.push(`#justin-hq: ${e.data?.error || e.message}`);
    }
    let staged = null;
    try {
        staged = await require('./report-approval').stagePreOrientationReportApproval({
            mode,
            reportDate: audit.report_date || today,
            previewText: scrubAmy(msgs.centers.map((c) => c.text).join('\n\n')),
            auditSummary: buildAuditSummaryText(audit),
            supabase,
        });
    } catch (e) {
        errors.push(`stage approval: ${e.message || e}`);
    }
    if (stateKey && (posted.length || staged?.staged)) writeCheckState({ [stateKey]: today, lastSentAt: new Date().toISOString(), lastMode: mode, gated: true });
    return { ok: errors.length === 0, mode, reportDate: audit.report_date, posted, errors, staged };
}

/**
 * Executed by agent-worker.js once Justin approves a `report_dispatch` (subType pre_orientation_audit) card.
 * centers: labels (Charleston, Columbia, Spartanburg, Reentry Navigation). Reentry Navigation → statewide roll-up.
 */
async function dispatchApprovedPreOrientation({ mode = 'manual', centers = null, slackClient = null, refresh = false } = {}) {
    const audit = await loadAudit({ refresh });
    if (!audit) return { skipped: true, reason: 'no_audit', mode };
    const { centerKeysFromLabels, PRE_ORIENTATION_CENTERS } = require('./report-approval');
    const labels = Array.isArray(centers) ? centers : [...PRE_ORIENTATION_CENTERS];
    const keys = centerKeysFromLabels(labels);
    const web = getSlackClient(slackClient);
    const { posted, errors } = await postToCenterChannels({
        web,
        channels: resolveChannels(),
        msgs: buildAllMessages(audit, mode),
        centerKeys: keys.filter((k) => FS_CENTERS.some((c) => c.key === k)),
        includeStatewideRn: keys.includes('reentry_nav'),
        includeJustinHq: false,
    });
    return { ok: errors.length === 0, mode, reportDate: audit.report_date, posted, errors };
}

module.exports = {
    AUDIT_PATH,
    FS_CENTERS,
    todayEt,
    readAudit,
    loadAudit,
    buildCenterPreOrientationBlocks,
    buildStatewidePreOrientationBlocks,
    buildAllMessages,
    blocksToText,
    formatSummaryText,
    buildAuditSummaryText,
    runPreOrientationCheck,
    dispatchApprovedPreOrientation,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    (async () => {
        if (args.includes('--send-now')) {
            const res = await runPreOrientationCheck({ mode: 'manual', force: true });
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        // Default / --preview: ZERO Slack calls. Refreshes the audit only with --refresh.
        const audit = await loadAudit({ refresh: args.includes('--refresh') });
        if (!audit) {
            console.error(`[Pre-Orientation] No audit at ${AUDIT_PATH}`);
            process.exitCode = 1;
            return;
        }
        const mode = args.includes('--wednesday') ? 'wednesday_am' : args.includes('--tuesday') ? 'tuesday_eve' : 'manual';
        const msgs = buildAllMessages(audit, mode);
        console.log(JSON.stringify(audit, null, 2));
        for (const c of msgs.centers) {
            console.log(`\n--- ${c.label} (${c.blocks.length} blocks) ---`);
            console.log(c.text);
        }
        console.log(`\n--- Statewide Roll-Up (#t90-reentry-nav-ops + #justin-hq, ${msgs.statewide.blocks.length} blocks) ---`);
        console.log(msgs.statewide.text);
    })().catch((e) => {
        console.error('[Pre-Orientation] Error:', e.message || e);
        process.exitCode = 1;
    });
}
