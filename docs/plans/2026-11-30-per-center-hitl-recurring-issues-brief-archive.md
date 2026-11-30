# Implementation Plan: Per-Center Classroom HITL Briefs, Recurring Issue Detection & Program Briefs Archive

**Date:** 2026-11-30  
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`mac-daemon/` + `render-webapp/` on `main`)  
**Guardrails:**
- Read `/Users/justinevans/Desktop/ToDo App/AGENTS.md` and `/Users/justinevans/Desktop/ToDo App/render-webapp/AGENTS.md` first.
- **Webapp Only:** Strictly target `render-webapp/` and `mac-daemon/` (never reference or create an iOS companion app).
- **Strict 1-Tap Approval Gate:** Never auto-send outbound Slack or Gmail messages; always stage them as `needs_approval` cards in `agent_jobs`.
- **Zero Numeric Classroom Scores & Anti-Hallucination:** Never show numeric classroom scores or fabricate evaluations/issues.

---

## 1. Per-Center Daily Classroom HITL Briefs (`mac-daemon/sync.js`, `training-brief.js`, `agent-worker.js`)

1. **`mac-daemon/sync.js` (`queueDailyTrainingBrief`):**
   - Instead of queueing a single combined daily brief, queue:
     - **Separate Daily Classroom HITL Brief per center** (`Charleston`, `Columbia`, `Spartanburg`, `Prison Program`):
       - `jobType: 'training_brief'`
       - `title: "Classroom HITL Brief — <Center> (<YYYY-MM-DD>)"`
       - `outputPayload: { days: 7, briefScope: 'classroom_center', center: '<Center>' }`
       - `dedupeKey: { briefScope: 'classroom_center', center: '<Center>' }`
     - **Separate Case Management HITL Brief:**
       - `jobType: 'training_brief'`
       - `title: "Case Management HITL Brief — <YYYY-MM-DD>"`
       - `outputPayload: { days: 7, briefScope: 'case_management' }`
       - `dedupeKey: { briefScope: 'case_management' }`
2. **`mac-daemon/training-brief.js` (`generateDailyTrainingBrief`):**
   - Accept `{ days = 7, briefScope = 'combined', center = null }`.
   - When `briefScope === 'classroom_center'`:
     - Filter `class_facilitation_evaluations` strictly to `center` (matching canonical center names & common codes `CHS`/`COL`/`SPB`).
     - Skip CM evaluations (`cmHitlItems: []`).
     - If 0 evaluations exist for that center in the window, return a concise factual summary (`"No new classroom evaluations recorded for <Center> in this window."`) without fabricating anything.
     - Mirror to `Training-Agent/.agents/skills/turn90-synapse-trainer/references/daily-briefs/<date>-<center-slug>-classroom-brief.md`.
   - When `briefScope === 'case_management'`:
     - Fetch only `case_management_evaluations` + `case_feedback_cache.json` (`classroomHitlItems: []`).
     - Mirror to `Training-Agent/.agents/skills/turn90-synapse-trainer/references/daily-briefs/<date>-cm-brief.md`.
   - Keep zero numeric classroom scores and verbatim grounding intact.

---

## 2. Recurring Issue Detection Across Prior Briefs (`mac-daemon/brief-history.js` + `training-brief.js` + `l10-brief.js`)

1. **Create `mac-daemon/brief-history.js`:**
   - `detectRecurringIssues({ supabase, jobType, currentMarkdown, currentPayload, briefScope, center, l10Type, currentJobId })`
   - Fetches the last 4–6 recent briefs from Supabase `agent_jobs` matching `job_type` (and matching `center`/`briefScope` for classroom briefs, or `l10Type` for L10 briefs), excluding `currentJobId`.
   - Compares current coaching flags / IDS issues / open loops / missing items against those prior briefs (using Gemini with strict grounding to the prior brief text, plus deterministic fallback overlap matching).
   - Returns `recurringIssues`:
     ```js
     Array<{
       issue: string,
       entity: string,
       occurrences: number,
       firstSeenDate: string,
       lastSeenDate: string,
       evidence: string
     }>
     ```
2. **Integrate into `training-brief.js`, `l10-brief.js`, and `agent-worker.js`:**
   - Attach `recurringIssues` to `output_payload.recurringIssues`.
   - Prepend a prominent **⚠️ Recurring Issues (Repeat Flags)** section at the top of `output_markdown` whenever `recurringIssues.length > 0`.

---

## 3. Separate Program Briefs Archive & Zero Briefs in Notes (`render-webapp/`)

1. **`render-webapp/src/components/NotesWorkspace.tsx`:**
   - Remove the `Archived Briefs` filter pill and exclude any legacy brief notes (`folder === 'Archived Briefs'` or `source === 'training_brief'` or `source === 'l10_brief'`) from Notes views so Notes is strictly for Justin's personal vault, app backlog, and Knowledge Base candidates.
2. **`render-webapp/src/lib/supabase.ts` & `AICeoWorkspace.tsx`:**
   - Add `RecurringIssue` typing and `briefScope?: 'classroom_center' | 'case_management' | 'program_archive' | 'combined'` + `center?: string` + `recurringIssues?: RecurringIssue[]` on brief payloads.
   - Inside **AI CEO → Briefs**, add clean sub-filters:
     1. **`Classroom HITL (By Center)`** — shows per-center daily classroom HITL briefs with a clear center pill (`Charleston`, `Columbia`, `Spartanburg`, `Prison Program`) and `TrainingBriefHitlPanel`.
     2. **`Case Management HITL`** — shows CM HITL briefs.
     3. **`Program Briefs Archive`** — consolidates all **Program L10**, **Leadership L10**, and combined/legacy program briefs into one searchable archive area (with Active vs. Archived toggle) so Justin can find any past brief later without it living in Notes.
   - Render a prominent amber/rose **Recurring Issues** alert banner at the top of any brief card when `output_payload.recurringIssues?.length > 0`, showing repeat count and first-seen date.

---

## 4. Verification

Before finishing:
1. Run `node --check` on `mac-daemon/sync.js`, `mac-daemon/training-brief.js`, `mac-daemon/l10-brief.js`, `mac-daemon/agent-worker.js`, and `mac-daemon/brief-history.js`.
2. Run `npm run build` inside `/Users/justinevans/Desktop/ToDo App/render-webapp`.
3. Do NOT commit or push.
