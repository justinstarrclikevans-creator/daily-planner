-- Lock down Row Level Security.
--
-- Previously every table had `for all using (true) with check (true)` policies, so
-- anyone holding the public anon/publishable key could read and write all data.
--
-- After this migration the anon and authenticated roles have NO access to any table
-- in the public schema. Only the service role (used server-side by render-webapp
-- API routes and by mac-daemon) can read/write, because it bypasses RLS.
--
-- Idempotent: safe to run more than once.

-- 1. Drop the known permissive policies.
drop policy if exists "Allow all operations for anon/authenticated" on public.projects;
drop policy if exists "Allow all operations for anon/authenticated" on public.ideas;
drop policy if exists "Allow all operations for anon/authenticated" on public.tasks;
drop policy if exists "Allow all operations for anon/authenticated" on public.routines;
drop policy if exists "Allow all operations for anon/authenticated" on public.notes;
drop policy if exists "Allow all operations for anon/authenticated" on public.agent_ventures;
drop policy if exists "Allow all operations for anon/authenticated" on public.agent_jobs;
drop policy if exists "Allow all operations for anon/authenticated" on public.agent_settings;

-- 2. Drop any other policy in the public schema that grants anon/authenticated/public
--    roles access (catches policies created by hand in the dashboard).
do $$
declare
    pol record;
begin
    for pol in
        select schemaname, tablename, policyname
        from pg_policies
        where schemaname = 'public'
          and (roles && array['anon', 'authenticated', 'public']::name[])
    loop
        execute format('drop policy if exists %I on %I.%I', pol.policyname, pol.schemaname, pol.tablename);
    end loop;
end $$;

-- 3. Make sure RLS is on for every table in public, and remove direct table
--    privileges from the client-facing roles as defense in depth.
do $$
declare
    t record;
begin
    for t in select tablename from pg_tables where schemaname = 'public'
    loop
        execute format('alter table public.%I enable row level security', t.tablename);
        execute format('revoke all on table public.%I from anon, authenticated', t.tablename);
    end loop;
end $$;

-- Stop future tables in public from being auto-granted to client roles.
alter default privileges in schema public revoke all on tables from anon, authenticated;
