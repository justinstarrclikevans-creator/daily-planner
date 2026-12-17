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
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { formatAreaListName, classifyTaskArea } = require('./work-areas');

const TRELLO_MAP_PATH = path.join(__dirname, 'trello-map.json');
const TRELLO_API = 'https://api.trello.com/1';
const NEW_CARD_LIST_KEYS = ['inbox', 'calls', 'today'];
const TASK_ID_RE = /taskId:\s*([0-9a-f-]{36})/i;
const JOB_ID_RE = /jobId:\s*([0-9a-f-]{36})/i;
const FETCH_TIMEOUT_MS = 20_000;

// Briefs stay in #justin-hq (Classroom/Program Evals, L10, Friday Admin) — never Trello cards.
// Daily Liturgy is NOT in this list: it is delivered as a read-only card at the top of Trello "Today".
const BRIEF_JOB_TYPES = ['training_brief', 'l10_brief', 'friday_admin_brief', 'friday_lscmi_brief'];
const LITURGY_JOB_TYPE = 'liturgy_brief';
const APPROVAL_LISTS = {
    needsApproval: 'Needs Approval (1-Tap)',
    approved: 'Approved / Send',
};
const APPROVAL_CARD_DESC_LIMIT = 12_000; // Trello hard limit is 16,384
const LITURGY_CARD_DESC_LIMIT = 16_000; // verbatim readings (≤14,000) + footer, under Trello's 16,384
const BOT_COMMENT_PREFIX = '🤖';
const GEMINI_MODEL = 'gemini-3.8-flash';
const MAX_APPROVAL_JOBS = 100;

let trelloSyncRunning = false;
let approvalSyncRunning = false;

function restId(idOrAri) {
    const s = String(idOrAri || '').trim();
    if (!s) return '';
    return s.split('/').pop();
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
    for (const id of jobIds) delete next[id];
    onDisk.cardsByJobId = next;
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

async function fetchTaskStatuses(taskIds) {
    const out = new Map();
    for (let i = 0; i < taskIds.length; i += 100) {
        const chunk = taskIds.slice(i, i + 100);
        const { data, error } = await supabase.from('tasks').select('id, status').in('id', chunk);
        if (error) throw new Error(error.message);
        for (const row of data || []) out.set(String(row.id), row.status);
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

    const result = { completedInSupabase: 0, movedToDone: 0, imported: 0, createdInTrello: 0, errors: [] };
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
        const statuses = mappedTaskIds.length ? await fetchTaskStatuses(mappedTaskIds) : new Map();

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
                        updated_at: new Date().toISOString(),
                    }])
                    .select('id');
                if (error) throw new Error(error.message);
                const taskId = data && data[0] ? String(data[0].id) : null;
                if (!taskId) throw new Error('insert returned no id');

                // Record mapping first so a failed desc update can never cause a duplicate import.
                recordCardMappings({ [taskId]: cardRefFor(map, card.id) });
                taskIdByCardId.set(card.id, taskId);

                const desc = `${String(card.desc || '').trimEnd()}${card.desc ? '\n\n' : ''}taskId: ${taskId}`;
                await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { desc });
                result.imported++;
            } catch (e) {
                result.errors.push(`import "${title}": ${e.message}`);
            }
        }

        // ---- Supabase → New Trello cards ------------------------------------------------------
        const { data: pendingTasks, error: pendingErr } = await supabase
            .from('tasks')
            .select('id, title, description, list_name, status, due_date, source, created_at')
            .eq('status', 'pending')
            .order('created_at', { ascending: true });
        if (pendingErr) {
            result.errors.push(`fetch pending tasks: ${pendingErr.message}`);
        } else {
            const knownTaskIds = new Set([...Object.keys(map.cardsByTaskId || {}), ...taskIdByCardId.values()]);
            for (const task of pendingTasks || []) {
                const taskId = String(task.id);
                if (knownTaskIds.has(taskId)) continue;
                const name = String(task.title || '').trim().slice(0, 500);
                if (!name) continue;

                try {
                    const areaId = classifyTaskArea(task).id;
                    const targetListId = areaId === 'calls' ? (lists.calls || lists.inbox) : (lists.inbox || lists.today || lists.backlog);
                    if (!targetListId) throw new Error('no destination list in trello-map.json');
                    const labelId = map.labels?.[areaId] ? restId(map.labels[areaId]) : undefined;

                    const descParts = [];
                    const baseDesc = String(task.description || '').trim();
                    if (baseDesc) descParts.push(baseDesc.slice(0, 4000));
                    descParts.push(`taskId: ${task.id}`);
                    descParts.push(`area: ${areaId}`);
                    const desc = descParts.join('\n');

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
                    result.createdInTrello++;
                } catch (e) {
                    result.errors.push(`create card "${name}": ${e.message}`);
                }
            }
        }

        if (result.completedInSupabase || result.movedToDone || result.imported || result.createdInTrello) {
            console.log(
                `[Trello Sync] ${result.completedInSupabase} completed in Supabase · ${result.movedToDone} moved to Done · ${result.imported} imported` +
                    (result.createdInTrello ? ` · ${result.createdInTrello} created in Trello` : '')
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
    const target = approvalTarget(job);
    const title = String(job.title || job.output_payload?.title || 'Untitled').replace(/\s+/g, ' ').trim();
    return `[${job.job_type}] ${title}${target ? ` → ${target}` : ''}`.slice(0, 250);
}

function liturgyCardDesc(job) {
    const footer = [
        '',
        '---',
        '✅ Check off this card (mark complete) or move it to **Done** to mark today\'s liturgy as read.',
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

function approvalCardDesc(job) {
    if (job.job_type === LITURGY_JOB_TYPE) return liturgyCardDesc(job);
    const p = job.output_payload || {};
    const parts = [];
    if (isEmailJob(job)) {
        const e = emailParts(job);
        if (p.inboundFrom) parts.push(`**From:** ${p.inboundFrom}`);
        if (p.inboundDate) parts.push(`**Received:** ${p.inboundDate}`);
        parts.push(`**To:** ${e.to || '(no recipient yet)'}`);
        if (e.cc) parts.push(`**CC (Reply All):** ${e.cc}`);
        parts.push(`**Subject:** ${e.subject || '(none)'}`);
        if (p.inboundSummary) parts.push(`**Summary:** ${p.inboundSummary}`);
        if (p.inboundExcerpt) {
            parts.push('', '**Inbound message:**', `> ${String(p.inboundExcerpt).slice(0, 2000).replace(/\n/g, '\n> ')}`);
        }
        parts.push('', '---', '', '**Drafted Reply:**', '', e.body || '(empty draft)');
    } else if (job.job_type === 'slack_message') {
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
    } else if (job.job_type === 'letterly_todo_proposals') {
        parts.push(`**Letterly:** ${p.recordingTitle || job.title || ''}`, '', 'Approving adds every pending item below as a task:');
        for (const t of (Array.isArray(p.proposedTasks) ? p.proposedTasks : []).filter((x) => x && x.status === 'pending')) {
            parts.push(`- **${t.title}** — "${String(t.verbatimQuote || '').slice(0, 300)}"`);
        }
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
        parts.push(String(job.output_markdown || job.prompt || '(no preview)'));
    }
    if (Array.isArray(p.trelloFeedback) && p.trelloFeedback.length) {
        parts.push('', '**Your Trello feedback so far:**', ...p.trelloFeedback.slice(-5).map((f) => `- ${f.at?.slice(0, 16) || ''} ${f.text}`));
    }
    const footer = [
        '',
        '---',
        isAppSumoScoutJob(job)
            ? 'Move to **Approved / Send** to queue Claude Code build(s) for the "Build Free With Claude Code" item(s) · Comment first to narrow/edit what gets built · Archive to skip.'
            : 'Move to **Approved / Send** to approve · Archive to reject · Comment to revise the draft.',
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
            .select('id, job_type, title, prompt, status, output_markdown, output_payload, revision_feedback, execution_error, updated_at')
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
    // Non-email rerun_coworker deliverables (incl. AppSumo Scout): revise the markdown body in place.
    if (job.job_type === 'rerun_coworker') return { output_markdown: String(job.output_markdown || '') };
    return null;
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
    try {
        const boardId = restId(map.board?.objectId || map.board?.id || map.board?.shortLink);
        const doneListId = restId(map.lists?.done);
        const todayListId = restId(map.lists?.today);
        if (!boardId) return { skipped: true, reason: 'trello_map_incomplete' };
        const lists = await ensureApprovalLists(creds, map, boardId);
        // Lists where a pending card for this job may live (Liturgy lives in "Today"; everything else in Needs Approval).
        const isPendingList = (job, idList) =>
            idList === lists.needsApproval || (job?.job_type === LITURGY_JOB_TYPE && Boolean(todayListId) && idList === todayListId);

        const cards = await trelloRequest(creds, 'GET', `/boards/${boardId}/cards`, { filter: 'all', fields: 'id,name,desc,idList,closed,dueComplete' });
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
                    // Liturgy is read-only: checking the card off (dueComplete) anywhere counts as "read".
                    (job.job_type === LITURGY_JOB_TYPE && card.dueComplete === true);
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
                    const jobId = jobIdByCardId.get(cardId);
                    const card = cardsById.get(cardId);
                    if (!jobId || !card || card.closed) continue;
                    const [job] = (await fetchJobsByIds(sb, [jobId])).values();
                    if (!job || job.status !== 'needs_approval' || !isPendingList(job, card.idList)) continue;
                    try {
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
                                : job.job_type === LITURGY_JOB_TYPE
                                  ? `${BOT_COMMENT_PREFIX} Reflection noted. Check off the card when you're done reading.`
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
            .select('id, job_type, title, prompt, status, output_markdown, output_payload, revision_feedback, created_at')
            .eq('status', 'needs_approval')
            .not('job_type', 'in', `(${BRIEF_JOB_TYPES.join(',')})`)
            .order('created_at', { ascending: true })
            .limit(MAX_APPROVAL_JOBS);
        if (pendingErr) throw new Error(pendingErr.message);

        const newMappings = {};
        for (const job of pending || []) {
            const name = approvalCardName(job);
            const desc = approvalCardDesc(job);
            const cardId = cardIdByJobId.get(String(job.id));
            const card = cardId ? cardsById.get(cardId) : null;
            try {
                if (card && !card.closed) {
                    if (isPendingList(job, card.idList) && (card.name !== name || String(card.desc || '').trim() !== desc.trim())) {
                        await trelloRequest(creds, 'PUT', `/cards/${card.id}`, { name, desc });
                        result.updated++;
                    }
                    continue;
                }
                if (card && card.closed) continue; // rejected above this pass
                const isLiturgy = job.job_type === LITURGY_JOB_TYPE;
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

        const changed = result.created + result.updated + result.approved + result.rejected + result.movedToDone + result.archived + result.comments;
        if (changed) {
            console.log(
                `[Trello Approvals] +${result.created} new · ${result.updated} refreshed · ${result.approved} approved · ${result.rejected} rejected · ` +
                    `${result.movedToDone} done · ${result.archived} archived · ${result.comments} comments`
            );
        }
        if (result.errors.length) console.warn('[Trello Approvals] Errors:', result.errors.join(' | '));
        return result;
    } catch (e) {
        console.error('[Trello Approvals] Error:', e.message || e);
        return { ...result, error: e.message || String(e) };
    } finally {
        approvalSyncRunning = false;
    }
}

module.exports = {
    syncTrelloBoard,
    syncNeedsApprovalToTrello,
    approveAndExecuteJob,
    isTrelloApprovalSyncConfigured,
    isAppSumoScoutJob,
    BRIEF_JOB_TYPES,
    APPROVAL_LISTS,
    JOB_ID_RE,
};
