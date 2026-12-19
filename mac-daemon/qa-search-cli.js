'use strict';

/**
 * Strictly READ-ONLY context search helper for Trello "@ai" card Q&A.
 *
 * Used by headless Claude Code (via CLI) and by trello-qa.js's Gemini fallback (programmatic).
 * Never sends, writes, updates, or deletes anything — Slack search, Gmail list/get, Supabase select only.
 *
 * CLI:
 *   node qa-search-cli.js --slack "<query>" [--limit=6]
 *   node qa-search-cli.js --gmail "<query>" [--limit=6]
 *   node qa-search-cli.js --tasks "<query>" [--limit=8]
 *   node qa-search-cli.js --jobs  "<query>" [--limit=6]
 * Prints JSON to stdout.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const SEARCH_TIMEOUT_MS = 12_000;
const TEXT_CAP = 600;

function clip(value, max = TEXT_CAP) {
    const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

function withTimeout(promise, label, ms = SEARCH_TIMEOUT_MS) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

function formatEt(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    try {
        return `${new Date(n).toLocaleString('en-US', {
            timeZone: 'America/New_York',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
        })} ET`;
    } catch {
        return '';
    }
}

/** PostgREST or() filter values: strip characters that would break the filter grammar. */
function sanitizeIlike(query) {
    return String(query || '')
        .replace(/[,()*%\\"']/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
}

function loadSupabase() {
    // supabase.js logs its init status to stdout; keep CLI output pure JSON.
    const origLog = console.log;
    console.log = () => {};
    try {
        return require('./supabase').supabase;
    } finally {
        console.log = origLog;
    }
}

// ---------------------------------------------------------------------------
// Slack (search.messages + huddle files) — read-only
// ---------------------------------------------------------------------------
async function searchSlackReadOnly(query, limit = 6) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: 'empty query', results: [] };
    if (!process.env.SLACK_USER_TOKEN) return { ok: false, error: 'SLACK_USER_TOKEN not configured', results: [] };
    const { WebClient } = require('@slack/web-api');
    const client = new WebClient(process.env.SLACK_USER_TOKEN, { timeout: SEARCH_TIMEOUT_MS, retryConfig: { retries: 0 } });
    const results = [];
    const errors = [];

    await withTimeout(
        (async () => {
            try {
                const res = await client.search.messages({ query: q, sort: 'timestamp', sort_dir: 'desc', count: Math.max(1, Math.min(Number(limit) || 6, 20)) });
                for (const m of res.messages?.matches || []) {
                    results.push({
                        type: 'message',
                        channel: m.channel?.is_im ? 'Direct Message' : `#${m.channel?.name || 'unknown'}`,
                        from: m.username ? `@${m.username}` : m.user || 'unknown',
                        dateEt: formatEt(parseFloat(m.ts) * 1000),
                        permalink: m.permalink || '',
                        text: clip(m.text),
                    });
                }
            } catch (e) {
                errors.push(`messages: ${e.data?.error || e.message}`);
            }
            try {
                const res = await client.search.files({ query: `${q} huddle`, count: 3 });
                for (const f of res.files?.matches || []) {
                    results.push({
                        type: 'huddle_file',
                        channel: `Huddle: ${f.title || f.name || 'untitled'}`,
                        from: f.username ? `@${f.username}` : f.user || 'unknown',
                        dateEt: formatEt(Number(f.timestamp || f.created) * 1000),
                        permalink: f.permalink || '',
                        text: clip(f.preview || f.plain_text || f.title || ''),
                    });
                }
            } catch (e) {
                errors.push(`files: ${e.data?.error || e.message}`);
            }
        })(),
        'Slack search'
    ).catch((e) => errors.push(e.message));

    return { ok: results.length > 0 || errors.length === 0, query: q, results, ...(errors.length ? { errors } : {}) };
}

// ---------------------------------------------------------------------------
// Gmail (users.messages.list + get) across all connected read accounts — read-only
// ---------------------------------------------------------------------------
async function searchGmailReadOnly(query, limit = 6) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, error: 'empty query', results: [] };
    // Same lightweight per-API import google.js uses (avoids loading every googleapis service).
    const { gmail: getGmailClient } = require('googleapis/build/src/apis/gmail');
    const { getAllGoogleAuths, extractEmailBodyExcerpt } = require('./google');
    const results = [];
    const errors = [];

    await withTimeout(
        (async () => {
            const auths = await getAllGoogleAuths();
            await Promise.all(
                auths.map(async (authObj) => {
                    try {
                        const gmail = getGmailClient({ version: 'v1', auth: authObj.client });
                        const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: Math.max(1, Math.min(Number(limit) || 6, 5)) });
                        for (const msg of list.data.messages || []) {
                            const full = await gmail.users.messages.get({ userId: 'me', id: msg.id, format: 'full' });
                            const headers = full.data.payload?.headers || [];
                            const h = (name) => headers.find((x) => String(x.name).toLowerCase() === name.toLowerCase())?.value || '';
                            results.push({
                                account: authObj.account,
                                from: h('From'),
                                to: h('To'),
                                cc: h('Cc'),
                                subject: h('Subject'),
                                date: h('Date'),
                                dateEt: formatEt(Number(full.data.internalDate)),
                                internalDate: Number(full.data.internalDate) || 0,
                                excerpt: extractEmailBodyExcerpt(full.data.payload || {}, TEXT_CAP) || clip(full.data.snippet),
                            });
                        }
                    } catch (e) {
                        errors.push(`${authObj.account}: ${e.message || e}`);
                    }
                })
            );
        })(),
        'Gmail search'
    ).catch((e) => errors.push(e.message));

    results.sort((a, b) => b.internalDate - a.internalDate);
    const trimmed = results.slice(0, Math.max(1, Number(limit) || 6)).map(({ internalDate, ...rest }) => rest);
    return { ok: trimmed.length > 0 || errors.length === 0, query: q, results: trimmed, ...(errors.length ? { errors } : {}) };
}

// ---------------------------------------------------------------------------
// Supabase public.tasks — read-only select
// ---------------------------------------------------------------------------
async function searchSupabaseTasksReadOnly(query, limit = 8) {
    const q = sanitizeIlike(query);
    if (!q) return { ok: false, error: 'empty query', results: [] };
    const sb = loadSupabase();
    if (!sb) return { ok: false, error: 'Supabase not configured', results: [] };
    try {
        const { data, error } = await withTimeout(
            sb
                .from('tasks')
                .select('id, title, description, status, list_name, source, due_date, created_at, updated_at')
                .or(`title.ilike.%${q}%,description.ilike.%${q}%`)
                .order('created_at', { ascending: false })
                .limit(Math.max(1, Math.min(Number(limit) || 8, 25))),
            'Supabase tasks search'
        );
        if (error) return { ok: false, error: error.message, results: [] };
        return {
            ok: true,
            query: q,
            results: (data || []).map((t) => ({ ...t, description: clip(t.description, 1200), createdEt: formatEt(Date.parse(t.created_at)) })),
        };
    } catch (e) {
        return { ok: false, error: e.message || String(e), results: [] };
    }
}

// ---------------------------------------------------------------------------
// Supabase public.agent_jobs — read-only select
// ---------------------------------------------------------------------------
async function searchSupabaseJobsReadOnly(query, limit = 6) {
    const q = sanitizeIlike(query);
    if (!q) return { ok: false, error: 'empty query', results: [] };
    const sb = loadSupabase();
    if (!sb) return { ok: false, error: 'Supabase not configured', results: [] };
    try {
        const { data, error } = await withTimeout(
            sb
                .from('agent_jobs')
                .select('id, job_type, status, title, created_at, prompt, output_markdown, output_payload')
                .or(`title.ilike.%${q}%,prompt.ilike.%${q}%,output_markdown.ilike.%${q}%`)
                .order('created_at', { ascending: false })
                .limit(Math.max(1, Math.min(Number(limit) || 6, 20))),
            'Supabase jobs search'
        );
        if (error) return { ok: false, error: error.message, results: [] };
        return {
            ok: true,
            query: q,
            results: (data || []).map((j) => ({
                id: j.id,
                job_type: j.job_type,
                status: j.status,
                title: j.title,
                created_at: j.created_at,
                createdEt: formatEt(Date.parse(j.created_at)),
                prompt: clip(j.prompt),
                output_markdown: clip(j.output_markdown),
                output_payload_summary: summarizePayload(j.output_payload),
            })),
        };
    } catch (e) {
        return { ok: false, error: e.message || String(e), results: [] };
    }
}

const SECRETISH_KEY_RE = /(token|secret|password|api[_-]?key|auth|cookie|credential|session)/i;

/** Compact, secret-free view of output_payload: scalar fields only (clipped), keys that look sensitive dropped. */
function summarizePayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
        if (SECRETISH_KEY_RE.test(k)) continue;
        if (v == null) continue;
        if (typeof v === 'string') out[k] = clip(v, 300);
        else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
        else if (Array.isArray(v)) out[k] = `[${v.length} item(s)]`;
        else out[k] = '{…}';
        if (Object.keys(out).length >= 25) break;
    }
    return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
    const out = { mode: null, query: '', limit: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const lim = /^--limit=(\d+)$/.exec(a);
        if (lim) {
            out.limit = Number(lim[1]);
            continue;
        }
        if (a === '--limit' && argv[i + 1]) {
            out.limit = Number(argv[++i]);
            continue;
        }
        const m = /^--(slack|gmail|tasks|jobs)(?:=(.*))?$/.exec(a);
        if (m) {
            out.mode = m[1];
            out.query = m[2] !== undefined ? m[2] : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '';
        }
    }
    return out;
}

async function runCli() {
    const { mode, query, limit } = parseArgs(process.argv.slice(2));
    const handlers = {
        slack: (q) => searchSlackReadOnly(q, limit || 6),
        gmail: (q) => searchGmailReadOnly(q, limit || 6),
        tasks: (q) => searchSupabaseTasksReadOnly(q, limit || 8),
        jobs: (q) => searchSupabaseJobsReadOnly(q, limit || 6),
    };
    if (!mode || !handlers[mode] || !String(query).trim()) {
        process.stdout.write(
            JSON.stringify({ ok: false, error: 'usage: node qa-search-cli.js --slack|--gmail|--tasks|--jobs "<query>" [--limit=N]' }, null, 2) + '\n'
        );
        return;
    }
    let out;
    try {
        out = await withTimeout(handlers[mode](query), `${mode} search`, SEARCH_TIMEOUT_MS + 2_000);
    } catch (e) {
        out = { ok: false, error: e.message || String(e), results: [] };
    }
    process.stdout.write(JSON.stringify({ source: mode, ...out }, null, 2) + '\n');
}

if (require.main === module) {
    // Hard stop so lingering Supabase/HTTP sockets can never hang the CLI.
    const hardStop = setTimeout(() => process.exit(0), SEARCH_TIMEOUT_MS + 5_000);
    hardStop.unref();
    runCli()
        .catch((e) => process.stdout.write(JSON.stringify({ ok: false, error: e.message || String(e) }) + '\n'))
        // stdout to a pipe is async on macOS: exit only after it has flushed.
        .finally(() => process.stdout.write('', () => process.exit(0)));
}

module.exports = {
    searchSlackReadOnly,
    searchGmailReadOnly,
    searchSupabaseTasksReadOnly,
    searchSupabaseJobsReadOnly,
};
