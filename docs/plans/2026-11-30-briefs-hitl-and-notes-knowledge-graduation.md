# Implementation Plan: Interactive HITL Briefs & Notes → Knowledge Base Graduation

**Date:** 2026-11-30  
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`mac-daemon/` + `render-webapp/` on `main`)  
**Guardrails:**
- Read `/Users/justinevans/Desktop/ToDo App/AGENTS.md` and `/Users/justinevans/Desktop/ToDo App/render-webapp/AGENTS.md` first.
- **Webapp Only:** Strictly target `render-webapp/` and `mac-daemon/` (never reference or create an iOS companion app).
- **Strict 1-Tap Approval Gate:** Never auto-send outbound Slack or Gmail messages; always stage them as `needs_approval` cards in `agent_jobs`.
- **Letterly Verbatim Rule:** Preserve Justin's raw verbatim voice wording for all promoted resources and coaching corrections (fix only obvious STT spellings such as `Turn90`, `LS/CMI`, `SYNAPSE`, `843FC`).

---

## 1. Decouple Briefs from Notes (`mac-daemon/agent-worker.js`)

1. **Stop Writing Briefs to `notes`:**
   - In both `training_brief` and `l10_brief` approval handlers, **remove** calls to `upsertBriefNote(...)`. Briefs must live exclusively in `agent_jobs` (`status: 'needs_approval'` → `'executed'`).
2. **Training Brief HITL + Knowledge Base Save (`training_brief`):**
   - Keep `processTrainingBriefHitl(...)` and selected Slack check-in staging (`needs_approval` Slack cards).
   - If any item in `classroomHitlItems` or `cmHitlItems` has `saveToKnowledgeBase: true` and a non-empty `supervisorCorrection`, save/append the verbatim correction as a dated markdown note in:
     `/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/daily-briefs/`
     and record the saved file path(s) in `execution_result.savedKnowledgeFiles`.
3. **L10 Brief Structured HITL (`l10_brief`):**
   - When generating an `l10_brief`, populate `output_payload.l10HitlItems` alongside `output_markdown`:
     ```ts
     {
       idsIssues: Array<{ id: string; text: string; decision: 'keep' | 'defer' | 'drop'; note: string }>;
       suggestedTodos: Array<{ id: string; text: string; decision: 'add_todo' | 'stage_outreach' | 'skip'; note: string }>;
       openLoops: Array<{ id: string; person: string; text: string; decision: 'stage_checkin' | 'resolved' | 'keep_open'; note: string }>;
       rocksHeadlines: Array<{ id: string; text: string; decision: 'acknowledge' | 'add_correction'; note: string }>;
     }
     ```
     Default decisions: `idsIssues` → `'keep'`, `suggestedTodos` → `'add_todo'`, `openLoops` → `'keep_open'`, `rocksHeadlines` → `'acknowledge'`.
   - When approving an `l10_brief`:
     - For `suggestedTodos` with `decision === 'add_todo'`: insert into Supabase `todos` (so `daily-planner-sync` syncs them to Apple Reminders on the next 1-minute cycle).
     - For `suggestedTodos` with `decision === 'stage_outreach'` or `openLoops` with `decision === 'stage_checkin'`: insert a NEW `needs_approval` card into `agent_jobs` (respecting the 1-Tap Approval Gate — never auto-send).
     - Save all decisions (`idsIssues`, `openLoops`, `rocksHeadlines`, `createdTodos`, `stagedCards`) into `execution_result` with `action: 'l10_brief_processed'` (and no `noteId`).

---

## 2. Interactive Briefs Tab & `L10BriefHitlPanel.tsx` (`render-webapp/`)

1. **Types (`render-webapp/src/lib/supabase.ts`):**
   - Add `saveToKnowledgeBase?: boolean` to `TrainingBriefHitlItem`.
   - Add TypeScript types for `L10HitlDecision`, `L10HitlItems`, `L10BriefPayload`, and `KnowledgePromotePayload`.
2. **`render-webapp/src/components/L10BriefHitlPanel.tsx`:**
   - Match `TrainingBriefHitlPanel.tsx`'s dark-mode visual style (`bg-[#1B1E26] border border-white/[0.06]`) and accessibility attributes.
   - Render interactive decision pills + optional 1-line note input for:
     - **IDS Issues:** `Keep` / `Defer` / `Drop`
     - **Suggested To-Dos:** `Add to ToDo` / `Stage Outreach` / `Skip`
     - **Open Loops by Person:** `Stage Check-In` / `Resolved` / `Keep Open`
     - **Rocks & Headlines:** `Acknowledge` / `Add Correction`
   - Support graceful fallback parsing from `output_markdown` if an older `l10_brief` job lacks `output_payload.l10HitlItems`.
3. **`render-webapp/src/components/TrainingBriefHitlPanel.tsx`:**
   - When `decision === 'override'` or `'flag_retrain'`, render a compact checkbox `"Save correction to Training-Agent"` bound to `item.saveToKnowledgeBase`.
4. **`render-webapp/src/components/AICeoWorkspace.tsx`:**
   - Add a dedicated **Briefs** sub-tab to `subTabs` / `tabRefs` (alongside `needs_you`, etc.) that lists `training_brief` and `l10_brief` jobs from `agent_jobs` with an **Active** vs. **Archived** filter, so Justin can review and interact with all briefs without touching `notes`.
   - Render `L10BriefHitlPanel` inside `l10_brief` cards (both in `Needs You` and `Briefs`), persisting edits to `output_payload` via Supabase update before approval.

---

## 3. Notes → Knowledge Base Graduation (`NotesWorkspace.tsx` + `mac-daemon/agent-worker.js`)

1. **`render-webapp/src/components/NotesWorkspace.tsx`:**
   - Add quick view pills / folder grouping separating:
     - **Personal Vault** (personal notes like `Notes`, `Recipes`, `BIRTHDAYS`, etc.)
     - **Knowledge Candidates** (`Training (Turn90 & SYNAPSE)`, `Knowledge Base`, `Later`)
     - **Archived Briefs** (`Archived Briefs`)
     - **Promoted** (`Promoted`)
   - Add a **"Graduate to Knowledge Base"** panel on the selected note with:
     - **Mode selector:** `Resource (references/*.md, verbatim)` (default) or `Skill (SKILL.md)`.
     - **Target repo selector:** `Training-Agent` (default — general clinical & SYNAPSE coaching), `Turn90`, `SYNAPSE App`, `Assistant`.
     - **Action button:** `Stage Promotion (Needs You)` → inserts a `knowledge_promote` job (`status: 'queued'`, `agent_role: 'ceo'`) into `agent_jobs` with `output_payload: { noteId, noteTitle, mode, targetRepo }`.
2. **`mac-daemon/agent-worker.js` (`knowledge_promote` handler):**
   - **On `queued` execution:**
     - Fetch the note from Supabase `notes`.
     - Compute the target path:
       - `Training-Agent` resource: `/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/<slug>.md`
       - `Turn90` resource: `/Users/justinevans/Desktop/Turn90/.agents/skills/case-management-evaluation/references/<slug>.md`
       - `SYNAPSE App` resource: `/Users/justinevans/Desktop/SYNAPSE App/docs/knowledge/<slug>.md`
       - `Assistant` resource: `/Users/justinevans/Desktop/Assistant/references/<slug>.md`
       - Any repo skill: `<repo>/.agents/skills/<slug>/SKILL.md` (with valid YAML `name` + third-person `description` frontmatter).
     - Draft the file content (**strictly preserving verbatim wording** for resources — fixing only obvious STT spellings like `Turn90`, `LS/CMI`, `SYNAPSE`, `843FC`).
     - Update the `agent_jobs` row to `status: 'needs_approval'` with a clear Markdown preview + target path in `output_markdown` and `{ ...payload, targetPath, draftedContent, slug }` in `output_payload`.
   - **On `approved` execution:**
     - Write `draftedContent` to `targetPath` (creating parent directories if needed).
     - Commit the new file in that target repo's git (`git add <file> && git commit -m "docs(knowledge): promote <slug> from Notes"` — do NOT auto-push).
     - Update the Supabase `notes` row to `folder = 'Promoted'` and append a footer `\n\n---\nPromoted to: <targetPath>`.
     - Mark the job `executed` with `{ action: 'knowledge_promoted', targetPath, noteId }`.

---

## 4. Verification Requirements

Before finishing:
1. Run `node --check` on all modified `mac-daemon/*.js` files.
2. Run `npm run build` inside `/Users/justinevans/Desktop/ToDo App/render-webapp`.
3. Do NOT commit or push in `/Users/justinevans/Desktop/ToDo App`.
