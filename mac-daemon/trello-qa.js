'use strict';

/**
 * Trello "@ai" comment Q&A (Path A).
 *
 * Justin comments "@ai <question>" (or "?ai", "ai:", "ask ai") on any Trello card. The approval poll in
 * trello-sync.js calls enqueueTrelloCardQuestion(), which immediately posts a "🤖 Looking into this…"
 * placeholder and returns. A single-concurrency background worker then gathers card context, asks headless
 * Claude Code (read-only, with qa-search-cli.js for Slack/Gmail/Supabase lookups), falls back to Gemini, and
 * edits the placeholder in place with the answer.
 *
 * Strictly read-only: this never sends email/Slack/SMS/social messages, never edits drafts, never writes
 * to Supabase. The only side effect is the Trello comment reply.
 */

const path = require('path');
const { execFile } = require('child_process');

const CLAUDE_BIN = '/Users/justinevans/.local/bin/claude';
const CLAUDE_CWD = '/Users/justinevans/Desktop/ToDo App';
const CLAUDE_TIMEOUT_MS = 180_000;
const QA_SEARCH_CLI = path.join(__dirname, 'qa-search-cli.js');
const GEMINI_MODEL = 'gemini-3.8-flash';
const PLACEHOLDER_TEXT = '🤖 Looking into this…';
const REPLY_PREFIX = '🤖 **AI Answer:**\n\n';
const REPLY_LIMIT = 15_500; // Trello comment hard limit is 16,384
const LISTS_CACHE_TTL_MS = 5 * 60 * 1000;
const TASK_ID_RE = /taskId:\s*([0-9a-f-]{36})/i;
const JOB_ID_RE = /jobId:\s*([0-9a-f-]{36})/i;

const AI_QUESTION_RE = /^\s*(?:@ai|\?ai|ai:|ask\s+ai\b[:\s,-]*)(?:\s+([\s\S]*))?$/i;
const DEFAULT_QUESTION =
    'Explain what this card is about, where it came from (check Slack, Gmail, Supabase tasks/jobs, and local docs/repos if needed), and what concrete next step I should take.';

const LOCAL_REPOS = [
    '/Users/justinevans/Desktop/Turn90/apps/first-shift',
    '/Users/justinevans/Desktop/ToDo App',
    '/Users/justinevans/Desktop/SYNAPSE App',
    '/Users/justinevans/Desktop/SOPS',
    '/Users/justinevans/Desktop/T90 App Skills',
    '/Users/justinevans/Desktop/Training-Agent',
];

const STOP_WORDS = new Set(
    'a an and are as at be by can could did do does for from had has have how i in is it its me my of on or our should so that the their them then there this to was we what when where which who why will with would you your about into just card task please tell explain more context background next step steps ai'.split(
        ' '
    )
);

// ---------------------------------------------------------------------------
// Trigger parsing
// ---------------------------------------------------------------------------
function isAiQuestionComment(text) {
    if (!text) return false;
    const s = String(text).trim();
    if (s.startsWith('🤖')) return false;
    return AI_QUESTION_RE.test(s);
}

function extractAiQuestion(text) {
    const m = AI_QUESTION_RE.exec(String(text || '').trim());
    const q = String((m && m[1]) || '').trim();
    return q || DEFAULT_QUESTION;
}

// ---------------------------------------------------------------------------
// Queue (single concurrency, non-blocking)
// ---------------------------------------------------------------------------
const inFlightOrDoneIds = new Set();
const queue = [];
let workerRunning = false;

async function enqueueTrelloCardQuestion({ creds, trelloRequest, boardId, card, cardId, commentAction, jobId, taskId, sb }) {
    const actionId = commentAction?.id;
    if (!actionId || !cardId || inFlightOrDoneIds.has(actionId)) return { queued: false, reason: 'duplicate_or_invalid' };
    inFlightOrDoneIds.add(actionId);
    if (inFlightOrDoneIds.size > 2000) {
        // Bound memory: drop the oldest entries (Set preserves insertion order).
        const drop = inFlightOrDoneIds.size - 1500;
        let i = 0;
        for (const id of inFlightOrDoneIds) {
            if (i++ >= drop) break;
            inFlightOrDoneIds.delete(id);
        }
    }

    let placeholderId = null;
    try {
        const res = await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, { text: PLACEHOLDER_TEXT });
        placeholderId = res?.id || null;
    } catch (e) {
        console.warn(`[Trello Q&A] Placeholder comment failed (answer still queued): ${e.message || e}`);
    }

    queue.push({ creds, trelloRequest, boardId, card, cardId, commentAction, jobId, taskId, sb, placeholderId });
    console.log(`[Trello Q&A] Queued @ai question on "${String(card?.name || cardId).slice(0, 80)}" (${queue.length} in queue).`);
    // Fire-and-forget: the approval poll must never wait on Claude Code.
    setImmediate(() => {
        processQaQueue().catch((e) => console.error('[Trello Q&A] Worker crashed:', e.message || e));
    });
    return { queued: true, placeholderId };
}

async function processQaQueue() {
    if (workerRunning) return;
    workerRunning = true;
    try {
        while (queue.length) {
            const item = queue.shift();
            try {
                await answerQuestion(item);
            } catch (e) {
                console.error('[Trello Q&A] Answer failed:', e.message || e);
                await deliverReply(item, `Sorry — I couldn't answer this one (${String(e.message || e).slice(0, 300)}). Try commenting \`@ai\` again in a minute.`).catch(() => {});
            }
        }
    } finally {
        workerRunning = false;
    }
}

// ---------------------------------------------------------------------------
// Context assembly
// ---------------------------------------------------------------------------
const listsCache = new Map(); // boardId → { at, lists }

async function getBoardLists(creds, trelloRequest, boardId) {
    const hit = listsCache.get(boardId);
    if (hit && Date.now() - hit.at < LISTS_CACHE_TTL_MS) return hit.lists;
    const lists = await trelloRequest(creds, 'GET', `/boards/${boardId}/lists`, { fields: 'id,name' });
    listsCache.set(boardId, { at: Date.now(), lists: Array.isArray(lists) ? lists : [] });
    return listsCache.get(boardId).lists;
}

async function gatherCardQaContext({ creds, trelloRequest, boardId, card, cardId, jobId, taskId, sb, commentAction }) {
    const desc = String(card?.desc || '');
    const resolvedTaskId = taskId || TASK_ID_RE.exec(desc)?.[1] || null;
    const resolvedJobId = jobId || JOB_ID_RE.exec(desc)?.[1] || null;

    const settled = await Promise.allSettled([
        boardId ? getBoardLists(creds, trelloRequest, boardId) : Promise.resolve([]),
        trelloRequest(creds, 'GET', `/cards/${cardId}/checklists`),
        trelloRequest(creds, 'GET', `/cards/${cardId}/actions`, { filter: 'commentCard', limit: 15 }),
        resolvedTaskId && sb
            ? sb
                  .from('tasks')
                  .select('id, title, description, status, list_name, source, due_date, estimated_minutes, first_five_minutes, subtasks, created_at, updated_at')
                  .eq('id', resolvedTaskId)
                  .limit(1)
            : Promise.resolve({ data: [] }),
        resolvedJobId && sb
            ? sb
                  .from('agent_jobs')
                  .select('id, job_type, title, status, prompt, output_markdown, output_payload, revision_feedback, execution_error, created_at, updated_at')
                  .eq('id', resolvedJobId)
                  .limit(1)
            : Promise.resolve({ data: [] }),
    ]);
    const val = (i) => (settled[i].status === 'fulfilled' ? settled[i].value : null);

    const lists = val(0) || [];
    const listName = lists.find((l) => l.id === card?.idList)?.name || '';
    const checklists = (val(1) || []).map((cl) => ({
        name: cl.name,
        items: (cl.checkItems || []).map((it) => `${it.state === 'complete' ? '[x]' : '[ ]'} ${it.name}`),
    }));
    const comments = (val(2) || [])
        .filter((a) => a && a.id !== commentAction?.id)
        .map((a) => ({ date: a.date, by: a.memberCreator?.fullName || a.memberCreator?.username || '', text: String(a.data?.text || '') }))
        .filter((c) => c.text.trim() && c.text.trim() !== PLACEHOLDER_TEXT)
        .reverse(); // oldest → newest so multi-turn threads read naturally
    const task = val(3)?.data?.[0] || null;
    const job = val(4)?.data?.[0] || null;

    return {
        card: {
            id: cardId,
            name: card?.name || '',
            desc,
            list: listName,
            due: card?.due || null,
            dueComplete: Boolean(card?.dueComplete),
            labels: (card?.labels || []).map((l) => l.name || l.color).filter(Boolean),
        },
        checklists,
        comments,
        task,
        job,
    };
}

// ---------------------------------------------------------------------------
// Claude Code (headless) + Gemini fallback
// ---------------------------------------------------------------------------
function buildClaudePrompt(ctx, question) {
    const cli = `node "${QA_SEARCH_CLI}"`;
    return `You are Justin Evans's read-only research assistant answering a question he left as a comment on one of his Trello cards ("Justin HQ — Daily Flow" board). Your stdout is posted verbatim as a Trello comment reply (Markdown is fine). Be concise, concrete, and cite where each fact came from (Slack channel + date, email sender + subject + date, file path, etc.).

## Justin's question
${question}

## Trello card (pre-fetched)
${JSON.stringify(ctx.card, null, 2)}

## Card checklists
${ctx.checklists.length ? JSON.stringify(ctx.checklists, null, 2) : '(none)'}

## Prior comment thread on this card (oldest → newest; lines starting with 🤖 are earlier AI/bot replies)
${ctx.comments.length ? ctx.comments.map((c) => `- [${c.date}] ${c.by}: ${c.text.slice(0, 2500)}`).join('\n') : '(none)'}

## Linked Supabase task (public.tasks)
${ctx.task ? JSON.stringify(ctx.task, null, 2) : '(none)'}

## Linked Supabase agent job (public.agent_jobs)
${ctx.job ? JSON.stringify(ctx.job, null, 2) : '(none)'}

## How to look things up (read-only)
Whenever the question asks who/when/what happened in Slack, huddles, or email — or when the card description is sparse (e.g. just "Call Ramon") — search for background with these read-only commands (each prints JSON):
- ${cli} --slack "<keywords>"   (Slack messages + huddle notes)
- ${cli} --gmail "<keywords>"   (Gmail across Justin's connected accounts; Gmail search syntax works, e.g. from:ramon newer_than:30d)
- ${cli} --tasks "<keywords>"   (Supabase tasks)
- ${cli} --jobs "<keywords>"    (Supabase agent jobs / drafts / briefs)
Add --limit=N to widen results. Try 2–3 keyword variations (names, companies, topics) before concluding there is no context.
For technical or SOP questions, read local files in: ${LOCAL_REPOS.join(', ')}.

## Hard safety rules (non-negotiable)
- You are strictly READ-ONLY. Never create, modify, or delete files. Never run git commit, push, reset, checkout, or stash. Never insert/update/delete database rows or call write APIs.
- NEVER send outbound emails, Slack messages, SMS/iMessages, or social replies — Justin's Strict 1-Tap Approval Gate applies to every outbound message.
- If Justin asks you to draft a message, put the proposed text directly in your reply.${
        ctx.job && ctx.job.status === 'needs_approval'
            ? ' This card is a pending "Needs Approval (1-Tap)" draft: tell Justin that a plain comment (without @ai) on this card revises the staged draft directly.'
            : ''
    }
- Never print secrets, tokens, or .env values.
- Turn90 domain rules: Turn90 has Modules 1–6, 8, and 9 only (there is no Module 7); never report numeric classroom scores; there is no iOS companion app (webapp only).

## Output
Reply with ONLY the answer text for the Trello comment (no preamble about what you are going to do). Lead with the direct answer, then supporting context with sources, then a "**Next step:**" line when relevant. Keep it under ~600 words.`;
}

function cleanChildEnv() {
    const env = { ...process.env };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']) {
        delete env[k];
    }
    return env;
}

function runClaudeCode(prompt) {
    return new Promise((resolve) => {
        execFile(
            CLAUDE_BIN,
            ['-p', prompt, '--dangerously-skip-permissions'],
            { cwd: CLAUDE_CWD, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: cleanChildEnv() },
            (err, stdout) => {
                const out = String(stdout || '').trim();
                if (err) {
                    resolve({ ok: false, error: err.killed ? 'timed out' : String(err.message || err).split('\n')[0].slice(0, 300), stdout: out });
                    return;
                }
                resolve(out ? { ok: true, text: out } : { ok: false, error: 'empty output' });
            }
        );
    });
}

function significantKeywords(text, max = 5) {
    const seen = new Set();
    const out = [];
    for (const raw of String(text || '').split(/[^A-Za-z0-9@.'_-]+/)) {
        const w = raw.replace(/^['.-]+|['.-]+$/g, '');
        const lw = w.toLowerCase();
        if (w.length < 3 || STOP_WORDS.has(lw) || seen.has(lw) || /^[0-9a-f-]{20,}$/i.test(w)) continue;
        seen.add(lw);
        out.push(w);
        if (out.length >= max) break;
    }
    return out;
}

async function geminiFallbackAnswer(ctx, question, claudeError) {
    const search = require('./qa-search-cli');
    const keywords = significantKeywords(`${ctx.card.name} ${question === DEFAULT_QUESTION ? '' : question}`);
    const query = keywords.slice(0, 3).join(' ');
    const [slack, gmail] = query
        ? await Promise.all([
              search.searchSlackReadOnly(query, 6).catch((e) => ({ ok: false, error: e.message, results: [] })),
              search.searchGmailReadOnly(query, 6).catch((e) => ({ ok: false, error: e.message, results: [] })),
          ])
        : [{ results: [] }, { results: [] }];
    // A single-word search (e.g. a person's name) often finds more than a multi-word AND search.
    if (keywords[0] && keywords.length > 1 && !slack.results?.length && !gmail.results?.length) {
        const [s2, g2] = await Promise.all([
            search.searchSlackReadOnly(keywords[0], 6).catch(() => ({ results: [] })),
            search.searchGmailReadOnly(keywords[0], 6).catch(() => ({ results: [] })),
        ]);
        slack.results = s2.results || [];
        gmail.results = g2.results || [];
    }

    const { callGeminiWithRetry } = require('./gemini-helper');
    const prompt = `${buildClaudePrompt(ctx, question).split('## How to look things up')[0]}
## Read-only search results (keywords: ${JSON.stringify(query || keywords[0] || '')})
Slack:
${JSON.stringify(slack.results || [], null, 2).slice(0, 8000)}

Gmail:
${JSON.stringify(gmail.results || [], null, 2).slice(0, 8000)}

## Rules
- Answer ONLY from the context above; if it is insufficient, say exactly what is missing and suggest what Justin could check.
- Never claim to have sent or changed anything. If asked to draft a message, include the proposed text in the reply.
- Turn90: Modules 1–6, 8, and 9 only (no Module 7); no numeric classroom scores; no iOS companion app.
- Lead with the direct answer, cite sources (channel/sender + date), end with a "**Next step:**" line when relevant. Under ~500 words. Markdown OK.`;
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2 } }, 2);
    const text = String(res?.text || '').trim();
    if (!text) throw new Error(`Claude Code (${claudeError}) and Gemini both returned no answer`);
    return `${text}\n\n_(Answered via Gemini fallback — Claude Code unavailable: ${String(claudeError).slice(0, 120)})_`;
}

// ---------------------------------------------------------------------------
// Answer + deliver
// ---------------------------------------------------------------------------
async function answerQuestion(item) {
    const question = extractAiQuestion(item.commentAction?.data?.text || '');
    const ctx = await gatherCardQaContext(item);
    const started = Date.now();
    const claude = await runClaudeCode(buildClaudePrompt(ctx, question));
    let answer;
    if (claude.ok) {
        answer = claude.text;
        console.log(`[Trello Q&A] Claude Code answered "${ctx.card.name.slice(0, 60)}" in ${Math.round((Date.now() - started) / 1000)}s.`);
    } else {
        console.warn(`[Trello Q&A] Claude Code failed (${claude.error}); using Gemini fallback.`);
        answer = await geminiFallbackAnswer(ctx, question, claude.error);
    }
    await deliverReply(item, answer);
}

function formatReply(answer) {
    let body = String(answer || '').trim() || '(no answer)';
    const room = REPLY_LIMIT - REPLY_PREFIX.length;
    if (body.length > room) {
        const suffix = '\n\n…(answer truncated to fit Trello)';
        let cut = body.slice(0, room - suffix.length);
        const para = cut.lastIndexOf('\n\n');
        if (para > room * 0.6) cut = cut.slice(0, para);
        body = `${cut.trimEnd()}${suffix}`;
    }
    return `${REPLY_PREFIX}${body}`;
}

async function deliverReply({ creds, trelloRequest, cardId, placeholderId }, answer) {
    const text = formatReply(answer);
    if (placeholderId) {
        try {
            await trelloRequest(creds, 'PUT', `/cards/${cardId}/actions/${placeholderId}/comments`, { text });
            return;
        } catch (e) {
            console.warn(`[Trello Q&A] Could not edit placeholder (${e.message || e}); posting a new comment.`);
        }
    }
    await trelloRequest(creds, 'POST', `/cards/${cardId}/actions/comments`, { text });
    if (placeholderId) {
        await trelloRequest(creds, 'DELETE', `/cards/${cardId}/actions/${placeholderId}/comments`).catch(() => {});
    }
}

module.exports = {
    isAiQuestionComment,
    extractAiQuestion,
    enqueueTrelloCardQuestion,
    // exported for smoke tests
    gatherCardQaContext,
    formatReply,
    AI_QUESTION_RE,
};
