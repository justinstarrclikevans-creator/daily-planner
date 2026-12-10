// NudgeForMe — Turn90 sent mail (justin@turnninety.com ONLY — never personal Gmail) that got no reply.
// Scans Justin's Sent mail from 3–14 days ago; when Justin's message is still the latest in the thread,
// drops automated/calendar threads deterministically ($0), asks Gemini whether a reply is actually owed,
// and stages a Reply-All follow-up as an `email_draft` agent_jobs row (status 'needs_approval') synced to
// Trello "Needs Approval (1-Tap)". NEVER sends email directly — sending only happens after Justin approves.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getTurn90GmailClient } = require('./google');
const { callGeminiWithRetry } = require('./gemini-helper');
const { supabase } = require('./supabase');
const {
    getHeader,
    parseAddressList,
    formatAddress,
    senderEmail,
    isExcludedAddress,
    extractPlainText,
    parseJsonLoose,
} = require('./turn90-email-triage');

const JUSTIN_EMAIL = 'justin@turnninety.com';
const STATE_PATH = path.join(__dirname, 'turn90-followup-nudger-state.json');
const STATE_CAP = 1500;
const GEMINI_MODEL = 'gemini-3.8-flash';
const SENT_QUERY = 'in:sent -in:trash -in:spam older_than:3d newer_than:14d';
const MAX_RESULTS = 35;
const MIN_AGE_MS = 72 * 3600_000;
const MAX_AGE_MS = 14 * 86400_000;
const LATEST_BODY_MAX = 3500;
const PRIOR_BODY_MAX = 1500;
const PRIOR_CONTEXT_MESSAGES = 2;

const AUTOMATED_RECIPIENT_LOCAL_RE = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?)@/i;
const SYSTEM_DOMAINS = ['@slack.com', '@trello.com', '@atlassian.com', '@gusto.com', '@docusign.net', '@zoom.us'];
const SYSTEM_ADDRESSES = ['calendar-notification@google.com', 'notifications@grasshopper.com'];
const CALENDAR_SUBJECT_RE = /^(Accepted|Declined|Tentatively accepted|Invitation|Updated invitation|Canceled event):\s/i;

const CLASSIFICATIONS = ['waiting_for_reply', 'closed_no_followup'];

let pollInFlight = false;

// ---------------------------------------------------------------------------
// State (atomic tmp + rename)
// ---------------------------------------------------------------------------
function readState() {
    try {
        const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
        return {
            lastPollAt: raw.lastPollAt || null,
            processedSentMessages:
                raw.processedSentMessages && typeof raw.processedSentMessages === 'object' ? raw.processedSentMessages : {},
        };
    } catch (e) {
        return { lastPollAt: null, processedSentMessages: {} };
    }
}

function writeState(state) {
    const entries = Object.entries(state.processedSentMessages || {});
    if (entries.length > STATE_CAP) {
        entries.sort((a, b) => String(a[1]?.at || '').localeCompare(String(b[1]?.at || '')));
        state.processedSentMessages = Object.fromEntries(entries.slice(-STATE_CAP));
    }
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_PATH);
}

function recordProcessed(state, threadId, sentMsgId, { decision, reason = '', jobId = null }) {
    state.processedSentMessages[`${threadId}:${sentMsgId}`] = {
        threadId,
        sentMsgId,
        decision,
        reason,
        jobId,
        at: new Date().toISOString(),
    };
}

// ---------------------------------------------------------------------------
// Stage 1 — deterministic $0 filter + Reply-All recipients
// ---------------------------------------------------------------------------
function isAutomatedRecipient(email) {
    const e = String(email || '').toLowerCase();
    return isExcludedAddress(e) || AUTOMATED_RECIPIENT_LOCAL_RE.test(e);
}

function isSystemAddress(email) {
    const e = String(email || '').toLowerCase();
    return SYSTEM_ADDRESSES.includes(e) || SYSTEM_DOMAINS.some((d) => e.endsWith(d));
}

/**
 * Reply-All recipients for a follow-up on Justin's own sent message (`headers` = that message's Gmail headers):
 * `to` = original To (minus Justin + automated), `cc` = remaining unique Cc (minus Justin, `to`, automated).
 * Returns { to, cc, toList, ccList, skip, reason } — `to`/`cc` are formatted comma-separated strings.
 */
function computeFollowupRecipients(headers) {
    const seen = new Set([JUSTIN_EMAIL]);
    const toList = [];
    for (const a of parseAddressList(getHeader(headers, 'To'))) {
        const key = a.email.toLowerCase();
        if (seen.has(key) || isAutomatedRecipient(key)) continue;
        seen.add(key);
        toList.push(a);
    }
    const ccList = [];
    for (const a of parseAddressList(getHeader(headers, 'Cc'))) {
        const key = a.email.toLowerCase();
        if (seen.has(key) || isAutomatedRecipient(key)) continue;
        seen.add(key);
        ccList.push(a);
    }

    const subject = String(getHeader(headers, 'Subject') || '').trim();
    let skip = false;
    let reason = null;
    if (!toList.length) {
        skip = true;
        reason = 'no_to_recipient';
    } else if ([...toList, ...ccList].every((a) => isSystemAddress(a.email))) {
        skip = true;
        reason = 'system_recipients_only';
    } else if (CALENDAR_SUBJECT_RE.test(subject)) {
        skip = true;
        reason = 'calendar_notification';
    }

    return {
        to: toList.map(formatAddress).join(', '),
        cc: ccList.map(formatAddress).join(', '),
        toList,
        ccList,
        skip,
        reason,
    };
}

// ---------------------------------------------------------------------------
// Stage 2 — Gemini follow-up triage + draft
// ---------------------------------------------------------------------------
function todayEastern() {
    return new Date().toLocaleDateString('en-US', {
        timeZone: 'America/New_York',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
    });
}

function buildFollowupPrompt({ to, cc, subject, daysSinceSent, today, justinLastSentBody, threadContext }) {
    return `You help Justin Evans (${JUSTIN_EMAIL}) follow up on emails he sent from his Turn90 work account that never got a reply. Turn90 is a nonprofit reentry program in South Carolina; Justin leads it.

Today is ${today}. Justin sent the email below ${daysSinceSent} days ago and nobody has replied.

Classify into exactly one of:
- "waiting_for_reply": Justin asked a question, requested something, proposed a decision, or otherwise clearly needs a response from the recipients, and it is still relevant.
- "closed_no_followup": no response is owed — closing courtesies ("Thanks", "Got it", "Sounds good"), FYIs, handoffs, introductions where Justin stepped out, announcements, or anything about an event/date that has already passed.

If and only if the classification is "waiting_for_reply", draft a short follow-up (Reply-All to the same thread) in Justin's voice:
- Concise, warm, direct. Plain sentences. Reference the specific ask so it stands on its own.
- No clichés ("Just circling back", "circle back", "bumping this", "touch base", "I hope this finds you well", "friendly reminder"). No exclamation points.
- Never invent dates, times, numbers, commitments, or facts not in the thread. Use a short [bracketed placeholder] if a detail is needed.
- Do not include a subject line or quoted history.
- Sign off with "Best,\\nJustin" or "Thanks,\\nJustin".

Return ONLY JSON:
{"classification": "waiting_for_reply" | "closed_no_followup", "reason": "<short>", "summary": "<1 sentence: what Justin is waiting on>", "draftFollowup": "<follow-up body, empty unless waiting_for_reply>"}

JUSTIN'S LAST SENT EMAIL
To: ${to}
Cc: ${cc || '(none)'}
Subject: ${subject}

${justinLastSentBody || '(empty body)'}
${threadContext ? `\nEARLIER IN THREAD (oldest first, context only):\n${threadContext}` : ''}`;
}

async function triageFollowupWithGemini(ctx) {
    const response = await callGeminiWithRetry(
        {
            model: GEMINI_MODEL,
            contents: buildFollowupPrompt(ctx),
            config: { temperature: 0.2, responseMimeType: 'application/json' },
        },
        2
    );
    const parsed = response ? parseJsonLoose(response.text || '') : null;
    if (!parsed || !CLASSIFICATIONS.includes(parsed.classification)) return null;
    return {
        classification: parsed.classification,
        reason: String(parsed.reason || '').slice(0, 300),
        summary: String(parsed.summary || '').trim().slice(0, 600),
        draftFollowup: String(parsed.draftFollowup || '').replace(/!/g, '.').trim(),
    };
}

// ---------------------------------------------------------------------------
// Stage to Supabase (agent_jobs)
// ---------------------------------------------------------------------------
async function findStagedDraftForThread(threadId) {
    const { data, error } = await supabase
        .from('agent_jobs')
        .select('id')
        .eq('status', 'needs_approval')
        .eq('job_type', 'email_draft')
        .eq('output_payload->>threadId', threadId)
        .limit(1);
    if (error) throw new Error(error.message);
    return data && data[0] ? data[0].id : null;
}

async function insertFollowupDraftJob(payload, title) {
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const output_markdown = [
        `**Follow-up on:** ${payload.inboundFrom}`,
        `**To:** ${payload.to}`,
        ...(payload.cc ? [`**CC (Reply All):** ${payload.cc}`] : []),
        `**Subject:** ${payload.subject}`,
        '',
        '---',
        '',
        payload.body,
    ].join('\n');
    const { error } = await supabase.from('agent_jobs').insert([
        {
            id,
            agent_role: 'outreach',
            job_type: 'email_draft',
            title,
            prompt: payload.inboundExcerpt,
            status: 'needs_approval',
            output_markdown,
            output_payload: payload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(error.message);
    return id;
}

// ---------------------------------------------------------------------------
// Poll
// ---------------------------------------------------------------------------
function isLiveMessage(m) {
    const labels = m.labelIds || [];
    return !labels.includes('DRAFT') && !labels.includes('TRASH');
}

function stripReplyPrefixes(subject) {
    return String(subject || '').replace(/^(\s*(re|fw|fwd)\s*:\s*)+/i, '').trim();
}

async function pollTurn90FollowupNudges() {
    if (pollInFlight) return { skipped: true, reason: 'in_flight' };
    pollInFlight = true;
    const result = { checked: 0, skipped: 0, dropped: 0, staged: 0, errors: [] };
    try {
        if (!supabase) return { skipped: true, reason: 'no_supabase' };
        const client = await getTurn90GmailClient();
        if (!client) return { skipped: true, reason: 'no_turn90_gmail_token' };
        const { gmail } = client;

        const state = readState();
        const listRes = await gmail.users.messages.list({ userId: 'me', q: SENT_QUERY, maxResults: MAX_RESULTS });
        const threadIds = Array.from(new Set((listRes.data?.messages || []).map((m) => m.threadId).filter(Boolean)));
        const today = todayEastern();

        for (const threadId of threadIds) {
            try {
                const { data: thread } = await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' });
                const messages = (thread?.messages || [])
                    .filter(isLiveMessage)
                    .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
                const latestMsg = messages[messages.length - 1];
                if (!latestMsg) continue;

                const stateKey = `${threadId}:${latestMsg.id}`;
                if (state.processedSentMessages[stateKey]) continue;

                const headers = latestMsg.payload?.headers || [];

                // 1. Justin must still have the last word — otherwise someone replied.
                if (senderEmail(getHeader(headers, 'From')) !== JUSTIN_EMAIL) {
                    recordProcessed(state, threadId, latestMsg.id, { decision: 'replied' });
                    result.skipped++;
                    continue;
                }

                // 2. Age window (3–14 days). Too-young messages are re-checked on a later poll.
                const ageMs = Date.now() - Number(latestMsg.internalDate);
                if (!Number.isFinite(ageMs) || ageMs < MIN_AGE_MS) continue;
                if (ageMs > MAX_AGE_MS) {
                    recordProcessed(state, threadId, latestMsg.id, { decision: 'too_old' });
                    result.skipped++;
                    continue;
                }
                result.checked++;

                // 3. Already staged for this thread (follow-up or inbound reply draft awaiting approval).
                const existingJobId = await findStagedDraftForThread(threadId);
                if (existingJobId) {
                    recordProcessed(state, threadId, latestMsg.id, { decision: 'already_staged', jobId: existingJobId });
                    result.skipped++;
                    continue;
                }

                // 4. Stage 1 — $0 filter + Reply-All recipients.
                const recipients = computeFollowupRecipients(headers);
                if (recipients.skip) {
                    recordProcessed(state, threadId, latestMsg.id, { decision: 'filtered', reason: recipients.reason });
                    result.skipped++;
                    continue;
                }

                // 5. Stage 2 — Gemini triage + draft.
                const subject = String(getHeader(headers, 'Subject') || '').trim();
                const daysAgo = Math.floor(ageMs / 86400_000);
                const justinLastSentBody = extractPlainText(latestMsg, LATEST_BODY_MAX);
                const threadContext = messages
                    .slice(0, -1)
                    .slice(-PRIOR_CONTEXT_MESSAGES)
                    .map((m) => {
                        const h = m.payload?.headers || [];
                        return `From: ${getHeader(h, 'From')}\nDate: ${getHeader(h, 'Date')}\n${extractPlainText(m, PRIOR_BODY_MAX)}`;
                    })
                    .join('\n\n---\n\n');

                const triage = await triageFollowupWithGemini({
                    to: recipients.to,
                    cc: recipients.cc,
                    subject,
                    daysSinceSent: daysAgo,
                    today,
                    justinLastSentBody,
                    threadContext,
                });
                if (!triage) {
                    // Don't mark processed — retry next poll.
                    result.errors.push({ threadId, error: 'gemini_unusable_response' });
                    continue;
                }
                if (triage.classification !== 'waiting_for_reply' || !triage.draftFollowup) {
                    recordProcessed(state, threadId, latestMsg.id, { decision: triage.classification, reason: triage.reason });
                    result.dropped++;
                    continue;
                }

                // 6. Stage email_draft (needs_approval) → Trello "Needs Approval (1-Tap)".
                const cleanSubject = stripReplyPrefixes(subject) || '(no subject)';
                const replySubject = `Re: ${stripReplyPrefixes(subject)}`.trim();
                const messageId = String(getHeader(headers, 'Message-ID') || getHeader(headers, 'Message-Id') || '').trim();
                const priorReferences = String(getHeader(headers, 'References') || '').trim();
                const references = priorReferences ? `${priorReferences} ${messageId}`.trim() : messageId;
                const dateHeader = getHeader(headers, 'Date') || new Date(Number(latestMsg.internalDate)).toISOString();

                const payload = {
                    isEmail: true,
                    replyAll: true,
                    source: 'turn90_followup_nudge',
                    accountEmail: JUSTIN_EMAIL,
                    threadId,
                    gmailMessageId: latestMsg.id,
                    inReplyTo: messageId,
                    references,
                    to: recipients.to,
                    cc: recipients.cc,
                    subject: replySubject,
                    body: triage.draftFollowup,
                    inboundFrom: `You → ${recipients.to} (${daysAgo}d ago, no reply)`,
                    inboundDate: dateHeader,
                    inboundSummary: triage.summary,
                    inboundExcerpt: justinLastSentBody.slice(0, 1200),
                };
                const title = `Follow-Up (${daysAgo}d no reply): ${cleanSubject}`.slice(0, 180);
                const jobId = await insertFollowupDraftJob(payload, title);
                result.staged++;
                recordProcessed(state, threadId, latestMsg.id, { decision: 'waiting_for_reply', reason: triage.reason, jobId });
            } catch (e) {
                result.errors.push({ threadId, error: e.message || String(e) });
                console.error(`[Turn90 NudgeForMe] Thread ${threadId} failed:`, e.message || e);
            }
        }

        state.lastPollAt = new Date().toISOString();
        writeState(state);

        if (result.staged > 0) {
            try {
                const { syncNeedsApprovalToTrello } = require('./trello-sync');
                await syncNeedsApprovalToTrello({ executeInline: false });
            } catch (e) {
                console.error('[Turn90 NudgeForMe] Trello sync failed:', e.message || e);
            }
        }
        return result;
    } finally {
        pollInFlight = false;
    }
}

module.exports = { pollTurn90FollowupNudges, computeFollowupRecipients };
