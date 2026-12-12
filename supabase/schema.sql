-- ==========================================================
-- Supabase Schema for ToDo Webapp (Idempotent)
-- Run this in your Supabase SQL Editor:
-- https://app.supabase.com/project/_/sql
-- ==========================================================

-- Enable UUID extension
create extension if not exists "uuid-ossp";

-- 1. Projects Table
create table if not exists public.projects (
    id uuid primary key default gen_random_uuid(),
    name text not null,
    slug text not null unique,
    color text not null default '#6366F1',
    icon text not null default 'folder',
    goal text default '',
    instructions text default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- Ensure instructions column exists on existing installations
alter table public.projects add column if not exists instructions text default '';

-- 2. Ideas Table (Voice Brain Dumps & Concepts)
create table if not exists public.ideas (
    id uuid primary key default gen_random_uuid(),
    project_id uuid references public.projects(id) on delete cascade,
    raw_transcript text not null,
    summary text not null,
    tags text[] default '{}',
    created_at timestamptz not null default now()
);

-- 3. Tasks Table (Bidirectionally synced with Apple Reminders)
create table if not exists public.tasks (
    id uuid primary key default gen_random_uuid(),
    project_id uuid references public.projects(id) on delete set null,
    title text not null,
    description text default '',
    list_name text not null default 'Personal',
    status text not null default 'pending',
    due_date timestamptz,
    source text not null default 'webapp',
    apple_reminder_id text,
    estimated_minutes integer default 15,
    actual_seconds integer default 0,
    in_play_queue boolean default false,
    subtasks jsonb default '[]'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- Idempotent column upgrades for existing deployments
alter table public.tasks add column if not exists estimated_minutes integer default 15;
alter table public.tasks add column if not exists actual_seconds integer default 0;
alter table public.tasks add column if not exists in_play_queue boolean default false;
alter table public.tasks add column if not exists subtasks jsonb default '[]'::jsonb;
alter table public.tasks add column if not exists first_five_minutes text default null;

-- 4. Routines Table (Tiimo-Style Reusable Multi-Step Bundles)
create table if not exists public.routines (
    id uuid primary key default gen_random_uuid(),
    project_id uuid references public.projects(id) on delete set null,
    title text not null,
    description text default '',
    color text not null default '#6366F1',
    icon text not null default 'sparkles',
    items jsonb not null default '[]'::jsonb,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- 5. Notes Table (Imported from Apple Notes & editable in webapp)
create table if not exists public.notes (
    id uuid primary key default gen_random_uuid(),
    title text not null default 'Untitled Note',
    content text not null default '',
    folder text not null default 'Notes',
    apple_note_id text,
    source text not null default 'webapp',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- Indexes for performance
create index if not exists idx_tasks_project_id on public.tasks(project_id);
create index if not exists idx_tasks_status on public.tasks(status);
create index if not exists idx_tasks_list_name on public.tasks(list_name);
create index if not exists idx_ideas_project_id on public.ideas(project_id);
create index if not exists idx_routines_project_id on public.routines(project_id);
create index if not exists idx_notes_updated_at on public.notes(updated_at desc);

-- Safely Enable Realtime (ignores error if already added)
do $$
begin
    alter publication supabase_realtime add table public.projects;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.ideas;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.tasks;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.routines;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.notes;
exception when others then null;
end $$;

-- Enable Row Level Security (RLS)
alter table public.projects enable row level security;
alter table public.ideas enable row level security;
alter table public.tasks enable row level security;
alter table public.routines enable row level security;
alter table public.notes enable row level security;

-- Hardened RLS (matches live DB): authenticated sessions only; anon role has no table privileges.
-- Server routes and mac-daemon use the service role, which bypasses RLS.
-- Policies (Drop first to avoid "policy already exists" error)
drop policy if exists "Allow all operations for anon/authenticated" on public.projects;
drop policy if exists "Authenticated users full access" on public.projects;
create policy "Authenticated users full access" on public.projects
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.projects from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.ideas;
drop policy if exists "Authenticated users full access" on public.ideas;
create policy "Authenticated users full access" on public.ideas
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.ideas from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.tasks;
drop policy if exists "Authenticated users full access" on public.tasks;
create policy "Authenticated users full access" on public.tasks
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.tasks from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.routines;
drop policy if exists "Authenticated users full access" on public.routines;
create policy "Authenticated users full access" on public.routines
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.routines from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.notes;
drop policy if exists "Authenticated users full access" on public.notes;
create policy "Authenticated users full access" on public.notes
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.notes from anon;

-- Seed Default Projects
insert into public.projects (name, slug, color, icon, goal)
values 
    ('First Shift', 'first-shift', '#EF4444', 'briefcase.fill', 'Deliver top tier re-entry employment and participant case management.'),
    ('Albertine Initiative', 'albertine', '#3B82F6', 'video.fill', 'Community outreach and media initiatives in North Charleston.'),
    ('Football / 843', 'football-843', '#10B981', 'sportscourt.fill', 'Rec training, coaching drills, and local youth football leagues.'),
    ('Personal', 'personal', '#8B5CF6', 'person.fill', 'Personal life, health, appointments, and family errands.')
on conflict (slug) do nothing;

-- Seed Default Routines (Tiimo-Style)
insert into public.routines (title, description, color, icon, items)
values
    (
        'First Shift: Morning Intake & Casework Kickoff',
        'Review participant notes, complete Apricot updates, and check volunteer coach pairings.',
        '#EF4444',
        'briefcase.fill',
        '[
            {"title": "Review Antoine Turner intake notes & Google Meet log", "estimated_minutes": 10, "first_five_minutes": "Open the intake doc and read line 1."},
            {"title": "Fill out Apricot employment update form", "estimated_minutes": 15, "first_five_minutes": "Log into Apricot portal and find participant profile."},
            {"title": "Send PIC volunteer coaching check-in email", "estimated_minutes": 10, "first_five_minutes": "Open Gmail draft and type opening 2 sentences."}
        ]'::jsonb
    ),
    (
        'Football / 843: Practice & Drill Prep',
        'Ensure field permits, equipment, and drills are locked in before practice.',
        '#10B981',
        'sportscourt.fill',
        '[
            {"title": "Check field permit status & confirm practice slot", "estimated_minutes": 5, "first_five_minutes": "Check Parks & Rec confirmation email."},
            {"title": "Prep cones, footballs & coaching drill sheet", "estimated_minutes": 15, "first_five_minutes": "Grab gear bag from trunk and inspect inventory."},
            {"title": "Send parent/coach reminder text on group chat", "estimated_minutes": 5, "first_five_minutes": "Draft text with start time and field number."}
        ]'::jsonb
    ),
    (
        'Executive Daily Shutdown & Stale Purge',
        'Clear mental cache, sweep completed items, and set tomorrow up for zero friction.',
        '#6366F1',
        'moon.stars.fill',
        '[
            {"title": "Clear browser tabs & review scratch notes", "estimated_minutes": 5, "first_five_minutes": "Close finished tabs and save keepers to project notes."},
            {"title": "Review Play Queue and bump unstarted tasks to tomorrow", "estimated_minutes": 5, "first_five_minutes": "Open ToDo Webapp and tap Bump to Tomorrow."},
            {"title": "Pin top 3 priority tasks for tomorrow morning", "estimated_minutes": 5, "first_five_minutes": "Tap +Queue on tomorrow morning’s primary focus."}
        ]'::jsonb
    ),
    (
        'Momentum Kickstart (Beat Executive Dysfunction)',
        'Three micro-sprints designed to destroy task paralysis in under 25 minutes.',
        '#F59E0B',
        'bolt.fill',
        '[
            {"title": "2-minute physical desk & environment reset", "estimated_minutes": 5, "first_five_minutes": "Pick up 3 stray items and throw away trash."},
            {"title": "5-minute triage of incoming Slack & Gmail", "estimated_minutes": 5, "first_five_minutes": "Scan subject lines without opening reply rabbit holes."},
            {"title": "15-minute deep focus sprint on #1 priority", "estimated_minutes": 15, "first_five_minutes": "Start the timer and work on line 1 for 60 seconds."}
        ]'::jsonb
    )
on conflict do nothing;

-- ==========================================================
-- AI CEO & Autonomous Agent Workforce Schema (Idempotent)
-- ==========================================================

-- 6. Agent Ventures (Links a Business Idea / Initiative to a Project)
create table if not exists public.agent_ventures (
    id uuid primary key default gen_random_uuid(),
    project_id uuid references public.projects(id) on delete set null,
    name text not null,
    slug text not null unique,
    idea_prompt text not null default '',
    target_audience text not null default '',
    icp_query text not null default '',
    stage text not null default 'planning',
    autopilot_enabled boolean not null default true,
    strategy_markdown text not null default '',
    rerun_webhook_url text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- 7. Agent Jobs (Autonomous Queue + "Needs You" Approval Inbox)
create table if not exists public.agent_jobs (
    id uuid primary key default gen_random_uuid(),
    venture_id uuid references public.agent_ventures(id) on delete cascade,
    project_id uuid references public.projects(id) on delete set null,
    source_task_id uuid references public.tasks(id) on delete set null,
    agent_role text not null default 'ceo',
    job_type text not null default 'plan_venture',
    title text not null,
    prompt text not null default '',
    status text not null default 'queued',
    output_markdown text not null default '',
    output_payload jsonb not null default '{}'::jsonb,
    revision_feedback text not null default '',
    execution_result jsonb not null default '{}'::jsonb,
    execution_error text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    executed_at timestamptz
);

-- 8. Agent Settings (Rerun Coworkers, Auto-Send Preferences & Daemon Capabilities)
create table if not exists public.agent_settings (
    id text primary key default 'default',
    default_rerun_webhook_url text not null default '',
    rerun_coworkers jsonb not null default '[]'::jsonb,
    default_from_email text not null default '',
    auto_send_on_approve boolean not null default true,
    daemon_heartbeat_at timestamptz,
    daemon_capabilities jsonb not null default '{}'::jsonb,
    sms_nudges_enabled boolean not null default true,
    updated_at timestamptz not null default now()
);

-- Important To-Do SMS nudges toggle (read by mac-daemon/todo-nudger.js)
alter table public.agent_settings add column if not exists sms_nudges_enabled boolean not null default true;

create index if not exists idx_agent_jobs_status on public.agent_jobs(status);
create index if not exists idx_agent_jobs_venture_id on public.agent_jobs(venture_id);
create index if not exists idx_agent_jobs_created_at on public.agent_jobs(created_at desc);
create index if not exists idx_agent_ventures_project_id on public.agent_ventures(project_id);

do $$
begin
    alter publication supabase_realtime add table public.agent_ventures;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.agent_jobs;
exception when others then null;
end $$;

do $$
begin
    alter publication supabase_realtime add table public.agent_settings;
exception when others then null;
end $$;

alter table public.agent_ventures enable row level security;
alter table public.agent_jobs enable row level security;
alter table public.agent_settings enable row level security;

drop policy if exists "Allow all operations for anon/authenticated" on public.agent_ventures;
drop policy if exists "Authenticated users full access" on public.agent_ventures;
create policy "Authenticated users full access" on public.agent_ventures
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.agent_ventures from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.agent_jobs;
drop policy if exists "Authenticated users full access" on public.agent_jobs;
create policy "Authenticated users full access" on public.agent_jobs
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.agent_jobs from anon;

drop policy if exists "Allow all operations for anon/authenticated" on public.agent_settings;
drop policy if exists "Authenticated users full access" on public.agent_settings;
create policy "Authenticated users full access" on public.agent_settings
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.agent_settings from anon;

insert into public.agent_settings (id)
values ('default')
on conflict (id) do nothing;


