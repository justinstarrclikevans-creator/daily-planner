'use strict';

/**
 * Automated Bulleted Daily Changelog (Card A4).
 *
 * Scans the last 24h (or a full America/New_York day with --date=YYYY-MM-DD):
 *   - git commits in Turn90, ToDo App, SYNAPSE App, Training-Agent, LiturgyApp
 *   - Supabase agent_jobs executed + tasks completed
 *   - new/modified PDF & DOCX files on ~/Desktop and Turn90/docs/program-materials-2026-12/
 * and renders a bulleted markdown changelog grouped by area:
 *   Turn90 · Executive Command & Automations · 843FC & SYNAPSE · Documents & SOPs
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
    { dir: path.join(HOME, 'Desktop', 'Turn90', 'docs', 'program-materials-2026-12'), depth: 3 },
]);
const AREAS = Object.freeze(['Turn90', 'Executive Command & Automations', '843FC & SYNAPSE', 'Documents & SOPs']);
const SKIP_JOB_TYPES = new Set(['liturgy_brief', JOB_TYPE]);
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

const DIRTY_NOISE_RE = /(?:^|\/)(?:mac-daemon\/state\.json|\.DS_Store)$/;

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
    const startIdx = lines.findIndex((l) => /^\s*-\s+\*\*Open Items:\*\*/.test(l));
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

const AREA_CAPS = { commits: 25, jobs: 20, tasks: 15, docs: 12 };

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

    const buckets = Object.fromEntries(AREAS.map((a) => [a, { commits: [], jobs: [], tasks: [], docs: [] }]));
    let commitCount = 0;
    for (const { repo, commits } of gitResults) {
        for (const c of commits) {
            buckets[areaForCommit(repo, c)].commits.push(`**${repo.name}** \`${c.hash}\` ${sanitize(c.subject)}`);
            commitCount++;
        }
    }
    for (const j of activity.jobs) buckets[areaForJob(j)].jobs.push(`🤖 ${sanitize(j.title || j.job_type)} _(${j.job_type} · ${jobVerb(j)})_`);
    for (const t of activity.tasks) buckets[areaForTask(t)].tasks.push(`✅ ${sanitize(t.title)}`);
    for (const f of docs) {
        const rel = f.path.startsWith(HOME) ? `~${f.path.slice(HOME.length)}` : f.path;
        buckets['Documents & SOPs'].docs.push(`📄 ${f.created ? 'New' : 'Updated'}: **${sanitize(f.name)}** — \`${path.dirname(rel)}\``);
    }
    const sections = Object.fromEntries(AREAS.map((a) => [a, [...buckets[a].commits, ...buckets[a].jobs, ...buckets[a].tasks, ...buckets[a].docs]]));

    const { pendingApprovals, dirtyRepos, contextOpenItems } = openLoops;
    const openChats = chats.filter((c) => c.status !== 'done');
    const dateLabel = fmtEt(date ? new Date(window.start.getTime() + 12 * 3600_000) : window.end, false);
    const title = `K2 Daily Digest — ${dateLabel}`;
    const total = Object.values(sections).reduce((n, items) => n + items.length, 0);
    const lines = [
        `## 🤖 ${title}`,
        `_Window: ${fmtEt(window.start)} → ${fmtEt(window.end)} ET · ${chats.length} K2 chat(s) · ${commitCount} commit(s) · ${activity.jobs.length} AI job(s) · ${activity.tasks.length} task(s) done · ${pendingApprovals.count} waiting on you_`,
    ];

    // 1. What You Asked K2 Today
    lines.push('', '### 💬 What You Asked K2 Today');
    if (!chats.length) lines.push('- _No direct Antigravity chat sessions recorded in this window._');
    for (const c of chats.slice(0, 20)) {
        lines.push(
            `- ${c.status === 'done' ? '✅' : '⏳'} ${c.isScheduledAutomation ? '⏰ ' : ''}**"${clipText(sanitize(c.latestAsk || c.firstAsk), 120)}"**${c.turnCountInWindow > 1 ? ` _(${c.turnCountInWindow} prompts)_` : ''} — ${sanitize(c.outcomeSummary)}`
        );
    }
    if (chats.length > 20) lines.push(`- _…and ${chats.length - 20} more K2 chat(s)_`);

    // 2. Waiting on You & Open Loops
    lines.push('', '### 👀 Waiting on You & Open Loops');
    for (const c of openChats) lines.push(`- ⏳ **Open K2 chat:** "${clipText(sanitize(c.latestAsk), 110)}"`);
    if (pendingApprovals.count > 0) {
        const top = pendingApprovals.items.slice(0, 6).map((j) => `\`[${j.job_type}]\` ${clipText(sanitize(j.title), 70)}`);
        const more = pendingApprovals.count > 6 ? ` …and ${pendingApprovals.count - 6} more` : '';
        lines.push(`- 🔔 **${pendingApprovals.count} 1-Tap Approval(s) waiting:** ${top.join('; ')}${more}`);
    } else {
        lines.push('- ✅ **1-Tap Approvals:** Inbox clear (0 waiting).');
    }
    if (dirtyRepos.length > 0) {
        lines.push(`- 🔧 **Uncommitted repo work:** ${dirtyRepos.map((r) => `**${r.name}** (${r.totalFiles} file${r.totalFiles === 1 ? '' : 's'})`).join(' · ')}`);
    }
    for (const item of contextOpenItems.slice(0, 3)) lines.push(`- 📌 **Active flag:** ${clipText(sanitize(item), 140)}`);

    // 3. Shipped & completed by area
    if (!total) lines.push('', '- No shipped changes recorded in this window.');
    for (const area of AREAS) {
        const bk = buckets[area];
        if (!sections[area].length) continue;
        lines.push('', `### ${area}`);
        lines.push(...bk.commits.slice(0, AREA_CAPS.commits).map((i) => `- ${i}`));
        if (bk.commits.length > AREA_CAPS.commits) lines.push(`- _…and ${bk.commits.length - AREA_CAPS.commits} more commit(s) in ${area}_`);
        lines.push(...bk.jobs.slice(0, AREA_CAPS.jobs).map((i) => `- ${i}`));
        if (bk.jobs.length > AREA_CAPS.jobs) lines.push(`- _…and ${bk.jobs.length - AREA_CAPS.jobs} more AI job(s) in ${area}_`);
        lines.push(...bk.tasks.slice(0, AREA_CAPS.tasks).map((i) => `- ${i}`));
        if (bk.tasks.length > AREA_CAPS.tasks) lines.push(`- _…and ${bk.tasks.length - AREA_CAPS.tasks} more completed task(s) in ${area}_`);
        lines.push(...bk.docs.slice(0, AREA_CAPS.docs).map((i) => `- ${i}`));
        if (bk.docs.length > AREA_CAPS.docs) lines.push(`- _…and ${bk.docs.length - AREA_CAPS.docs} more updated document(s)_`);
    }

    const repoErrors = gitResults.filter((g) => g.error).map((g) => `${g.repo.name}: ${g.error}`);
    return {
        title,
        markdown: lines.join('\n'),
        sections,
        counts: {
            commits: commitCount,
            jobs: activity.jobs.length,
            tasks: activity.tasks.length,
            docs: docs.length,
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
            prompt: 'K2 Daily Digest (K2 chats, open loops, git, AI jobs, completed tasks, documents).',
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
