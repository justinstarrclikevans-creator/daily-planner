# Classroom & Case Management HITL Clarification Q&A

**Date:** 2026-12-01
**Target Repo:** `/Users/justinevans/Desktop/ToDo App` (`render-webapp/` + `mac-daemon/`)

## Overview

Add an inline **"Ask a question"** Q&A thread inside each Classroom and Case Management HITL review card in `TrainingBriefHitlPanel.tsx`. Justin can ask clarifying questions about the AI coaching feedback (e.g., exact `[MM:SS]` quotes, whether a role-play occurred, or what a participant said).

- **Primary Path (Full Transcript via `mac-daemon`):** When the Mac daemon is online, the question is saved as `status: 'pending'` on `agent_jobs.output_payload[listKey][itemIdx].qaThread`. `daily-planner-sync` picks it up via Supabase Realtime (~2–4s), reads the full session `transcript_text` from Turn90's SQLite database using Python `sqlite3`, answers via `gemini-3.8-flash` grounded in verbatim `[MM:SS]` quotes, and writes the answer back to Supabase.
- **Fallback Path (Summary Only via Render API):** If the Mac daemon is offline or the user clicks `"Use quick summary instead"`, `POST /api/agents/hitl-ask` answers directly on Render via Gemini REST API from the card's stored `coachingFeedback` / `feedback` / `summary` / `nextSessionRecommendations`.

## 1. Types (`render-webapp/src/lib/supabase.ts`)

Add `HitlQaEntry` and attach `qaThread?: HitlQaEntry[];` to `TrainingBriefHitlItem`:

```ts
export type HitlQaEntry = {
  id: string;
  question: string;
  answer?: string;
  status: 'pending' | 'answered' | 'error';
  source?: 'full_transcript' | 'brief_summary_fallback';
  askedAt: string;
  answeredAt?: string;
  error?: string;
};
```

## 2. Daemon Handler (`mac-daemon/hitl-qa.js` & `mac-daemon/agent-worker.js`)

Create `mac-daemon/hitl-qa.js` exporting `processPendingHitlQuestions(jobOrId)` and `drainPendingHitlQuestions()`.

### Scanning & Concurrency
- Query `agent_jobs` where `job_type = 'training_brief'` and `status IN ('needs_approval', 'completed')` (recent 25 rows ordered by `updated_at DESC`).
- Inspect `output_payload.classroomHitlItems` and `output_payload.cmHitlItems` for any `qaThread` entry with `status === 'pending'`.
- Track an in-memory `inFlightQaIds = new Set()` keyed by `${jobId}:${qa.id}` so concurrent Realtime + polling loops never double-process the same question.

### WAL-Safe SQLite Transcript Fetch
- DB path: `/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/app_database.sqlite`.
- **CRITICAL:** The SQLite database runs in WAL mode. NEVER use `sqlite3 -readonly` (fails with error 14) or `immutable=1` (misses uncommitted WAL frames). Always use Python `sqlite3` with `timeout=5.0` via `execFileSync('python3', ...)`, passing `evalId` as a parameterized SQL argument (`conn.execute(sql, (eval_id,))`).
- For `classroomHitlItems`: query `class_facilitation_evaluations` by `id = ?` for:
  `id, location, session_title, facilitator_name, class_date, created_at, class_headcount, detected_session_type, summary_markdown, coaching_feedback, transcript_text`
  (deliberately exclude all numeric score columns).
- For `cmHitlItems`: query `case_management_evaluations` by `id = ?` for:
  `id, location, session_title, cm_name, session_type, created_at, summary_markdown, feedback, next_session_recommendations, referrals_detected, apricot_notes, transcript_text, participant_name, program`.

### Prompt & Turn90 Guardrails
- Include session metadata, stored feedback/summary (classroom feedback passed through `stripScores` — reuse/export `stripScores` from `training-brief.js`), last 4 answered `qaThread` turns for follow-up context, and `transcript_text` (clipped safely at ~120,000 chars).
- Prompt rules:
  - Answer ONLY from the stored transcript and evaluation feedback for this session.
  - Cite exact verbatim `[MM:SS]` quotes (`6–35 words`) from `transcript_text` whenever evidence exists; if `transcript_text` is empty or does not contain the answer, state that clearly rather than guessing.
  - For classroom sessions: **ZERO numeric scores** (no points, `/5`, `/10`, percentages, or rubric numbers). Also run the final answer through `stripScores` for classroom items as a safety net.
  - Zero example leakage from manuals, playbooks, or reference documents.
  - Concise, direct supervisor-facing tone (2–6 sentences or short bullets).
- Call `callGeminiWithRetry({ model: 'gemini-3.8-flash', contents: prompt, config: { temperature: 0.2 } }, 2)`.

### Safe Write-Back
- Right before writing back to Supabase, re-read the latest `agent_jobs` row (`output_payload`) so concurrent HITL decision/note edits by Justin are preserved.
- Update only the matching `qa.id` entry in `output_payload[listKey][itemIdx].qaThread` with:
  - On success: `{ status: 'answered', answer, source: transcriptFound ? 'full_transcript' : 'brief_summary_fallback', answeredAt: new Date().toISOString() }`
  - On error: `{ status: 'error', error: err.message, answeredAt: new Date().toISOString() }`
- Update `agent_jobs` (`output_payload`, `updated_at`).

### Wiring in `mac-daemon/agent-worker.js`
- Require `{ drainPendingHitlQuestions }` from `./hitl-qa`.
- Call `await drainPendingHitlQuestions()` inside `drainAgentJobs()`.
- In the Supabase Realtime `UPDATE` listener on `agent_jobs`, when `payload?.new?.job_type === 'training_brief'`, trigger `setTimeout(() => drainPendingHitlQuestions(), 150)`.

## 3. Next.js API Route (`render-webapp/src/app/api/agents/hitl-ask/route.ts`)

`POST /api/agents/hitl-ask` accepting:
`{ jobId: string, listKey: 'classroomHitlItems' | 'cmHitlItems', itemIdx: number, question: string, fallbackOnly?: boolean, entryId?: string }`

- Validate `jobId`, `listKey`, `itemIdx`, and non-empty `question` (unless `entryId` + `fallbackOnly` is retrying an existing pending entry).
- Fetch the `agent_jobs` row and `agent_settings` (`id=eq.default`) via `supabaseFetch`.
- Determine `daemonOnline`: `daemon_heartbeat_at` within 3 minutes (180,000 ms).
- If `entryId` is provided and `fallbackOnly === true`: locate that existing entry in `qaThread` and answer it via summary fallback immediately.
- Otherwise create a new `HitlQaEntry` (`id: crypto.randomUUID()`, `question: question.trim()`, `status: 'pending'`, `askedAt: nowIso`).
- **If `daemonOnline && !fallbackOnly`:**
  - Append the `pending` entry to `output_payload[listKey][itemIdx].qaThread`, `PATCH /agent_jobs?id=eq.${jobId}`, and return `{ ok: true, entry, mode: 'daemon_queued', job: updatedJob }`.
- **If `!daemonOnline || fallbackOnly`:**
  - Call Gemini REST API (`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${process.env.GEMINI_API_KEY}`) using the item's `coachingFeedback` / `feedback` / `summary` / `nextSessionRecommendations` + prior `qaThread` (last 4 answered entries).
  - Enforce the same Turn90 guardrails (no numeric classroom scores, explicitly note that full transcript was unavailable because the Mac daemon is offline or quick summary mode was requested).
  - Save the entry with `status: 'answered'`, `source: 'brief_summary_fallback'`, `answeredAt` into `output_payload[listKey][itemIdx].qaThread`, `PATCH /agent_jobs?id=eq.${jobId}`, and return `{ ok: true, entry, mode: 'summary_fallback', job: updatedJob }`.

## 4. Frontend UI (`TrainingBriefHitlPanel.tsx` & `AICeoWorkspace.tsx`)

### `render-webapp/src/components/TrainingBriefHitlPanel.tsx`
- Add optional props:
  - `onAskQuestion?: (listKey: HitlListKey, itemIdx: number, question: string, opts?: { fallbackOnly?: boolean; entryId?: string }) => Promise<void>;`
  - `daemonOnline?: boolean;`
- Inside each `HitlItemCard`:
  - Add a compact **"Ask a question"** toggle button (`MessageSquare` icon from `lucide-react`) with a count badge when `qaThread.length > 0`.
  - Auto-expand if `qaThread.length > 0`.
  - Render `qaThread` items cleanly:
    - Question bubble/header + AI answer (`whitespace-pre-wrap`).
    - Source pill: `Full Transcript` (emerald) or `Summary Fallback` (amber).
    - While `status === 'pending'`: show subtle spinner (`Checking full session transcript…`) and a `"Use quick summary instead"` button (`onAskQuestion(listKey, idx, qa.question, { fallbackOnly: true, entryId: qa.id })`).
    - If `status === 'error'`: show error text and retry button.
  - Inline input + **Ask** button (`Enter` submits, disabled while submitting) with placeholder `"Ask about a [MM:SS] quote, facilitator move, or participant response…"`.

### `render-webapp/src/components/AICeoWorkspace.tsx`
- Pass `daemonOnline={daemonOnline}` and `onAskQuestion={...}` to **both** `<TrainingBriefHitlPanel />` render sites (Needs You tab and Briefs tab), passing the real `job.id` to `onAskQuestion` (not `briefs-${job.id}`).
- Add `askHitlQuestion(job: AgentJob, listKey, itemIdx, question, opts)`:
  - Optimistically append/update the `HitlQaEntry` in `payloadDrafts[job.id]` and `jobs`.
  - Call `POST /api/agents/hitl-ask`.
  - Update state with the returned `job` / `entry`.
  - If `mode === 'daemon_queued'`, run a lightweight poll (every 2.5s for up to 25s while any `qaThread` entry on that job is `pending`) in addition to Supabase Realtime so the answer renders promptly.
- **State-merge fix:** Whenever `jobs` updates from Realtime or polling and `payloadDrafts[job.id]` exists, merge server `qaThread` entries into `payloadDrafts[job.id]`'s `classroomHitlItems` / `cmHitlItems` by `qa.id` (preferring `'answered'` / `'error'` over `'pending'`), so daemon answers appear immediately without overwriting Justin's unsaved HITL decisions/notes.
