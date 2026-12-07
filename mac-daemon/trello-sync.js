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
const FETCH_TIMEOUT_MS = 20_000;

let trelloSyncRunning = false;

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

async function syncTrelloBoard() {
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
        return result;
    } catch (e) {
        console.error('[Trello Sync] Error:', e.message || e);
        return { ...result, error: e.message || String(e) };
    } finally {
        trelloSyncRunning = false;
    }
}

module.exports = { syncTrelloBoard };
