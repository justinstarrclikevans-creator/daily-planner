import { NextRequest, NextResponse } from 'next/server';
import { guardApiMutation, MAX_API_BODY_BYTES } from '@/lib/apiGuard';
import {
  DEFAULT_PROJECTS,
  getFallbackTasks,
  getFallbackCalendarEvents,
  extractSubtasks,
  extractHashtags,
  cleanTaskTitle,
  Task,
  TaskPriority,
  CalendarTimelineEvent,
  SUNSAMA_CHANNELS,
  SunsamaChannel,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  'https://irlqhowgimaxmnpiocmp.supabase.co';
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  '';

let inMemoryTasks: Task[] | null = null;
let inMemoryProjects: any[] | null = null;
let inMemoryCalendarEvents: CalendarTimelineEvent[] | null = null;

export function updateInMemoryDeskTasks(newTasks: Task[]) {
  if (!inMemoryTasks || inMemoryTasks.length === 0) {
    inMemoryTasks = newTasks;
    return;
  }
  const taskMap = new Map(inMemoryTasks.map((t) => [t.id, t]));
  inMemoryTasks = newTasks.map((t) => {
    const existing = taskMap.get(t.id);
    if (!existing) return t;
    return {
      ...t,
      projectId: existing.projectId ?? t.projectId ?? null,
      dueDate: existing.dueDate ?? t.dueDate ?? null,
      estimatedMinutes: existing.estimatedMinutes || t.estimatedMinutes,
      inPlayQueue: existing.inPlayQueue ?? t.inPlayQueue,
      actualSeconds: existing.actualSeconds || t.actualSeconds,
      tags: [],
    };
  });
}

export function updateInMemoryCalendarEvents(events: CalendarTimelineEvent[]) {
  inMemoryCalendarEvents = events;
}

async function supabaseFetch(path: string, options: RequestInit = {}) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  const url = `${SUPABASE_URL}/rest/v1${path}`;
  const headers: Record<string, string> = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { ...options, headers, signal: controller.signal });
    clearTimeout(timeoutId);
    return res;
  } catch (e) {
    clearTimeout(timeoutId);
    return null;
  }
}

export async function GET() {
  try {
    const channels: SunsamaChannel[] = [...SUNSAMA_CHANNELS];

    // 2. Load projects (Supabase -> Default General)
    let projects = inMemoryProjects || DEFAULT_PROJECTS;
    const projRes = await supabaseFetch('/projects?select=*&order=created_at.asc');
    if (projRes && projRes.ok) {
      const data = await projRes.json();
      if (Array.isArray(data) && data.length > 0) {
        projects = data;
        inMemoryProjects = projects;
      }
    }

    // 3. Load calendar events (live feed from mac-daemon heartbeat -> in-memory -> bundled fallback)
    let calendarEvents: CalendarTimelineEvent[] = inMemoryCalendarEvents || getFallbackCalendarEvents();
    const settingsRes = await supabaseFetch(
      '/agent_settings?id=eq.default&select=daemon_capabilities&limit=1'
    );
    if (settingsRes && settingsRes.ok) {
      try {
        const rows = await settingsRes.json();
        const row = Array.isArray(rows) ? rows[0] : null;
        if (Array.isArray(row?.daemon_capabilities?.calendarEvents)) {
          calendarEvents = row.daemon_capabilities.calendarEvents as CalendarTimelineEvent[];
        }
      } catch {
        // keep fallback calendar events
      }
    }
    inMemoryCalendarEvents = calendarEvents;

    // 4. Query Supabase tasks first (primary source of truth)
    let tasks: Task[] = [];
    const taskRes = await supabaseFetch('/tasks?select=*&order=created_at.desc&limit=500');
    if (taskRes && taskRes.ok) {
      const data = await taskRes.json();
      if (Array.isArray(data)) {
        tasks = data
          .filter((row: any) => !(row.description || '').includes('[Calendar Event]'))
          .map((row: any) => {
            let subs = row.subtasks;
            if (!subs || !Array.isArray(subs) || subs.length === 0) {
              subs = extractSubtasks(row.description);
            }
            let prio: TaskPriority = 'medium';
            if (row.priority === 'high' || row.priority === 'low') {
              prio = row.priority;
            } else if ((row.description || '').toLowerCase().includes('[🔥 high]')) {
              prio = 'high';
            } else if ((row.description || '').toLowerCase().includes('[🌱 low]')) {
              prio = 'low';
            }

            let estMins = row.estimated_minutes || 15;
            const durMatch = (row.description || '').match(/\[⏱\s*(\d+)m\]/);
            if (durMatch && durMatch[1]) {
              estMins = parseInt(durMatch[1], 10);
            }

            const inQueue =
              Boolean(row.in_play_queue) || (row.description || '').includes('[▶️ Queue]');

            return {
              id: row.id,
              projectId: row.project_id || null,
              title: cleanTaskTitle(row.title),
              description: (row.description || '').replace(/\s*#[a-zA-Z0-9_\-]+/g, '').trim(),
              listName: row.list_name || 'General',
              status: row.status === 'completed' ? 'completed' : 'pending',
              dueDate: row.due_date || null,
              source: row.source || 'daemon',
              appleReminderId: row.apple_reminder_id,
              estimatedMinutes: estMins,
              actualSeconds: row.actual_seconds || 0,
              priority: prio,
              inPlayQueue: inQueue,
              subtasks: subs,
              tags: [],
              createdAt: row.created_at,
              completedAt: row.updated_at || null,
            };
          });
        inMemoryTasks = tasks;
        return NextResponse.json({
          projects,
          tasks,
          calendarEvents,
          channels,
          source: 'supabase',
        });
      }
    }

    // 5. Final fallback to in-memory tasks or static fallback file
    if (!inMemoryTasks) {
      inMemoryTasks = getFallbackTasks(projects);
    }
    return NextResponse.json({
      projects,
      tasks: inMemoryTasks,
      calendarEvents,
      channels,
      source: 'fallback',
    });
  } catch (error: any) {
    console.error('Error in /api/desk GET:', error);
    if (!inMemoryTasks) {
      inMemoryTasks = getFallbackTasks(inMemoryProjects || DEFAULT_PROJECTS);
    }
    return NextResponse.json({
      projects: inMemoryProjects || DEFAULT_PROJECTS,
      tasks: inMemoryTasks,
      calendarEvents: inMemoryCalendarEvents || getFallbackCalendarEvents(),
      channels: SUNSAMA_CHANNELS,
      source: 'fallback_error',
      error: error.message,
    });
  }
}

export async function PATCH(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  try {
    const body = await req.json();
    const { id, ...updates } = body;
    if (!id) {
      return NextResponse.json({ error: 'Missing task id' }, { status: 400 });
    }

    // Handle Calendar Timeline Event updates (move, resize, rename, unslot)
    if (String(id).startsWith('cal-event-')) {
      if (!inMemoryCalendarEvents) {
        inMemoryCalendarEvents = getFallbackCalendarEvents();
      }
      const rawCalId = String(id).replace(/^cal-event-/, '');
      const calIdx = inMemoryCalendarEvents.findIndex(
        (ev) => ev.id === rawCalId || `cal-event-${ev.id}` === id
      );
      if (calIdx !== -1) {
        const currentEv = inMemoryCalendarEvents[calIdx];
        const nextStart =
          updates.due_date !== undefined
            ? updates.due_date
            : updates.dueDate !== undefined
            ? updates.dueDate
            : currentEv.start;
        const nextMins =
          updates.estimated_minutes !== undefined
            ? updates.estimated_minutes
            : updates.estimatedMinutes !== undefined
            ? updates.estimatedMinutes
            : currentEv.durationMinutes;

        if (!nextStart) {
          inMemoryCalendarEvents = inMemoryCalendarEvents.filter((_, i) => i !== calIdx);
        } else {
          const endIso = new Date(
            new Date(nextStart).getTime() + Math.max(5, nextMins) * 60000
          ).toISOString();
          inMemoryCalendarEvents[calIdx] = {
            ...currentEv,
            title: updates.title !== undefined ? cleanTaskTitle(updates.title) : currentEv.title,
            start: nextStart,
            end: endIso,
            durationMinutes: Math.max(5, nextMins),
          };
        }
      }
      return NextResponse.json({ success: true });
    }

    const dbPayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };
    if (updates.title !== undefined) dbPayload.title = cleanTaskTitle(updates.title);
    if (updates.description !== undefined) dbPayload.description = updates.description;
    if (updates.status !== undefined) dbPayload.status = updates.status;
    if (updates.due_date !== undefined) dbPayload.due_date = updates.due_date;
    if (updates.dueDate !== undefined) dbPayload.due_date = updates.dueDate;
    if (updates.in_play_queue !== undefined) dbPayload.in_play_queue = updates.in_play_queue;
    if (updates.inPlayQueue !== undefined) dbPayload.in_play_queue = updates.inPlayQueue;
    if (updates.estimated_minutes !== undefined) dbPayload.estimated_minutes = updates.estimated_minutes;
    if (updates.estimatedMinutes !== undefined) dbPayload.estimated_minutes = updates.estimatedMinutes;
    if (updates.priority !== undefined) dbPayload.priority = updates.priority;
    if (updates.subtasks !== undefined) dbPayload.subtasks = updates.subtasks;
    if (updates.list_name !== undefined) dbPayload.list_name = updates.list_name;
    if (updates.listName !== undefined) dbPayload.list_name = updates.listName;
    if (updates.actual_seconds !== undefined) dbPayload.actual_seconds = updates.actual_seconds;
    if (updates.project_id !== undefined) dbPayload.project_id = updates.project_id;
    if (updates.projectId !== undefined) dbPayload.project_id = updates.projectId;

    await supabaseFetch(`/tasks?id=eq.${id}`, {
      method: 'PATCH',
      body: JSON.stringify(dbPayload),
    }).catch(() => null);

    if (!inMemoryTasks) {
      inMemoryTasks = getFallbackTasks(inMemoryProjects || DEFAULT_PROJECTS);
    }
    const idx = inMemoryTasks.findIndex((t) => t.id === id);
    if (idx !== -1) {
      const current = inMemoryTasks[idx];
      const nextDesc = updates.description !== undefined ? updates.description : current.description;
      const nextTags =
        updates.tags !== undefined
          ? updates.tags
          : Array.from(
              new Set([
                ...(current.tags || []),
                ...extractHashtags(nextDesc),
              ])
            );

      inMemoryTasks[idx] = {
        ...current,
        projectId:
          updates.project_id !== undefined
            ? updates.project_id
            : updates.projectId !== undefined
            ? updates.projectId
            : current.projectId,
        title: updates.title !== undefined ? cleanTaskTitle(updates.title) : current.title,
        description: nextDesc.replace(/\s*#[a-zA-Z0-9_\-]+/g, '').trim(),
        status: updates.status !== undefined ? updates.status : current.status,
        listName:
          updates.list_name !== undefined
            ? updates.list_name
            : updates.listName !== undefined
            ? updates.listName
            : current.listName,
        dueDate:
          updates.due_date !== undefined
            ? updates.due_date
            : updates.dueDate !== undefined
            ? updates.dueDate
            : current.dueDate,
        inPlayQueue:
          updates.in_play_queue !== undefined
            ? updates.in_play_queue
            : updates.inPlayQueue !== undefined
            ? updates.inPlayQueue
            : current.inPlayQueue,
        estimatedMinutes:
          updates.estimated_minutes !== undefined
            ? updates.estimated_minutes
            : updates.estimatedMinutes !== undefined
            ? updates.estimatedMinutes
            : current.estimatedMinutes,
        priority: updates.priority !== undefined ? updates.priority : current.priority,
        subtasks: updates.subtasks !== undefined ? updates.subtasks : current.subtasks,
        tags: [],
        actualSeconds:
          updates.actual_seconds !== undefined ? updates.actual_seconds : current.actualSeconds,
      };
    }

    return NextResponse.json({ success: true, task: idx !== -1 ? inMemoryTasks[idx] : null });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  try {
    const body = await req.json();

    if (!inMemoryProjects) {
      inMemoryProjects = DEFAULT_PROJECTS;
    }

    const cleanedTitle = cleanTaskTitle(body.title || '');
    const cleanDesc = (body.description || '').replace(/\s*#[a-zA-Z0-9_\-]+/g, '').trim();
    const resolvedListName = body.list_name || body.listName || 'General';

    const newTask: Task = {
      id: body.id || crypto.randomUUID(),
      projectId: body.project_id ?? body.projectId ?? null,
      title: cleanedTitle,
      description: cleanDesc,
      listName: resolvedListName,
      status: body.status || 'pending',
      dueDate: body.due_date !== undefined ? body.due_date : null,
      estimatedMinutes: body.estimated_minutes || body.estimatedMinutes || 15,
      actualSeconds: 0,
      priority: body.priority || 'medium',
      inPlayQueue: Boolean(body.in_play_queue),
      subtasks: body.subtasks || extractSubtasks(cleanDesc),
      tags: [],
      createdAt: new Date().toISOString(),
    };

    await supabaseFetch('/tasks', {
      method: 'POST',
      body: JSON.stringify({
        id: newTask.id,
        project_id: newTask.projectId,
        title: newTask.title,
        description: newTask.description,
        list_name: resolvedListName,
        status: newTask.status,
        source: body.source || 'web',
        due_date: newTask.dueDate,
        estimated_minutes: newTask.estimatedMinutes,
        priority: newTask.priority,
        in_play_queue: newTask.inPlayQueue,
        subtasks: newTask.subtasks,
        created_at: newTask.createdAt,
        updated_at: newTask.createdAt,
      }),
    }).catch(() => null);

    if (!inMemoryTasks) {
      inMemoryTasks = getFallbackTasks(inMemoryProjects);
    }
    inMemoryTasks.unshift(newTask);

    return NextResponse.json({ success: true, task: newTask });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'Missing id' }, { status: 400 });
    }

    if (String(id).startsWith('cal-event-')) {
      if (!inMemoryCalendarEvents) {
        inMemoryCalendarEvents = getFallbackCalendarEvents();
      }
      const rawCalId = String(id).replace(/^cal-event-/, '');
      inMemoryCalendarEvents = inMemoryCalendarEvents.filter(
        (ev) => ev.id !== rawCalId && `cal-event-${ev.id}` !== id
      );
      return NextResponse.json({ success: true });
    }

    await supabaseFetch(`/tasks?id=eq.${id}`, {
      method: 'DELETE',
    }).catch(() => null);

    if (!inMemoryTasks) {
      inMemoryTasks = getFallbackTasks(inMemoryProjects || DEFAULT_PROJECTS);
    }
    inMemoryTasks = inMemoryTasks.filter((t) => t.id !== id);

    return NextResponse.json({ success: true });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
