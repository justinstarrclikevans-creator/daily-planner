// Turn90 inbox (justin@turnninety.com ONLY — never personal Gmail) → 1-Tap Reply-All approvals.
// Polls the Turn90 inbox, drops marketing/automated mail deterministically ($0), asks Gemini to
// triage + draft only the survivors, and stages each actionable thread as an `email_draft`
// agent_jobs row (status 'needs_approval') synced to Trello "Needs Approval (1-Tap)".
// NEVER sends email directly — sending only happens after Justin approves the card.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getTurn90GmailClient, shouldSkipEmail } = require('./google');
const { callGeminiWithRetry } = require('./gemini-helper');
const { supabase } = require('./supabase');

const JUSTIN_EMAIL = 'justin@turnninety.com';
const TURN90_DOMAIN = 'turnninety.com';
const STATE_PATH = path.join(__dirname, 'turn90-email-triage-state.json');
const STATE_CAP = 1500;
const GEMINI_MODEL = 'gemini-3.8-flash';
const LATEST_BODY_MAX = 3500;
const PRIOR_BODY_MAX = 1500;
const PRIOR_CONTEXT_MESSAGES = 2;

const BASE_QUERY = 'in:inbox -in:spam -in:trash -category:promotions -category:social -category:forums -from:me';

const SKIP_LABELS = ['SPAM', 'TRASH', 'DRAFT', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'];
const AUTOMATED_LOCAL_RE = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?|notifications?|alerts?|automated|system)@/i;
const AUTOMATED_SENDERS = [
    'notifications@grasshopper.com',
    'calendar-notification@google.com',
    'drive-shares-dm-noreply@google.com',
    'comments-noreply@docs.google.com',
];
const AUTOMATED_DOMAINS = [
    '@slack.com',
    '@trello.com',
    '@atlassian.com',
    '@github.com',
    '@render.com',
    '@supabase.io',
    '@gusto.com',
    '@docusign.net',
    '@intuit.com',
    '@stripe.com',
    '@zoom.us',
];
const CALENDAR_SUBJECT_RE = /^(Invitation|Updated invitation|Canceled event|Accepted|Declined|Tentatively accepted):\s/i;
const NO_REPLY_ADDR_RE = /^(no-?reply|mailer-daemon)@/i;

const CLASSIFICATIONS = ['needs_reply', 'fyi_no_reply', 'marketing_or_cold_pitch', 'automated_notification'];

let pollInFlight = false;

// ---------------------------------------------------------------------------
// State (atomic tmp + rename)
// ---------------------------------------------------------------------------
function readState() {
    try {
        const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
        return {
            initializedAt: raw.initializedAt || null,
            lastPollAt: raw.lastPollAt || null,
            processedMessages: raw.processedMessages && typeof raw.processedMessages === 'object' ? raw.processedMessages : {},
        };
    } catch (e) {
        return { initializedAt: null, lastPollAt: null, processedMessages: {} };
    }
}

function writeState(state) {
    const entries = Object.entries(state.processedMessages || {});
    if (entries.length > STATE_CAP) {
        entries.sort((a, b) => String(a[1]?.at || '').localeCompare(String(b[1]?.at || '')));
        state.processedMessages = Object.fromEntries(entries.slice(-STATE_CAP));
    }
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_PATH);
}

function recordProcessed(state, msgId, { threadId, decision, reason = '', jobId = null }) {
    state.processedMessages[msgId] = { threadId, decision, reason, jobId, at: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Headers & address parsing
// ---------------------------------------------------------------------------
function getHeader(headers, name) {
    if (!Array.isArray(headers)) return '';
    const target = name.toLowerCase();
    return headers.find((h) => (h.name || '').toLowerCase() === target)?.value || '';
}

/**
 * Split an RFC-5322 address list on top-level commas (ignores commas inside quoted display
 * names, <angle brackets>, and (comments)). Returns [{ name, email, raw }].
 */
function parseAddressList(value) {
    const str = String(value || '');
    const chunks = [];
    let cur = '';
    let inQuote = false;
    let angle = 0;
    let paren = 0;
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (inQuote) {
            cur += ch;
            if (ch === '\\' && i + 1 < str.length) {
                cur += str[++i];
            } else if (ch === '"') {
                inQuote = false;
            }
            continue;
        }
        if (ch === '"') inQuote = true;
        else if (ch === '<') angle++;
        else if (ch === '>' && angle > 0) angle--;
        else if (ch === '(') paren++;
        else if (ch === ')' && paren > 0) paren--;
        else if ((ch === ',' || ch === ';') && angle === 0 && paren === 0) {
            chunks.push(cur);
            cur = '';
            continue;
        }
        cur += ch;
    }
    chunks.push(cur);

    const out = [];
    for (const chunk of chunks) {
        const raw = chunk.trim();
        if (!raw) continue;
        const angleMatch = raw.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
        let email = '';
        let name = '';
        if (angleMatch) {
            email = angleMatch[1];
            name = raw.slice(0, angleMatch.index).trim().replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1').trim();
        } else {
            const bare = raw.replace(/\([^)]*\)/g, '').trim().match(/[^\s<>"]+@[^\s<>"]+/);
            if (!bare) continue;
            email = bare[0];
        }
        email = email.replace(/^mailto:/i, '').trim();
        if (!email.includes('@')) continue;
        out.push({ name, email, raw });
    }
    return out;
}

function formatAddress({ name, email }) {
    if (!name) return email;
    const safe = name.replace(/[\r\n]+/g, ' ').replace(/(["\\])/g, '\\$1');
    return /[",;<>@()[\]:]/.test(name) ? `"${safe}" <${email}>` : `${name.replace(/[\r\n]+/g, ' ')} <${email}>`;
}

function senderEmail(from) {
    const first = parseAddressList(from)[0];
    return first ? first.email.toLowerCase() : String(from || '').toLowerCase().trim();
}

function isExcludedAddress(email) {
    const e = String(email || '').toLowerCase();
    return !e || e === JUSTIN_EMAIL || NO_REPLY_ADDR_RE.test(e);
}

/** Build Reply-All headers for a reply to `headers` (the inbound message's Gmail header array). */
function computeReplyAllHeaders(headers) {
    const replyToList = parseAddressList(getHeader(headers, 'Reply-To')).filter((a) => !isExcludedAddress(a.email));
    const fromList = parseAddressList(getHeader(headers, 'From')).filter((a) => !isExcludedAddress(a.email));
    const toPrimary = replyToList.length ? replyToList : fromList;

    const seen = new Set(toPrimary.map((a) => a.email.toLowerCase()));
    seen.add(JUSTIN_EMAIL);
    const ccList = [];
    for (const a of [...parseAddressList(getHeader(headers, 'To')), ...parseAddressList(getHeader(headers, 'Cc'))]) {
        const key = a.email.toLowerCase();
        if (seen.has(key) || isExcludedAddress(key)) continue;
        seen.add(key);
        ccList.push(a);
    }

    const rawSubject = String(getHeader(headers, 'Subject') || '').trim();
    const subject = /^re:/i.test(rawSubject) ? `Re: ${rawSubject.replace(/^re:\s*/i, '')}` : `Re: ${rawSubject}`;

    const messageId = String(getHeader(headers, 'Message-ID') || getHeader(headers, 'Message-Id') || '').trim();
    const inboundReferences = String(getHeader(headers, 'References') || '').trim();
    const references = inboundReferences ? `${inboundReferences} ${messageId}`.trim() : messageId;

    return {
        to: toPrimary.map(formatAddress).join(', '),
        cc: ccList.map(formatAddress).join(', '),
        subject,
        inReplyTo: messageId,
        references,
    };
}

// ---------------------------------------------------------------------------
// Stage 1 — deterministic $0 filter
// ---------------------------------------------------------------------------
function shouldSkipTurn90AutoReply({ from = '', subject = '', snippet = '', labelIds = [], headers = [] }) {
    const base = shouldSkipEmail({ from, subject, snippet, labelIds, headers });
    if (base.skip) return base;

    const labels = Array.isArray(labelIds) ? labelIds : [];
    const hitLabel = SKIP_LABELS.find((l) => labels.includes(l));
    if (hitLabel) return { skip: true, reason: `label_${hitLabel.toLowerCase()}` };

    const autoSubmitted = String(getHeader(headers, 'Auto-Submitted') || '').trim().toLowerCase();
    if (autoSubmitted && autoSubmitted !== 'no') return { skip: true, reason: 'auto_submitted' };
    if (String(getHeader(headers, 'X-Autoreply') || '').trim() || String(getHeader(headers, 'X-Autorespond') || '').trim()) {
        return { skip: true, reason: 'auto_reply_header' };
    }

    const precedence = String(getHeader(headers, 'Precedence') || '').trim().toLowerCase();
    if (['bulk', 'list', 'junk'].includes(precedence)) return { skip: true, reason: `precedence_${precedence}` };

    const email = senderEmail(from);
    const domain = email.split('@')[1] || '';
    if (getHeader(headers, 'List-Unsubscribe') && domain !== TURN90_DOMAIN) {
        return { skip: true, reason: 'list_unsubscribe_external' };
    }

    if (AUTOMATED_LOCAL_RE.test(email)) return { skip: true, reason: 'automated_sender' };
    if (AUTOMATED_SENDERS.includes(email)) return { skip: true, reason: 'automated_sender' };
    if (AUTOMATED_DOMAINS.some((d) => email.endsWith(d))) return { skip: true, reason: 'automated_domain' };

    if (CALENDAR_SUBJECT_RE.test(String(subject || '').trim())) return { skip: true, reason: 'calendar_notification' };

    return { skip: false, reason: null };
}

// ---------------------------------------------------------------------------
// Body extraction
// ---------------------------------------------------------------------------
function decodeBase64Url(data) {
    if (!data) return '';
    try {
        return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    } catch (e) {
        return '';
    }
}

function findPart(payload, mimeType) {
    if (!payload) return null;
    if (payload.mimeType === mimeType && payload.body?.data) return payload.body.data;
    for (const part of payload.parts || []) {
        const hit = findPart(part, mimeType);
        if (hit) return hit;
    }
    return null;
}

function stripHtml(html) {
    return String(html || '')
        .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n\s*\n+/g, '\n\n');
}

function trimQuotedHistory(text) {
    let t = String(text || '').replace(/\r\n/g, '\n');
    const markers = [
        /^On .{0,300}?wrote:\s*$/im,
        /^-{2,}\s*Original Message\s*-{2,}/im,
        /^From: .+\n(Sent|Date): /im,
    ];
    let cut = t.length;
    for (const re of markers) {
        const m = re.exec(t);
        if (m && m.index < cut) cut = m.index;
    }
    t = t.slice(0, cut);
    // Drop any trailing ">" quoted lines
    t = t
        .split('\n')
        .filter((line) => !/^\s*>/.test(line))
        .join('\n');
    return t.trim();
}

function extractPlainText(msg, maxChars) {
    const plain = decodeBase64Url(findPart(msg.payload, 'text/plain'));
    let text = plain;
    if (!text.trim()) {
        const html = decodeBase64Url(findPart(msg.payload, 'text/html'));
        text = html ? stripHtml(html) : '';
    }
    if (!text.trim()) text = String(msg.snippet || '');
    return trimQuotedHistory(text).slice(0, maxChars);
}

// ---------------------------------------------------------------------------
// Stage 2 — Gemini triage + draft
// ---------------------------------------------------------------------------
function parseJsonLoose(text) {
    let t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
        return JSON.parse(t);
    } catch (e) {
        const m = t.match(/\{[\s\S]*\}/);
        if (m) {
            try { return JSON.parse(m[0]); } catch (_) {}
        }
    }
    return null;
}

function buildTriagePrompt({ from, to, cc, subject, date, latestBodyText, threadContext }) {
    return `You triage Justin Evans's Turn90 work inbox (${JUSTIN_EMAIL}). Turn90 is a nonprofit reentry program in South Carolina; Justin leads it.

Classify the LATEST inbound email into exactly one of:
- "needs_reply": a real person expects a response or decision from Justin.
- "fyi_no_reply": informational, Justin is only copied, or a thank-you/acknowledgment that needs no response.
- "marketing_or_cold_pitch": sales, vendor outreach, cold pitches, newsletters, event promos, fundraising solicitations from outside parties.
- "automated_notification": system-generated messages, receipts, alerts, notifications.

If and only if the classification is "needs_reply", draft a Reply-All in Justin's voice:
- Direct, warm, concise. Plain sentences. No AI clichés ("I hope this finds you well", "delve", "circle back", "touch base"). No exclamation points.
- Never invent dates, times, numbers, commitments, or facts not in the thread. If a decision or detail is needed that you don't know, write a short placeholder in [brackets] for Justin to fill in.
- Do not include a subject line or quoted history.
- Sign off with "Best,\\nJustin" or "Thanks,\\nJustin".

Return ONLY JSON:
{"classification": "needs_reply" | "fyi_no_reply" | "marketing_or_cold_pitch" | "automated_notification", "reason": "<short>", "summary": "<1-2 sentence summary of what they want>", "draftReply": "<reply body, empty unless needs_reply>"}

LATEST EMAIL
From: ${from}
To: ${to}
Cc: ${cc || '(none)'}
Date: ${date}
Subject: ${subject}

${latestBodyText || '(empty body)'}
${threadContext ? `\nEARLIER IN THREAD (oldest first, context only):\n${threadContext}` : ''}`;
}

async function triageWithGemini(ctx) {
    const response = await callGeminiWithRetry(
        {
            model: GEMINI_MODEL,
            contents: buildTriagePrompt(ctx),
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
        draftReply: String(parsed.draftReply || '').replace(/!/g, '.').trim(),
    };
}

// ---------------------------------------------------------------------------
// Stage to Supabase (agent_jobs) — upsert by threadId
// ---------------------------------------------------------------------------
function buildOutputMarkdown(payload) {
    return [
        `**From:** ${payload.inboundFrom}`,
        `**To:** ${payload.to}`,
        ...(payload.cc ? [`**CC (Reply All):** ${payload.cc}`] : []),
        `**Subject:** ${payload.subject}`,
        '',
        '---',
        '',
        payload.body,
    ].join('\n');
}

async function upsertEmailDraftJob(payload, title) {
    const nowIso = new Date().toISOString();
    const { data: existing, error: selErr } = await supabase
        .from('agent_jobs')
        .select('id')
        .eq('status', 'needs_approval')
        .eq('job_type', 'email_draft')
        .eq('output_payload->>threadId', payload.threadId)
        .limit(1);
    if (selErr) throw new Error(selErr.message);

    const output_markdown = buildOutputMarkdown(payload);
    if (existing && existing[0]) {
        const id = existing[0].id;
        const { error } = await supabase
            .from('agent_jobs')
            .update({ title, prompt: payload.inboundExcerpt, output_markdown, output_payload: payload, updated_at: nowIso })
            .eq('id', id)
            .eq('status', 'needs_approval');
        if (error) throw new Error(error.message);
        return { id, action: 'updated' };
    }

    const id = crypto.randomUUID();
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
    return { id, action: 'staged' };
}

// ---------------------------------------------------------------------------
// Poll
// ---------------------------------------------------------------------------
function isLiveMessage(m) {
    const labels = m.labelIds || [];
    return !labels.includes('DRAFT') && !labels.includes('TRASH');
}

async function pollTurn90InboxForApprovals() {
    if (pollInFlight) return { skipped: true, reason: 'in_flight' };
    pollInFlight = true;
    const result = { checked: 0, skipped: 0, dropped: 0, staged: 0, updated: 0, errors: [] };
    try {
        if (!supabase) return { skipped: true, reason: 'no_supabase' };
        const client = await getTurn90GmailClient();
        if (!client) return { skipped: true, reason: 'no_turn90_gmail_token' };
        const { gmail } = client;

        const state = readState();
        const initialRun = !state.initializedAt;
        const q = `${BASE_QUERY} ${initialRun ? 'newer_than:2d' : 'newer_than:3d'}`;
        const listRes = await gmail.users.messages.list({ userId: 'me', q, maxResults: initialRun ? 25 : 30 });
        const threadIds = Array.from(new Set((listRes.data?.messages || []).map((m) => m.threadId).filter(Boolean)));

        for (const threadId of threadIds) {
            try {
                const { data: thread } = await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' });
                const messages = (thread?.messages || []).filter(isLiveMessage).sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
                const latestMsg = messages[messages.length - 1];
                if (!latestMsg) continue;
                if (state.processedMessages[latestMsg.id]) continue;
                result.checked++;

                const headers = latestMsg.payload?.headers || [];
                const from = getHeader(headers, 'From');
                const subject = getHeader(headers, 'Subject');

                if (String(from).toLowerCase().includes(JUSTIN_EMAIL)) {
                    recordProcessed(state, latestMsg.id, { threadId, decision: 'already_replied' });
                    result.skipped++;
                    continue;
                }

                const filter = shouldSkipTurn90AutoReply({
                    from,
                    subject,
                    snippet: latestMsg.snippet,
                    labelIds: latestMsg.labelIds,
                    headers,
                });
                if (filter.skip) {
                    recordProcessed(state, latestMsg.id, { threadId, decision: 'filtered', reason: filter.reason });
                    result.skipped++;
                    continue;
                }

                const reply = computeReplyAllHeaders(headers);
                if (!reply.to) {
                    recordProcessed(state, latestMsg.id, { threadId, decision: 'filtered', reason: 'no_reply_recipient' });
                    result.skipped++;
                    continue;
                }

                const latestBodyText = extractPlainText(latestMsg, LATEST_BODY_MAX);
                const threadContext = messages
                    .slice(0, -1)
                    .slice(-PRIOR_CONTEXT_MESSAGES)
                    .map((m) => {
                        const h = m.payload?.headers || [];
                        return `From: ${getHeader(h, 'From')}\nDate: ${getHeader(h, 'Date')}\n${extractPlainText(m, PRIOR_BODY_MAX)}`;
                    })
                    .join('\n\n---\n\n');

                const inboundDate = getHeader(headers, 'Date') || new Date(Number(latestMsg.internalDate)).toISOString();
                const triage = await triageWithGemini({
                    from,
                    to: getHeader(headers, 'To'),
                    cc: getHeader(headers, 'Cc'),
                    subject,
                    date: inboundDate,
                    latestBodyText,
                    threadContext,
                });
                if (!triage) {
                    // Don't mark processed — retry next poll.
                    result.errors.push({ threadId, error: 'gemini_unusable_response' });
                    continue;
                }
                if (triage.classification !== 'needs_reply' || !triage.draftReply) {
                    recordProcessed(state, latestMsg.id, { threadId, decision: triage.classification, reason: triage.reason });
                    result.dropped++;
                    continue;
                }

                const payload = {
                    isEmail: true,
                    source: 'turn90_email_triage',
                    account: JUSTIN_EMAIL,
                    to: reply.to,
                    cc: reply.cc,
                    subject: reply.subject,
                    body: triage.draftReply,
                    inReplyTo: reply.inReplyTo,
                    references: reply.references,
                    threadId,
                    gmailMessageId: latestMsg.id,
                    inboundFrom: from,
                    inboundDate,
                    inboundSubject: subject,
                    inboundSummary: triage.summary,
                    inboundExcerpt: latestBodyText,
                    classification: triage.classification,
                    classificationReason: triage.reason,
                };
                const title = `Reply: ${subject || '(no subject)'}`.slice(0, 200);
                const { id, action } = await upsertEmailDraftJob(payload, title);
                if (action === 'updated') result.updated++;
                else result.staged++;
                recordProcessed(state, latestMsg.id, { threadId, decision: 'needs_reply', reason: triage.reason, jobId: id });
            } catch (e) {
                result.errors.push({ threadId, error: e.message || String(e) });
                console.error(`[Turn90 Email Triage] Thread ${threadId} failed:`, e.message || e);
            }
        }

        const nowIso = new Date().toISOString();
        if (!state.initializedAt) state.initializedAt = nowIso;
        state.lastPollAt = nowIso;
        writeState(state);

        if (result.staged > 0 || result.updated > 0) {
            try {
                const { syncNeedsApprovalToTrello } = require('./trello-sync');
                await syncNeedsApprovalToTrello({ executeInline: false });
            } catch (e) {
                console.error('[Turn90 Email Triage] Trello sync failed:', e.message || e);
            }
        }
        return result;
    } finally {
        pollInFlight = false;
    }
}

module.exports = {
    pollTurn90InboxForApprovals,
    shouldSkipTurn90AutoReply,
    computeReplyAllHeaders,
    // Shared MIME/header helpers (reused by turn90-followup-nudger.js)
    getHeader,
    parseAddressList,
    formatAddress,
    senderEmail,
    isExcludedAddress,
    extractPlainText,
    parseJsonLoose,
};
