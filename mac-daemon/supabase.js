const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const supabaseUrl = process.env.SUPABASE_URL;
// Service role key only: Row Level Security denies the anon/publishable key on every
// table (supabase/migrations/*_lock_down_rls.sql). Keep this key in mac-daemon/.env only.
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseKey && (process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY)) {
    console.error("SUPABASE_KEY / SUPABASE_ANON_KEY are no longer used. Set SUPABASE_SERVICE_ROLE_KEY in mac-daemon/.env.");
}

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

async function syncTaskToSupabase(task, appleReminderId = null) {
    if (!supabase || supabaseDisabled) return null;

    try {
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
            apple_reminder_id: appleReminderId || task.id || null,
            project_id: projectId,
            estimated_minutes: estimatedMinutes,
            subtasks: subtasks,
            in_play_queue: inPlayQueue,
            updated_at: new Date().toISOString()
        };

        // Check if task already exists by apple_reminder_id or exact title
        let query = supabase.from('tasks').select('id, list_name, due_date, project_id, in_play_queue');
        if (appleReminderId) {
            query = query.eq('apple_reminder_id', appleReminderId);
        } else {
            query = query.eq('title', task.title);
        }

        const { data: existing } = await query;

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
    markTaskCompletedInSupabase,
    getCompletedTasksFromSupabase
};
