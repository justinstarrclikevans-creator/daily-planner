'use strict';

/**
 * Two-way Trello ⇄ Supabase sync for the "Justin HQ — Daily Flow" board (Trello REST API v1).
 *
 * Requires TRELLO_API_KEY + TRELLO_TOKEN (mac-daemon/.env, or apiKey/token in trello-map.json) and
 * mac-daemon/trello-map.json. If anything is missing it returns
 * { skipped: true, reason: 'missing_trello_rest_credentials' } without throwing.
 *
 *  - Trello → Supabase: mapped card in Done list, archived, or dueComplete while the task is pending
 *    → mark the Supabase task completed.
 *  - Supabase → Trello: mapped task completed while the card isn't in Done → move card to Done and
 *    set dueComplete=true.
 *  - New cards in Inbox / Quick Calls / Today with no "taskId:" in the description → insert into
 *    public.tasks, stamp "taskId: <uuid>" into the card description, record in trello-map.json.
 *
 * trello-map.json ids may be Atlassian ARIs ("ari:cloud:trello::card/workspace/<ws>/<id>") or plain
 * Trello ids; the REST id is always the trailing segment.
 *
 * 1-Tap Approvals (syncNeedsApprovalToTrello):
 *  - Every agent_jobs row in status 'needs_approval' (except the brief types that stay in #justin-hq) gets a card
 *    in "Needs Approval (1-Tap)" with the full draft/preview and a "jobId: <uuid>" marker.
 *  - Justin moves the card to "Approved / Send" (or Done) → job approved and executed.
 *  - Justin archives the card while the job still needs approval → job rejected.
 *  - Justin comments on the card → Gemini revises the draft (or records feedback) and the card is refreshed.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase, normalizeTaskTitle } = require('./supabase');
const { formatAreaListName, classifyTaskArea, WORK_AREAS } = require('./work-areas');
const { isAiQuestionComment, enqueueTrelloCardQuestion } = require('./trello-qa');

// TRELLO_MAP_PATH env override lets unit tests run against a temp map (never the live trello-map.json).
const TRELLO_MAP_PATH = process.env.TRELLO_MAP_PATH || path.join(__dirname, 'trello-map.json');
const TRELLO_API = 'https://api.trello.com/1';
const NEW_CARD_LIST_KEYS = ['inbox', 'calls', 'today'];
const TASK_ID_RE = /taskId:\s*([0-9a-f-]{36})/i;
const JOB_ID_RE = /jobId:\s*([0-9a-f-]{36})/i;
const FETCH_TIMEOUT_MS = 20_000;

// Briefs stay in #justin-hq (Classroom/Program Evals, L10, Friday Admin) — never Trello cards.
// Daily Liturgy is NOT in this list: it is delivered as a read-only card at the top of Trello "Today".
const BRIEF_JOB_TYPES = ['training_brief', 'l10_brief', 'friday_admin_brief', 'friday_lscmi_brief'];
const LITURGY_JOB_TYPE = 'liturgy_brief';
// Daily Changelog: delivered exactly like the liturgy — read-only card at the top of Trello "Today".
const DAILY_CHANGELOG_JOB_TYPE = 'daily_changelog';
const TODAY_READONLY_JOB_TYPES = new Set([LITURGY_JOB_TYPE, DAILY_CHANGELOG_JOB_TYPE]);
const REPORT_DISPATCH_JOB_TYPE = 'report_dispatch';
const APPROVAL_LISTS = {
    needsApproval: 'Needs Approval (1-Tap)',
    approved: 'Approved / Send',
};
const APPROVAL_CARD_DESC_LIMIT = 12_000; // Trello hard limit is 16,384
const LITURGY_CARD_DESC_LIMIT = 16_000; // verbatim readings (≤14,000) + footer, under Trello's 16,384
const BOT_COMMENT_PREFIX = '🤖';
const ASK_AI_MARKER = '💬 Ask AI:';
const TASK_DESC_BODY_LIMIT = 4000;
const TASK_CARD_EXISTING_BODY_LIMIT = 14_000; // + footer stays under Trello's 16,384
const MAX_TASK_CARD_BACKFILL_PER_PASS = 30;
const GEMINI_MODEL = 'gemini-helium';
const MAX_APPROVAL_JOBS = 100;

let trelloSyncRunning = false;
let approvalSyncRunning = false;
// Task ids whose duplicate-card suppression has already been logged (avoid a log line every minute).
const loggedSuppressedTaskIds = new Set();

function restId(idOrAri) {
    const s = String(idOrAri || '').trim();
    if (!s) return '';
    return s.split('/').pop();
}

/** Deterministic Eastern label, e.g. "Dec 18, 2026, 11:05 AM ET" (date-only values render without a time). */
function formatEtDateTime(value) {
    if (value === null || value === undefined || value === '') return '';
    const raw = typeof value === 'object' && !(value instanceof Date) ? value.dateTime || value.date || '' : value;
    if (!raw) return '';
    const dateOnly = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const d = raw instanceof Date ? raw : new Date(dateOnly ? `${raw}T12:00:00Z` : raw);
    if (Number.isNaN(d.getTime())) return String(raw);
    const opts = { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' };
    if (dateOnly) return d.toLocaleDateString('en-US', opts);
    return `${d.toLocaleString('en-US', { ...opts, hour: 'numeric', minute: '2-digit' })} ET`;
}

function humanSourceLabel(source) {
    const s = String(source || '').trim().toLowerCase();
    const labels = {
        'apple-reminders': 'Apple Reminders / Siri',
        reminders: 'Apple Reminders / Siri',
        daemon: 'Daily Planner Sync',
        slack: 'Slack',
        email: 'Email',
        gmail: 'Email',
        letterly: 'Letterly Voice Note',
        trello: 'Trello',
        webapp: 'Webapp',
        web: 'Webapp',
        manual: 'Webapp',
        ai: 'AI CEO',
        agent: 'AI CEO',
    };
    if (labels[s]) return labels[s];
    if (!s) return 'Unknown source';
    return s.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function readTrelloMap() {
    try {
        if (!fs.existsSync(TRELLO_MAP_PATH)) return null;
        return JSON.parse(fs.readFileSync(TRELLO_MAP_PATH, 'utf8'));
    } catch (e) {
        console.warn('[Trello Sync] Could not parse trello-map.json:', e.message);
        return null;
    }
}

/** Re-read the file and merge only new cardsByTaskId entries, so manual edits aren't clobbered. */
function recordCardMappings(newEntries) {
    if (!newEntries || Object.keys(newEntries).length === 0) return;
    const onDisk = readTrelloMap() || {};
    onDisk.cardsByTaskId = { ...(onDisk.cardsByTaskId || {}), ...newEntries };
    fs.writeFileSync(TRELLO_MAP_PATH, JSON.stringify(onDisk, null, 2) + '\n');
}

/** Re-read the file and shallow-merge a patch (lists/cardsByJobId/etc. merged one level deep). */
function patchTrelloMap(patch) {
    const onDisk = readTrelloMap() || {};
    for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v) && onDisk[k] && typeof onDisk[k] === 'object' && !Array.isArray(onDisk[k])) {
            onDisk[k] = { ...onDisk[k], ...v };
        } else {
            onDisk[k] = v;
        }
    }
    fs.writeFileSync(TRELLO_MAP_PATH, JSON.stringify(onDisk, null, 2) + '\n');
    return onDisk;
}

function forgetJobCards(jobIds) {
    if (!jobIds.length) return;
    const onDisk = readTrelloMap() || {};
    const next = { ...(onDisk.cardsByJobId || {}) };
    const synced = { ...(onDisk.syncedCardStateByJobId || {}) };
    for (const id of jobIds) {
        delete next[id];
        delete synced[id];
    }
    onDisk.cardsByJobId = next;
    onDisk.syncedCardStateByJobId = synced;
    fs.writeFileSync(TRELLO_MAP_PATH, JSON.stringify(onDisk, null, 2) + '\n');
}

/** Keep the ARI format used by the rest of trello-map.json when the board id is an ARI. */
function cardRefFor(map, cardId) {
    const boardRef = String(map?.board?.id || '');
    const m = boardRef.match(/^(ari:cloud:trello::)board\/workspace\/([^/]+)\//);
    return m ? `${m[1]}card/workspace/${m[2]}/${cardId}` : cardId;
}

function resolveCredentials(map) {
    const key = String(process.env.TRELLO_API_KEY || map?.apiKey || '').trim();
    const token = String(process.env.TRELLO_TOKEN || map?.token || '').trim();
    return key && token ? { key, token } : null;
}

async function trelloRequest(creds, method, apiPath, params = {}) {
    const url = new URL(TRELLO_API + apiPath);
    url.searchParams.set('key', creds.key);
    url.searchParams.set('token', creds.token);
    const init = { method, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) };
    if (method === 'POST' || method === 'PUT') {
        // Send params as a JSON body so long descriptions never overflow URL length limits.
        const body = {};
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined) body[k] = v;
        }
        init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
    } else {
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
        }
        init.headers = { Accept: 'application/json' };
    }
    const res = await fetch(url, init);
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Trello ${method} ${apiPath} → HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    }
    return res.json();
}

function areaIdForCard(card, listKey, labelAreaById) {
    if (listKey === 'calls') return 'calls';
    for (const label of card.labels || []) {
        const area = labelAreaById.get(label.id);
        if (area) return area;
    }
    return classifyTaskArea({ title: card.name, description: card.desc, source: 'trello' }).id;
}

/** Card body text with our machine footer lines (taskId:/area:) removed. */
function stripTaskCardMarkers(text) {
    return String(text || '')
        .split('\n')
        .filter((line) => !/^\s*taskId:\s*[0-9a-f-]{36}\s*$/i.test(line) && !/^\s*area:\s*\S*\s*$/i.test(line))
        .join('\n')
        .trim();
}

/**
 * Rich, deterministic Trello description for a task card. When backfilling an existing card, its current
 * body (incl. any manual Trello edits) wins over task.description. Output depends only on its inputs, so
 * re-running it never churns the card.
 */
function buildTaskCardDesc(task, areaId, existingCardDesc = '') {
    const t = task || {};
    const existingBody = stripTaskCardMarkers(existingCardDesc);
    let body = existingBody || stripTaskCardMarkers(t.description);
    // Existing Trello bodies (manual edits) get a much larger cap so backfill never drops Justin's text.
    const bodyLimit = existingBody ? TASK_CARD_EXISTING_BODY_LIMIT : TASK_DESC_BODY_LIMIT;
    if (body.length > bodyLimit) body = `${body.slice(0, bodyLimit).trimEnd()}…`;
    const sections = body ? [body] : [];

    const f5 = String(t.first_five_minutes || '').trim();
    if (f5 && !body.includes(f5)) sections.push(`⚡ **First 5 Minutes:** ${f5}`);

    const subtasks = (Array.isArray(t.subtasks) ? t.subtasks : [])
        .map((st) => (typeof st === 'string' ? { title: st } : st))
        .filter((st) => st && String(st.title || '').trim() && !body.includes(String(st.title).trim()));
    if (subtasks.length) {
        sections.push(subtasks.map((st) => `- [${st.isCompleted ? 'x' : ' '}] ${String(st.title).trim()}`).join('\n'));
    }

    if (!sections.length) {
        sections.push(
            `_(Quick-captured via ${humanSourceLabel(t.source)} with no extra notes — comment \`@ai\` below to search recent Slack, emails, or files for context.)_`
        );
    }

    const areaLabel = WORK_AREAS.find((a) => a.id === areaId)?.name || formatAreaListName(areaId).replace(/^area:\s*/i, '');
    const meta = [
        `**Source:** ${humanSourceLabel(t.source)}`,
        `**Area:** ${areaLabel}`,
        t.created_at ? `**Captured:** ${formatEtDateTime(t.created_at)}` : '',
        Number(t.estimated_minutes) > 0 ? `**Est:** ${Number(t.estimated_minutes)}m` : '',
    ].filter(Boolean);

    return [
        sections.join('\n\n'),
        '',
        '---',
        meta.join(' · '),
        `_${ASK_AI_MARKER} comment \`@ai <question>\` (or just \`@ai\`) on this card for background or next steps._`,
        `taskId: ${t.id}`,
        `area: ${areaId}`,
    ].join('\n');
}

/** Map taskId → status. When `appleIdsOut` (a Set) is given, also collects each task's non-null apple_reminder_id. */
async function fetchTaskStatuses(taskIds, appleIdsOut = null) {
    const out = new Map();
    for (let i = 0; i < taskIds.length; i += 100) {
        const chunk = taskIds.slice(i, i + 100);
        const { data, error } = await supabase.from('tasks').select('id, status, apple_reminder_id').in('id', chunk);
        if (error) throw new Error(error.message);
        for (const row of data || []) {
            out.set(String(row.id), row.status);
            if (appleIdsOut && row.apple_reminder_id) appleIdsOut.add(String(row.apple_reminder_id));
        }
    }
    return out;
}

async function syncTrelloBoard({ includeApprovals = true } = {}) {
    const map = readTrelloMap();
    const creds = resolveCredentials(map);
    if (!map || !creds) return { skipped: true, reason: 'missing_trello_rest_credentials' };
    if (!supabase) return { skipped: true, reason: 'no_supabase' };
    if (trelloSyncRunning) return { skipped: true, reason: 'already_running' };
    trelloSyncRunning = true;

    const result = { completedInSupabase: 0, movedToDone: 0, imported: 0, createdInTrello: 0, enriched: 0, errors: [] };
    try {
        const boardId = restId(map.board?.objectId || map.board?.id || map.board?.shortLink);
        const lists = Object.fromEntries(Object.entries(map.lists || {}).map(([k, v]) => [k, restId(v)]));
        const doneListId = lists.done;
        if (!boardId || !doneListId) return { skipped: true, reason: 'trello_map_incomplete' };

        const labelAreaById = new Map();
        for (const [area, ref] of Object.entries(map.labels || {})) {
            const id = restId(ref);
            if (id && !labelAreaById.has(id)) labelAreaById.set(id, area);
        }

        // filter=all includes archived (closed) cards so archiving counts as done.
        const cards = await trelloRequest(creds, 'GET', `/boards/${boardId}/cards`, {
            filter: 'all',
            fields: 'id,name,desc,idList,closed,dueComplete,due,labels',
        });
        const cardsById = new Map(cards.map((c) => [c.id, c]));

        const taskIdByCardId = new Map();
        for (const [taskId, ref] of Object.entries(map.cardsByTaskId || {})) {
            const cardId = restId(ref);
            if (cardId) taskIdByCardId.set(cardId, taskId);
        }

        // ---- Backfill: any card already stamped with "taskId:" but missing from the map -------
        // Guarantees we never create a duplicate card for a task that already has one.
        const mappedTaskIdSet = new Set(Object.keys(map.cardsByTaskId || {}));
        for (const card of cards) {
            const m = TASK_ID_RE.exec(card.desc || '');
            if (!m) continue;
            const taskId = m[1];
            if (mappedTaskIdSet.has(taskId) || taskIdByCardId.has(card.id)) continue;
            recordCardMappings({ [taskId]: cardRefFor(map, card.id) });
            taskIdByCardId.set(card.id, taskId);
            mappedTaskIdSet.add(taskId);
        }

        // ---- Mapped cards: reconcile completion both ways ---------------------------------------
        const mappedTaskIds = Array.from(taskIdByCardId.values());
        // apple_reminder_ids of every task already mapped to a Trello card (any status) — used below so a
        // second Supabase row for the same Apple Reminder never gets its own card.
        const mappedAppleIds = new Set();
        const statuses = mappedTaskIds.length ? await fetchTaskStatuses(mappedTaskIds, mappedAppleIds) : new Map();

        for (const [cardId, taskId] of taskIdByCardId) {
            const card = cardsById.get(cardId);
            const status = statuses.get(taskId);
            if (!card || !status) continue; // card deleted or task gone — nothing to reconcile
            const cardDone = card.idList === doneListId || card.closed === true || card.dueComplete === true;

            try {
                if (cardDone && status === 'pending') {
                    const { error } = await supabase
                        .from('tasks')
                        .update({ status: 'completed', updated_at: new Date().toISOString() })
                        .eq('id', taskId)
                        .eq('status', 'pending');
                    if (error) throw new Error(error.message);
                    result.completedInSupabase++;
                } else if (status === 'completed' && card.idList !== doneListId) {
                    await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { idList: doneListId, dueComplete: true, pos: 'top' });
                    result.movedToDone++;
                }
            } catch (e) {
                result.errors.push(`${card.name}: ${e.message}`);
            }
        }

        // ---- One-time rich-context backfill for open task cards ----------------------------------
        // Cards already carrying the "💬 Ask AI:" footer are never rewritten, so later manual edits stay untouched.
        try {
            const toEnrich = [];
            for (const [cardId, taskId] of taskIdByCardId) {
                const card = cardsById.get(cardId);
                if (!card || card.closed || card.dueComplete || card.idList === doneListId) continue;
                if (String(card.desc || '').includes(ASK_AI_MARKER)) continue;
                if (statuses.get(taskId) !== 'pending') continue;
                toEnrich.push({ card, taskId });
                if (toEnrich.length >= MAX_TASK_CARD_BACKFILL_PER_PASS) break;
            }
            if (toEnrich.length) {
                const { data: rows, error } = await supabase
                    .from('tasks')
                    .select('id, title, description, list_name, status, due_date, estimated_minutes, first_five_minutes, subtasks, source, created_at')
                    .in('id', toEnrich.map((x) => x.taskId));
                if (error) throw new Error(error.message);
                const taskById = new Map((rows || []).map((r) => [String(r.id), r]));
                for (const { card, taskId } of toEnrich) {
                    const task = taskById.get(taskId);
                    if (!task) continue;
                    try {
                        const markedArea = /^\s*area:\s*([a-z0-9_-]+)\s*$/im.exec(card.desc || '')?.[1];
                        const areaId =
                            markedArea ||
                            (lists.calls && card.idList === lists.calls ? 'calls' : null) ||
                            (card.labels || []).map((l) => labelAreaById.get(l.id)).find(Boolean) ||
                            classifyTaskArea(task).id;
                        const desc = buildTaskCardDesc(task, areaId, card.desc || '');
                        await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { desc });
                        card.desc = desc;
                        result.enriched++;
                    } catch (e) {
                        result.errors.push(`enrich "${card.name}": ${e.message}`);
                    }
                }
            }
        } catch (e) {
            result.errors.push(`enrich task cards: ${e.message}`);
        }

        // ---- New cards → Supabase -------------------------------------------------------------
        const listKeyById = new Map(NEW_CARD_LIST_KEYS.filter((k) => lists[k]).map((k) => [lists[k], k]));
        for (const card of cards) {
            const listKey = listKeyById.get(card.idList);
            if (!listKey || card.closed) continue;
            if (taskIdByCardId.has(card.id)) continue;
            if (TASK_ID_RE.test(card.desc || '')) continue;
            if (JOB_ID_RE.test(card.desc || '')) continue; // 1-tap approval card, never a task
            const title = String(card.name || '').trim();
            if (!title) continue;

            try {
                const areaId = areaIdForCard(card, listKey, labelAreaById);
                const nowIso = new Date().toISOString();
                const { data, error } = await supabase
                    .from('tasks')
                    .insert([{
                        title,
                        description: card.desc || '',
                        list_name: formatAreaListName(areaId),
                        status: card.dueComplete ? 'completed' : 'pending',
                        due_date: card.due ? new Date(card.due).toISOString() : null,
                        source: 'trello',
                        estimated_minutes: 5,
                        updated_at: nowIso,
                    }])
                    .select('id');
                if (error) throw new Error(error.message);
                const taskId = data && data[0] ? String(data[0].id) : null;
                if (!taskId) throw new Error('insert returned no id');

                // Record mapping first so a failed desc update can never cause a duplicate import.
                recordCardMappings({ [taskId]: cardRefFor(map, card.id) });
                taskIdByCardId.set(card.id, taskId);

                const desc = buildTaskCardDesc(
                    { id: taskId, title, description: card.desc || '', source: 'trello', created_at: nowIso, estimated_minutes: 5 },
                    areaId,
                    card.desc || ''
                );
                await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { desc });
                card.desc = desc;
                result.imported++;
            } catch (e) {
                result.errors.push(`import "${title}": ${e.message}`);
            }
        }

        // ---- Supabase → New Trello cards ------------------------------------------------------
        const { data: pendingTasks, error: pendingErr } = await supabase
            .from('tasks')
            .select('id, title, description, list_name, status, due_date, estimated_minutes, first_five_minutes, subtasks, source, apple_reminder_id, created_at')
            .eq('status', 'pending')
            .order('created_at', { ascending: true });
        if (pendingErr) {
            result.errors.push(`fetch pending tasks: ${pendingErr.message}`);
        } else {
            const knownTaskIds = new Set([...Object.keys(map.cardsByTaskId || {}), ...taskIdByCardId.values()]);
            // Open (non-Done, non-approval) task cards by normalized title, so duplicate rows never spawn duplicate cards.
            const openTaskCardByNormTitle = new Map();
            for (const card of cards) {
                if (card.closed || card.idList === doneListId || card.dueComplete || JOB_ID_RE.test(card.desc || '')) continue;
                const norm = normalizeTaskTitle(card.name);
                if (norm && !openTaskCardByNormTitle.has(norm)) openTaskCardByNormTitle.set(norm, card);
            }
            for (const task of pendingTasks || []) {
                const taskId = String(task.id);
                if (knownTaskIds.has(taskId)) continue;
                const name = String(task.title || '').trim().slice(0, 500);
                if (!name) continue;
                const normTitle = normalizeTaskTitle(name);
                const appleId = task.apple_reminder_id ? String(task.apple_reminder_id) : null;

                // 1. Same Apple Reminder as a task that already has a card → redundant duplicate row.
                //    Skipped (not completed): completing it would cascade to the shared Apple Reminder.
                if (appleId && mappedAppleIds.has(appleId)) {
                    if (!loggedSuppressedTaskIds.has(taskId)) {
                        loggedSuppressedTaskIds.add(taskId);
                        console.log(`[Trello Sync] Suppressed duplicate Trello card for "${name}" (apple_reminder_id ${appleId} already has a card)`);
                    }
                    result.suppressedDuplicates = (result.suppressedDuplicates || 0) + 1;
                    continue;
                }

                // 2. An open card with the same normalized title already exists.
                if (normTitle.length >= 4 && openTaskCardByNormTitle.has(normTitle)) {
                    const existingCard = openTaskCardByNormTitle.get(normTitle);
                    if (!taskIdByCardId.has(existingCard.id) && !TASK_ID_RE.test(existingCard.desc || '')) {
                        recordCardMappings({ [taskId]: cardRefFor(map, existingCard.id) });
                        taskIdByCardId.set(existingCard.id, taskId);
                        knownTaskIds.add(taskId);
                        if (appleId) mappedAppleIds.add(appleId);
                        result.linkedToExistingCard = (result.linkedToExistingCard || 0) + 1;
                    } else {
                        if (!loggedSuppressedTaskIds.has(taskId)) {
                            loggedSuppressedTaskIds.add(taskId);
                            console.log('[Trello Sync] Suppressed duplicate Trello card for "' + name + '" (matches open card ' + existingCard.id + ')');
                        }
                        result.suppressedDuplicates = (result.suppressedDuplicates || 0) + 1;
                    }
                    continue;
                }

                try {
                    const areaId = classifyTaskArea(task).id;
                    const targetListId = areaId === 'calls' ? (lists.calls || lists.inbox) : (lists.inbox || lists.today || lists.backlog);
                    if (!targetListId) throw new Error('no destination list in trello-map.json');
                    const labelId = map.labels?.[areaId] ? restId(map.labels[areaId]) : undefined;

                    const desc = buildTaskCardDesc(task, areaId);

                    const created = await trelloRequest(creds, 'POST', '/cards', {
                        idList: targetListId,
                        name,
                        desc,
                        pos: 'top',
                        ...(task.due_date ? { due: new Date(task.due_date).toISOString() } : {}),
                        ...(labelId ? { idLabels: labelId } : {}),
                    });
                    if (!created || !created.id) throw new Error('create returned no id');

                    recordCardMappings({ [taskId]: cardRefFor(map, created.id) });
                    knownTaskIds.add(taskId);
                    taskIdByCardId.set(created.id, taskId);
                    // Later duplicates in this same batch must see the card we just created.
                    if (appleId) mappedAppleIds.add(appleId);
                    if (normTitle && !openTaskCardByNormTitle.has(normTitle)) openTaskCardByNormTitle.set(normTitle, { ...created, name });
                    result.createdInTrello++;
                } catch (e) {
                    result.errors.push(`create card "${name}": ${e.message}`);
                }
            }
        }

        if (result.completedInSupabase || result.movedToDone || result.imported || result.createdInTrello || result.enriched) {
            console.log(
                `[Trello Sync] ${result.completedInSupabase} completed in Supabase · ${result.movedToDone} moved to Done · ${result.imported} imported` +
                    (result.createdInTrello ? ` · ${result.createdInTrello} created in Trello` : '') +
                    (result.enriched ? ` · ${result.enriched} card(s) enriched with context` : '')
            );
        }
        if (result.errors.length) console.warn('[Trello Sync] Errors:', result.errors.join(' | '));
        if (includeApprovals) {
            result.approvals = await syncNeedsApprovalToTrello({ creds }).catch((e) => ({ error: e.message || String(e) }));
        }
        return result;
    } catch (e) {
        console.error('[Trello Sync] Error:', e.message || e);
        return { ...result, error: e.message || String(e) };
    } finally {
        trelloSyncRunning = false;
    }
}

// ===========================================================================
// 1-Tap Approvals: agent_jobs (needs_approval) ⇄ "Needs Approval (1-Tap)" / "Approved / Send"
// ===========================================================================

function isTrelloApprovalSyncConfigured() {
    const map = readTrelloMap();
    return Boolean(map && resolveCredentials(map) && (map.board?.objectId || map.board?.id || map.board?.shortLink));
}

/** Ensure both approval lists exist on the board (create/unarchive as needed) and persist their ids. */
async function ensureApprovalLists(creds, map, boardId) {
    const known = Object.fromEntries(Object.entries(map.lists || {}).map(([k, v]) => [k, restId(v)]));
    const boardLists = await trelloRequest(creds, 'GET', `/boards/${boardId}/lists`, { filter: 'all', fields: 'id,name,closed,pos' });
    const out = {};
    const patch = {};
    for (const [key, name] of Object.entries(APPROVAL_LISTS)) {
        let list = known[key] ? boardLists.find((l) => l.id === known[key]) : null;
        if (!list) list = boardLists.find((l) => String(l.name).trim() === name);
        if (!list) {
            list = await trelloRequest(creds, 'POST', '/lists', { name, idBoard: boardId, pos: key === 'needsApproval' ? 'top' : 'bottom' });
            console.log(`[Trello Approvals] Created list "${name}".`);
        } else if (list.closed) {
            await trelloRequest(creds, 'PUT', `/lists/${list.id}/closed`, { value: false });
        }
        out[key] = list.id;
        if (known[key] !== list.id) patch[key] = cardRefFor(map, list.id).replace('::card/', '::list/');
    }
    if (Object.keys(patch).length) patchTrelloMap({ lists: patch });
    return out;
}

/** AppSumo Build-vs-Buy Scout deliverable (inbound rerun_coworker card with "Build Free With Claude Code" items). */
function isAppSumoScoutJob(job) {
    return (
        job?.job_type === 'rerun_coworker' &&
        (/appsumo/i.test(job.title || '') || /\*\*Build Free With Claude Code\*\*/i.test(job.output_markdown || ''))
    );
}

function isEmailJob(job) {
    const p = job.output_payload || {};
    if (['email_draft', 'email_outreach'].includes(job.job_type) || p.isEmail) return true;
    if (job.job_type === 'rerun_coworker') {
        try {
            return Boolean(require('./rerun').parseRerunEmailDraft(job).isEmail);
        } catch {
            return false;
        }
    }
    return false;
}

function emailParts(job) {
    const p = job.output_payload || {};
    if (job.job_type === 'rerun_coworker') {
        try {
            const r = require('./rerun').parseRerunEmailDraft(job);
            if (r.isEmail) return { to: r.to, cc: String(r.cc || p.cc || '').trim(), subject: r.subject, body: r.body };
        } catch {
            /* fall through */
        }
    }
    return {
        to: String(p.to || p.recipientEmail || p.recipientName || '').trim(),
        cc: String(p.cc || '').trim(),
        subject: String(p.subject || job.title || '').trim(),
        body: String(p.body || job.output_markdown || '').trim(),
    };
}

function approvalTarget(job) {
    const p = job.output_payload || {};
    if (isEmailJob(job)) return emailParts(job).to;
    if (job.job_type === 'slack_message') return String(p.recipientName || p.slackHandle || p.recipientQuery || '').trim();
    if (job.job_type === 'blog_post') return `843fc.org/blog/${p.slug || ''}`;
    if (job.job_type === 'social_schedule') return 'RobinReach';
    if (job.job_type === 'director_rule_proposal') return p.centerLabel || '';
    if (job.job_type === REPORT_DISPATCH_JOB_TYPE) {
        const n = Array.isArray(p.centers) ? p.centers.length : 0;
        return `${p.includeMasterOps === true ? '#t90-master-ops + ' : ''}${n} center channel${n === 1 ? '' : 's'}`;
    }
    if (job.job_type === 'social_reply') {
        const who = p.senderHandle ? `@${p.senderHandle}` : p.senderName || 'unknown';
        return `${who} (${socialChannelLabel(p)})`;
    }
    return '';
}

/** e.g. "Bluesky DM", "IG Comment", "Bluesky Mention". */
function socialChannelLabel(p) {
    const platform = p.platform === 'instagram' ? 'IG' : 'Bluesky';
    const kind = p.channelType === 'dm' ? 'DM' : p.channelType === 'comment' ? 'Comment' : 'Mention';
    return `${platform} ${kind}`;
}

function igWindowCountdown(p) {
    const expires = Date.parse(p.windowExpiresAt || p.target?.windowExpiresAt || '');
    if (!Number.isFinite(expires)) return '⛔ IG 24h messaging window unknown — reply manually if sending fails.';
    const ms = expires - Date.now();
    if (ms <= 0) return '⛔ IG 24h messaging window has closed — approving will fail; reply manually in Instagram.';
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    return `⏳ IG 24h messaging window: ${h}h ${m}m left (closes ${new Date(expires).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;
}

function liturgyDateLabel(job) {
    const p = job.output_payload || {};
    const fromTitle = /Daily Liturgy\s+—\s+(.+)$/.exec(String(job.title || ''))?.[1];
    return String(p.dateLabel || fromTitle || p.dateIso || p.briefDate || String(job.created_at || '').slice(0, 10) || '').trim();
}

function approvalCardName(job) {
    if (job.job_type === LITURGY_JOB_TYPE) return `🌅 Daily Liturgy — ${liturgyDateLabel(job)}`.trim().slice(0, 250);
    if (job.job_type === DAILY_CHANGELOG_JOB_TYPE) return `🤖 K2 Daily Digest — ${changelogDateLabel(job)}`.trim().slice(0, 250);
    const target = approvalTarget(job);
    const title = String(job.title || job.output_payload?.title || 'Untitled').replace(/\s+/g, ' ').trim();
    return `[${job.job_type}] ${title}${target ? ` → ${target}` : ''}`.slice(0, 250);
}

function changelogDateLabel(job) {
    const p = job.output_payload || {};
    const fromTitle = /(?:K2 Daily (?:Digest|Update)|Daily Changelog)\s+—\s+(.+)$/i.exec(String(job.title || ''))?.[1];
    return String(p.dateLabel || fromTitle || p.changelogDate || String(job.created_at || '').slice(0, 10) || '').trim();
}

function changelogCardDesc(job) {
    const footer = [
        '',
        '---',
        '✅ Check off this card (mark complete) or move it to **Done** to acknowledge today\'s K2 Daily Digest.',
        '💬 **Comment `@ai <question>`** to ask about any K2 chat, change, or open loop in today\'s K2 Daily Digest.',
        `jobId: ${job.id}`,
    ].join('\n');
    let body = String(job.output_markdown || '(nothing recorded in today\'s K2 Daily Digest)').trim();
    if (body.length + footer.length > LITURGY_CARD_DESC_LIMIT) {
        const room = LITURGY_CARD_DESC_LIMIT - footer.length - 60;
        const cut = body.slice(0, room).lastIndexOf('\n');
        body = `${body.slice(0, cut > 0 ? cut : room)}\n\n_(truncated — run \`node daily-changelog.js --preview\` for the full list)_`;
    }
    return `${body}\n${footer}`;
}

function liturgyCardDesc(job) {
    const footer = [
        '',
        '---',
        '✅ Check off this card (mark complete) or move it to **Done** to mark today\'s liturgy as read.',
        '💬 **Plain comment** to note a reflection · **Comment `@ai <question>`** to ask about today\'s readings.',
        `jobId: ${job.id}`,
    ].join('\n');
    let body = String(job.output_markdown || '(liturgy unavailable — open the LiturgyApp)').trim();
    if (body.length + footer.length > LITURGY_CARD_DESC_LIMIT) {
        // Only ever cut at a paragraph boundary — never mid-sentence.
        const room = LITURGY_CARD_DESC_LIMIT - footer.length - 60;
        const cut = body.slice(0, room).lastIndexOf('\n\n');
        body = `${body.slice(0, cut > 0 ? cut : room)}\n\n_(continued in the LiturgyApp)_`;
    }
    return `${body}\n${footer}`;
}

function quoteBlock(text) {
    return `> ${String(text || '').trim().replace(/\n/g, '\n> ')}`;
}

function isOutboundRerunHandoff(p) {
    return (
        Boolean(String(p.mcpTool || '').trim()) ||
        Object.prototype.hasOwnProperty.call(p, 'rerunWebhookUrl') ||
        Boolean(String(p.webhookUrl || '').trim())
    );
}

/** "If Approved" for deliverables that fall through to the generic preview (mirrors agent-worker.js). */
function fallthroughIfApproved(job) {
    const p = job.output_payload || {};
    switch (job.job_type) {
        case 'rerun_coworker':
            if (isAppSumoScoutJob(job)) return 'Queues Claude Code build(s) for the "Build Free With Claude Code" item(s); each diff returns here for commit approval.';
            if (isOutboundRerunHandoff(p)) return `Triggers the Rerun coworker handoff${p.coworkerName ? ` (${p.coworkerName})` : ''}.`;
            if (/\b(synapse|book|chapter)\b/i.test(job.title || '')) return 'Saves this deliverable to Apple Notes (SYNAPSE Book) and marks it reviewed.';
            if (p.saveToAppleNotes === true) return 'Saves this deliverable to Apple Notes (AI CEO / Rerun) and marks it reviewed.';
            return 'Marks this deliverable reviewed/acknowledged (nothing is sent).';
        case 'task_assist':
        case 'market_research':
            return 'Saves this deliverable to Apple Notes and marks it reviewed.';
        case 'knowledge_promote':
            return `Writes the target file${p.targetPath ? ` \`${p.targetPath}\`` : ''}${p.targetRepo ? ` in \`${p.targetRepo}\`` : ''} (local commit, no push).`;
        case 'plan_venture':
            return 'Creates the selected human tasks, queues the selected next agent jobs, and saves the plan to Apple Notes.';
        case 'lead_search':
            return 'Saves the lead table to Apple Notes and stages personalized outreach drafts (each needs its own approval before sending).';
        default:
            return '';
    }
}

function approvalCardDesc(job) {
    if (job.job_type === LITURGY_JOB_TYPE) return liturgyCardDesc(job);
    if (job.job_type === DAILY_CHANGELOG_JOB_TYPE) return changelogCardDesc(job);
    const p = job.output_payload || {};
    const parts = [];
    // Deterministic: derived from job.created_at only (never "now"), so refreshes stay quiescent.
    const createdEt = formatEtDateTime(job.created_at);
    if (isEmailJob(job)) {
        const e = emailParts(job);
        if (p.source === 'crowded_donation') {
            parts.push(
                `**Why Drafted:** New 843FC Crowded contribution — $${p.amount || '?'} from ${p.donorName || 'donor'}${p.contributionDate ? ` (${p.contributionDate})` : ''} · receipt ${p.receiptNo || ''} attached.`
            );
        } else if (job.job_type === 'email_outreach') {
            parts.push(`**Why Drafted:** ${p.letterlyNoteId ? `Letterly Voice Note #${p.letterlyNoteId}` : 'Outreach Request'}`);
            if (p.verbatimQuote) parts.push('**Your Verbatim Voice Note:**', `> "${String(p.verbatimQuote).trim().replace(/\n/g, '\n> ')}"`);
        } else if (p.source === 'turn90_followup_nudge') {
            parts.push(
                `**Why This Card Exists:** Unanswered Sent-Email Follow-Up — you emailed this thread and haven't heard back${p.inboundSummary ? ` (${p.inboundSummary})` : ''}.`
            );
        } else if (job.job_type === 'email_draft' || p.classification || p.source === 'turn90_email_triage') {
            const why = [p.classification, p.classificationReason || p.reason].filter(Boolean).join(' — ');
            parts.push(`**Why This Card Exists:** Inbound Turn90 Email needing reply${why ? ` (${why})` : ''}.`);
        } else {
            parts.push(`**Why This Card Exists:** Email draft from ${job.job_type === 'rerun_coworker' ? `Rerun Coworker (${p.coworkerName || 'Scheduled'})` : job.job_type}.`);
        }
        if (createdEt) parts.push(`**Created:** ${createdEt}`);
        parts.push(
            job.job_type === 'email_outreach'
                ? `**If Approved:** Sends this email via Gmail${p.accountEmail ? ` (${p.accountEmail})` : ''}${
                      Array.isArray(p.attachments) && p.attachments.length ? ` with ${p.attachments.length} attachment(s)` : ''
                  }.`
                : `**If Approved:** Sends this email${e.cc ? ' (Reply-All including CC)' : ''} via Gmail (${p.accountEmail || p.account || 'justin@turnninety.com'}).`,
            ''
        );
        if (p.inboundFrom) parts.push(`**From:** ${p.inboundFrom}`);
        if (p.inboundDate) parts.push(`**Received:** ${p.inboundDate}`);
        parts.push(`**To:** ${e.to || '(no recipient yet)'}`);
        if (e.cc) parts.push(`**CC (Reply All):** ${e.cc}`);
        parts.push(`**Subject:** ${e.subject || '(none)'}`);
        const attachmentNames = (Array.isArray(p.attachments) ? p.attachments : [])
            .map((a) => (a && (a.filename || (a.filePath && path.basename(String(a.filePath))))) || '')
            .filter(Boolean);
        if (attachmentNames.length) parts.push(`**Attachments:** ${attachmentNames.join(', ')}`);
        if (p.inboundSummary) parts.push(`**Summary:** ${p.inboundSummary}`);
        if (p.inboundExcerpt) {
            parts.push('', '**Inbound message:**', `> ${String(p.inboundExcerpt).slice(0, 3500).replace(/\n/g, '\n> ')}`);
        }
        parts.push('', '---', '', '**Drafted Reply:**', '', e.body || '(empty draft)');
    } else if (job.job_type === 'slack_message') {
        if (p.source === 'turn90_calendar_followup') {
            parts.push(
                `**Why Drafted:** Turn90 calendar event **"${p.eventSummary || 'event'}"** (${
                    Array.isArray(p.calendars) && p.calendars.length ? p.calendars.join(', ') : 'Turn90 Calendar'
                }) ended ${formatEtDateTime(p.eventEnd?.dateTime || p.eventEnd?.date || p.eventEnd) || '(time unknown)'}.`
            );
        } else if (p.verbatimQuote || p.letterlyNoteId) {
            parts.push(`**Why Drafted:** Letterly Voice Note #${p.letterlyNoteId || '?'}`);
            if (p.verbatimQuote) parts.push('**Your Verbatim Words:**', `> "${String(p.verbatimQuote).trim().replace(/\n/g, '\n> ')}"`);
        } else if (p.source === 'recurring_staff_checkin') {
            parts.push(`**Why Drafted:** Recurring staff check-in — ${p.checkinLabel || p.checkinId || 'scheduled'}${p.periodKey ? ` (${p.periodKey})` : ''}.`);
        } else if (p.sourceJobId) {
            parts.push(`**Why Drafted:** Staged follow-up from ${p.sourceLabel || 'Daily / L10 Brief'}${p.sourceText ? ` ("${p.sourceText}")` : ''}.`);
        }
        if (createdEt) parts.push(`**Created:** ${createdEt}`);
        parts.push(
            `**If Approved:** Sends this Slack DM${p.filePath ? ` + file (${path.basename(String(p.filePath))})` : ''} to ${p.recipientName || 'recipient'}.`,
            ''
        );
        parts.push(`**Slack to:** ${p.recipientName || '(no recipient yet)'}`);
        if (p.filePath) parts.push(`**Attachment:** ${path.basename(String(p.filePath))}`);
        if (p.resolveError) parts.push(`⚠️ Recipient not resolved (${p.resolveError}) — edit in the webapp before approving.`);
        parts.push('', '---', '', String(p.messageText || job.prompt || '(empty draft)'));
    } else if (job.job_type === 'blog_post' || job.job_type === 'social_schedule') {
        parts.push(`**Title:** ${p.title || job.title || '(untitled)'}`);
        if (p.slug) parts.push(`**Path:** /blog/${p.slug}`);
        if (p.excerpt) parts.push(`**Excerpt:** ${p.excerpt}`);
        const body = String(p.contentMarkdown || '').trim();
        if (body) parts.push('', '---', '', body.slice(0, 5000));
        const posts = (Array.isArray(p.robinReachPosts) ? p.robinReachPosts : []).filter((x) => x && x.content);
        if (posts.length) {
            parts.push('', `**RobinReach (${posts.length} posts):**`);
            posts.slice(0, 10).forEach((x, i) => parts.push(`${i + 1}. ${x.slotLabel ? `*${x.slotLabel}* — ` : ''}${String(x.content).replace(/\s+/g, ' ').slice(0, 300)}`));
        }
    } else if (job.job_type === REPORT_DISPATCH_JOB_TYPE) {
        const ra = require('./report-approval');
        const isPreOrientation = p.subType === ra.SUBTYPE_PRE_ORIENTATION;
        parts.push(
            `**Report:** ${isPreOrientation ? `Pre-Orientation Gate 1 & Queue Check (${p.mode || 'manual'})` : 'Daily Supervision Flags & Classroom Evals'} — ${p.reportDate || '?'}`
        );
        if (createdEt) parts.push(`**Created:** ${createdEt}`);
        parts.push(
            isPreOrientation
                ? '**If Approved:** Posts the Pre-Orientation cards to the listed center ops channels (statewide roll-up → #t90-reentry-nav-ops if listed).'
                : '**If Approved:** Posts the Master Ops Roll-Up (if yes) and each listed center\'s flag card (+ classroom eval if yes) to its #t90-*-ops channel.',
            '_Edit the control line(s) below right here in the card (yes/no, center names), then move to Approved / Send._',
            '',
            ...ra.buildReportControlLines(p),
            '',
            '---',
            '',
            String(p.summaryMarkdown || '').trim() || '_(no summary)_'
        );
    } else if (job.job_type === 'letterly_todo_proposals') {
        parts.push(
            `**Letterly:** ${p.recordingTitle || job.title || ''}${p.recordedAtEt ? ` (recorded ${p.recordedAtEt})` : ''}`,
            `**Captured:** ${createdEt || '(unknown)'} · **If Approved:** Adds all pending item(s) below to your tasks & Apple Reminders.`,
            ''
        );
        for (const t of (Array.isArray(p.proposedTasks) ? p.proposedTasks : []).filter((x) => x && x.status === 'pending')) {
            const q = String(t.verbatimQuote || '').trim();
            // Cut at a word boundary so quotes never end mid-word.
            const shown = q.length > 1000 ? `${q.slice(0, 1000).replace(/\s+\S*$/, '')}…` : q;
            parts.push(`- **${t.title}** — "${shown}"`);
        }
    } else if (job.job_type === 'code_change') {
        const perfaiAlert = p.source === 'perfai_security' && p.perfaiAlert === true;
        parts.push(
            `**Origin:** ${p.letterlyNoteId ? `Letterly Voice Note #${p.letterlyNoteId}` : perfaiAlert ? 'PerfAI Security alert' : 'AI Builder'} · **Created:** ${createdEt || '(unknown)'}`,
            '',
            '**Your Original Request (Verbatim):**',
            `> ${String(p.verbatimSpec || job.prompt || '').slice(0, 1500).replace(/\n/g, '\n> ')}`,
            '',
            perfaiAlert
                ? '**If Approved:** Queues one Claude Code remediation build per affected repo (each returns here as its own diff card). Nothing is committed from this alert.'
                : `**If Approved:** Commits the working-tree diff in \`${p.targetRepo || 'repo'}\`${p.pushOnApprove ? ' and pushes to origin' : ' locally'}.`,
            '',
            '---',
            '',
            String(job.output_markdown || '(no preview)')
        );
    } else if (job.job_type === 'director_rule_proposal') {
        parts.push(
            `**Center:** ${p.centerLabel || '?'}`,
            `**Proposed by:** Slack user ${p.directorUserId || '?'}`,
            `**Scope:** ${p.ruleScope || 'both'}`,
            ...(Array.isArray(p.suppressCategories) && p.suppressCategories.length ? [`**Stops flagging:** ${p.suppressCategories.join(', ')}`] : []),
            '',
            '---',
            '',
            '**Proposed rule:**',
            String(p.ruleText || ''),
            '',
            "**Director's original message (verbatim):**",
            `> ${String(p.originalText || job.prompt || '').replace(/\n/g, '\n> ')}`
        );
        if (p.mentionsModule7) parts.push('', '⚠️ Turn90 has Modules 1–6, 8, and 9 only — there is no Module 7.');
    } else if (job.job_type === 'social_reply') {
        const type = p.channelType === 'dm' ? 'DM' : p.channelType === 'comment' ? 'Comment' : 'Mention';
        const from = [p.senderName, p.senderHandle ? `@${p.senderHandle}` : ''].filter(Boolean).join(' / ') || '(unknown)';
        const ctx = p.context || {};
        parts.push(
            `**Platform:** ${p.platform === 'instagram' ? 'Instagram' : 'Bluesky'}`,
            `**Type:** ${type}${['reply', 'quote'].includes(p.channelType) ? ` (${p.channelType})` : ''}`,
            `**From:** ${from}`
        );
        if (ctx.postUrl || ctx.permalink) parts.push(`**Post:** ${ctx.postUrl || ctx.permalink}`);
        if (ctx.thread) parts.push(`**Thread:** ${ctx.thread}`);
        if (ctx.inReplyToText) parts.push(`**Replying to our post:** ${String(ctx.inReplyToText).replace(/\s+/g, ' ').slice(0, 300)}`);
        if (ctx.postCaption) parts.push(`**On our post:** ${String(ctx.postCaption).replace(/\s+/g, ' ').slice(0, 300)}`);
        if (p.platform === 'instagram' && p.channelType === 'dm') parts.push(igWindowCountdown(p));
        if (p.classification) {
            parts.push(`**Triage:** ${p.classification.category || '?'} — ${p.classification.reason || ''}${p.escalationReason ? ` (${p.escalationReason})` : ''}`);
        }
        parts.push(
            '',
            '**Inbound message (verbatim):**',
            `> ${String(p.inboundText || job.prompt || '').replace(/\n/g, '\n> ')}`,
            '',
            '---',
            '',
            '**Drafted reply:**',
            String(p.replyText || '(empty — comment on this card to draft one)')
        );
        if (require('./social-responder').hasBannedTerms(p.replyText)) {
            parts.push('', '⚠️ Draft contains a banned 843 FC term (sponsor*/backline) — sending will be blocked.');
        }
    } else {
        const ctx = ['**Card Context**'];
        if (p.letterlyNoteId || p.verbatimQuote) {
            ctx.push(`**Origin:** Letterly Voice Note #${p.letterlyNoteId || '?'}`);
            if (p.verbatimQuote) ctx.push('**Your Verbatim Request:**', `> "${String(p.verbatimQuote).trim().replace(/\n/g, '\n> ')}"`);
        } else if (job.job_type === 'rerun_coworker') {
            ctx.push(`**Origin:** Rerun Coworker (${p.coworkerName || 'Scheduled'})`);
        } else if (job.prompt && String(job.prompt).trim() !== String(job.output_markdown || '').trim()) {
            ctx.push('**Origin:** Prompt:', quoteBlock(String(job.prompt).slice(0, 600)));
        }
        if (createdEt) ctx.push(`**Created:** ${createdEt}`);
        const ifApproved = fallthroughIfApproved(job);
        if (ifApproved) ctx.push(`**If Approved:** ${ifApproved}`);
        if (ctx.length > 1) parts.push(...ctx, '', '---', '');
        parts.push(String(job.output_markdown || job.prompt || '(no preview)'));
    }
    if (Array.isArray(p.trelloFeedback) && p.trelloFeedback.length) {
        parts.push('', '**Your Trello feedback so far:**', ...p.trelloFeedback.slice(-5).map((f) => `- ${f.at?.slice(0, 16) || ''} ${f.text}`));
    }
    const footer = [
        '',
        '---',
        isAppSumoScoutJob(job)
            ? 'Move to **Approved / Send** to queue Claude Code build(s) · **Plain comment** to narrow/edit what gets built · **Comment `@ai <question>`** to ask a question without changing the card · Archive to skip.'
            : 'Move to **Approved / Send** to approve · Archive to reject · **Plain comment** to revise draft · **Comment `@ai <question>`** to ask a question without changing the draft.',
        `jobId: ${job.id}`,
    ].join('\n');
    let body = parts.join('\n');
    if (body.length + footer.length > APPROVAL_CARD_DESC_LIMIT) body = `${body.slice(0, APPROVAL_CARD_DESC_LIMIT - footer.length - 40)}\n\n…(truncated — full draft in the webapp)`;
    return `${body}\n${footer}`;
}

async function fetchJobsByIds(sb, ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += 100) {
        const { data, error } = await sb
            .from('agent_jobs')
            .select('id, job_type, title, prompt, status, output_markdown, output_payload, revision_feedback, execution_error, created_at, updated_at')
            .in('id', ids.slice(i, i + 100));
        if (error) throw new Error(error.message);
        for (const row of data || []) out.set(String(row.id), row);
    }
    return out;
}

/** Approve a needs_approval job (atomic), execute it inline (up to 45s) and return the fresh row. */
async function approveAndExecuteJob(jobId, { sb = supabase, executeInline = true } = {}) {
    const { data, error } = await sb
        .from('agent_jobs')
        .update({ status: 'approved', updated_at: new Date().toISOString() })
        .eq('id', jobId)
        .eq('status', 'needs_approval')
        .select('*');
    if (error) throw new Error(error.message);
    const row = data && data[0];
    if (!row) return null;
    if (executeInline) {
        try {
            const worker = require('./agent-worker');
            const run = worker.executeApprovedJob || worker.drainAgentJobs;
            const timeout = new Promise((resolve) => setTimeout(resolve, 45_000));
            await Promise.race([
                Promise.resolve(run(row)).catch((e) => console.error('[Trello Approvals] Execute failed:', e.message || e)),
                timeout,
            ]);
            const { data: fresh } = await sb
                .from('agent_jobs')
                .select('id, job_type, title, status, execution_result, execution_error')
                .eq('id', jobId)
                .limit(1);
            if (fresh && fresh[0]) return fresh[0];
        } catch (e) {
            console.error('[Trello Approvals] Could not load agent-worker:', e.message || e);
        }
    }
    return row;
}

function summarizeExecutedAction(job) {
    const res = job?.execution_result || {};
    const p = job?.output_payload || {};
    if (job?.job_type === LITURGY_JOB_TYPE || res.action === 'liturgy_brief_read') {
        return `${BOT_COMMENT_PREFIX} Daily Liturgy marked read${p.dateLabel ? ` (${p.dateLabel})` : ''}. 🙏`;
    }
    if (res.action === 'slack_file_sent') return `${BOT_COMMENT_PREFIX} Uploaded ${res.filename || 'attachment'} to ${res.recipientName || res.channel || 'Slack'}.`;
    if (res.action === 'slack_sent') return `${BOT_COMMENT_PREFIX} Sent Slack message to ${res.recipientName || res.channel || 'recipient'}.`;
    if (res.action === 'email_sent' || res.action === 'gmail_sent') {
        return `${BOT_COMMENT_PREFIX} Sent email to ${res.to || 'recipient'}${res.cc ? ` (CC: ${res.cc})` : ''}.`;
    }
    if (res.action === 'saved_to_notes') return `${BOT_COMMENT_PREFIX} Saved digest to Apple Notes.`;
    if (res.action === 'social_reply_sent') return `${BOT_COMMENT_PREFIX} Sent ${res.platform || 'social'} reply to ${res.recipient || 'sender'}.`;
    if (res.action === 'report_dispatched') {
        const where = [res.masterOps ? '#t90-master-ops' : '', ...(Array.isArray(res.posted) ? res.posted : [])].filter(Boolean);
        return `${BOT_COMMENT_PREFIX} Report dispatched${where.length ? ` to ${where.join(', ')}` : ''}${res.errors?.length ? ` · ⚠️ ${res.errors.length} error(s)` : ''}.`;
    }
    if (job?.job_type === DAILY_CHANGELOG_JOB_TYPE || res.action === 'daily_changelog_read') return `${BOT_COMMENT_PREFIX} Today's K2 Daily Digest acknowledged.`;
    if (res.action === 'director_rule_approved') return `${BOT_COMMENT_PREFIX} Applied Center Ops coaching rule.`;
    if (res.action === 'blog_published') return `${BOT_COMMENT_PREFIX} Published post${p.slug ? ` (/blog/${p.slug})` : ''}.`;
    if (res.action === 'appsumo_builds_queued') {
        return `${BOT_COMMENT_PREFIX} Queued ${res.queuedCount || 1} Claude Code build(s): ${(res.queuedTitles || []).join(', ')}. Finished diff(s) will land in Needs Approval (1-Tap) for commit.`;
    }
    if (res.action === 'appsumo_acknowledged' || res.action === 'acknowledged') return `${BOT_COMMENT_PREFIX} Marked reviewed.`;
    return `${BOT_COMMENT_PREFIX} Executed (${res.action || 'done'}).`;
}

function editableFields(job) {
    const p = job.output_payload || {};
    if (isEmailJob(job)) {
        const e = emailParts(job);
        return { to: e.to, cc: e.cc, subject: e.subject, body: e.body };
    }
    if (job.job_type === 'slack_message') return { messageText: String(p.messageText || job.prompt || '') };
    if (job.job_type === 'director_rule_proposal') return { ruleText: String(p.ruleText || '') };
    if (job.job_type === 'social_reply') return { replyText: String(p.replyText || '') };
    if (job.job_type === 'blog_post' || job.job_type === 'social_schedule') return { title: String(p.title || job.title || ''), excerpt: String(p.excerpt || '') };
    if (job.job_type === REPORT_DISPATCH_JOB_TYPE) {
        const ra = require('./report-approval');
        const centers = (Array.isArray(p.centers) ? p.centers : []).join(', ');
        if (p.subType === ra.SUBTYPE_PRE_ORIENTATION) return { centers };
        return { includeMasterOps: p.includeMasterOps === false ? 'no' : 'yes', centers, includeClassroomEvals: p.includeClassroomEvals === false ? 'no' : 'yes' };
    }
    // Non-email rerun_coworker deliverables (incl. AppSumo Scout): revise the markdown body in place.
    if (job.job_type === 'rerun_coworker') return { output_markdown: String(job.output_markdown || '') };
    return null;
}

// ---------------------------------------------------------------------------
// In-card edits (Trello → Supabase). Justin can edit the draft directly in the card description; those
// edits are parsed deterministically per job type and written back to agent_jobs BEFORE the card is
// refreshed or the job is approved/executed, so Trello edits always win over the stale Supabase draft.
// ---------------------------------------------------------------------------

/** Line-ending / trailing-whitespace insensitive text normalization used for hashing and field compares. */
function normalizeCardText(text) {
    return String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((l) => l.replace(/[ \t ]+$/, ''))
        .join('\n')
        .trim();
}

/** SHA-256 of the normalized, trimmed card description. */
function hashCardDesc(text) {
    return crypto.createHash('sha256').update(normalizeCardText(text), 'utf8').digest('hex');
}

/** Undo Trello editor re-serialization: backslash escapes and auto-linked emails/URLs. */
function unescapeTrelloMarkdown(text) {
    return String(text ?? '')
        .replace(/\[([^\]\n]+)\]\(mailto:[^)\s]+\)/gi, '$1')
        .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gi, (m, label, url) => (label.trim() === url.trim() ? url : m))
        .replace(/<mailto:([^>\s]+)>/gi, '$1')
        .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');
}

/** Card description with the machine footer (approve/reject/jobId line) and the "feedback so far" trailer removed. */
function stripApprovalCardFooter(cardDesc) {
    let s = String(cardDesc ?? '').replace(/\r\n?/g, '\n');
    const footer = /\n*---\n+(?:Move to \*\*Approved \/ Send\*\*|✅ Check off)[\s\S]*$/.exec(s);
    if (footer) s = s.slice(0, footer.index);
    s = s.replace(/^\s*jobId:\s*[0-9a-f-]{36}\s*$/gim, '');
    const fb = s.search(/\n?\*\*Your Trello feedback so far:\*\*/);
    if (fb >= 0) s = s.slice(0, fb);
    return s.replace(/\s+$/, '');
}

const TRUNCATED_MARKER_RE = /\n*…\(truncated — full draft in the webapp\)\s*$/;

function headerValue(text, labelRe) {
    const m = new RegExp(`^\\s*\\*\\*${labelRe}:\\*\\*[ \\t]*(.*)$`, 'im').exec(text);
    return m ? unescapeTrelloMarkdown(m[1]).trim() : null;
}

function cleanPlaceholder(value, placeholders) {
    const v = String(value ?? '').trim();
    return placeholders.some((ph) => v === ph) ? '' : v;
}

/** Text after the first line matching labelLineRe (e.g. "**Drafted Reply:**"), blank edges stripped. */
function textAfterLabel(text, labelLineRe) {
    const m = labelLineRe.exec(text);
    if (!m) return null;
    return text.slice(m.index + m[0].length).replace(/^\s*\n/, '').replace(/^\n+/, '').replace(/\s+$/, '');
}

function sameText(a, b) {
    return normalizeCardText(a) === normalizeCardText(b);
}

/**
 * Parse Justin's in-card edits for job.job_type. Returns null when nothing editable changed, otherwise
 * { patch: { output_payload, output_markdown }, changedFields: string[] }.
 */
function extractEditedDraftFromCardDesc(job, cardDesc) {
    if (!job || TODAY_READONLY_JOB_TYPES.has(job.job_type)) return null;
    const raw = stripApprovalCardFooter(cardDesc);
    if (!raw.trim()) return null;
    const truncated = TRUNCATED_MARKER_RE.test(raw);
    const text = raw.replace(TRUNCATED_MARKER_RE, '');
    const p = { ...(job.output_payload || {}) };
    const changed = [];
    let outputMarkdown;

    if (isEmailJob(job)) {
        const current = emailParts(job);
        const replyIdx = text.search(/^\s*\*\*Drafted Reply:\*\*\s*$/im);
        const head = replyIdx >= 0 ? text.slice(0, replyIdx) : text;
        const to = headerValue(head, 'To');
        const cc = headerValue(head, 'CC(?: \\(Reply All\\))?');
        const subject = headerValue(head, 'Subject');
        const body = replyIdx >= 0 ? textAfterLabel(text, /^\s*\*\*Drafted Reply:\*\*\s*$/im) : null;
        const next = { ...current };
        if (to !== null) next.to = cleanPlaceholder(to, ['(no recipient yet)']);
        // A removed CC line means "no CC" only when the card previously showed one.
        if (cc !== null) next.cc = cc;
        else if (current.cc && to !== null) next.cc = '';
        if (subject !== null) next.subject = cleanPlaceholder(subject, ['(none)']);
        if (body !== null && !truncated) next.body = cleanPlaceholder(body, ['(empty draft)']);
        for (const k of ['to', 'cc', 'subject', 'body']) if (!sameText(next[k], current[k])) changed.push(k);
        if (!changed.length) return null;
        p.to = next.to;
        p.cc = next.cc;
        p.subject = next.subject;
        p.body = normalizeCardText(next.body);
        p.editedInTrello = true;
        outputMarkdown = `**To:** ${p.to}${p.cc ? `\n**CC:** ${p.cc}` : ''}\n**Subject:** ${p.subject}\n\n---\n\n${p.body}`;
    } else if (job.job_type === 'slack_message') {
        const recipient = headerValue(text, 'Slack to');
        const toIdx = text.search(/^\s*\*\*Slack to:\*\*/im);
        let message = null;
        if (toIdx >= 0) {
            const after = text.slice(toIdx);
            const sep = /\n---[ \t]*\n/.exec(after);
            if (sep) message = after.slice(sep.index + sep[0].length).replace(/^\n+/, '').replace(/\s+$/, '');
        }
        const currentRecipient = String(p.recipientName || '').trim();
        const currentMessage = String(p.messageText || job.prompt || '');
        if (recipient !== null) {
            const r = cleanPlaceholder(recipient, ['(no recipient yet)']);
            if (r && !sameText(r, currentRecipient)) {
                p.recipientName = r;
                p.recipientQuery = r;
                p.recipientEdited = true;
                p.resolveError = null; // agent-worker re-resolves the edited recipient at send time
                changed.push('recipientName');
            }
        }
        if (message !== null && !truncated) {
            const m = cleanPlaceholder(message, ['(empty draft)']);
            if (!sameText(m, currentMessage)) {
                p.messageText = normalizeCardText(m);
                changed.push('messageText');
            }
        }
        if (!changed.length) return null;
        outputMarkdown = `**Slack DM to:** ${p.recipientName || '_(no recipient yet)_'}${p.resolveError ? ' _(recipient not resolved — edit before approving)_' : ''}\n\n---\n\n${p.messageText || ''}`;
    } else if (job.job_type === 'social_reply') {
        let reply = textAfterLabel(text, /^\s*\*\*Drafted reply:\*\*\s*$/im);
        if (reply === null || truncated) return null;
        reply = reply.replace(/\n*⚠️ Draft contains a banned[^\n]*$/, '').trim();
        reply = cleanPlaceholder(reply, ['(empty — comment on this card to draft one)']);
        if (sameText(reply, p.replyText || '')) return null;
        p.replyText = normalizeCardText(reply);
        changed.push('replyText');
        outputMarkdown = require('./social-responder').buildSocialReplyMarkdown(p);
    } else if (job.job_type === 'director_rule_proposal') {
        const m = /^\s*\*\*Proposed rule:\*\*\s*$([\s\S]*?)^\s*\*\*Director's original message \(verbatim\):\*\*/im.exec(text);
        if (!m) return null;
        const rule = m[1].trim();
        if (!rule || sameText(rule, p.ruleText || '')) return null;
        p.ruleText = normalizeCardText(rule);
        changed.push('ruleText');
        outputMarkdown = job.output_markdown;
    } else if (job.job_type === 'blog_post' || job.job_type === 'social_schedule') {
        const title = headerValue(text, 'Title');
        const excerpt = headerValue(text, 'Excerpt');
        let body = null;
        const sep = /\n---[ \t]*\n/.exec(text);
        if (sep) {
            body = text.slice(sep.index + sep[0].length);
            const rr = body.search(/\n?\*\*RobinReach \(/);
            if (rr >= 0) body = body.slice(0, rr);
            body = body.replace(/^\n+/, '').replace(/\s+$/, '');
        }
        if (title !== null) {
            const t = cleanPlaceholder(title, ['(untitled)']);
            if (t && !sameText(t, p.title || job.title || '')) {
                p.title = t;
                changed.push('title');
            }
        }
        if (excerpt !== null && !sameText(excerpt, p.excerpt || '')) {
            p.excerpt = excerpt;
            changed.push('excerpt');
        }
        const currentBody = String(p.contentMarkdown || '').trim();
        if (body !== null && currentBody && !truncated) {
            // The card shows at most the first 5,000 chars; keep the hidden tail so edits never drop content.
            const shown = currentBody.slice(0, 5000);
            if (!sameText(body, shown)) {
                p.contentMarkdown = `${normalizeCardText(body)}${currentBody.length > 5000 ? currentBody.slice(5000) : ''}`;
                changed.push('contentMarkdown');
            }
        }
        if (!changed.length) return null;
        outputMarkdown = job.output_markdown;
    } else if (job.job_type === REPORT_DISPATCH_JOB_TYPE) {
        const ra = require('./report-approval');
        const controls = ra.parseReportControls(text, p.subType || ra.SUBTYPE_DAILY);
        for (const [k, v] of Object.entries(controls)) {
            const cur = k === 'centers' ? (Array.isArray(p.centers) ? p.centers : []) : p[k] !== false;
            if (JSON.stringify(cur) !== JSON.stringify(v)) {
                p[k] = v;
                changed.push(k);
            }
        }
        if (!changed.length) return null;
        outputMarkdown = ra.buildReportDispatchMarkdown(p);
    } else {
        return null;
    }

    return { patch: { output_payload: p, output_markdown: outputMarkdown ?? job.output_markdown }, changedFields: changed };
}

/**
 * Reconcile one approval card's description with Supabase. Returns true when the card must be LEFT AS-IS
 * (Justin's in-card edits were just synced to Supabase, or were synced on a prior tick), false when the
 * card should be refreshed from Supabase.
 *
 * opts.stillPending — card still sits in Needs Approval (1-Tap). false when it was moved to Approved / Send / Done.
 * opts.onRecord(jobId, { descHash, jobUpdatedAt, edited? }) — persist synced state (defaults to trello-map.json).
 */
async function syncCardEditsToSupabaseIfEdited(sb, job, card, syncedState, opts = {}) {
    const { stillPending = true, onRecord = null } = opts;
    if (!job || !card || TODAY_READONLY_JOB_TYPES.has(job.job_type)) return false;
    const record = (entry) => {
        if (
            syncedState &&
            syncedState.descHash === entry.descHash &&
            syncedState.jobUpdatedAt === entry.jobUpdatedAt &&
            Boolean(syncedState.edited) === Boolean(entry.edited)
        ) {
            return;
        }
        if (typeof onRecord === 'function') onRecord(String(job.id), entry);
        else patchTrelloMap({ syncedCardStateByJobId: { [job.id]: entry } });
    };
    const expectedHash = hashCardDesc(approvalCardDesc(job));
    const cardHash = hashCardDesc(card.desc);
    const jobUpdatedAt = String(job.updated_at || '');
    if (cardHash === expectedHash) {
        record({ descHash: cardHash, jobUpdatedAt });
        return false;
    }
    // Card unchanged since our last sync, but Supabase moved on (@comment revision / webapp edit) → refresh Trello.
    if (stillPending && syncedState?.descHash === cardHash && syncedState?.jobUpdatedAt !== jobUpdatedAt) return false;

    const edits = extractEditedDraftFromCardDesc(job, card.desc);
    if (!edits) {
        // Already-synced edits (card still shows Justin's own wording) stay put; anything else gets refreshed.
        return Boolean(syncedState?.edited && syncedState.descHash === cardHash && syncedState.jobUpdatedAt === jobUpdatedAt);
    }
    const nowIso = new Date().toISOString();
    const update = {
        output_payload: edits.patch.output_payload,
        output_markdown: edits.patch.output_markdown,
        updated_at: nowIso,
    };
    const { data, error } = await sb.from('agent_jobs').update(update).eq('id', job.id).eq('status', 'needs_approval').select('id, updated_at');
    if (error) throw new Error(error.message);
    if (!data || !data.length) return false; // job left needs_approval meanwhile — nothing to sync
    job.output_payload = update.output_payload;
    job.output_markdown = update.output_markdown;
    job.updated_at = data[0].updated_at || nowIso;
    record({ descHash: cardHash, jobUpdatedAt: String(job.updated_at), edited: true });
    console.log(`[Trello Approvals] Synced in-card edits (${edits.changedFields.join(', ')}) for "${job.title}" → Supabase.`);
    return true;
}

/** Apply one Trello comment from Justin to a needs_approval job. Returns { updatedJob, revised, error }. */
async function applyCommentToJob(sb, job, commentText) {
    const p = { ...(job.output_payload || {}) };
    const nowIso = new Date().toISOString();
    const fields = editableFields(job);
    let revised = null;
    let reviseError = '';
    if (fields) {
        try {
            const { callGeminiWithRetry } = require('./gemini-helper');
            const prompt = `Revise this draft according to Justin's feedback. Change only what the feedback asks for; keep everything else verbatim (same voice, names, facts). Never invent facts. For Turn90 content: zero numeric classroom scores, and Turn90 has Modules 1–6, 8, and 9 only (no Module 7).${
                job.job_type === REPORT_DISPATCH_JOB_TYPE
                    ? '\nThis is a report dispatch control card. Yes/no fields must be exactly "yes" or "no". "centers" is a comma-separated list using only: Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program.'
                    : ''
            }${
                job.job_type === 'social_reply'
                    ? `\nThis is an 843 FC social media reply to this inbound message: """${String(p.inboundText || job.prompt || '').slice(0, 1500)}"""\nKeep it 1–3 short, warm, plain sentences with no hashtags. Never use sponsor, sponsors, sponsored, sponsorship, sponsorships, or backline (say "community support" or "player scholarships"). Never invent times, addresses, or dates. If replyText is empty, write it from Justin's feedback.`
                    : ''
            }${
                isEmailJob(job) && p.inboundExcerpt
                    ? `\nThis is an email reply. The inbound email it replies to (read-only context, do not edit): """${String(p.inboundExcerpt).slice(0, 2000)}"""\n"to" and "cc" are comma-separated email address lists. If Justin asks to remove CC recipients, return "cc" as an empty string "" (or with only the remaining addresses).`
                    : ''
            }${
                isAppSumoScoutJob(job)
                    ? '\nThis is an AppSumo Build-vs-Buy Scout card. Update the "Build Free With Claude Code" items to keep, remove, or modify the build specs according to Justin\'s comment so only what Justin wants built remains under "Build Free With Claude Code".'
                    : ''
            }

Current draft fields (JSON):
${JSON.stringify(fields, null, 2)}

Justin's feedback:
"""${String(commentText).slice(0, 4000)}"""

Return ONLY JSON with exactly the same keys: ${Object.keys(fields).join(', ')}.`;
            const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2 } }, 2);
            const s = String(res?.text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
            const a = s.indexOf('{');
            const b = s.lastIndexOf('}');
            const parsed = a >= 0 && b > a ? JSON.parse(s.slice(a, b + 1)) : null;
            if (parsed && typeof parsed === 'object') {
                revised = {};
                for (const k of Object.keys(fields)) if (typeof parsed[k] === 'string' && parsed[k].trim()) revised[k] = parsed[k].trim();
                // CC may be intentionally cleared to "" when Justin asks to drop CC recipients.
                if (isEmailJob(job) && typeof parsed.cc === 'string' && !parsed.cc.trim() && fields.cc) revised.cc = '';
                if (!Object.keys(revised).length) revised = null;
            }
        } catch (e) {
            reviseError = e.message || String(e);
        }
    }

    const patch = { updated_at: nowIso };
    if (revised) {
        if (isEmailJob(job)) {
            const current = emailParts(job);
            if (revised.to) p.to = revised.to;
            else if (job.job_type === 'rerun_coworker' || p.to) p.to = current.to;
            if (typeof revised.cc === 'string') p.cc = revised.cc;
            else if (current.cc) p.cc = current.cc;
            p.subject = revised.subject || current.subject;
            p.body = revised.body || current.body;
            patch.output_markdown = `**To:** ${p.to || current.to}${p.cc ? `\n**CC:** ${p.cc}` : ''}\n**Subject:** ${p.subject}\n\n---\n\n${p.body}`;
        } else if (job.job_type === 'slack_message') {
            p.messageText = revised.messageText || p.messageText;
            patch.output_markdown = `**Slack DM to:** ${p.recipientName || '_(no recipient yet)_'}${
                p.resolveError ? ' _(recipient not resolved — edit before approving)_' : ''
            }\n\n---\n\n${p.messageText}`;
        } else if (job.job_type === 'social_reply') {
            const sr = require('./social-responder');
            let text = revised.replyText || p.replyText || '';
            if (sr.hasBannedTerms(text)) text = sr.sanitizeBannedTerms(text);
            p.replyText = text;
            patch.output_markdown = sr.buildSocialReplyMarkdown(p);
        } else if (job.job_type === 'rerun_coworker' && typeof revised.output_markdown === 'string') {
            // Non-email rerun deliverable (incl. AppSumo Scout): approvalCardDesc() renders output_markdown.
            patch.output_markdown = revised.output_markdown;
        } else if (job.job_type === REPORT_DISPATCH_JOB_TYPE) {
            const ra = require('./report-approval');
            Object.assign(p, ra.normalizeReportControls(p, revised));
            patch.output_markdown = ra.buildReportDispatchMarkdown(p);
        } else {
            Object.assign(p, revised);
        }
    }
    p.trelloFeedback = [...(Array.isArray(p.trelloFeedback) ? p.trelloFeedback : []), { at: nowIso, text: String(commentText).slice(0, 2000), revised: Boolean(revised) }].slice(-20);
    patch.output_payload = p;
    patch.revision_feedback = `${String(job.revision_feedback || '').trim()}\n[Trello ${nowIso.slice(0, 16)}] ${String(commentText).trim()}`.trim().slice(-8000);

    const { data, error } = await sb.from('agent_jobs').update(patch).eq('id', job.id).eq('status', 'needs_approval').select('*');
    if (error) return { error: error.message };
    return { updatedJob: data && data[0], revised: Boolean(revised), reviseError };
}

/**
 * Sync Justin's personal approvals to Trello and detect 1-tap decisions made there.
 * Safe to call every minute. Returns counters; never throws for per-card errors.
 */
async function syncNeedsApprovalToTrello({ supabase: sb = supabase, creds = null, executeInline = true } = {}) {
    const map = readTrelloMap();
    creds = creds || resolveCredentials(map);
    if (!map || !creds) return { skipped: true, reason: 'missing_trello_rest_credentials' };
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    if (approvalSyncRunning) return { skipped: true, reason: 'already_running' };
    approvalSyncRunning = true;

    const result = { created: 0, updated: 0, approved: 0, rejected: 0, movedToDone: 0, archived: 0, comments: 0, errors: [] };
    // Trello → Supabase in-card edit state ({ [jobId]: { descHash, jobUpdatedAt } }), flushed once per pass.
    const syncedStates = {};
    const syncedStatePatch = {};
    const onRecord = (jobId, entry) => {
        syncedStates[jobId] = entry;
        syncedStatePatch[jobId] = entry;
    };
    try {
        const boardId = restId(map.board?.objectId || map.board?.id || map.board?.shortLink);
        const doneListId = restId(map.lists?.done);
        const todayListId = restId(map.lists?.today);
        if (!boardId) return { skipped: true, reason: 'trello_map_incomplete' };
        const lists = await ensureApprovalLists(creds, map, boardId);
        // Lists where a pending card for this job may live (Liturgy lives in "Today"; everything else in Needs Approval).
        const isPendingList = (job, idList) =>
            idList === lists.needsApproval || (TODAY_READONLY_JOB_TYPES.has(job?.job_type) && Boolean(todayListId) && idList === todayListId);
        Object.assign(syncedStates, (readTrelloMap() || {}).syncedCardStateByJobId || {});

        const cards = await trelloRequest(creds, 'GET', `/boards/${boardId}/cards`, { filter: 'all', fields: 'id,name,desc,idList,closed,dueComplete,due,labels' });
        const cardsById = new Map(cards.map((c) => [c.id, c]));

        // ---- Map cards ⇄ jobs (map first, then "jobId:" markers as backfill) ------------------
        const jobIdByCardId = new Map();
        const cardIdByJobId = new Map();
        for (const [jobId, ref] of Object.entries((readTrelloMap() || {}).cardsByJobId || {})) {
            const cardId = restId(ref);
            if (cardId && cardsById.has(cardId)) {
                jobIdByCardId.set(cardId, jobId);
                cardIdByJobId.set(jobId, cardId);
            }
        }
        const backfill = {};
        for (const card of cards) {
            const m = JOB_ID_RE.exec(card.desc || '');
            if (!m || jobIdByCardId.has(card.id) || cardIdByJobId.has(m[1])) continue;
            jobIdByCardId.set(card.id, m[1]);
            cardIdByJobId.set(m[1], card.id);
            backfill[m[1]] = cardRefFor(map, card.id);
        }
        if (Object.keys(backfill).length) patchTrelloMap({ cardsByJobId: backfill });

        // ---- Detect Justin's decisions on existing cards --------------------------------------
        const jobs = cardIdByJobId.size ? await fetchJobsByIds(sb, Array.from(cardIdByJobId.keys())) : new Map();
        const forget = [];
        const failedNotified = new Set((readTrelloMap() || {}).failedApprovalJobIds || []);
        const newlyFailedNotified = [];
        for (const [cardId, jobId] of jobIdByCardId) {
            const card = cardsById.get(cardId);
            const job = jobs.get(jobId);
            try {
                if (!job) {
                    if (!card.closed) {
                        await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { closed: true });
                        result.archived++;
                    }
                    forget.push(jobId);
                    continue;
                }
                const inApproved =
                    card.idList === lists.approved ||
                    Boolean(doneListId && card.idList === doneListId) ||
                    // Liturgy / Daily Changelog are read-only: checking the card off (dueComplete) anywhere counts as "read".
                    (TODAY_READONLY_JOB_TYPES.has(job.job_type) && card.dueComplete === true);
                if (job.status === 'needs_approval') {
                    if (card.closed) {
                        const { error } = await sb
                            .from('agent_jobs')
                            .update({ status: 'rejected', updated_at: new Date().toISOString() })
                            .eq('id', jobId)
                            .eq('status', 'needs_approval');
                        if (error) throw new Error(error.message);
                        result.rejected++;
                        job.status = 'rejected';
                    } else if (inApproved) {
                        // Trello edits made before dragging to Approved / Send must reach Supabase BEFORE execution.
                        try {
                            const before = String(job.updated_at || '');
                            await syncCardEditsToSupabaseIfEdited(sb, job, card, syncedStates[jobId], { stillPending: false, onRecord });
                            if (String(job.updated_at || '') !== before) result.cardEdits = (result.cardEdits || 0) + 1;
                        } catch (e) {
                            // Never send a stale draft: leave the job in needs_approval and retry next tick.
                            result.errors.push(`card edits ${jobId}: ${e.message}`);
                            continue;
                        }
                        const row = await approveAndExecuteJob(jobId, { sb, executeInline });
                        if (row) {
                            result.approved++;
                            job.status = row.status || 'approved';
                            console.log(`[Trello Approvals] Justin approved "${job.title}" (${job.job_type}) via Trello → ${job.status}.`);
                            if (job.status === 'executed') {
                                await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, {
                                    text: summarizeExecutedAction({ ...job, ...row }),
                                }).catch(() => {});
                                if (!card.closed && doneListId) {
                                    await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { idList: doneListId, dueComplete: true, pos: 'top' });
                                    result.movedToDone++;
                                }
                            } else if (job.status === 'failed' && !failedNotified.has(jobId)) {
                                await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, {
                                    text: `${BOT_COMMENT_PREFIX} Execution failed: ${String(row.execution_error || 'unknown error').slice(0, 800)} — drag back to Needs Approval (1-Tap) or retry in Needs You.`,
                                }).catch(() => {});
                                newlyFailedNotified.push(jobId);
                            }
                        }
                    }
                    continue;
                }
                if (job.status === 'approved' || job.status === 'running' || job.status === 'queued') {
                    if (!card.closed && card.idList === lists.needsApproval) {
                        await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { idList: lists.approved, pos: 'top' });
                    }
                    continue;
                }
                if (job.status === 'executed') {
                    if (!card.closed && doneListId && (card.idList !== doneListId || !card.dueComplete)) {
                        await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { idList: doneListId, dueComplete: true, pos: 'top' });
                        result.movedToDone++;
                    }
                    continue;
                }
                if (job.status === 'failed') {
                    if (!card.closed && card.idList === lists.needsApproval) {
                        const { error: resetErr } = await sb
                            .from('agent_jobs')
                            .update({ status: 'needs_approval', execution_error: '', updated_at: new Date().toISOString() })
                            .eq('id', jobId)
                            .eq('status', 'failed');
                        if (!resetErr) {
                            job.status = 'needs_approval';
                            failedNotified.delete(jobId);
                            patchTrelloMap({ failedApprovalJobIds: Array.from(failedNotified) });
                            console.log(`[Trello Approvals] Reset failed job "${job.title}" back to needs_approval for retry.`);
                        }
                        continue;
                    }
                    if (!failedNotified.has(jobId)) {
                        await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, {
                            text: `${BOT_COMMENT_PREFIX} Execution failed: ${String(job.execution_error || 'unknown error').slice(0, 800)} — drag back to Needs Approval (1-Tap) or retry in Needs You.`,
                        });
                        newlyFailedNotified.push(jobId);
                    }
                    continue;
                }
                // rejected / cancelled / skipped / archived / anything else → archive the card.
                if (!card.closed) {
                    await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { closed: true });
                    result.archived++;
                }
            } catch (e) {
                result.errors.push(`decision ${jobId}: ${e.message}`);
            }
        }
        if (forget.length) forgetJobCards(forget);
        if (newlyFailedNotified.length) {
            patchTrelloMap({ failedApprovalJobIds: [...failedNotified, ...newlyFailedNotified].slice(-300) });
        }

        // ---- Comments on Needs Approval cards → revise draft / record feedback ----------------
        try {
            const fresh = readTrelloMap() || {};
            const since = fresh.approvalCommentsSince;
            if (!since) {
                // First run: start the comment cursor now so old comments are never replayed.
                patchTrelloMap({ approvalCommentsSince: new Date().toISOString() });
            } else {
                const actions = await trelloRequest(creds, 'GET', `/boards/${boardId}/actions`, { filter: 'commentCard', since, limit: 50 });
                const processed = new Set(fresh.processedApprovalCommentIds || []);
                const newlyProcessed = [];
                let latest = since;
                for (const action of (actions || []).slice().reverse()) {
                    if (action.date > latest) latest = action.date;
                    if (processed.has(action.id)) continue;
                    newlyProcessed.push(action.id);
                    const text = String(action.data?.text || '').trim();
                    const cardId = action.data?.card?.id;
                    if (!text || text.startsWith(BOT_COMMENT_PREFIX) || !cardId) continue;
                    // "@ai <question>" on ANY card → background Q&A reply; never edits drafts (non-blocking).
                    if (isAiQuestionComment(text)) {
                        try {
                            const qaCard =
                                cardsById.get(cardId) ||
                                (await trelloRequest(creds, 'GET', `/cards/${cardId}`, { fields: 'id,name,desc,idList,closed,dueComplete,due,labels' }).catch(() => null));
                            const qaJobId = jobIdByCardId.get(cardId) || JOB_ID_RE.exec(qaCard?.desc || '')?.[1] || null;
                            const qaTaskId = TASK_ID_RE.exec(qaCard?.desc || '')?.[1] || null;
                            await enqueueTrelloCardQuestion({ creds, trelloRequest, boardId, card: qaCard, cardId, commentAction: action, jobId: qaJobId, taskId: qaTaskId, sb });
                            result.qaQueued = (result.qaQueued || 0) + 1;
                        } catch (e) {
                            result.errors.push(`@ai ${cardId}: ${e.message}`);
                        }
                        continue;
                    }
                    const jobId = jobIdByCardId.get(cardId);
                    const card = cardsById.get(cardId);
                    if (!jobId || !card || card.closed) continue;
                    const [job] = (await fetchJobsByIds(sb, [jobId])).values();
                    if (!job || job.status !== 'needs_approval' || !isPendingList(job, card.idList)) continue;
                    try {
                        // Capture any in-card edits first so the comment revises Justin's edited draft, not the stale one.
                        await syncCardEditsToSupabaseIfEdited(sb, job, card, syncedStates[jobId], { stillPending: true, onRecord }).catch((e) =>
                            result.errors.push(`card edits ${jobId}: ${e.message}`)
                        );
                        const r = await applyCommentToJob(sb, job, text);
                        if (r.error) throw new Error(r.error);
                        if (r.updatedJob) {
                            await trelloRequest(creds, 'PUT', `/cards/${cardId}`, { name: approvalCardName(r.updatedJob), desc: approvalCardDesc(r.updatedJob) });
                            card.desc = approvalCardDesc(r.updatedJob);
                            card.name = approvalCardName(r.updatedJob);
                        }
                        await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, {
                            text: r.revised
                                ? `${BOT_COMMENT_PREFIX} Draft revised per your comment — review the description, then move to Approved / Send.`
                                : TODAY_READONLY_JOB_TYPES.has(job.job_type)
                                  ? `${BOT_COMMENT_PREFIX} ${job.job_type === LITURGY_JOB_TYPE ? 'Reflection' : 'Note'} recorded. Check off the card when you're done reading.`
                                  : `${BOT_COMMENT_PREFIX} Feedback recorded on the job${r.reviseError ? ` (auto-revise unavailable: ${String(r.reviseError).slice(0, 200)})` : ''}. Card stays here until you move it to Approved / Send.`,
                        });
                        result.comments++;
                    } catch (e) {
                        result.errors.push(`comment ${jobId}: ${e.message}`);
                    }
                }
                patchTrelloMap({
                    approvalCommentsSince: latest,
                    processedApprovalCommentIds: [...processed, ...newlyProcessed].slice(-500),
                });
            }
        } catch (e) {
            result.errors.push(`comments: ${e.message}`);
        }

        // ---- Pending approvals → create / refresh cards ---------------------------------------
        const { data: pending, error: pendingErr } = await sb
            .from('agent_jobs')
            .select('id, job_type, title, prompt, status, output_markdown, output_payload, revision_feedback, created_at, updated_at')
            .eq('status', 'needs_approval')
            .not('job_type', 'in', `(${BRIEF_JOB_TYPES.join(',')})`)
            .order('created_at', { ascending: true })
            .limit(MAX_APPROVAL_JOBS);
        if (pendingErr) throw new Error(pendingErr.message);

        const newMappings = {};
        for (const job of pending || []) {
            const cardId = cardIdByJobId.get(String(job.id));
            const card = cardId ? cardsById.get(cardId) : null;
            try {
                if (card && !card.closed) {
                    if (isPendingList(job, card.idList)) {
                        // Trello → Supabase first: in-card edits are synced, never overwritten.
                        const before = String(job.updated_at || '');
                        const keepCard = await syncCardEditsToSupabaseIfEdited(sb, job, card, syncedStates[String(job.id)], { stillPending: true, onRecord });
                        if (String(job.updated_at || '') !== before) result.cardEdits = (result.cardEdits || 0) + 1;
                        const name = approvalCardName(job);
                        if (keepCard) {
                            if (card.name !== name) {
                                await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { name });
                                card.name = name;
                            }
                            continue;
                        }
                        const desc = approvalCardDesc(job);
                        if (card.name !== name || String(card.desc || '').trim() !== desc.trim()) {
                            await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { name, desc });
                            onRecord(String(job.id), { descHash: hashCardDesc(desc), jobUpdatedAt: String(job.updated_at || '') });
                            result.updated++;
                        }
                    }
                    continue;
                }
                if (card && card.closed) continue; // rejected above this pass
                const name = approvalCardName(job);
                const desc = approvalCardDesc(job);
                const isLiturgy = TODAY_READONLY_JOB_TYPES.has(job.job_type);
                const created = await trelloRequest(creds, 'POST', '/cards', {
                    idList: isLiturgy ? todayListId || lists.needsApproval : lists.needsApproval,
                    name,
                    desc,
                    pos: isLiturgy ? 'top' : 'bottom',
                });
                if (!created || !created.id) throw new Error('create returned no id');
                newMappings[job.id] = cardRefFor(map, created.id);
                cardIdByJobId.set(String(job.id), created.id);
                result.created++;
            } catch (e) {
                result.errors.push(`card for ${job.id}: ${e.message}`);
            }
        }
        if (Object.keys(newMappings).length) patchTrelloMap({ cardsByJobId: newMappings });

        const changed =
            result.created + result.updated + result.approved + result.rejected + result.movedToDone + result.archived + result.comments + (result.qaQueued || 0) + (result.cardEdits || 0);
        if (changed) {
            console.log(
                `[Trello Approvals] +${result.created} new · ${result.updated} refreshed · ${result.approved} approved · ${result.rejected} rejected · ` +
                    `${result.movedToDone} done · ${result.archived} archived · ${result.comments} comments` +
                    (result.qaQueued ? ` · ${result.qaQueued} @ai question(s) queued` : '') +
                    (result.cardEdits ? ` · ${result.cardEdits} in-card edit(s) synced → Supabase` : '')
            );
        }
        if (result.errors.length) console.warn('[Trello Approvals] Errors:', result.errors.join(' | '));
        return result;
    } catch (e) {
        console.error('[Trello Approvals] Error:', e.message || e);
        return { ...result, error: e.message || String(e) };
    } finally {
        if (Object.keys(syncedStatePatch).length) {
            try {
                patchTrelloMap({ syncedCardStateByJobId: syncedStatePatch });
            } catch (e) {
                console.warn('[Trello Approvals] Could not persist synced card state:', e.message || e);
            }
        }
        approvalSyncRunning = false;
    }
}

module.exports = {
    syncTrelloBoard,
    approvalCardDesc,
    approvalCardName,
    hashCardDesc,
    extractEditedDraftFromCardDesc,
    syncCardEditsToSupabaseIfEdited,
    stripApprovalCardFooter,
    DAILY_CHANGELOG_JOB_TYPE,
    TODAY_READONLY_JOB_TYPES,
    buildTaskCardDesc,
    syncNeedsApprovalToTrello,
    approveAndExecuteJob,
    isTrelloApprovalSyncConfigured,
    isAppSumoScoutJob,
    BRIEF_JOB_TYPES,
    APPROVAL_LISTS,
    JOB_ID_RE,
};
