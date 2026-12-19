const { gmail: getGmailClient } = require('googleapis/build/src/apis/gmail');
const { calendar: getCalendarClient } = require('googleapis/build/src/apis/calendar');
const { OAuth2Client } = require('google-auth-library');
const fs = require('fs');
const path = require('path');

async function getAllGoogleAuths() {
    return new Promise((resolve) => {
        const credPath = path.join(__dirname, 'credentials.json');
        if (!fs.existsSync(credPath)) {
            console.error("Missing Google credentials.json at", credPath);
            return resolve([]);
        }
        
        fs.readFile(credPath, (err, content) => {
            if (err) return resolve([]);
            const credentials = JSON.parse(content);
            const {client_secret, client_id, redirect_uris} = credentials.installed;
            
            const auths = [];
            const files = fs.readdirSync(__dirname);
            // Exclude send-only token_gmail_send.json so read/list calls don't hit HTTP 400 Precondition errors
            // Only Google read tokens: token.json, token_2.json, token_3.json, ...
            // (excludes token_gmail_send.json and token_letterly.json, which is a Letterly MCP OAuth store)
            const tokenFiles = files.filter(f => /^token(_\d+)?\.json$/.test(f));
            
            for (const tFile of tokenFiles) {
                try {
                    const token = JSON.parse(fs.readFileSync(path.join(__dirname, tFile), 'utf8'));
                    if (!Boolean(token && (token.refresh_token || token.access_token))) {
                        console.error("Skipping token file without Google credentials", tFile);
                        continue;
                    }
                    const oAuth2Client = new OAuth2Client(client_id, client_secret, redirect_uris[0]);
                    oAuth2Client.setCredentials(token);
                    auths.push({ client: oAuth2Client, account: tFile });
                } catch (e) {
                    console.error("Failed to load token file", tFile);
                }
            }
            resolve(auths);
        });
    });
}

const SCHOOL_SENDER_PATTERNS = [
    'bcsdschools.net',
    'parentlink.net',
    'blackboard.com',
    'geniussis.com',
    'lcv admin',
    'lowcountry virtual',
    'hanahan elementary',
    'hanahan middle',
    'hanahan high',
    'berkeley county school',
    'powerschool',
    'parentsquare',
    'thrillshare',
    'finalsite',
    'peachjar',
    'schoology',
    'instructure.com',
    'classdojo',
    'seesaw',
    'talkingpoints',
    'remind.com',
    '.k12.',
];

const KIDS_SCHOOL_NAME_RE = /\b(london|reece|reese|jackson)\b/i;
const SCHOOL_CONTEXT_RE =
    /\b(school|elementary|middle school|high school|bcsd|hanahan|lcv|virtual|attendance|absence|absent|tardy|progress report|report card|gradebook|teacher|principal|guidance|counselor|homeroom|yearbook|cafeteria|school lunch|school bus|pta|pto|semester|homework|instructional calendar|student)\b/i;

const APP_STORE_CONNECT_SENDER_RE = /\b(app\s*store\s*connect|itunes\s*connect|appstoreconnect|itunesconnect|testflight)\b/i;
const APPLE_DEV_CONTEXT_RE =
    /\b(app store connect|itunes connect|testflight|app review|ready for sale|ready for review|waiting for review|in review|processing has completed|new build|beta review|provisioning profile|signing certificate|developer program|xcode cloud)\b/i;

const MARKETING_SENDER_PATTERNS = [
    '@marketing.',
    '.marketing.',
    'metamail.com',
    'sendfoxmail.com',
    'emails.synchrony.com',
    'digitalorder-update@amazon.com',
    'updates-noreply@linkedin.com',
    'hello.babbel.com',
    'meditations@cac.org',
    'informeddelivery.usps.com',
    'mailchimp.com',
    'klaviyo',
    'constantcontact.com',
    'substack.com',
    'beehiiv.com',
    'convertkit',
];

const MARKETING_CONTENT_RE =
    /\b(unsubscribe|view in browser|limited time|%\s*off|\$\d+\s*off|pre-approved|free trial|activate your|flash sale|black friday|cyber monday|special offer|deal ends|shop now|daily meditation|weekly summary|honest review|extra records a month)\b/i;

const ACTIONABLE_BILL_OR_PICKUP_RE =
    /\b(bill is now available|amount due|payment due|past due|invoice|toll|dominion energy|nocd|support plan|ready for pickup|pickup reminder|waiver)\b/i;

function getHeader(headers, name) {
    if (!Array.isArray(headers)) return '';
    const target = name.toLowerCase();
    return headers.find((h) => (h.name || '').toLowerCase() === target)?.value || '';
}

function shouldSkipEmail({ from = '', subject = '', snippet = '', labelIds = [], headers = [] }) {
    const fromLower = String(from || '').toLowerCase();
    const subjLower = String(subject || '').toLowerCase();
    const snipLower = String(snippet || '').toLowerCase();
    const combined = `${from} ${subject} ${snippet}`;
    const combinedLower = combined.toLowerCase();
    const labels = Array.isArray(labelIds) ? labelIds : [];

    // 1. School emails for London, Reece/Reese, and Jackson (or direct school portals)
    if (SCHOOL_SENDER_PATTERNS.some((p) => fromLower.includes(p))) {
        return { skip: true, reason: 'school_sender' };
    }
    if (KIDS_SCHOOL_NAME_RE.test(combined) && SCHOOL_CONTEXT_RE.test(combined)) {
        return { skip: true, reason: 'kids_school_context' };
    }

    // 2. App Store Connect / TestFlight / Apple Developer notifications
    if (
        APP_STORE_CONNECT_SENDER_RE.test(fromLower) ||
        APP_STORE_CONNECT_SENDER_RE.test(subjLower) ||
        (fromLower.includes('apple.com') && APPLE_DEV_CONTEXT_RE.test(combined))
    ) {
        return { skip: true, reason: 'app_store_connect' };
    }

    // 3. Marketing, promotional & newsletter emails (preserving real bills, pickups, & waivers)
    if (labels.includes('SPAM') || labels.includes('TRASH')) {
        return { skip: true, reason: 'spam_or_trash' };
    }
    const isActionableBillOrPickup = ACTIONABLE_BILL_OR_PICKUP_RE.test(combinedLower);
    const isDirectHumanReply = /^re:\s/i.test(subject) && !fromLower.includes('no-reply') && !fromLower.includes('noreply');

    if (!isActionableBillOrPickup && !isDirectHumanReply) {
        if (labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_SOCIAL')) {
            return { skip: true, reason: 'gmail_promo_or_social' };
        }
        if (MARKETING_SENDER_PATTERNS.some((p) => fromLower.includes(p))) {
            return { skip: true, reason: 'marketing_sender' };
        }
        const hasListUnsub = Boolean(getHeader(headers, 'List-Unsubscribe'));
        const precedence = getHeader(headers, 'Precedence').toLowerCase();
        if (hasListUnsub && (precedence === 'bulk' || precedence === 'list' || MARKETING_CONTENT_RE.test(combined))) {
            return { skip: true, reason: 'bulk_marketing' };
        }
        if (MARKETING_CONTENT_RE.test(subjLower)) {
            return { skip: true, reason: 'marketing_subject' };
        }
    }

    return { skip: false, reason: null };
}

function decodeBase64Url(data) {
    try {
        return Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    } catch (e) {
        return '';
    }
}

/** Plain-text body excerpt (text/plain preferred, tag-stripped text/html fallback), whitespace-collapsed, capped. */
function extractEmailBodyExcerpt(payload, maxChars = 800) {
    let plain = '';
    let html = '';
    const walk = (part, depth = 0) => {
        if (!part || depth > 8) return;
        const mime = String(part.mimeType || '').toLowerCase();
        const data = part.body && part.body.data;
        if (data && mime === 'text/plain' && !plain) plain = decodeBase64Url(data);
        else if (data && mime === 'text/html' && !html) html = decodeBase64Url(data);
        for (const child of part.parts || []) walk(child, depth + 1);
    };
    walk(payload);
    let text = plain;
    if (!text.trim() && html) {
        text = html
            .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&quot;/gi, '"');
    }
    text = String(text || '').replace(/\s+/g, ' ').trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** e.g. "Dec 18, 2026 11:05 AM ET" (America/New_York). */
function formatEmailDateEt(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
        const d = new Date(n);
        const date = d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' });
        const time = d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
        return `${date} ${time} ET`;
    } catch (e) {
        return '';
    }
}

async function getRecentEmails(sinceMap = {}) {
    const auths = await getAllGoogleAuths();
    if (auths.length === 0) return [];
    
    const allEmails = [];
    
    for (const authObj of auths) {
        const gmail = getGmailClient({version: 'v1', auth: authObj.client});
        const accountSince = typeof sinceMap === 'object' && sinceMap !== null ? sinceMap[authObj.account] : sinceMap;
        
        try {
            const res = await gmail.users.messages.list({
                userId: 'me',
                q: '(is:unread OR (in:inbox newer_than:3d)) -category:promotions -category:social',
                maxResults: 25,
            });
            
            const messages = res.data.messages || [];
            for (const msg of messages) {
                const msgData = await gmail.users.messages.get({ userId: 'me', id: msg.id });
                const timestamp = parseInt(msgData.data.internalDate);
                
                // If sinceTimestamp is provided for this account, skip older emails
                if (accountSince && timestamp <= accountSince) {
                    continue;
                }
                
                const payload = msgData.data.payload || {};
                const headers = payload.headers || [];
                const labelIds = msgData.data.labelIds || [];
                
                const subject = getHeader(headers, 'Subject') || 'No Subject';
                const from = getHeader(headers, 'From') || 'Unknown';
                const snippet = msgData.data.snippet || '';

                const filterCheck = shouldSkipEmail({ from, subject, snippet, labelIds, headers });
                if (filterCheck.skip) {
                    continue;
                }
                
                allEmails.push({ 
                    subject, 
                    from, 
                    snippet,
                    bodyExcerpt: extractEmailBodyExcerpt(payload, 800),
                    dateEt: formatEmailDateEt(timestamp),
                    timestamp: timestamp,
                    account: authObj.account
                });
            }
        } catch (e) {
            console.error(`Gmail error for ${authObj.account}:`, e.message || e);
        }
    }
    return allEmails;
}

const JUSTIN_CALENDAR_NAMES = new Set([
    'task management',
    'justin',
    'justin@turnninety.com',
    'justinstarrclikevans@gmail.com',
    'justinscevans@gmail.com',
    '843 fc u16',
    'u16 north charleston rec',
    'family'
]);

async function getTodaysCalendarEvents(daysAhead = 3) {
    const auths = await getAllGoogleAuths();
    if (auths.length === 0) return [];
    
    const eventsData = [];
    const seenKeys = new Set();
    
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
    const endWindow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (daysAhead - 1), 23, 59, 59, 999).toISOString();
    
    for (const authObj of auths) {
        const calendar = getCalendarClient({version: 'v3', auth: authObj.client});
        
        try {
            let targetCalendars = [{ id: 'primary', summary: 'Primary' }];
            try {
                const listRes = await calendar.calendarList.list();
                const allCals = listRes.data.items || [];
                const matched = allCals.filter(c => {
                    if (!c || !c.id) return false;
                    if (c.id.includes('holiday@group')) return false;
                    if (c.primary) return true;
                    const sumLower = (c.summary || '').trim().toLowerCase();
                    return JUSTIN_CALENDAR_NAMES.has(sumLower);
                });
                if (matched.length > 0) {
                    targetCalendars = matched;
                }
            } catch (e) {
                // fallback to primary
            }

            for (const calInfo of targetCalendars) {
                try {
                    const res = await calendar.events.list({
                        calendarId: calInfo.id,
                        timeMin: startOfDay,
                        timeMax: endWindow,
                        singleEvents: true,
                        orderBy: 'startTime',
                    });
                    
                    const events = res.data.items || [];
                    for (const event of events) {
                        if (event.status === 'cancelled') continue;
                        const startStr = event.start?.dateTime || event.start?.date;
                        const endStr = event.end?.dateTime || event.end?.date;
                        if (!startStr || !event.summary) continue;

                        const dedupeKey = `${event.id || ''}::${(event.summary || '').trim().toLowerCase()}::${startStr}`;
                        if (seenKeys.has(dedupeKey)) continue;
                        seenKeys.add(dedupeKey);

                        let durationMinutes = 30;
                        if (event.start?.dateTime && event.end?.dateTime) {
                            const diffMins = Math.round((new Date(event.end.dateTime).getTime() - new Date(event.start.dateTime).getTime()) / 60000);
                            if (diffMins > 0) durationMinutes = Math.max(5, diffMins);
                        }

                        eventsData.push({
                            id: event.id,
                            summary: event.summary,
                            start: startStr,
                            end: endStr,
                            durationMinutes,
                            calendarName: calInfo.summary || 'Calendar',
                            isAllDay: !event.start.dateTime,
                            description: event.description || '',
                            location: event.location || '',
                            plannerTaskId: event.extendedProperties?.private?.plannerTaskId || null
                        });
                    }
                } catch (calErr) {
                    // skip inaccessible calendar
                }
            }
        } catch (e) {
            console.error(`Calendar error for ${authObj.account}:`, e);
        }
    }
    return eventsData;
}

async function getUpcomingCalendarEvents(minutesAhead = 15) {
    const auths = await getAllGoogleAuths();
    if (auths.length === 0) return [];
    
    const eventsData = [];
    
    for (const authObj of auths) {
        const calendar = getCalendarClient({version: 'v3', auth: authObj.client});
        
        try {
            const now = new Date();
            const future = new Date(now.getTime() + minutesAhead * 60000);
            
            const res = await calendar.events.list({
                calendarId: 'primary',
                timeMin: now.toISOString(),
                timeMax: future.toISOString(),
                singleEvents: true,
                orderBy: 'startTime',
            });
            
            const events = res.data.items || [];
            events.forEach(event => {
                // Only consider events that have a specific start time, not all-day events
                if (event.start.dateTime) {
                    eventsData.push({
                        id: event.id,
                        summary: event.summary,
                        start: event.start.dateTime,
                        description: event.description || ''
                    });
                }
            });
        } catch (e) {
            console.error(`Calendar error for ${authObj.account}:`, e);
        }
    }
    return eventsData;
}

async function getTurnNinetyCalendarClient() {
    const credPath = path.join(__dirname, 'credentials.json');
    const tokPath = path.join(__dirname, 'token_2.json');
    if (!fs.existsSync(credPath) || !fs.existsSync(tokPath)) return null;
    const credentials = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const { client_secret, client_id, redirect_uris } = credentials.installed;
    const token = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
    const oAuth2Client = new OAuth2Client(client_id, client_secret, redirect_uris[0]);
    oAuth2Client.setCredentials(token);
    return getCalendarClient({ version: 'v3', auth: oAuth2Client });
}

async function upsertTaskCalendarEvent(task, existingEventId = null) {
    try {
        const calendar = await getTurnNinetyCalendarClient();
        if (!calendar || !task.due_date) return { ok: false, error: 'Missing client or due_date' };

        const startDate = new Date(task.due_date);
        if (Number.isNaN(startDate.getTime())) return { ok: false, error: 'Invalid due_date' };
        const durationMins = Math.max(5, Number(task.estimated_minutes) || 15);
        const endDate = new Date(startDate.getTime() + durationMins * 60000);

        const requestBody = {
            summary: task.title,
            description: (task.description || '').trim(),
            start: { dateTime: startDate.toISOString() },
            end: { dateTime: endDate.toISOString() },
            extendedProperties: {
                private: {
                    plannerTaskId: String(task.id)
                }
            }
        };

        // No known event id: adopt an existing event already tagged with this plannerTaskId (e.g. one created by
        // Slack HQ outside sync.js's calendarTaskMap) so we never insert a duplicate.
        if (!existingEventId) {
            try {
                const found = await calendar.events.list({
                    calendarId: 'primary',
                    privateExtendedProperty: [`plannerTaskId=${String(task.id)}`],
                    singleEvents: true,
                    maxResults: 1,
                });
                const match = (found.data.items || []).find((ev) => ev && ev.status !== 'cancelled');
                if (match && match.id) existingEventId = match.id;
            } catch (lookupErr) {
                // lookup is best-effort; fall through to insert
            }
        }

        if (existingEventId) {
            try {
                const res = await calendar.events.patch({
                    calendarId: 'primary',
                    eventId: existingEventId,
                    requestBody
                });
                return { ok: true, eventId: res.data.id };
            } catch (patchErr) {
                if (patchErr.code !== 404 && patchErr.code !== 410) {
                    throw patchErr;
                }
            }
        }

        const res = await calendar.events.insert({
            calendarId: 'primary',
            requestBody
        });
        return { ok: true, eventId: res.data.id };
    } catch (e) {
        const msg = e.message || String(e);
        const needsReauth = msg.includes('Insufficient Permission') || e.code === 403;
        return { ok: false, needsReauth, error: msg };
    }
}

async function deleteTaskCalendarEvent(eventId) {
    if (!eventId) return { ok: false };
    try {
        const calendar = await getTurnNinetyCalendarClient();
        if (!calendar) return { ok: false };
        await calendar.events.delete({
            calendarId: 'primary',
            eventId
        });
        return { ok: true };
    } catch (e) {
        if (e.code === 404 || e.code === 410) return { ok: true };
        return { ok: false, error: e.message };
    }
}

const GMAIL_SEND_TOKEN_PRIORITY = [
    'token_gmail_send.json',
    'token_2.json',
    'token.json',
    'token_3.json'
];

function tokenHasSendScope(token) {
    if (!token || typeof token.scope !== 'string') return false;
    const scopes = token.scope.split(/\s+/);
    return scopes.some(
        (s) =>
            s === 'https://www.googleapis.com/auth/gmail.send' ||
            s === 'https://mail.google.com/'
    );
}

function hasGmailSendScope() {
    for (const fileName of GMAIL_SEND_TOKEN_PRIORITY) {
        const fullPath = path.join(__dirname, fileName);
        if (!fs.existsSync(fullPath)) continue;
        try {
            const token = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (tokenHasSendScope(token)) {
                return { ready: true, tokenFile: fileName };
            }
        } catch (e) {
            // ignore malformed token file
        }
    }
    return { ready: false, tokenFile: null };
}

function getGmailSendClient() {
    const credPath = path.join(__dirname, 'credentials.json');
    if (!fs.existsSync(credPath)) return { client: null, tokenFile: null, error: 'Missing Google credentials.json' };
    const credentials = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const { client_secret, client_id, redirect_uris } = credentials.installed;

    const scopeStatus = hasGmailSendScope();
    if (!scopeStatus.ready || !scopeStatus.tokenFile) {
        return {
            client: null,
            tokenFile: null,
            needsReauth: true,
            error: 'No Gmail send OAuth token found. Run auth-gmail-send.js to grant gmail.send permission.'
        };
    }

    const tokPath = path.join(__dirname, scopeStatus.tokenFile);
    const token = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
    const oAuth2Client = new OAuth2Client(client_id, client_secret, redirect_uris[0]);
    oAuth2Client.setCredentials(token);

    return {
        client: getGmailClient({ version: 'v1', auth: oAuth2Client }),
        tokenFile: scopeStatus.tokenFile
    };
}

function sanitizeHeaderValue(val) {
    return String(val || '').replace(/[\r\n]+/g, ' ').trim();
}

function wrapBase64(b64, width = 76) {
    const out = [];
    for (let i = 0; i < b64.length; i += width) out.push(b64.slice(i, i + width));
    return out.join('\r\n');
}

/** RFC 2047 encoded-word for non-ASCII filenames/subjects; plain ASCII passes through unchanged. */
function encodeMimeWord(val) {
    const s = sanitizeHeaderValue(val);
    // eslint-disable-next-line no-control-regex
    if (/^[\x20-\x7e]*$/.test(s)) return s;
    return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/**
 * Normalize [{ filePath, filename, mimeType }] → readable attachments. Missing files throw so an approved
 * email never silently goes out without the receipt/attachment Justin approved.
 */
function loadEmailAttachments(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    return attachments
        .filter((a) => a && String(a.filePath || '').trim())
        .map((a) => {
            const filePath = String(a.filePath).trim();
            if (!fs.existsSync(filePath)) throw new Error(`Email attachment not found: ${filePath}`);
            return {
                filename: sanitizeHeaderValue(a.filename || path.basename(filePath)).replace(/"/g, "'"),
                mimeType: sanitizeHeaderValue(a.mimeType || 'application/octet-stream'),
                content: fs.readFileSync(filePath),
            };
        });
}

function buildRawEmailMessage({ to, subject, body, cc, bcc, replyTo, inReplyTo, references, attachments }) {
    const cleanTo = sanitizeHeaderValue(to);
    const cleanSubject = sanitizeHeaderValue(subject);
    if (!cleanTo) throw new Error('Recipient email ("to") is required.');
    if (!cleanSubject) throw new Error('Email subject is required.');

    const headers = [
        `To: ${cleanTo}`,
        `Subject: ${cleanSubject}`,
    ];
    if (cc && sanitizeHeaderValue(cc)) headers.push(`Cc: ${sanitizeHeaderValue(cc)}`);
    if (bcc && sanitizeHeaderValue(bcc)) headers.push(`Bcc: ${sanitizeHeaderValue(bcc)}`);
    if (replyTo && sanitizeHeaderValue(replyTo)) headers.push(`Reply-To: ${sanitizeHeaderValue(replyTo)}`);
    if (inReplyTo && sanitizeHeaderValue(inReplyTo)) headers.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}`);
    if (references && sanitizeHeaderValue(references)) headers.push(`References: ${sanitizeHeaderValue(references)}`);
    headers.push('MIME-Version: 1.0');

    const normalizedBody = String(body || '').replace(/\r?\n/g, '\r\n');
    const files = loadEmailAttachments(attachments);
    let mime;
    if (files.length === 0) {
        headers.push('Content-Type: text/plain; charset="UTF-8"');
        mime = `${headers.join('\r\n')}\r\n\r\n${normalizedBody}`;
    } else {
        const boundary = `----=_mac_daemon_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
        headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
        const parts = [
            [
                `--${boundary}`,
                'Content-Type: text/plain; charset="UTF-8"',
                'Content-Transfer-Encoding: base64',
                '',
                wrapBase64(Buffer.from(normalizedBody, 'utf8').toString('base64')),
            ].join('\r\n'),
        ];
        for (const f of files) {
            const name = encodeMimeWord(f.filename);
            parts.push(
                [
                    `--${boundary}`,
                    `Content-Type: ${f.mimeType}; name="${name}"`,
                    `Content-Disposition: attachment; filename="${name}"`,
                    'Content-Transfer-Encoding: base64',
                    '',
                    wrapBase64(f.content.toString('base64')),
                ].join('\r\n')
            );
        }
        mime = `${headers.join('\r\n')}\r\n\r\nThis is a multi-part message in MIME format.\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`;
    }

    return Buffer.from(mime, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

const gmailSendProfileEmailCache = new Map(); // tokenFile → lowercased Gmail address ('' = unknown)

/** Send-capable token files, priority order first, then any other token_N.json. */
function listGmailSendTokenFiles() {
    let extra = [];
    try {
        extra = fs.readdirSync(__dirname).filter((f) => /^token(_\d+)?\.json$/.test(f) && !GMAIL_SEND_TOKEN_PRIORITY.includes(f));
    } catch {
        /* ignore */
    }
    return [...GMAIL_SEND_TOKEN_PRIORITY, ...extra].filter((f) => {
        try {
            return tokenHasSendScope(JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8')));
        } catch {
            return false;
        }
    });
}

/**
 * Find a gmail.send-capable client whose Gmail profile matches accountEmail
 * (token.json / token_2.json / token_3.json / token_gmail_send.json …). Returns null if none matches.
 */
async function getGmailSendClientForAccount(accountEmail) {
    const target = String(accountEmail || '').trim().toLowerCase();
    if (!target) return null;
    const credPath = path.join(__dirname, 'credentials.json');
    if (!fs.existsSync(credPath)) return null;
    let installed;
    try {
        installed = JSON.parse(fs.readFileSync(credPath, 'utf8')).installed;
    } catch {
        return null;
    }
    const { client_secret, client_id, redirect_uris } = installed || {};
    for (const tokenFile of listGmailSendTokenFiles()) {
        try {
            const token = JSON.parse(fs.readFileSync(path.join(__dirname, tokenFile), 'utf8'));
            const auth = new OAuth2Client(client_id, client_secret, redirect_uris?.[0]);
            auth.setCredentials(token);
            const gmail = getGmailClient({ version: 'v1', auth });
            let email = gmailSendProfileEmailCache.get(tokenFile);
            if (email === undefined) {
                email = String(token.email || token.account || '').trim().toLowerCase();
                if (!email) {
                    try {
                        const profile = await gmail.users.getProfile({ userId: 'me' });
                        email = String(profile.data?.emailAddress || '').toLowerCase();
                    } catch {
                        email = ''; // send-only tokens can't read the profile
                    }
                }
                gmailSendProfileEmailCache.set(tokenFile, email);
            }
            if (email && email === target) return { client: gmail, tokenFile, email };
        } catch {
            /* try next token */
        }
    }
    return null;
}

async function sendGmailEmail({ to, subject, body, cc, bcc, replyTo, inReplyTo, references, threadId, attachments, accountEmail }) {
    try {
        let gmail = null;
        let tokenFile = null;
        let fromAccount = '';
        if (accountEmail) {
            const match = await getGmailSendClientForAccount(accountEmail);
            if (match) {
                gmail = match.client;
                tokenFile = match.tokenFile;
                fromAccount = match.email;
            }
        }
        if (!gmail) {
            const fallback = getGmailSendClient();
            if (!fallback.client) {
                return { ok: false, needsReauth: Boolean(fallback.needsReauth), error: fallback.error };
            }
            gmail = fallback.client;
            tokenFile = fallback.tokenFile;
        }

        const raw = buildRawEmailMessage({ to, subject, body, cc, bcc, replyTo, inReplyTo, references, attachments });
        const cleanThreadId = threadId ? String(threadId).trim() : '';
        const res = await gmail.users.messages.send({
            userId: 'me',
            requestBody: { raw, ...(cleanThreadId ? { threadId: cleanThreadId } : {}) }
        });

        return {
            ok: true,
            messageId: res.data?.id || null,
            threadId: res.data?.threadId || null,
            tokenFile,
            ...(fromAccount ? { fromAccount } : {}),
            ...(accountEmail && !fromAccount ? { accountFallback: true } : {}),
            attachmentCount: Array.isArray(attachments) ? attachments.length : 0
        };
    } catch (e) {
        const msg = e?.message || String(e);
        const needsReauth = msg.includes('Insufficient Permission') || e?.code === 403 || e?.status === 403;
        return {
            ok: false,
            needsReauth,
            error: msg
        };
    }
}

// ---------------------------------------------------------------------------
// Turn90 Gmail client (justin@turnninety.com ONLY — never personal Gmail)
// ---------------------------------------------------------------------------
let turn90GmailClientCache = null;

async function getTurn90GmailClient() {
    if (turn90GmailClientCache) return turn90GmailClientCache;
    const targetEmail = 'justin@turnninety.com';

    const candidates = [];
    const send = getGmailSendClient();
    if (send.client) candidates.push({ gmail: send.client, tokenFile: send.tokenFile });
    const auths = await getAllGoogleAuths();
    for (const { client, account } of auths) {
        if (candidates.some((c) => c.tokenFile === account)) continue;
        candidates.push({ gmail: getGmailClient({ version: 'v1', auth: client }), tokenFile: account });
    }

    for (const cand of candidates) {
        try {
            const profile = await cand.gmail.users.getProfile({ userId: 'me' });
            const email = String(profile.data?.emailAddress || '').toLowerCase();
            if (email === targetEmail) {
                turn90GmailClientCache = { gmail: cand.gmail, tokenFile: cand.tokenFile, email: targetEmail };
                return turn90GmailClientCache;
            }
        } catch (e) {
            // token may lack profile scope or be expired — try the next one
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Turn90 center & staff calendars (justin@turnninety.com ONLY — never personal Gmail)
// ---------------------------------------------------------------------------
const TURN90_JUSTIN_EMAIL = 'justin@turnninety.com';
const TURN90_CENTER_CAL_RE = /\b(chs|charleston|cola|columbia|spb|spartanburg)\s+center\s+schedule\b/i;
const TURN90_TRAVEL_CAL_RE = /\bstatewide\s+travel\b/i;
const TURN90_EXCLUDE_CAL_RE = /staff\s+time\s+off|macdougall|pre[- ]?release/i;

/** Ms timestamp of 17:00 America/New_York on the given YYYY-MM-DD. */
function fivePmEasternMs(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    // Try both EST (-05:00) and EDT (-04:00); pick the one whose ET wall clock reads 17:00.
    for (const off of ['-04:00', '-05:00']) {
        const ms = Date.parse(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T17:00:00${off}`);
        const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(ms));
        if (Number(hour) === 17) return ms;
    }
    return Date.parse(`${ymd}T17:00:00-05:00`);
}

/** All-day end.date is exclusive; the event's last day is end.date - 1 day, considered ended at 17:00 ET. */
function allDayEndedMs(endDate) {
    const dt = new Date(`${endDate}T12:00:00Z`);
    dt.setUTCDate(dt.getUTCDate() - 1);
    return fivePmEasternMs(dt.toISOString().slice(0, 10));
}

/**
 * Strictly find the OAuth client whose PRIMARY calendar is justin@turnninety.com (never personal Gmail).
 * Returns { calendar, calendarItems } or { calendar: null, calendarItems: [] }.
 */
async function findTurn90JustinCalendar() {
    const auths = await getAllGoogleAuths();
    for (const authObj of auths) {
        try {
            const client = getCalendarClient({ version: 'v3', auth: authObj.client });
            const listRes = await client.calendarList.list();
            const items = listRes.data.items || [];
            const primary = items.find((c) => c && c.primary === true);
            if (primary && String(primary.id || '').trim().toLowerCase() === TURN90_JUSTIN_EMAIL) {
                return { calendar: client, calendarItems: items };
            }
        } catch (e) {
            // skip account that can't list calendars
        }
    }
    return { calendar: null, calendarItems: [] };
}

/** @turnninety.com staff calendars visible to justin@turnninety.com → [{ email, name }] (Justin excluded). */
async function listTurn90StaffCalendarDirectory() {
    const { calendarItems } = await findTurn90JustinCalendar();
    const out = [];
    const seen = new Set();
    for (const c of calendarItems) {
        const email = String(c?.id || '').trim().toLowerCase();
        if (!email.endsWith('@turnninety.com') || email === TURN90_JUSTIN_EMAIL || seen.has(email)) continue;
        seen.add(email);
        out.push({ email, name: String(c.summaryOverride || c.summary || '').trim() || email });
    }
    return out;
}

async function getTurn90StaffAndCenterEvents({ lookbackHours = 36 } = {}) {
    const { calendar, calendarItems } = await findTurn90JustinCalendar();
    if (!calendar) {
        console.warn('[Turn90 Calendar] No OAuth token whose primary calendar is justin@turnninety.com — skipping.');
        return [];
    }

    const targets = [];
    for (const c of calendarItems) {
        if (!c || !c.id) continue;
        const id = String(c.id).trim();
        const idLower = id.toLowerCase();
        const summary = String(c.summary || c.summaryOverride || '').trim();
        if (c.primary || idLower === TURN90_JUSTIN_EMAIL) continue;
        if (idLower.includes('holiday@group')) continue;
        if (TURN90_EXCLUDE_CAL_RE.test(summary)) continue;
        const isCenterCalendar = TURN90_CENTER_CAL_RE.test(summary) || TURN90_TRAVEL_CAL_RE.test(summary);
        const isStaffCalendar = idLower.endsWith('@turnninety.com');
        if (!isCenterCalendar && !isStaffCalendar) continue;
        targets.push({ id, summary: summary || id, isCenterCalendar, staffEmail: isStaffCalendar ? idLower : null });
    }

    const nowMs = Date.now();
    const timeMin = new Date(nowMs - lookbackHours * 3600_000).toISOString();
    const timeMax = new Date(nowMs).toISOString();
    const byKey = new Map();

    for (const cal of targets) {
        let events = [];
        try {
            const res = await calendar.events.list({
                calendarId: cal.id,
                timeMin,
                timeMax,
                singleEvents: true,
                orderBy: 'startTime',
                maxResults: 50,
            });
            events = res.data.items || [];
        } catch (e) {
            console.warn(`[Turn90 Calendar] Could not read ${cal.summary}: ${e.message}`);
            continue;
        }

        for (const event of events) {
            if (!event || event.status === 'cancelled') continue;
            const endDt = event.end?.dateTime;
            const endDate = event.end?.date;
            let ended = false;
            if (endDt) ended = new Date(endDt).getTime() <= Date.now();
            else if (endDate) ended = allDayEndedMs(endDate) <= Date.now();
            if (!ended) continue;

            const dedupeKey = String(event.iCalUID || event.id) + '::' + String(event.start?.dateTime || event.start?.date || '');
            const source = { id: cal.id, summary: cal.summary, isCenterCalendar: cal.isCenterCalendar, staffEmail: cal.staffEmail };
            const existing = byKey.get(dedupeKey);
            if (existing) {
                if (!existing.calendarSources.some((s) => s.id === source.id)) existing.calendarSources.push(source);
                continue;
            }
            byKey.set(dedupeKey, {
                dedupeKey,
                id: event.id,
                iCalUID: event.iCalUID || null,
                summary: event.summary || '',
                description: event.description || '',
                location: event.location || '',
                eventType: event.eventType || 'default',
                start: event.start || null,
                end: event.end || null,
                isAllDay: !event.start?.dateTime,
                creatorEmail: String(event.creator?.email || '').toLowerCase() || null,
                organizerEmail: String(event.organizer?.email || '').toLowerCase() || null,
                attendees: (event.attendees || []).map((a) => ({
                    email: String(a.email || '').toLowerCase(),
                    displayName: a.displayName || '',
                    responseStatus: a.responseStatus || '',
                })),
                calendarSources: [source],
            });
        }
    }
    return [...byKey.values()];
}

/**
 * Create an event on justin@turnninety.com's primary calendar. Invites go out ONLY when attendeeEmails is non-empty
 * (callers must gate that behind Justin's explicit 1-tap confirmation).
 */
async function createTurn90CalendarEvent({
    summary,
    description = '',
    location = '',
    startIso,
    durationMinutes = 30,
    attendeeEmails = [],
} = {}) {
    try {
        const start = new Date(startIso);
        if (!startIso || Number.isNaN(start.getTime())) return { ok: false, error: 'Invalid startIso' };
        const title = String(summary || '').trim();
        if (!title) return { ok: false, error: 'Missing summary' };

        const { calendar } = await findTurn90JustinCalendar();
        if (!calendar) return { ok: false, error: 'No OAuth token whose primary calendar is justin@turnninety.com' };

        const mins = Math.max(5, Number(durationMinutes) || 30);
        const end = new Date(start.getTime() + mins * 60000);
        const attendees = (Array.isArray(attendeeEmails) ? attendeeEmails : [])
            .map((e) => String(e || '').trim().toLowerCase())
            .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
        const uniqueAttendees = [...new Set(attendees)];

        const requestBody = {
            summary: title,
            description: String(description || ''),
            location: String(location || ''),
            start: { dateTime: start.toISOString(), timeZone: 'America/New_York' },
            end: { dateTime: end.toISOString(), timeZone: 'America/New_York' },
        };
        if (uniqueAttendees.length > 0) {
            requestBody.attendees = uniqueAttendees.map((email) => ({ email }));
        }

        const res = await calendar.events.insert({
            calendarId: 'primary',
            sendUpdates: uniqueAttendees.length > 0 ? 'all' : 'none',
            requestBody,
        });
        return { ok: true, eventId: res.data.id, htmlLink: res.data.htmlLink };
    } catch (e) {
        return { ok: false, error: e.message || String(e) };
    }
}

module.exports = {
    getAllGoogleAuths,
    extractEmailBodyExcerpt,
    formatEmailDateEt,
    getRecentEmails,
    shouldSkipEmail,
    getTodaysCalendarEvents,
    getUpcomingCalendarEvents,
    getTurn90StaffAndCenterEvents,
    findTurn90JustinCalendar,
    createTurn90CalendarEvent,
    listTurn90StaffCalendarDirectory,
    upsertTaskCalendarEvent,
    deleteTaskCalendarEvent,
    hasGmailSendScope,
    buildRawEmailMessage,
    sendGmailEmail,
    getGmailSendClientForAccount,
    getTurn90GmailClient
};
