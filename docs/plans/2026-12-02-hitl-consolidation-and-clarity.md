# Consolidated Daily Training & CM HITL Brief, Who/When Recurring Issues & Explicit Action Labels

**Date:** 2026-12-02
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`mac-daemon/` + `render-webapp/`)

## 1. Single Consolidated Daily Training & CM HITL Brief (`mac-daemon/sync.js` + `mac-daemon/training-brief.js`)

### `mac-daemon/sync.js`
1. Update `queueDailyTrainingBrief()` to queue **1 consolidated job** instead of 4 separate jobs:
   - `jobType: 'training_brief'`
   - `title: \`Daily Training & CM HITL Brief — \${today}\``
   - `prompt: 'Generate the consolidated Daily Classroom (Charleston, Columbia, Spartanburg) & Case Management HITL Brief for newly recorded sessions.'`
   - `outputPayload: { days: 7, briefScope: 'combined', newOnly: true }`
   - `dedupeKey: { briefScope: 'combined' }`
2. In `queueScheduledJob()` (for `training_brief` and `l10_brief`):
   - Before inserting the new job, auto-supersede any older unreviewed `needs_approval` rows of the same `jobType` (and same `l10Type` for `l10_brief`) created on prior dates (`output_payload->>'briefDate' < today` or `created_at < startOfTodayEastern`) by updating them to `status: 'rejected'` with `execution_result: { autoArchivedSuperseded: true, supersededOn: today }`.

### `mac-daemon/training-brief.js`
1. Add `fetchPreviouslyBriefedEvalIds(supabase, currentJobId)`:
   - Query the last 30 `training_brief` rows (`status IN ('needs_approval', 'approved', 'executed')`, excluding `currentJobId`) and collect `Set`s of `classroomEvalIds` and `cmEvalIds` from `output_payload.classroomHitlItems` and `output_payload.cmHitlItems`.
2. When `newOnly !== false` (make `newOnly = true` the default in `generateDailyTrainingBrief` options, or respect explicit `newOnly: false`):
   - Filter `classroom.rows` and `caseMgmt.rows` to **only sessions whose `evalId` is NOT in `classroomEvalIds` / `cmEvalIds`** (and still exclude `Prison Program` from classroom items).
   - Increase `buildHitlItems` default limit from `6` to `15` so all new sessions across Charleston, Columbia, Spartanburg, and CM fit in the single consolidated card.
3. If `newOnly` leaves `0` new classroom evaluations AND `0` new CM evaluations:
   - Return `{ noNewSessions: true, output_markdown: \`# Daily Training & CM HITL Brief — \${dateStr}\\n\\nNo new classroom or case management sessions recorded since the last brief.\`, output_payload: { briefDate: dateStr, briefScope: scope, sourceCounts, classroomHitlItems: [], cmHitlItems: [], proposedSlackCheckins: [], recurringIssues: [] } }`.
   - In `mac-daemon/agent-worker.js`, when `result.noNewSessions === true`, mark the job `status: 'executed'` (archived in Briefs, NOT `needs_approval`) so quiet days create zero inbox clutter.
4. Keep `briefMarkdown` concise:
   - In `buildTrainingPrompt` for `combined`, instruct Gemini to output a crisp `## 30-Second Executive Summary` (3–5 short bullets max) instead of repeating long walls of text that are already inside the center-tabbed HITL cards.
5. Supervisor Coaching Rules Injection:
   - Read `/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/coaching-feedback-rules.md` (if present, up to 4,000 chars) and inject it into `GROUNDING_RULES` in both `mac-daemon/training-brief.js` and `mac-daemon/hitl-qa.js` so Justin's permanent feedback rules immediately shape future briefs and Q&A.

## 2. Mute Duplicate Rerun Digests (`render-webapp/src/app/api/agents/rerun-webhook/route.ts`)
- When an incoming Rerun webhook has a `title` matching `/Turn90 QA digest|Program L10 Brief|Leadership L10 Brief|Classroom HITL Brief/i`, save the `agent_jobs` row with `status: 'executed'` (archived in Briefs/More) instead of `'needs_approval'` so duplicate Rerun digests stop flooding `Needs You`.

## 3. Recurring Issues — Strict "Who + When" Attribution & Zero Same-Class Double-Counting
- In `render-webapp/src/lib/supabase.ts`, extend `RecurringIssue` with:
  ```ts
  person?: string;
  center?: string;
  sessionDates?: string[];
  ```
- In `mac-daemon/brief-history.js`:
  - For `training_brief`, build candidates strictly from `classroomHitlItems` and `cmHitlItems` with explicit `{ text, entity: personName, person: personName, center: item.location, sessionDate: item.sessionDate, evalId: item.evalId }` (only fall back to markdown bullets if both HITL arrays are empty).
  - When loading `priors` in `fetchPriorBriefs`, also select `output_payload` and extract prior HITL items (`evalId`, `facilitator`/`caseManager`, `location`, `sessionDate`, feedback text).
  - **Deduplicate by `evalId`:** A prior brief match ONLY counts if it came from a **different `evalId`** (or a prior item with a different `evalId` / `sessionDate`) — never flag the same Monday class twice!
  - Populate `person` (e.g., `"Matt Carlisle"`), `center` (e.g., `"Spartanburg"`), `entity` (`"Matt Carlisle — Spartanburg"`), and `sessionDates` (sorted distinct session dates across prior + current hits, e.g., `["2026-11-24", "2026-11-30"]`) on every returned recurring issue, and include Who + Dates in `prependRecurringIssuesSection`.
- In `render-webapp/src/components/AICeoWorkspace.tsx` (`RecurringIssuesBanner`):
  - Render `issue.person` / `issue.entity`, `issue.center`, and `issue.sessionDates` prominently as high-contrast badges on every recurring item (e.g., `[Matt Carlisle • Spartanburg]` + `Dates: 2026-11-24, 2026-11-30` + clean 1-line issue description).

## 4. Center Tabs + Top-Level "Ask a Question" & "Change How Feedback Is Given"
- Create `render-webapp/src/app/api/agents/hitl-rules/route.ts` (`POST /api/agents/hitl-rules`):
  - Accepts `{ ruleText: string, scope?: 'classroom' | 'case_management' | 'both', sourceJobId?: string }`.
  - Validates non-empty `ruleText`.
  - Creates a `knowledge_rule_save` row in `agent_jobs` with `status: 'approved'` (so `mac-daemon` executes it immediately via Realtime) and `output_payload: { ruleText, scope, sourceJobId, createdAt: nowIso }`.
- In `mac-daemon/agent-worker.js`:
  - Handle `job.job_type === 'knowledge_rule_save'` in `executeApprovedJob()`:
    - Apply `fixSttSpellings(ruleText)` (preserving Justin's wording).
    - Append a timestamped entry to BOTH:
      1. `/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/coaching-feedback-rules.md`
      2. `/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/coaching_feedback_rules.md`
    - Mark the job `status: 'executed'` with `execution_result: { action: 'coaching_rule_saved', files: [...] }`.
- In `render-webapp/src/components/TrainingBriefHitlPanel.tsx`:
  - Add **Center / Track Tabs** at the top of the panel: `All (${total})`, `Charleston (${chsCount})`, `Columbia (${colCount})`, `Spartanburg (${spbCount})`, `Case Management (${cmCount})` with counts.
  - Add a **prominent Top Bar** right inside `TrainingBriefHitlPanel` with two clear buttons:
    1. **`💬 Ask a Question About This Feedback`** — opens a top-level selector (pick any session card in the brief + type question) and submits via `onAskQuestion`, clearly labeled `"Reads full [MM:SS] session transcript • Sends nothing externally"`.
    2. **`⚙️ Change How Feedback Is Given`** — opens an inline box (`scope`: Classroom / Case Management / Both + rule textarea) with button **`Save Coaching Rule (Updates future AI feedback only — no emails/Slacks)`**, calling `POST /api/agents/hitl-rules` and showing confirmation.
  - On each individual `HitlItemCard`, style the **`💬 Ask a Question`** button as a clear indigo pill button right next to `Approve` / `Override` / `Flag for Coaching`.

## 5. Explicit Side-Effect Callouts & Action Button Labels (`render-webapp/src/components/AICeoWorkspace.tsx`)
- Above the Approve/Reject footer on **every** `needs_approval` card in `Needs You`, render a clear **"What Approving Will Do:"** banner AND update the Approve button label itself so Justin knows 100% whether an email or Slack will be sent:
  - `email_outreach`: Banner = `"✉️ SENDS EMAIL IMMEDIATELY: Sends 1 Gmail message to <toName || to> (<to>)."` | Button = `"Send Email to <shortName>"`
  - `slack_message` / Slack `task_assist`: Banner = `"💬 SENDS SLACK DM IMMEDIATELY: Sends 1 Slack message to <recipientName>."` | Button = `"Send Slack DM to <recipientName>"`
  - `training_brief`:
    - Count checked `proposedSlackCheckins` (`K`).
    - If `K === 0`: Banner = `"🔒 INTERNAL SAVE ONLY — Will NOT email or Slack anyone. Saves your HITL decisions and archives this brief."` | Button = `"Save HITL Review (No Messages Sent)"`
    - If `K > 0`: Banner = `"📋 STAGES ${K} SLACK DRAFT(S) (${recipientNames}) — Will NOT send Slack messages yet; each becomes its own 1-tap Slack card."` | Button = `"Save Review & Stage ${K} Slack Draft${K > 1 ? 's' : ''}"`
  - `l10_brief`:
    - Count checked To-Dos (`T`) and checked Slack/outreach items (`S`).
    - Banner = `"✅ INTERNAL + STAGING: Adds ${T} To-Do(s) to your list${S > 0 ? \` and stages \${S} draft message card(s) (nothing sent yet)\` : ' — Will NOT email or Slack anyone'}."` | Button = `"Save L10 Decisions (${T} To-Dos${S > 0 ? \`, \${S} Drafts\` : ', No Messages'})"`
  - `code_change`: Banner = `"💻 LOCAL GIT COMMIT${payload.pushOnApprove ? ' + PUSH' : ' ONLY'} — Will NOT email or Slack anyone."`
  - `knowledge_promote`: Banner = `"🧠 LOCAL KNOWLEDGE BASE SAVE — Will NOT email or Slack anyone."`
- Default `Training Brief` full markdown inside `Show details` to **collapsed** (`expandedNeedsBriefIds[job.id] === true`, i.e., collapsed by default) when structured HITL cards exist, so `Needs You` only shows the scannable cards + action banner unless Justin clicks `Expand Brief`.
