# Cloud Ops Worker & Repo Hygiene Plan (Post-March-31-2027)

## 1. Why Personal `mac-daemon` Stays Local Through Peak Deadlines

Through the March 31, 2027 Apricot replacement and 843FC deadlines, keeping `mac-daemon` (`daily-planner-sync`) running locally under PM2 avoids migration churn and preserves direct access to macOS-only APIs:

- **Apple Notes ("One Brain" Vault):** `mac-daemon/vault-notes.js` uses `osascript` JXA to read/write Notes.app (`Turn90 Ops & Dual L10s`), keeping vault notes out of Supabase.
- **Apple Reminders & iMessage:** `mac-daemon/reminders.js` (compiled Swift EventKit binaries `get_reminders`, `complete_reminder`) and `mac-daemon/imessage.js` rely on macOS EventKit and Messages.app.
- **Headless Claude Code & Antigravity QA:** `mac-daemon/code-runner.js` invokes `~/.local/bin/claude` and `agentapi` directly against local git working trees.
- **Local Vault & Changelog Indexing:** `mac-daemon/remio-vault.js` and `mac-daemon/daily-changelog.js` index local folders (`SOPS`, `T90 App Skills`, `SYNAPSE`, `Downloads`, and local git commit logs) into local SQLite.

## 2. Target Hybrid Split — Extracting Turn90 Company Ops to Render

When 24/7 cloud execution is prioritized after peak deadlines, split `mac-daemon` along company vs. personal boundaries rather than lifting the entire daemon onto Render:

### A. Move Turn90 Organizational Ops to `Turn90` (`turn90-workspace` Render Background Worker)
- Add a `type: worker` service in `Turn90/render.yaml` running pure-API Turn90 company operations:
  - `center-ops.js`
  - `first-shift-roster.js`
  - `friday-lscmi-brief.js`
  - `pre-orientation-check.js`
  - `curriculum-print-reminder.js`
  - `program-exit-alerts.js`
- Decouples Turn90 daily staff and center operations from Justin's personal laptop and personal `daily-planner` repository.

### B. Prerequisite Postgres State Migration (Eliminating Ephemeral Disk JSON)
Render worker disks are ephemeral across deploys and restarts. Before running any ops worker on Render:
- Migrate runtime JSON state (`state.json` keys `centerOps`, `firstShiftRoster`, `curriculumPrintReminder`, `preOrientationCheck`; `center-ops-channels.json`; `center-overrides.json`) into a Supabase Postgres table:
  - `ops_daemon_state (namespace text primary key, payload jsonb, updated_at timestamptz)`
- Store any runtime-rotated Google/Slack refresh tokens in encrypted `ops_oauth_tokens` so container restarts never lose auth or re-fire duplicate alerts.

### C. Keep Thin `mac-bridge` on Mac
- A lightweight local PM2 process polls Supabase `agent_jobs` strictly for macOS-bound tasks (Apple Notes, Apple Reminders, iMessage, Remio local folder indexing, and headless Claude Code builds).

## 3. Post-Fallback Repo Cleanup Checklist

- Once the 2-week read-only SQLite fallback window closes and `lscmi.onrender.com` is verified 100% on `Turn90/apps/first-shift` + Supabase Postgres:
  1. Archive the legacy `audio-interview-lscmi` GitHub repository.
  2. Retire the nested `Turn90/docs/lscmi/audio-interview-app/.git` repository so `turn90-workspace` has zero nested `.git` directories.
