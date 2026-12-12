// Friday Admin Inbox Sweep — native local Gmail scan across Justin's connected Google accounts.
// Read-only: lists/reads message metadata only. Never sends, labels, or archives mail.
const { gmail: getGmailClient } = require('googleapis/build/src/apis/gmail');
const { getAllGoogleAuths, shouldSkipEmail } = require('./google.js');
const { callGeminiWithRetry } = require('./gemini-helper');

const FRIDAY_ADMIN_QUERY = '(is:unread OR in:inbox) newer_than:7d -category:promotions -category:social';
const MAX_RESULTS_PER_ACCOUNT = 20;
const BILL_ADMIN_RE =
    /\b(bill|invoice|amount due|payment due|past due|statement|receipt|renewal|subscription|tax|irs|insurance|policy|payroll|gusto|bank|autopay|toll|utility|dominion energy|registration|deadline|waiver|form|signature|docusign|contract)\b/i;

function easternDateParts(date = new Date()) {
    const dateIso = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    const dateLabel = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
    }).format(date);
    return { dateIso, dateLabel };
}

function getHeader(headers, name) {
    if (!Array.isArray(headers)) return '';
    const target = name.toLowerCase();
    return headers.find((h) => (h.name || '').toLowerCase() === target)?.value || '';
}

function cleanSender(from) {
    const s = String(from || '').trim();
    const m = s.match(/^"?([^"<]+?)"?\s*<[^>]+>$/);
    return (m ? m[1] : s).trim() || 'Unknown';
}

async function scanAccount(authObj) {
    const gmail = getGmailClient({ version: 'v1', auth: authObj.client });
    let email = authObj.account;
    try {
        const profile = await gmail.users.getProfile({ userId: 'me' });
        if (profile?.data?.emailAddress) email = profile.data.emailAddress;
    } catch (_) { /* fall back to token filename */ }

    const res = await gmail.users.messages.list({
        userId: 'me',
        q: FRIDAY_ADMIN_QUERY,
        maxResults: MAX_RESULTS_PER_ACCOUNT,
    });
    const messages = res.data.messages || [];
    const items = [];
    const seenThreads = new Set();
    for (const msg of messages) {
        if (msg.threadId && seenThreads.has(msg.threadId)) continue;
        if (msg.threadId) seenThreads.add(msg.threadId);
        try {
            const msgData = await gmail.users.messages.get({
                userId: 'me',
                id: msg.id,
                format: 'metadata',
                metadataHeaders: ['From', 'Subject', 'Date', 'List-Unsubscribe', 'Precedence'],
            });
            const headers = msgData.data.payload?.headers || [];
            const labelIds = msgData.data.labelIds || [];
            const subject = getHeader(headers, 'Subject') || 'No Subject';
            const from = getHeader(headers, 'From') || 'Unknown';
            const snippet = msgData.data.snippet || '';
            if (shouldSkipEmail({ from, subject, snippet, labelIds, headers }).skip) continue;
            items.push({
                subject,
                from,
                sender: cleanSender(from),
                snippet: snippet.slice(0, 280),
                unread: labelIds.includes('UNREAD'),
                isBillOrAdmin: BILL_ADMIN_RE.test(`${subject} ${snippet}`),
                timestamp: parseInt(msgData.data.internalDate, 10) || 0,
            });
        } catch (e) {
            console.error(`[Friday Admin] Failed reading message ${msg.id} for ${email}:`, e.message || e);
        }
    }
    items.sort((a, b) => b.timestamp - a.timestamp);
    return { email, items };
}

function buildFallbackMarkdown(accounts) {
    const sections = [];
    for (const acct of accounts) {
        const lines = [`**${acct.email}**${acct.error ? ' _(scan failed)_' : ''}`];
        if (acct.error) {
            lines.push(`• Could not scan inbox: ${acct.error}`);
        } else if (!acct.items.length) {
            lines.push('• Inbox clear — nothing actionable this week.');
        } else {
            const bills = acct.items.filter((i) => i.isBillOrAdmin);
            const other = acct.items.filter((i) => !i.isBillOrAdmin);
            if (bills.length) {
                lines.push('_Bills / Admin:_');
                for (const i of bills.slice(0, 5)) lines.push(`• ${i.sender} — ${i.subject}${i.unread ? ' (unread)' : ''}`);
            }
            if (other.length) {
                lines.push('_Pending / Needs a look:_');
                for (const i of other.slice(0, 6)) lines.push(`• ${i.sender} — ${i.subject}${i.unread ? ' (unread)' : ''}`);
            }
        }
        sections.push(lines.join('\n'));
    }
    return sections.join('\n\n');
}

async function summarizeWithGemini(accounts, dateLabel) {
    const compact = accounts.map((a) => ({
        account: a.email,
        error: a.error || undefined,
        emails: a.items.map((i) => ({
            from: i.sender,
            subject: i.subject,
            snippet: i.snippet,
            unread: i.unread,
            billOrAdmin: i.isBillOrAdmin,
        })),
    }));
    const prompt = `You are Justin's executive assistant preparing his Friday Admin Inbox Sweep for ${dateLabel}.
Below are the last 7 days of unread / still-in-inbox emails (promotions and newsletters already filtered) across his Gmail accounts.

For EACH account, write a concise Slack-friendly Markdown section:
**<account email>**
_Top actions:_ up to 3 bullets ("• ") of the most actionable items (who + what Justin needs to do).
_Bills / Admin:_ bullets for any bills, payments, renewals, forms, or deadlines (omit the line if none).
_Pending replies:_ bullets for real humans waiting on a reply (omit the line if none).
If an account has nothing actionable, write "• Inbox clear — nothing actionable this week."

Rules: be faithful to the data, never invent senders/amounts/dates; one short line per bullet; no preamble, no closing remarks, no code fences; keep the whole thing under 2,500 characters.

DATA:
${JSON.stringify(compact, null, 2)}`;
    const response = await callGeminiWithRetry({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: { temperature: 0.2 },
    });
    let text = String(response?.text || '').trim();
    text = text.replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    return text;
}

async function generateFridayAdminBrief() {
    const { dateIso, dateLabel } = easternDateParts();
    const auths = await getAllGoogleAuths();
    if (!auths.length) {
        throw new Error('No connected Google accounts found (token.json / token_N.json).');
    }

    const accounts = [];
    for (const authObj of auths) {
        try {
            accounts.push(await scanAccount(authObj));
        } catch (e) {
            console.error(`[Friday Admin] Gmail scan failed for ${authObj.account}:`, e.message || e);
            accounts.push({ email: authObj.account, items: [], error: e.message || String(e) });
        }
    }

    let markdown = '';
    let summarizedBy = 'fallback';
    try {
        markdown = await summarizeWithGemini(accounts, dateLabel);
        if (markdown) summarizedBy = 'gemini';
    } catch (e) {
        console.warn('[Friday Admin] Gemini summary unavailable, using deterministic fallback:', e.message || e);
    }
    if (!markdown) markdown = buildFallbackMarkdown(accounts);

    return {
        title: `Friday Admin Inbox Sweep — ${dateLabel}`,
        markdown,
        payload: {
            briefDate: dateIso,
            source: 'local_gmail',
            accountCount: auths.length,
            accounts: accounts.map((a) => ({ email: a.email, itemCount: a.items.length, error: a.error || null })),
            summarizedBy,
        },
    };
}

module.exports = { generateFridayAdminBrief };
