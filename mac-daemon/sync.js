// Ephemeral proxy / CA sanitizer — must run before any other require so TLS clients never load a stale CA bundle
// or route through a dead local debugging proxy that leaked into the PM2 environment.
(() => {
    const fs = require('fs');
    const CA_ENV_KEYS = [
        'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO',
        'AWS_CA_BUNDLE', 'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH', 'PIP_CERT', 'npm_config_cafile',
    ];
    for (const key of CA_ENV_KEYS) {
        const val = process.env[key];
        if (val && !fs.existsSync(val)) delete process.env[key];
    }
    if (process.env.pm_id !== undefined || process.env.PM2_HOME) {
        for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
            const val = process.env[key];
            if (val && (val.includes('127.0.0.1') || val.includes('localhost'))) delete process.env[key];
        }
    }
})();

// iCloud Drive pre-require guard — materialize any evicted (dataless) .js/.json files in mac-daemon
// before require() calls so Node doesn't crash with EAGAIN/system error -11.
(() => {
    try {
        const fs = require('fs');
        const path = require('path');
        const { execFileSync } = require('child_process');
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        for (const entry of fs.readdirSync(__dirname, { withFileTypes: true })) {
            if (!entry.isFile() || !/\.(js|json)$/i.test(entry.name)) continue;
            const fullPath = path.join(__dirname, entry.name);
            const st = fs.statSync(fullPath);
            if (st.size > 0 && st.blocks === 0) {
                console.warn(`[iCloud Guard] Materializing evicted file: ${entry.name}`);
                try {
                    execFileSync('/usr/bin/brctl', ['download', fullPath], { timeout: 15000, stdio: 'ignore' });
                } catch {}
                for (let i = 0; i < 40; i++) {
                    Atomics.wait(sleepBuf, 0, 0, 250);
                    try {
                        if (fs.statSync(fullPath).blocks > 0) break;
                    } catch {
                        break;
                    }
                }
            }
        }
    } catch (e) {
        console.warn('[iCloud Guard] Non-fatal startup check error:', e.message || e);
    }
})();

const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { getIncompleteReminders, getRecentCompletedReminders, addReminder, completeReminder } = require('./reminders');
const { getRecentSlackMessages } = require('./slack');
const { getRecentEmails, getTodaysCalendarEvents, upsertTaskCalendarEvent, deleteTaskCalendarEvent } = require('./google');
const { extractTodos } = require('./ai');
const { supabase, syncTaskToSupabase, getCompletedTasksFromSupabase } = require('./supabase');
const crypto = require('crypto');
const { getRecentLetterlyNotes } = require('./letterly');
const { processLetterlyNotes, getProcessedIds } = require('./letterly-router');
const { todayEastern } = require('./vault-notes');
const { CLASSROOM_CENTERS, previousClassDateEastern } = require('./training-brief');
const { processTurn90CalendarFollowups } = require('./calendar-followups');
const { runCalendarGapNudge } = require('./gap-nudger');
const { syncTrelloBoard, syncNeedsApprovalToTrello } = require('./trello-sync');
const { pollSocialResponder } = require('./social-responder');
const { pollInstagramCommentEmails } = require('./instagram-email-watcher');
const { pollTurn90InboxForApprovals } = require('./turn90-email-triage');
const { pollTurn90FollowupNudges } = require('./turn90-followup-nudger');
const { runRemioSync } = require('./remio-vault');
const { runScheduledPerfaiSweep } = require('./perfai-security');

const { execFile } = require('child_process');
const { callGeminiWithRetry } = require('./gemini-helper');
const STATE_FILE = path.join(__dirname, 'state.json');
const RERUN_OPTIMIZER_SCRIPT = '/Users/justinevans/Desktop/Assistant/scripts/apply_rerun_optimizations.js';
const SATURDAY_AUDIT_SCRIPT = '/Users/justinevans/Desktop/Assistant/scripts/saturday_ultra_stack_audit.js';
const SATURDAY_AUDIT_REPORTS_DIR = '/Users/justinevans/Desktop/Assistant/reports';
const SATURDAY_AUDIT_PAYLOAD_PATH = '/Users/justinevans/Desktop/Assistant/data/latest_saturday_audit_payload.json';

function normalizeTitle(str) {
    return (str || '')
        .replace(/\[⏱\s*\d+m\]/gi, '')
        .replace(/#\w[\w-]*/g, '')
        .replace(/!+/g, '')
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function loadState() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            data.completedTaskTitles = data.completedTaskTitles || [];
            return data;
        }
    } catch (e) {}
    return { completedTaskTitles: [] };
}

function saveState(state) {
    // letterly-router.js persists processedLetterlyNoteIds / lastLetterlySync directly to disk.
    // Merge the on-disk values so a stale in-memory state object never clobbers them.
    try {
        if (fs.existsSync(STATE_FILE)) {
            const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            const ids = new Set([
                ...((onDisk.processedLetterlyNoteIds || []).map(String)),
                ...((state.processedLetterlyNoteIds || []).map(String))
            ]);
            if (ids.size > 0) state.processedLetterlyNoteIds = Array.from(ids).slice(-2000);
            if ((onDisk.lastLetterlySync || 0) > (state.lastLetterlySync || 0)) {
                state.lastLetterlySync = onDisk.lastLetterlySync;
            }
            // todo-nudger.js owns `todoNudges`; never let a stale in-memory copy roll back its anti-spam log.
            if (onDisk.todoNudges && ((onDisk.todoNudges.lastSentAt || 0) >= ((state.todoNudges || {}).lastSentAt || 0))) {
                state.todoNudges = onDisk.todoNudges;
            }
            // gap-nudger.js / slack-hq.js own `gapNudges` (rate limits + snoozes) and write it straight to disk.
            if (onDisk.gapNudges) {
                state.gapNudges = onDisk.gapNudges;
            }
            // center-ops.js owns `centerOps` (Roll-Up ts, dispatch status, dispatched center messages).
            if (onDisk.centerOps) {
                state.centerOps = onDisk.centerOps;
            }
            // first-shift-roster.js owns `firstShiftRoster` (weekly Friday prompt dispatch) and writes it straight to disk.
            if (onDisk.firstShiftRoster) {
                state.firstShiftRoster = onDisk.firstShiftRoster;
            }
            // curriculum-print-reminder.js owns `curriculumPrintReminder` (Friday #program dedupe) and writes it straight to disk.
            if (onDisk.curriculumPrintReminder) {
                state.curriculumPrintReminder = onDisk.curriculumPrintReminder;
            }
            // pre-orientation-check.js owns `preOrientationCheck` (Tue/Wed Gate 1 & queue-check dedupe) and writes it straight to disk.
            if (onDisk.preOrientationCheck) {
                state.preOrientationCheck = onDisk.preOrientationCheck;
            }
            // recurring-staff-checkins.js owns `recurringStaffCheckins` (staged check-in periods) and writes it straight to disk.
            if (onDisk.recurringStaffCheckins) {
                state.recurringStaffCheckins = onDisk.recurringStaffCheckins;
            }
            // perfai-security.js owns its alert fingerprint / last-scan timestamp and writes them straight to disk.
            for (const key of ['perfaiLastAlertFingerprint', 'perfaiLastScanAt']) {
                if (key in onDisk) state[key] = onDisk[key];
            }
        }
    } catch (e) {}
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// Letterly verbatim 5-lane router (every 15 minutes + hourly)
// ---------------------------------------------------------------------------
let letterlySyncRunning = false;

async function runLetterlySync() {
    if (letterlySyncRunning) return;
    letterlySyncRunning = true;
    try {
        const state = loadState();
        const overlapMs = 60 * 60 * 1000;
        const floor = Date.now() - 48 * 60 * 60 * 1000;
        const since = Math.max(floor, (state.lastLetterlySync || 0) - overlapMs);
        const notes = await getRecentLetterlyNotes(since, { excludeIds: getProcessedIds() });
        if (notes.length === 0) return;
        console.log(`[Letterly Sync] Routing ${notes.length} new Letterly note(s) through verbatim 5-lane router...`);
        const summary = await processLetterlyNotes(notes);
        for (const s of summary) {
            const lanes = s.routed.map(r => r.lane).join(', ') || 'none';
            console.log(`[Letterly Sync] #${s.noteId} "${s.title}" -> ${lanes}`);
        }
    } catch (e) {
        console.error('[Letterly Sync] Error:', e.message);
    } finally {
        letterlySyncRunning = false;
    }
}

// ---------------------------------------------------------------------------
// Scheduled agent jobs (Daily Training Brief + Dual L10 briefs). These only
// generate drafts in "Needs You"; nothing outbound is ever sent automatically.
// ---------------------------------------------------------------------------
async function hasJobToday(jobType, matchPayload = null) {
    if (!supabase) return true;
    const since = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
        .from('agent_jobs')
        .select('id, created_at, output_payload')
        .eq('job_type', jobType)
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(20);
    if (error) {
        console.error(`[Scheduler] Could not check existing ${jobType} jobs:`, error.message);
        return true; // fail closed: don't spam duplicate jobs
    }
    const today = todayEastern();
    return (data || []).some(row => {
        if (todayEastern(new Date(row.created_at)) !== today) return false;
        if (!matchPayload) return true;
        return Object.entries(matchPayload).every(([k, v]) => (row.output_payload || {})[k] === v);
    });
}

const SUPERSEDABLE_BRIEF_JOB_TYPES = new Set(['training_brief', 'l10_brief', 'liturgy_brief', 'friday_admin_brief', 'friday_lscmi_brief']);

/**
 * Auto-archive older unreviewed brief drafts (needs_approval) of the same jobType (and same l10Type for
 * l10_brief) created on prior dates, so only today's brief sits in Needs You.
 */
async function supersedePriorUnreviewedBriefs(jobType, outputPayload = {}) {
    if (!supabase || !SUPERSEDABLE_BRIEF_JOB_TYPES.has(jobType)) return 0;
    const today = todayEastern();
    try {
        const { data, error } = await supabase
            .from('agent_jobs')
            .select('id, created_at, output_payload, execution_result')
            .eq('job_type', jobType)
            .eq('status', 'needs_approval')
            .order('created_at', { ascending: false })
            .limit(200);
        if (error) {
            console.error(`[Scheduler] Could not load prior ${jobType} drafts to supersede:`, error.message);
            return 0;
        }
        const stale = (data || []).filter(row => {
            const payload = row.output_payload || {};
            if (jobType === 'l10_brief' && (payload.l10Type || null) !== (outputPayload.l10Type || null)) return false;
            if (jobType === 'training_brief') {
                if ((payload.briefScope || '') !== (outputPayload.briefScope || '')) return false;
                if ((payload.center || '') !== (outputPayload.center || '')) return false;
            }
            const briefDate = typeof payload.briefDate === 'string' ? payload.briefDate : '';
            const createdDay = row.created_at ? todayEastern(new Date(row.created_at)) : '';
            return (briefDate && briefDate < today) || (createdDay && createdDay < today);
        });
        if (stale.length === 0) return 0;
        const nowIso = new Date().toISOString();
        let archived = 0;
        for (const row of stale) {
            const { error: updErr } = await supabase
                .from('agent_jobs')
                .update({
                    status: 'rejected',
                    execution_result: { ...(row.execution_result || {}), autoArchivedSuperseded: true, supersededOn: today },
                    updated_at: nowIso
                })
                .eq('id', row.id)
                .eq('status', 'needs_approval');
            if (updErr) console.error(`[Scheduler] Failed superseding ${jobType} ${row.id}:`, updErr.message);
            else archived += 1;
        }
        if (archived) console.log(`[Scheduler] Auto-archived ${archived} superseded ${jobType} draft(s) from prior dates.`);
        return archived;
    } catch (e) {
        console.error(`[Scheduler] Error superseding prior ${jobType} drafts:`, e.message);
        return 0;
    }
}

async function queueScheduledJob({ jobType, title, prompt, outputPayload = {}, dedupeKey = null }) {
    if (!supabase) return null;
    try {
        if (await hasJobToday(jobType, dedupeKey)) {
            console.log(`[Scheduler] ${jobType} already created today; skipping.`);
            return null;
        }
        await supersedePriorUnreviewedBriefs(jobType, outputPayload);
        const nowIso = new Date().toISOString();
        const row = {
            id: crypto.randomUUID(),
            agent_role: 'ceo',
            job_type: jobType,
            title,
            prompt,
            status: 'queued',
            output_markdown: '',
            output_payload: outputPayload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso
        };
        const { error } = await supabase.from('agent_jobs').insert([row]);
        if (error) {
            console.error(`[Scheduler] Failed queueing ${jobType}:`, error.message);
            return null;
        }
        console.log(`[Scheduler] Queued ${jobType}: "${title}"`);
        return row;
    } catch (e) {
        console.error(`[Scheduler] Error queueing ${jobType}:`, e.message);
        return null;
    }
}

/**
 * Daily briefs: 3 per-center Classroom Feedback reports (Charleston, Columbia, Spartanburg) covering the
 * previous class day's AM + PM classes, plus 1 Case Management HITL brief of newly recorded CM sessions.
 */
async function queueDailyTrainingBrief() {
    const targetDate = previousClassDateEastern();
    const today = todayEastern();
    const queued = [];
    for (const center of CLASSROOM_CENTERS) {
        queued.push(await queueScheduledJob({
            jobType: 'training_brief',
            title: `Classroom Feedback — ${center} (${targetDate})`,
            prompt: `Generate the ${center} classroom feedback report for ${targetDate} combining Morning (AM) and Afternoon (PM) classes.`,
            outputPayload: { briefScope: 'classroom_center', center, targetDate, newOnly: false },
            dedupeKey: { briefScope: 'classroom_center', center, targetDate },
        }));
    }
    // Auto-archives quietly (no Needs You card) when there are 0 new CM evaluations.
    queued.push(await queueScheduledJob({
        jobType: 'training_brief',
        title: `Case Management HITL Brief — ${today}`,
        prompt: 'Generate the Case Management HITL Brief for newly recorded case management sessions.',
        outputPayload: { days: 7, briefScope: 'case_management', newOnly: true },
        dedupeKey: { briefScope: 'case_management' },
    }));
    return queued;
}

/** Daily Liturgy & Meditation — generated by the local LiturgyApp (daily_liturgy.py --json). */
function queueDailyLiturgyBrief() {
    return queueScheduledJob({
        jobType: 'liturgy_brief',
        title: `Daily Liturgy & Meditation — ${todayEastern()}`,
        prompt: 'Generate today\'s Daily Liturgy & Meditation brief.',
        outputPayload: { briefDate: todayEastern() },
        dedupeKey: null
    });
}

/** Friday Admin Inbox Sweep — local Gmail scan across Justin's connected accounts. */
function queueFridayAdminBrief() {
    return queueScheduledJob({
        jobType: 'friday_admin_brief',
        title: `Friday Admin Inbox Sweep — ${todayEastern()}`,
        prompt: 'Generate the Friday Admin Inbox Sweep across connected Gmail accounts.',
        outputPayload: { briefDate: todayEastern() },
        dedupeKey: null
    });
}

/** Weekly LS/CMI Assessments & Center Director Scoring Feedback Report — Friday mornings. */
function queueFridayLscmiBrief() {
    return queueScheduledJob({
        jobType: 'friday_lscmi_brief',
        title: `Weekly LS/CMI & Center Director Scoring Report — ${todayEastern()}`,
        prompt: 'Generate the weekly report of LS/CMIs completed this week and the feedback Center Directors gave the scoring.',
        outputPayload: { briefDate: todayEastern(), days: 7 },
        dedupeKey: null
    });
}

function queueL10Brief(l10Type) {
    const label = l10Type === 'leadership' ? 'Leadership L10' : 'Program L10';
    return queueScheduledJob({
        jobType: 'l10_brief',
        title: `${label} Pre-Meeting Brief — ${todayEastern()}`,
        prompt: `Prepare the ${label} pre-meeting brief.`,
        outputPayload: { l10Type },
        dedupeKey: { l10Type }
    });
}

let completionSyncRunning = false;
let completionSyncQueued = false;

async function syncWebCompletionsToAppleReminders() {
    if (completionSyncRunning) {
        completionSyncQueued = true;
        return 0;
    }
    completionSyncRunning = true;
    try {
        const [supaCompleted, openReminders] = await Promise.all([
            getCompletedTasksFromSupabase(),
            getIncompleteReminders()
        ]);

        const webCompleted = [...supaCompleted];
        if (webCompleted.length === 0 || openReminders.length === 0) {
            return 0;
        }

        const state = loadState();
        state.completedTaskTitles = state.completedTaskTitles || [];
        let completedCount = 0;

        for (const webItem of webCompleted) {
            const targetId = webItem.appleReminderId || webItem.id;
            const normTargetTitle = normalizeTitle(webItem.title);

            if (normTargetTitle && !state.completedTaskTitles.includes(normTargetTitle)) {
                state.completedTaskTitles.push(normTargetTitle);
            }

            const matchingReminders = openReminders.filter(r =>
                (targetId && r.id === targetId) ||
                (normTargetTitle && normalizeTitle(r.title) === normTargetTitle)
            );

            for (const rem of matchingReminders) {
                const res = await completeReminder(rem.id);
                if (res && res.success) {
                    console.log(`[Two-Way Sync] Completed in Apple Reminders: "${rem.title}" (${rem.id})`);
                    completedCount++;
                }
            }
        }

        if (state.completedTaskTitles.length > 500) {
            state.completedTaskTitles = state.completedTaskTitles.slice(-500);
        }
        saveState(state);

        if (completedCount > 0) {
            const events = await getTodaysCalendarEvents().catch(() => []);
            await syncAllRemindersToCloud(events);
        }

        return completedCount;
    } catch (e) {
        console.error("[Two-Way Sync] Error syncing web completions to Apple Reminders:", e.message);
        return 0;
    } finally {
        completionSyncRunning = false;
        if (completionSyncQueued) {
            completionSyncQueued = false;
            setTimeout(() => syncWebCompletionsToAppleReminders(), 200);
        }
    }
}

async function syncAppleCompletionsToSupabase() {
    if (!supabase) return 0;
    try {
        const [completedReminders, { data: pendingTasks, error }] = await Promise.all([
            getRecentCompletedReminders(),
            supabase.from('tasks').select('id, title, apple_reminder_id, created_at').eq('status', 'pending').limit(500)
        ]);
        if (error || !Array.isArray(pendingTasks) || pendingTasks.length === 0 || completedReminders.length === 0) {
            return 0;
        }

        const completedById = new Map(completedReminders.map(r => [r.id, r]));
        const completedByTitle = new Map();
        for (const r of completedReminders) {
            const norm = normalizeTitle(r.title);
            if (!norm) continue;
            const prev = completedByTitle.get(norm);
            const rTime = r.completionDate ? new Date(r.completionDate).getTime() : 0;
            const pTime = prev?.completionDate ? new Date(prev.completionDate).getTime() : 0;
            if (!prev || rTime > pTime) completedByTitle.set(norm, r);
        }

        let updatedCount = 0;
        const nowIso = new Date().toISOString();
        for (const task of pendingTasks) {
            let matched = false;
            if (task.apple_reminder_id && completedById.has(task.apple_reminder_id)) {
                matched = true;
            } else if (!task.apple_reminder_id) {
                const rem = completedByTitle.get(normalizeTitle(task.title));
                const compMs = rem?.completionDate ? new Date(rem.completionDate).getTime() : 0;
                const taskMs = task.created_at ? new Date(task.created_at).getTime() : 0;
                if (rem && compMs > taskMs) matched = true;
            }
            if (!matched) continue;

            const { error: updErr } = await supabase
                .from('tasks')
                .update({ status: 'completed', updated_at: nowIso })
                .eq('id', task.id)
                .eq('status', 'pending');
            if (!updErr) {
                updatedCount++;
                console.log(`[Apple -> Web Sync] Marked completed in Supabase: "${task.title}"`);
            }
        }
        return updatedCount;
    } catch (e) {
        console.error("[Apple -> Web Sync] Error:", e.message);
        return 0;
    }
}

async function runHourlySync() {
    console.log(`[${new Date().toLocaleString()}] Starting Hourly Sync (Emails, Slack/Huddles)...`);
    // Non-blocking, idempotent Rerun optimizer (no-op once state.applied === true).
    try {
        if (fs.existsSync(RERUN_OPTIMIZER_SCRIPT)) {
            execFile('node', [RERUN_OPTIMIZER_SCRIPT, '--if-pending'], { timeout: 25000 }, () => {});
        }
    } catch (e) {
        console.error('[Rerun Optimizer] Failed to spawn:', e.message || e);
    }
    await syncWebCompletionsToAppleReminders();
    const state = loadState();
    state.completedTaskTitles = state.completedTaskTitles || [];
    
    try {
        const [slack, emails, events, incompleteTodos, completedTodos] = await Promise.all([
            getRecentSlackMessages(state.lastSlackSync),
            getRecentEmails(state.lastEmailSync),
            getTodaysCalendarEvents(),
            getIncompleteReminders(),
            getRecentCompletedReminders()
        ]);

        // Permanently record all completed reminder titles into persistent state
        for (const comp of completedTodos) {
            const norm = normalizeTitle(comp.title);
            if (norm && !state.completedTaskTitles.includes(norm)) {
                state.completedTaskTitles.push(norm);
            }
        }
        if (state.completedTaskTitles.length > 500) {
            state.completedTaskTitles = state.completedTaskTitles.slice(-500);
        }
        saveState(state);

        if (slack.length > 0 || emails.length > 0) {
            console.log(`New inputs found (Slack: ${slack.length}, Emails: ${emails.length}). Active Apple Reminders: ${incompleteTodos.length}, Completed: ${completedTodos.length}.`);
            
            console.log("Extracting todos via Gemini (no project assignments, no calendar todos)...");
            const combinedCompleted = [
                ...completedTodos,
                ...state.completedTaskTitles.map(t => ({ title: t, listName: '' }))
            ];

            const aiExtractedItems = await extractTodos({
                slackMessages: slack,
                emails: emails,
                existingTodos: incompleteTodos,
                completedTodos: combinedCompleted,
                letterlyNotes: []
            });
            
            if (aiExtractedItems.length > 0) {
                console.log(`AI extracted ${aiExtractedItems.length} candidate items. Validating deduplication before adding...`);

                // Sets for O(1) deduplication matching
                const activeTitlesSet = new Set(incompleteTodos.map(t => normalizeTitle(t.title)));
                const completedTitlesSet = new Set([
                    ...completedTodos.map(t => normalizeTitle(t.title)),
                    ...state.completedTaskTitles
                ]);
                const calendarEventSummaries = new Set(events.map(ev => normalizeTitle(ev.summary)));

                for (const item of aiExtractedItems) {
                    const normTitle = normalizeTitle(item.title);
                    if (!normTitle) continue;

                    // 1. Skip if already completed
                    if (completedTitlesSet.has(normTitle)) {
                        console.log(`[Deduplication] Task "${item.title}" was already completed previously. Skipping.`);
                        continue;
                    }

                    // 2. Skip if already an active reminder
                    if (activeTitlesSet.has(normTitle)) {
                        console.log(`[Deduplication] Task "${item.title}" is already an active reminder. Skipping.`);
                        continue;
                    }

                    // 3. Skip if this is a calendar meeting/appointment
                    const lowerTitle = (item.title || '').toLowerCase();
                    if (lowerTitle.startsWith('meeting with') ||
                        lowerTitle.startsWith('meeting:') ||
                        calendarEventSummaries.has(normTitle) ||
                        events.some(ev => normalizeTitle(ev.summary).includes(normTitle) || normTitle.includes(normalizeTitle(ev.summary)))) {
                        console.log(`[Deduplication] Item "${item.title}" is a calendar meeting/event. Skipping.`);
                        continue;
                    }

                    const targetList = 'General';
                    const priority = 'none';

                    // Clean title without hashtags, project names, time brackets, or exclamation points
                    const cleanTitle = (item.title || '')
                        .replace(/!+/g, '')
                        .replace(/#\w[\w-]*/g, '')
                        .replace(/\[⏱\s*\d+m\]/g, '')
                        .trim();

                    // Clean notes: brief context only, NO hashtags, NO time estimates, NO subtasks, NO exclamation points
                    let cleanNotes = (item.description || '')
                        .replace(/!+/g, '.')
                        .replace(/#\w[\w-]*/g, '')
                        .replace(/\[⏱\s*\d+m\]/g, '')
                        .trim();
                    cleanNotes = cleanNotes
                        .split('\n')
                        .filter(line => !line.trim().startsWith('- [ ]') && !line.trim().startsWith('- [x]'))
                        .join('\n')
                        .trim();

                    const isFromSlack = String(item.source || '').toLowerCase().includes('slack');
                    item.title = cleanTitle;
                    item.listName = isFromSlack ? 'area:slack' : targetList;
                    item.projectId = null;
                    item.tags = [];
                    item.description = cleanNotes;
                    item.estimatedMinutes = null;
                    item.subtasks = [];
                    item.priority = priority;
                    // Create the Supabase row BEFORE the Apple Reminder exists, so the next
                    // getIncompleteReminders() poll links onto this row instead of inserting a duplicate.
                    await syncTaskToSupabase(item);

                    const ok = await addReminder(targetList, cleanTitle, cleanNotes, priority);
                    if (!ok) {
                        console.error(`Failed to push reminder to list (${targetList}):`, cleanTitle);
                    } else {
                        console.log(`Added to [${targetList}]: ${cleanTitle}`);
                        activeTitlesSet.add(normTitle);
                    }
                }
            }
            
            if (slack.length > 0) {
                state.lastSlackSync = Math.max(...slack.map(s => s.timestamp));
            }
            if (emails.length > 0) {
                if (typeof state.lastEmailSync !== 'object' || state.lastEmailSync === null) {
                    state.lastEmailSync = {};
                }
                for (const e of emails) {
                    if (e.account) {
                        state.lastEmailSync[e.account] = Math.max(state.lastEmailSync[e.account] || 0, e.timestamp);
                    }
                }
            }
            saveState(state);
        } else {
            console.log("No new Slack messages or emails since last hourly check.");
        }

        // Route any new Letterly voice notes (verbatim 5-lane router)
        await runLetterlySync();

        // Sync open Apple Reminders + Calendar timeline feed to Render webapp & cloud
        await syncTwoWayCalendarWithSupabase(events);
        await syncAllRemindersToCloud(events);

        // Turn90 center events + staff out-of-office follow-ups -> Needs You Slack cards
        try {
            const followups = await processTurn90CalendarFollowups(state);
            console.log(`[Turn90 Calendar] Follow-ups: checked ${followups.checked}, candidates ${followups.candidates}, staged ${followups.staged}.`);
            saveState(state);
        } catch (e) {
            console.error('[Turn90 Calendar] Follow-up error:', e.message || e);
        }

        console.log(`[${new Date().toLocaleString()}] Hourly Sync cycle completed.`);
    } catch (e) {
        console.error("Hourly Sync Error:", e);
    }
}

async function syncTwoWayCalendarWithSupabase(events = []) {
    if (!supabase) return;
    try {
        const state = loadState();
        state.calendarTaskMap = state.calendarTaskMap || {};
        let stateChanged = false;

        const { data: allTasks, error } = await supabase
            .from('tasks')
            .select('id, title, description, status, due_date, estimated_minutes');
        if (error || !Array.isArray(allTasks)) return;

        const taskById = new Map(allTasks.map(t => [String(t.id), t]));

        // 1. Google Calendar -> App: if a linked event was moved/resized in Google Calendar, update Supabase
        for (const ev of (events || [])) {
            if (!ev.plannerTaskId || !ev.start) continue;
            const taskId = String(ev.plannerTaskId);
            const task = taskById.get(taskId);
            const entry = state.calendarTaskMap[taskId];
            if (!task || task.status === 'completed' || !entry) continue;

            const calStartMs = new Date(ev.start).getTime();
            const entryStartMs = entry.dueDate ? new Date(entry.dueDate).getTime() : 0;
            const calDuration = ev.durationMinutes || 15;

            if (Math.abs(calStartMs - entryStartMs) >= 60000 || calDuration !== (entry.estimatedMinutes || 15)) {
                const nextDueIso = new Date(ev.start).toISOString();
                const { error: upErr } = await supabase
                    .from('tasks')
                    .update({
                        due_date: nextDueIso,
                        estimated_minutes: calDuration,
                        updated_at: new Date().toISOString()
                    })
                    .eq('id', task.id);

                if (!upErr) {
                    task.due_date = nextDueIso;
                    task.estimated_minutes = calDuration;
                    state.calendarTaskMap[taskId] = {
                        ...entry,
                        dueDate: nextDueIso,
                        estimatedMinutes: calDuration
                    };
                    stateChanged = true;
                    console.log(`[Calendar -> App] Updated "${task.title}" to ${nextDueIso} (${calDuration}m)`);
                }
            }
        }

        // 2. App -> Google Calendar (justin@turnninety.com): create/update events for scheduled pending tasks
        for (const task of allTasks) {
            if (task.status !== 'pending' || !task.due_date) continue;
            const taskId = String(task.id);
            const entry = state.calendarTaskMap[taskId];
            const estMins = Math.max(5, Number(task.estimated_minutes) || 15);
            const taskDueMs = new Date(task.due_date).getTime();
            const entryDueMs = entry?.dueDate ? new Date(entry.dueDate).getTime() : 0;

            const needsSync =
                !entry ||
                !entry.eventId ||
                Math.abs(taskDueMs - entryDueMs) >= 60000 ||
                estMins !== (entry.estimatedMinutes || 15) ||
                task.title !== entry.title;

            if (needsSync) {
                const res = await upsertTaskCalendarEvent(task, entry?.eventId || null);
                if (res.ok && res.eventId) {
                    state.calendarTaskMap[taskId] = {
                        eventId: res.eventId,
                        dueDate: new Date(task.due_date).toISOString(),
                        estimatedMinutes: estMins,
                        title: task.title
                    };
                    stateChanged = true;
                    console.log(`[App -> Calendar] Synced "${task.title}" to justin@turnninety.com`);
                } else if (res.needsReauth) {
                    if (!state.calendarReauthWarned) {
                        console.log('[Calendar Sync] justin@turnninety.com needs calendar.events write scope. Run auth-calendar-write.js.');
                        state.calendarReauthWarned = true;
                        stateChanged = true;
                    }
                    break;
                }
            }
        }

        // 3. Delete calendar events for tasks that were unscheduled, completed, or deleted
        for (const [taskId, entry] of Object.entries(state.calendarTaskMap)) {
            const task = taskById.get(taskId);
            if (!task || task.status === 'completed' || !task.due_date) {
                if (entry?.eventId) {
                    const delRes = await deleteTaskCalendarEvent(entry.eventId);
                    if (delRes.ok) {
                        console.log(`[App -> Calendar] Removed event for "${entry.title || taskId}"`);
                    }
                }
                delete state.calendarTaskMap[taskId];
                stateChanged = true;
            }
        }

        if (stateChanged) {
            saveState(state);
        }
    } catch (e) {
        console.error("[Two-Way Calendar Sync] Error:", e.message);
    }
}

// Single-flight: the startup setTimeout and the every-minute cron must never overlap. A call that
// arrives mid-run is coalesced into exactly one follow-up run.
let fastSyncRunning = false;
let fastSyncQueued = false;

async function runFastReminderSync() {
    if (fastSyncRunning) {
        fastSyncQueued = true;
        return;
    }
    fastSyncRunning = true;
    try {
        await runFastReminderSyncOnce();
    } finally {
        fastSyncRunning = false;
        if (fastSyncQueued) {
            fastSyncQueued = false;
            setTimeout(() => runFastReminderSync(), 0);
        }
    }
}

async function runFastReminderSyncOnce() {
    try {
        await syncWebCompletionsToAppleReminders();
        await syncAppleCompletionsToSupabase();
        const reminders = await getIncompleteReminders();
        const events = await getTodaysCalendarEvents().catch(() => []);
        await syncTwoWayCalendarWithSupabase(events);
        await syncAllRemindersToCloud(events, reminders);
    } catch (e) {
        console.error("[Fast Sync] Error:", e.message);
    }
    try {
        await syncTrelloBoard({ includeApprovals: false });
    } catch (e) {
        console.error("[Trello Sync] Error:", e.message || e);
    }
    // Justin's 1-tap approvals: needs_approval jobs → Trello "Needs Approval (1-Tap)"; cards moved to
    // "Approved / Send" (or Done) are approved + executed, archived cards are rejected, comments revise drafts.
    try {
        await syncNeedsApprovalToTrello({ executeInline: true });
    } catch (e) {
        console.error("[Trello Approvals] Error:", e.message || e);
    }
}

/**
 * Turn90 Combined Issues Roll-Up → #justin-hq ONLY (never straight to staff channels). Posts once per report date
 * as soon as today's supervision report exists and stages a 1-tap `report_dispatch` card (Trello Needs Approval).
 * #t90-master-ops + the 5 center channels get their flags + center-scoped classroom evals only when Justin approves
 * that card or taps "🚀 Dispatch Today's Flags to 5 Center Channels". Classroom/Program Eval briefs themselves
 * keep flowing to #justin-hq through slack-hq.js (brief job types).
 */
async function runCenterOpsRollup() {
    try {
        const { postCenterOpsRollup } = require('./slack-hq');
        const res = await postCenterOpsRollup({ onlyIfRecent: true, autoDispatch: false });
        if (res && res.rollupPosted) console.log(`[Center Ops] Posted Combined Roll-Up for ${res.reportDate} to #justin-hq.`);
        if (res?.approvalResult?.staged) console.log(`[Center Ops] Staged ${res.reportDate} staff dispatch for 1-tap approval (${res.approvalResult.jobId}).`);
        if (res?.dispatchResult?.posted?.length) {
            console.log(`[Center Ops] Auto-dispatched ${res.reportDate} flags to ${res.dispatchResult.posted.join(', ')}.`);
        }
        return res;
    } catch (e) {
        console.error("[Center Ops] Roll-Up error:", e.data?.error || e.message || e);
        return { skipped: true, reason: 'error', error: e.message || String(e) };
    }
}

// In-process mutex: runFastReminderSync(), runHourlySync() and syncWebCompletionsToAppleReminders()
// all call this; runs are chained so they never execute concurrently.
let cloudReminderSyncQueue = Promise.resolve();

function syncAllRemindersToCloud(events = [], incomingReminders = null) {
    const run = cloudReminderSyncQueue.then(() => syncAllRemindersToCloudUnlocked(events, incomingReminders));
    cloudReminderSyncQueue = run.catch(() => null);
    return run;
}

async function fetchAllTaskRowsForReminderSync() {
    const PAGE = 1000;
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
            .from('tasks')
            .select('id, apple_reminder_id, title, status')
            .order('id', { ascending: true })
            .range(from, from + PAGE - 1);
        if (error) return { data: null, error };
        rows.push(...(data || []));
        if (!data || data.length < PAGE) break;
    }
    return { data: rows, error: null };
}

async function syncAllRemindersToCloudUnlocked(events = [], incomingReminders = null) {
    try {
        const reminders = incomingReminders || await getIncompleteReminders();

        // 0. Sync any new incomplete Apple Reminders to Supabase & backfill missing apple_reminder_id
        if (supabase && reminders.length > 0) {
            try {
                // Paginated so existingIds covers EVERY row (pending + completed), not just the first 1000.
                const { data: existingRows, error: fetchErr } = await fetchAllTaskRowsForReminderSync();
                if (!fetchErr && Array.isArray(existingRows)) {
                    // apple_reminder_ids across ALL statuses: a reminder whose row was completed on the web
                    // must never be re-inserted as a fresh pending row.
                    const existingIds = new Set(existingRows.map(r => r.apple_reminder_id).filter(Boolean));
                    const existingTitles = new Set(existingRows.map(r => normalizeTitle(r.title)).filter(Boolean));
                    const existingPendingNormTitles = new Set(
                        existingRows.filter(r => r.status === 'pending').map(r => normalizeTitle(r.title)).filter(Boolean)
                    );
                    const seenReminderIdsThisPass = new Set();
                    const pendingByNormTitle = new Map();
                    for (const row of existingRows) {
                        if (row.status === 'pending' && !row.apple_reminder_id) {
                            const norm = normalizeTitle(row.title);
                            if (norm && !pendingByNormTitle.has(norm)) pendingByNormTitle.set(norm, row);
                        }
                    }
                    let insertedCount = 0;

                    for (const r of reminders) {
                        if ((r.description || '').includes('[Calendar Event]')) continue;
                        if (!r.id || seenReminderIdsThisPass.has(r.id)) continue;
                        seenReminderIdsThisPass.add(r.id);
                        const cleanTitle = (r.title || '')
                            .replace(/!+/g, '')
                            .replace(/#\w[\w-]*/g, '')
                            .replace(/\[⏱\s*\d+m\]/g, '')
                            .trim() || r.title;
                        const norm = normalizeTitle(cleanTitle);
                        if (existingIds.has(r.id)) continue;
                        // Duplicate incomplete reminders inside Apple Reminders (same normalized title) only
                        // ever map to one Supabase row: link the first onto an unlinked pending row, skip the rest.
                        if (norm && (existingPendingNormTitles.has(norm) || existingTitles.has(norm))) {
                            const pendingRow = pendingByNormTitle.get(norm);
                            if (pendingRow) {
                                await supabase
                                    .from('tasks')
                                    .update({ apple_reminder_id: r.id })
                                    .eq('id', pendingRow.id)
                                    .is('apple_reminder_id', null);
                                pendingByNormTitle.delete(norm);
                                existingIds.add(r.id);
                            }
                            continue;
                        }

                        const saved = await syncTaskToSupabase({
                            id: r.id,
                            title: cleanTitle,
                            description: r.description || '',
                            listName: 'General',
                            status: 'pending',
                            dueDate: r.dueDate || null,
                            source: 'apple-reminders',
                            projectId: null
                        }, r.id);

                        if (saved && saved.id) {
                            insertedCount++;
                            existingIds.add(r.id);
                            if (norm) {
                                existingTitles.add(norm);
                                existingPendingNormTitles.add(norm);
                            }
                        }
                    }
                    if (insertedCount > 0) {
                        console.log(`[Supabase Sync] Synced ${insertedCount} new Apple Reminder(s) to Supabase.`);
                    }
                }
            } catch (supaErr) {
                console.error("[Supabase Sync] Error syncing Apple Reminders:", supaErr.message);
            }
        }

        // 1. Direct push to local webapp if running
        try {
            fetch('http://localhost:3000/api/sync/reminders', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reminders, events })
            }).catch(() => null);
        } catch (e) {}

        // 3. Fallback files + debounced git commit
        try {
            const fallbackPath = path.join(__dirname, '../render-webapp/src/lib/fallback-todos.json');
            const calendarFallbackPath = path.join(__dirname, '../render-webapp/src/lib/fallback-calendar.json');

            const fallbackPayload = reminders
                .filter(r => !(r.description || '').includes('[Calendar Event]'))
                .map(r => ({
                    title: r.title,
                    notes: r.description || '',
                    listName: 'General',
                    priority: r.priority || 'medium',
                    dueDate: r.dueDate || null,
                    appleReminderId: r.id
                }));

            const calendarPayload = (events || [])
                .filter(ev => ev && ev.summary && ev.start && !ev.isAllDay && !ev.plannerTaskId)
                .map(ev => ({
                    id: ev.id,
                    title: ev.summary,
                    start: ev.start,
                    end: ev.end,
                    durationMinutes: ev.durationMinutes || 30,
                    location: ev.location || '',
                    calendarName: ev.calendarName || 'Calendar'
                }));

            const nextTodosJson = JSON.stringify(fallbackPayload, null, 2);
            const prevTodosJson = fs.existsSync(fallbackPath) ? fs.readFileSync(fallbackPath, 'utf8') : '';

            const nextCalJson = JSON.stringify(calendarPayload, null, 2);
            const prevCalJson = fs.existsSync(calendarFallbackPath) ? fs.readFileSync(calendarFallbackPath, 'utf8') : '';

            if (nextTodosJson !== prevTodosJson || nextCalJson !== prevCalJson) {
                fs.writeFileSync(fallbackPath, nextTodosJson);
                fs.writeFileSync(calendarFallbackPath, nextCalJson);
                console.log('[Sync] Updated local fallback-todos.json / fallback-calendar.json (auto-git push disabled).');
            }
        } catch (e) {
            // non-fatal
        }
    } catch (e) {
        console.error("Error syncing reminders to cloud:", e.message);
    }
}

// Run fast sync every 1 minute so new reminders and web completions sync immediately
cron.schedule('* * * * *', () => runFastReminderSync());

// Check everything once an hour at the top of every hour
cron.schedule('0 * * * *', () => runHourlySync());

// Letterly verbatim router every 15 minutes (skips :00, which runHourlySync already covers)
cron.schedule('15,30,45 * * * *', () => runLetterlySync());

// Daily Classroom & CM Training Brief — weekdays 7:30 AM Eastern
cron.schedule('30 7 * * 1-5', () => queueDailyTrainingBrief(), { timezone: 'America/New_York' });

// Daily Liturgy & Meditation — every morning 7:00 AM Eastern
cron.schedule('0 7 * * *', () => queueDailyLiturgyBrief(), { timezone: 'America/New_York' });

// Friday Admin Inbox Sweep — Fridays 1:00 PM Eastern
cron.schedule('0 13 * * 5', () => queueFridayAdminBrief(), { timezone: 'America/New_York' });

// Weekly LS/CMI & Center Director Scoring Feedback Report — Fridays 8:00 AM Eastern
cron.schedule('0 8 * * 5', () => queueFridayLscmiBrief(), { timezone: 'America/New_York' });

// Turn90 Combined Issues Roll-Up — weekdays every 30 min 7:15–11:45 AM Eastern until today's supervision
// report exists (posts once per report date; #justin-hq only — staff channels only on Justin's Dispatch tap).
cron.schedule('15,45 7-11 * * 1-5', () => runCenterOpsRollup(), { timezone: 'America/New_York' });

// Program L10 Brief — Tuesdays 12:15 PM Eastern
cron.schedule('15 12 * * 2', () => queueL10Brief('program'), { timezone: 'America/New_York' });

// Leadership L10 Brief — Wednesdays 11:00 AM Eastern (1 hr before 12:00–13:30 Leadership L10)
cron.schedule('0 11 * * 3', () => queueL10Brief('leadership'), { timezone: 'America/New_York' });

// Calendar gap nudges — every 20 min, Mon–Fri 8:30 AM–5:30 PM Eastern (window, 2/day cap and 2.5h spacing
// enforced in gap-nudger.js). Posts ONE calm card to #justin-hq when there's a >= 20 min free pocket.
cron.schedule('*/20 8-17 * * 1-5', async () => {
    try {
        await runCalendarGapNudge();
    } catch (e) {
        console.error("[Gap Nudger] Error:", e.message || e);
    }
}, { timezone: 'America/New_York' });

// 843 FC social responder (Bluesky + Instagram) — every 4 minutes. Single-flight guard lives in social-responder.js;
// the first poll of each source seeds history without replying.
async function runSocialResponderPoll() {
    try {
        await pollSocialResponder();
    } catch (e) {
        console.error("[Social Responder] Poll error:", e.message || e);
    }
}
cron.schedule('*/4 * * * *', () => runSocialResponderPoll());
setTimeout(() => {
    runSocialResponderPoll();
}, 20_000);

// 843 FC Instagram comment email watcher (Option A, zero Facebook) — every 5 minutes across connected Gmail + optional IMAP.
async function runInstagramEmailWatcher() {
    try {
        const res = await pollInstagramCommentEmails();
        if (res && !res.skipped && (res.staged > 0 || (res.errors && res.errors.length > 0))) {
            console.log(`[IG Email Watcher] Staged ${res.staged || 0} Trello comment card(s)${res.errors?.length ? `, errors: ${res.errors.join(' | ')}` : ''}`);
        }
    } catch (e) {
        console.error("[IG Email Watcher] Poll error:", e.message || e);
    }
}
cron.schedule('2-59/5 * * * *', () => runInstagramEmailWatcher());
setTimeout(() => {
    runInstagramEmailWatcher();
}, 25_000);

// Turn90 inbox (justin@turnninety.com ONLY) → Gemini triage → Reply-All draft staged on Trello "Needs Approval (1-Tap)".
// Never auto-sends; single-flight guard lives in turn90-email-triage.js.
async function runTurn90EmailTriage() {
    try {
        const res = await pollTurn90InboxForApprovals();
        if (res && (res.staged || res.updated)) {
            console.log(`[Turn90 Email Triage] Staged ${res.staged || 0} new / updated ${res.updated || 0} Reply-All draft(s) for 1-Tap approval.`);
        }
    } catch (e) {
        console.error("[Turn90 Email Triage] Poll error:", e.message || e);
    }
}
cron.schedule('*/5 * * * *', () => runTurn90EmailTriage());
setTimeout(() => runTurn90EmailTriage(), 15_000);

// NudgeForMe — Turn90 sent mail (justin@turnninety.com ONLY) with no reply after 3–14 days → follow-up draft
// staged on Trello "Needs Approval (1-Tap)". Never auto-sends; single-flight guard lives in turn90-followup-nudger.js.
async function runTurn90FollowupNudger() {
    try {
        const res = await pollTurn90FollowupNudges();
        if (res && res.staged) {
            console.log(`[Turn90 NudgeForMe] Staged ${res.staged} follow-up draft(s) for 1-Tap approval.`);
        }
    } catch (e) {
        console.error("[Turn90 NudgeForMe] Poll error:", e.message || e);
    }
}
cron.schedule('40 8,13 * * 1-5', () => runTurn90FollowupNudger(), { timezone: 'America/New_York' });

// Remio local vault (node:sqlite FTS5) — incremental folder index + Slack huddle canvases/transcripts every 15 min.
// Single-flight guard lives in remio-vault.js.
async function runRemioVaultSync() {
    try {
        const res = await runRemioSync();
        const f = res?.files || {};
        const h = res?.huddles || {};
        if (f.indexed || f.pruned || h.indexed || f.error || h.error) {
            console.log(
                `[Remio Vault] Files: ${f.indexed || 0} indexed / ${f.pruned || 0} pruned${f.error ? ` (error: ${f.error})` : ''} · ` +
                `Huddles: ${h.indexed || 0} indexed${h.error ? ` (error: ${h.error})` : ''} · ${Math.round((res?.durationMs || 0) / 1000)}s`
            );
        }
    } catch (e) {
        console.error("[Remio Vault] Sync error:", e.message || e);
    }
}
cron.schedule('7,22,37,52 * * * *', () => runRemioVaultSync());
setTimeout(() => runRemioVaultSync(), 25_000);

// PerfAI Security — daily defensive sweep (Turn90 cross-center BOLA probes on 127.0.0.1:3000, Supabase RLS / anon-key
// isolation, 843FC PocketBase isolation, unguarded route audit, git-tracked secrets & SSN guard). Stages ONE Trello
// "Needs Approval (1-Tap)" card only when the CRITICAL/HIGH fingerprint changes. Single-flight guard lives in perfai-security.js.
async function runPerfaiSecuritySweep() {
    try {
        const res = await runScheduledPerfaiSweep();
        if (res && res.skipped) console.log(`[PerfAI Security] Sweep skipped (${res.reason}).`);
        return res;
    } catch (e) {
        console.error("[PerfAI Security] Sweep error:", e.message || e);
        return null;
    }
}
cron.schedule('45 6 * * *', () => runPerfaiSecuritySweep(), { timezone: 'America/New_York' });

// First Shift Friday Roster & SkillCat seat-saving sync (first-shift-roster.js). Lazy-required so a failure there
// never blocks daemon boot. SkillCat work is serialized inside the module (exits always before enrollments).
function firstShiftRoster() {
    return require('./first-shift-roster');
}

async function runFirstShiftRosterPrep() {
    try {
        const fsr = firstShiftRoster();
        await fsr.refreshRosterCacheAsync({ scrapeApricotFirst: true }).catch((e) => console.error("[FS Roster] Apricot pre-refresh failed:", e.message || e));
        await require('./program-exit-alerts').checkAndAlertProgramExits({ refreshFirst: true }).catch((e) => console.warn('[Program Exits] Friday check failed:', e.message || e));
        if (fsr.queueLength()) await fsr.drainSkillcatQueue({ quiet: true });
    } catch (e) {
        console.error("[FS Roster] Friday prep error:", e.message || e);
    }
}

async function runFirstShiftRosterPrompts() {
    try {
        const results = await firstShiftRoster().postAllFridayRosterPrompts({ force: false });
        console.log(`[FS Roster] Friday prompts: ${results.map((r) => `${r.center}=${r.error ? 'error' : r.skipped ? 'skipped' : 'posted'}`).join(', ')}`);
    } catch (e) {
        console.error("[FS Roster] Friday prompt error:", e.message || e);
    }
}

async function runFirstShiftSkillcatDrain() {
    try {
        const fsr = firstShiftRoster();
        if (fsr.queueLength()) await fsr.drainSkillcatQueue({ quiet: true });
    } catch (e) {
        console.error("[FS Roster] SkillCat queue drain error:", e.message || e);
    }
}

// First Shift Monday Points & Pay Sign-Off (monday-pay-signoff.js). Lazy-required so a failure there never blocks boot.
function mondayPaySignoff() {
    return require('./monday-pay-signoff');
}

async function runMondayPaySignoffPrompts() {
    try {
        const mod = mondayPaySignoff();
        const results = await mod.postAllCenterCards({ force: false });
        console.log(`[FS Pay Sign-Off] Monday cards: ${results.map((r) => `${r.center}=${r.error ? 'error' : r.skipped ? 'skipped' : 'posted'}`).join(', ')}`);
        try {
            const staged = await mod.stageProgramPayReviewReport({});
            if (staged?.staged) {
                console.log(`[FS Pay Sign-Off] #program pay review staged (${staged.jobId})`);
                require('./trello-sync').syncNeedsApprovalToTrello({ executeInline: false }).catch(() => {});
            } else {
                console.log(`[FS Pay Sign-Off] #program pay review skipped (${staged?.reason || 'unknown'})`);
            }
        } catch (se) {
            console.error("[FS Pay Sign-Off] #program pay review stage error:", se.message || se);
        }
        return results;
    } catch (e) {
        console.error("[FS Pay Sign-Off] Monday card error:", e.message || e);
        return [];
    }
}

async function runMondayPaySignoffReminders() {
    try {
        const res = await mondayPaySignoff().remindUnsignedCenters({});
        console.log(`[FS Pay Sign-Off] Reminders (${res.weekMonday}): ${res.results.map((r) => `${r.center}=${r.status}`).join(', ')}`);
        return res;
    } catch (e) {
        console.error("[FS Pay Sign-Off] Reminder error:", e.message || e);
        return null;
    }
}

function curriculumPrintReminder() {
    return require('./curriculum-print-reminder');
}

async function runFridayCurriculumPrintReminder() {
    try {
        const res = await curriculumPrintReminder().postFridayCurriculumPrintReminder({ force: false });
        const mod = res.module ? `Module ${res.module.num}: ${res.module.title}` : 'unknown module';
        console.log(`[Curriculum Print] ${res.skipped ? `Skipped (${res.reason})` : 'Posted'} — ${res.friday} → ${mod}`);
    } catch (e) {
        console.error("[Curriculum Print] Friday reminder error:", e.message || e);
    }
}

async function runPreOrientationCheck(mode) {
    try {
        const res = await require('./pre-orientation-check').runPreOrientationCheck({ mode, force: false });
        if (res.skipped) console.log(`[Pre-Orientation] ${mode}: skipped (${res.reason})`);
        else {
            console.log(
                `[Pre-Orientation] ${mode}: #justin-hq preview ${res.posted.length ? 'posted' : 'not posted'} · ` +
                    `staff dispatch ${res.staged?.staged ? `staged for 1-tap approval (${res.staged.jobId})` : res.staged?.reason || 'not staged'}` +
                    (res.errors.length ? ` · errors: ${res.errors.join('; ')}` : '')
            );
        }
    } catch (e) {
        console.error(`[Pre-Orientation] ${mode} check error:`, e.message || e);
    }
}

// Tuesdays 4:00 PM ET + Wednesdays 7:30 AM ET — Pre-Orientation Gate 1 (9/9) & Waitlist Queue-Order check (3 FS centers + statewide).
cron.schedule('0 16 * * 2', () => runPreOrientationCheck('tuesday_eve'), { timezone: 'America/New_York' });
cron.schedule('30 7 * * 3', () => runPreOrientationCheck('wednesday_am'), { timezone: 'America/New_York' });

async function runScheduledScorecardAutofill() {
    try {
        const res = await require('./scorecard-autofill').runScorecardAutofill({ mode: 'scheduled' });
        const summary = (res.sheets || []).map((sh) => `${sh.label}: ${sh.status}${sh.writes?.length ? ` (${sh.writes.length} write(s))` : ''}`).join(' · ');
        console.log(`[Scorecard Autofill] ${res.weeks.map((w) => w.weekMonday).join(', ')} → ${summary}${res.warnings?.length ? ` · warnings: ${res.warnings.join('; ')}` : ''}`);
    } catch (e) {
        console.error("[Scorecard Autofill] Scheduled run error:", e.message || e);
    }
}

// EOS L10 scorecard auto-fill (prior completed week — tab "Q3 2026"):
// Mon 8:25 AM ET (ahead of Tue Program L10) · Tue 8:25 AM ET (ahead of Wed Leadership L10) · Thu 8:25 AM ET (ahead of Fri Center Director Meeting).
cron.schedule('25 8 * * 1,2,4', () => runScheduledScorecardAutofill(), { timezone: 'America/New_York' });

// Fridays 3:00 PM ET — post weekly First Shift curriculum module printing reminder to #program (Modules 1-6, 8, 9).
cron.schedule('0 15 * * 5', () => runFridayCurriculumPrintReminder(), { timezone: 'America/New_York' });
// Fridays 3:45 PM ET — refresh Apricot Report #486 + roster cache and drain any queued SkillCat actions.
cron.schedule('45 15 * * 5', () => runFirstShiftRosterPrep(), { timezone: 'America/New_York' });
// Fridays 4:00 PM ET — post the Friday Roster & SkillCat Sync card to the 3 First Shift #t90-*-ops channels.
cron.schedule('0 16 * * 5', () => runFirstShiftRosterPrompts(), { timezone: 'America/New_York' });
// Mondays 8:00 AM ET — post prior-week Points & Pay Sign-Off cards to the 3 First Shift #t90-*-ops channels.
cron.schedule('0 8 * * 1', () => runMondayPaySignoffPrompts(), { timezone: 'America/New_York' });
// Mondays 11:30 AM ET — gentle in-thread reminder for any First Shift center that has not signed off yet.
cron.schedule('30 11 * * 1', () => runMondayPaySignoffReminders(), { timezone: 'America/New_York' });
// Weekdays every 30 min 8:25 AM–6:55 PM ET — silently retry queued SkillCat actions (in case SSO was refreshed).
cron.schedule('25,55 8-18 * * 1-5', () => runFirstShiftSkillcatDrain(), { timezone: 'America/New_York' });
// Warm the roster lookup cache 30s after startup so modals open instantly.
setTimeout(() => {
    try {
        firstShiftRoster().refreshRosterCacheAsync().catch((e) => console.warn("[FS Roster] Cache warm-up failed:", e.message || e));
    } catch (e) {
        console.warn("[FS Roster] Cache warm-up failed:", e.message || e);
    }
}, 30_000);

async function runCrowdedDonationPoll() {
    try {
        const res = await require('./crowded-donations').pollCrowdedDonations();
        if (res?.skipped) return;
        if (res?.processed?.length || res?.needsInfo?.length) {
            console.log(`[Crowded] ${res.processed.length} new contribution(s) · ${res.needsInfo.length} need info · ${res.duplicates.length} duplicate(s)`);
        }
    } catch (e) {
        console.error("[Crowded] Donation poll error:", e.message || e);
    }
}

async function runDailyChangelog() {
    try {
        const res = await require('./daily-changelog').stageDailyChangelog();
        if (res?.created || res?.updated) {
            syncNeedsApprovalToTrello({ executeInline: false }).catch(() => {});
            try {
                require('./slack-hq').syncNeedsYouToSlackHq().catch(() => {});
            } catch {}
        } else if (res?.skipped) {
            console.log(`[Daily Changelog] Skipped (${res.reason}).`);
        }
    } catch (e) {
        console.error("[Daily Changelog] Error:", e.message || e);
    }
}

async function runDueStaffCheckins() {
    try {
        const res = await require('./recurring-staff-checkins').runDueStaffCheckins();
        if (res?.staged?.length) syncNeedsApprovalToTrello({ executeInline: false }).catch(() => {});
    } catch (e) {
        console.error("[Staff Check-Ins] Error:", e.message || e);
    }
}

async function runScheduledPageSnapshots() {
    try {
        const res = await require('./page-snapshots').runPageSnapshots({ mode: 'scheduled' });
        if (res?.skipped) {
            if (res.reason !== 'no_config' && res.reason !== 'no_targets') console.log(`[Page Snapshots] Skipped (${res.reason}).`);
            return;
        }
        const counts = (res.results || []).reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
        console.log(`[Page Snapshots] Run ${res.runId}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(' · ')} · ${res.persisted} saved${res.warnings?.length ? ` · warnings: ${res.warnings.join('; ')}` : ''}`);
    } catch (e) {
        console.error("[Page Snapshots] Error:", e.message || e);
    }
}

// Logged-in page snapshots → Snapshots dashboard. Every 3h 07:20–19:20 ET (no-op until page-snapshots-config.json exists).
cron.schedule('20 7-19/3 * * *', () => runScheduledPageSnapshots(), { timezone: 'America/New_York' });

// Every 15 min (:10/:25/:40/:55) — 843FC Crowded contributions → PDF receipt + #justin-hq alert + 1-tap thank-you card.
cron.schedule('10,25,40,55 * * * *', () => runCrowdedDonationPoll());
// Daily 6:30 PM ET — bulleted Daily Changelog card at the top of Trello "Today" (read-only).
cron.schedule('30 18 * * *', () => runDailyChangelog(), { timezone: 'America/New_York' });
// Weekdays 9:05 AM ET — recurring VR headset & staff check-ins → 1-tap Slack cards (never auto-sent).
cron.schedule('5 9 * * 1-5', () => runDueStaffCheckins(), { timezone: 'America/New_York' });

// Saturday 8:30 AM ET — safety net for the Saturday Ultra, Stack & Credits Audit (skips if today's report exists).
function execFileAsync(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
            if (err) {
                err.stderr = String(stderr || '');
                return reject(err);
            }
            resolve(String(stdout || ''));
        });
    });
}

function sanitizeSaturdayAuditMarkdown(markdown) {
    return String(markdown || '')
        .split('\n')
        .filter((line) => !/^\s*(\*\*)?To:(\*\*)?\s*\S+@\S+/i.test(line))
        .filter((line) => !/\*\*Build Free With Claude Code\*\*/i.test(line))
        .filter((line) => !/AppSumo/i.test(line))
        .join('\n')
        .trim();
}

async function runSaturdayAuditSafetyNet() {
    const todayEt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const reportPath = path.join(SATURDAY_AUDIT_REPORTS_DIR, `saturday-ultra-audit-${todayEt}.md`);
    if (fs.existsSync(reportPath)) {
        console.log(`[Saturday Audit Safety-Net] skipped: already_ran_today (${reportPath})`);
        return { skipped: 'already_ran_today' };
    }
    if (!fs.existsSync(SATURDAY_AUDIT_SCRIPT)) {
        console.error(`[Saturday Audit Safety-Net] Audit script missing: ${SATURDAY_AUDIT_SCRIPT}`);
        return { skipped: 'script_missing' };
    }
    try {
        console.log(`[Saturday Audit Safety-Net] No report for ${todayEt}; collecting stack state...`);
        const collected = await execFileAsync('node', [SATURDAY_AUDIT_SCRIPT, '--collect'], { timeout: 120000 });
        const collectedTrimmed = collected.length > 60000 ? collected.slice(0, 60000) + '\n...[truncated]' : collected;

        const prompt = `You are K2, Justin's assistant, writing the weekly "Saturday Ultra, Stack & Credits Audit" for ${todayEt}.
Using ONLY the collected JSON below, return a single JSON object (no code fences) with exactly these keys:
- "date": "${todayEt}"
- "title": "Saturday Ultra, Stack & Credits Audit — ${todayEt}"
- "studioCreditsSummary": 1–3 sentences on Gemini/AI Studio credit and budget posture.
- "ultraRecommendations": array of 3–6 short, concrete recommendations.
- "stackOptimizations": array of 3–6 short, concrete stack/cron/agent optimizations.
- "markdown": the full Markdown report (headings, bullets; flag failing runs, disabled/duplicate schedules, pending cards, and missing env keys).
Rules: Never include email header lines (e.g. "To: <email>"), never include "**Build Free With Claude Code**", never mention AppSumo, and never print secret values.

=== COLLECTED STATE ===
${collectedTrimmed}`;

        const res = await callGeminiWithRetry({ model: 'gemini-helium', contents: prompt, config: { temperature: 0.2, responseMimeType: 'application/json' } });
        const raw = String(res?.text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
        let report;
        try {
            report = JSON.parse(raw);
        } catch {
            report = { markdown: raw };
        }
        report.date = todayEt;
        report.title = `Saturday Ultra, Stack & Credits Audit — ${todayEt}`;
        report.markdown = sanitizeSaturdayAuditMarkdown(report.markdown);
        report.studioCreditsSummary = sanitizeSaturdayAuditMarkdown(report.studioCreditsSummary);
        report.ultraRecommendations = (Array.isArray(report.ultraRecommendations) ? report.ultraRecommendations : []).map(sanitizeSaturdayAuditMarkdown).filter(Boolean);
        report.stackOptimizations = (Array.isArray(report.stackOptimizations) ? report.stackOptimizations : []).map(sanitizeSaturdayAuditMarkdown).filter(Boolean);
        if (!report.markdown) throw new Error('Gemini returned an empty audit report');

        fs.mkdirSync(path.dirname(SATURDAY_AUDIT_PAYLOAD_PATH), { recursive: true });
        fs.writeFileSync(SATURDAY_AUDIT_PAYLOAD_PATH, JSON.stringify(report, null, 2) + '\n');

        const saved = await execFileAsync('node', [SATURDAY_AUDIT_SCRIPT, '--save-report', SATURDAY_AUDIT_PAYLOAD_PATH, '--post-trello'], { timeout: 120000 });
        console.log(`[Saturday Audit Safety-Net] Saved report: ${saved.trim().slice(0, 500)}`);
        return { ok: true, reportPath };
    } catch (e) {
        console.error('[Saturday Audit Safety-Net] Failed:', e.message || e, e.stderr ? String(e.stderr).slice(0, 500) : '');
        return { ok: false, error: e.message || String(e) };
    }
}
cron.schedule('30 8 * * 6', () => runSaturdayAuditSafetyNet(), { timezone: 'America/New_York' });

// Fast 20s poll for Trello 1-Tap Approvals ("Approved / Send" drags → instant execution & move to Done).
const trelloApprovalPoll = setInterval(() => {
    syncNeedsApprovalToTrello({ executeInline: true }).catch((e) => {
        console.error("[Trello Approvals] Poll error:", e.message || e);
    });
}, 20_000);
if (trelloApprovalPoll.unref) trelloApprovalPoll.unref();

console.log("Sync daemon started (v2 1-Minute Live Reminder Sync + Hourly Slack/Email AI Extraction).");
console.log("- Syncing active Apple Reminders and web completions every 1 minute");
console.log("- Checking Emails and Slack & Huddle Summaries once an hour");
console.log("- Routing Letterly voice notes (verbatim 5-lane router) every 15 minutes");
console.log("- Daily Liturgy 7:00 ET · Training Brief weekdays 7:30 ET · Program L10 brief Tue 12:15 ET · Leadership L10 brief Wed 11:00 ET");
console.log("- 843 FC social responder (Bluesky + Instagram) every 4 minutes (first poll 20s after startup)");
console.log("- Turn90 inbox -> Trello 1-Tap Reply-All triage every 5 minutes (justin@turnninety.com only)");
console.log("- Turn90 NudgeForMe unanswered sent-email follow-ups weekdays 8:40 & 13:40 ET");
console.log("- Remio local vault & huddle indexer every 15 minutes (~/Desktop/Remio, SOPS, T90 App Skills, SYNAPSE, Huddles)");
console.log("- PerfAI Security cross-tenant & leak sweep daily 6:45 ET (+ pre-push release gates)");
console.log("- First Shift Friday Roster: Apricot/cache prep Fri 15:45 ET · roster cards Fri 16:00 ET · SkillCat queue retry weekdays :25/:55");
console.log("- First Shift Monday Points & Pay Sign-Off: center cards Mon 08:00 ET · unsigned reminders Mon 11:30 ET");
console.log("- EOS L10 scorecard auto-fill Mon/Tue/Thu 08:25 ET (prior completed week, empty cells only)");
console.log("- 843FC Crowded donation watcher every 15 min (:10/:25/:40/:55) → receipt + 1-tap thank-you");
console.log("- K2 Daily Digest 18:30 ET (#justin-hq + Trello Today) · Recurring staff check-ins weekdays 09:05 ET (1-tap Slack cards)");
console.log("- Logged-in page snapshots every 3h 07:20–19:20 ET (headless Chrome → Snapshots dashboard)");
console.log("- Saturday Ultra audit safety-net Sat 08:30 ET (skips if today's report exists) · Rerun optimizer hourly until applied");

try {
    const { startAgentWorker } = require('./agent-worker');
    startAgentWorker();
} catch (err) {
    console.error("[Agent Worker] Non-fatal startup error:", err.message || err);
}

try {
    const { startSlackHq } = require('./slack-hq');
    Promise.resolve(startSlackHq()).catch((err) => {
        console.error("[Slack HQ] Non-fatal startup error:", err?.message || err);
    });
} catch (err) {
    console.error("[Slack HQ] Non-fatal startup error:", err.message || err);
}

if (supabase) {
    try {
        supabase
            .channel('tasks-completion-listener')
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'tasks' }, (payload) => {
                if (payload?.new?.status === 'completed') {
                    setTimeout(() => syncWebCompletionsToAppleReminders(), 250);
                }
            })
            .subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    console.log('[Two-Way Sync] Realtime listener active for instant Apple Reminder completion.');
                }
            });
    } catch (err) {
        console.warn('[Two-Way Sync] Realtime listener unavailable, using 1-minute cron:', err?.message || err);
    }
    setTimeout(() => runFastReminderSync(), 1500);
}

module.exports = {
    runHourlySync,
    runLetterlySync,
    queueDailyTrainingBrief,
    queueL10Brief,
    queueDailyLiturgyBrief,
    queueFridayAdminBrief,
    queueFridayLscmiBrief,
    runFastReminderSync,
    runCenterOpsRollup,
    runTurn90EmailTriage,
    runTurn90FollowupNudger,
    runRemioVaultSync,
    runPerfaiSecuritySweep,
    runFirstShiftRosterPrep,
    runFirstShiftRosterPrompts,
    runFirstShiftSkillcatDrain,
    runMondayPaySignoffPrompts,
    runMondayPaySignoffReminders,
    runScheduledScorecardAutofill,
    runCrowdedDonationPoll,
    runDailyChangelog,
    runDueStaffCheckins,
    runScheduledPageSnapshots,
    syncWebCompletionsToAppleReminders,
    syncAppleCompletionsToSupabase
};
