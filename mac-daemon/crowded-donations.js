'use strict';

/**
 * 843FC Crowded Banking Donation Watcher (Card A3).
 *
 * Every 15 min (sync.js cron 10,25,40,55): scan Justin's personal Gmail accounts
 * (justinstarrclikevans@gmail.com, justinscevans@gmail.com) for Crowded banking / Crowded Collect contribution
 * notifications (crowded.me, collect.crowded.me), plus an optional CROWDED_API_KEY hook. For each NEW contribution:
 *   1. Generate a 1-page 501(c)(3) PDF receipt (generate_843fc_receipt.py) → data/843fc-receipts/
 *   2. Post a private #justin-hq alert (Justin's own HQ channel — never staff/donors)
 *   3. Stage a `needs_approval` email_outreach thank-you (receipt attached, sent from justinstarrclikevans@gmail.com)
 *      in Supabase agent_jobs → Trello "Needs Approval (1-Tap)". NEVER auto-sent.
 *
 * Ledger: data/crowded-donations-ledger.json (seeded with Sandy O'Keefe $250.00 Dec 2026 — already receipted,
 * so it never duplicates; messages older than `watchSince` are only marked seen, never receipted).
 *
 * 843FC copy rule: never "sponsor*" or "backline" — say "community support" / "player scholarships".
 *
 * CLI:
 *   node crowded-donations.js                 → poll now (same as the cron)
 *   node crowded-donations.js --preview       → search + parse only; ZERO writes / Slack / Supabase / PDFs
 *   node crowded-donations.js --list          → print the ledger
 *   node crowded-donations.js --record --name="Jane Doe" --email="jane@x.com" --amount=100 --date=2026-12-18
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const DATA_DIR = path.join(__dirname, 'data');
const LEDGER_PATH = process.env.CROWDED_LEDGER_PATH || path.join(DATA_DIR, 'crowded-donations-ledger.json');
const RECEIPTS_DIR = process.env.CROWDED_RECEIPTS_DIR || path.join(DATA_DIR, '843fc-receipts');
const DESKTOP_843_RECEIPTS_DIR = '/Users/justinevans/Desktop/843/Receipts';
const RECEIPT_SCRIPT = path.join(__dirname, 'generate_843fc_receipt.py');
const PYTHON_CANDIDATES = ['/Library/Frameworks/Python.framework/Versions/3.14/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3', 'python3'];
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const WATCH_ACCOUNTS = ['justinstarrclikevans@gmail.com', 'justinscevans@gmail.com'];
const SEND_FROM_ACCOUNT = 'justinstarrclikevans@gmail.com';
const GMAIL_QUERY =
    '(from:crowded.me OR from:collect.crowded.me OR from:crowded OR subject:crowded) ' +
    '(contribution OR donation OR donated OR payment OR deposit OR collected OR received) newer_than:14d';
const BANNED_RE = /\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/i;
const CONTRIBUTION_RE = /\b(contribution|donation|donated|payment received|received a payment|new payment|paid|deposit(?:ed)?|collected)\b/i;
const NOT_CONTRIBUTION_RE = /\b(withdraw(?:al|n)?|transfer(?:red)? to|card (?:transaction|purchase)|declined|statement is ready|verify your|verification code|log ?in|password|invoice due|payout to)\b/i;

let pollRunning = false;

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------
function seedLedger() {
    return {
        version: 1,
        // Crowded messages received before this instant are only marked seen — never auto-receipted.
        watchSince: '2026-12-15T00:00:00-05:00',
        entries: [
            {
                id: 'seed-sandy-okeefe-2026-12',
                source: 'manual_seed',
                donorName: "Sandy O'Keefe",
                donorEmail: '',
                amount: '250.00',
                contributionDate: '2026-12',
                contributionDateLabel: 'December 2026',
                receiptNo: '843FC-2026-1214',
                receiptPath: '/Users/justinevans/Desktop/843/Receipts/843FC_Donation_Receipt_Sandy_OKeefe_Dec2026.pdf',
                status: 'receipted_historical',
                createdAt: '2026-12-14T15:39:00-05:00',
            },
        ],
        seenMessageIds: [],
    };
}

function readLedger() {
    try {
        if (fs.existsSync(LEDGER_PATH)) {
            const l = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
            l.entries = Array.isArray(l.entries) ? l.entries : [];
            l.seenMessageIds = Array.isArray(l.seenMessageIds) ? l.seenMessageIds : [];
            return l;
        }
    } catch (e) {
        throw new Error(`Could not parse ${LEDGER_PATH}: ${e.message}`); // never clobber a corrupt ledger
    }
    return seedLedger();
}

function writeLedger(ledger) {
    fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });
    ledger.seenMessageIds = Array.from(new Set(ledger.seenMessageIds)).slice(-3000);
    const tmp = `${LEDGER_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
    fs.renameSync(tmp, LEDGER_PATH);
}

function ensureLedgerFile() {
    if (!fs.existsSync(LEDGER_PATH)) writeLedger(seedLedger());
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------
function normName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/[’']/g, '')
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function normAmount(amount) {
    const n = Number(String(amount ?? '').replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) && n > 0 ? n.toFixed(2) : '';
}

/** Name + amount + YYYY-MM — matches the month-level seed and the same contribution seen in two inboxes. */
function fingerprint({ donorName, amount, contributionDate }) {
    return `${normName(donorName)}|${normAmount(amount)}|${String(contributionDate || '').slice(0, 7)}`;
}

function titleCase(name) {
    return String(name || '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\b([a-z])([a-z']*)/gi, (m, a, b) => a.toUpperCase() + b.toLowerCase())
        .replace(/\bO'([a-z])/g, (m, c) => `O'${c.toUpperCase()}`);
}

function etDate(ms) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function dateLabel(isoDay) {
    const s = String(isoDay || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        return new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
    }
    if (/^\d{4}-\d{2}$/.test(s)) return new Date(`${s}-15T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
    return s;
}

const NAME_PATTERNS = [
    /\b(?:from|by)\s+([A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){1,3})\b/,
    /\b([A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){1,3})\s+(?:has\s+)?(?:paid|contributed|donated|sent|made a (?:payment|contribution|donation))\b/,
    /\b(?:payer|contributor|donor|member|name|paid by)\s*[:\-]\s*([A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){1,3})/i,
];
const NAME_STOPWORDS = /^(crowded|team|the|your|our|843 ?fc|843fc|club|account|bank|collect|justin evans)\b/i;

/** Parse a Crowded notification → { donorName, donorEmail, amount } (fields may be empty). */
function parseCrowdedNotification({ subject = '', from = '', body = '' }) {
    const text = `${subject}\n${body}`;
    const amountMatch = /\$\s?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?|[0-9]+(?:\.[0-9]{2})?)/.exec(text);
    const amount = amountMatch ? normAmount(amountMatch[1]) : '';
    let donorName = '';
    for (const re of NAME_PATTERNS) {
        const m = re.exec(text);
        if (m && !NAME_STOPWORDS.test(m[1].trim())) {
            donorName = titleCase(m[1].replace(/[’]/g, "'"));
            break;
        }
    }
    const emails = (text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [])
        .map((e) => e.toLowerCase())
        .filter((e) => !/crowded\.me$|@843fc\.org$|turnninety\.com$|^justin|noreply|no-reply|support@/i.test(e));
    const isContribution = CONTRIBUTION_RE.test(text) && !NOT_CONTRIBUTION_RE.test(subject);
    return { donorName, donorEmail: emails[0] || '', amount, isContribution, from };
}

// ---------------------------------------------------------------------------
// Sources: Gmail + optional Crowded API hook
// ---------------------------------------------------------------------------
async function getWatchedGmailClients() {
    const { getAllGoogleAuths } = require('./google');
    const { gmail: getGmailClient } = require('googleapis/build/src/apis/gmail');
    const auths = await getAllGoogleAuths();
    const out = [];
    const seen = new Set();
    for (const { client, account } of auths) {
        try {
            const gmail = getGmailClient({ version: 'v1', auth: client });
            const profile = await gmail.users.getProfile({ userId: 'me' });
            const email = String(profile.data?.emailAddress || '').toLowerCase();
            if (WATCH_ACCOUNTS.includes(email) && !seen.has(email)) {
                seen.add(email);
                out.push({ gmail, email, tokenFile: account });
            }
        } catch {
            /* token without profile scope / expired */
        }
    }
    return out;
}

async function fetchGmailContributions(ledger) {
    const { extractEmailBodyExcerpt } = require('./google');
    const clients = await getWatchedGmailClients();
    const watchSinceMs = Date.parse(ledger.watchSince || '') || 0;
    const seenIds = new Set(ledger.seenMessageIds);
    const found = [];
    const newlySeen = [];
    for (const { gmail, email } of clients) {
        let list;
        try {
            list = await gmail.users.messages.list({ userId: 'me', q: GMAIL_QUERY, maxResults: 25 });
        } catch (e) {
            console.warn(`[Crowded] Gmail search failed for ${email}:`, e.message || e);
            continue;
        }
        for (const { id } of list.data?.messages || []) {
            const key = `${email}:${id}`;
            if (seenIds.has(key)) continue;
            newlySeen.push(key);
            try {
                const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
                const headers = msg.data?.payload?.headers || [];
                const h = (n) => headers.find((x) => String(x.name).toLowerCase() === n)?.value || '';
                const from = h('from');
                const subject = h('subject');
                if (!/crowded/i.test(`${from} ${subject}`)) continue;
                const internalMs = Number(msg.data?.internalDate) || Date.now();
                if (internalMs < watchSinceMs) continue; // historical — never auto-receipt
                const body = extractEmailBodyExcerpt(msg.data?.payload || {}, 6000);
                const parsed = parseCrowdedNotification({ subject, from, body });
                if (!parsed.isContribution) continue;
                found.push({
                    source: 'gmail',
                    account: email,
                    messageKey: key,
                    subject,
                    from,
                    donorName: parsed.donorName,
                    donorEmail: parsed.donorEmail,
                    amount: parsed.amount,
                    contributionDate: etDate(internalMs),
                });
            } catch (e) {
                console.warn(`[Crowded] Could not read ${key}:`, e.message || e);
            }
        }
    }
    return { found, newlySeen, accountsScanned: clients.map((c) => c.email) };
}

/**
 * Optional Crowded API hook. Set CROWDED_API_KEY + CROWDED_API_URL (a JSON endpoint returning an array of
 * { id, name, email, amount, date } or { data: [...] }). Returns [] when not configured.
 */
async function fetchCrowdedApiContributions() {
    const key = String(process.env.CROWDED_API_KEY || '').trim();
    const url = String(process.env.CROWDED_API_URL || '').trim();
    if (!key || !url) return [];
    try {
        const res = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const rows = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
        return rows
            .map((r) => ({
                source: 'crowded_api',
                messageKey: `crowded_api:${r.id || crypto.createHash('sha1').update(JSON.stringify(r)).digest('hex').slice(0, 16)}`,
                donorName: titleCase(r.name || r.payerName || r.contributorName || ''),
                donorEmail: String(r.email || r.payerEmail || '').toLowerCase(),
                amount: normAmount(r.amount),
                contributionDate: String(r.date || r.createdAt || '').slice(0, 10) || etDate(Date.now()),
            }))
            .filter((r) => r.amount);
    } catch (e) {
        console.warn('[Crowded] API hook failed:', e.message || e);
        return [];
    }
}

// ---------------------------------------------------------------------------
// Receipt + Slack + staged thank-you
// ---------------------------------------------------------------------------
function pythonBin() {
    return PYTHON_CANDIDATES.find((p) => p === 'python3' || fs.existsSync(p));
}

function nextReceiptNo(ledger, isoDay) {
    const [y, m, d] = String(isoDay).split('-');
    const prefix = `843FC-${y}-${m}${d}`;
    const used = ledger.entries.filter((e) => String(e.receiptNo || '').startsWith(prefix)).length;
    return `${prefix}-${String(used + 1).padStart(2, '0')}`;
}

function receiptFilename(donorName, receiptNo) {
    const safe = String(donorName || 'Donor').replace(/['’]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'Donor';
    return `843FC_Donation_Receipt_${safe}_${receiptNo}.pdf`;
}

function generateReceiptPdf({ donorName, amount, contributionDate, receiptNo }) {
    fs.mkdirSync(RECEIPTS_DIR, { recursive: true });
    const out = path.join(RECEIPTS_DIR, receiptFilename(donorName, receiptNo));
    return new Promise((resolve, reject) => {
        execFile(
            pythonBin(),
            [RECEIPT_SCRIPT, '--name', donorName, '--amount', amount, '--date', dateLabel(contributionDate), '--receipt-no', receiptNo, '--out', out],
            { timeout: 60_000 },
            (err, stdout, stderr) => {
                if (err) return reject(new Error(`receipt generation failed: ${String(stderr || err.message).trim().slice(0, 300)}`));
                if (!fs.existsSync(out)) return reject(new Error('receipt generation produced no file'));
                if (!process.env.CROWDED_RECEIPTS_DIR) {
                    try {
                        fs.mkdirSync(DESKTOP_843_RECEIPTS_DIR, { recursive: true });
                        fs.copyFileSync(out, path.join(DESKTOP_843_RECEIPTS_DIR, path.basename(out)));
                    } catch {
                        /* non-fatal Desktop mirror */
                    }
                }
                resolve(out);
            }
        );
    });
}

function buildThankYouEmail({ donorName, amount, contributionDate }) {
    const first = String(donorName || '').trim().split(/\s+/)[0] || 'friend';
    const subject = 'Thank you for supporting 843FC — your donation receipt';
    const body = [
        `Hi ${first},`,
        '',
        `Thank you so much for your generous gift of $${normAmount(amount)} to 843FC${contributionDate ? ` on ${dateLabel(contributionDate)}` : ''}. Your community support goes straight to player scholarships, gear, and year-round mentorship for Lowcountry youth athletes — it truly makes a difference for our players and families.`,
        '',
        "I've attached your official 501(c)(3) donation receipt for your tax records. 843FC's EIN is 39-2267597, and no goods or services were provided in exchange for your contribution.",
        '',
        'With gratitude,',
        'Justin Evans',
        'Executive Director, 843FC',
        '843FC.org',
    ].join('\n');
    if (BANNED_RE.test(subject) || BANNED_RE.test(body)) throw new Error('Thank-you copy contains a banned 843FC term.');
    return { subject, body };
}

async function postSlackAlert(entry, { slackClient = null } = {}) {
    let web = slackClient;
    if (!web) {
        if (!process.env.SLACK_BOT_TOKEN) return { skipped: true, reason: 'no_slack_token' };
        const { WebClient } = require('@slack/web-api');
        web = new WebClient(process.env.SLACK_BOT_TOKEN);
    }
    const lines = [
        `⚽💚 New 843FC Crowded Contribution: $${normAmount(entry.amount)} from ${entry.donorName || 'Unknown donor'}`,
        `• Date: ${dateLabel(entry.contributionDate)}${entry.account ? ` · seen in ${entry.account}` : ''}`,
        entry.receiptPath ? `• Receipt ${entry.receiptNo} generated: ${path.basename(entry.receiptPath)}` : `• ⚠️ Receipt not generated${entry.error ? ` (${entry.error})` : ''}`,
        entry.jobId
            ? `• Thank-you email${entry.donorEmail ? ` to ${entry.donorEmail}` : ' (add the donor email in the card)'} staged in Trello *Needs Approval (1-Tap)* — nothing sent yet.`
            : '• Thank-you email not staged.',
    ];
    const res = await web.chat.postMessage({ channel: JUSTIN_HQ_CHANNEL_ID, text: lines.join('\n'), unfurl_links: false, unfurl_media: false });
    return { ts: res.ts };
}

async function stageThankYouJob(entry, { supabase: sbIn = null } = {}) {
    const sb = sbIn || require('./supabase').supabase;
    if (!sb) throw new Error('no_supabase');
    const { data: existing, error: exErr } = await sb
        .from('agent_jobs')
        .select('id, status')
        .eq('job_type', 'email_outreach')
        .eq('output_payload->>receiptNo', entry.receiptNo)
        .limit(1);
    if (exErr) throw new Error(exErr.message);
    if (existing && existing[0]) return existing[0].id;
    const { subject, body } = buildThankYouEmail(entry);
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const payload = {
        to: entry.donorEmail || '',
        cc: '',
        subject,
        body,
        accountEmail: SEND_FROM_ACCOUNT,
        attachments: entry.receiptPath ? [{ filePath: entry.receiptPath, filename: path.basename(entry.receiptPath), mimeType: 'application/pdf' }] : [],
        isWarm: true,
        outreachKind: 'warm',
        source: 'crowded_donation',
        ventureName: '843FC',
        donorName: entry.donorName,
        amount: normAmount(entry.amount),
        contributionDate: entry.contributionDate,
        receiptNo: entry.receiptNo,
    };
    const { error } = await sb.from('agent_jobs').insert([
        {
            id,
            agent_role: 'outreach',
            job_type: 'email_outreach',
            title: `843FC thank-you + receipt — ${entry.donorName} ($${normAmount(entry.amount)})`,
            prompt: `Thank ${entry.donorName} for their $${normAmount(entry.amount)} Crowded contribution to 843FC and attach receipt ${entry.receiptNo}.`,
            status: 'needs_approval',
            output_markdown: `**To:** ${payload.to || '_(add donor email)_'}\n**Subject:** ${subject}\n**Attachment:** ${payload.attachments[0]?.filename || '(none)'}\n\n---\n\n${body}`,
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

/** Receipt → Slack alert → staged thank-you for one new contribution. Mutates + returns the ledger entry. */
async function processContribution(ledger, c, deps = {}) {
    const entry = {
        id: crypto.randomUUID(),
        source: c.source,
        account: c.account || '',
        messageKeys: c.messageKey ? [c.messageKey] : [],
        subject: c.subject || '',
        donorName: c.donorName,
        donorEmail: c.donorEmail || '',
        amount: normAmount(c.amount),
        contributionDate: c.contributionDate,
        contributionDateLabel: dateLabel(c.contributionDate),
        receiptNo: nextReceiptNo(ledger, c.contributionDate),
        status: 'new',
        createdAt: new Date().toISOString(),
    };
    ledger.entries.push(entry); // reserve the receipt number before any slow I/O
    try {
        entry.receiptPath = await (deps.generateReceiptPdf || generateReceiptPdf)(entry);
        entry.status = 'receipted';
    } catch (e) {
        entry.error = e.message || String(e);
    }
    if (entry.receiptPath) {
        try {
            entry.jobId = await (deps.stageThankYouJob || stageThankYouJob)(entry, deps);
            entry.status = 'staged';
        } catch (e) {
            entry.error = `stage: ${e.message || e}`;
        }
    }
    try {
        const alert = await (deps.postSlackAlert || postSlackAlert)(entry, deps);
        if (alert?.ts) entry.slackAlertTs = alert.ts;
    } catch (e) {
        entry.slackError = e.data?.error || e.message || String(e);
    }
    return entry;
}

function isDuplicate(ledger, c) {
    const fp = fingerprint(c);
    return ledger.entries.find((e) => (c.messageKey && (e.messageKeys || []).includes(c.messageKey)) || fingerprint(e) === fp) || null;
}

/** Cron entry point. */
async function pollCrowdedDonations({ preview = false, deps = {} } = {}) {
    if (pollRunning) return { skipped: true, reason: 'already_running' };
    pollRunning = true;
    try {
        if (!preview) ensureLedgerFile();
        const ledger = readLedger();
        const gmailRes = await (deps.fetchGmailContributions || fetchGmailContributions)(ledger);
        const apiRows = await (deps.fetchCrowdedApiContributions || fetchCrowdedApiContributions)();
        const candidates = [...gmailRes.found, ...apiRows];
        const result = { accountsScanned: gmailRes.accountsScanned || [], candidates: candidates.length, processed: [], duplicates: [], needsInfo: [] };
        for (const c of candidates) {
            const dup = isDuplicate(ledger, c);
            if (dup) {
                if (!preview && c.messageKey && !(dup.messageKeys || []).includes(c.messageKey)) dup.messageKeys = [...(dup.messageKeys || []), c.messageKey];
                result.duplicates.push(`${c.donorName || '?'} $${c.amount || '?'}`);
                continue;
            }
            if (!c.amount || !c.donorName) {
                result.needsInfo.push({ subject: c.subject || '', account: c.account || '', amount: c.amount, donorName: c.donorName });
                if (!preview) {
                    ledger.entries.push({ id: crypto.randomUUID(), source: c.source, messageKeys: [c.messageKey], subject: c.subject || '', amount: c.amount, donorName: c.donorName, contributionDate: c.contributionDate, status: 'needs_info', createdAt: new Date().toISOString() });
                    if (!deps.postSlackAlert) await postSlackNeedsInfo(c).catch(() => {});
                }
                continue;
            }
            if (preview) {
                result.processed.push({ preview: true, donorName: c.donorName, amount: c.amount, donorEmail: c.donorEmail, contributionDate: c.contributionDate, receiptNo: nextReceiptNo(ledger, c.contributionDate) });
                continue;
            }
            const entry = await processContribution(ledger, c, deps);
            result.processed.push({ donorName: entry.donorName, amount: entry.amount, receiptNo: entry.receiptNo, status: entry.status, jobId: entry.jobId || null, error: entry.error || null });
            writeLedger({ ...ledger, seenMessageIds: [...ledger.seenMessageIds, ...gmailRes.newlySeen] });
        }
        if (!preview) writeLedger({ ...ledger, seenMessageIds: [...ledger.seenMessageIds, ...gmailRes.newlySeen] });
        if (result.processed.length) console.log(`[Crowded] ${result.processed.length} new 843FC contribution(s) receipted & staged for 1-tap thank-you.`);
        return result;
    } finally {
        pollRunning = false;
    }
}

async function postSlackNeedsInfo(c) {
    if (!process.env.SLACK_BOT_TOKEN) return;
    const { WebClient } = require('@slack/web-api');
    await new WebClient(process.env.SLACK_BOT_TOKEN).chat.postMessage({
        channel: JUSTIN_HQ_CHANNEL_ID,
        text: `⚽💚 Crowded notification detected but I couldn't read the ${c.amount ? 'donor name' : 'amount'} ("${String(c.subject || '').slice(0, 120)}" in ${c.account || 'Gmail'}). Record it with: \`node crowded-donations.js --record --name="..." --email="..." --amount=... --date=YYYY-MM-DD\``,
        unfurl_links: false,
    });
}

/** Manual entry (CLI --record): full pipeline (receipt + #justin-hq alert + staged thank-you). */
async function recordManualContribution({ name, email = '', amount, date }, deps = {}) {
    if (!name || !normAmount(amount)) throw new Error('--name and --amount are required');
    const contributionDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : etDate(Date.now());
    ensureLedgerFile();
    const ledger = readLedger();
    const c = { source: 'manual', donorName: titleCase(name), donorEmail: String(email || '').toLowerCase(), amount: normAmount(amount), contributionDate };
    const dup = isDuplicate(ledger, c);
    if (dup) return { skipped: true, reason: 'duplicate', existing: dup };
    const entry = await processContribution(ledger, c, deps);
    writeLedger(ledger);
    return { recorded: true, entry };
}

module.exports = {
    LEDGER_PATH,
    RECEIPTS_DIR,
    WATCH_ACCOUNTS,
    SEND_FROM_ACCOUNT,
    seedLedger,
    readLedger,
    parseCrowdedNotification,
    fingerprint,
    buildThankYouEmail,
    generateReceiptPdf,
    pollCrowdedDonations,
    recordManualContribution,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    const arg = (k) => {
        const hit = args.find((a) => a.startsWith(`--${k}=`));
        if (hit) return hit.slice(k.length + 3);
        const i = args.indexOf(`--${k}`);
        return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '';
    };
    (async () => {
        if (args.includes('--list')) {
            const ledger = readLedger();
            for (const e of ledger.entries) {
                console.log(`${e.receiptNo || '—'.padEnd(18)}  $${String(e.amount || '?').padStart(8)}  ${e.contributionDateLabel || e.contributionDate || '?'}  ${e.donorName || '?'}  [${e.status}]${e.jobId ? ` job ${e.jobId}` : ''}`);
            }
            console.log(`\n${ledger.entries.length} entr${ledger.entries.length === 1 ? 'y' : 'ies'} · ledger ${LEDGER_PATH}${fs.existsSync(LEDGER_PATH) ? '' : ' (not created yet — seed shown)'}`);
            return;
        }
        if (args.includes('--record')) {
            const res = await recordManualContribution({ name: arg('name'), email: arg('email'), amount: arg('amount'), date: arg('date') });
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        const res = await pollCrowdedDonations({ preview: args.includes('--preview') });
        console.log(JSON.stringify(res, null, 2));
    })().catch((e) => {
        console.error('[Crowded] Error:', e.message || e);
        process.exitCode = 1;
    });
}
