# Simplify ToDo App: Collapsible Caret Sidebar, Clear Brief Framing, Plain Information Only & Removal of Quick Actions / App Builder

**Date:** 2026-12-02
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`render-webapp/` + `mac-daemon/`)

## Modern Web Guidance Standards
- Use native `<details>` + `<summary>` elements for collapsible sidebar sections and brief subsections.
- Never put heading elements (`<h2>`, `<h3>`, etc.) inside `<summary>` (keep `<summary>` text plain/styled spans so screen readers & keyboard users can toggle cleanly).
- Place the chevron indicator immediately before the label text (leading chevron), rotating cleanly on `details[open]`.
- Collapse secondary tools and long written summaries by default so primary content stays uncluttered.

## 1. Sidebar Protection with Collapsible Carets & App Simplification
### `render-webapp/src/app/page.tsx`
1. Rename top-level workspace navigation labels to plain English (desktop rail & mobile bottom nav):
   - `Tasks`
   - `Briefs & Approvals` (replaces `AI CEO`)
   - `Notes`
2. Rebuild the Left Sidebar (desktop `aside` + mobile drawer) using native `<details>` + `<summary>` carets:
   - **`Projects` (`<details open>`)**: `All Open Tasks` + project filters + compact `+ New project` input.
   - **`Day Planning Tools` (`<details>`, closed by default)**: houses `Paste Transcript / Plan Day`, `Auto-Sort General Tasks`, `Focus Timer`, and `Calendar Timeline On/Off` toggle.
   - **`My Why & Weekly Goal` (`<details>`, closed by default)**: collapse `SynapseAnchorBanner` inside a compact 1-line `<details>` caret bar (or sidebar caret) instead of an always-open tall banner pushing content down.

### `render-webapp/src/components/AICeoWorkspace.tsx`
1. Simplify sub-navigation to **2 primary tabs**:
   - `Needs Your Review (N)`
   - `Past Briefs`
2. Add a compact collapsible left sidebar or top disclosure panel **`Settings & Manual Tools`** (`<details>`, closed by default) containing:
   - Daemon connection status + SMS Nudge toggle
   - `Manual Briefs & Drafts`: `Generate Daily Training Brief`, `Prep Program L10`, `Prep Leadership L10`, `Draft a Slack Message`
   - `Projects & Connections` (Ventures, Gmail/Slack/Rerun settings)

### `render-webapp/src/components/NotesWorkspace.tsx`
1. Replace the double-stacked group tabs + 10 flat folder pills in the notes sidebar with 3 clean collapsible `<details>` folder carets:
   - `Personal Notes` (`open` by default)
   - `Training & AI Rules` (closed by default)
   - `Archived` (closed by default)

## 2. Remove Quick Actions & App Builder
- Delete the `"Quick Actions & App Builder"` banner/toolbar (`quick-actions-heading`, `quickPanel === 'code'`, `handleSubmitCodeChange` UI) and the `"AI Builder: Code Change Diff Preview"` block from `AICeoWorkspace.tsx`.
- Filter out any `job.job_type === 'code_change'` items from `Needs Your Review` so code diffs and file lists never appear in the review feed.

## 3. Unmistakable Brief Start / End Framing & Caret Subsections (`AICeoWorkspace.tsx`)
Wrap every card in `Needs Your Review` and `Past Briefs` with unmistakable start/end visual boundaries:
- **Start Header Band:** Colored top accent border (`border-t-4 border-emerald-500` for Training & CM Brief, `border-amber-500` for L10 Meeting Brief, `border-fuchsia-500` for Slack Draft, `border-indigo-500` for Email Draft) + contrasting header strip (`bg-[#1C212E] border-b border-white/10 px-5 py-3.5`) showing **`CARD X OF N`** pill, plain-English type badge, Date, and bold Title.
- **Collapsible Carets Inside Each Brief:** Put `Recurring Patterns`, `Full Written Summary`, and `Optional Slack Check-In Drafts` inside native `<details>` carets (`<summary>` with leading chevron + item count) so subsections open on demand.
- **End Footer Band + Clear Separation:** Distinct footer bar (`bg-[#181C27] border-t border-white/10 px-5 py-3.5`) with the plain-English `"What happens when you click..."` summary and action buttons, followed by `space-y-8` spacing and a subtle centered `— End of Card X —` divider between multiple cards.

## 4. Remove ALL Code, JSON, Prompts & Technical Paths from Briefs
### `render-webapp/src/components/AICeoWorkspace.tsx`
- Completely remove the `Raw prompt` `<pre>` block and `Payload JSON` `<pre>` block (`Show details` debug dump). Replace with a clean `<details><summary>Read Full Written Summary</summary>...</details>` caret showing ONLY human-readable summary prose.
- Replace any monospace file paths / technical strings (`savedKnowledgeFiles`, `filePath`) with plain English (`"Saved to your AI Coach rules"`).

### `render-webapp/src/components/FormattedDocument.tsx`
- Strip leaked JSON wrappers, fenced code markers (` ```...``` `), database table names (`class_facilitation_evaluations`, `case_management_evaluations`), raw `/Users/...` file paths, and `#evalId` tags.
- Render inline `code` and `pre` elements as clean, normal sans-serif prose (`font-sans`, **no `font-mono` green code pills or dark terminal code boxes**).

### `mac-daemon/training-brief.js` & `mac-daemon/l10-brief.js`
- Add explicit prompt rule: `"PLAIN INFORMATION ONLY: Never output code blocks, backticks, JSON, database/table names, eval IDs, or file paths. Write in clear everyday English."`

## 5. Plain-English Button & Term Labels Everywhere
Keep underlying enum values (`'keep' | 'defer' | 'drop'`, `'approve' | 'override' | 'flag_retrain'`, etc.) intact for backend compatibility, while changing every user-facing label and helper text to plain English:
- **`L10BriefHitlPanel.tsx`:**
  - `"IDS Issues"` → **`Issues to Discuss (IDS)`**
    - `'keep'` → **`Discuss This Week`**
    - `'defer'` → **`Save for Next Week`** *(replaces `"Defer"`)*
    - `'drop'` → **`Remove (Not Needed)`**
  - `"Suggested To-Dos"` → **`Suggested Tasks`**
    - `'add_todo'` → **`Add to My Tasks`**
    - `'stage_outreach'` → **`Create Slack Draft (Won't Send Yet)`**
    - `'skip'` → **`Don't Add`**
  - `"Open Loops by Person"` → **`Follow-Ups by Person`**
    - `'stage_checkin'` → **`Create Slack Check-In Draft`**
    - `'resolved'` → **`Already Handled`**
    - `'keep_open'` → **`Check Again Next Week`**
  - `"Rocks & Headlines"` → **`Goals & Updates`**
    - `'acknowledge'` → **`Looks Right`**
    - `'add_correction'` → **`Add Correction Note`**
- **`TrainingBriefHitlPanel.tsx`:**
  - Header → **`Staff Coaching Feedback to Review`**
  - `'approve'` → **`Looks Good`**
  - `'override'` → **`Rewrite This Feedback`**
  - `'flag_retrain'` → **`Flag for 1-on-1 Coaching`**
  - `"Save correction to Training-Agent"` → **`Teach AI Coach to remember this correction for future sessions`**
- **`AICeoWorkspace.tsx` & `NotesWorkspace.tsx`:**
  - `"Revise"` → **`Ask AI to Rewrite`**
  - `"Dismiss"` / `"Reject"` → **`Skip & Archive (Do Nothing)`**
  - `"Graduate to Knowledge Base"` → **`Save as Permanent AI Rule`**
