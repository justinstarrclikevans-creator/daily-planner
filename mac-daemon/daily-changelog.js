'use strict';

/**
 * Concise Daily Changelog / K2 Daily Digest.
 *
 * Scans the last 24h (or a full America/New_York day with --date=YYYY-MM-DD):
 *   - important git commits in Turn90, ToDo App, SYNAPSE App, Training-Agent, Assistant, LiturgyApp
 *   - substantive executed Supabase agent_jobs (excluding routine briefs, scouts, and single drafts)
 *   - deduplicated new/updated SOPs & docs (excluding routine report exports and self-referential logs)
 * and renders a quick executive overview of important changes plus items needing attention.
 *
 * Delivery: a read-only `daily_changelog` agent_jobs card at the top of Trello "🎯 Today (Max 5)" (exactly like
 * the Daily Liturgy) — checking it off / moving it to Done acknowledges it. Scheduled 6:30 PM ET in sync.js.
 *
 * CLI:
 *   node daily-changelog.js --preview [--date=YYYY-MM-DD]   → print markdown, ZERO writes
 *   node daily-changelog.js --post-now [--date=YYYY-MM-DD]  → stage/upsert today's card
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const TZ = 'America/New_York';
const JOB_TYPE = 'daily_changelog';
const HOME = os.homedir();
const REPOS = Object.freeze([
    { name: 'Turn90', dir: path.join(HOME, 'Desktop', 'Turn90'), area: 'Turn90' },
    { name: 'Training-Agent', dir: path.join(HOME, 'Desktop', 'Training-Agent'), area: 'Turn90' },
    { name: 'ToDo App', dir: path.join(HOME, 'Desktop', 'ToDo App'), area: 'Executive Command & Automations' },
    { name: 'Assistant', dir: path.join(HOME, 'Desktop', 'Assistant'), area: 'Executive Command & Automations' },
    { name: 'LiturgyApp', dir: path.join(HOME, 'LiturgyApp'), area: 'Executive Command & Automations' },
    { name: 'SYNAPSE App', dir: path.join(HOME, 'Desktop', 'SYNAPSE App'), area: '843FC & SYNAPSE' },
    { name: 'SYNAPSE_Dojo_PWA', dir: path.join(HOME, 'Desktop', 'SYNAPSE_Dojo_PWA'), area: '843FC & SYNAPSE' },
    { name: 'SYNAPSE_LMS_Package', dir: path.join(HOME, 'Desktop', 'SYNAPSE_LMS_Package'), area: '843FC & SYNAPSE' },
    { name: 'SYNAPSE', dir: path.join(HOME, 'Desktop', 'SYNAPSE'), area: '843FC & SYNAPSE' },
]);
const DOC_DIRS = Object.freeze([
    { dir: path.join(HOME, 'Desktop'), depth: 0 },
    { dir: path.join(HOME, 'Desktop', 'Apricot Replacement'), depth: 3 },
    { dir: path.join(HOME, 'Desktop', 'Trades'), depth: 3 },
    { dir: path.join(HOME, 'Desktop', '843'), depth: 3 },
    { dir: path.join(HOME, 'Desktop', 'Programs'), depth: 3 },
    { dir: path.join(HOME, 'Desktop', 'AI & Systems'), depth: 3 },
    { dir: path.join(HOME, 'Desktop', 'Turn90', 'docs', 'program-materials-2026-12'), depth: 3 },
]);
const AREAS = Object.freeze(['Turn90', 'Executive Command & Automations', '843FC & SYNAPSE', 'Documents & SOPs']);
const SKIP_JOB_TYPES = new Set([
    'liturgy_brief',
    JOB_TYPE,
    'training_brief',
    'l10_brief',
    'friday_admin_brief',
    'friday_lscmi_brief',
    'report_dispatch',
    'email_draft',
    'gmail_draft',
    'slack_draft',
    'social_reply',
]);
const SKIP_JOB_TITLE_RES = [/\b(?:daily scout|weekly ultra)\b/i];
const HIGH_IMPACT_RE = /\b(?:security|auth|rls|cve|vuln|pay(?:roll)?|sign-?off|cutover|migration|schema|deploy|release|breaking)\b|\bv\d+\.\d+(?:\.\d+)?\b|^version\s+\d+\.\d+/i;
const LOW_SIGNAL_SUBJECT_RE = /^(?:wip|merge\b|bump\b|lint\b|typo\b|format\b)|^(?:chore|style|test|tests|ci|build)(?:\([^)]*\))?!?:|^docs\((?:context|changelog|todo|notes|rerun|readme)\):|\b(?:sync|update|refresh|record|untrack)\b.*\b(?:fallback-(?:todos|calendar)|state\.json|context\.md|gitignore|snapshot|lockfile)\b/i;
const DOC_NOISE_RE = /(?:change_?log|daily_?digest|skillcat_supervision_report|turn90_combined_report|first_shift_pay_report)/i;
const AREA_SHORT_LABELS = Object.freeze({
    Turn90: 'Turn90',
    'Executive Command & Automations': 'Automations',
    '843FC & SYNAPSE': '843FC & SYNAPSE',
});
const TURN90_JOB_TYPES = new Set(['training_brief', 'l10_brief', 'friday_lscmi_brief', 'report_dispatch', 'director_rule_proposal', 'knowledge_rule_save']);
const BANNED_TERMS_RE = /\b(sponsorships?|sponsors?|sponsored|backline)\b/gi;

// ---------------------------------------------------------------------------
// Time window helpers
// ---------------------------------------------------------------------------
function etDay(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** UTC Date of 00:00 America/New_York on dateIso (handles EST/EDT). */
function etMidnight(dateIso) {
    for (const off of ['-05:00', '-04:00']) {
        const d = new Date(`${dateIso}T00:00:00${off}`);
        const hour = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(d);
        if (hour === '00' && etDay(d) === dateIso) return d;
    }
    return new Date(`${dateIso}T05:00:00Z`);
}

function resolveWindow({ date = null, now = new Date() } = {}) {
    if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD (got "${date}")`);
        const start = etMidnight(date);
        const next = new Date(start.getTime() + 36 * 3600_000);
        return { start, end: etMidnight(etDay(next)), dateIso: date };
    }
    return { start: new Date(now.getTime() - 24 * 3600_000), end: now, dateIso: etDay(now) };
}

function fmtEt(d, withTime = true) {
    return d.toLocaleString('en-US', {
        timeZone: TZ,
        weekday: withTime ? undefined : 'short',
        month: 'short',
        day: 'numeric',
        ...(withTime ? { hour: 'numeric', minute: '2-digit' } : { year: 'numeric' }),
    });
}

function sanitize(text) {
    return String(text || '')
        .replace(BANNED_TERMS_RE, 'community support')
        .replace(/\s+/g, ' ')
        .trim();
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------
function gitLog(repo, { start, end }) {
    return new Promise((resolve) => {
        // Missing dirs / non-git dirs are silently skipped (not a scan error).
        if (!fs.existsSync(repo.dir) || !fs.existsSync(path.join(repo.dir, '.git'))) return resolve({ repo, commits: [], skippedNotGit: true });
        execFile(
            'git',
            ['-C', repo.dir, 'log', '--all', '--no-merges', `--since=${start.toISOString()}`, `--until=${end.toISOString()}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%cI'],
            { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => {
                if (err) return resolve({ repo, commits: [], error: err.message });
                const seen = new Set();
                const commits = String(stdout || '')
                    .split('\n')
                    .filter(Boolean)
                    .map((line) => {
                        const [hash, subject, author, at] = line.split('\x1f');
                        return { hash, subject, author, at };
                    })
                    .filter((c) => c.hash && !seen.has(c.hash) && seen.add(c.hash));
                resolve({ repo, commits });
            }
        );
    });
}

async function fetchSupabaseActivity(sb, { start, end }) {
    if (!sb) return { jobs: [], tasks: [], errors: ['no_supabase'] };
    const errors = [];
    let jobs = [];
    let tasks = [];
    try {
        const { data, error } = await sb
            .from('agent_jobs')
            .select('id, job_type, title, executed_at, execution_result, output_payload')
            .eq('status', 'executed')
            .gte('executed_at', start.toISOString())
            .lt('executed_at', end.toISOString())
            .order('executed_at', { ascending: true })
            .limit(200);
        if (error) throw new Error(error.message);
        jobs = (data || []).filter((j) => !SKIP_JOB_TYPES.has(j.job_type) && !j.execution_result?.noNewSessions && !j.execution_result?.autoArchivedSuperseded);
    } catch (e) {
        errors.push(`agent_jobs: ${e.message}`);
    }
    try {
        const { data, error } = await sb
            .from('tasks')
            .select('id, title, list_name, updated_at')
            .eq('status', 'completed')
            .gte('updated_at', start.toISOString())
            .lt('updated_at', end.toISOString())
            .order('updated_at', { ascending: true })
            .limit(200);
        if (error) throw new Error(error.message);
        tasks = data || [];
    } catch (e) {
        errors.push(`tasks: ${e.message}`);
    }
    return { jobs, tasks, errors };
}

function scanDocs({ start, end }, dirs = DOC_DIRS) {
    const out = [];
    const walk = (dir, depth) => {
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of entries) {
            if (ent.name.startsWith('.') || ent.name.startsWith('~$')) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (depth > 0 && ent.name !== 'node_modules') walk(full, depth - 1);
                continue;
            }
            if (!/\.(pdf|docx)$/i.test(ent.name)) continue;
            try {
                const st = fs.statSync(full);
                const t = Math.max(st.mtimeMs, st.birthtimeMs || 0);
                if (t >= start.getTime() && t < end.getTime()) {
                    out.push({ path: full, name: ent.name, created: (st.birthtimeMs || 0) >= start.getTime(), at: new Date(t) });
                }
            } catch {
                /* vanished */
            }
        }
    };
    for (const { dir, depth } of dirs) walk(dir, depth);
    const seen = new Set();
    return out.filter((f) => !seen.has(f.path) && seen.add(f.path)).sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------------------
// Antigravity (K2) chats
// ---------------------------------------------------------------------------
const QA_HEADLESS_RE = /^QA review the uncommitted changes in the .+ repo made by Claude Code/i;
const SCHEDULED_AUTOMATION_RES = [/^Run the weekly Saturday Google AI Ultra/i];

function cleanUserAsk(content) {
    const raw = String(content || '');
    const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw);
    const text = m
        ? m[1]
        : raw
              .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
              .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
              .replace(/^\s*\[plan review\][\s\S]*/i, '');
    return text.replace(/\s+/g, ' ').trim();
}

function hasToolCalls(entry) {
    const tc = entry && entry.tool_calls;
    if (!tc) return false;
    if (Array.isArray(tc)) return tc.length > 0;
    if (typeof tc === 'string') return tc.trim().length > 0 && tc.trim() !== '[]';
    return true;
}

function callsAskQuestion(entry) {
    const tc = entry && entry.tool_calls;
    if (!tc) return false;
    if (Array.isArray(tc)) return tc.some((c) => c && (c.name === 'ask_question' || c.function?.name === 'ask_question'));
    return /ask_question/.test(typeof tc === 'string' ? tc : JSON.stringify(tc));
}

function clipText(text, n) {
    const t = String(text || '');
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

function summarizeOutcome(content) {
    const lines = String(content || '')
        .replace(/\[([^\]]*)\]\(file:\/\/[^)]*\)/g, '$1')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .split('\n')
        .map((l) => l.replace(/^\s*#{1,6}\s*/, '').replace(/^\s*(?:[-*•]|\d+\.)\s+/, '').trim())
        .filter((l) => l && !/^[-=_*]{3,}$/.test(l));
    const first = lines[0] || '';
    const sentence = (/^(.+?[.!?])(?:\s|$)/.exec(first) || [null, first])[1];
    return clipText(sentence.trim(), 140);
}

function scanAntigravityChats(window, { brainDir = path.join(HOME, '.gemini', 'antigravity', 'brain'), maxFileBytes = 25 * 1024 * 1024 } = {}) {
    let convDirs = [];
    try {
        if (!fs.existsSync(brainDir)) return [];
        convDirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
        return [];
    }
    const startMs = window.start.getTime();
    const endMs = window.end.getTime();
    const out = [];
    for (const d of convDirs) {
        const file = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        let st;
        try {
            st = fs.statSync(file);
        } catch {
            continue;
        }
        if (!st.isFile() || st.size === 0 || st.size > maxFileBytes || st.mtimeMs < startMs - 60_000) continue;
        let raw;
        try {
            raw = fs.readFileSync(file, 'utf8');
        } catch {
            continue;
        }
        const entries = [];
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            try {
                entries.push(JSON.parse(line));
            } catch {
                /* partial / mid-write line */
            }
        }
        const isUser = (e) => e && e.type === 'USER_INPUT' && e.source === 'USER_EXPLICIT';
        const userIdxs = [];
        entries.forEach((e, i) => isUser(e) && userIdxs.push(i));
        if (!userIdxs.length) continue; // subagent child transcript

        const asks = userIdxs.map((i) => ({ i, text: cleanUserAsk(entries[i].content), at: entries[i].created_at ? new Date(entries[i].created_at) : null }));
        const firstAskRaw = asks.find((a) => a.text);
        if (!firstAskRaw) continue;
        if (QA_HEADLESS_RE.test(firstAskRaw.text)) continue;
        const isScheduledAutomation = SCHEDULED_AUTOMATION_RES.some((re) => re.test(firstAskRaw.text));

        const inWindow = asks.filter((a) => {
            const t = a.at && !Number.isNaN(a.at.getTime()) ? a.at.getTime() : st.mtimeMs;
            return t >= startMs && t < endMs;
        });
        if (!inWindow.length) continue;

        const lastUserIdx = userIdxs[userIdxs.length - 1];
        let lastFinalIdx = -1;
        let lastAskQuestionIdx = -1;
        for (let i = lastUserIdx + 1; i < entries.length; i++) {
            const e = entries[i];
            if (!e || e.type !== 'PLANNER_RESPONSE') continue;
            if (callsAskQuestion(e)) lastAskQuestionIdx = i;
            if (!hasToolCalls(e) && String(e.content || '').trim().length > 0) lastFinalIdx = i;
        }
        const awaitingAnswer = lastAskQuestionIdx > lastFinalIdx;
        const done = lastFinalIdx >= 0 && !awaitingAnswer;
        const outcome = done ? summarizeOutcome(entries[lastFinalIdx].content) : '';

        const datedAsks = asks.filter((a) => a.text);
        const latest = [...inWindow].reverse().find((a) => a.text) || datedAsks[datedAsks.length - 1];
        const lastTimes = inWindow.map((a) => (a.at && !Number.isNaN(a.at.getTime()) ? a.at.getTime() : st.mtimeMs));
        out.push({
            id: d.name,
            firstAsk: firstAskRaw.text,
            latestAsk: latest ? latest.text : firstAskRaw.text,
            turnCountInWindow: inWindow.length,
            totalUserTurns: userIdxs.length,
            status: done ? 'done' : 'open',
            isScheduledAutomation,
            outcomeSummary: done ? outcome || 'Completed' : 'In progress / awaiting follow-up in Antigravity',
            lastActiveAt: new Date(Math.max(...lastTimes, 0)),
        });
    }
    return out.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
}

// ---------------------------------------------------------------------------
// Open loops: pending approvals, dirty repos, CONTEXT.md open items
// ---------------------------------------------------------------------------
async function fetchPendingApprovals(sb) {
    if (!sb) return { count: 0, items: [], error: 'no_supabase' };
    try {
        const { data, error } = await sb
            .from('agent_jobs')
            .select('id, job_type, title, created_at, output_payload')
            .eq('status', 'needs_approval')
            .not('job_type', 'in', '(liturgy_brief,daily_changelog)')
            .order('created_at', { ascending: false })
            .limit(25);
        if (error) throw new Error(error.message);
        return { count: (data || []).length, items: data || [] };
    } catch (e) {
        return { count: 0, items: [], error: `pending_approvals: ${e.message || e}` };
    }
}

const DIRTY_NOISE_RE = /(?:^|\/)(?:mac-daemon\/state\.json|render-webapp\/src\/lib\/fallback-(?:calendar|todos)\.json|\.DS_Store)$/;

function gitStatus(repo) {
    return new Promise((resolve) => {
        execFile('git', ['-C', repo.dir, 'status', '--porcelain'], { timeout: 8_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
            if (err) return resolve(null);
            let modifiedCount = 0;
            let untrackedCount = 0;
            for (const line of String(stdout || '').split('\n')) {
                if (!line.trim()) continue;
                let file = line.slice(3).trim().replace(/^"|"$/g, '');
                if (file.includes(' -> ')) file = file.split(' -> ').pop();
                if (DIRTY_NOISE_RE.test(file)) continue;
                if (line.startsWith('??')) untrackedCount++;
                else modifiedCount++;
            }
            resolve({ name: repo.name, modifiedCount, untrackedCount, totalFiles: modifiedCount + untrackedCount });
        });
    });
}

async function scanDirtyRepos(repos = REPOS) {
    const existing = (repos || []).filter((r) => r && r.dir && fs.existsSync(path.join(r.dir, '.git')));
    const results = await Promise.all(existing.map(gitStatus));
    return results.filter((r) => r && r.totalFiles > 0);
}

function readContextOpenFlags(contextPath = path.join(HOME, 'Desktop', 'Assistant', 'CONTEXT.md')) {
    let text;
    try {
        if (!fs.existsSync(contextPath)) return [];
        text = fs.readFileSync(contextPath, 'utf8');
    } catch {
        return [];
    }
    const lines = text.split('\n');
    const startIdx = lines.findIndex((l) => /^\s*-\s+\*\*Open Items(?:\s*&\s*[^*]+)?:\*\*/i.test(l));
    if (startIdx === -1) return [];
    const baseIndent = lines[startIdx].search(/\S/);
    const items = [];
    for (let i = startIdx + 1; i < lines.length && items.length < 4; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const indent = line.search(/\S/);
        if (indent <= baseIndent || /^\s*#/.test(line)) break;
        const m = /^\s*[-*]\s+(.*)$/.exec(line);
        if (!m) continue;
        const body = m[1].trim();
        if (/\(Resolved\b/i.test(body)) continue;
        const bold = /^\*\*(.+?)\*\*/.exec(body);
        const title = (bold ? bold[1] : body).replace(/[:\s]+$/, '').trim();
        if (title) items.push(title);
    }
    return items;
}

async function fetchOpenLoops(sb, repos = REPOS, { contextPath } = {}) {
    const errors = [];
    const [pendingApprovals, dirtyRepos, contextOpenItems] = await Promise.all([
        fetchPendingApprovals(sb),
        scanDirtyRepos(repos).catch((e) => {
            errors.push(`dirty_repos: ${e.message || e}`);
            return [];
        }),
        Promise.resolve()
            .then(() => (contextPath === undefined ? readContextOpenFlags() : readContextOpenFlags(contextPath)))
            .catch((e) => {
                errors.push(`context_md: ${e.message || e}`);
                return [];
            }),
    ]);
    if (pendingApprovals.error) errors.push(pendingApprovals.error);
    return { pendingApprovals, dirtyRepos, contextOpenItems, errors };
}

// ---------------------------------------------------------------------------
// Grouping + markdown
// ---------------------------------------------------------------------------
function areaForJob(job) {
    const text = `${job.title || ''} ${job.output_payload?.ventureName || ''}`;
    if (/\b843\s?fc\b|synapse|crowded/i.test(text)) return '843FC & SYNAPSE';
    if (TURN90_JOB_TYPES.has(job.job_type) || /turn\s?90|turnninety|first shift|reentry|center ops/i.test(text)) return 'Turn90';
    return 'Executive Command & Automations';
}

function areaForTask(task) {
    const text = `${task.title || ''} ${task.list_name || ''}`;
    if (/\b843\s?fc\b|synapse/i.test(text)) return '843FC & SYNAPSE';
    if (/turn\s?90|turnninety|first shift|reentry|apricot|center/i.test(text)) return 'Turn90';
    return 'Executive Command & Automations';
}

function areaForCommit(repo, commit) {
    if (repo.name === 'ToDo App' && /\b843\s?fc\b|crowded/i.test(commit.subject)) return '843FC & SYNAPSE';
    return repo.area;
}

function jobVerb(job) {
    const a = job.execution_result?.action || '';
    if (/sent|dispatched|published|scheduled/.test(a)) return a.replace(/_/g, ' ');
    return 'done';
}

const MAX_COMMITS_PER_AREA = 3;
const MAX_JOBS_PER_AREA = 2;

function isImportantCommit(commit) {
    const subject = String(commit?.subject || '').trim();
    if (!subject) return false;
    if (HIGH_IMPACT_RE.test(subject)) return true;
    if (LOW_SIGNAL_SUBJECT_RE.test(subject)) return false;
    return true;
}

function cleanCommitSubject(subject) {
    let s = String(subject || '').trim();
    if (!/^version\s+\d/i.test(s)) {
        s = s.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '');
    }
    s = sanitize(s);
    if (/^[a-z]/.test(s)) s = s[0].toUpperCase() + s.slice(1);
    return clipText(s, 130);
}

function commitPriority(commit) {
    const subject = String(commit?.subject || '').trim();
    if (HIGH_IMPACT_RE.test(subject)) return 3;
    if (/^(?:fix|feat)(?:\([^)]*\))?!?:/i.test(subject) || /^version\s+\d/i.test(subject)) return 2;
    return 1;
}

function isImportantJob(job) {
    if (!job || SKIP_JOB_TYPES.has(job.job_type)) return false;
    if (job.job_type === 'rerun_coworker' && SKIP_JOB_TITLE_RES.some((re) => re.test(String(job.title || '')))) return false;
    return true;
}

function dedupeImportantDocs(docs) {
    const seen = new Set();
    const out = [];
    for (const f of docs || []) {
        const base = path.basename(String(f?.name || f?.path || ''));
        if (!base || DOC_NOISE_RE.test(base)) continue;
        const stem = base.replace(/\.(pdf|docx)$/i, '').replace(/\s+\d+$/, '');
        const key = stem.toLowerCase().replace(/[_\s\-.,;:!?()[\]{}]+/g, ' ').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const displayName = sanitize(stem.replace(/_/g, ' '));
        out.push({ ...f, key, displayName });
    }
    return out;
}

async function buildDailyChangelog({ date = null, now = new Date(), supabase: sbIn, repos = REPOS, docDirs = DOC_DIRS, brainDir, contextPath } = {}) {
    const window = resolveWindow({ date, now });
    const sb = sbIn === undefined ? require('./supabase').supabase : sbIn;
    const [gitResults, activity, openLoops] = await Promise.all([
        Promise.all(repos.map((r) => gitLog(r, window))),
        fetchSupabaseActivity(sb, window),
        fetchOpenLoops(sb, repos, { contextPath }),
    ]);
    const docs = scanDocs(window, docDirs);
    const chatErrors = [];
    let chats = [];
    try {
        chats = scanAntigravityChats(window, brainDir ? { brainDir } : {});
    } catch (e) {
        chatErrors.push(`antigravity_chats: ${e.message || e}`);
    }

    const importantCommitGroups = Object.fromEntries(AREAS.map((a) => [a, []]));
    for (const { repo, commits } of gitResults) {
        for (const c of commits) {
            if (!isImportantCommit(c)) continue;
            const cleaned = cleanCommitSubject(c.subject);
            if (!cleaned) continue;
            importantCommitGroups[areaForCommit(repo, c)].push({
                text: cleaned,
                norm: cleaned.toLowerCase(),
                priority: commitPriority(c),
                at: c.at || '',
            });
        }
    }

    const importantJobGroups = Object.fromEntries(AREAS.map((a) => [a, []]));
    for (const j of activity.jobs) {
        if (!isImportantJob(j)) continue;
        importantJobGroups[areaForJob(j)].push(j);
    }

    const uniqueDocs = dedupeImportantDocs(docs);
    const buckets = Object.fromEntries(AREAS.map((a) => [a, { commits: [], jobs: [], tasks: [], docs: [] }]));
    const importantBullets = [];
    let commitCount = 0;
    let jobCount = 0;

    for (const area of ['Turn90', 'Executive Command & Automations', '843FC & SYNAPSE']) {
        const shortArea = AREA_SHORT_LABELS[area] || area;

        // Deduplicate & prioritize important commits (max 3 per area, no hashes).
        const seenNorm = new Set();
        const dedupedCommits = importantCommitGroups[area]
            .sort((a, b) => b.priority - a.priority || String(b.at).localeCompare(String(a.at)))
            .filter((c) => !seenNorm.has(c.norm) && seenNorm.add(c.norm));
        commitCount += dedupedCommits.length;
        const shownCommits = dedupedCommits.slice(0, MAX_COMMITS_PER_AREA);
        const extraCommits = dedupedCommits.length - shownCommits.length;
        shownCommits.forEach((c, idx) => {
            const suffix = idx === shownCommits.length - 1 && extraCommits > 0 ? ` _(+${extraCommits} more)_` : '';
            const line = `${c.text}${suffix}`;
            buckets[area].commits.push(line);
            importantBullets.push(`- **${shortArea}:** ${line}`);
        });

        // Collapse blog_post jobs and keep up to 2 substantive job bullets per area.
        const areaJobs = importantJobGroups[area];
        const blogJobs = areaJobs.filter((j) => j.job_type === 'blog_post');
        const otherJobs = areaJobs.filter((j) => j.job_type !== 'blog_post');
        const jobLines = [];
        if (blogJobs.length > 1) {
            jobLines.push(`Published/scheduled ${blogJobs.length} blog posts`);
        } else if (blogJobs.length === 1) {
            jobLines.push(`Published blog post: ${clipText(sanitize(blogJobs[0].title || 'Untitled'), 95)}`);
        }
        for (const j of otherJobs) {
            jobLines.push(clipText(sanitize(j.title || j.job_type), 110));
        }
        jobCount += areaJobs.length;
        for (const line of jobLines.slice(0, MAX_JOBS_PER_AREA)) {
            buckets[area].jobs.push(line);
            importantBullets.push(`- **${shortArea}:** ${line}`);
        }
    }

    // Single consolidated bullet for important Docs & SOPs.
    if (uniqueDocs.length > 0) {
        const topNames = uniqueDocs.slice(0, 3).map((d) => d.displayName);
        const extraDocs = uniqueDocs.length - topNames.length;
        const docLine = `${topNames.join(', ')}${extraDocs > 0 ? ` _(+${extraDocs} more)_` : ''}`;
        buckets['Documents & SOPs'].docs.push(docLine);
        importantBullets.push(`- **Docs & SOPs:** ${docLine}`);
    }

    const sections = Object.fromEntries(AREAS.map((a) => [a, [...buckets[a].commits, ...buckets[a].jobs, ...buckets[a].docs]]));

    const { pendingApprovals, dirtyRepos, contextOpenItems } = openLoops;
    const openChats = chats.filter((c) => c.status !== 'done');
    const dateLabel = fmtEt(date ? new Date(window.start.getTime() + 12 * 3600_000) : window.end, false);
    const title = `K2 Daily Digest — ${dateLabel}`;
    const total = importantBullets.length;
    const lines = [
        `## 🤖 ${title}`,
        `_Quick overview · ${total} important change(s)${pendingApprovals.count ? ` · ${pendingApprovals.count} 1-tap approval(s) waiting` : ''}_`,
    ];

    // 1. Important Changes (quick executive overview — no completed tasks, minor commits, or chat spam)
    lines.push('', '### ⭐ Important Changes');
    if (!importantBullets.length) {
        lines.push('- _No major code, automation, or SOP changes recorded today._');
    } else {
        lines.push(...importantBullets);
    }

    // 2. Needs Attention (compact, max 3 bullets)
    lines.push('', '### 👀 Needs Attention');
    const attentionLines = [];
    if (pendingApprovals.count > 0) {
        const top = pendingApprovals.items.slice(0, 3).map((j) => clipText(sanitize(j.title || j.job_type), 65));
        const more = pendingApprovals.count > 3 ? ` _(+${pendingApprovals.count - 3} more)_` : '';
        attentionLines.push(`- 🔔 **${pendingApprovals.count} 1-Tap Approval(s) waiting:** ${top.join('; ')}${more}`);
    }
    if (dirtyRepos.length > 0) {
        attentionLines.push(`- 🔧 **Uncommitted repo work:** ${dirtyRepos.map((r) => `**${r.name}** (${r.totalFiles} file${r.totalFiles === 1 ? '' : 's'})`).join(' · ')}`);
    }
    if (contextOpenItems.length > 0) {
        attentionLines.push(`- 📌 **Open flags:** ${contextOpenItems.slice(0, 3).map((i) => clipText(sanitize(i), 75)).join(' · ')}`);
    }
    if (!attentionLines.length) {
        lines.push('- ✅ **Inbox & repos clear** (0 approvals waiting).');
    } else {
        lines.push(...attentionLines);
    }

    const repoErrors = gitResults.filter((g) => g.error).map((g) => `${g.repo.name}: ${g.error}`);
    return {
        title,
        markdown: lines.join('\n'),
        sections,
        counts: {
            commits: commitCount,
            jobs: jobCount,
            tasks: 0,
            docs: uniqueDocs.length,
            total,
            chats: chats.length,
            openChats: openChats.length,
            pendingApprovals: pendingApprovals.count,
            dirtyRepos: dirtyRepos.length,
        },
        dateIso: window.dateIso,
        window: { start: window.start.toISOString(), end: window.end.toISOString() },
        errors: [...repoErrors, ...activity.errors, ...chatErrors, ...openLoops.errors.filter((e) => e !== 'no_supabase')],
        chats,
        openLoops,
    };
}

/**
 * Stage / upsert today's read-only `daily_changelog` card (needs_approval → Trello "Today" top).
 * Prior days' unacknowledged changelog cards are archived (rejected) so "Today" never piles up.
 */
async function stageDailyChangelog({ date = null, supabase: sbIn, now = new Date() } = {}) {
    const sb = sbIn === undefined ? require('./supabase').supabase : sbIn;
    if (!sb) return { skipped: true, reason: 'no_supabase' };
    const log = await buildDailyChangelog({ date, now, supabase: sb });
    const dateIso = log.dateIso;
    const dateLabel = log.title.replace(/^(?:K2 Daily Digest|Daily Changelog) — /, '');
    const nowIso = new Date().toISOString();
    const payload = { changelogDate: dateIso, dateLabel, counts: log.counts, window: log.window, ...(log.errors.length ? { scanErrors: log.errors } : {}) };

    const { data: existing, error: exErr } = await sb
        .from('agent_jobs')
        .select('id, status, output_payload')
        .eq('job_type', JOB_TYPE)
        .eq('output_payload->>changelogDate', dateIso)
        .in('status', ['needs_approval', 'approved', 'executed'])
        .limit(1);
    if (exErr) throw new Error(exErr.message);

    // Archive older unacknowledged changelog cards.
    await sb
        .from('agent_jobs')
        .update({ status: 'rejected', execution_result: { autoArchivedSuperseded: true, supersededOn: dateIso }, updated_at: nowIso })
        .eq('job_type', JOB_TYPE)
        .eq('status', 'needs_approval')
        .lt('output_payload->>changelogDate', dateIso)
        .then(({ error }) => error && console.warn('[Daily Changelog] Could not archive prior cards:', error.message));

    const row = existing && existing[0];
    if (row && row.status !== 'needs_approval') return { skipped: true, reason: 'already_acknowledged', jobId: row.id, dateIso };
    if (row) {
        const { error } = await sb
            .from('agent_jobs')
            .update({ title: log.title, output_markdown: log.markdown, output_payload: { ...(row.output_payload || {}), ...payload }, updated_at: nowIso })
            .eq('id', row.id)
            .eq('status', 'needs_approval');
        if (error) throw new Error(error.message);
        return { updated: true, jobId: row.id, dateIso, counts: log.counts };
    }
    const id = crypto.randomUUID();
    const { error } = await sb.from('agent_jobs').insert([
        {
            id,
            agent_role: 'ceo',
            job_type: JOB_TYPE,
            title: log.title,
            prompt: 'K2 Daily Digest — quick overview of important changes and items needing attention.',
            status: 'needs_approval',
            output_markdown: log.markdown,
            output_payload: payload,
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(error.message);
    console.log(`[Daily Changelog] Staged ${log.title} (${log.counts.total} item(s)) → Trello Today.`);
    return { created: true, jobId: id, dateIso, counts: log.counts };
}

module.exports = {
    JOB_TYPE,
    REPOS,
    AREAS,
    resolveWindow,
    etMidnight,
    scanDocs,
    scanAntigravityChats,
    scanDirtyRepos,
    fetchPendingApprovals,
    readContextOpenFlags,
    fetchOpenLoops,
    isImportantCommit,
    cleanCommitSubject,
    dedupeImportantDocs,
    buildDailyChangelog,
    stageDailyChangelog,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    const dateArg = (args.find((a) => a.startsWith('--date=')) || '').slice('--date='.length) || null;
    (async () => {
        if (args.includes('--post-now')) {
            const res = await stageDailyChangelog({ date: dateArg });
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        const log = await buildDailyChangelog({ date: dateArg });
        console.log(log.markdown);
        if (log.errors.length) console.error(`\n(scan warnings: ${log.errors.join(' · ')})`);
    })().catch((e) => {
        console.error('[Daily Changelog] Error:', e.message || e);
        process.exitCode = 1;
    });
}
