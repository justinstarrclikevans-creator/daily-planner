'use strict';

/**
 * Remio Vault — local knowledge engine (Node 24 built-in node:sqlite + FTS5, zero native npm deps).
 *
 *  - syncLocalFolders(): incremental indexer for ~/Desktop/Remio (drop folder), SOPS, T90 App Skills, SYNAPSE,
 *    the SYNAPSE trainer references, top-level Desktop files and recent (60-day) top-level Downloads.
 *  - clipUrlToVault(url): web clipper → Markdown copy in clipped-pages/ + indexed as source_type 'web'.
 *  - syncSlackHuddles(): Slack huddle canvases (+ linked full verbatim transcripts) as source_type 'huddle'.
 *  - syncRecentGmailThreads(): rolling 45-day READ-ONLY Gmail thread index across all Google accounts ('gmail').
 *  - searchLiveGmailConversations(): live READ-ONLY Gmail thread search across all accounts (used by askVault).
 *  - searchVault() / askVault() / getVaultStats() / runRemioSync() (single-flight).
 *
 * DB and clipped pages live OUTSIDE iCloud Drive. iCloud-evicted (dataless) files are skipped, payroll /
 * report spreadsheets are never indexed, and SSNs are scrubbed before anything is stored.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { getAllGoogleAuths, shouldSkipEmail } = require('./google');
const { gmail: getGmailClient } = require('googleapis/build/src/apis/gmail');

// Lazy: turn90-email-triage pulls in Supabase/Gemini clients at load time.
let triageHelpers = null;
function emailHelpers() {
    if (!triageHelpers) {
        const { getHeader, extractPlainText } = require('./turn90-email-triage');
        triageHelpers = { getHeader, extractPlainText };
    }
    return triageHelpers;
}

const REMIO_HOME = '/Users/justinevans/.local/share/daily-planner/remio';
const DB_PATH = path.join(REMIO_HOME, 'vault.sqlite');
const CLIPPED_DIR = path.join(REMIO_HOME, 'clipped-pages');
const DROP_DIR = '/Users/justinevans/Desktop/Remio';
const PYTHON = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const GEMINI_MODEL = 'gemini-3.8-flash';
const TZ = 'America/New_York';

const WATCHED_FOLDERS = [
    { root: DROP_DIR, maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/Apricot Replacement', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/Trades', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/843', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/Programs', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/AI & Systems', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/SOPS', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/T90 App Skills', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/SYNAPSE', maxDepth: 4 },
    { root: '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references', maxDepth: 3 },
    { root: '/Users/justinevans/Desktop', maxDepth: 1 },
    { root: '/Users/justinevans/Downloads', maxDepth: 1, maxAgeDays: 60 },
];

const ALLOWED_EXTS = new Set(['.md', '.txt', '.pdf', '.docx', '.url', '.webloc']);
const BLOCKED_NAME_PATTERNS = [/\.xlsx$/i, /\.csv$/i, /Pay_Report/i, /Main report/i, /Justin_Main_Report/i];
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'Roster & Registration', 'Pay Reports']);
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;
const MAX_DOC_CHARS = 600_000;
const MAX_TRANSCRIPT_CHARS = 120_000;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;

const STOPWORDS = new Set(
    (
        'a an and are as at be been but by can could did do does for from had has have how i if in into is it its ' +
        'me my no not of on or our so than that the their them then there these they this to too was we were what ' +
        'when where which who whom why will with would you your about any all also just more most some such only ' +
        'over out up down off again here very s t don should now am he she him her his hers us'
    ).split(/\s+/)
);

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
let db = null;

function getDb() {
    if (db) return db;
    fs.mkdirSync(REMIO_HOME, { recursive: true });
    fs.mkdirSync(CLIPPED_DIR, { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(DB_PATH);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS documents (
            id INTEGER PRIMARY KEY,
            source_key TEXT UNIQUE,
            source_type TEXT,
            title TEXT,
            path_or_url TEXT,
            mtime_ms INTEGER,
            size_bytes INTEGER,
            word_count INTEGER,
            indexed_at TEXT
        );
        CREATE TABLE IF NOT EXISTS chunks (
            id INTEGER PRIMARY KEY,
            doc_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
            chunk_index INTEGER,
            heading TEXT,
            content TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
        CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(source_type);
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(title, path_or_url, source_type, content, tokenize='porter unicode61');
    `);
    return db;
}

function withTransaction(fn) {
    const d = getDb();
    d.exec('BEGIN');
    try {
        const out = fn(d);
        d.exec('COMMIT');
        return out;
    } catch (e) {
        try {
            d.exec('ROLLBACK');
        } catch (_) {
            // already rolled back
        }
        throw e;
    }
}

function getDocByKey(sourceKey) {
    return getDb().prepare('SELECT id, mtime_ms, size_bytes FROM documents WHERE source_key = ?').get(sourceKey) || null;
}

function deleteChunksForDoc(d, docId) {
    d.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id = ?)').run(docId);
    d.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId);
}

function deleteDocumentById(docId) {
    withTransaction((d) => {
        deleteChunksForDoc(d, docId);
        d.prepare('DELETE FROM documents WHERE id = ?').run(docId);
    });
}

function scrubSensitive(text) {
    return String(text || '').replace(SSN_RE, '[REDACTED-SSN]');
}

function countWords(text) {
    const m = String(text || '').match(/\S+/g);
    return m ? m.length : 0;
}

/** Split text into ~1,200-char chunks with ~150-char overlap, tracking the nearest preceding Markdown heading. */
function chunkText(text) {
    const src = String(text || '').trim();
    if (!src) return [];
    const headings = [];
    const headingRe = /^#{1,6}\s+(.+)$/gm;
    let hm;
    while ((hm = headingRe.exec(src))) headings.push({ at: hm.index, text: hm[1].trim().slice(0, 200) });

    const headingAt = (pos) => {
        let h = '';
        for (const item of headings) {
            if (item.at > pos) break;
            h = item.text;
        }
        return h;
    };

    const chunks = [];
    let start = 0;
    while (start < src.length) {
        let end = Math.min(src.length, start + CHUNK_SIZE);
        if (end < src.length) {
            const window = src.slice(start + Math.floor(CHUNK_SIZE * 0.6), end);
            const breakAt = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. '));
            if (breakAt > 0) end = start + Math.floor(CHUNK_SIZE * 0.6) + breakAt + 1;
            else {
                const sp = window.lastIndexOf(' ');
                if (sp > 0) end = start + Math.floor(CHUNK_SIZE * 0.6) + sp + 1;
            }
        }
        const content = src.slice(start, end).trim();
        if (content) {
            const firstLine = content.match(/^#{1,6}\s+(.+)$/m);
            const heading = firstLine && content.indexOf(firstLine[0]) < 200 ? firstLine[1].trim().slice(0, 200) : headingAt(start);
            chunks.push({ heading, content });
        }
        if (end >= src.length) break;
        start = Math.max(end - CHUNK_OVERLAP, start + 1);
    }
    return chunks;
}

/** Replace a document and all of its chunks (documents + chunks + chunks_fts) atomically. */
function upsertDocument({ sourceKey, sourceType, title, pathOrUrl, mtimeMs = 0, sizeBytes = 0, text }) {
    const clean = scrubSensitive(text).slice(0, MAX_DOC_CHARS);
    const safeTitle = scrubSensitive(title || pathOrUrl || sourceKey).slice(0, 500);
    const chunks = chunkText(clean);
    const now = new Date().toISOString();
    return withTransaction((d) => {
        const existing = d.prepare('SELECT id FROM documents WHERE source_key = ?').get(sourceKey);
        let docId;
        if (existing) {
            docId = existing.id;
            deleteChunksForDoc(d, docId);
            d.prepare(
                'UPDATE documents SET source_type = ?, title = ?, path_or_url = ?, mtime_ms = ?, size_bytes = ?, word_count = ?, indexed_at = ? WHERE id = ?'
            ).run(sourceType, safeTitle, pathOrUrl, Math.round(mtimeMs) || 0, Math.round(sizeBytes) || 0, countWords(clean), now, docId);
        } else {
            const res = d
                .prepare(
                    'INSERT INTO documents (source_key, source_type, title, path_or_url, mtime_ms, size_bytes, word_count, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
                )
                .run(sourceKey, sourceType, safeTitle, pathOrUrl, Math.round(mtimeMs) || 0, Math.round(sizeBytes) || 0, countWords(clean), now);
            docId = Number(res.lastInsertRowid);
        }
        const insChunk = d.prepare('INSERT INTO chunks (doc_id, chunk_index, heading, content) VALUES (?, ?, ?, ?)');
        const insFts = d.prepare('INSERT INTO chunks_fts (rowid, title, path_or_url, source_type, content) VALUES (?, ?, ?, ?, ?)');
        chunks.forEach((c, i) => {
            const r = insChunk.run(docId, i, c.heading || '', c.content);
            insFts.run(Number(r.lastInsertRowid), safeTitle, pathOrUrl || '', sourceType, c.content);
        });
        return { docId, chunks: chunks.length, wordCount: countWords(clean) };
    });
}

// ---------------------------------------------------------------------------
// Local folder indexing
// ---------------------------------------------------------------------------
function isBlockedName(name) {
    return BLOCKED_NAME_PATTERNS.some((re) => re.test(name));
}

function isDataless(st) {
    return st.size > 0 && st.blocks === 0;
}

function shouldSkipName(name) {
    return !name || name.startsWith('.') || name.startsWith('~$') || SKIP_DIR_NAMES.has(name);
}

/** Collect candidate files. Depth 1 = direct children of root only (directories are not entered). */
function walkFolder(root, maxDepth, maxAgeDays) {
    const out = [];
    const minMtime = maxAgeDays ? Date.now() - maxAgeDays * 86_400_000 : 0;
    const visit = (dir, depth) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (_) {
            return;
        }
        for (const ent of entries) {
            if (shouldSkipName(ent.name)) continue;
            const abs = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (depth < maxDepth) visit(abs, depth + 1);
                continue;
            }
            if (!ent.isFile()) continue;
            if (isBlockedName(ent.name)) continue;
            const ext = path.extname(ent.name).toLowerCase();
            if (!ALLOWED_EXTS.has(ext)) continue;
            let st;
            try {
                st = fs.statSync(abs);
            } catch (_) {
                continue;
            }
            if (st.size > MAX_FILE_BYTES) continue;
            if (isDataless(st)) continue;
            if (minMtime && st.mtimeMs < minMtime) continue;
            out.push({ abs, ext, st });
        }
    };
    visit(root, 1);
    return out;
}

const DOCX_PY = `
import sys, zipfile, re, html
with zipfile.ZipFile(sys.argv[1]) as z:
    xml = z.read('word/document.xml').decode('utf8', 'ignore')
xml = re.sub(r'<w:tab[^>]*/>', '\\t', xml)
xml = re.sub(r'<w:br[^>]*/>', '\\n', xml)
xml = re.sub(r'</w:p>', '\\n', xml)
text = html.unescape(re.sub(r'<[^>]+>', '', xml))
sys.stdout.write(text)
`;

const PDF_PY = `
import sys
p = sys.argv[1]
out = []
try:
    import fitz
    doc = fitz.open(p)
    for i, page in enumerate(doc):
        if i >= 80: break
        out.append(page.get_text())
except Exception:
    out = []
    from pypdf import PdfReader
    r = PdfReader(p)
    for i, page in enumerate(r.pages):
        if i >= 80: break
        out.append(page.extract_text() or '')
sys.stdout.write('\\n\\n'.join(out))
`;

function runPython(script, filePath, timeout) {
    return execFileSync(PYTHON, ['-I', '-c', script, filePath], {
        timeout,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
    });
}

function extractText(abs, ext) {
    if (ext === '.md' || ext === '.txt') return fs.readFileSync(abs, 'utf8');
    if (ext === '.docx') return runPython(DOCX_PY, abs, 8000);
    if (ext === '.pdf') return runPython(PDF_PY, abs, 15000);
    return '';
}

function parseShortcutUrl(abs, ext) {
    let raw = '';
    try {
        const buf = fs.readFileSync(abs);
        raw = buf.toString('utf8');
        if (ext === '.webloc' && raw.startsWith('bplist')) {
            raw = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', abs], { encoding: 'utf8', timeout: 5000 });
        }
    } catch (_) {
        return null;
    }
    if (ext === '.url') {
        const m = raw.match(/^\s*URL\s*=\s*(\S+)/im);
        return m ? m[1].trim() : null;
    }
    const m = raw.match(/<string>\s*(https?:\/\/[^<\s]+)\s*<\/string>/i) || raw.match(/(https?:\/\/[^\s"<>]+)/i);
    return m ? decodeEntities(m[1].trim()) : null;
}

function titleFromPath(abs) {
    return path.basename(abs, path.extname(abs)).replace(/[_]+/g, ' ').trim();
}

async function indexLocalFile({ abs, ext, st }) {
    const sourceKey = `file:${abs}`;
    if (ext === '.url' || ext === '.webloc') {
        const url = parseShortcutUrl(abs, ext);
        let clipped = null;
        if (url) {
            try {
                clipped = await clipUrlToVault(url, { sourceFile: abs });
            } catch (e) {
                console.warn(`[Remio Vault] Clip failed for shortcut ${path.basename(abs)}: ${e.message || e}`);
            }
        }
        // Record the shortcut itself so it is only re-clipped when the file changes.
        upsertDocument({
            sourceKey,
            sourceType: 'file',
            title: titleFromPath(abs),
            pathOrUrl: abs,
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            text: `Web shortcut: ${titleFromPath(abs)}\n${url || '(no URL found)'}${clipped?.title ? `\nClipped page: ${clipped.title}` : ''}`,
        });
        return 'indexed';
    }
    let text = '';
    try {
        text = extractText(abs, ext);
    } catch (e) {
        console.warn(`[Remio Vault] Extract failed for ${path.basename(abs)}: ${e.message ? e.message.split('\n')[0] : e}`);
        return 'failed';
    }
    upsertDocument({
        sourceKey,
        sourceType: 'file',
        title: titleFromPath(abs),
        pathOrUrl: abs,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        text: text || `(no extractable text) ${path.basename(abs)}`,
    });
    return 'indexed';
}

async function syncLocalFoldersOnce() {
    const started = Date.now();
    try {
        fs.mkdirSync(DROP_DIR, { recursive: true });
    } catch (e) {
        console.warn('[Remio Vault] Could not create drop folder:', e.message || e);
    }
    const d = getDb();
    const stats = { scanned: 0, indexed: 0, unchanged: 0, failed: 0, pruned: 0 };
    const seen = new Set();

    for (const { root, maxDepth, maxAgeDays } of WATCHED_FOLDERS) {
        if (!fs.existsSync(root)) continue;
        for (const file of walkFolder(root, maxDepth, maxAgeDays)) {
            if (seen.has(file.abs)) continue;
            seen.add(file.abs);
            stats.scanned++;
            const existing = getDocByKey(`file:${file.abs}`);
            if (existing && Number(existing.mtime_ms) === Math.round(file.st.mtimeMs) && Number(existing.size_bytes) === file.st.size) {
                stats.unchanged++;
                continue;
            }
            try {
                const res = await indexLocalFile(file);
                if (res === 'indexed') stats.indexed++;
                else stats.failed++;
            } catch (e) {
                stats.failed++;
                console.warn(`[Remio Vault] Index failed for ${file.abs}: ${e.message || e}`);
            }
        }
    }

    const rows = d.prepare("SELECT id, path_or_url FROM documents WHERE source_type = 'file'").all();
    for (const row of rows) {
        if (row.path_or_url && !fs.existsSync(row.path_or_url)) {
            deleteDocumentById(row.id);
            stats.pruned++;
        }
    }
    stats.durationMs = Date.now() - started;
    return stats;
}

let localRun = null;
let localQueued = null;

/** Single-flight with one queued re-run (so a Slack file drop during a sync still gets indexed). */
function syncLocalFolders() {
    if (localRun) {
        if (!localQueued) {
            localQueued = localRun
                .catch(() => {})
                .then(() => {
                    localQueued = null;
                    return syncLocalFolders();
                });
        }
        return localQueued;
    }
    localRun = syncLocalFoldersOnce().finally(() => {
        localRun = null;
    });
    return localRun;
}

// ---------------------------------------------------------------------------
// Web clipper
// ---------------------------------------------------------------------------
const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
};

function decodeEntities(s) {
    return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
        if (code[0] === '#') {
            const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
            try {
                return Number.isFinite(n) ? String.fromCodePoint(n) : m;
            } catch (_) {
                return m;
            }
        }
        const v = NAMED_ENTITIES[code.toLowerCase()];
        return v !== undefined ? v : m;
    });
}

function normalizeUrl(url) {
    const u = new URL(String(url).trim());
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs can be clipped.');
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
        if (/^utm_/i.test(key) || ['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(key.toLowerCase())) u.searchParams.delete(key);
    }
    let out = u.toString();
    if (out.endsWith('/') && u.pathname !== '/') out = out.slice(0, -1);
    return out;
}

function extractHtmlTitle(html) {
    const og =
        html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
    if (og) return decodeEntities(og[1]).trim();
    const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return t ? decodeEntities(t[1]).replace(/\s+/g, ' ').trim() : '';
}

function htmlToMarkdown(html) {
    let s = String(html || '');
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(/<(script|style|noscript|nav|footer|aside|svg|iframe|form|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    const main = s.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) || s.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (main && main[1].replace(/<[^>]+>/g, '').trim().length > 400) s = main[1];
    else {
        const body = s.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
        if (body) s = body[1];
    }
    s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (m, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, '').trim()}\n\n`);
    s = s.replace(/<li\b[^>]*>/gi, '\n- ');
    s = s.replace(/<br\s*\/?>/gi, '\n');
    s = s.replace(/<\/(p|div|section|ul|ol|blockquote|pre|table|tr|header)>/gi, '\n\n');
    s = s.replace(/<(p|div|section|blockquote|pre|tr)\b[^>]*>/gi, '\n');
    s = s.replace(/<[^>]+>/g, ' ');
    s = decodeEntities(s);
    s = s
        .split('\n')
        .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
        .join('\n')
        .replace(/\n- \s*\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return s;
}

function slugify(text) {
    return (
        String(text || '')
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[̀-ͯ]/g, '')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 70) || 'page'
    );
}

function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function clipUrlToVault(url, { note = '', titleOverride = '', sourceFile = '' } = {}) {
    const normalized = normalizeUrl(url);
    const resp = await fetch(normalized, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
        headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${normalized}`);
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    if (contentType && !/text\/|html|xml|markdown/.test(contentType)) {
        throw new Error(`Unsupported content type (${contentType.split(';')[0]}) — save the file into ~/Desktop/Remio instead.`);
    }
    const raw = await resp.text();
    const isHtml = /html|xml/.test(contentType) || /<html[\s>]/i.test(raw.slice(0, 2000));
    const pageTitle = String(titleOverride || '').trim() || (isHtml ? extractHtmlTitle(raw) : '') || new URL(normalized).hostname;
    const body = isHtml ? htmlToMarkdown(raw) : raw.trim();
    if (!body || body.length < 40) throw new Error('Page had no readable text to clip.');

    const clippedAt = new Date().toISOString();
    const header = [
        `# ${pageTitle}`,
        '',
        `- Source: ${normalized}`,
        `- Clipped: ${clippedAt}`,
        ...(sourceFile ? [`- Shortcut file: ${sourceFile}`] : []),
        ...(String(note || '').trim() ? [`- Note: ${String(note).trim()}`] : []),
        '',
        '---',
        '',
    ].join('\n');
    const markdown = scrubSensitive(`${header}${body}\n`);

    fs.mkdirSync(CLIPPED_DIR, { recursive: true });
    const filePath = path.join(CLIPPED_DIR, `${todayEt()}-${slugify(pageTitle)}.md`);
    fs.writeFileSync(filePath, markdown);

    const res = upsertDocument({
        sourceKey: `web:${normalized}`,
        sourceType: 'web',
        title: pageTitle,
        pathOrUrl: normalized,
        mtimeMs: Date.now(),
        sizeBytes: Buffer.byteLength(markdown),
        text: markdown,
    });
    return { ok: true, title: pageTitle, url: normalized, filePath, wordCount: res.wordCount, chunks: res.chunks };
}

// ---------------------------------------------------------------------------
// Slack huddle indexer
// ---------------------------------------------------------------------------
async function downloadSlackText(url, token, maxChars) {
    if (!url || !token) return '';
    try {
        const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
        if (!resp.ok) return '';
        const raw = await resp.text();
        return maxChars ? raw.slice(0, maxChars * 3) : raw;
    } catch (_) {
        return '';
    }
}

function slackHtmlToText(raw) {
    if (!/<[a-z][\s\S]*>/i.test(raw)) return String(raw || '').trim();
    return htmlToMarkdown(raw);
}

async function syncSlackHuddles({ maxFiles = 25 } = {}) {
    const token = process.env.SLACK_USER_TOKEN;
    const stats = { scanned: 0, indexed: 0, unchanged: 0, failed: 0 };
    if (!token) return { ...stats, skipped: 'SLACK_USER_TOKEN not set' };
    const { WebClient } = require('@slack/web-api');
    const client = new WebClient(token);
    const res = await client.search.files({ query: 'huddle', sort: 'timestamp', sort_dir: 'desc', count: maxFiles });

    for (const file of res.files?.matches || []) {
        if (!file || !file.id) continue;
        stats.scanned++;
        const sourceKey = `huddle:${file.id}`;
        const mtimeMs = (Number(file.updated || file.timestamp || 0) || 0) * 1000;
        const existing = getDocByKey(sourceKey);
        if (existing && Number(existing.mtime_ms) === mtimeMs) {
            stats.unchanged++;
            continue;
        }
        try {
            const rawCanvas = await downloadSlackText(file.url_private_download, token);
            if (!rawCanvas) {
                stats.failed++;
                continue;
            }
            let text = slackHtmlToText(rawCanvas);

            const tm = rawCanvas.match(/File ID:\s*sf:(F[A-Z0-9]+)/) || rawCanvas.match(/files\/USLACKBOT\/(F[A-Z0-9]+)\/huddle_transcript/);
            if (tm && tm[1] !== file.id) {
                try {
                    const info = await client.files.info({ file: tm[1] });
                    const tUrl = info.file?.url_private_download;
                    const rawTranscript = await downloadSlackText(tUrl, token, MAX_TRANSCRIPT_CHARS);
                    const transcript = slackHtmlToText(rawTranscript).slice(0, MAX_TRANSCRIPT_CHARS);
                    if (transcript) text += `\n\n=== FULL VERBATIM HUDDLE TRANSCRIPT ===\n${transcript}`;
                } catch (e) {
                    console.warn(`[Remio Vault] Huddle transcript ${tm[1]} unavailable: ${e.data?.error || e.message || e}`);
                }
            }

            const when = file.timestamp ? new Date(file.timestamp * 1000).toLocaleString('en-US', { timeZone: TZ }) : '';
            const title = `${file.title || file.name || 'Slack Huddle'}${when ? ` (${when})` : ''}`;
            upsertDocument({
                sourceKey,
                sourceType: 'huddle',
                title,
                pathOrUrl: file.permalink || file.url_private || `slack-file:${file.id}`,
                mtimeMs,
                sizeBytes: Buffer.byteLength(text),
                text,
            });
            stats.indexed++;
        } catch (e) {
            stats.failed++;
            console.warn(`[Remio Vault] Huddle ${file.id} failed: ${e.message || e}`);
        }
    }
    return stats;
}

// ---------------------------------------------------------------------------
// Gmail (READ-ONLY: threads.list / threads.get / getProfile — never send, modify, archive or delete)
// ---------------------------------------------------------------------------
const GMAIL_BODY_MAX = 3500;
const GMAIL_BASE_QUERY = '-in:spam -in:trash';
const GMAIL_LIVE_STOPWORDS = new Set(
    (
        'what did does do about email emails emailed gmail inbox from with the and for that this have has was were who ' +
        'when where tell find search show me at in on to of a an is are any my our his her their it its say said ' +
        'thread threads message messages latest last recent recently ever anything something please can could would ' +
        'i you he she they we us them sent send reply replied regarding re'
    ).split(/\s+/)
);
const EMAIL_INTENT_RE = /\b(email|emails|emailed|gmail|inbox|replied|reply|sent|thread|message from)\b/i;

const accountEmailCache = new Map();

async function getGmailSearchClients() {
    const auths = await getAllGoogleAuths();
    return auths.map(({ client, account }) => ({ account, gmail: getGmailClient({ version: 'v1', auth: client }) }));
}

/** Resolve the mailbox address for a token file (cached) so links/labels point at the right account. */
async function resolveAccountEmail(gmail, account) {
    if (accountEmailCache.has(account)) return accountEmailCache.get(account);
    let email = '';
    try {
        const res = await gmail.users.getProfile({ userId: 'me' });
        email = String(res.data?.emailAddress || '');
    } catch (_) {
        // fall back to the token file name
    }
    accountEmailCache.set(account, email);
    return email;
}

function gmailThreadUrl(threadId, accountEmail) {
    return accountEmail
        ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(accountEmail)}#all/${threadId}`
        : `https://mail.google.com/mail/u/0/#all/${threadId}`;
}

function formatEtDate(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleString('en-US', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' });
}

function sortedThreadMessages(messages) {
    return [...(messages || [])].sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0));
}

function formatGmailThreadAsMarkdown({ account, threadId, messages }) {
    const { getHeader, extractPlainText } = emailHelpers();
    const msgs = sortedThreadMessages(messages);
    const first = msgs[0] || {};
    const last = msgs[msgs.length - 1] || {};
    const subject = getHeader(first.payload?.headers, 'Subject') || getHeader(last.payload?.headers, 'Subject') || '(no subject)';
    const lastMs = Number(last.internalDate || 0) || 0;

    const participants = new Set();
    for (const m of msgs) {
        const h = m.payload?.headers;
        for (const name of ['From', 'To', 'Cc']) {
            for (const part of String(getHeader(h, name) || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
                const p = part.trim();
                if (p) participants.add(p);
            }
        }
    }

    const lines = [
        `# Email Thread: ${subject}`,
        '',
        `- Account: ${account}`,
        `- Thread ID: ${threadId}`,
        `- Participants: ${[...participants].slice(0, 25).join('; ') || '(unknown)'}`,
        `- Last Date: ${formatEtDate(lastMs) || '(unknown)'}`,
        `- Message Count: ${msgs.length}`,
        '',
    ];
    for (const m of msgs) {
        const h = m.payload?.headers;
        const ms = Number(m.internalDate || 0);
        const date = formatEtDate(ms) || getHeader(h, 'Date') || '(no date)';
        lines.push(`## ${date} — From: ${getHeader(h, 'From') || '(unknown)'}`);
        lines.push(`To: ${getHeader(h, 'To') || '(none)'}`);
        const cc = getHeader(h, 'Cc');
        if (cc) lines.push(`Cc: ${cc}`);
        lines.push('');
        let body = '';
        try {
            body = extractPlainText(m, GMAIL_BODY_MAX);
        } catch (_) {
            body = String(m.snippet || '');
        }
        lines.push(body.trim() || '(no body text)');
        lines.push('');
    }
    const text = scrubSensitive(lines.join('\n').trim());
    const safeSubject = scrubSensitive(subject);
    return { title: `${safeSubject}${lastMs ? ` (${formatEtDate(lastMs)})` : ''}`, subject: safeSubject, lastMs, text };
}

/** A thread is "human" when Justin has sent a message in it — those are kept even if the latest message looks bulk. */
function shouldSkipGmailThread(messages) {
    const msgs = sortedThreadMessages(messages);
    if (msgs.some((m) => (m.labelIds || []).includes('SENT'))) return { skip: false, reason: null };
    const { getHeader } = emailHelpers();
    const latest = msgs[msgs.length - 1];
    if (!latest) return { skip: true, reason: 'empty_thread' };
    const headers = latest.payload?.headers || [];
    return shouldSkipEmail({
        from: getHeader(headers, 'From'),
        subject: getHeader(headers, 'Subject'),
        snippet: latest.snippet || '',
        labelIds: latest.labelIds || [],
        headers,
    });
}

async function syncRecentGmailThreads({ days = 45, maxThreadsPerAccount = 35 } = {}) {
    const stats = { accounts: 0, scanned: 0, indexed: 0, unchanged: 0, skipped: 0, failed: 0, pruned: 0, accountErrors: [] };
    let clients = [];
    try {
        clients = await getGmailSearchClients();
    } catch (e) {
        return { ...stats, error: e.message || String(e) };
    }
    for (const { account, gmail } of clients) {
        stats.accounts++;
        let threads = [];
        try {
            const res = await gmail.users.threads.list({
                userId: 'me',
                q: `newer_than:${days}d ${GMAIL_BASE_QUERY}`,
                maxResults: maxThreadsPerAccount,
            });
            threads = res.data?.threads || [];
        } catch (e) {
            stats.accountErrors.push(`${account}: ${e.message || e}`);
            console.warn(`[Remio Vault] Gmail list failed for ${account}: ${e.message || e}`);
            continue;
        }
        const accountEmail = await resolveAccountEmail(gmail, account);
        for (const thread of threads) {
            if (!thread?.id) continue;
            stats.scanned++;
            const sourceKey = `gmail:${account}:${thread.id}`;
            try {
                const existing = getDocByKey(sourceKey);
                if (existing) {
                    // Cheap check first: minimal format carries internalDate without bodies.
                    const mini = await gmail.users.threads.get({ userId: 'me', id: thread.id, format: 'minimal' });
                    const latestMs = Math.max(0, ...(mini.data?.messages || []).map((m) => Number(m.internalDate || 0)));
                    if (latestMs && Number(existing.mtime_ms) === latestMs) {
                        stats.unchanged++;
                        continue;
                    }
                }
                const full = await gmail.users.threads.get({ userId: 'me', id: thread.id, format: 'full' });
                const messages = full.data?.messages || [];
                if (!messages.length) {
                    stats.skipped++;
                    continue;
                }
                if (shouldSkipGmailThread(messages).skip) {
                    stats.skipped++;
                    continue;
                }
                const { title, lastMs, text } = formatGmailThreadAsMarkdown({ account: accountEmail || account, threadId: thread.id, messages });
                upsertDocument({
                    sourceKey,
                    sourceType: 'gmail',
                    title,
                    pathOrUrl: gmailThreadUrl(thread.id, accountEmail),
                    mtimeMs: lastMs,
                    sizeBytes: Buffer.byteLength(text, 'utf8'),
                    text,
                });
                stats.indexed++;
            } catch (e) {
                stats.failed++;
                console.warn(`[Remio Vault] Gmail thread ${account}/${thread.id} failed: ${e.message || e}`);
            }
        }
    }

    // Rolling window: drop indexed threads whose latest message fell outside the window.
    try {
        const cutoff = Date.now() - days * 86_400_000;
        const stale = getDb().prepare("SELECT id FROM documents WHERE source_type = 'gmail' AND mtime_ms > 0 AND mtime_ms < ?").all(cutoff);
        for (const row of stale) {
            deleteDocumentById(row.id);
            stats.pruned++;
        }
    } catch (e) {
        console.warn('[Remio Vault] Gmail prune failed:', e.message || e);
    }
    if (!stats.accountErrors.length) delete stats.accountErrors;
    return stats;
}

function gmailSearchTerms(question) {
    const raw = String(question || '').match(/[\p{L}\p{N}@._'’-]+/gu) || [];
    const seen = new Set();
    const terms = [];
    for (const tok of raw) {
        const t = tok.replace(/^[._'’-]+|[._'’-]+$/g, '').replace(/['’]s$/i, '');
        const key = t.toLowerCase();
        if (!t || t.length < 2 || GMAIL_LIVE_STOPWORDS.has(key) || seen.has(key)) continue;
        seen.add(key);
        terms.push({ text: t, proper: /^\p{Lu}/u.test(t) || t.includes('@') });
    }
    return terms.slice(0, 6);
}

function gmailTermQuery(t) {
    return /[^\p{L}\p{N}@._-]/u.test(t) ? `"${t.replace(/"/g, '')}"` : t;
}

async function searchLiveGmailConversations(question, { maxThreadsTotal = 6 } = {}) {
    const terms = gmailSearchTerms(question);
    if (!terms.length) return [];
    const strictQ = `${GMAIL_BASE_QUERY} ${terms.map((t) => gmailTermQuery(t.text)).join(' ')}`;
    const fallbackTerms = [...terms]
        .sort((a, b) => Number(b.proper) - Number(a.proper) || b.text.length - a.text.length)
        .slice(0, 3)
        .map((t) => gmailTermQuery(t.text));
    const looseQ = `${GMAIL_BASE_QUERY} {${fallbackTerms.join(' ')}}`;

    let clients = [];
    try {
        clients = await getGmailSearchClients();
    } catch (e) {
        console.warn('[Remio Vault] Gmail auth unavailable for live search:', e.message || e);
        return [];
    }

    const perAccount = await Promise.all(
        clients.map(async ({ account, gmail }) => {
            try {
                let res = await gmail.users.threads.list({ userId: 'me', q: strictQ, maxResults: 4 });
                let threads = res.data?.threads || [];
                if (!threads.length && terms.length >= 3) {
                    res = await gmail.users.threads.list({ userId: 'me', q: looseQ, maxResults: 4 });
                    threads = res.data?.threads || [];
                }
                return { account, gmail, threads };
            } catch (e) {
                console.warn(`[Remio Vault] Live Gmail search failed for ${account}: ${e.message || e}`);
                return { account, gmail, threads: [] };
            }
        })
    );

    // Round-robin across accounts so one busy mailbox can't crowd out the others.
    const picks = [];
    for (let i = 0; picks.length < maxThreadsTotal; i++) {
        let added = false;
        for (const a of perAccount) {
            if (i < a.threads.length && picks.length < maxThreadsTotal) {
                picks.push({ account: a.account, gmail: a.gmail, threadId: a.threads[i].id });
                added = true;
            }
        }
        if (!added) break;
    }

    const results = await Promise.all(
        picks.map(async ({ account, gmail, threadId }) => {
            try {
                const [full, accountEmail] = await Promise.all([
                    gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' }),
                    resolveAccountEmail(gmail, account),
                ]);
                const messages = full.data?.messages || [];
                if (!messages.length) return null;
                const { title, lastMs, text } = formatGmailThreadAsMarkdown({ account: accountEmail || account, threadId, messages });
                return {
                    sourceKey: `gmail:${account}:${threadId}`,
                    sourceType: 'gmail',
                    title,
                    pathOrUrl: gmailThreadUrl(threadId, accountEmail),
                    account: accountEmail || account,
                    mtimeMs: lastMs,
                    text,
                };
            } catch (e) {
                console.warn(`[Remio Vault] Live Gmail thread ${account}/${threadId} failed: ${e.message || e}`);
                return null;
            }
        })
    );
    return results.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Search & grounded Q&A
// ---------------------------------------------------------------------------
function queryTokens(query) {
    const toks = String(query || '')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu);
    if (!toks) return [];
    return [...new Set(toks.filter((t) => t.length >= 2 && !STOPWORDS.has(t)))].slice(0, 16);
}

function searchVault(query, { limit = 8, sourceType = null } = {}) {
    const tokens = queryTokens(query);
    if (!tokens.length) return [];
    const d = getDb();
    const cap = Math.max(1, Math.min(50, Number(limit) || 8));
    const fetchN = cap * 4;
    const typeClause = sourceType ? ' AND d.source_type = ?' : '';
    const typeArgs = sourceType ? [sourceType] : [];

    let rows = [];
    try {
        const match = tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
        rows = d
            .prepare(
                `SELECT c.id AS chunk_id, c.doc_id, c.chunk_index, c.heading, c.content,
                        d.title, d.path_or_url, d.source_type, d.source_key, d.mtime_ms, d.indexed_at,
                        bm25(chunks_fts, 5.0, 1.5, 1.0, 1.0) AS score
                   FROM chunks_fts
                   JOIN chunks c ON c.id = chunks_fts.rowid
                   JOIN documents d ON d.id = c.doc_id
                  WHERE chunks_fts MATCH ?${typeClause}
                  ORDER BY score
                  LIMIT ?`
            )
            .all(match, ...typeArgs, fetchN);
    } catch (e) {
        console.warn('[Remio Vault] FTS query failed, using LIKE fallback:', e.message || e);
        rows = [];
    }

    if (!rows.length) {
        const likeParts = tokens.map(() => '(c.content LIKE ? OR d.title LIKE ?)').join(' OR ');
        const likeArgs = tokens.flatMap((t) => [`%${t}%`, `%${t}%`]);
        rows = d
            .prepare(
                `SELECT c.id AS chunk_id, c.doc_id, c.chunk_index, c.heading, c.content,
                        d.title, d.path_or_url, d.source_type, d.source_key, d.mtime_ms, d.indexed_at, 0 AS score
                   FROM chunks c
                   JOIN documents d ON d.id = c.doc_id
                  WHERE (${likeParts})${typeClause}
                  ORDER BY d.indexed_at DESC
                  LIMIT ?`
            )
            .all(...likeArgs, ...typeArgs, fetchN);
    }

    // Diversify: at most 3 chunks per document.
    const perDoc = new Map();
    const out = [];
    for (const r of rows) {
        const n = perDoc.get(r.doc_id) || 0;
        if (n >= 3) continue;
        perDoc.set(r.doc_id, n + 1);
        out.push({
            chunkId: r.chunk_id,
            docId: r.doc_id,
            chunkIndex: r.chunk_index,
            heading: r.heading || '',
            content: r.content,
            title: r.title,
            pathOrUrl: r.path_or_url,
            sourceType: r.source_type,
            sourceKey: r.source_key,
            mtimeMs: Number(r.mtime_ms) || 0,
            indexedAt: r.indexed_at,
            score: r.score,
        });
        if (out.length >= cap) break;
    }
    return out;
}

/** Keep the thread header plus the most recent messages when a live thread is too long for the prompt. */
function clipThreadForPrompt(text, max = 4000) {
    const s = String(text || '');
    if (s.length <= max) return s;
    const head = Math.floor(max * 0.2);
    return `${s.slice(0, head)}\n…[earlier messages trimmed]…\n${s.slice(s.length - (max - head))}`;
}

function accountFromSourceKey(sourceKey) {
    const m = String(sourceKey || '').match(/^gmail:([^:]+):/);
    return m ? m[1] : '';
}

async function askVault(question, { limit = 8, preferEmail = false, includeLiveGmail = true } = {}) {
    const emailIntent = Boolean(preferEmail) || EMAIL_INTENT_RE.test(String(question || ''));

    let localHits = searchVault(question, { limit, sourceType: preferEmail ? 'gmail' : null });
    if (preferEmail && localHits.length < 3) {
        const seenChunks = new Set(localHits.map((h) => h.chunkId));
        localHits = localHits.concat(searchVault(question, { limit: 4 }).filter((h) => !seenChunks.has(h.chunkId)));
    }

    let liveHits = [];
    if (includeLiveGmail && (emailIntent || localHits.length < 3)) {
        try {
            liveHits = await searchLiveGmailConversations(question, { maxThreadsTotal: 6 });
        } catch (e) {
            console.warn('[Remio Vault] Live Gmail search failed:', e.message || e);
        }
    }

    // Live threads are the full, current version — drop local chunks of the same thread.
    const liveKeys = new Set(liveHits.map((h) => h.sourceKey));
    const liveTitles = new Set(liveHits.map((h) => String(h.title).toLowerCase()));
    const localFiltered = localHits.filter(
        (h) => !(h.sourceKey && liveKeys.has(h.sourceKey)) && !(h.sourceType === 'gmail' && liveTitles.has(String(h.title).toLowerCase()))
    );

    const liveItems = liveHits.map((h) => ({
        title: h.title,
        sourceType: 'gmail',
        pathOrUrl: h.pathOrUrl,
        heading: '',
        account: h.account,
        mtimeMs: h.mtimeMs,
        content: clipThreadForPrompt(h.text),
        live: true,
    }));
    const localItems = localFiltered.map((h) => ({
        title: h.title,
        sourceType: h.sourceType,
        pathOrUrl: h.pathOrUrl,
        heading: h.heading,
        account: h.sourceType === 'gmail' ? accountFromSourceKey(h.sourceKey) : '',
        mtimeMs: h.sourceType === 'gmail' ? h.mtimeMs : 0,
        content: String(h.content).slice(0, 1600),
        live: false,
    }));
    const items = emailIntent ? [...liveItems, ...localItems] : [...localItems, ...liveItems];

    if (!items.length) {
        return {
            answer: emailIntent
                ? "I couldn't find any email threads (live Gmail or Remio Vault) about that."
                : "I couldn't find anything in your Remio Vault about that.",
            sources: [],
        };
    }

    const sources = items.map((h, i) => ({
        n: i + 1,
        title: h.title,
        pathOrUrl: h.pathOrUrl,
        sourceType: h.sourceType,
        heading: h.heading,
        account: h.account || '',
        date: h.mtimeMs ? formatEtDate(h.mtimeMs) : '',
        live: h.live,
    }));
    const context = items
        .map((h, i) => {
            const meta = [h.sourceType, h.live ? 'live Gmail' : '', h.account, h.mtimeMs ? formatEtDate(h.mtimeMs) : '', h.heading]
                .filter(Boolean)
                .join(' · ');
            return `[${i + 1}] ${h.title} (${meta})\n${h.content}`;
        })
        .join('\n\n---\n\n');

    const prompt = `You are Justin Evans's private knowledge assistant (Remio Vault). Answer his question using ONLY the numbered excerpts below (his notes, docs, clipped pages, Slack huddles and email threads).

Rules:
- Ground every claim in the excerpts and cite them inline as [n]. Do not use outside knowledge.
- If the excerpts don't contain the answer, say so plainly and mention what related material they do contain.
- Quote exact wording when he asks what someone said or for specifics (numbers, dates, steps).
- For email threads, say who wrote what and when (the most recent message in a thread is last), and note which account it came from if relevant.
- Be concise: a direct answer first, then up to 6 short bullets if useful. Plain text / simple Markdown.

## Excerpts
${context}

## Question
${question}`;

    const { callGeminiWithRetry } = require('./gemini-helper');
    const res = await callGeminiWithRetry({ model: GEMINI_MODEL, contents: prompt, config: { temperature: 0.15 } }, 2);
    const answer = String(res?.text || '').trim() || '⚠️ The model returned no answer (Gemini unavailable or out of credits). Top matches are listed below.';
    return { answer, sources };
}

function getVaultStats() {
    const d = getDb();
    const byType = {};
    for (const r of d.prepare('SELECT source_type, COUNT(*) AS n, COALESCE(SUM(word_count), 0) AS words FROM documents GROUP BY source_type').all()) {
        byType[r.source_type || 'unknown'] = { documents: Number(r.n), words: Number(r.words) };
    }
    const totals = d.prepare('SELECT COUNT(*) AS docs, MAX(indexed_at) AS last FROM documents').get();
    const chunks = d.prepare('SELECT COUNT(*) AS n FROM chunks').get();
    let dbBytes = 0;
    try {
        dbBytes = fs.statSync(DB_PATH).size;
    } catch (_) {
        // not created yet
    }
    return {
        documents: Number(totals.docs) || 0,
        chunks: Number(chunks.n) || 0,
        byType,
        lastIndexedAt: totals.last || null,
        dbBytes,
        dbPath: DB_PATH,
        dropFolder: DROP_DIR,
        lastSync: lastSyncResult,
    };
}

// ---------------------------------------------------------------------------
// Full sync (single-flight)
// ---------------------------------------------------------------------------
let remioRun = null;
let lastSyncResult = null;

function runRemioSync() {
    if (remioRun) return remioRun;
    remioRun = (async () => {
        const started = Date.now();
        const result = { files: null, huddles: null, gmail: null };
        try {
            result.files = await syncLocalFolders();
        } catch (e) {
            result.files = { error: e.message || String(e) };
            console.error('[Remio Vault] Local folder sync failed:', e.message || e);
        }
        try {
            result.huddles = await syncSlackHuddles();
        } catch (e) {
            result.huddles = { error: e.data?.error || e.message || String(e) };
            console.error('[Remio Vault] Huddle sync failed:', e.data?.error || e.message || e);
        }
        try {
            result.gmail = await syncRecentGmailThreads();
        } catch (e) {
            result.gmail = { error: e.message || String(e) };
            console.error('[Remio Vault] Gmail sync failed:', e.message || e);
        }
        result.durationMs = Date.now() - started;
        result.finishedAt = new Date().toISOString();
        lastSyncResult = result;
        return result;
    })().finally(() => {
        remioRun = null;
    });
    return remioRun;
}

module.exports = {
    DB_PATH,
    CLIPPED_DIR,
    DROP_DIR,
    ALLOWED_EXTS,
    isBlockedName,
    scrubSensitive,
    chunkText,
    upsertDocument,
    syncLocalFolders,
    clipUrlToVault,
    syncSlackHuddles,
    getDocByKey,
    queryTokens,
    getGmailSearchClients,
    formatGmailThreadAsMarkdown,
    syncRecentGmailThreads,
    searchLiveGmailConversations,
    searchVault,
    askVault,
    getVaultStats,
    runRemioSync,
};
