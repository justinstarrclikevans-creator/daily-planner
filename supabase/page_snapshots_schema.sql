-- Logged-in Page Snapshot Capture (mac-daemon/page-snapshots.js → render-webapp Snapshots dashboard)
-- Apply once in the Supabase SQL editor. Idempotent.

create table if not exists public.page_snapshots (
    id uuid primary key default gen_random_uuid(),
    run_id text not null,
    target_id text not null,
    label text not null,
    url text not null,
    final_url text,
    page_title text,
    status text not null check (status in ('ok', 'auth_required', 'error')),
    error text,
    image_path text,            -- object key in the private 'page-snapshots' storage bucket
    image_bytes integer,
    width integer,
    height integer,
    duration_ms integer,
    metadata jsonb not null default '{}'::jsonb,
    captured_at timestamptz not null default now(),
    created_at timestamptz not null default now()
);

create index if not exists idx_page_snapshots_target_captured on public.page_snapshots(target_id, captured_at desc);
create index if not exists idx_page_snapshots_captured on public.page_snapshots(captured_at desc);

-- Same hardened posture as agent_* tables: service role only (daemon + server routes); anon has no access.
alter table public.page_snapshots enable row level security;
drop policy if exists "Authenticated users full access" on public.page_snapshots;
create policy "Authenticated users full access" on public.page_snapshots
    for all to authenticated
    using (auth.uid() is not null)
    with check (auth.uid() is not null);
revoke all on table public.page_snapshots from anon;

-- Private bucket for the JPEG screenshots (the daemon also creates it on first run if missing).
-- Images are only ever served to the dashboard via short-lived signed URLs.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('page-snapshots', 'page-snapshots', false, 8388608, array['image/jpeg'])
on conflict (id) do nothing;
