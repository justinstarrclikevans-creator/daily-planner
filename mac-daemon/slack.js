const { WebClient } = require('@slack/web-api');
require('dotenv').config();

const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const JUSTIN_USERNAME = 'jevans';

async function downloadSlackCanvasText(url) {
    if (!url || !process.env.SLACK_USER_TOKEN) return '';
    try {
        const resp = await fetch(url, {
            headers: { 'Authorization': `Bearer ${process.env.SLACK_USER_TOKEN}` }
        });
        if (!resp.ok) return '';
        const html = await resp.text();
        const cleaned = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        // Cap canvas text to avoid exceeding token limits
        return cleaned.length > 25000 ? cleaned.substring(0, 25000) + '... [truncated]' : cleaned;
    } catch (e) {
        return '';
    }
}

/** Exact Eastern date/time label for a Slack epoch-seconds timestamp, e.g. "Dec 18, 2026, 11:05 AM ET". */
function formatSlackDateEt(epochSeconds) {
    const ms = Number(epochSeconds) * 1000;
    if (!Number.isFinite(ms) || ms <= 0) return '';
    try {
        return `${new Date(ms).toLocaleString('en-US', {
            timeZone: 'America/New_York',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
        })} ET`;
    } catch (e) {
        return '';
    }
}

async function getRecentSlackMessages(sinceTimestamp) {
    if (!process.env.SLACK_USER_TOKEN) {
        console.error("Missing SLACK_USER_TOKEN");
        return [];
    }
    
    const client = new WebClient(process.env.SLACK_USER_TOKEN);
    const messages = [];
    const seenMessageIds = new Set();
    
    // Default to 24 hours ago if sinceTimestamp is not provided
    const minTime = sinceTimestamp ? sinceTimestamp : (Date.now() / 1000 - (24 * 60 * 60));
    
    // 1. Fetch Huddle Notes, Huddle Summaries & Transcripts (High Priority for T90 Action Items)
    try {
        console.log("[Slack] Searching recent Huddle notes, transcripts & summaries...");
        const huddleFilesRes = await client.search.files({
            query: 'huddle',
            sort: 'timestamp',
            sort_dir: 'desc',
            count: 20
        });
        
        for (const file of huddleFilesRes.files?.matches || []) {
            if (file.timestamp < minTime) continue;
            const fileKey = `file_${file.id}`;
            if (seenMessageIds.has(fileKey)) continue;
            seenMessageIds.add(fileKey);

            const cleanText = await downloadSlackCanvasText(file.url_private_download);
            if (!cleanText) continue;

            const isJustinInvolved = cleanText.includes(JUSTIN_USER_ID) || 
                                     cleanText.includes(JUSTIN_USERNAME) || 
                                     cleanText.toLowerCase().includes('justin') ||
                                     file.user === JUSTIN_USER_ID;
            
            if (isJustinInvolved) {
                console.log(`[Slack] Found relevant Huddle summary/transcript: ${file.title}`);
                messages.push({
                    channel: `Huddle: ${file.title}`,
                    text: `[SLACK HUDDLE SUMMARY, TRANSCRIPT & ACTION ITEMS]\nHuddle Title: ${file.title}\nDate: ${new Date(file.timestamp * 1000).toLocaleString()}\nContent:\n${cleanText}`,
                    timestamp: file.timestamp,
                    isHuddle: true
                });
            }
        }
    } catch (huddleErr) {
        console.error("[Slack] Error searching huddle files:", huddleErr.message);
    }
    
    // 2. Fetch Direct Mentions, DMs & Huddle Messages (Slack search does not support boolean OR; run separate queries)
    try {
        console.log("[Slack] Searching messages & huddle summaries mentioning Justin...");
        const searchQueries = ['to:me', `<@${JUSTIN_USER_ID}>`, 'huddle'];
        for (const q of searchQueries) {
            try {
                const searchRes = await client.search.messages({
                    query: q,
                    sort: 'timestamp',
                    sort_dir: 'desc',
                    count: 25
                });
                
                for (const match of searchRes.messages?.matches || []) {
                    const ts = parseFloat(match.ts);
                    if (ts < minTime) continue;
                    
                    const msgId = `${match.channel?.id || match.channel?.name}_${match.ts}`;
                    if (seenMessageIds.has(msgId)) continue;
                    seenMessageIds.add(msgId);
                    
                    messages.push({
                        channel: match.channel?.name || 'Slack',
                        text: `[From @${match.username || 'user'} in #${match.channel?.name || 'chat'}]: ${match.text}`,
                        timestamp: ts,
                        isHuddle: q === 'huddle' || (match.text || '').toLowerCase().includes('huddle')
                    });
                }
            } catch (qErr) {
                console.error(`[Slack] Error searching messages for "${q}":`, qErr.message);
            }
        }
    } catch (searchErr) {
        console.error("[Slack] Error searching messages:", searchErr.message);
    }
    
    // 3. Fetch Active Channels, DMs, MPDMs, and Huddle Threads Justin is in
    try {
        const convos = await client.users.conversations({
            types: 'public_channel,private_channel,im,mpim',
            limit: 25
        });
        
        for (const channel of convos.channels || []) {
            try {
                const hist = await client.conversations.history({
                    channel: channel.id,
                    oldest: minTime.toString(),
                    limit: 15
                });
                
                for (const msg of hist.messages || []) {
                    const ts = parseFloat(msg.ts);
                    const msgId = `${channel.id}_${msg.ts}`;
                    if (seenMessageIds.has(msgId)) continue;
                    seenMessageIds.add(msgId);
                    
                    const isHuddleMsg = msg.subtype === 'huddle_thread' || (msg.text || '').toLowerCase().includes('huddle') || (msg.files || []).some(f => (f.title || '').toLowerCase().includes('huddle'));
                    
                    if ((msg.type === 'message' && !msg.bot_id && msg.text) || isHuddleMsg) {
                        let text = msg.text || '';
                        
                        // Download any attached huddle canvas / summary files
                        if (msg.files && msg.files.length > 0) {
                            for (const f of msg.files) {
                                if (f.url_private_download) {
                                    const canvasContent = await downloadSlackCanvasText(f.url_private_download);
                                    if (canvasContent) {
                                        text += `\n[ATTACHED HUDDLE SUMMARY / CANVAS (${f.title || 'Notes'})]:\n${canvasContent}`;
                                    }
                                }
                            }
                        }

                        // Check thread replies if present (e.g. huddle thread notes & summaries)
                        if (msg.thread_ts && msg.reply_count && msg.reply_count > 0) {
                            try {
                                const replies = await client.conversations.replies({
                                    channel: channel.id,
                                    ts: msg.thread_ts
                                });
                                const threadParts = [];
                                for (const r of (replies.messages || []).slice(1)) {
                                    let replyStr = `@${r.user || 'User'}: ${r.text || ''}`;
                                    if (r.files && r.files.length > 0) {
                                        for (const rf of r.files) {
                                            if (rf.url_private_download) {
                                                const rCanvas = await downloadSlackCanvasText(rf.url_private_download);
                                                if (rCanvas) {
                                                    replyStr += `\n[HUDDLE SUMMARY]: ${rCanvas}`;
                                                }
                                            }
                                        }
                                    }
                                    threadParts.push(replyStr);
                                }
                                if (threadParts.length > 0) {
                                    text += `\n[THREAD REPLIES]:\n${threadParts.join('\n')}`;
                                }
                            } catch (e) {}
                        }
                        
                        if (text.trim()) {
                            messages.push({
                                channel: channel.name || 'Direct Message',
                                text: text,
                                timestamp: ts,
                                isHuddle: isHuddleMsg
                            });
                        }
                    }
                }
            } catch (chErr) {
                // Ignore individual channel history errors
            }
        }
    } catch (dmErr) {
        console.error("[Slack] Error checking conversations:", dmErr.message);
    }
    
    // Exact Eastern date/time on every item so extractTodos can cite precise sources.
    return messages.map((m) => ({ ...m, dateEt: formatSlackDateEt(m.timestamp) }));
}

async function sendSlackDM(text) {
    if (!process.env.SLACK_USER_TOKEN) return false;
    const client = new WebClient(process.env.SLACK_USER_TOKEN);
    try {
        const auth = await client.auth.test();
        await client.chat.postMessage({
            channel: auth.user_id,
            text: text
        });
        return true;
    } catch (e) {
        console.error("Failed to send Slack DM:", e.message);
        return false;
    }
}

// ---------------------------------------------------------------------------
// Staff recipient resolution + 1-tap approved Slack sends
// (sendSlackMessageToRecipient must ONLY be called by agent-worker after a
//  `slack_message` agent_job reaches status === 'approved'.)
// ---------------------------------------------------------------------------

const USERS_CACHE_TTL_MS = 15 * 60 * 1000;
let cachedSlackUsers = null;
let cachedSlackUsersAt = 0;
let cachedImByUser = null;
let cachedImByUserAt = 0;
// Set once users.list returns missing_scope (SLACK_USER_TOKEN lacks users:read) so we stop retrying it.
let usersListMissingScope = false;

function loadTaggingPeople() {
    try {
        const rules = require('./tagging-rules.json');
        return Array.isArray(rules.people) ? rules.people : [];
    } catch (e) {
        return [];
    }
}

function normName(str) {
    return String(str || '').toLowerCase().replace(/^@/, '').replace(/[^a-z0-9\s.]/g, '').replace(/\s+/g, ' ').trim();
}

async function getSlackUsersCached(client) {
    const now = Date.now();
    if (cachedSlackUsers && now - cachedSlackUsersAt < USERS_CACHE_TTL_MS) {
        return cachedSlackUsers;
    }
    const members = [];
    let cursor;
    let pages = 0;
    do {
        const res = await client.users.list({ limit: 200, cursor });
        for (const m of res.members || []) {
            if (m.deleted || m.is_bot || m.id === 'USLACKBOT') continue;
            members.push(m);
        }
        cursor = res.response_metadata?.next_cursor || undefined;
        pages++;
    } while (cursor && pages < 10);
    cachedSlackUsers = members;
    cachedSlackUsersAt = now;
    return members;
}

/**
 * Map<userId, imChannelId> for every existing DM the token's user has open (cached 15 min).
 */
async function getImChannelsByUserCached(client) {
    const now = Date.now();
    if (cachedImByUser && now - cachedImByUserAt < USERS_CACHE_TTL_MS) {
        return cachedImByUser;
    }
    const map = new Map();
    let cursor;
    let pages = 0;
    do {
        const res = await client.users.conversations({ types: 'im', limit: 200, cursor });
        for (const im of res.channels || []) {
            if (im.user && im.id) map.set(im.user, im.id);
        }
        cursor = res.response_metadata?.next_cursor || undefined;
        pages++;
    } while (cursor && pages < 20);
    cachedImByUser = map;
    cachedImByUserAt = now;
    return map;
}

function isMissingScope(e) {
    return (e?.data?.error || e?.message || '').includes('missing_scope');
}

/** "terrance ferrell" -> "tferrell" (Slack handle convention); single words yield nothing. */
function handlePatternsFor(cand) {
    const parts = normName(cand).split(' ').filter(Boolean);
    if (parts.length < 2) return [];
    const first = parts[0];
    const last = parts[parts.length - 1];
    return Array.from(new Set([`${first[0]}${last}`, `${first}.${last}`, `${first}${last}`]));
}

function scoreMemberMatch(member, candidates) {
    const fields = [
        member.real_name,
        member.profile?.real_name,
        member.profile?.display_name,
        member.name,
    ].map(normName).filter(Boolean);

    let best = 0;
    for (const cand of candidates) {
        if (!cand) continue;
        for (const f of fields) {
            if (f === cand) best = Math.max(best, 100);
            else if (f.split(' ')[0] === cand) best = Math.max(best, 80);
            else if (f.split(/[\s.]/).includes(cand)) best = Math.max(best, 60);
            else if (cand.length >= 4 && f.includes(cand)) best = Math.max(best, 40);
        }
    }
    return best;
}

/**
 * Resolve a staff recipient ("Matt", "@jenn", "Casey Sexton", "<@U123ABC>") to a Slack user.
 * Order: direct Slack ID -> verified tagging-rules.json staff directory -> users.list
 * (skipped once missing_scope) -> existing IMs + users.info -> search.messages usernames.
 * Returns { ok, userId, channelId, displayName, handle, error }.
 */
async function resolveSlackRecipient(query) {
    const raw = String(query || '').trim();
    if (!raw) return { ok: false, userId: null, channelId: null, displayName: '', handle: '', error: 'Empty recipient' };
    if (!process.env.SLACK_USER_TOKEN) {
        return { ok: false, userId: null, channelId: null, displayName: raw, handle: '', error: 'Missing SLACK_USER_TOKEN' };
    }

    const client = new WebClient(process.env.SLACK_USER_TOKEN);

    // 0. Direct Slack channel ID / mention (<#C123ABC|name> / C123ABC) or #program alias
    const chMatch = raw.match(/^<#(C[A-Z0-9]{8,})(?:\|([^>]+))?>$/i) || raw.match(/^(C[A-Z0-9]{8,})$/);
    if (chMatch) {
        const cid = chMatch[1].toUpperCase();
        const label = chMatch[2] || '';
        return { ok: true, userId: null, channelId: cid, displayName: label ? `#${label}` : raw, handle: label, error: null };
    }
    if (/^#?program(?:\s+channel)?$/i.test(raw)) {
        return {
            ok: true,
            userId: null,
            channelId: process.env.TURN90_PROGRAM_CHANNEL_ID || 'C05EMJNGJNR',
            displayName: '#program',
            handle: 'program',
            error: null,
        };
    }
    if (/^#?first[-\s]+shift[-\s]+payments?(?:\s+channel)?$/i.test(raw)) {
        return {
            ok: true,
            userId: null,
            channelId: process.env.TURN90_FIRST_SHIFT_PAYMENTS_CHANNEL_ID || 'C0BA0AUGNKB',
            displayName: '#first-shift-payments',
            handle: 'first-shift-payments',
            error: null,
        };
    }

    // 0b. Direct Slack user ID or mention (<@U123ABC> / <@U123ABC|name> / U123ABC)
    const idMatch = raw.match(/^<@(U[A-Z0-9]{8,})(?:\|[^>]+)?>$/i) || raw.match(/^(U[A-Z0-9]{8,})$/);
    if (idMatch) {
        const uid = idMatch[1].toUpperCase();
        const imMap = await getImChannelsByUserCached(client).catch(() => new Map());
        return { ok: true, userId: uid, channelId: imMap.get(uid) || null, displayName: raw, handle: '', error: null };
    }

    const q = normName(raw.replace(/^#/, ''));

    // 1. Verified staff directory (tagging-rules.json). Exact normalized matches only, so
    //    "terrance" -> Terrance Ferrell and "terrence"/"tb" -> Terrence Brown never cross.
    const people = loadTaggingPeople();
    const person = people.find(p =>
        normName(p.tag) === q ||
        normName(p.label) === q ||
        normName(p.fullName) === q ||
        normName(p.slackHandle) === q ||
        (Array.isArray(p.keywords) && p.keywords.some(k => normName(k) === q))
    );
    if (person?.slackUserId) {
        const imMap = await getImChannelsByUserCached(client).catch(() => new Map());
        const channelId = person.slackChannelId || imMap.get(person.slackUserId) || null;
        return {
            ok: true,
            userId: person.slackUserId,
            channelId,
            displayName: person.fullName || person.label,
            handle: person.slackHandle || person.tag || '',
            error: null,
        };
    }

    const candidates = Array.from(new Set([
        q,
        ...(person ? [normName(person.fullName), normName(person.label), normName(person.tag), ...(person.keywords || []).map(normName)] : []),
    ].filter(Boolean)));
    // Prefer full-name keywords (e.g. "casey sexton") first
    candidates.sort((a, b) => b.split(' ').length - a.split(' ').length);
    const handlePatterns = Array.from(new Set(candidates.flatMap(handlePatternsFor)));

    // 2. users.list (cached 15 min) — skipped once the token is known to lack users:read
    if (!usersListMissingScope) {
        try {
            const members = await getSlackUsersCached(client);
            let bestMember = null;
            let bestScore = 0;
            for (const m of members) {
                const s = scoreMemberMatch(m, [...candidates, ...handlePatterns]);
                if (s > bestScore) {
                    bestScore = s;
                    bestMember = m;
                }
            }
            if (bestMember && bestScore >= 60) {
                const imMap = await getImChannelsByUserCached(client).catch(() => new Map());
                return {
                    ok: true,
                    userId: bestMember.id,
                    channelId: imMap.get(bestMember.id) || null,
                    displayName: bestMember.real_name || bestMember.profile?.real_name || bestMember.name,
                    handle: bestMember.profile?.display_name || bestMember.name || '',
                    error: null,
                };
            }
        } catch (e) {
            if (isMissingScope(e)) {
                usersListMissingScope = true;
                console.warn('[Slack] users.list missing_scope — skipping users.list/users.info for this process; using staff directory + search.messages.');
            } else {
                console.warn('[Slack] users.list unavailable, falling back to DM/search lookup:', e.data?.error || e.message);
            }
        }
    }

    // 3. Existing IM channels + users.info (users.info needs the same users:read scope)
    if (!usersListMissingScope) {
        try {
            const ims = await client.users.conversations({ types: 'im', limit: 200 });
            for (const im of ims.channels || []) {
                if (!im.user) continue;
                try {
                    const info = await client.users.info({ user: im.user });
                    const u = info.user;
                    if (u && scoreMemberMatch(u, [...candidates, ...handlePatterns]) >= 60) {
                        return {
                            ok: true,
                            userId: u.id,
                            channelId: im.id,
                            displayName: u.real_name || u.name,
                            handle: u.profile?.display_name || u.name || '',
                            error: null,
                        };
                    }
                } catch (e) {
                    if (isMissingScope(e)) {
                        usersListMissingScope = true;
                        break;
                    }
                }
            }
        } catch (e) {
            // ignore
        }
    }

    // 4. Scope-safe search.messages fallback (search:read). Plain-text query, not from:<name>.
    try {
        const matchTargets = new Set([...candidates, ...handlePatterns]);
        const imMap = await getImChannelsByUserCached(client).catch(() => new Map());
        for (const cand of candidates.slice(0, 3)) {
            const res = await client.search.messages({ query: cand, count: 25, sort: 'timestamp', sort_dir: 'desc' });
            for (const match of res.messages?.matches || []) {
                if (!match.user) continue;
                const uname = normName(match.username);
                if (!uname) continue;
                const firstToken = uname.split(/[\s.]/)[0];
                if (matchTargets.has(uname) || candidates.some(c => !c.includes(' ') && firstToken === c)) {
                    return {
                        ok: true,
                        userId: match.user,
                        channelId: imMap.get(match.user) || null,
                        displayName: match.username,
                        handle: match.username,
                        error: null,
                    };
                }
            }
        }
    } catch (e) {
        // ignore
    }

    return {
        ok: false,
        userId: null,
        channelId: null,
        displayName: person?.fullName || person?.label || raw,
        handle: '',
        error: `Could not resolve Slack user for "${raw}"`,
    };
}

/**
 * Send a Slack DM to a resolved staff recipient. Callers MUST only invoke this
 * for agent_jobs that Justin has explicitly approved (status === 'approved').
 */
async function sendSlackMessageToRecipient({ userId, channelId, recipientName, text } = {}) {
    if (!process.env.SLACK_USER_TOKEN) return { ok: false, error: 'Missing SLACK_USER_TOKEN' };
    const messageText = String(text || '').trim();
    if (!messageText) return { ok: false, error: 'Message text is empty' };

    const client = new WebClient(process.env.SLACK_USER_TOKEN);
    try {
        let targetUserId = userId || null;
        let channel = channelId || null;

        if (!channel && !targetUserId && recipientName) {
            const resolved = await resolveSlackRecipient(recipientName);
            if (!resolved.ok) return { ok: false, error: resolved.error };
            targetUserId = resolved.userId;
            channel = resolved.channelId;
        }

        if (!channel && targetUserId) {
            const imMap = await getImChannelsByUserCached(client).catch(() => new Map());
            channel = imMap.get(targetUserId) || null;
        }

        if (!channel) {
            if (!targetUserId) return { ok: false, error: 'No Slack userId or channelId provided' };
            try {
                const opened = await client.conversations.open({ users: targetUserId });
                channel = opened.channel?.id || null;
            } catch (e) {
                if (!isMissingScope(e)) throw e;
                // SLACK_USER_TOKEN lacks im:write — chat.postMessage accepts a user ID with chat:write.
                console.warn('[Slack] conversations.open missing_scope — posting directly to user ID.');
            }
            if (!channel) channel = targetUserId;
        }

        const posted = await client.chat.postMessage({ channel, text: messageText });
        return { ok: true, channel: posted.channel || channel, ts: posted.ts, userId: targetUserId };
    } catch (e) {
        return { ok: false, error: e.data?.error || e.message };
    }
}

module.exports = { getRecentSlackMessages, sendSlackDM, resolveSlackRecipient, sendSlackMessageToRecipient };
