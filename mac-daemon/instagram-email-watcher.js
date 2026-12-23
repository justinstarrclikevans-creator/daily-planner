'use strict';

/**
 * 843 FC Instagram Comment Email → Trello Watcher (Option A, Zero Facebook).
 *
 * Watches all authenticated Gmail accounts (`token*.json`) — directly or forwarded from
 * `justin@843fc.org` — plus optional Hostinger IMAP when `INSTAGRAM_843FC_IMAP_USER` and
 * `INSTAGRAM_843FC_IMAP_PASSWORD` are configured in `mac-daemon/.env`.
 *
 * For each NEW 843 FC Instagram comment / mention / reply email:
 *   1. Parses sender handle, interaction type, verbatim comment text, and direct post/reel URL.
 *   2. Skips security/login emails and emails intended for personal accounts (e.g. `justinevans331`).
 *   3. Triages + drafts a policy-safe reply against `mac-daemon/843fc-faq.md` (zero `sponsor*`/`backline`).
 *   4. Inserts a pending task into Supabase `public.tasks` (`source: 'instagram'`) and triggers
 *      `syncTrelloBoard({ includeApprovals: false })` so a Trello card lands at the top of `Inbox`.
 *
 * Note: Intentionally does NOT stage `agent_jobs` (`job_type: 'social_reply'`) because Option A has
 * no Meta Graph API token — Justin taps the link on the Trello card to paste/post manually and moves
 * the card to Done.
 *
 * Env (all optional):
 *   INSTAGRAM_843FC_HANDLE / INSTAGRAM_843FC_HANDLES  comma-separated handles (no @)
 *   INSTAGRAM_IGNORE_HANDLES                          comma-separated (default: justinevans331)
 *   INSTAGRAM_843FC_IMAP_USER                         e.g. justin@843fc.org
 *   INSTAGRAM_843FC_IMAP_PASSWORD                     IMAP password / app password
 *   INSTAGRAM_843FC_IMAP_HOST                         default: imap.hostinger.com
 *   INSTAGRAM_843FC_IMAP_PORT                         default: 993
 *   IG_EMAIL_WATCHER_STATE_PATH                       override state ledger path (tests)
 *
 * CLI:
 *   node instagram-email-watcher.js --verify
 *   node instagram-email-watcher.js --dry-run
 *   node instagram-email-watcher.js [--poll-once]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tls = require('tls');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const {
    redact: socialRedact,
    hasBannedTerms,
    sanitizeBannedTerms,
    classifyAndDraftSocialReply,
} = require('./social-responder');

const DATA_DIR = path.join(__dirname, 'data');
const STATE_PATH = process.env.IG_EMAIL_WATCHER_STATE_PATH || path.join(DATA_DIR, 'instagram-email-watcher-state.json');
const MAX_STATE_ITEMS = 2500;
const INITIAL_BACKFILL_HOURS = 48;
const IMAP_TIMEOUT_MS = 15_000;
const GMAIL_QUERY =
    '(from:mail.instagram.com OR from:instagram.com OR "mail.instagram.com") ' +
    '(commented OR "mentioned you in a comment" OR "replied to your comment" OR "left a comment" OR "tagged you in a comment") ' +
    'newer_than:14d -in:spam -in:trash';

const SECURITY_SUBJECT_OR_BODY_RE =
    /\b(made it easy to get back on instagram|verify your|verification code|login code|new login|reset your password|password was changed|confirm your email|two-factor)\b/i;

const BOILERPLATE_LINE_RE =
    /^(?:reply|view comment|view post|view on instagram|see comment|see post|open instagram|unsubscribe|manage email settings|this message was sent to|©\s*instagram|instagram\.|meta platforms|1601 willow road|menlo park|please ignore this message|from:|to:|sent:|date:|subject:|forwarded message|-{3,}|_{3,})/i;

let pollInFlight = null;

// ---------------------------------------------------------------------------
// Secrets hygiene
// ---------------------------------------------------------------------------

function env(name) {
    return String(process.env[name] || '').trim();
}

function redact(input) {
    let s = socialRedact(input);
    const imapPass = env('INSTAGRAM_843FC_IMAP_PASSWORD');
    if (imapPass && imapPass.length >= 4) s = s.split(imapPass).join('[redacted]');
    return s;
}

function errMsg(e) {
    return redact(e && e.message ? e.message : e);
}

// ---------------------------------------------------------------------------
// Account filtering helpers
// ---------------------------------------------------------------------------

function parseHandleList(raw) {
    return String(raw || '')
        .split(',')
        .map((h) => h.trim().replace(/^@+/, '').toLowerCase())
        .filter(Boolean);
}

function getAllowedHandles() {
    const combined = [env('INSTAGRAM_843FC_HANDLE'), env('INSTAGRAM_843FC_HANDLES')].filter(Boolean).join(',');
    return new Set(parseHandleList(combined));
}

function getIgnoredHandles() {
    const raw = env('INSTAGRAM_IGNORE_HANDLES');
    const handles = parseHandleList(raw || 'justinevans331');
    return new Set(handles);
}

// ---------------------------------------------------------------------------
// State ledger (atomic tmp + rename, mode 0o600)
// ---------------------------------------------------------------------------

function defaultWatchSinceIso() {
    return new Date(Date.now() - INITIAL_BACKFILL_HOURS * 3_600_000).toISOString();
}

function loadState() {
    try {
        if (fs.existsSync(STATE_PATH)) {
            const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
            return {
                version: 1,
                watchSince: raw.watchSince || defaultWatchSinceIso(),
                lastPollAt: raw.lastPollAt || null,
                seenKeys: Array.isArray(raw.seenKeys) ? raw.seenKeys.filter((x) => typeof x === 'string').slice(-MAX_STATE_ITEMS) : [],
                seenFingerprints: Array.isArray(raw.seenFingerprints)
                    ? raw.seenFingerprints.filter((x) => typeof x === 'string').slice(-MAX_STATE_ITEMS)
                    : [],
            };
        }
    } catch {
        // Fall through to fresh state on missing/unparseable ledger
    }
    return {
        version: 1,
        watchSince: defaultWatchSinceIso(),
        lastPollAt: null,
        seenKeys: [],
        seenFingerprints: [],
    };
}

function saveState(state) {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    state.seenKeys = Array.from(new Set(state.seenKeys || [])).slice(-MAX_STATE_ITEMS);
    state.seenFingerprints = Array.from(new Set(state.seenFingerprints || [])).slice(-MAX_STATE_ITEMS);
    const tmp = `${STATE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
}

// ---------------------------------------------------------------------------
// Text / HTML / URL parsing helpers
// ---------------------------------------------------------------------------

function decodeHtmlEntities(input) {
    return String(input || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtmlToText(html) {
    return decodeHtmlEntities(
        String(html || '')
            .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
            .replace(/<[^>]+>/g, ' ')
    )
        .replace(/[ \t\r]+/g, ' ')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function cleanHandle(h) {
    return String(h || '')
        .trim()
        .replace(/^@+/, '')
        .replace(/[.,;:!?)'"\]]+$/, '')
        .toLowerCase();
}

function unwrapQuotes(text) {
    let s = String(text || '').trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('“') && s.endsWith('”')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim();
    }
    return s;
}

function isRejectedInstagramUrl(url) {
    return /\/(?:unsubscribe|emails_settings|privacy|legal|policies|help|about|accounts\/emailsignup)\b|(?:help|about|privacy)\.instagram\.com/i.test(url);
}

function normalizeCandidateUrl(rawUrl) {
    let url = decodeHtmlEntities(String(rawUrl || '')).trim().replace(/[.,;:!?)\]>'"]+$/, '');
    if (!url || !/^https?:\/\//i.test(url)) return null;

    // Unwrap l.instagram.com/?u=<encoded>
    try {
        const parsed = new URL(url);
        if (/^l\.instagram\.com$/i.test(parsed.hostname)) {
            const target = parsed.searchParams.get('u');
            if (target) return normalizeCandidateUrl(target);
            return null;
        }
        // Extract direct /p/ or /reel/ target from accounts/login?next=...
        if (/instagram\.com$/i.test(parsed.hostname) && /^\/accounts\/login/i.test(parsed.pathname)) {
            const next = parsed.searchParams.get('next');
            if (next) {
                const resolved = next.startsWith('/') ? `https://www.instagram.com${next}` : next;
                if (/instagram\.com\/(?:p|reel|reels|tv)\/[A-Za-z0-9_-]+/i.test(resolved)) {
                    return resolved;
                }
            }
            return null;
        }
    } catch {
        return null;
    }

    if (isRejectedInstagramUrl(url)) return null;
    return url;
}

function extractPostUrl({ plainText = '', htmlText = '', intendedForHandle = '' } = {}) {
    const candidates = [];
    const hrefRe = /href\s*=\s*["']([^"']+)["']/gi;
    for (const m of String(htmlText || '').matchAll(hrefRe)) candidates.push(m[1]);
    const urlRe = /https?:\/\/[^\s"'<>()]+/gi;
    for (const m of String(plainText || '').matchAll(urlRe)) candidates.push(m[0]);
    for (const m of String(htmlText || '').matchAll(urlRe)) candidates.push(m[0]);

    const normalized = [];
    const seen = new Set();
    for (const raw of candidates) {
        const u = normalizeCandidateUrl(raw);
        if (u && !seen.has(u)) {
            seen.add(u);
            normalized.push(u);
        }
    }

    // 1. Prefer direct post/reel/tv permalinks
    const direct = normalized.find((u) => /^https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|reels|tv)\/[A-Za-z0-9_-]+/i.test(u));
    if (direct) return direct;

    // 2. Accept Instagram email action deep link (/_n/...) or comment link
    const deep = normalized.find(
        (u) =>
            /^https?:\/\/(?:www\.)?instagram\.com\/_n\/[^\s"'<>]+/i.test(u) ||
            /^https?:\/\/(?:www\.)?instagram\.com\/[^/]+\/(?:p|reel)\/[A-Za-z0-9_-]+/i.test(u)
    );
    if (deep) return deep;

    // 3. Fallback URL
    return intendedForHandle ? `https://www.instagram.com/${intendedForHandle}/` : 'https://www.instagram.com/';
}

function extractIntendedForHandle({ plainText = '', htmlText = '', to = '', deliveredTo = '', xForwardedTo = '' } = {}) {
    const body = `${plainText}\n${stripHtmlToText(htmlText)}`;
    const explicit =
        body.match(/\bintended\s+for\s+@?([a-z0-9._]{2,30})\b/i) ||
        body.match(/\bsent\s+to\s+[^\n\r]*?\bfor\s+@?([a-z0-9._]{2,30})\b/i);
    if (explicit) return cleanHandle(explicit[1]);

    // Check subtle "Hi @handle," greeting only if clearly prefixed with @
    const greeting = body.match(/^\s*hi\s+@([a-z0-9._]{2,30})\b/im);
    if (greeting) return cleanHandle(greeting[1]);

    // Never treat email local-part as an IG handle unless nothing else exists (return empty string)
    void to;
    void deliveredTo;
    void xForwardedTo;
    return '';
}

function extractSnippetFromBody(bodyText, senderHandle) {
    const lines = String(bodyText || '')
        .split('\n')
        .map((l) => l.replace(/^>+\s*/, '').trim())
        .filter(Boolean);

    const handleLower = String(senderHandle || '').toLowerCase();
    const candidates = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (BOILERPLATE_LINE_RE.test(line)) continue;
        if (/^https?:\/\//i.test(line)) continue;

        // If line contains quoted comment after interaction phrase
        const inlineQuote = line.match(
            /(?:commented(?:\s+on\s+your\s+(?:post|reel|photo|video))?|mentioned\s+you\s+in\s+a\s+comment|replied\s+to\s+your\s+comment|left\s+a\s+comment(?:\s+on\s+your\s+(?:post|reel|photo|video))?|tagged\s+you\s+in\s+a\s+comment)\s*[:\-]\s*(.+)$/i
        );
        if (inlineQuote && inlineQuote[1].trim()) {
            return unwrapQuotes(inlineQuote[1].trim());
        }

        // Line immediately following "@handle ..." line
        if (handleLower && line.toLowerCase().includes(handleLower)) {
            for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
                const next = lines[j];
                if (!next || BOILERPLATE_LINE_RE.test(next) || /^https?:\/\//i.test(next)) continue;
                if (/^on\s+.+wrote:$/i.test(next)) continue;
                candidates.push(unwrapQuotes(next));
                break;
            }
        }
    }

    // Fallback: look for any standalone quoted line
    for (const line of lines) {
        if (BOILERPLATE_LINE_RE.test(line) || /^https?:\/\//i.test(line)) continue;
        if (/^[“"'][^”"']{2,400}[”"']$/.test(line)) {
            return unwrapQuotes(line);
        }
    }

    return candidates[0] || '';
}

function stripFwdPrefix(subject) {
    return String(subject || '')
        .replace(/^\s*(?:(?:fwd?|re)\s*:\s*)+/i, '')
        .trim();
}

/**
 * Parse an Instagram comment / mention / reply notification email.
 * Returns { isComment: true, interactionType, senderHandle, commentText, postUrl, intendedForHandle }
 * or { isComment: false, reason }.
 */
function parseInstagramCommentEmail({ subject = '', from = '', to = '', deliveredTo = '', xForwardedTo = '', plainText = '', htmlText = '' } = {}) {
    const cleanSubject = stripFwdPrefix(subject);
    const bodyText = [String(plainText || ''), stripHtmlToText(htmlText)].filter(Boolean).join('\n');
    const combinedHeader = `${from}\n${to}\n${deliveredTo}\n${xForwardedTo}`;

    // 1. Verify email originates from Instagram (direct or forwarded)
    const fromInstagram = /@(?:[a-z0-9-]+\.)?instagram\.com\b/i.test(from);
    const forwardedFromInstagram =
        /mail\.instagram\.com/i.test(bodyText) ||
        /from\s*:\s*(?:instagram|["']?instagram["']?\s*<[^>]*instagram\.com>)/i.test(bodyText);
    if (!fromInstagram && !forwardedFromInstagram) {
        return { isComment: false, reason: 'not_instagram' };
    }

    // 2. Match interaction pattern across subject first, then body
    const patterns = [
        { type: 'mention', re: /@?([a-z0-9._]{2,30})\s+mentioned\s+you\s+in\s+a\s+comment(?:\s*[:\-]\s*(.+))?/i },
        { type: 'mention', re: /@?([a-z0-9._]{2,30})\s+tagged\s+you\s+in\s+a\s+comment(?:\s*[:\-]\s*(.+))?/i },
        { type: 'reply', re: /@?([a-z0-9._]{2,30})\s+replied\s+to\s+your\s+comment(?:\s*[:\-]\s*(.+))?/i },
        { type: 'comment', re: /@?([a-z0-9._]{2,30})\s+commented\s+on\s+your\s+(?:post|reel|photo|video)(?:\s*[:\-]\s*(.+))?/i },
        { type: 'comment', re: /@?([a-z0-9._]{2,30})\s+left\s+a\s+comment(?:\s+on\s+your\s+(?:post|reel|photo|video))?(?:\s*[:\-]\s*(.+))?/i },
        { type: 'comment', re: /@?([a-z0-9._]{2,30})\s+commented\s*[:\-]\s*(.+)/i },
    ];

    let match = null;
    let interactionType = '';
    for (const p of patterns) {
        const m = cleanSubject.match(p.re);
        if (m) {
            match = m;
            interactionType = p.type;
            break;
        }
    }
    if (!match) {
        for (const p of patterns) {
            const m = bodyText.match(p.re);
            if (m) {
                match = m;
                interactionType = p.type;
                break;
            }
        }
    }

    // 3. Reject security/login/password emails (unless there's a real comment interaction)
    const isSecuritySender = /security@(?:mail\.)?instagram\.com/i.test(from);
    if (isSecuritySender || (!match && SECURITY_SUBJECT_OR_BODY_RE.test(`${cleanSubject}\n${bodyText}`))) {
        return { isComment: false, reason: 'security_or_login' };
    }
    if (!match) {
        return { isComment: false, reason: 'not_comment_notification' };
    }

    const senderHandle = cleanHandle(match[1]);
    let commentText = match[2] ? unwrapQuotes(match[2].split('\n')[0].trim()) : '';
    if (!commentText) {
        commentText = extractSnippetFromBody(bodyText, senderHandle);
    }

    // Secondary guard: if body looks like a security alert and we couldn't extract a quote, drop it
    if (!commentText && SECURITY_SUBJECT_OR_BODY_RE.test(`${cleanSubject}\n${bodyText}`)) {
        return { isComment: false, reason: 'security_or_login' };
    }

    // 4. Account filtering (ignore personal accounts, e.g. justinevans331)
    const intendedForHandle = extractIntendedForHandle({ plainText, htmlText, to, deliveredTo, xForwardedTo });
    const allowedHandles = getAllowedHandles();
    const ignoredHandles = getIgnoredHandles();
    const from843fcDomain = /@843fc\.org\b/i.test(from) || /@843fc\.org\b/i.test(combinedHeader);

    if (intendedForHandle) {
        if (ignoredHandles.has(intendedForHandle) && !allowedHandles.has(intendedForHandle)) {
            return { isComment: false, reason: 'ignored_other_account', intendedForHandle };
        }
        if (allowedHandles.size > 0 && !allowedHandles.has(intendedForHandle) && !from843fcDomain) {
            return { isComment: false, reason: 'ignored_other_account', intendedForHandle };
        }
    }

    const postUrl = extractPostUrl({ plainText, htmlText, intendedForHandle });

    return {
        isComment: true,
        interactionType,
        senderHandle,
        commentText,
        postUrl,
        intendedForHandle,
    };
}

// ---------------------------------------------------------------------------
// Fingerprinting & Task builder (pure helpers)
// ---------------------------------------------------------------------------

function computeCommentFingerprint({ senderHandle = '', commentText = '', sentAt = '' } = {}) {
    const day = sentAt ? new Date(sentAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const key = `${cleanHandle(senderHandle)}|${String(commentText || '').trim().replace(/\s+/g, ' ').toLowerCase()}|${day}`;
    return crypto.createHash('sha1').update(key).digest('hex');
}

function buildTaskFromComment(parsed, replyText = '', nowIso = new Date().toISOString()) {
    const handle = cleanHandle(parsed?.senderHandle || 'unknown') || 'unknown';
    const type = parsed?.interactionType === 'mention' ? 'Mention' : parsed?.interactionType === 'reply' ? 'Reply' : 'Comment';
    const rawComment = String(parsed?.commentText || '').trim();
    const collapsed = rawComment.replace(/\s+/g, ' ');
    const preview = collapsed.length > 65 ? `${collapsed.slice(0, 64)}…` : collapsed || '(see post on Instagram)';
    const postUrl = String(parsed?.postUrl || 'https://www.instagram.com/').trim();

    let safeReply = String(replyText || '').trim();
    if (safeReply && hasBannedTerms(safeReply)) {
        safeReply = sanitizeBannedTerms(safeReply);
    }

    const quoteLines = rawComment ? rawComment.split('\n').map((l) => `> ${l}`).join('\n') : '> (see post on Instagram)';
    const replySection = safeReply || '_(Comment `@ai` below if you want a custom reply drafted.)_';

    const description = [
        `**843 FC Instagram ${type}** from **@${handle}**`,
        `**Open Post / Comment:** ${postUrl}`,
        '',
        '**Comment (verbatim):**',
        quoteLines,
        '',
        '---',
        '',
        '**Suggested 843 FC Reply (copy & paste on Instagram):**',
        replySection,
    ].join('\n');

    return {
        id: crypto.randomUUID(),
        title: `💬 843 FC IG ${type} from @${handle}: "${preview}"`,
        description,
        first_five_minutes: `Open ${postUrl}, paste or tweak the reply to @${handle} on Instagram, then move this card to Done.`,
        list_name: 'area:other',
        status: 'pending',
        source: 'instagram',
        estimated_minutes: 3,
        created_at: nowIso,
        updated_at: nowIso,
    };
}

// ---------------------------------------------------------------------------
// MIME decoding helpers (Gmail + raw IMAP RFC-822)
// ---------------------------------------------------------------------------

function decodeBase64Url(data) {
    if (!data) return '';
    const norm = String(data).replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(norm, 'base64').toString('utf8');
}

function extractGmailBodies(payload) {
    let plainText = '';
    let htmlText = '';
    const walk = (part, depth = 0) => {
        if (!part || depth > 8) return;
        const mime = String(part.mimeType || '').toLowerCase();
        const data = part.body && part.body.data;
        if (data && mime === 'text/plain' && !plainText) plainText = decodeBase64Url(data);
        else if (data && mime === 'text/html' && !htmlText) htmlText = decodeBase64Url(data);
        for (const child of part.parts || []) walk(child, depth + 1);
    };
    walk(payload);
    return { plainText, htmlText };
}

function decodeQuotedPrintable(input) {
    const joined = String(input || '').replace(/=\r?\n/g, '');
    const bytes = [];
    for (let i = 0; i < joined.length; i++) {
        if (joined[i] === '=' && /^[0-9a-f]{2}$/i.test(joined.slice(i + 1, i + 3))) {
            bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
            i += 2;
        } else {
            const ch = Buffer.from(joined[i], 'utf8');
            for (const b of ch) bytes.push(b);
        }
    }
    return Buffer.from(bytes).toString('utf8');
}

function decodeMimeWord(headerVal) {
    return String(headerVal || '').replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, charset, enc, text) => {
        try {
            if (enc.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
            return decodeQuotedPrintable(text.replace(/_/g, ' '));
        } catch {
            return text;
        }
        void charset;
    });
}

function parseRawHeaders(headerBlock) {
    const unfolded = String(headerBlock || '').replace(/\r?\n[ \t]+/g, ' ');
    const headers = {};
    for (const line of unfolded.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const name = line.slice(0, idx).trim().toLowerCase();
        const val = decodeMimeWord(line.slice(idx + 1).trim());
        headers[name] = headers[name] ? `${headers[name]}, ${val}` : val;
    }
    return headers;
}

function decodeBodyByTransferEncoding(rawBody, encoding) {
    const enc = String(encoding || '').trim().toLowerCase();
    if (enc === 'base64') {
        try {
            return Buffer.from(String(rawBody || '').replace(/\s+/g, ''), 'base64').toString('utf8');
        } catch {
            return rawBody;
        }
    }
    if (enc === 'quoted-printable') return decodeQuotedPrintable(rawBody);
    return String(rawBody || '');
}

function parseRawRfc822(raw) {
    const text = String(raw || '');
    const sepMatch = text.match(/\r?\n\r?\n/);
    if (!sepMatch) return { headers: {}, plainText: text, htmlText: '' };
    const headers = parseRawHeaders(text.slice(0, sepMatch.index));
    const body = text.slice(sepMatch.index + sepMatch[0].length);
    let plainText = '';
    let htmlText = '';

    const walkMime = (partHeaders, partBody, depth = 0) => {
        if (depth > 6) return;
        const ct = String(partHeaders['content-type'] || 'text/plain').toLowerCase();
        const cte = partHeaders['content-transfer-encoding'] || '';
        const bMatch = ct.match(/boundary\s*=\s*"?([^";\s]+)"?/i);
        if (bMatch && /multipart\//i.test(ct)) {
            const delim = `--${bMatch[1]}`;
            const chunks = partBody.split(delim);
            for (const chunk of chunks.slice(1)) {
                if (chunk.startsWith('--')) break;
                const trimmed = chunk.replace(/^\r?\n/, '');
                const pSep = trimmed.match(/\r?\n\r?\n/);
                if (!pSep) continue;
                walkMime(parseRawHeaders(trimmed.slice(0, pSep.index)), trimmed.slice(pSep.index + pSep[0].length), depth + 1);
            }
            return;
        }
        const decoded = decodeBodyByTransferEncoding(partBody, cte);
        if (ct.includes('text/html') && !htmlText) htmlText = decoded;
        else if (ct.includes('text/plain') && !plainText) plainText = decoded;
        else if (!ct.includes('text/') && !plainText) plainText = decoded;
    };

    walkMime(headers, body, 0);
    return { headers, plainText, htmlText };
}

// ---------------------------------------------------------------------------
// Gmail Fetcher (scans all authenticated token*.json accounts)
// ---------------------------------------------------------------------------

async function getAllGmailClients() {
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
            if (!email || seen.has(email)) continue;
            seen.add(email);
            out.push({ gmail, email, tokenFile: account });
        } catch {
            // Skip token without Gmail profile scope or expired token
        }
    }
    return out;
}

async function fetchGmailInstagramEmails(state) {
    const clients = await getAllGmailClients();
    const seenKeys = new Set(state.seenKeys || []);
    const messages = [];
    const errors = [];

    for (const { gmail, email } of clients) {
        let list;
        try {
            list = await gmail.users.messages.list({ userId: 'me', q: GMAIL_QUERY, maxResults: 30 });
        } catch (e) {
            errors.push(`gmail list ${email}: ${errMsg(e)}`);
            continue;
        }
        for (const { id } of list.data?.messages || []) {
            const messageKey = `gmail:${email}:${id}`;
            if (seenKeys.has(messageKey)) continue;
            try {
                const msg = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
                const headers = msg.data?.payload?.headers || [];
                const h = (n) => headers.find((x) => String(x.name).toLowerCase() === n)?.value || '';
                const { plainText, htmlText } = extractGmailBodies(msg.data?.payload || {});
                const internalMs = Number(msg.data?.internalDate) || Date.now();
                messages.push({
                    messageKey,
                    source: 'gmail',
                    account: email,
                    sentAt: new Date(internalMs).toISOString(),
                    sentMs: internalMs,
                    subject: h('subject'),
                    from: h('from'),
                    to: h('to'),
                    deliveredTo: h('delivered-to'),
                    xForwardedTo: h('x-forwarded-to'),
                    plainText,
                    htmlText,
                });
            } catch (e) {
                errors.push(`gmail get ${messageKey}: ${errMsg(e)}`);
            }
        }
    }

    return { messages, accountsScanned: clients.map((c) => c.email), errors };
}

// ---------------------------------------------------------------------------
// Optional Direct IMAP Fetcher (zero external deps, Node built-in tls)
// ---------------------------------------------------------------------------

function imapConfig() {
    const user = env('INSTAGRAM_843FC_IMAP_USER');
    const password = env('INSTAGRAM_843FC_IMAP_PASSWORD');
    const host = env('INSTAGRAM_843FC_IMAP_HOST') || 'imap.hostinger.com';
    const port = Number(env('INSTAGRAM_843FC_IMAP_PORT')) || 993;
    return { configured: Boolean(user && password), user, password, host, port };
}

function imapQuote(str) {
    return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatImapDate(date) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${String(date.getUTCDate()).padStart(2, '0')}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

function runImapSession({ host, port, user, password }, handler) {
    return new Promise((resolve, reject) => {
        let done = false;
        let buffer = '';
        let tagCounter = 0;
        let pending = null;
        let greeted = false;

        const finish = (err, val) => {
            if (done) return;
            done = true;
            try {
                sock.end();
                sock.destroy();
            } catch {
                // ignore close errors
            }
            if (err) reject(err);
            else resolve(val);
        };

        const sock = tls.connect({ host, port, servername: host, timeout: IMAP_TIMEOUT_MS });
        sock.setTimeout(IMAP_TIMEOUT_MS, () => finish(new Error(`IMAP timeout (${host}:${port})`)));
        sock.on('error', (err) => finish(new Error(`IMAP error: ${errMsg(err)}`)));

        const checkPending = () => {
            if (!pending) return;
            const re = new RegExp(`(?:^|\\r?\\n)${pending.tag} (OK|NO|BAD)[^\\r\\n]*\\r?\\n`);
            const m = buffer.match(re);
            if (!m) return;
            const endIdx = m.index + m[0].length;
            const responseText = buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx);
            const cur = pending;
            pending = null;
            if (m[1] === 'OK') cur.resolve(responseText);
            else cur.reject(new Error(`IMAP ${cur.label} failed (${m[1]})`));
        };

        const sendCmd = (cmd, label) =>
            new Promise((res, rej) => {
                tagCounter += 1;
                const tag = `A${tagCounter}`;
                pending = { tag, label, resolve: res, reject: rej };
                sock.write(`${tag} ${cmd}\r\n`);
                checkPending();
            });

        sock.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            if (!greeted) {
                const nl = buffer.indexOf('\r\n');
                if (nl === -1) return;
                buffer = buffer.slice(nl + 2);
                greeted = true;
                handler({ sendCmd })
                    .then((val) => {
                        sendCmd('LOGOUT', 'LOGOUT').catch(() => {});
                        finish(null, val);
                    })
                    .catch((e) => finish(e));
                return;
            }
            checkPending();
        });
    });
}

async function testImapLogin() {
    const cfg = imapConfig();
    if (!cfg.configured) return { configured: false };
    try {
        await runImapSession(cfg, async ({ sendCmd }) => {
            await sendCmd(`LOGIN ${imapQuote(cfg.user)} ${imapQuote(cfg.password)}`, 'LOGIN');
            return true;
        });
        return { configured: true, ok: true, host: cfg.host, port: cfg.port, user: cfg.user };
    } catch (e) {
        return { configured: true, ok: false, host: cfg.host, port: cfg.port, user: cfg.user, error: errMsg(e) };
    }
}

async function fetchImapInstagramEmails(state) {
    const cfg = imapConfig();
    if (!cfg.configured) return { messages: [], accountsScanned: [], errors: [] };

    const seenKeys = new Set(state.seenKeys || []);
    const sinceDate = formatImapDate(new Date(Date.now() - 14 * 86_400_000));
    const messages = [];
    const errors = [];

    try {
        await runImapSession(cfg, async ({ sendCmd }) => {
            await sendCmd(`LOGIN ${imapQuote(cfg.user)} ${imapQuote(cfg.password)}`, 'LOGIN');
            await sendCmd('SELECT INBOX', 'SELECT');
            const searchResp = await sendCmd(`UID SEARCH SINCE ${sinceDate}`, 'SEARCH');
            const searchLine = searchResp.split(/\r?\n/).find((l) => /^\*\s+SEARCH\b/i.test(l)) || '';
            const uids = searchLine
                .replace(/^\*\s+SEARCH\s*/i, '')
                .trim()
                .split(/\s+/)
                .filter((u) => /^\d+$/.test(u));

            for (const uid of uids.slice(-60)) {
                const messageKey = `imap:${cfg.user.toLowerCase()}:${uid}`;
                if (seenKeys.has(messageKey)) continue;
                try {
                    const fetchResp = await sendCmd(`UID FETCH ${uid} (BODY.PEEK[])`, `FETCH ${uid}`);
                    const litMatch = fetchResp.match(/\{(\d+)\}\r?\n/);
                    if (!litMatch) continue;
                    const start = litMatch.index + litMatch[0].length;
                    const byteLen = Number(litMatch[1]);
                    const rawEmail = fetchResp.slice(start, start + byteLen);
                    const { headers, plainText, htmlText } = parseRawRfc822(rawEmail);
                    const from = headers.from || '';
                    const subject = headers.subject || '';
                    if (!/instagram/i.test(`${from} ${subject} ${plainText.slice(0, 500)}`)) continue;
                    const parsedDate = Date.parse(headers.date || '');
                    const sentMs = Number.isFinite(parsedDate) ? parsedDate : Date.now();
                    messages.push({
                        messageKey,
                        source: 'imap',
                        account: cfg.user,
                        sentAt: new Date(sentMs).toISOString(),
                        sentMs,
                        subject,
                        from,
                        to: headers.to || '',
                        deliveredTo: headers['delivered-to'] || '',
                        xForwardedTo: headers['x-forwarded-to'] || '',
                        plainText,
                        htmlText,
                    });
                } catch (e) {
                    errors.push(`imap fetch ${messageKey}: ${errMsg(e)}`);
                }
            }
        });
    } catch (e) {
        errors.push(`imap ${cfg.host}: ${errMsg(e)}`);
    }

    return { messages, accountsScanned: [cfg.user], errors };
}

// ---------------------------------------------------------------------------
// Poll loop (with dependency injection for offline unit tests)
// ---------------------------------------------------------------------------

async function defaultInsertTask(task) {
    const { supabase } = require('./supabase');
    if (!supabase) throw new Error('Supabase not configured — cannot insert Instagram comment task.');
    const { error } = await supabase.from('tasks').insert([task]);
    if (error) throw new Error(`tasks insert failed: ${error.message}`);
    return task;
}

async function defaultSyncTrello() {
    const { syncTrelloBoard } = require('./trello-sync');
    return syncTrelloBoard({ includeApprovals: false });
}

async function runPoll({
    dryRun = false,
    fetchers,
    classifier = classifyAndDraftSocialReply,
    insertTask = defaultInsertTask,
    syncTrello = defaultSyncTrello,
} = {}) {
    const state = loadState();
    const seenKeys = new Set(state.seenKeys);
    const seenFingerprints = new Set(state.seenFingerprints);
    const watchSinceMs = Date.parse(state.watchSince || '') || 0;

    const summary = {
        dryRun,
        watchSince: state.watchSince,
        accountsScanned: [],
        fetched: 0,
        seeded: 0,
        ignored: 0,
        deduped: 0,
        staged: 0,
        previews: [],
        errors: [],
    };

    const activeFetchers = Array.isArray(fetchers)
        ? fetchers
        : [fetchGmailInstagramEmails, fetchImapInstagramEmails];

    const inboundMessages = [];
    for (const fetcher of activeFetchers) {
        try {
            const res = await fetcher(state);
            if (Array.isArray(res?.accountsScanned)) summary.accountsScanned.push(...res.accountsScanned);
            if (Array.isArray(res?.errors) && res.errors.length) summary.errors.push(...res.errors);
            if (Array.isArray(res?.messages)) inboundMessages.push(...res.messages);
        } catch (e) {
            summary.errors.push(`fetcher: ${errMsg(e)}`);
        }
    }

    // Oldest first so deterministic ordering is preserved on first poll
    inboundMessages.sort((a, b) => (a.sentMs || 0) - (b.sentMs || 0));
    summary.fetched = inboundMessages.length;

    let insertedCount = 0;
    for (const msg of inboundMessages) {
        if (!msg || !msg.messageKey || seenKeys.has(msg.messageKey)) continue;

        const parsed = parseInstagramCommentEmail(msg);
        if (!parsed.isComment) {
            if (!dryRun) {
                seenKeys.add(msg.messageKey);
                state.seenKeys.push(msg.messageKey);
            }
            summary.ignored += 1;
            continue;
        }

        const msgMs = Number(msg.sentMs) || Date.parse(msg.sentAt || '') || Date.now();
        if (watchSinceMs && msgMs < watchSinceMs) {
            if (!dryRun) {
                seenKeys.add(msg.messageKey);
                state.seenKeys.push(msg.messageKey);
            }
            summary.seeded += 1;
            continue;
        }

        const fp = computeCommentFingerprint({
            senderHandle: parsed.senderHandle,
            commentText: parsed.commentText,
            sentAt: msg.sentAt,
        });
        if (seenFingerprints.has(fp)) {
            if (!dryRun) {
                seenKeys.add(msg.messageKey);
                state.seenKeys.push(msg.messageKey);
            }
            summary.deduped += 1;
            continue;
        }

        // Triage & draft suggested reply (never drop a real comment if Gemini fails)
        let action = 'tier2_approval';
        let replyText = '';
        let category = 'unclassified';
        try {
            const c = await classifier({
                platform: 'instagram',
                channelType: 'comment',
                senderHandle: parsed.senderHandle,
                senderName: parsed.senderHandle,
                inboundText: parsed.commentText || '(see post on Instagram)',
                context: { permalink: parsed.postUrl },
            });
            if (c && typeof c === 'object') {
                action = c.action || 'tier2_approval';
                replyText = String(c.replyText || '').trim();
                category = c.category || 'uncategorized';
            }
        } catch (e) {
            summary.errors.push(`classify ${msg.messageKey}: ${errMsg(e)}`);
        }

        if (action === 'ignore') {
            if (!dryRun) {
                seenKeys.add(msg.messageKey);
                seenFingerprints.add(fp);
                state.seenKeys.push(msg.messageKey);
                state.seenFingerprints.push(fp);
            }
            summary.ignored += 1;
            continue;
        }

        if (replyText && hasBannedTerms(replyText)) {
            replyText = sanitizeBannedTerms(replyText);
        }

        const task = buildTaskFromComment(parsed, replyText, new Date().toISOString());
        summary.previews.push({
            key: msg.messageKey,
            handle: `@${parsed.senderHandle}`,
            type: parsed.interactionType,
            category,
            postUrl: parsed.postUrl,
            title: task.title,
            replyText,
        });

        if (dryRun) {
            seenFingerprints.add(fp);
            summary.staged += 1;
            continue;
        }

        try {
            await insertTask(task);
            seenKeys.add(msg.messageKey);
            seenFingerprints.add(fp);
            state.seenKeys.push(msg.messageKey);
            state.seenFingerprints.push(fp);
            insertedCount += 1;
            summary.staged += 1;
            saveState(state);
        } catch (e) {
            summary.errors.push(`insert ${msg.messageKey}: ${errMsg(e)}`);
        }
    }

    if (!dryRun) {
        state.lastPollAt = new Date().toISOString();
        saveState(state);
    }

    if (insertedCount > 0 && !dryRun) {
        try {
            await syncTrello();
        } catch (e) {
            summary.errors.push(`trello sync: ${errMsg(e)}`);
        }
    }

    return summary;
}

async function pollInstagramCommentEmails(opts = {}) {
    if (pollInFlight) return { skipped: 'in_flight' };
    pollInFlight = runPoll(opts).finally(() => {
        pollInFlight = null;
    });
    return pollInFlight;
}

// ---------------------------------------------------------------------------
// Auth / configuration verification (zero secrets in output)
// ---------------------------------------------------------------------------

async function verifyInstagramEmailWatcher() {
    const state = loadState();
    const out = {
        statePath: STATE_PATH,
        watchSince: state.watchSince,
        lastPollAt: state.lastPollAt,
        seenKeys: state.seenKeys.length,
        seenFingerprints: state.seenFingerprints.length,
        allowedHandles: Array.from(getAllowedHandles()),
        ignoredHandles: Array.from(getIgnoredHandles()),
        gmailAccounts: [],
        imap: { configured: false },
    };

    try {
        const clients = await getAllGmailClients();
        out.gmailAccounts = clients.map((c) => c.email);
    } catch (e) {
        out.gmailError = errMsg(e);
    }

    out.imap = await testImapLogin();
    return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('--verify')) {
        const r = await verifyInstagramEmailWatcher();
        console.log('\n— 843 FC Instagram Email Watcher —');
        console.log(`Gmail accounts (${r.gmailAccounts.length}): ${r.gmailAccounts.join(', ') || '(none)'}`);
        if (r.gmailError) console.log(`Gmail error: ${r.gmailError}`);
        if (!r.imap.configured) {
            console.log('Direct IMAP (optional): not configured');
        } else if (r.imap.ok) {
            console.log(`Direct IMAP: ✅ ${r.imap.user} via ${r.imap.host}:${r.imap.port}`);
        } else {
            console.log(`Direct IMAP: ❌ ${r.imap.user} via ${r.imap.host}:${r.imap.port} — ${r.imap.error}`);
        }
        console.log(`Allowed handles: ${r.allowedHandles.length ? r.allowedHandles.map((h) => `@${h}`).join(', ') : '(any except ignored)'}`);
        console.log(`Ignored handles: ${r.ignoredHandles.map((h) => `@${h}`).join(', ') || '(none)'}`);
        console.log(`State: ${r.statePath}`);
        console.log(`Watch since: ${r.watchSince} · seenKeys: ${r.seenKeys} · seenFingerprints: ${r.seenFingerprints} · lastPollAt: ${r.lastPollAt || 'never'}`);
        return;
    }

    const dryRun = args.includes('--dry-run');
    const r = await pollInstagramCommentEmails({ dryRun });
    if (r.skipped) {
        console.log(`Poll skipped: ${r.skipped}`);
        return;
    }
    console.log(`\nIG Email Poll ${dryRun ? '(DRY RUN)' : ''}`);
    console.log(`Accounts scanned (${r.accountsScanned.length}): ${r.accountsScanned.join(', ') || '(none)'}`);
    console.log(`Fetched ${r.fetched} · staged ${r.staged} · seeded ${r.seeded} · ignored ${r.ignored} · deduped ${r.deduped}`);
    for (const p of r.previews) {
        console.log(`  [${p.type}] ${p.title}`);
        console.log(`    ↳ ${p.postUrl}`);
    }
    if (r.errors.length) {
        console.log(`Errors:\n  - ${r.errors.join('\n  - ')}`);
    }
}

if (require.main === module) {
    main().catch((e) => {
        console.error('Error:', errMsg(e));
        process.exit(1);
    });
}

module.exports = {
    pollInstagramCommentEmails,
    verifyInstagramEmailWatcher,
    parseInstagramCommentEmail,
    computeCommentFingerprint,
    buildTaskFromComment,
};
