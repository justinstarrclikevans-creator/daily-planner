// Shared helpers for "One Brain" vault notes (Apple Notes via osascript JXA) + Training-Agent corpus files.
// Notes are NEVER written to Supabase/Render — Apple Notes (Notes.app, default account) is the only store.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TRAINER_REFERENCES_DIR = '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references';
const TRAINER_TRANSCRIPTS_DIR = path.join(TRAINER_REFERENCES_DIR, 'transcripts');
const TRAINER_DAILY_BRIEFS_DIR = path.join(TRAINER_REFERENCES_DIR, 'daily-briefs');

const L10_FOLDER = 'Turn90 Ops & Dual L10s';
const L10_AGENDA_TITLES = {
    leadership: 'Leadership L10 — Running Agenda',
    program: 'Program L10 — Running Agenda',
};

const RECENTLY_DELETED = 'Recently Deleted';

function slugify(input, max = 60) {
    return (
        String(input || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, max)
            .replace(/-$/, '') || 'note'
    );
}

/** YYYY-MM-DD in America/New_York. */
function todayEastern(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);
}

// ---------------------------------------------------------------------------
// Apple Notes bridge (osascript -l JavaScript)
// ---------------------------------------------------------------------------

const JXA_PRELUDE = `ObjC.import('Foundation');
const RECENTLY_DELETED = ${JSON.stringify(RECENTLY_DELETED)};
function readInput(p) {
    const s = $.NSString.stringWithContentsOfFileEncodingError(p, $.NSUTF8StringEncoding, null);
    return JSON.parse(ObjC.unwrap(s) || '{}');
}
function folderName(n) {
    try { return String(n.container().name()); } catch (e) { return ''; }
}
function isActive(n) {
    const f = folderName(n);
    return f !== '' && f !== RECENTLY_DELETED;
}
/** Active notes titled exactly <title>. Notes.app truncates long name()s with "…", so match the plaintext first line too. */
function notesByTitle(Notes, title) {
    const seen = {};
    const out = [];
    const add = (list) => { for (const n of list) { const id = n.id(); if (!seen[id]) { seen[id] = 1; out.push(n); } } };
    add(Notes.notes.whose({ name: title })());
    if (title.length > 60) add(Notes.notes.whose({ name: { _beginsWith: title.slice(0, 60) } })());
    return out.filter((n) => {
        if (!isActive(n)) return false;
        if (n.name() === title) return true;
        const first = String(n.plaintext() || '').split('\\n')[0].trim();
        return first === title;
    });
}
/** Resolve (or create) a folder on the default account. Never returns Recently Deleted. */
function resolveFolder(Notes, name, createIfMissing) {
    const account = Notes.defaultAccount();
    const matches = account.folders.whose({ name: name })();
    for (const f of matches) { if (f.name() !== RECENTLY_DELETED) return f; }
    if (!createIfMissing) return null;
    if (name === 'Notes') {
        try { return account.defaultFolder(); } catch (e) {}
        return account.folders[0];
    }
    account.folders.push(Notes.Folder({ name: name }));
    return account.folders.whose({ name: name })()[0];
}
`;

/**
 * Run a JXA script that defines `function run(argv)` and returns a JSON string.
 * `input` is written to a temp file (avoids ARG_MAX for long notes); its path is argv[0].
 */
function runJxa(script, input = {}) {
    if (process.platform !== 'darwin') return null;
    const tmp = path.join(os.tmpdir(), `vault-notes-${process.pid}-${crypto.randomUUID()}.json`);
    try {
        fs.writeFileSync(tmp, JSON.stringify(input));
        const raw = execFileSync('osascript', ['-l', 'JavaScript', '-e', JXA_PRELUDE + script, tmp], {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            timeout: 120000,
        }).trim();
        return raw ? JSON.parse(raw) : null;
    } finally {
        try {
            fs.unlinkSync(tmp);
        } catch (_) {}
    }
}

function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Inline Markdown → HTML. Text is escaped first so every character of the verbatim words survives. */
function inlineMarkdown(text) {
    let out = escapeHtml(text);
    out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
    out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
    // Whole-line _italic_ only (e.g. "_Source: … · verbatim_") so underscores inside speech stay literal.
    const m = out.match(/^_([^_](?:.*[^_])?)_$/);
    if (m) out = `<i>${m[1]}</i>`;
    return out;
}

/**
 * Markdown → Apple Notes body HTML: <div><h1>title</h1> …headings, **bold**, lists, line breaks… </div>.
 * A leading line that only repeats the title ("# Title" or a plaintext export's first line) is dropped.
 */
function markdownToNotesHtml(title, content) {
    const lines = String(content || '').replace(/\r\n?/g, '\n').split('\n');
    const firstIdx = lines.findIndex((l) => l.trim() !== '');
    if (firstIdx > -1 && lines[firstIdx].replace(/^#{1,6}\s+/, '').trim() === String(title).trim()) {
        lines.splice(0, firstIdx + 1);
        while (lines.length && lines[0].trim() === '') lines.shift();
    }
    const parts = [`<h1>${escapeHtml(title)}</h1>`];
    let list = null; // 'ul' while inside a bullet list
    const closeList = () => {
        if (list) parts.push(`</${list}>`);
        list = null;
    };
    for (const line of lines) {
        // Bullets become a real list; numbered lines stay literal text so the original numbers are kept verbatim.
        const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
        if (bullet) {
            if (!list) {
                parts.push('<ul>');
                list = 'ul';
            }
            parts.push(`<li>${inlineMarkdown(bullet[1])}</li>`);
            continue;
        }
        closeList();
        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
            const level = Math.min(3, heading[1].length + 1); // h1 is reserved for the note title
            parts.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            parts.push('<div>———</div>');
        } else if (line.trim() === '') {
            parts.push('<div><br></div>');
        } else {
            parts.push(`<div>${inlineMarkdown(line)}</div>`);
        }
    }
    closeList();
    return `<div>${parts.join('')}</div>`;
}

/** Apple Notes plaintext() starts with the title line; strip it. */
function stripLeadingTitle(plaintext, title) {
    const text = String(plaintext || '');
    const nl = text.indexOf('\n');
    const first = nl === -1 ? text : text.slice(0, nl);
    if (first.trim() === String(title || '').trim()) return nl === -1 ? '' : text.slice(nl + 1).replace(/^\n+/, '');
    return text;
}

function cleanTitleOf(title) {
    return String(title || 'Untitled Note').replace(/\s+/g, ' ').trim().slice(0, 180) || 'Untitled Note';
}

// ---------------------------------------------------------------------------
// Public API (same exports / return shapes as the former Supabase version)
// ---------------------------------------------------------------------------

async function insertNote({ title, content, folder, source = 'letterly' }) {
    const cleanTitle = cleanTitleOf(title);
    const targetFolder = String(folder || 'Notes').trim() || 'Notes';
    try {
        const res = runJxa(
            `function run(argv) {
    const input = readInput(argv[0]);
    const Notes = Application('Notes');
    const folder = resolveFolder(Notes, input.folder, true);
    const note = Notes.Note({ body: input.body });
    folder.notes.push(note);
    return JSON.stringify({ id: String(note.id()), title: String(note.name()), folder: String(folder.name()) });
}`,
            { folder: targetFolder, body: markdownToNotesHtml(cleanTitle, content) }
        );
        if (!res || !res.id) return null;
        const now = new Date().toISOString();
        return {
            id: res.id,
            title: cleanTitle,
            content: String(content || ''),
            folder: res.folder || targetFolder,
            source,
            created_at: now,
            updated_at: now,
        };
    } catch (e) {
        console.error('[Vault Notes] Apple Notes insert failed:', e.message);
        return null;
    }
}

/** Most recently modified active note with this exact name (optionally in `folder`), or null. */
async function findNoteByTitle(title, folder = null) {
    if (!title) return null;
    try {
        const res = runJxa(
            `function run(argv) {
    const input = readInput(argv[0]);
    const Notes = Application('Notes');
    let best = null;
    let bestTime = -Infinity;
    for (const n of notesByTitle(Notes, input.title)) {
        const f = folderName(n);
        if (input.folder && f !== input.folder) continue;
        let t = 0;
        try { t = n.modificationDate().getTime(); } catch (e) {}
        if (t >= bestTime) { best = { n: n, f: f }; bestTime = t; }
    }
    if (!best) return 'null';
    return JSON.stringify({ id: String(best.n.id()), title: String(best.n.name()), plaintext: String(best.n.plaintext() || ''), folder: best.f });
}`,
            { title: String(title), folder: folder || null }
        );
        if (!res || !res.id) return null;
        return { id: res.id, title: String(title), content: stripLeadingTitle(res.plaintext, String(title)), folder: res.folder };
    } catch (e) {
        console.error('[Vault Notes] Apple Notes lookup failed:', e.message);
        return null;
    }
}

/** True if any active Apple Note (optionally in `folder`) contains the marker (e.g. "[Letterly #123]"). */
async function noteMarkerExists(marker, folder = null) {
    if (!marker) return false;
    try {
        const res = runJxa(
            `function run(argv) {
    const input = readInput(argv[0]);
    const Notes = Application('Notes');
    let candidates;
    try { candidates = Notes.notes.whose({ plaintext: { _contains: input.marker } })(); }
    catch (e) { candidates = Notes.notes(); }
    for (const n of candidates) {
        if (!isActive(n)) continue;
        if (input.folder && folderName(n) !== input.folder) continue;
        if (String(n.plaintext() || '').indexOf(input.marker) !== -1) return 'true';
    }
    return 'false';
}`,
            { marker: String(marker), folder: folder || null }
        );
        return res === true;
    } catch (e) {
        console.error('[Vault Notes] Apple Notes marker check failed:', e.message);
        return false;
    }
}

function l10Header(l10Type) {
    return l10Type === 'leadership'
        ? '# Leadership L10 — Running Agenda\n_Wednesdays 12:00–13:30 · Verbatim items captured from Letterly_\n'
        : '# Program L10 — Running Agenda\n_Tuesdays · Verbatim items captured from Letterly_\n';
}

async function getL10AgendaNote(l10Type, { createIfMissing = true } = {}) {
    const title = L10_AGENDA_TITLES[l10Type];
    if (!title) return null;
    const existing = await findNoteByTitle(title, L10_FOLDER);
    if (existing || !createIfMissing) return existing;
    return insertNote({ title, content: l10Header(l10Type), folder: L10_FOLDER, source: 'letterly' });
}

/** Append a verbatim line to the running L10 agenda note in Apple Notes (creating it if needed). */
async function appendToL10Agenda(l10Type, verbatimText, { dateStr = todayEastern(), marker = '' } = {}) {
    const title = L10_AGENDA_TITLES[l10Type];
    if (!title) return null;
    // Verbatim text is escaped only (no Markdown interpretation) so Justin's words land exactly as spoken.
    const lineHtml = `<div>• <b>[${escapeHtml(dateStr)} — Letterly Verbatim]:</b> ${escapeHtml(verbatimText)}${
        marker ? ` ${escapeHtml(marker)}` : ''
    }</div>`;
    try {
        const res = runJxa(
            `function run(argv) {
    const input = readInput(argv[0]);
    const Notes = Application('Notes');
    let note = null;
    let bestTime = -Infinity;
    for (const n of notesByTitle(Notes, input.title)) {
        if (folderName(n) !== input.folder) continue;
        let t = 0;
        try { t = n.modificationDate().getTime(); } catch (e) {}
        if (t >= bestTime) { note = n; bestTime = t; }
    }
    if (!note) {
        const folder = resolveFolder(Notes, input.folder, true);
        const created = Notes.Note({ body: input.headerBody });
        folder.notes.push(created);
        note = created;
    }
    let appended = false;
    if (!input.marker || String(note.plaintext() || '').indexOf(input.marker) === -1) {
        const body = String(note.body() || '');
        const idx = body.lastIndexOf('</body>');
        note.body = idx === -1 ? body + input.lineHtml : body.slice(0, idx) + input.lineHtml + body.slice(idx);
        appended = true;
    }
    return JSON.stringify({ id: String(note.id()), title: String(note.name()), plaintext: String(note.plaintext() || ''), folder: folderName(note), appended: appended });
}`,
            {
                title,
                folder: L10_FOLDER,
                marker: marker || '',
                lineHtml,
                headerBody: markdownToNotesHtml(title, l10Header(l10Type)),
            }
        );
        if (!res || !res.id) return null;
        return {
            id: res.id,
            title,
            content: stripLeadingTitle(res.plaintext, title),
            folder: res.folder,
            appended: res.appended,
        };
    } catch (e) {
        console.error('[Vault Notes] L10 agenda append failed:', e.message);
        return null;
    }
}

function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
}

/** Write a 100% verbatim training transcript into the Training-Agent references corpus. */
function writeTrainingTranscript({ id, title, verbatimText, dateStr = todayEastern() }) {
    try {
        ensureDir(TRAINER_TRANSCRIPTS_DIR);
        const filePath = path.join(TRAINER_TRANSCRIPTS_DIR, `letterly-${id}-${slugify(title)}.md`);
        const body = `# ${title}\n\n- Source: Letterly #${id}\n- Captured: ${dateStr}\n- Fidelity: verbatim (speech-to-text spelling fixes only)\n\n---\n\n${verbatimText}\n`;
        fs.writeFileSync(filePath, body);
        return filePath;
    } catch (e) {
        console.error('[Vault Notes] Failed writing training transcript:', e.message);
        return null;
    }
}

module.exports = {
    TRAINER_REFERENCES_DIR,
    TRAINER_TRANSCRIPTS_DIR,
    TRAINER_DAILY_BRIEFS_DIR,
    L10_FOLDER,
    L10_AGENDA_TITLES,
    slugify,
    todayEastern,
    insertNote,
    findNoteByTitle,
    noteMarkerExists,
    getL10AgendaNote,
    appendToL10Agenda,
    ensureDir,
    writeTrainingTranscript,
};
