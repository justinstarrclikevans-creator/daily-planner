// 843fc.org blog publishing (Hostinger PocketBase) + incremental RobinReach social scheduling.
//
// Callers load dotenv first (require('dotenv').config({ path: path.join(__dirname, '.env') })).
// Nothing in this module runs on its own: agent-worker only calls the publish/schedule functions
// after Justin approves a 'needs_approval' job with one tap.

const fs = require('fs');
const path = require('path');

const PB_BASE = (process.env.HOSTINGER_843FC_PB_URL || 'https://843fc.org/hcgi/platform').replace(/\/+$/, '');
const ROBINREACH_BASE = (process.env.ROBINREACH_API_BASE || 'https://robinreach.com/api/v1').replace(/\/+$/, '');
const STATE_FILE = path.join(__dirname, 'state.json');
const CROWDED_DONATE_URL = 'https://collect.crowded.me/collection/fca232f1-d698-4305-b7ef-6071e341870d';

const DEFAULT_COVER = 'https://images.hostinger.com/afae5c73-3afe-4b1f-80de-7040a43f1bd2.png';
const DEFAULT_BLOG_URL = 'https://843fc.org/blog';
const TZ = 'America/New_York';
const SLOT_TIMES_ET = ['09:30', '17:30'];
const MAX_STORED_SLOTS = 200;
const MIN_LEAD_MINUTES = 30; // never schedule a post closer than this to "now"
const FETCH_TIMEOUT_MS = 20_000;

// ce-noslop / 843FC policy: no sponsor language, no Backline.
const BANNED_TERMS_RE = /\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/i;

function isHostinger843fcConfigured() {
    return Boolean(
        (process.env.HOSTINGER_843FC_TOKEN || '').trim() ||
            ((process.env.HOSTINGER_843FC_EMAIL || '').trim() && (process.env.HOSTINGER_843FC_PASSWORD || '').trim())
    );
}

function isRobinReachConfigured() {
    return Boolean((process.env.ROBINREACH_API_KEY || '').trim());
}

function append843fcConversionFooter(contentHtml) {
    const html = String(contentHtml || '');
    if (html.includes('843fc.org/support') || html.includes('collect.crowded.me')) return html;
    return `${html}
<hr>
<p><strong>Back a Lowcountry Player:</strong> 843 FC is raising <em>$50,000 for the Future</em> to fund dues-free U12–U15 player scholarships, cleats, kits, and SYNAPSE mental training. <a href="${CROWDED_DONATE_URL}">Support a player scholarship</a>, <a href="https://843fc.org/support">explore ways to give</a>, or <a href="https://843fc.org/about#subscribe">subscribe to the 843 FC Journal</a>.</p>`;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
async function fetchJson(url, { method = 'GET', headers = {}, body } = {}) {
    const res = await fetch(url, {
        method,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const raw = await res.text();
    let data = null;
    try {
        data = raw ? JSON.parse(raw) : null;
    } catch {
        data = null;
    }
    return { res, data, raw };
}

function describeHttpError(res, data, raw) {
    const msg = data?.message || data?.error || (typeof raw === 'string' ? raw.slice(0, 200) : '');
    return `HTTP ${res.status}${msg ? `: ${msg}` : ''}`;
}

// ---------------------------------------------------------------------------
// Hostinger (PocketBase) blog publishing
// ---------------------------------------------------------------------------
async function authenticatePocketBase() {
    const staticToken = (process.env.HOSTINGER_843FC_TOKEN || '').trim();
    if (staticToken) return { ok: true, token: staticToken };

    const email = (process.env.HOSTINGER_843FC_EMAIL || '').trim();
    const password = (process.env.HOSTINGER_843FC_PASSWORD || '').trim();
    if (!email || !password) {
        return {
            ok: false,
            needsCredentials: true,
            error: 'Missing HOSTINGER_843FC_TOKEN or HOSTINGER_843FC_EMAIL/PASSWORD in mac-daemon/.env',
        };
    }

    const endpoints = [
        `${PB_BASE}/api/collections/_superusers/auth-with-password`,
        `${PB_BASE}/api/collections/users/auth-with-password`,
        `${PB_BASE}/api/admins/auth-with-password`,
    ];
    const errors = [];
    for (const url of endpoints) {
        try {
            const { res, data, raw } = await fetchJson(url, { method: 'POST', body: { identity: email, password } });
            if (res.ok && data?.token) return { ok: true, token: data.token };
            errors.push(`${url.replace(PB_BASE, '')} → ${describeHttpError(res, data, raw)}`);
        } catch (err) {
            errors.push(`${url.replace(PB_BASE, '')} → ${err?.message || err}`);
        }
    }
    return { ok: false, error: `PocketBase auth failed (${errors.join('; ')})` };
}

/** PocketBase filter string literal: escape backslashes and single quotes. */
function pbFilterLiteral(value) {
    return `'${String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function toPocketBaseDate(date = new Date()) {
    return new Date(date).toISOString().replace('T', ' ');
}

async function publishToHostinger843fc({
    title,
    slug,
    tag = '843 FC',
    excerpt = '',
    contentHtml,
    cover = '',
    status = 'published',
    publishedIso,
} = {}) {
    if (!String(title || '').trim() || !String(slug || '').trim() || !String(contentHtml || '').trim()) {
        return { ok: false, error: 'publishToHostinger843fc requires title, slug, and contentHtml.' };
    }
    const auth = await authenticatePocketBase();
    if (!auth.ok) return auth;
    const headers = { Authorization: auth.token };

    try {
        const filter = encodeURIComponent(`(slug=${pbFilterLiteral(slug)})`);
        const lookup = await fetchJson(`${PB_BASE}/api/collections/posts/records?filter=${filter}&perPage=1`, { headers });
        if (!lookup.res.ok) {
            return { ok: false, error: `Slug lookup failed (${describeHttpError(lookup.res, lookup.data, lookup.raw)})` };
        }
        const existing = Array.isArray(lookup.data?.items) ? lookup.data.items[0] : null;

        const record = {
            title,
            slug,
            tag,
            excerpt,
            content: append843fcConversionFooter(contentHtml),
            cover: cover || DEFAULT_COVER,
            status,
            published: publishedIso || toPocketBaseDate(),
        };

        const { res, data, raw } = existing
            ? await fetchJson(`${PB_BASE}/api/collections/posts/records/${encodeURIComponent(existing.id)}`, {
                  method: 'PATCH',
                  headers,
                  body: record,
              })
            : await fetchJson(`${PB_BASE}/api/collections/posts/records`, { method: 'POST', headers, body: record });
        if (!res.ok || !data?.id) {
            return { ok: false, error: `${existing ? 'Update' : 'Create'} failed (${describeHttpError(res, data, raw)})` };
        }
        const finalSlug = data.slug || slug;
        return { ok: true, recordId: data.id, slug: finalSlug, url: `https://843fc.org/blog/${finalSlug}`, updated: Boolean(existing) };
    } catch (err) {
        return { ok: false, error: `Hostinger publish error: ${err?.message || err}` };
    }
}

// ---------------------------------------------------------------------------
// state.json (safe read-before-write; only touches robinReachScheduledSlots)
// ---------------------------------------------------------------------------
function readState() {
    try {
        if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
    } catch {
        /* fall through */
    }
    return null; // null = unreadable; callers must not overwrite
}

function readStoredSlots() {
    const state = readState() || {};
    const now = Date.now();
    return (Array.isArray(state.robinReachScheduledSlots) ? state.robinReachScheduledSlots : [])
        .map((iso) => new Date(iso))
        .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() > now);
}

function appendScheduledSlots(isoList) {
    if (!isoList.length) return;
    const onDisk = readState();
    if (onDisk === null && fs.existsSync(STATE_FILE)) {
        console.warn('[Publishing] state.json unreadable — not recording RobinReach slots to avoid clobbering it.');
        return;
    }
    const state = onDisk || {};
    const existing = Array.isArray(state.robinReachScheduledSlots) ? state.robinReachScheduledSlots : [];
    const merged = [...new Set([...existing, ...isoList])].filter((iso) => !Number.isNaN(new Date(iso).getTime()));
    merged.sort();
    state.robinReachScheduledSlots = merged.slice(-MAX_STORED_SLOTS);
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// America/New_York slot math
// ---------------------------------------------------------------------------
const etFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

function etParts(date) {
    const parts = Object.fromEntries(etFormatter.formatToParts(date).map((p) => [p.type, p.value]));
    return { year: +parts.year, month: +parts.month, day: +parts.day, hour: +parts.hour, minute: +parts.minute };
}

/** UTC Date for a wall-clock time in America/New_York (DST-aware). */
function etWallTimeToDate(year, month, day, hour, minute) {
    const guess = Date.UTC(year, month - 1, day, hour, minute);
    let ts = guess;
    for (let i = 0; i < 2; i++) {
        const p = etParts(new Date(ts));
        const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
        ts += guess - asUtc;
    }
    return new Date(ts);
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatPublishTimeEt(date) {
    const p = etParts(date);
    return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * Next `count` posting slots at 09:30 / 17:30 ET, alternating time-of-day, with at least
 * `minSpacingHours` between ANY two slots (including future slots already in state.json).
 */
function computeIncrementalSlots({ count, startAt = new Date(), minSpacingHours = 20 } = {}) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!n) return [];
    const spacingMs = Math.max(0, Number(minSpacingHours) || 0) * 3600_000;
    const earliest = new Date(startAt).getTime() + MIN_LEAD_MINUTES * 60_000;
    const taken = readStoredSlots().map((d) => d.getTime());

    // Alternate relative to the most recent stored slot so back-to-back batches keep alternating.
    const lastStored = taken.length ? Math.max(...taken) : null;
    let lastTimeOfDay = lastStored ? formatPublishTimeEt(new Date(lastStored)).slice(11) : null;

    const out = [];
    const start = etParts(new Date(earliest));
    // Walk ET calendar days from the start date (noon UTC anchor avoids DST edge cases).
    let dayCursor = Date.UTC(start.year, start.month - 1, start.day, 12);
    for (let guard = 0; out.length < n && guard < 3660; guard++, dayCursor += 86_400_000) {
        const d = new Date(dayCursor);
        for (const hhmm of SLOT_TIMES_ET) {
            if (out.length >= n) break;
            if (lastTimeOfDay === hhmm) continue; // alternate 09:30 ↔ 17:30
            const [h, m] = hhmm.split(':').map(Number);
            const slot = etWallTimeToDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, m);
            const t = slot.getTime();
            if (t < earliest) continue;
            if (taken.some((other) => Math.abs(other - t) < spacingMs)) continue;
            taken.push(t);
            out.push({ iso: slot.toISOString(), publishTimeEt: formatPublishTimeEt(slot) });
            lastTimeOfDay = hhmm;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// RobinReach scheduling
// ---------------------------------------------------------------------------
async function scheduleIncrementalRobinReach({ posts = [], blogUrl = '' } = {}) {
    if (!isRobinReachConfigured()) {
        return { ok: false, needsCredentials: true, error: 'Missing ROBINREACH_API_KEY in mac-daemon/.env' };
    }
    const usable = (Array.isArray(posts) ? posts : []).filter((p) => p && String(p.content || '').trim());
    if (!usable.length) {
        return { ok: false, scheduledCount: 0, scheduledSlots: [], results: [], error: 'No RobinReach posts to schedule.' };
    }

    const slots = computeIncrementalSlots({ count: usable.length });
    const link = blogUrl || DEFAULT_BLOG_URL;
    const results = [];
    const scheduledSlots = [];
    const errors = [];

    for (let i = 0; i < usable.length; i++) {
        const post = usable[i];
        const slot = slots[i];
        if (!slot) {
            errors.push(`No free slot for post ${i + 1}`);
            results.push({ index: i, ok: false, error: 'No free slot' });
            continue;
        }
        const finalContent = String(post.content).split('{{BLOG_URL}}').join(link);
        const body = {
            content: finalContent,
            publish_time: slot.publishTimeEt,
            status: 'scheduled',
            all_profiles: true,
            ...(Array.isArray(post.mediaUrls) && post.mediaUrls.length ? { media_urls: post.mediaUrls } : {}),
        };
        try {
            const { res, data, raw } = await fetchJson(`${ROBINREACH_BASE}/posts`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${process.env.ROBINREACH_API_KEY.trim()}` },
                body,
            });
            if (!res.ok) {
                const err = describeHttpError(res, data, raw);
                errors.push(`Post ${i + 1}: ${err}`);
                results.push({ index: i, ok: false, slot, error: err });
                continue;
            }
            scheduledSlots.push(slot);
            results.push({ index: i, ok: true, slot, postId: data?.id || data?.data?.id || null, slotLabel: post.slotLabel || '' });
        } catch (err) {
            errors.push(`Post ${i + 1}: ${err?.message || err}`);
            results.push({ index: i, ok: false, slot, error: String(err?.message || err) });
        }
    }

    appendScheduledSlots(scheduledSlots.map((s) => s.iso));
    const scheduledCount = scheduledSlots.length;
    return { ok: scheduledCount > 0, scheduledCount, scheduledSlots, results, error: errors.join('; ') };
}

// ---------------------------------------------------------------------------
// Drafting (Gemini) — zero-slop blog post + 3 spaced social shares
// ---------------------------------------------------------------------------
function slugify(input, max = 80) {
    return (
        String(input || '')
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[̀-ͯ]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, max)
            .replace(/-+$/g, '') || `post-${Date.now()}`
    );
}

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/** Minimal Markdown → HTML for paragraphs, ##/### headings, lists, bold/italic, blockquotes. */
function markdownToHtml(md) {
    const inline = (t) =>
        escapeHtml(t)
            .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
            .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>');
    const out = [];
    let list = null;
    const closeList = () => {
        if (list) out.push(`</${list}>`);
        list = null;
    };
    for (const block of String(md || '').split(/\n{2,}/)) {
        const lines = block.split('\n').filter((l) => l.trim());
        if (!lines.length) continue;
        if (lines.every((l) => /^\s*[-*]\s+/.test(l)) || lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
            const tag = /^\s*\d/.test(lines[0]) ? 'ol' : 'ul';
            if (list !== tag) {
                closeList();
                out.push(`<${tag}>`);
                list = tag;
            }
            for (const l of lines) out.push(`<li>${inline(l.replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''))}</li>`);
            continue;
        }
        closeList();
        const h = lines[0].match(/^(#{2,4})\s+(.*)$/);
        if (h && lines.length === 1) {
            out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
        } else if (lines.every((l) => /^>\s?/.test(l))) {
            out.push(`<blockquote><p>${lines.map((l) => inline(l.replace(/^>\s?/, ''))).join('<br>')}</p></blockquote>`);
        } else {
            out.push(`<p>${lines.map(inline).join('<br>')}</p>`);
        }
    }
    closeList();
    return out.join('\n');
}

function htmlToText(html) {
    return String(html || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function findPolicyViolations(draft) {
    const haystack = [
        draft?.title,
        draft?.excerpt,
        draft?.contentMarkdown,
        ...(Array.isArray(draft?.robinReachPosts) ? draft.robinReachPosts.map((p) => p?.content) : []),
    ].join('\n');
    const hits = haystack.match(new RegExp(BANNED_TERMS_RE.source, 'gi')) || [];
    return [...new Set(hits.map((h) => h.toLowerCase()))];
}

function buildDraftPrompt({ title, brief, verbatimStory, tag, feedback, violations, vaultContext = '' }) {
    const story = String(verbatimStory || '').trim();
    const reference = String(vaultContext || '').trim();
    return `You are writing a blog post for the 843 FC Journal (843fc.org/blog). 843 FC is a Lowcountry (Charleston, SC) youth soccer club for U12–U15 players. Justin Evans runs it; he also built SYNAPSE (a CBT-based mental training framework).

Working title: ${title || '(propose one)'}
Tag: ${tag}
Brief / assignment:
${brief || '(none — build from the story below)'}
${story ? `\nJUSTIN'S VERBATIM STORY (spoken, already spell-checked). Weave his exact words into the post as direct quotes. Do NOT paraphrase, trim, or "clean up" any sentence you quote:\n"""\n${story}\n"""\n` : ''}${feedback ? `\nREVISION FEEDBACK FROM JUSTIN (apply it):\n${feedback}\n` : ''}${violations?.length ? `\nYour previous draft used banned words (${violations.join(', ')}). Remove every one of them.\n` : ''}${reference ? `\nOPTIONAL REFERENCE NOTES from Justin's private Remio Vault (background only — use a detail ONLY if it directly supports the brief; never quote them as his words, and never reveal names of players/minors, staff, clients, or any private Turn90 details):\n"""\n${reference}\n"""\n` : ''}
WRITING RULES (ce-noslop — non-negotiable):
- 800–1100 words. Plain, direct prose. Short paragraphs. Write like a coach talking to parents, not a marketer.
- Concrete mechanisms: name the drill, the cue, the minute of the match, the number, the habit. Every claim must be something a parent or player could act on this week.
- No AI fluff or clichés: no "in today's fast-paced world", "game-changer", "unlock", "elevate", "journey", "dive in", "delve", "it's not just X, it's Y", "at the end of the day", "tapestry", "navigate", rhetorical-question openers, or summary paragraphs that restate the post.
- NEVER use the words "sponsor", "sponsors", "sponsored", or "sponsorship", and never propose corporate sponsors. When money comes up, use "player scholarships", "dues-free roster spots", "foundation grants", or "community backers".
- Never mention Backline.
- Do not add a donation/support footer; one is appended automatically.
- Use ## subheadings (2–4 of them). No H1.

ALSO write exactly 3 RobinReach social shares to post on separate days (Day 0, Day +2, Day +5). Each: 2–5 short lines, one concrete hook from the post, no hashtags spam (max 2), no emojis spam (max 1), and end with the literal placeholder {{BLOG_URL}}.

Return ONLY raw JSON:
{
  "title": "final headline (specific, no clickbait)",
  "excerpt": "1–2 sentence meta description, max 200 chars",
  "contentMarkdown": "the full post in Markdown",
  "robinReachPosts": [
    { "slotLabel": "Day 0 — Hook + Article Link", "content": "... {{BLOG_URL}}" },
    { "slotLabel": "Day +2 — ...", "content": "... {{BLOG_URL}}" },
    { "slotLabel": "Day +5 — ...", "content": "... {{BLOG_URL}}" }
  ]
}`;
}

function normalizeDraft(parsed, { title, tag }) {
    const contentMarkdown = String(parsed?.contentMarkdown || parsed?.content || '').trim();
    const finalTitle = String(parsed?.title || title || '').trim() || 'Untitled 843 FC Journal Post';
    const contentHtml = markdownToHtml(contentMarkdown);
    const excerpt = String(parsed?.excerpt || '').trim() || htmlToText(contentHtml).slice(0, 200);
    const robinReachPosts = (Array.isArray(parsed?.robinReachPosts) ? parsed.robinReachPosts : [])
        .filter((p) => p && String(p.content || '').trim())
        .slice(0, 3)
        .map((p, i) => {
            let content = String(p.content).trim();
            if (!content.includes('{{BLOG_URL}}')) content = `${content}\n\n{{BLOG_URL}}`;
            return { slotLabel: String(p.slotLabel || `Share ${i + 1}`).trim(), content };
        });
    return {
        title: finalTitle,
        slug: slugify(finalTitle),
        tag,
        excerpt: excerpt.slice(0, 300),
        cover: DEFAULT_COVER,
        contentHtml,
        contentMarkdown,
        robinReachPosts,
    };
}

async function draftBlogPostFromBrief({
    title,
    brief,
    verbatimStory = '',
    tag = '843 FC',
    feedback = '',
    generateTextWithGemini,
    parseJsonFromGemini,
} = {}) {
    if (typeof generateTextWithGemini !== 'function' || typeof parseJsonFromGemini !== 'function') {
        throw new Error('draftBlogPostFromBrief requires generateTextWithGemini and parseJsonFromGemini.');
    }
    // Best-effort reference context from the local Remio Vault (never blocks drafting).
    let vaultContext = '';
    try {
        const { searchVault } = require('./remio-vault');
        const hits = searchVault(String(brief || title || ''), { limit: 4 });
        vaultContext = hits
            .slice(0, 4)
            .map((h, i) => `[${i + 1}] ${h.title}${h.heading ? ` — ${h.heading}` : ''}\n${String(h.content || '').slice(0, 900)}`)
            .join('\n\n');
    } catch (e) {
        vaultContext = '';
    }
    let violations = [];
    let draft = null;
    // One retry if the draft slips banned terms (sponsor*/Backline) or comes back unparseable.
    for (let attempt = 0; attempt < 2; attempt++) {
        const text = await generateTextWithGemini(
            buildDraftPrompt({ title, brief, verbatimStory, tag, feedback, violations, vaultContext }),
            { temperature: 0.35 }
        );
        const parsed = parseJsonFromGemini(text);
        if (!parsed || !String(parsed.contentMarkdown || parsed.content || '').trim()) {
            if (attempt === 1) throw new Error('Gemini did not return a parseable blog post draft.');
            continue;
        }
        draft = normalizeDraft(parsed, { title, tag });
        violations = findPolicyViolations(draft);
        if (!violations.length) break;
    }
    if (violations.length) draft.policyWarnings = violations;
    return draft;
}

module.exports = {
    PB_BASE,
    ROBINREACH_BASE,
    STATE_FILE,
    CROWDED_DONATE_URL,
    isHostinger843fcConfigured,
    isRobinReachConfigured,
    append843fcConversionFooter,
    authenticatePocketBase,
    publishToHostinger843fc,
    computeIncrementalSlots,
    scheduleIncrementalRobinReach,
    draftBlogPostFromBrief,
    findPolicyViolations,
    markdownToHtml,
    slugify,
};
