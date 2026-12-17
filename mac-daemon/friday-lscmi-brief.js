'use strict';

// Weekly LS/CMI & Center Director Scoring Feedback Report — Friday mornings.
// Read-only: queries Turn90's first_shift schema + reads scoring markdown (local data dir or Turn90 Supabase Storage).
// Never writes to Turn90, never messages staff. Output is delivered only via the agent_jobs brief pipeline (#justin-hq).

const fs = require('fs');
const path = require('path');
const { queryTurn90, isPostgresEnabled } = require('./turn90-db');

const TURN90_FIRST_SHIFT_DIR = '/Users/justinevans/Desktop/Turn90/apps/first-shift';
const TURN90_DATA_DIR = path.join(TURN90_FIRST_SHIFT_DIR, 'data');
const TURN90_ENV_PATH = path.join(TURN90_FIRST_SHIFT_DIR, '.env');
const STORAGE_BUCKET = 'first-shift-files';
const STORAGE_TIMEOUT_MS = 20000;
const PENDING_LOOKBACK_DAYS = 7;

const FILE_SUFFIXES = [
    '_draft_scoring_form.md',
    '_final_scoring_form.md',
    '_final_case_brief.md',
    '_participant_case_plan.md',
    '_transcript.txt',
];
const FILE_KIND = {
    '_draft_scoring_form.md': 'draft',
    '_final_scoring_form.md': 'final',
    '_final_case_brief.md': 'brief',
    '_participant_case_plan.md': 'plan',
    '_transcript.txt': 'transcript',
};
// SQL regex matching any of the LS/CMI artifact suffixes.
const SUFFIX_SQL_RE = '(_draft_scoring_form\\.md|_final_scoring_form\\.md|_final_case_brief\\.md|_participant_case_plan\\.md|_transcript\\.txt)$';

const DOMAINS = ['CH', 'EE', 'FM', 'LR', 'CO', 'ADP', 'PA', 'AP'];
const DOMAIN_RE_ALT = DOMAINS.join('|');
const RISK_LEVELS = ['Very Low', 'Low', 'Medium', 'High', 'Very High'];

const CENTER_DIRECTORS = {
    Charleston: 'TB',
    Columbia: 'Terrance',
    Spartanburg: 'Matt',
    'Reentry Navigation': 'Kat',
    'Prison Program': 'Daisy / Rafiq',
};

const HISTORY_CATEGORIES = new Set(['lscmi_phase2', 'lscmi_case_brief_update', 'action_plan_adjustment']);

// ---------------------------------------------------------------------------------------------
// Date helpers (America/New_York)
// ---------------------------------------------------------------------------------------------

function easternIso(date) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
}

function easternLabel(date, withYear = true) {
    return new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric',
        ...(withYear ? { year: 'numeric' } : {}),
    }).format(date);
}

function toDate(v) {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

// ---------------------------------------------------------------------------------------------
// Client ID / name / center parsing
// ---------------------------------------------------------------------------------------------

/** `data/Stephen_Odom_Spartanburg_final_scoring_form.md` -> { clientId, kind }. */
function parseStoragePath(storagePath) {
    const base = String(storagePath || '').replace(/^data\//, '').split('/').pop();
    for (const suffix of FILE_SUFFIXES) {
        if (base.endsWith(suffix)) return { clientId: base.slice(0, -suffix.length), kind: FILE_KIND[suffix], filename: base };
    }
    return null;
}

const CENTER_TOKEN_PATTERNS = [
    { re: /_Reentry_Navigation$/i, center: 'Reentry Navigation' },
    { re: /_Prison_Program$/i, center: 'Prison Program' },
    { re: /_Charleston$/i, center: 'Charleston' },
    { re: /_Columbia$/i, center: 'Columbia' },
    { re: /_Spartanburg$/i, center: 'Spartanburg' },
    { re: /_reentry$/i, center: 'Reentry Navigation' },
    { re: /_prison$/i, center: 'Prison Program' },
];

function canonicalCenter(text) {
    const s = String(text || '');
    if (/reentry|navigation/i.test(s)) return 'Reentry Navigation';
    if (/prison|incarcerat|correctional/i.test(s)) return 'Prison Program';
    if (/charleston/i.test(s)) return 'Charleston';
    if (/columbia/i.test(s)) return 'Columbia';
    if (/spartanburg/i.test(s)) return 'Spartanburg';
    return null;
}

/** `Nathaniel_Outin_Jr_Columbia` -> { name: 'Nathaniel Outin Jr', slug: 'Nathaniel_Outin_Jr', center: 'Columbia' }. */
function parseClientId(clientId, markdown = '') {
    let slug = String(clientId || '');
    let center = null;
    for (const { re, center: c } of CENTER_TOKEN_PATTERNS) {
        if (re.test(slug)) {
            slug = slug.replace(re, '');
            center = c;
            break;
        }
    }
    const headerMatch = String(markdown || '').match(/\*\*Center Location:\*\*\s*([^\n]+)/i);
    if (!center && headerMatch) center = canonicalCenter(headerMatch[1]);
    const nameMatch = String(markdown || '').match(/\*\*Participant Name:\*\*\s*([^(\n|]+)/i);
    const name = slug.replace(/_+/g, ' ').trim() || (nameMatch ? nameMatch[1].trim() : clientId);
    return { name, slug, center: center || 'Unknown Center' };
}

function directorFor(center) {
    return CENTER_DIRECTORS[center] || 'Center Director';
}

function normalizeKey(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// ---------------------------------------------------------------------------------------------
// Scoring markdown parser
// ---------------------------------------------------------------------------------------------

function riskLevelFromText(text) {
    const s = String(text || '');
    const m = s.match(/\b(Very\s+Low|Very\s+High|Low|Medium|High)\b/i);
    if (!m) return null;
    const norm = m[1].replace(/\s+/g, ' ').toLowerCase();
    return RISK_LEVELS.find((l) => l.toLowerCase() === norm) || null;
}

/** LS/CMI Section 1 score bands. */
function riskLevelFromTotal(total) {
    if (!Number.isFinite(total)) return null;
    if (total <= 4) return 'Very Low';
    if (total <= 10) return 'Low';
    if (total <= 19) return 'Medium';
    if (total <= 29) return 'High';
    return 'Very High';
}

function lastMatchPerDomain(lines, matcher) {
    const out = {};
    for (const line of lines) {
        const hit = matcher(line);
        if (hit && DOMAINS.includes(hit.code) && Number.isFinite(hit.score)) out[hit.code] = hit.score;
    }
    return out;
}

/** Domain code found in a label like `**CH (Criminal History)**`, `1.1 Criminal History (CH)`, or `CH`. */
function domainCodeFromLabel(label) {
    const s = String(label || '').replace(/\*/g, '').trim();
    const paren = s.match(new RegExp(`\\((${DOMAIN_RE_ALT})\\b[^)]*\\)`));
    if (paren) return paren[1];
    const lead = s.match(new RegExp(`^(?:\\d\\.\\d\\s+)?(${DOMAIN_RE_ALT})\\b`));
    return lead ? lead[1] : null;
}

/** Parse Section 1 items per domain: { CH: { 1: { answer: 'Yes', rationale } }, ... }. */
function parseDomainItems(lines) {
    const items = {};
    let current = null;
    const headerRe = new RegExp(`^#{2,4}\\s*1\\.\\d\\b.*\\((${DOMAIN_RE_ALT})\\)`);
    for (const line of lines) {
        const h = line.match(headerRe);
        if (h) {
            current = h[1];
            items[current] = items[current] || {};
            continue;
        }
        if (/^#{1,4}\s/.test(line)) {
            current = null;
            continue;
        }
        if (!current) continue;
        const m = line.match(/^\s*(\d{1,2})\.\s+(.*)\*\*(Yes|No)\*\*\s*(?:\((.*)\))?\s*$/);
        if (m) items[current][m[1]] = { answer: m[3], rationale: (m[4] || '').trim() };
    }
    return items;
}

/**
 * Parse Central Eight domain scores, total, and risk level from an LS/CMI scoring markdown.
 * Priority: pipe tables (Section 7 / summary) > summary bullet lists > per-domain "**CH Score:** N" lines.
 */
function parseScoringMarkdown(md) {
    const text = String(md || '');
    const lines = text.split(/\r?\n/);

    const tableScores = lastMatchPerDomain(lines, (line) => {
        const m = line.match(/^\s*\|([^|]+)\|\s*\**\s*(\d{1,2})\s*\**\s*\|/);
        if (!m) return null;
        return { code: domainCodeFromLabel(m[1]), score: parseInt(m[2], 10) };
    });
    const listScores = lastMatchPerDomain(lines, (line) => {
        const m = line.match(/^\s*[-*]\s*\*\*([^*]+?)\*\*\s*:?\s*\**\s*(\d{1,2})\b/);
        if (!m || /score/i.test(m[1])) return null;
        return { code: domainCodeFromLabel(m[1].replace(/:\s*$/, '')), score: parseInt(m[2], 10) };
    });
    const scoreLineScores = lastMatchPerDomain(lines, (line) => {
        const m = line.match(new RegExp(`(?:^|[^A-Za-z])(${DOMAIN_RE_ALT})\\s+(?:Subcomponent\\s+)?Score[*\\s:]*(\\d{1,2})\\b`));
        return m ? { code: m[1], score: parseInt(m[2], 10) } : null;
    });

    const scores = {};
    for (const code of DOMAINS) {
        if (code in tableScores) scores[code] = tableScores[code];
        else if (code in listScores) scores[code] = listScores[code];
        else if (code in scoreLineScores) scores[code] = scoreLineScores[code];
    }

    // Total: last explicit mention wins (Section 6/7 live near the end of the form).
    let total = null;
    let tableTotalLevel = null;
    const totalRe = /Total(?:\s+Section\s+1)?(?:\s+LS\/CMI)?(?:\s+Raw)?\s+Score\b[^0-9\n]{0,20}?(\d{1,2})\b/gi;
    for (const m of text.matchAll(totalRe)) total = parseInt(m[1], 10);
    for (const line of lines) {
        const m = line.match(/^\s*\|\s*\**\s*Total[^|]*\|\s*\**\s*(\d{1,2})\s*\**\s*\|([^|]*)\|/i);
        if (m) {
            total = parseInt(m[1], 10);
            tableTotalLevel = riskLevelFromText(m[2]) || tableTotalLevel;
        }
    }
    const domainSum = DOMAINS.every((c) => c in scores) ? DOMAINS.reduce((a, c) => a + scores[c], 0) : null;
    if (total == null && domainSum != null) total = domainSum;

    // Risk level: explicit final level (only when an override is marked or it agrees with the score band — AI drafts
    // sometimes carry a stale 6.4 line) > Section 7 total row > score-based line > derived from total.
    let riskLevel = null;
    const finalLevelMatch = text.match(/Final(?:\s+LS\/CMI)?\s+Risk\/Need\s+Level:?\**\s*:?\s*\**\s*([A-Za-z ]{3,12})/i);
    const finalLevel = finalLevelMatch ? riskLevelFromText(finalLevelMatch[1]) : null;
    const overrideApplied = /Override[^\n]*?:\**\s*\**\s*Yes\b/i.test(text);
    if (finalLevel && (overrideApplied || finalLevel === riskLevelFromTotal(total))) riskLevel = finalLevel;
    if (!riskLevel) riskLevel = tableTotalLevel;
    if (!riskLevel) {
        const sb = text.match(/Score-Based\s+(?:Risk\/Need|Risk)\s+Level[^:\n]*:\**\s*(?:Total[^\n|]*\|)?\s*\**\s*([A-Za-z ]{3,12})/i);
        if (sb) riskLevel = riskLevelFromText(sb[1]);
    }
    if (!riskLevel) riskLevel = riskLevelFromTotal(total);

    return { scores, total, riskLevel, domainSum, items: parseDomainItems(lines) };
}

function clipText(s, n) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

/**
 * Compare AI draft vs final scoring.
 * Returns { totalLine, domainLine, changes: [{ code, from, to, itemFlips: [...] }] }.
 */
function diffScores(draft, final) {
    const f = final || {};
    const d = draft || null;
    const finalTotal = f.total;
    const finalLevel = f.riskLevel || riskLevelFromTotal(finalTotal);
    let totalLine;
    if (!d || d.total == null) {
        totalLine = `Total ${finalTotal ?? '?'} (${finalLevel || 'level n/a'})`;
    } else if (d.total === finalTotal && (d.riskLevel || null) === (finalLevel || null)) {
        totalLine = `Total ${finalTotal} (${finalLevel || 'level n/a'}, unchanged)`;
    } else {
        const draftLevel = d.riskLevel || riskLevelFromTotal(d.total);
        const levelPart = draftLevel && finalLevel && draftLevel !== finalLevel ? `${draftLevel} → ${finalLevel}` : finalLevel || 'level n/a';
        totalLine = `Total ${d.total} → ${finalTotal ?? '?'} (${levelPart})`;
    }

    const changes = [];
    if (d) {
        for (const code of DOMAINS) {
            const from = d.scores?.[code];
            const to = f.scores?.[code];
            if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) continue;
            const itemFlips = [];
            const dItems = d.items?.[code] || {};
            const fItems = f.items?.[code] || {};
            for (const num of Object.keys(fItems).sort((a, b) => Number(a) - Number(b))) {
                const before = dItems[num]?.answer;
                const after = fItems[num]?.answer;
                if (before && after && before !== after) {
                    itemFlips.push({ item: Number(num), from: before, to: after, rationale: fItems[num].rationale || '' });
                }
            }
            changes.push({ code, from, to, itemFlips });
        }
    }

    let domainLine;
    if (!d) {
        domainLine = 'AI draft not available for comparison';
    } else if (!changes.length) {
        domainLine = 'No domain score changes from AI draft';
    } else {
        domainLine = changes
            .map((c) => {
                const flips = c.itemFlips.slice(0, 2).map((fl) => {
                    const why = clipText(fl.rationale.replace(/^[+−-]?\d+\s*(?:risk\s*)?pts?;?\s*/i, ''), 90);
                    return `#${fl.item} ${fl.from}→${fl.to}${why ? `: ${why}` : ''}`;
                });
                const more = c.itemFlips.length > 2 ? `; +${c.itemFlips.length - 2} more` : '';
                return `${c.code} ${c.from}→${c.to}${flips.length ? ` (${flips.join('; ')}${more})` : ''}`;
            })
            .join(', ');
    }
    return { totalLine, domainLine, changes };
}

// ---------------------------------------------------------------------------------------------
// File content loading: local Turn90 data dir (iCloud-safe) -> Turn90 Supabase Storage
// ---------------------------------------------------------------------------------------------

function parseEnvFile(filePath) {
    const out = {};
    try {
        const st = fs.statSync(filePath);
        if (!(st.blocks > 0 || st.size === 0)) return out; // iCloud-evicted: never block
        for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
            if (!m) continue;
            let val = m[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
            out[m[1]] = val;
        }
    } catch {
        /* missing .env is fine */
    }
    return out;
}

let turn90StorageClient; // undefined = not attempted, null = unavailable
function getTurn90StorageClient() {
    if (turn90StorageClient !== undefined) return turn90StorageClient;
    turn90StorageClient = null;
    try {
        // Separate from mac-daemon's own SUPABASE_URL (ToDo App project) — never touch process.env here.
        let url = process.env.TURN90_SUPABASE_URL;
        let key = process.env.TURN90_SUPABASE_SERVICE_ROLE_KEY;
        if (!url || !key) {
            const env = parseEnvFile(TURN90_ENV_PATH);
            url = url || env.SUPABASE_URL;
            key = key || env.SUPABASE_SERVICE_ROLE_KEY;
        }
        if (url && key) {
            const { createClient } = require('@supabase/supabase-js');
            turn90StorageClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
        }
    } catch (e) {
        console.warn('[LS/CMI Brief] Turn90 Storage client unavailable:', e.message || e);
    }
    return turn90StorageClient;
}

function readLocalIfMaterialized(filePath) {
    try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) return null;
        if (!(st.blocks > 0 || st.size === 0)) return null; // dataless iCloud placeholder
        return fs.readFileSync(filePath, 'utf8');
    } catch {
        return null;
    }
}

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

/** Read a Turn90 data file by storage path (`data/<file>`). Returns { content, source } or null. */
async function loadFileContent(storagePath) {
    const rel = String(storagePath || '').replace(/^data\//, '');
    const local = readLocalIfMaterialized(path.join(TURN90_DATA_DIR, rel));
    if (local != null) return { content: local, source: 'local' };
    const client = getTurn90StorageClient();
    if (!client) return null;
    try {
        const { data, error } = await withTimeout(
            client.storage.from(STORAGE_BUCKET).download(storagePath),
            STORAGE_TIMEOUT_MS,
            `Storage download ${storagePath}`
        );
        if (error) throw error;
        return { content: await data.text(), source: 'storage' };
    } catch (e) {
        console.warn(`[LS/CMI Brief] Could not download ${storagePath}:`, e.message || e);
        return null;
    }
}

// ---------------------------------------------------------------------------------------------
// Data gathering
// ---------------------------------------------------------------------------------------------

/** Postgres: storage_files rows for LS/CMI artifacts in the window, plus drafts for active clients. */
async function fetchStorageRows(days, pendingDays) {
    const lookback = Math.max(days, pendingDays);
    const windowRows = await queryTurn90(
        `SELECT storage_path, size_bytes, uploaded_at
           FROM first_shift.storage_files
          WHERE uploaded_at >= NOW() - ($1 || ' days')::interval
            AND storage_path ~ $2
          ORDER BY uploaded_at DESC`,
        [String(lookback), SUFFIX_SQL_RE]
    );
    const cutoff = Date.now() - days * 86400000;
    const activeIds = new Set();
    for (const r of windowRows) {
        const p = parseStoragePath(r.storage_path);
        if (p && toDate(r.uploaded_at)?.getTime() >= cutoff) activeIds.add(p.clientId);
    }
    // Drafts/finals for active clients regardless of upload date so draft→final comparisons always work.
    let extraRows = [];
    if (activeIds.size) {
        const paths = [];
        for (const id of activeIds) paths.push(`data/${id}_draft_scoring_form.md`, `data/${id}_final_scoring_form.md`);
        extraRows = await queryTurn90(
            `SELECT storage_path, size_bytes, uploaded_at FROM first_shift.storage_files WHERE storage_path = ANY($1::text[])`,
            [paths]
        );
    }
    const byPath = new Map();
    for (const r of [...windowRows, ...extraRows]) byPath.set(r.storage_path, r);
    return [...byPath.values()];
}

/** Fallback when Postgres is disabled: scan the local Turn90 data dir by mtime. */
function fetchLocalRows(lookbackDays) {
    const rows = [];
    const cutoff = Date.now() - lookbackDays * 86400000;
    let entries = [];
    try {
        entries = fs.readdirSync(TURN90_DATA_DIR);
    } catch {
        return rows;
    }
    for (const name of entries) {
        if (!FILE_SUFFIXES.some((s) => name.endsWith(s))) continue;
        try {
            const st = fs.statSync(path.join(TURN90_DATA_DIR, name));
            if (!st.isFile()) continue;
            const isScoring = /_(draft|final)_scoring_form\.md$/.test(name);
            if (st.mtimeMs >= cutoff || isScoring) rows.push({ storage_path: `data/${name}`, size_bytes: st.size, uploaded_at: st.mtime });
        } catch {
            /* skip */
        }
    }
    return rows;
}

async function fetchScoringReviews(cutoffIso) {
    try {
        return await queryTurn90(
            `SELECT * FROM first_shift.lscmi_scoring_reviews WHERE created_at >= $1 ORDER BY created_at DESC`,
            [cutoffIso]
        );
    } catch (e) {
        console.warn('[LS/CMI Brief] lscmi_scoring_reviews unavailable:', e.message || e);
        return null;
    }
}

async function fetchFeedbackLoops(cutoffIso) {
    try {
        // created_at is stored as text in this table; compare as timestamps defensively in JS too.
        const rows = await queryTurn90(
            `SELECT * FROM first_shift.action_plan_feedback_loops ORDER BY id DESC LIMIT 500`
        );
        const cutoff = new Date(cutoffIso).getTime();
        return rows.filter((r) => (toDate(r.created_at)?.getTime() || 0) >= cutoff);
    } catch (e) {
        console.warn('[LS/CMI Brief] action_plan_feedback_loops unavailable:', e.message || e);
        return null;
    }
}

/** Local participants/<slug>/history.json (+ history_log.json) LS/CMI events in the window. */
function readHistoryEvents(slug, cutoffMs) {
    const events = [];
    const dir = path.join(TURN90_DATA_DIR, 'participants', slug);
    for (const file of ['history.json', 'history_log.json']) {
        const raw = readLocalIfMaterialized(path.join(dir, file));
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.events) ? parsed.events : [];
            for (const ev of list) {
                if (!ev || !HISTORY_CATEGORIES.has(ev.category)) continue;
                const ts = toDate(ev.timestamp || ev.created_at)?.getTime() || 0;
                if (ts >= cutoffMs) events.push({ ...ev, _ts: ts });
            }
        } catch {
            /* malformed json — ignore */
        }
    }
    const seen = new Set();
    return events
        .filter((e) => {
            const k = e.id || `${e.category}:${e._ts}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        })
        .sort((a, b) => b._ts - a._ts);
}

function feedbackFromHistorySummary(summary) {
    const m = String(summary || '').match(/Feedback:\s*([\s\S]+)$/i);
    return (m ? m[1] : String(summary || '')).trim();
}

function reviewMatchesClient(row, clientId, name) {
    const keys = [row.client_id, row.clientId, row.participant_key, row.participant_slug, row.participant_name, row.participant]
        .filter(Boolean)
        .map(normalizeKey);
    const targets = [normalizeKey(clientId), normalizeKey(name), normalizeKey(name).replace(/jr$/, '')];
    return keys.some((k) => targets.includes(k) || targets.some((t) => t && k.startsWith(t)));
}

// ---------------------------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------------------------

async function generateFridayLscmiBrief({ days = 7, now = new Date() } = {}) {
    const windowDays = Math.max(1, Number(days) || 7);
    const nowDate = toDate(now) || new Date();
    const cutoffMs = nowDate.getTime() - windowDays * 86400000;
    const pendingCutoffMs = nowDate.getTime() - PENDING_LOOKBACK_DAYS * 86400000;
    const cutoffIso = new Date(cutoffMs).toISOString();
    const dateLabel = easternLabel(nowDate);
    const startLabel = easternLabel(new Date(cutoffMs), false);

    const sources = { postgres: false, storageRows: 0, reviewsTable: 'skipped', reviewRows: 0, feedbackLoopRows: 0, contentSources: {} };

    let rows = [];
    let reviews = null;
    let feedbackLoops = null;
    if (isPostgresEnabled()) {
        try {
            rows = await fetchStorageRows(windowDays, PENDING_LOOKBACK_DAYS);
            sources.postgres = true;
        } catch (e) {
            console.warn('[LS/CMI Brief] storage_files query failed, falling back to local data dir:', e.message || e);
        }
        if (sources.postgres) {
            reviews = await fetchScoringReviews(cutoffIso);
            sources.reviewsTable = reviews ? 'ok' : 'unavailable';
            sources.reviewRows = reviews ? reviews.length : 0;
            feedbackLoops = await fetchFeedbackLoops(cutoffIso);
            sources.feedbackLoopRows = feedbackLoops ? feedbackLoops.length : 0;
        }
    }
    if (!sources.postgres) rows = fetchLocalRows(Math.max(windowDays, PENDING_LOOKBACK_DAYS));
    sources.storageRows = rows.length;

    // Group artifacts per client.
    const clients = new Map();
    for (const r of rows) {
        const p = parseStoragePath(r.storage_path);
        if (!p) continue;
        const c = clients.get(p.clientId) || { clientId: p.clientId, files: {} };
        const uploadedAt = toDate(r.uploaded_at);
        const prev = c.files[p.kind];
        if (!prev || (uploadedAt && prev.uploadedAt && uploadedAt > prev.uploadedAt)) {
            c.files[p.kind] = { storagePath: r.storage_path, uploadedAt };
        }
        clients.set(p.clientId, c);
    }

    const finalized = [];
    const pending = [];

    for (const c of clients.values()) {
        const final = c.files.final;
        const draft = c.files.draft;
        const finalInWindow = final?.uploadedAt && final.uploadedAt.getTime() >= cutoffMs;
        const draftIsNewer = draft?.uploadedAt && (!final?.uploadedAt || draft.uploadedAt > final.uploadedAt);

        if (finalInWindow && !draftIsNewer) {
            const [finalFile, draftFile] = await Promise.all([
                loadFileContent(final.storagePath),
                draft ? loadFileContent(draft.storagePath) : Promise.resolve(null),
            ]);
            if (finalFile) sources.contentSources[finalFile.source] = (sources.contentSources[finalFile.source] || 0) + 1;
            if (draftFile) sources.contentSources[draftFile.source] = (sources.contentSources[draftFile.source] || 0) + 1;
            const meta = parseClientId(c.clientId, finalFile?.content || draftFile?.content || '');
            const finalParsed = finalFile ? parseScoringMarkdown(finalFile.content) : null;
            const draftParsed = draftFile ? parseScoringMarkdown(draftFile.content) : null;
            const diff = finalParsed ? diffScores(draftParsed, finalParsed) : null;

            // Center Director feedback: lscmi_scoring_reviews -> history.json fallback.
            const review = (reviews || []).find((r) => reviewMatchesClient(r, c.clientId, meta.name));
            let feedback = null;
            let feedbackSource = 'none';
            let reviewer = null;
            if (review) {
                feedback = String(review.feedback_text || review.feedback || review.notes || '').trim() || null;
                reviewer = review.reviewer_name || review.reviewer || review.reviewed_by || null;
                feedbackSource = 'lscmi_scoring_reviews';
            }
            if (!feedback) {
                const events = readHistoryEvents(meta.slug, cutoffMs);
                const ev = events.find((e) => e.category === 'lscmi_phase2') || events.find((e) => e.category === 'lscmi_case_brief_update') || events[0];
                if (ev) {
                    feedback = feedbackFromHistorySummary(ev.summary) || null;
                    feedbackSource = `history:${ev.category}`;
                }
            }
            const loops = (feedbackLoops || []).filter((r) => reviewMatchesClient(r, c.clientId, meta.name));

            finalized.push({
                clientId: c.clientId,
                name: meta.name,
                center: meta.center,
                director: directorFor(meta.center),
                reviewer,
                finalizedAt: final.uploadedAt,
                finalizedDate: easternIso(final.uploadedAt),
                draftTotal: draftParsed?.total ?? null,
                draftRiskLevel: draftParsed?.riskLevel ?? null,
                finalTotal: finalParsed?.total ?? null,
                riskLevel: finalParsed?.riskLevel ?? null,
                totalLine: diff ? diff.totalLine : 'Final scoring form could not be read',
                domainLine: diff ? diff.domainLine : 'n/a',
                domainChanges: diff ? diff.changes.map(({ code, from, to, itemFlips }) => ({ code, from, to, itemFlips: itemFlips.map((f) => f.item) })) : [],
                feedback,
                feedbackSource,
                feedbackLoops: loops.map((l) => ({
                    agreementStatus: l.agreement_status || null,
                    objection: l.participant_objection_quote || null,
                    pivot: l.staff_pivot_strategy || null,
                    replacementTarget: l.agreed_replacement_target || null,
                    loggedBy: l.logged_by || null,
                    createdAt: l.created_at || null,
                })),
            });
        } else if (draft?.uploadedAt && draft.uploadedAt.getTime() >= pendingCutoffMs && (!final || draftIsNewer)) {
            const draftFile = await loadFileContent(draft.storagePath);
            if (draftFile) sources.contentSources[draftFile.source] = (sources.contentSources[draftFile.source] || 0) + 1;
            const meta = parseClientId(c.clientId, draftFile?.content || '');
            const parsed = draftFile ? parseScoringMarkdown(draftFile.content) : null;
            pending.push({
                clientId: c.clientId,
                name: meta.name,
                center: meta.center,
                director: directorFor(meta.center),
                draftedAt: draft.uploadedAt,
                draftedDate: easternIso(draft.uploadedAt),
                draftTotal: parsed?.total ?? null,
                draftRiskLevel: parsed?.riskLevel ?? null,
                priorFinalDate: final?.uploadedAt ? easternIso(final.uploadedAt) : null,
            });
        }
    }

    finalized.sort((a, b) => b.finalizedAt - a.finalizedAt);
    pending.sort((a, b) => b.draftedAt - a.draftedAt);

    const lines = [];
    lines.push(
        `**Window:** ${startLabel} – ${dateLabel} · **Finalized LS/CMIs:** ${finalized.length} · **Pending Center Director Review:** ${pending.length}`
    );
    lines.push('');

    if (!finalized.length && !pending.length) {
        lines.push(`• No LS/CMI assessments were drafted or finalized in the past ${windowDays} days.`);
    } else {
        lines.push('**✅ Completed & Reviewed LS/CMIs This Week**');
        if (!finalized.length) {
            lines.push(`• No LS/CMIs were finalized in the past ${windowDays} days.`);
        }
        for (const f of finalized) {
            const reviewerLabel = f.reviewer || `Center Director (${f.director})`;
            lines.push(`• **${f.name}** (_${f.center}_ · Finalized ${f.finalizedDate} · Reviewer: ${reviewerLabel})`);
            lines.push(`  ◦ **Scoring:** ${f.totalLine} (${f.domainLine})`);
            let feedbackText;
            if (f.feedback) {
                feedbackText = `"${clipText(f.feedback, 600)}"`;
            } else {
                feedbackText = f.domainChanges.length
                    ? 'Reviewed & finalized prior to verbatim feedback logging — applied domain score adjustments above'
                    : 'Reviewed & finalized prior to verbatim feedback logging — approved with no domain score changes';
            }
            lines.push(`  ◦ **Center Director Feedback:** ${feedbackText}`);
            for (const l of f.feedbackLoops.slice(0, 2)) {
                const bits = [
                    l.agreementStatus ? `status: ${l.agreementStatus}` : null,
                    l.objection ? `participant: "${clipText(l.objection, 160)}"` : null,
                    l.pivot ? `pivot: ${clipText(l.pivot, 160)}` : null,
                    l.replacementTarget ? `new target: ${clipText(l.replacementTarget, 120)}` : null,
                ].filter(Boolean);
                if (bits.length) lines.push(`  ◦ **Action Plan Feedback Loop${l.loggedBy ? ` (${l.loggedBy})` : ''}:** ${bits.join(' · ')}`);
            }
        }

        if (pending.length) {
            lines.push('');
            lines.push('**⏳ Draft LS/CMIs Awaiting Center Director Scoring Review**');
            for (const p of pending) {
                const score = p.draftTotal != null ? `${p.draftTotal} / ${p.draftRiskLevel || riskLevelFromTotal(p.draftTotal) || 'n/a'}` : 'n/a';
                const redraft = p.priorFinalDate ? ` · Re-drafted after prior final ${p.priorFinalDate}` : '';
                lines.push(`• **${p.name}** (_${p.center}_ · Drafted ${p.draftedDate} · Draft Score: ${score} · Assigned: ${p.director}${redraft})`);
            }
        }
    }

    return {
        title: `Weekly LS/CMI & Center Director Scoring Report — ${dateLabel}`,
        markdown: lines.join('\n'),
        payload: {
            briefDate: easternIso(nowDate),
            days: windowDays,
            windowStart: easternIso(new Date(cutoffMs)),
            source: sources.postgres ? 'turn90_postgres' : 'turn90_local_data',
            finalizedCount: finalized.length,
            pendingDraftCount: pending.length,
            finalized: finalized.map(({ finalizedAt, feedbackLoops: loops, ...rest }) => ({ ...rest, feedbackLoopCount: loops.length })),
            pending: pending.map(({ draftedAt, ...rest }) => rest),
            sources,
        },
    };
}

module.exports = {
    generateFridayLscmiBrief,
    _internals: {
        parseStoragePath,
        parseClientId,
        canonicalCenter,
        directorFor,
        parseScoringMarkdown,
        parseDomainItems,
        diffScores,
        riskLevelFromTotal,
        riskLevelFromText,
        parseEnvFile,
        loadFileContent,
        readHistoryEvents,
        feedbackFromHistorySummary,
        CENTER_DIRECTORS,
    },
};
