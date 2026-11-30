# Implementation Plan: Simplified AI CEO, Credit Estimates, SMS To-Do Nudges & 843FC Policy

**Date:** 2026-11-30  
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`mac-daemon/` + `render-webapp/` on `main`)  
**Guardrails:**
- Read `/Users/justinevans/Desktop/ToDo App/AGENTS.md` and `/Users/justinevans/Desktop/ToDo App/render-webapp/AGENTS.md` first.
- **Webapp Only:** Strictly target `render-webapp/` and `mac-daemon/` (never reference or create an iOS companion app).
- **Strict 1-Tap Approval Gate:** Never auto-send outbound Slack or Gmail messages; always stage them as `needs_approval` cards in `agent_jobs`.
- **Letterly Verbatim Rule:** Preserve Justin's raw verbatim voice wording.

---

## 1. Credit / Cost Estimates on Suggested Builds

1. **`mac-daemon/code-runner.js` & `mac-daemon/agent-worker.js`:**
   - Whenever AI CEO proposes or stages a `code_change` / build job, compute and attach `output_payload.creditEstimate`:
     ```js
     {
       tier: 'Low' | 'Medium' | 'High',
       estimatedTokens: string,      // e.g. "~25k–50k tokens"
       estimatedCostUsd: string,     // e.g. "~$0.15–$0.35"
       runner: 'Claude Code' | 'Gemini',
       summary: string
     }
     ```
     based on prompt complexity, target repo/file count, and runner.
   - Include a concise 1-line cost estimate near the top of `output_markdown` for `code_change` jobs.
2. **UI Badge (`render-webapp/src/components/AICeoWorkspace.tsx` & `supabase.ts`):**
   - Add `CreditEstimate` typing in `supabase.ts` and render a clean **Est. Credits / Cost** badge on build cards in `Needs You` before Justin clicks Approve.

---

## 2. No Cold Emails for 843FC (Keep 1-Click Approval Sample Messages)

1. **`mac-daemon/agent-worker.js`:**
   - Add an explicit policy guard (`is843fcColdEmailBlocked(job, venture)`) across lead-search, `email_outreach`, and CEO task/venture prompts: **NEVER generate, queue, or suggest cold outreach emails for `843FC` (`843fc`, `843 FC`)**.
   - If a lead-search or outreach trigger targets `843FC` cold email, skip queueing cold emails and record a clear `skippedPolicy: '843FC cold emails disabled'` note in `execution_result`.
   - Continue drafting warm/requested sample messages (Slack DMs, follow-up replies, partner check-ins) as `needs_approval` cards that can be sent with 1-click approval.

---

## 3. SMS / iMessage Nudges for Important To-Dos

1. **`mac-daemon/todo-nudger.js` + `mac-daemon/sync.js`:**
   - Inspect `mac-daemon/imessage.js` and `mac-daemon/sms-handler.js` to reuse the existing AppleScript/iMessage sending mechanism (`sendIMessage` or equivalent) and read Justin's phone number from `.env` (`JUSTIN_PHONE_NUMBER` / `MY_PHONE_NUMBER` / `IMESSAGE_TARGET`, falling back to `LiturgyApp/config.json` `phone_numbers[0]` only if present, or logging clearly if unconfigured — never hardcode an unknown number).
   - Create `mac-daemon/todo-nudger.js` and schedule it in `mac-daemon/sync.js` every 30 minutes during daytime hours (`8:30 AM–8:00 PM` `America/New_York`):
     - Query Supabase `tasks` for pending tasks that are `priority === 'high'` OR due today OR overdue.
     - Respect an `sms_nudges_enabled` setting in `agent_settings` (default `true`).
     - Enforce anti-spam guardrails in `state.json`: max 1 nudge per task per calendar day, and minimum 2 hours between any two nudge texts.
     - Send a calm, concise, ADHD-friendly text listing the top 1–3 urgent items (and their `firstFiveMinutes` starter if present).

---

## 4. Simplify the AI CEO Screen (`render-webapp/src/components/AICeoWorkspace.tsx`)

Redesign `AICeoWorkspace.tsx` to eliminate visual overwhelm and scattered project clutter:
1. **3 Clean Tabs** (replacing the 5-tab layout `needs_you | briefs | ventures | activity | connections`):
   - **`Needs You`** — a single unified 1-click approval queue (NOT grouped into overwhelming per-project grids). Every card uses progressive disclosure:
     - Always visible: **Title + Type pill + 1-line summary + Credit Estimate badge (for builds) + 1-Click Approve / Edit / Dismiss**.
     - Collapsed behind a **"Show details"** toggle: full Markdown body, raw prompt, and payload JSON (keep interactive HITL panels like `TrainingBriefHitlPanel` / `L10BriefHitlPanel` and short 1-click sample message previews directly visible and actionable).
   - **`Briefs`** — interactive HITL Training & L10 briefs (`Active` / `Archived`).
   - **`More`** — cleanly houses collapsible sections for **Projects / Ventures**, **Recent History**, and **Settings & Connections** (including a simple toggle for **Important To-Do SMS Nudges**).
2. Preserve all keyboard accessibility (`role="tablist"`), Supabase realtime updates, and 1-click approval actions.

---

## 5. Verification

Before finishing:
1. Run `node --check` on all modified/new `mac-daemon/*.js` files (`agent-worker.js`, `code-runner.js`, `sync.js`, `todo-nudger.js`).
2. Run `npm run build` in `/Users/justinevans/Desktop/ToDo App/render-webapp`.
3. Do NOT commit or push.
