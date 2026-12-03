# Security Setup

The webapp now requires a login, the database no longer accepts the public anon key, and webhooks require their shared secrets. Do these steps **in order** when deploying the `security-fixes` branch.

## 1. Generate secrets

```bash
openssl rand -hex 32   # SESSION_SECRET (must be at least 32 chars)
openssl rand -hex 32   # DAEMON_API_TOKEN (must be at least 32 chars)
openssl rand -hex 24   # LETTERLY_WEBHOOK_SECRET
openssl rand -hex 24   # RERUN_CALLBACK_SECRET
```

Pick a strong `APP_PASSWORD` (a long passphrase). Find `SUPABASE_SERVICE_ROLE_KEY` in Supabase: Project Settings > API keys (the service role / secret key). Never put it in client code or a `NEXT_PUBLIC_*` variable.

## 2. Render (web service `todo-companion-desk`)

Set in Environment:

| Variable | Purpose |
| --- | --- |
| `APP_PASSWORD` | Password for `/login` |
| `SESSION_SECRET` | Signs the session cookie (HMAC-SHA256). Changing it logs out every session |
| `DAEMON_API_TOKEN` | Bearer token machine callers send as `Authorization: Bearer <token>` |
| `SUPABASE_SERVICE_ROLE_KEY` | Only key the server uses for Supabase (no anon fallback anymore) |
| `LETTERLY_WEBHOOK_SECRET` | Required by `/api/letterly-webhook` (rejects all calls if unset) |
| `RERUN_CALLBACK_SECRET` | Required by `/api/agents/rerun-webhook` (rejects all calls if unset) |

Optionally delete `NEXT_PUBLIC_SUPABASE_ANON_KEY` from Render; nothing uses it anymore.

## 3. Mac daemon (`mac-daemon/.env`)

```
SUPABASE_URL=https://<project>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service role key>   # SUPABASE_KEY / SUPABASE_ANON_KEY are no longer read
DAEMON_API_TOKEN=<same value as on Render>
# WEBAPP_URL=http://localhost:3000             # optional; where sync.js POSTs /api/sync/reminders
```

Then `pm2 restart daily-planner-sync`. If you run the webapp locally (`npm run dev`), put the same `APP_PASSWORD`, `SESSION_SECRET`, `DAEMON_API_TOKEN` and `SUPABASE_SERVICE_ROLE_KEY` in `render-webapp/.env.local`.

## 4. Webhook senders

- **Letterly**: send `x-letterly-secret: <LETTERLY_WEBHOOK_SECRET>` (or append `?secret=<value>` to the webhook URL if Letterly cannot set headers).
- **Rerun coworkers**: send `X-Rerun-Secret: <RERUN_CALLBACK_SECRET>` (or `Authorization: Bearer <value>` / `?secret=`). The webapp already sends this header on outbound Rerun calls.

## 5. Run the database migration

After the new webapp and daemon are running with the service role key, run
`supabase/migrations/20261203000000_lock_down_rls.sql` in the Supabase SQL editor (or `supabase db push`). It drops the `using (true)` policies, enables RLS on every `public` table and revokes table access from `anon`/`authenticated`. From then on the anon/publishable key can read or write nothing.

Browser Supabase Realtime is gone: the page now polls the API every 20 seconds and on window focus.

## 6. Revoke the leaked Gemini key

A real Gemini API key was committed to git history (`mac-daemon/test-gemini.js`, commit `60a2e27`, and kept base64-encoded in that file until this change). Removing it from the current tree does not remove it from history.

1. Delete that key in Google AI Studio / Google Cloud Console > APIs & Services > Credentials.
2. Create a new key and set it as `GEMINI_API_KEY` on Render and in `mac-daemon/.env`.
3. Optional: rewrite history (`git filter-repo`) to purge it; revoking is what actually matters.

Also consider rotating the Supabase anon/publishable key, since it is in `render.yaml` history (after the migration it grants nothing).
