const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY;

let supabase = null;

if (supabaseUrl && supabaseKey) {
    try {
        supabase = createClient(supabaseUrl, supabaseKey);
        console.log("Supabase client initialized successfully.");
    } catch (err) {
        console.error("Failed to initialize Supabase client:", err.message);
    }
} else {
    // Graceful fallback when user hasn't added keys to .env yet
    console.log("Supabase credentials not configured in .env. Skipping Supabase cloud sync.");
}

let cachedProjects = null;
let lastProjectsFetch = 0;
let supabaseDisabled = false;

async function getProjects() {
    if (!supabase || supabaseDisabled) return [];
    const now = Date.now();
    if (cachedProjects && (now - lastProjectsFetch < 300000)) {
        return cachedProjects;
    }
    try {
        const { data, error } = await supabase.from('projects').select('*').order('name');
        if (error) {
            if (error.message && (error.message.includes('Unregistered API key') || error.message.includes('fetch failed'))) {
                if (!supabaseDisabled) {
                    console.log("[Supabase] Cloud endpoint unreachable or paused. Disabling background cloud sync.");
                    supabaseDisabled = true;
                }
                return [];
            }
            console.error("Error fetching projects from Supabase:", error.message);
            return cachedProjects || [];
        }
        cachedProjects = data || [];
        lastProjectsFetch = now;
        return cachedProjects;
    } catch (e) {
        return cachedProjects || [];
    }
}

/**
 * Shared title normalizer for cross-source dedupe (Apple Reminders ↔ Supabase ↔ Trello).
 * Lowercases, strips "!" priority marks, #hashtags and [⏱ Nm] estimates, collapses everything
 * non-alphanumeric to single spaces.
 */
function normalizeTaskTitle(t) {
    return String(t || '')
        .toLowerCase()
        .replace(/!+/g, '')
        .replace(/#\w[\w-]*/g, '')
        .replace(/\[⏱\s*\d+m\]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function isNetworkError(error) {
    const msg = String((error && error.message) || '');
    return msg.includes('fetch failed') || msg.includes('ENOTFOUND');
}

const TASK_LOOKUP_COLS = 'id, title, status, description, source, list_name, due_date, project_id, in_play_queue, apple_reminder_id';

// All syncTaskToSupabase calls in this process run one at a time, so two callers can never both
// SELECT (nothing found) and then both INSERT the same task.
let syncTaskQueue = Promise.resolve();

function syncTaskToSupabase(task, appleReminderId = null) {
    const run = syncTaskQueue.then(() => syncTaskToSupabaseUnqueued(task, appleReminderId));
    syncTaskQueue = run.catch(() => null);
    return run;
}

async function syncTaskToSupabaseUnqueued(task, appleReminderId = null) {
    if (!supabase || supabaseDisabled) return null;

    try {
        // Backwards compatible: callers pass ({ id: r.id, source: 'apple-reminders', ... }, r.id).
        // A bare task.id is only treated as an Apple Reminder id when the task came from Apple Reminders.
        const effectiveAppleId = appleReminderId || task.appleReminderId || (task.source === 'apple-reminders' ? task.id : null) || null;
        const projectId = task.projectId || null;
        const rawDesc = task.description || '';
        
        // Extract Tiimo metadata from description if present
        let estimatedMinutes = task.estimated_minutes || task.estimatedMinutes || 5;
        const durMatch = rawDesc.match(/\[⏱\s*(\d+)m\]/);
        if (durMatch && durMatch[1]) {
            estimatedMinutes = parseInt(durMatch[1], 10);
        }

        const inPlayQueue = task.in_play_queue ?? (rawDesc.includes('[▶️ Queue]'));
        
        let firstFiveMinutes = task.first_five_minutes || task.firstFiveMinutes || null;
        if (!firstFiveMinutes) {
            const f5Match = rawDesc.match(/⚡ First 5 Minutes:\s*(.+)/i);
            if (f5Match && f5Match[1]) {
                firstFiveMinutes = f5Match[1].trim();
            }
        }

        let subtasks = task.subtasks || [];
        if (!subtasks || subtasks.length === 0) {
            const lines = rawDesc.split('\n');
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.startsWith('- [ ] ')) {
                    subtasks.push({ title: trimmed.substring(6).trim(), isCompleted: false });
                } else if (trimmed.toLowerCase().startsWith('- [x] ')) {
                    subtasks.push({ title: trimmed.substring(6).trim(), isCompleted: true });
                }
            }
        }

        const baseTaskPayload = {
            title: task.title,
            description: rawDesc,
            list_name: task.listName || 'Personal',
            status: task.status === 'completed' ? 'completed' : 'pending',
            due_date: task.dueDate ? new Date(task.dueDate).toISOString() : null,
            source: task.source || 'daemon',
            apple_reminder_id: effectiveAppleId,
            project_id: projectId,
            estimated_minutes: estimatedMinutes,
            subtasks: subtasks,
            in_play_queue: inPlayQueue,
            updated_at: new Date().toISOString()
        };

        // 1. Exact Apple Reminder id match (any status).
        let matched = null;
        if (effectiveAppleId) {
            const { data: byApple, error: appleErr } = await supabase
                .from('tasks')
                .select(TASK_LOOKUP_COLS)
                .eq('apple_reminder_id', effectiveAppleId);
            if (appleErr) {
                if (isNetworkError(appleErr) && !supabaseDisabled) {
                    console.log("[Supabase] Cloud endpoint unreachable. Pausing Supabase sync.");
                    supabaseDisabled = true;
                }
                if (!isNetworkError(appleErr)) console.error("Error looking up task by apple_reminder_id:", appleErr.message);
                return null;
            }
            if (Array.isArray(byApple) && byApple.length > 0) {
                const row = byApple[0];
                // Never resurrect a completed row back to pending (and never insert a duplicate for it).
                if (row.status === 'completed' && task.status !== 'completed') {
                    return row;
                }
                matched = row;
            }
        }

        // 2. Normalized-title match against pending rows (plus an exact case-insensitive title fallback).
        if (!matched) {
            const normTitle = normalizeTaskTitle(task.title);
            if (normTitle.length >= 3) {
                const { data: pendingRows, error: pendingErr } = await supabase
                    .from('tasks')
                    .select(TASK_LOOKUP_COLS)
                    .eq('status', 'pending');
                if (pendingErr) {
                    if (isNetworkError(pendingErr) && !supabaseDisabled) {
                        console.log("[Supabase] Cloud endpoint unreachable. Pausing Supabase sync.");
                        supabaseDisabled = true;
                    }
                    if (!isNetworkError(pendingErr)) console.error("Error looking up pending tasks:", pendingErr.message);
                    return null;
                }
                let exactRows = [];
                if (task.title) {
                    const escaped = String(task.title).replace(/[\\%_]/g, (c) => '\\' + c);
                    const { data: exactData } = await supabase
                        .from('tasks')
                        .select(TASK_LOOKUP_COLS)
                        .ilike('title', escaped);
                    exactRows = (exactData || []).filter((r) => r.status === 'pending' || task.status === 'completed');
                }
                const seen = new Set();
                const candidates = [...(pendingRows || []), ...exactRows].filter((r) => {
                    if (!r || seen.has(r.id)) return false;
                    seen.add(r.id);
                    return normalizeTaskTitle(r.title) === normTitle;
                });
                if (effectiveAppleId) {
                    // Link this Apple Reminder onto a row that is not yet tied to any reminder.
                    matched = candidates.find((r) => !r.apple_reminder_id) || null;
                } else {
                    // No reminder id: merge onto any matching row (an unlinked one first, else an
                    // existing apple-reminders row, whose apple_reminder_id is preserved below).
                    matched = candidates.find((r) => !r.apple_reminder_id)
                        || candidates.find((r) => r.source === 'apple-reminders')
                        || candidates[0]
                        || null;
                }
            }
        }

        const existing = matched ? [matched] : [];

        if (existing && existing.length > 0) {
            const prev = existing[0];
            const updatePayload = { ...baseTaskPayload };
            const prevIsArea = String(prev.list_name || '').trim().toLowerCase().startsWith('area:');
            const incomingIsArea = String(task.listName || '').trim().toLowerCase().startsWith('area:');
            if (prevIsArea && !incomingIsArea) {
                updatePayload.list_name = prev.list_name;
            }
            if (!task.dueDate && prev.due_date) {
                updatePayload.due_date = prev.due_date;
            }
            if (!inPlayQueue && prev.in_play_queue) {
                updatePayload.in_play_queue = prev.in_play_queue;
            }
            // Never overwrite a linked Apple Reminder id with null.
            if (prev.apple_reminder_id && !baseTaskPayload.apple_reminder_id) {
                updatePayload.apple_reminder_id = prev.apple_reminder_id;
            }
            // Never wipe a rich description (e.g. from Trello / AI extraction) with an empty one.
            if (!String(rawDesc || '').trim() && String(prev.description || '').trim()) {
                updatePayload.description = prev.description;
            }
            // Keep the original capture source instead of downgrading it to a generic sync source.
            if ((!task.source || task.source === 'daemon' || task.source === 'apple-reminders') && prev.source && !['daemon', 'apple-reminders'].includes(prev.source)) {
                updatePayload.source = prev.source;
            }
            const { data, error } = await supabase
                .from('tasks')
                .update(updatePayload)
                .eq('id', existing[0].id)
                .select();
            if (error) {
                if (error.message && (error.message.includes('fetch failed') || error.message.includes('ENOTFOUND'))) {
                    if (!supabaseDisabled) {
                        console.log("[Supabase] Cloud endpoint unreachable. Pausing Supabase sync.");
                        supabaseDisabled = true;
                    }
                    return null;
                }
                console.error("Error updating task in Supabase:", error.message);
                return null;
            }
            return data ? data[0] : null;
        } else {
            const { data, error } = await supabase
                .from('tasks')
                .insert([baseTaskPayload])
                .select();
            if (error) {
                if (error.message && (error.message.includes('fetch failed') || error.message.includes('ENOTFOUND'))) {
                    if (!supabaseDisabled) {
                        console.log("[Supabase] Cloud endpoint unreachable. Pausing Supabase sync.");
                        supabaseDisabled = true;
                    }
                    return null;
                }
                console.error("Error inserting task into Supabase:", error.message);
                return null;
            }
            return data ? data[0] : null;
        }
    } catch (err) {
        if (err.message && err.message.includes('fetch failed')) {
            if (!supabaseDisabled) {
                console.log("[Supabase] Network/fetch unreachable. Pausing cloud sync.");
                supabaseDisabled = true;
            }
            return null;
        }
        console.error("Exception syncing task to Supabase:", err.message);
        return null;
    }
}

async function getRoutines() {
    if (!supabase) return [];
    try {
        const { data, error } = await supabase.from('routines').select('*').order('title');
        if (error) {
            console.error("Error fetching routines:", error.message);
            return [];
        }
        return data || [];
    } catch (e) {
        return [];
    }
}

async function markTaskCompletedInSupabase(appleReminderId) {
    if (!supabase || !appleReminderId) return false;
    const { error } = await supabase
        .from('tasks')
        .update({ status: 'completed', updated_at: new Date().toISOString() })
        .eq('apple_reminder_id', appleReminderId);

    if (error) {
        console.error("Error marking task completed in Supabase:", error.message);
        return false;
    }
    return true;
}

async function getCompletedTasksFromSupabase() {
    if (!supabase || supabaseDisabled) return [];
    try {
        let { data, error } = await supabase
            .from('tasks')
            .select('id, title, apple_reminder_id, status')
            .eq('status', 'completed')
            .order('updated_at', { ascending: false })
            .limit(1000);
        if (error) {
            ({ data, error } = await supabase
                .from('tasks')
                .select('id, title, apple_reminder_id, status')
                .eq('status', 'completed')
                .order('created_at', { ascending: false })
                .limit(1000));
        }
        if (error) return [];
        return (data || []).map(row => ({
            id: row.id,
            appleReminderId: row.apple_reminder_id || row.id,
            title: row.title
        }));
    } catch (e) {
        return [];
    }
}

module.exports = {
    supabase,
    getProjects,
    getRoutines,
    syncTaskToSupabase,
    normalizeTaskTitle,
    markTaskCompletedInSupabase,
    getCompletedTasksFromSupabase
};
