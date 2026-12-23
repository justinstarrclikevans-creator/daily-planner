'use strict';

/**
 * 843 FC automated social responder (Bluesky + Instagram), Mac daemon only.
 *
 *  - Polls Bluesky DMs + notifications (reply / mention / quote) and Instagram DMs + post comments.
 *  - Gemini classifies each inbound item against mac-daemon/843fc-faq.md:
 *      ignore         → marked processed, no reply
 *      tier1_auto     → auto-sent (SOCIAL_AUTO_REPLY_MODE=hybrid only, max 2 per sender per 24h)
 *      tier2_approval → agent_jobs row (job_type 'social_reply', status 'needs_approval') → Trello 1-tap
 *  - First-boot flood guard: the first successful poll of each source seeds processed IDs from history
 *    without replying (unless includeRecentHours is passed).
 *  - Every outbound reply must pass BANNED_TERMS_RE (843 FC policy, same as publishing.js).
 *  - Secrets (App Password, JWTs, Meta tokens) are never logged; errors are redacted.
 *
 * Env: BLUESKY_843FC_HANDLE, BLUESKY_843FC_APP_PASSWORD, BLUESKY_843FC_SERVICE (default https://bsky.social),
 *      INSTAGRAM_843FC_ACCESS_TOKEN, INSTAGRAM_843FC_USER_ID, INSTAGRAM_843FC_PAGE_ID, INSTAGRAM_843FC_LOGIN_TYPE,
 *      SOCIAL_AUTO_REPLY_MODE (hybrid | approval_only).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const STATE_PATH = path.join(__dirname, 'social-responder-state.json');
const FAQ_PATH = path.join(__dirname, '843fc-faq.md');
const GEMINI_MODEL = 'gemini-3.8-flash';

// 843 FC policy (mirrors publishing.js).
const BANNED_TERMS_RE = /\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/i;

const SOURCES = ['bluesky_dm', 'bluesky_notifications', 'instagram_dm', 'instagram_comments'];
const PROCESSED_IDS_CAP = 2500;
const MAX_AUTO_REPLIES_PER_SENDER_24H = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const IG_WINDOW_AUTO_SEND_HOURS = 23.5;
const IG_TOKEN_REFRESH_DAYS = 15;
const IG_REFRESH_RETRY_MS = DAY_MS;
const TIER1_MIN_CONFIDENCE = 0.7;
const BSKY_POST_MAX_GRAPHEMES = 300;
const BSKY_DM_MAX_GRAPHEMES = 1000;
const IG_DM_MAX_GRAPHEMES = 1000;
const IG_COMMENT_MAX_GRAPHEMES = 2200;
const BSKY_CHAT_PROXY = 'did:web:api.bsky.chat#bsky_chat';
const GRAPH_IG = 'https://graph.instagram.com/v21.0';
const GRAPH_FB = 'https://graph.facebook.com/v21.0';
const HTTP_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// Env + secrets hygiene
// ---------------------------------------------------------------------------

function env(name) {
    return String(process.env[name] || '').trim();
}

function blueskyConfig() {
    return {
        handle: env('BLUESKY_843FC_HANDLE').replace(/^@/, ''),
        password: env('BLUESKY_843FC_APP_PASSWORD'),
        service: (env('BLUESKY_843FC_SERVICE') || 'https://bsky.social').replace(/\/+$/, ''),
    };
}

function instagramConfig() {
    const rawLimit = Number(env('INSTAGRAM_843FC_MEDIA_LIMIT'));
    return {
        token: env('INSTAGRAM_843FC_ACCESS_TOKEN'),
        userId: env('INSTAGRAM_843FC_USER_ID'),
        pageId: env('INSTAGRAM_843FC_PAGE_ID'),
        loginType: env('INSTAGRAM_843FC_LOGIN_TYPE').toLowerCase(),
        commentsOnly: /^(1|true|yes)$/i.test(env('INSTAGRAM_843FC_COMMENTS_ONLY')),
        mediaLimit: Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(50, Math.floor(rawLimit)) : 25,
    };
}

function autoReplyMode() {
    return env('SOCIAL_AUTO_REPLY_MODE').toLowerCase() === 'approval_only' ? 'approval_only' : 'hybrid';
}

const extraSecrets = new Set();

function rememberSecret(value) {
    if (value && typeof value === 'string' && value.length >= 8) extraSecrets.add(value);
}

/** Replace every known secret in a string with [redacted]. */
function redact(input) {
    let s = String(input == null ? '' : input);
    const secrets = [env('BLUESKY_843FC_APP_PASSWORD'), env('INSTAGRAM_843FC_ACCESS_TOKEN'), ...extraSecrets].filter((x) => x && x.length >= 8);
    for (const secret of secrets) s = s.split(secret).join('[redacted]');
    return s
        .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
        .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, 'Bearer [redacted]');
}

function fingerprint(secret) {
    return secret ? crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16) : '';
}

function errMsg(e) {
    return redact(e && e.message ? e.message : e);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class HttpError extends Error {
    constructor(message, status, body) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.body = body;
    }
}

async function httpJson(url, { method = 'GET', headers = {}, body, label = '' } = {}) {
    const init = { method, headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) };
    if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : {};
    } catch {
        json = null;
    }
    if (!res.ok) {
        const detail = json?.error?.message || json?.message || json?.error || text.slice(0, 300);
        throw new HttpError(redact(`${label || method} failed (${res.status}): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`), res.status, json);
    }
    return json || {};
}

function withQuery(url, query = {}) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
}

// ---------------------------------------------------------------------------
// Text helpers: graphemes, banned terms, Bluesky facets
// ---------------------------------------------------------------------------

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

function graphemeLength(text) {
    let n = 0;
    for (const _ of segmenter.segment(String(text || ''))) n++;
    return n;
}

/** Truncate to <= max graphemes, preferring a whitespace boundary (so URLs are never cut in half). */
function truncateGraphemes(text, max) {
    const s = String(text || '').trim();
    const segs = Array.from(segmenter.segment(s), (x) => x.segment);
    if (segs.length <= max) return s;
    const kept = segs.slice(0, max - 1);
    let out = kept.join('');
    const lastSpace = out.search(/\s\S*$/);
    if (lastSpace > out.length * 0.6) out = out.slice(0, lastSpace);
    return `${out.replace(/[\s,;:.\-–—]+$/, '')}…`;
}

function hasBannedTerms(text) {
    return BANNED_TERMS_RE.test(String(text || ''));
}

/** Swap banned 843 FC terms for policy-safe language. */
function sanitizeBannedTerms(text) {
    return String(text || '')
        .replace(/\bsponsorships?\b/gi, 'community support')
        .replace(/\bsponsor(?:s|ed)?\b/gi, 'support')
        .replace(/\bbackline\b/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

const URL_RE = /(https?:\/\/[^\s<>"'`]+)|((?<![@\w.\-/])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:org|com|net|me|io|co|app|social)(?:\/[^\s<>"'`]*)?)/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"…]+$/;

/**
 * app.bsky.richtext.facet#link facets for every URL / bare domain in `text`.
 * byteStart/byteEnd are UTF-8 byte offsets (Buffer.byteLength), NOT UTF-16 .length.
 */
function buildBlueskyUrlFacets(text) {
    const s = String(text || '');
    const facets = [];
    for (const m of s.matchAll(URL_RE)) {
        let raw = m[0];
        // Keep a closing paren that belongs to the URL itself, e.g. wiki/Foo_(bar)
        const trimmed = raw.replace(TRAILING_PUNCT_RE, '');
        if (raw.endsWith(')') && (trimmed.match(/\(/g) || []).length > (trimmed.match(/\)/g) || []).length) raw = `${trimmed})`;
        else raw = trimmed;
        if (!raw || !raw.includes('.')) continue;
        const charStart = m.index;
        const byteStart = Buffer.byteLength(s.slice(0, charStart), 'utf8');
        const byteEnd = byteStart + Buffer.byteLength(raw, 'utf8');
        const uri = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        facets.push({
            index: { byteStart, byteEnd },
            features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
        });
    }
    return facets;
}

// ---------------------------------------------------------------------------
// State (atomic write)
// ---------------------------------------------------------------------------

function freshState() {
    return {
        version: 1,
        bootstrapped: { bluesky_dm: null, bluesky_notifications: null, instagram_dm: null, instagram_comments: null },
        processedIds: [],
        autoRepliesBySender: {},
        igToken: null,
        lastPollAt: null,
    };
}

function loadState() {
    let raw = null;
    try {
        raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    } catch {
        raw = null;
    }
    const s = freshState();
    if (raw && typeof raw === 'object') {
        for (const src of SOURCES) s.bootstrapped[src] = raw.bootstrapped?.[src] || null;
        s.processedIds = Array.isArray(raw.processedIds) ? raw.processedIds.filter((x) => typeof x === 'string').slice(-PROCESSED_IDS_CAP) : [];
        s.autoRepliesBySender = raw.autoRepliesBySender && typeof raw.autoRepliesBySender === 'object' ? raw.autoRepliesBySender : {};
        s.igToken = raw.igToken && typeof raw.igToken === 'object' ? raw.igToken : null;
        s.lastPollAt = raw.lastPollAt || null;
    }
    pruneAutoReplies(s);
    return s;
}

function saveState(state) {
    state.processedIds = state.processedIds.slice(-PROCESSED_IDS_CAP);
    pruneAutoReplies(state);
    const tmp = `${STATE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_PATH);
}

function pruneAutoReplies(state) {
    const cutoff = Date.now() - DAY_MS;
    for (const [key, list] of Object.entries(state.autoRepliesBySender || {})) {
        const kept = (Array.isArray(list) ? list : []).filter((iso) => Date.parse(iso) > cutoff);
        if (kept.length) state.autoRepliesBySender[key] = kept;
        else delete state.autoRepliesBySender[key];
    }
}

function makeProcessedSet(state) {
    const set = new Set(state.processedIds);
    return {
        has: (k) => set.has(k),
        add: (k) => {
            if (set.has(k)) return;
            set.add(k);
            state.processedIds.push(k);
            if (state.processedIds.length > PROCESSED_IDS_CAP) {
                const dropped = state.processedIds.splice(0, state.processedIds.length - PROCESSED_IDS_CAP);
                for (const d of dropped) set.delete(d);
            }
        },
    };
}

function autoReplyCount(state, senderKey) {
    const cutoff = Date.now() - DAY_MS;
    return (state.autoRepliesBySender[senderKey] || []).filter((iso) => Date.parse(iso) > cutoff).length;
}

// ---------------------------------------------------------------------------
// Bluesky adapter
// ---------------------------------------------------------------------------

let bskySession = null; // { did, handle, accessJwt, refreshJwt, pds }

function resolvePdsFromDidDoc(didDoc, fallback) {
    const services = Array.isArray(didDoc?.service) ? didDoc.service : [];
    const pds = services.find((s) => String(s?.id || '').endsWith('#atproto_pds') && s.serviceEndpoint);
    return String(pds?.serviceEndpoint || fallback).replace(/\/+$/, '');
}

function adoptSession(data, fallbackPds) {
    rememberSecret(data.accessJwt);
    rememberSecret(data.refreshJwt);
    bskySession = {
        did: data.did,
        handle: data.handle,
        accessJwt: data.accessJwt,
        refreshJwt: data.refreshJwt,
        pds: resolvePdsFromDidDoc(data.didDoc, bskySession?.pds || fallbackPds),
    };
    return bskySession;
}

async function bskyCreateSession() {
    const cfg = blueskyConfig();
    if (!cfg.handle || !cfg.password) throw new Error('Bluesky not configured (BLUESKY_843FC_HANDLE / BLUESKY_843FC_APP_PASSWORD).');
    const data = await httpJson(`${cfg.service}/xrpc/com.atproto.server.createSession`, {
        method: 'POST',
        body: { identifier: cfg.handle, password: cfg.password },
        label: 'Bluesky createSession',
    });
    return adoptSession(data, cfg.service);
}

async function bskyRefreshSession() {
    const cfg = blueskyConfig();
    if (!bskySession?.refreshJwt) return bskyCreateSession();
    try {
        const data = await httpJson(`${bskySession.pds || cfg.service}/xrpc/com.atproto.server.refreshSession`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${bskySession.refreshJwt}` },
            label: 'Bluesky refreshSession',
        });
        return adoptSession(data, cfg.service);
    } catch {
        bskySession = null;
        return bskyCreateSession();
    }
}

async function bskyEnsureSession() {
    return bskySession || bskyCreateSession();
}

function isExpiredTokenError(e) {
    const code = e?.body?.error;
    return e?.status === 401 || code === 'ExpiredToken' || code === 'InvalidToken';
}

/** Authenticated XRPC call against the user's PDS. chat=true adds the Atproto-Proxy header for chat.bsky.convo.*. */
async function bskyXrpc(nsid, { method = 'GET', query, body, chat = nsid.startsWith('chat.bsky.convo.') } = {}) {
    const doCall = async () => {
        const s = await bskyEnsureSession();
        const headers = { Authorization: `Bearer ${s.accessJwt}` };
        if (chat) headers['Atproto-Proxy'] = BSKY_CHAT_PROXY;
        return httpJson(withQuery(`${s.pds}/xrpc/${nsid}`, query), { method, headers, body, label: `Bluesky ${nsid}` });
    };
    try {
        return await doCall();
    } catch (e) {
        if (!isExpiredTokenError(e)) throw e;
        await bskyRefreshSession();
        return doCall();
    }
}

function isBskyDmScopeError(e) {
    const s = `${e?.body?.error || ''} ${e?.body?.message || ''} ${e?.message || ''}`;
    return /scope|not.*permitted|insufficient|AuthMissing|Bad token/i.test(s) && (e?.status === 400 || e?.status === 401 || e?.status === 403);
}

async function fetchBlueskyDmItems() {
    const s = await bskyEnsureSession();
    const { convos = [] } = await bskyXrpc('chat.bsky.convo.listConvos', { query: { limit: 25 } });
    const items = [];
    for (const convo of convos) {
        const last = convo.lastMessage;
        if (!last || last.sender?.did === s.did) continue;
        const { messages = [] } = await bskyXrpc('chat.bsky.convo.getMessages', { query: { convoId: convo.id, limit: 6 } });
        // messages are newest-first; collect inbound ones newer than our last outgoing message
        const inbound = [];
        for (const m of messages) {
            if (m.sender?.did === s.did) break;
            if (typeof m.text === 'string' && m.text.trim()) inbound.push(m);
        }
        if (!inbound.length) continue;
        const other = (convo.members || []).find((mem) => mem.did !== s.did) || {};
        const newest = inbound[0];
        items.push({
            source: 'bluesky_dm',
            platform: 'bluesky',
            channelType: 'dm',
            keys: inbound.map((m) => `bsky_dm:${convo.id}:${m.id}`),
            keyTimes: inbound.map((m) => m.sentAt),
            sentAt: newest.sentAt,
            senderId: other.did || newest.sender?.did || '',
            senderHandle: other.handle || '',
            senderName: other.displayName || other.handle || '',
            inboundText: inbound.slice().reverse().map((m) => m.text.trim()).join('\n'),
            context: { thread: 'Bluesky direct message' },
            target: { convoId: convo.id, lastMessageId: newest.id },
        });
    }
    return items;
}

async function fetchBlueskyNotificationItems() {
    const s = await bskyEnsureSession();
    const { notifications = [] } = await bskyXrpc('app.bsky.notification.listNotifications', { query: { limit: 30 } });
    const relevant = notifications.filter((n) => ['reply', 'mention', 'quote'].includes(n.reason) && n.author?.did !== s.did && n.uri && n.cid);
    // Best-effort parent-post context for replies.
    const parentUris = [...new Set(relevant.map((n) => n.record?.reply?.parent?.uri).filter(Boolean))].slice(0, 25);
    const parentText = new Map();
    if (parentUris.length) {
        try {
            // getPosts takes a repeated `uris` param, so build the query string by hand.
            const qs = parentUris.map((x) => `uris=${encodeURIComponent(x)}`).join('&');
            const res = await httpJson(`${s.pds}/xrpc/app.bsky.feed.getPosts?${qs}`, {
                headers: { Authorization: `Bearer ${bskySession.accessJwt}` },
                label: 'Bluesky getPosts',
            });
            for (const p of res.posts || []) parentText.set(p.uri, String(p.record?.text || ''));
        } catch {
            /* context only */
        }
    }
    return relevant.map((n) => {
        const parent = { uri: n.uri, cid: n.cid };
        const root = n.record?.reply?.root?.uri && n.record?.reply?.root?.cid ? { uri: n.record.reply.root.uri, cid: n.record.reply.root.cid } : parent;
        const parentUri = n.record?.reply?.parent?.uri || '';
        return {
            source: 'bluesky_notifications',
            platform: 'bluesky',
            channelType: n.reason, // reply | mention | quote
            keys: [`bsky_notif:${n.uri}`],
            keyTimes: [n.indexedAt || n.record?.createdAt],
            sentAt: n.record?.createdAt || n.indexedAt,
            senderId: n.author?.did || '',
            senderHandle: n.author?.handle || '',
            senderName: n.author?.displayName || n.author?.handle || '',
            inboundText: String(n.record?.text || '').trim(),
            context: {
                postUri: n.uri,
                inReplyToUri: parentUri || undefined,
                inReplyToText: parentText.get(parentUri) || undefined,
                postUrl: postUrlFromAtUri(n.uri, n.author?.handle),
            },
            target: { replyRef: { root, parent } },
        };
    });
}

function postUrlFromAtUri(atUri, handle) {
    const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/.exec(String(atUri || ''));
    return m ? `https://bsky.app/profile/${handle || m[1]}/post/${m[2]}` : '';
}

async function sendBlueskyDm({ convoId }, text) {
    const body = truncateGraphemes(text, BSKY_DM_MAX_GRAPHEMES);
    const facets = buildBlueskyUrlFacets(body);
    const message = { text: body };
    if (facets.length) message.facets = facets;
    const res = await bskyXrpc('chat.bsky.convo.sendMessage', { method: 'POST', body: { convoId, message } });
    try {
        await bskyXrpc('chat.bsky.convo.updateRead', { method: 'POST', body: { convoId } });
    } catch (e) {
        console.warn('[Social Responder] Bluesky updateRead failed:', errMsg(e));
    }
    return { messageId: res.id, convoId };
}

async function sendBlueskyPostReply({ replyRef }, text) {
    const s = await bskyEnsureSession();
    if (!replyRef?.parent?.uri || !replyRef?.parent?.cid) throw new Error('Missing Bluesky reply reference.');
    const body = truncateGraphemes(text, BSKY_POST_MAX_GRAPHEMES);
    const record = {
        $type: 'app.bsky.feed.post',
        text: body,
        createdAt: new Date().toISOString(),
        langs: ['en'],
        reply: { root: replyRef.root || replyRef.parent, parent: replyRef.parent },
    };
    const facets = buildBlueskyUrlFacets(body);
    if (facets.length) record.facets = facets;
    const res = await bskyXrpc('com.atproto.repo.createRecord', {
        method: 'POST',
        body: { repo: s.did, collection: 'app.bsky.feed.post', record },
    });
    return { uri: res.uri, cid: res.cid, url: postUrlFromAtUri(res.uri, s.handle) };
}

// ---------------------------------------------------------------------------
// Instagram adapter
// ---------------------------------------------------------------------------

let igContext = null; // { base, token, loginType, igId, pageId, username, selfIds:Set }

function currentIgToken(state) {
    const cfg = instagramConfig();
    if (!cfg.token) return '';
    const fp = fingerprint(cfg.token);
    if (state?.igToken?.sourceEnvFingerprint === fp && state.igToken.token) {
        rememberSecret(state.igToken.token);
        return state.igToken.token;
    }
    return cfg.token;
}

/** Long-lived Instagram-login (IG...) tokens: refresh when >15 days old. Mutates state; caller persists. */
async function maybeRefreshIgToken(state) {
    const cfg = instagramConfig();
    if (!cfg.token || !cfg.token.startsWith('IG')) return { refreshed: false, reason: 'not_ig_token' };
    const fp = fingerprint(cfg.token);
    if (!state.igToken || state.igToken.sourceEnvFingerprint !== fp) {
        state.igToken = { token: cfg.token, sourceEnvFingerprint: fp, refreshedAt: null, lastAttemptAt: null };
    }
    const t = state.igToken;
    const refreshedMs = t.refreshedAt ? Date.parse(t.refreshedAt) : 0;
    const lastAttemptMs = t.lastAttemptAt ? Date.parse(t.lastAttemptAt) : 0;
    if (refreshedMs && Date.now() - refreshedMs < IG_TOKEN_REFRESH_DAYS * DAY_MS) return { refreshed: false, reason: 'fresh' };
    if (lastAttemptMs && Date.now() - lastAttemptMs < IG_REFRESH_RETRY_MS) return { refreshed: false, reason: 'recent_attempt' };
    t.lastAttemptAt = new Date().toISOString();
    try {
        const res = await httpJson(withQuery('https://graph.instagram.com/refresh_access_token', { grant_type: 'ig_refresh_token', access_token: t.token }), {
            label: 'Instagram refresh_access_token',
        });
        if (!res.access_token) throw new Error('No access_token in refresh response.');
        rememberSecret(res.access_token);
        t.token = res.access_token;
        t.refreshedAt = new Date().toISOString();
        t.expiresInSeconds = Number(res.expires_in) || null;
        igContext = null;
        console.log('[Social Responder] Instagram token refreshed.');
        return { refreshed: true };
    } catch (e) {
        console.warn('[Social Responder] Instagram token refresh failed (will retry in 24h):', errMsg(e));
        return { refreshed: false, reason: 'error', error: errMsg(e) };
    }
}

function igGet(ctx, pathPart, query = {}, label) {
    return httpJson(withQuery(`${ctx.base}${pathPart}`, { ...query, access_token: ctx.token }), { label: label || `Instagram GET ${pathPart.split('?')[0]}` });
}

function igPost(ctx, pathPart, body, label) {
    return httpJson(withQuery(`${ctx.base}${pathPart}`, { access_token: ctx.token }), { method: 'POST', body, label: label || `Instagram POST ${pathPart}` });
}

async function igEnsureContext(state) {
    const cfg = instagramConfig();
    const token = currentIgToken(state);
    if (!token) throw new Error('Instagram not configured (INSTAGRAM_843FC_ACCESS_TOKEN).');
    if (igContext && igContext.sourceToken === token) return igContext;
    rememberSecret(token);

    const loginType = cfg.loginType === 'facebook' || cfg.loginType === 'instagram' ? cfg.loginType : token.startsWith('IG') ? 'instagram' : 'facebook';
    if (loginType === 'instagram') {
        const ctx = { base: GRAPH_IG, token, sourceToken: token, loginType };
        const me = await igGet(ctx, '/me', { fields: 'id,user_id,username' }, 'Instagram /me');
        ctx.igId = String(cfg.userId || me.user_id || me.id || '');
        ctx.pageId = '';
        ctx.username = me.username || '';
        ctx.selfIds = new Set([ctx.igId, String(me.id || ''), String(me.user_id || '')].filter(Boolean));
        igContext = ctx;
        return ctx;
    }

    // Facebook-login (EAA...) token: resolve Page + linked IG business account (+ Page token).
    const userCtx = { base: GRAPH_FB, token, sourceToken: token, loginType };
    let page = null;
    try {
        const accounts = await igGet(userCtx, '/me/accounts', { fields: 'id,name,access_token,instagram_business_account{id,username}' }, 'Facebook /me/accounts');
        const pages = Array.isArray(accounts.data) ? accounts.data : [];
        page = (cfg.pageId && pages.find((p) => String(p.id) === cfg.pageId)) || pages.find((p) => p.instagram_business_account?.id) || null;
    } catch {
        page = null; // probably already a Page token
    }
    if (!page) {
        const me = await igGet(userCtx, '/me', { fields: 'id,name,instagram_business_account{id,username}' }, 'Facebook /me');
        page = { id: me.id, name: me.name, access_token: token, instagram_business_account: me.instagram_business_account };
    }
    const pageToken = page.access_token || token;
    rememberSecret(pageToken);
    const ig = page.instagram_business_account || {};
    const ctx = {
        base: GRAPH_FB,
        token: pageToken,
        sourceToken: token,
        loginType,
        igId: String(cfg.userId || ig.id || ''),
        pageId: String(cfg.pageId || page.id || ''),
        username: ig.username || '',
        pageName: page.name || '',
    };
    if (!ctx.igId) throw new Error('No instagram_business_account linked to the Facebook Page.');
    if (!ctx.username) {
        try {
            ctx.username = (await igGet(ctx, `/${ctx.igId}`, { fields: 'username' })).username || '';
        } catch {
            /* optional */
        }
    }
    ctx.selfIds = new Set([ctx.igId, ctx.pageId].filter(Boolean));
    igContext = ctx;
    return ctx;
}

function igIsSelf(ctx, from) {
    if (!from) return false;
    if (from.id && ctx.selfIds.has(String(from.id))) return true;
    return Boolean(ctx.username && from.username && from.username.toLowerCase() === ctx.username.toLowerCase());
}

const IG_CONVO_FIELDS = 'id,updated_time,participants,messages.limit(6){id,created_time,from,to,message}';

async function igFetchConversations(ctx) {
    const query = { platform: 'instagram', fields: IG_CONVO_FIELDS };
    if (ctx.loginType === 'instagram') {
        try {
            const res = await igGet(ctx, `/${ctx.igId}/conversations`, { ...query, user_id: ctx.igId }, 'Instagram conversations');
            if (Array.isArray(res.data) && res.data.length) return res.data;
        } catch {
            /* fall back to /me/conversations */
        }
        const res = await igGet(ctx, '/me/conversations', query, 'Instagram /me/conversations');
        return Array.isArray(res.data) ? res.data : [];
    }
    const res = await igGet(ctx, `/${ctx.pageId || ctx.igId}/conversations`, query, 'Instagram conversations');
    return Array.isArray(res.data) ? res.data : [];
}

function igWindowInfo(lastInboundIso) {
    const t = Date.parse(lastInboundIso || '');
    if (!Number.isFinite(t)) return { ageHours: null, windowExpired: true, windowExpiresAt: null };
    const ageHours = (Date.now() - t) / 3_600_000;
    return { ageHours: Number(ageHours.toFixed(2)), windowExpired: ageHours > IG_WINDOW_AUTO_SEND_HOURS, windowExpiresAt: new Date(t + DAY_MS).toISOString() };
}

async function fetchInstagramDmItems(state) {
    const ctx = await igEnsureContext(state);
    const convos = await igFetchConversations(ctx);
    const items = [];
    for (const c of convos) {
        const msgs = (c.messages?.data || []).slice().sort((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time));
        if (!msgs.length || igIsSelf(ctx, msgs[0].from)) continue;
        const inbound = [];
        for (const m of msgs) {
            if (igIsSelf(ctx, m.from)) break;
            if (m.message && String(m.message).trim()) inbound.push(m);
        }
        if (!inbound.length) continue;
        const newest = inbound[0];
        const win = igWindowInfo(newest.created_time);
        items.push({
            source: 'instagram_dm',
            platform: 'instagram',
            channelType: 'dm',
            keys: inbound.map((m) => `ig_dm:${c.id}:${m.id}`),
            keyTimes: inbound.map((m) => m.created_time),
            sentAt: newest.created_time,
            senderId: String(newest.from?.id || ''),
            senderHandle: newest.from?.username || '',
            senderName: newest.from?.name || newest.from?.username || '',
            inboundText: inbound.slice().reverse().map((m) => String(m.message).trim()).join('\n'),
            context: { thread: 'Instagram direct message' },
            target: { conversationId: c.id, recipientId: String(newest.from?.id || ''), lastInboundAt: newest.created_time, ...win },
        });
    }
    return items;
}

async function fetchInstagramCommentItems(state) {
    const ctx = await igEnsureContext(state);
    const res = await igGet(ctx, `/${ctx.igId}/media`, {
        limit: instagramConfig().mediaLimit,
        fields: 'id,caption,permalink,timestamp,comments.limit(30){id,text,timestamp,username,from,replies{id,text,username,from}}',
    }, 'Instagram media');
    const items = [];
    for (const media of res.data || []) {
        for (const c of media.comments?.data || []) {
            const from = c.from || { username: c.username };
            if (igIsSelf(ctx, from) || (ctx.username && c.username && c.username.toLowerCase() === ctx.username.toLowerCase())) continue;
            const replies = c.replies?.data || [];
            if (replies.some((r) => igIsSelf(ctx, r.from || { username: r.username }))) continue;
            if (!String(c.text || '').trim()) continue;
            items.push({
                source: 'instagram_comments',
                platform: 'instagram',
                channelType: 'comment',
                keys: [`ig_comment:${c.id}`],
                keyTimes: [c.timestamp],
                sentAt: c.timestamp,
                senderId: String(from.id || ''),
                senderHandle: c.username || from.username || '',
                senderName: c.username || from.username || '',
                inboundText: String(c.text).trim(),
                context: { postCaption: String(media.caption || '').slice(0, 600), permalink: media.permalink || '', mediaId: media.id },
                target: { commentId: c.id, mediaId: media.id, permalink: media.permalink || '' },
            });
        }
    }
    return items;
}

async function sendInstagramDm(target, text, state) {
    const ctx = await igEnsureContext(state);
    if (!target?.recipientId) throw new Error('Missing Instagram recipient id.');
    const win = igWindowInfo(target.lastInboundAt);
    if (win.ageHours === null || win.ageHours >= 24) throw new Error('Instagram 24h messaging window has closed — reply manually in the Instagram app.');
    const body = { recipient: { id: target.recipientId }, message: { text: truncateGraphemes(text, IG_DM_MAX_GRAPHEMES) } };
    const res = await igPost(ctx, `/${ctx.loginType === 'instagram' ? ctx.igId : ctx.pageId || ctx.igId}/messages`, body, 'Instagram send message');
    return { messageId: res.message_id || res.id || null, recipientId: target.recipientId };
}

async function sendInstagramCommentReply(target, text, state) {
    const ctx = await igEnsureContext(state);
    if (!target?.commentId) throw new Error('Missing Instagram comment id.');
    const res = await igPost(ctx, `/${target.commentId}/replies`, { message: truncateGraphemes(text, IG_COMMENT_MAX_GRAPHEMES) }, 'Instagram comment reply');
    return { replyId: res.id || null, commentId: target.commentId };
}

// ---------------------------------------------------------------------------
// Classifier / drafter
// ---------------------------------------------------------------------------

function readFaq() {
    try {
        return fs.readFileSync(FAQ_PATH, 'utf8');
    } catch {
        return '843 FC (https://843fc.org) — Charleston, SC youth soccer & mentorship nonprofit. Contact justin@843fc.org.';
    }
}

function channelLabel(item) {
    const platform = item.platform === 'bluesky' ? 'Bluesky' : 'IG';
    const kind = item.channelType === 'dm' ? 'DM' : item.channelType === 'comment' ? 'Comment' : item.channelType === 'reply' ? 'Reply' : item.channelType === 'quote' ? 'Quote' : 'Mention';
    return `${platform} ${kind}`;
}

function parseJsonLoose(text) {
    const s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try {
        return JSON.parse(s.slice(a, b + 1));
    } catch {
        return null;
    }
}

/**
 * Classify + draft a reply. Returns { action, confidence, reason, category, replyText, sanitized }.
 * Throws if Gemini is unavailable (caller leaves the item unprocessed to retry next poll).
 */
async function classifyAndDraftSocialReply(item) {
    const { callGeminiWithRetry } = require('./gemini-helper');
    const limit = item.platform === 'bluesky' && item.channelType !== 'dm' ? BSKY_POST_MAX_GRAPHEMES : 600;
    const basePrompt = `You triage and draft replies for the 843 FC social accounts. Follow the FAQ & voice guide exactly.

=== 843 FC FAQ & VOICE GUIDE ===
${readFaq()}
=== END GUIDE ===

Inbound ${channelLabel(item)} from ${item.senderName ? `${item.senderName} ` : ''}${item.senderHandle ? `(@${item.senderHandle})` : ''}:
"""${String(item.inboundText).slice(0, 3000)}"""
${item.context?.inReplyToText ? `\nThey were replying to our post:\n"""${item.context.inReplyToText.slice(0, 800)}"""\n` : ''}${item.context?.postCaption ? `\nComment is on our post with caption:\n"""${item.context.postCaption}"""\n` : ''}
Rules:
- action "ignore" for spam, bots, unrelated promotions, or reactions that need no reply.
- action "tier1_auto" ONLY for routine FAQs answered explicitly in the guide, or simple thank-yous.
- action "tier2_approval" for everything else (parents/players specifics, tryouts, practices, coaching/volunteering, donors/businesses/partnerships, press, complaints, uncertainty).
- replyText: 1–3 short, warm, plain sentences (max ${limit} characters), no hashtags, no AI clichés. Never invent times, addresses, dates or prices. Never use the words sponsor, sponsors, sponsored, sponsorship, sponsorships, backline (say "community support" or "player scholarships"). For "ignore", replyText may be "".

Return ONLY JSON: {"action":"ignore|tier1_auto|tier2_approval","confidence":0.0-1.0,"reason":"short","category":"short_snake_case","replyText":"..."}`;

    let parsed = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        const prompt = attempt === 0 ? basePrompt : `${basePrompt}\n\nYour previous draft used a banned word. Rewrite replyText without sponsor/sponsors/sponsored/sponsorship/sponsorships/backline.`;
        const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.2, responseMimeType: 'application/json' } }, 2);
        if (!res) throw new Error('Gemini unavailable.');
        parsed = parseJsonLoose(res.text);
        if (!parsed) throw new Error('Gemini returned unparseable JSON.');
        if (!hasBannedTerms(parsed.replyText)) break;
    }

    const actions = ['ignore', 'tier1_auto', 'tier2_approval'];
    const out = {
        action: actions.includes(parsed.action) ? parsed.action : 'tier2_approval',
        confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
        reason: String(parsed.reason || '').slice(0, 300),
        category: String(parsed.category || 'uncategorized').slice(0, 60),
        replyText: String(parsed.replyText || '').trim(),
        sanitized: false,
    };
    if (hasBannedTerms(out.replyText)) {
        out.replyText = sanitizeBannedTerms(out.replyText);
        out.sanitized = true;
        if (hasBannedTerms(out.replyText)) out.replyText = '';
        if (out.action === 'tier1_auto') {
            out.action = 'tier2_approval';
            out.reason = `${out.reason} (draft contained banned terms — sanitized, needs approval)`.trim();
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Staging (agent_jobs + Trello) and sending
// ---------------------------------------------------------------------------

function senderKeyFor(item) {
    return `${item.platform}:${item.senderId || item.senderHandle || 'unknown'}`;
}

function buildSocialReplyMarkdown(p) {
    const who = [p.senderName, p.senderHandle ? `@${p.senderHandle}` : ''].filter(Boolean).join(' · ');
    const lines = [`**${p.platformLabel || p.platform} ${p.typeLabel || p.channelType}** from ${who || '(unknown)'}`];
    if (p.context?.postUrl) lines.push(`**Post:** ${p.context.postUrl}`);
    if (p.context?.permalink) lines.push(`**Post:** ${p.context.permalink}`);
    if (p.windowExpired) lines.push('⛔ Instagram 24h messaging window has (nearly) closed.');
    lines.push('', '**Inbound (verbatim):**', `> ${String(p.inboundText || '').replace(/\n/g, '\n> ')}`, '', '---', '', '**Drafted reply:**', String(p.replyText || '(empty — comment on the card to draft one)'));
    return lines.join('\n');
}

function buildPayload(item, classification) {
    const typeLabel = item.channelType === 'dm' ? 'DM' : item.channelType === 'comment' ? 'Comment' : 'Mention';
    return {
        isSocialReply: true,
        platform: item.platform,
        platformLabel: item.platform === 'bluesky' ? 'Bluesky' : 'Instagram',
        channelType: item.channelType,
        typeLabel,
        source: item.source,
        processedKeys: item.keys,
        senderKey: senderKeyFor(item),
        senderId: item.senderId,
        senderHandle: item.senderHandle,
        senderName: item.senderName,
        inboundText: item.inboundText,
        inboundAt: item.sentAt || null,
        context: item.context || {},
        target: item.target || {},
        windowExpired: item.platform === 'instagram' && item.channelType === 'dm' ? Boolean(item.target?.windowExpired) : undefined,
        windowExpiresAt: item.platform === 'instagram' && item.channelType === 'dm' ? item.target?.windowExpiresAt || null : undefined,
        replyText: classification.replyText || '',
        classification: {
            action: classification.action,
            confidence: classification.confidence,
            reason: classification.reason,
            category: classification.category,
            sanitized: classification.sanitized,
        },
        escalationReason: classification.escalationReason || '',
    };
}

async function stageForApproval(item, classification) {
    const { supabase } = require('./supabase');
    if (!supabase) throw new Error('Supabase not configured — cannot stage social reply.');
    const payload = buildPayload(item, classification);
    const nowIso = new Date().toISOString();
    const handle = item.senderHandle ? `@${item.senderHandle}` : item.senderName || 'someone';
    const preview = String(item.inboundText || '').replace(/\s+/g, ' ').slice(0, 60);
    const id = crypto.randomUUID();
    const { error } = await supabase.from('agent_jobs').insert([
        {
            id,
            agent_role: 'content',
            job_type: 'social_reply',
            title: `843 FC ${channelLabel(item)} from ${handle}: "${preview}${item.inboundText.length > 60 ? '…' : ''}"`,
            prompt: item.inboundText,
            status: 'needs_approval',
            output_markdown: buildSocialReplyMarkdown(payload),
            output_payload: payload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(`agent_jobs insert failed: ${error.message}`);
    return id;
}

/** Send a reply described by an output_payload (used for Tier-1 auto-sends and approved Tier-2 jobs). */
async function sendApprovedSocialReply(payload) {
    const text = String(payload?.replyText || '').trim();
    if (!text) throw new Error('replyText is empty.');
    if (hasBannedTerms(text)) throw new Error('replyText contains banned 843 FC terms (sponsor*/backline).');
    const state = loadState();
    const target = payload.target || {};
    let sentResult;
    if (payload.platform === 'bluesky') {
        sentResult = payload.channelType === 'dm' ? await sendBlueskyDm(target, text) : await sendBlueskyPostReply(target, text);
    } else if (payload.platform === 'instagram') {
        sentResult = payload.channelType === 'dm' ? await sendInstagramDm(target, text, state) : await sendInstagramCommentReply(target, text, state);
    } else {
        throw new Error(`Unknown social platform "${payload?.platform}".`);
    }
    return {
        ok: true,
        platform: payload.platform,
        channelType: payload.channelType,
        recipient: payload.senderHandle ? `@${payload.senderHandle}` : payload.senderId || '',
        sentResult,
    };
}

// ---------------------------------------------------------------------------
// Poll loop
// ---------------------------------------------------------------------------

let pollInFlight = null;

/**
 * Poll all configured sources once. Single-flight: concurrent callers get { skipped: 'in_flight' }.
 * @param {{ dryRun?: boolean, includeRecentHours?: number }} opts
 */
async function pollSocialResponder(opts = {}) {
    if (pollInFlight) return { skipped: 'in_flight' };
    pollInFlight = runPoll(opts).finally(() => {
        pollInFlight = null;
    });
    return pollInFlight;
}

async function runPoll({ dryRun = false, includeRecentHours = 0 } = {}) {
    const bsky = blueskyConfig();
    const ig = instagramConfig();
    const bskyOn = Boolean(bsky.handle && bsky.password);
    const igOn = Boolean(ig.token);
    if (!bskyOn && !igOn) return { skipped: 'not_configured' };

    const state = loadState();
    const processed = makeProcessedSet(state);
    const mode = autoReplyMode();
    const recentCutoff = includeRecentHours > 0 ? Date.now() - includeRecentHours * 3_600_000 : null;
    const summary = { dryRun, mode, sources: {}, autoSent: 0, staged: 0, ignored: 0, seeded: 0, errors: [], previews: [] };

    if (igOn && !dryRun) {
        await maybeRefreshIgToken(state);
        saveState(state); // persist refreshed token / attempt timestamp before any send reloads state
    }

    const fetchers = [];
    if (bskyOn) fetchers.push(['bluesky_dm', () => fetchBlueskyDmItems()], ['bluesky_notifications', () => fetchBlueskyNotificationItems()]);
    if (igOn) {
        if (!ig.commentsOnly) fetchers.push(['instagram_dm', () => fetchInstagramDmItems(state)]);
        fetchers.push(['instagram_comments', () => fetchInstagramCommentItems(state)]);
    }

    const toHandle = [];
    for (const [source, fetcher] of fetchers) {
        let items;
        try {
            items = await fetcher();
        } catch (e) {
            const msg = errMsg(e);
            summary.sources[source] = { ok: false, error: msg };
            summary.errors.push(`${source}: ${msg}`);
            continue;
        }
        const fresh = items.filter((it) => it.keys.some((k) => !processed.has(k)));
        summary.sources[source] = { ok: true, fetched: items.length, unprocessed: fresh.length };

        if (!state.bootstrapped[source]) {
            // First-boot flood guard: seed history; only items newer than includeRecentHours get handled.
            let seeded = 0;
            for (const it of fresh) {
                const t = Date.parse(it.sentAt || '');
                if (recentCutoff && Number.isFinite(t) && t >= recentCutoff) {
                    toHandle.push(it);
                    continue;
                }
                if (!dryRun) it.keys.forEach((k) => processed.add(k));
                seeded++;
            }
            if (!dryRun) state.bootstrapped[source] = new Date().toISOString();
            summary.sources[source].seeded = seeded;
            summary.seeded += seeded;
            continue;
        }
        toHandle.push(...fresh);
    }

    const stagedIds = [];
    for (const item of toHandle) {
        const keysToMark = item.keys.filter((k) => !processed.has(k));
        let c;
        try {
            c = await classifyAndDraftSocialReply(item);
        } catch (e) {
            summary.errors.push(`classify ${item.keys[0]}: ${errMsg(e)}`);
            continue; // leave unprocessed → retry next poll
        }

        const senderKey = senderKeyFor(item);
        let action = c.action;
        if (action === 'tier1_auto') {
            if (mode === 'approval_only') {
                action = 'tier2_approval';
                c.escalationReason = 'SOCIAL_AUTO_REPLY_MODE=approval_only';
            } else if (autoReplyCount(state, senderKey) >= MAX_AUTO_REPLIES_PER_SENDER_24H) {
                action = 'tier2_approval';
                c.escalationReason = `Already auto-replied ${MAX_AUTO_REPLIES_PER_SENDER_24H}× to this sender in 24h`;
            } else if (item.platform === 'instagram' && item.channelType === 'dm' && item.target?.windowExpired) {
                action = 'tier2_approval';
                c.escalationReason = 'Instagram 24h messaging window (nearly) expired';
            } else if (c.confidence < TIER1_MIN_CONFIDENCE) {
                action = 'tier2_approval';
                c.escalationReason = `Low confidence (${c.confidence})`;
            } else if (!c.replyText || hasBannedTerms(c.replyText)) {
                action = 'tier2_approval';
                c.escalationReason = 'Empty or policy-violating draft';
            }
        }
        c.action = action;

        const preview = { key: item.keys[0], channel: channelLabel(item), from: item.senderHandle ? `@${item.senderHandle}` : item.senderName, action, category: c.category, replyText: c.replyText, escalationReason: c.escalationReason || undefined };
        summary.previews.push(preview);
        if (dryRun) continue;

        if (action === 'ignore') {
            keysToMark.forEach((k) => processed.add(k));
            summary.ignored++;
            continue;
        }

        if (action === 'tier1_auto') {
            try {
                await sendApprovedSocialReply(buildPayload(item, c));
                keysToMark.forEach((k) => processed.add(k));
                (state.autoRepliesBySender[senderKey] = state.autoRepliesBySender[senderKey] || []).push(new Date().toISOString());
                summary.autoSent++;
                console.log(`[Social Responder] Auto-replied (${channelLabel(item)}) to ${preview.from}.`);
                saveState(state);
                continue;
            } catch (e) {
                c.action = 'tier2_approval';
                c.escalationReason = `Auto-send failed: ${errMsg(e)}`;
            }
        }

        try {
            const jobId = await stageForApproval(item, c);
            keysToMark.forEach((k) => processed.add(k));
            stagedIds.push(jobId);
            summary.staged++;
            saveState(state);
        } catch (e) {
            summary.errors.push(`stage ${item.keys[0]}: ${errMsg(e)}`);
        }
    }

    if (!dryRun) {
        state.lastPollAt = new Date().toISOString();
        saveState(state);
    }

    if (stagedIds.length && !dryRun) {
        try {
            const { syncNeedsApprovalToTrello } = require('./trello-sync');
            await syncNeedsApprovalToTrello();
        } catch (e) {
            console.warn('[Social Responder] Trello approval sync failed (cards will appear on next sync):', errMsg(e));
        }
    }

    if (summary.autoSent || summary.staged || summary.seeded || summary.errors.length) {
        console.log(`[Social Responder] ${dryRun ? 'DRY-RUN ' : ''}Poll: auto-sent ${summary.autoSent}, staged ${summary.staged}, ignored ${summary.ignored}, ${dryRun ? 'would seed' : 'seeded'} ${summary.seeded}${summary.errors.length ? `, errors: ${summary.errors.join(' | ')}` : ''}`);
    }
    return summary;
}

// ---------------------------------------------------------------------------
// Auth verification (no secrets in output)
// ---------------------------------------------------------------------------

async function verifySocialAuth() {
    const out = { mode: autoReplyMode(), bluesky: { configured: false }, instagram: { configured: false } };
    const state = loadState();
    out.state = { path: STATE_PATH, bootstrapped: state.bootstrapped, processedIds: state.processedIds.length, lastPollAt: state.lastPollAt };

    const bsky = blueskyConfig();
    if (bsky.handle && bsky.password) {
        out.bluesky = { configured: true, handle: bsky.handle, service: bsky.service };
        try {
            bskySession = null;
            const s = await bskyCreateSession();
            Object.assign(out.bluesky, { ok: true, did: s.did, resolvedHandle: s.handle, pds: s.pds });
            try {
                await bskyXrpc('app.bsky.notification.listNotifications', { query: { limit: 1 } });
                out.bluesky.notificationsOk = true;
            } catch (e) {
                out.bluesky.notificationsOk = false;
                out.bluesky.notificationsError = errMsg(e);
            }
            try {
                await bskyXrpc('chat.bsky.convo.listConvos', { query: { limit: 1 } });
                out.bluesky.dmOk = true;
            } catch (e) {
                out.bluesky.dmOk = false;
                out.bluesky.dmError = errMsg(e);
                out.bluesky.dmScopeMissing = isBskyDmScopeError(e);
            }
        } catch (e) {
            out.bluesky.ok = false;
            out.bluesky.error = errMsg(e);
        }
    }

    const ig = instagramConfig();
    if (ig.token) {
        out.instagram = { configured: true, tokenKind: ig.token.startsWith('IG') ? 'instagram_login (IG…)' : ig.token.startsWith('EAA') ? 'facebook_page (EAA…)' : 'unknown' };
        if (state.igToken?.refreshedAt && state.igToken.sourceEnvFingerprint === fingerprint(ig.token)) out.instagram.tokenRefreshedAt = state.igToken.refreshedAt;
        try {
            igContext = null;
            const ctx = await igEnsureContext(state);
            Object.assign(out.instagram, { ok: true, loginType: ctx.loginType, username: ctx.username, igId: ctx.igId, pageId: ctx.pageId || undefined, apiBase: ctx.base });
            if (ig.commentsOnly) {
                out.instagram.dmSkipped = true;
            } else {
                try {
                    const convos = await igFetchConversations(ctx);
                    out.instagram.dmOk = true;
                    out.instagram.conversations = convos.length;
                } catch (e) {
                    out.instagram.dmOk = false;
                    out.instagram.dmError = errMsg(e);
                }
            }
            try {
                const media = await igGet(ctx, `/${ctx.igId}/media`, { limit: 1, fields: 'id,comments.limit(1){id}' });
                out.instagram.commentsOk = true;
                out.instagram.recentMedia = (media.data || []).length;
            } catch (e) {
                out.instagram.commentsOk = false;
                out.instagram.commentsError = errMsg(e);
            }
        } catch (e) {
            out.instagram.ok = false;
            out.instagram.error = errMsg(e);
        }
    }
    return out;
}

module.exports = {
    pollSocialResponder,
    sendApprovedSocialReply,
    verifySocialAuth,
    buildBlueskyUrlFacets,
    BANNED_TERMS_RE,
    // helpers (trello-sync / agent-worker / tests)
    classifyAndDraftSocialReply,
    sanitizeBannedTerms,
    hasBannedTerms,
    truncateGraphemes,
    graphemeLength,
    buildSocialReplyMarkdown,
    redact,
    STATE_PATH,
};
