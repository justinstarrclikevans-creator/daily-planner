// AI Builder: Antigravity + Claude Code offloading for `code_change` agent jobs.
// Edits happen in the working tree only; nothing is committed until Justin taps Approve.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { callGeminiWithRetry } = require('./gemini-helper');

const REPO_MAP = {
    todo: '/Users/justinevans/Desktop/ToDo App',
    turn90: '/Users/justinevans/Desktop/Turn90',
    synapse: '/Users/justinevans/Desktop/SYNAPSE App',
    liturgy: '/Users/justinevans/LiturgyApp',
    resource: '/Users/justinevans/.gemini/antigravity/scratch/turn90-resource-app',
};

const REPO_LABELS = {
    todo: 'ToDo Webapp',
    turn90: 'Turn90',
    synapse: 'SYNAPSE App',
    liturgy: 'Liturgy App',
    resource: 'Resource App',
};

const TODO_WEBAPP_CONSTRAINT = 'IMPORTANT: The iOS ToDo Companion app is permanently retired and deleted. All development in this repository targets ONLY the Next.js webapp (render-webapp/) and macOS daemon (mac-daemon/). Never create, build, or reference iOS/Swift companion files.';

const TURN90_PLATFORM_CONSTRAINT = 'IMPORTANT: The live Turn90 First Shift & LS/CMI web platform lives at apps/first-shift/ (server.js, public/index.html, public/app.js, public/workspace_portal.js, services/). NEVER edit docs/lscmi/audio-interview-app/ — that directory is a retired legacy copy ignored by Turn90 git and Render.';

/** Repo-specific hard constraints appended to every code-runner prompt. */
function repoConstraint(repoLabel) {
    if (repoLabel === REPO_LABELS.todo) return `\n\n${TODO_WEBAPP_CONSTRAINT}`;
    if (repoLabel === REPO_LABELS.turn90) return `\n\n${TURN90_PLATFORM_CONSTRAINT}`;
    return '';
}

const PERFAI_GATE_REPOS = new Set(['todo', 'turn90', 'synapse']);

/**
 * Post-change PerfAI Security gate receipt (fast, local, read-only). Never throws — a scanner failure must not
 * fail the build job. Does not overwrite the daily full report (writeReport: false).
 */
async function runPerfaiGateReceipt(repoKey) {
    if (!PERFAI_GATE_REPOS.has(repoKey)) return null;
    try {
        const { runPerfaiScan } = require('./perfai-security');
        const report = await runPerfaiScan({ mode: 'gate', repo: repoKey, writeReport: false });
        const blocking = report.suites.flatMap((s) => s.findings).filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH');
        const markdown = [
            '\n#### 🛡️ PerfAI Security Gate',
            report.passed
                ? `✅ PASS — 0 CRITICAL/HIGH (${report.counts.MEDIUM} MEDIUM / ${report.counts.LOW} LOW advisory) · ${(report.durationMs / 1000).toFixed(1)}s`
                : `❌ ${blocking.length} CRITICAL/HIGH finding(s) in ${repoKey} — \`git push\` will be blocked by the pre-push gate until fixed:`,
            ...blocking.slice(0, 10).map((f) => `- **[${f.severity}]** ${f.title} — ${f.target}`),
            blocking.length > 10 ? `- …and ${blocking.length - 10} more (node mac-daemon/perfai-cli.js gate --repo=${repoKey})` : '',
        ].filter(Boolean).join('\n');
        return {
            markdown,
            summary: { passed: report.passed, counts: report.counts, blockingIds: blocking.map((f) => f.id), at: report.generatedAt },
        };
    } catch (e) {
        return { markdown: `\n#### 🛡️ PerfAI Security Gate\n_Not run: ${String(e.message || e).slice(0, 200)}_`, summary: { error: String(e.message || e) } };
    }
}

const CLAUDE_BIN = path.join(os.homedir(), '.local/bin/claude');
const AGENTAPI_BIN = '/Users/justinevans/.gemini/antigravity/bin/agentapi';
const CLAUDE_TIMEOUT_MS = 8 * 60 * 1000;

function isClaudeCodeReady() {
    return fs.existsSync(CLAUDE_BIN);
}

function isAntigravityApiReady() {
    return fs.existsSync(AGENTAPI_BIN);
}

function run(cmd, args, { cwd, timeout = 60000, maxBuffer = 32 * 1024 * 1024 } = {}) {
    return new Promise((resolve) => {
        const child = execFile(cmd, args, { cwd, timeout, maxBuffer, env: process.env }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                code: err ? (err.code ?? 1) : 0,
                killed: Boolean(err && err.killed),
                stdout: String(stdout || ''),
                stderr: String(stderr || ''),
                error: err ? err.message : null,
            });
        });
        // Close stdin immediately so headless CLIs (e.g. `claude -p`) never stall waiting on input.
        if (child.stdin) child.stdin.end();
    });
}

/** Parse `git status --porcelain -z -uall` into [{ status, file }]. */
function parsePorcelainZ(out) {
    const entries = [];
    const parts = String(out || '').split('\0');
    for (let i = 0; i < parts.length; i++) {
        const rec = parts[i];
        if (!rec || rec.length < 4) continue;
        const status = rec.slice(0, 2);
        const file = rec.slice(3);
        entries.push({ status, file });
        if (status[0] === 'R' || status[0] === 'C') i++; // skip original path
    }
    return entries;
}

async function gitSnapshot(repoDir) {
    const status = await run('git', ['status', '--porcelain', '-z', '-uall'], { cwd: repoDir });
    const entries = status.ok ? parsePorcelainZ(status.stdout) : [];
    const map = new Map();
    for (const e of entries) map.set(e.file, e.status);
    return { ok: status.ok, map };
}

async function fileHash(repoDir, file) {
    const res = await run('git', ['hash-object', '--', file], { cwd: repoDir });
    return res.ok ? res.stdout.trim() : null;
}

function resolveRepo(job) {
    const payload = job.output_payload || {};
    const key = REPO_MAP[payload.targetRepo] ? payload.targetRepo : 'todo';
    return { key, dir: REPO_MAP[key], label: REPO_LABELS[key] };
}

async function buildArchitecturalFraming(job, repoLabel) {
    try {
        const res = await callGeminiWithRetry({
            model: 'gemini-helium',
            contents: `You are a senior architect. In <= 12 bullet points, frame how to implement this change in the "${repoLabel}" codebase: likely files/areas to inspect, risks, and verification steps. Do not write code.${repoConstraint(repoLabel)}\n\nChange title: ${job.title}\nJustin's spec (verbatim):\n${job.output_payload?.verbatimSpec || job.prompt}`,
            config: { temperature: 0.2 },
        });
        return String(res.text || '').trim();
    } catch (e) {
        return '';
    }
}

function buildClaudePrompt(job, repoLabel, framing) {
    const spec = job.output_payload?.verbatimSpec || job.prompt || job.title;
    const feedback = String(job.revision_feedback || '').trim();
    return `You are working inside the "${repoLabel}" repository on Justin Evans's machine as a headless coding agent.${repoConstraint(repoLabel)}

TASK: ${job.title}

JUSTIN'S SPEC (verbatim from his voice note — follow its intent exactly):
${spec}
${feedback ? `\nREVISION FEEDBACK FROM JUSTIN (highest priority):\n${feedback}\n` : ''}${framing ? `\nARCHITECTURAL FRAMING (guidance, not a mandate):\n${framing}\n` : ''}
SAFETY RULES (mandatory):
- DO NOT run git commit, git push, git reset, git checkout of other branches, or any destructive git command.
- DO NOT delete untracked files, user data, databases, .env files, or credentials. Never print secret values.
- DO NOT restart pm2 or any long-running services.
- Make surgical, minimal edits that fit existing code style.
- Run relevant syntax/build checks (e.g. node --check on changed .js files, npm run build / tsc where applicable) and fix errors you introduced.

When finished, output a concise summary:
1. Files changed (one line each, with what changed)
2. Verification commands run and their results
3. Anything Justin must do manually`;
}

/**
 * `node --check` every changed .js/.cjs/.mjs file that still exists on disk (deleted files are skipped).
 * Returns { checked, failed: [{ file, error }], skipped } — never throws.
 */
async function runSyntaxChecks(repoDir, changedFiles) {
    const result = { checked: [], failed: [], skipped: [] };
    for (const file of changedFiles || []) {
        if (!/\.[cm]?js$/i.test(file)) continue;
        const abs = path.join(repoDir, file);
        if (!fs.existsSync(abs)) {
            result.skipped.push(file);
            continue;
        }
        const res = await run(process.execPath, ['--check', abs], { cwd: repoDir, timeout: 30000 });
        result.checked.push(file);
        if (!res.ok) {
            const firstErr = (res.stderr || res.error || '').split('\n').map((l) => l.trim()).filter(Boolean).find((l) => /Error/.test(l)) || 'syntax error';
            result.failed.push({ file, error: firstErr.slice(0, 300) });
        }
    }
    return result;
}

function syntaxReceiptMarkdown(syntax) {
    if (!syntax || syntax.checked.length === 0) return '\n#### 🧪 Syntax Check\n_No changed .js files to check._';
    const lines = [
        '\n#### 🧪 Syntax Check (`node --check`)',
        syntax.failed.length
            ? `❌ ${syntax.failed.length}/${syntax.checked.length} file(s) failed:`
            : `✅ ${syntax.checked.length}/${syntax.checked.length} changed .js file(s) parse cleanly`,
        ...syntax.failed.map((f) => `- \`${f.file}\` — ${f.error}`),
    ];
    return lines.join('\n');
}

/**
 * Local static QA summary (replaces the old `agentapi new-conversation` call, which is not a valid agentapi command
 * and always failed). Reflects the syntax check + PerfAI gate results; never spawns a process.
 */
function spawnAntigravityQaReview(job, repoLabel, { syntax, perfaiGate, changedFiles = [] } = {}) {
    const syntaxPart = !syntax || syntax.checked.length === 0
        ? 'syntax: n/a (no .js files)'
        : syntax.failed.length
            ? `syntax: ❌ ${syntax.failed.length}/${syntax.checked.length} failed`
            : `syntax: ✅ ${syntax.checked.length}/${syntax.checked.length} pass`;
    const gate = perfaiGate?.summary;
    const perfaiPart = !perfaiGate
        ? 'PerfAI: n/a'
        : gate?.error
            ? 'PerfAI: not run'
            : gate?.passed
                ? 'PerfAI: ✅ pass'
                : `PerfAI: ❌ ${(gate?.blockingIds || []).length} CRITICAL/HIGH`;
    const clean = (!syntax || syntax.failed.length === 0) && (!gate || gate.error || gate.passed);
    return {
        ok: true,
        mode: 'local_static',
        passed: Boolean(clean),
        output: `${clean ? '✅' : '⚠️'} Local static QA for ${repoLabel} (${changedFiles.length} file${changedFiles.length === 1 ? '' : 's'}): ${syntaxPart} · ${perfaiPart}`,
    };
}

// ---------------------------------------------------------------------------
// Credit / cost estimates for AI Builder jobs (shown on the Needs You card
// before Justin taps Approve). Heuristic only — based on spec complexity,
// target repo, how many files are (or will likely be) touched, and the runner.
// ---------------------------------------------------------------------------
const REPO_SIZE_WEIGHT = { todo: 1.2, turn90: 1.4, synapse: 1.2, liturgy: 1.0, resource: 1.0 };
const COMPLEX_HINTS = /\b(refactor|redesign|rewrite|migrat\w*|architect\w*|overhaul|schema|database|auth|integrat\w*|pipeline|across|every|end[- ]to[- ]end)\b/gi;

function fmtTokens(n) {
    return n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n));
}

function fmtUsd(n) {
    return `$${n.toFixed(2)}`;
}

/**
 * Estimate token / dollar cost for a code_change job.
 * @param {object} job agent_jobs row (title, prompt, output_payload)
 * @param {{ changedFiles?: string[] }} [opts] actual files touched (post-run refinement)
 * @returns {{ tier: 'Low'|'Medium'|'High', estimatedTokens: string, estimatedCostUsd: string, runner: 'Claude Code'|'Gemini', summary: string }}
 */
function estimateCodeChangeCredits(job, opts = {}) {
    const payload = (job && job.output_payload) || {};
    const spec = String(payload.verbatimSpec || (job && job.prompt) || (job && job.title) || '');
    const words = spec.split(/\s+/).filter(Boolean).length;
    const complexHits = (spec.match(COMPLEX_HINTS) || []).length;
    const repoKey = REPO_MAP[payload.targetRepo] ? payload.targetRepo : 'todo';
    const mode = payload.executionMode === 'claude_direct' ? 'claude_direct' : 'antigravity_claude';
    const runner = payload.runner === 'Gemini' ? 'Gemini' : 'Claude Code';

    const knownFiles = Array.isArray(opts.changedFiles) ? opts.changedFiles.length : null;
    const fileMentions = (spec.match(/[\w./-]+\.(js|ts|tsx|jsx|sql|md|json|css|swift|py)\b/g) || []).length;
    const fileCount = knownFiles !== null
        ? knownFiles
        : Math.max(1, Math.min(12, fileMentions || Math.ceil(words / 60) + complexHits));

    // Score drives the tier: spec length + complexity keywords + files + repo size + orchestration overhead.
    let score = words / 40 + complexHits * 1.5 + fileCount * 0.8;
    score *= REPO_SIZE_WEIGHT[repoKey] || 1;
    if (mode === 'antigravity_claude') score += 1;
    const tier = score < 3 ? 'Low' : score < 7 ? 'Medium' : 'High';

    const TOKEN_RANGES = { Low: [15000, 40000], Medium: [40000, 120000], High: [120000, 350000] };
    // Blended $/1M tokens (mostly cached input + some output). Gemini flash is far cheaper.
    const usdPerM = runner === 'Gemini' ? 0.6 : 6;
    const [lo, hi] = TOKEN_RANGES[tier];
    const framingUsd = mode === 'antigravity_claude' && runner === 'Claude Code' ? 0.01 : 0;
    const costLo = (lo / 1e6) * usdPerM + framingUsd;
    const costHi = (hi / 1e6) * usdPerM + framingUsd;

    const estimatedTokens = `~${fmtTokens(lo)}–${fmtTokens(hi)} tokens`;
    const estimatedCostUsd = `~${fmtUsd(costLo)}–${fmtUsd(costHi)}`;
    const fileLabel = knownFiles !== null
        ? `${fileCount} file${fileCount === 1 ? '' : 's'} changed`
        : `~${fileCount} file${fileCount === 1 ? '' : 's'} likely`;
    const summary = `${tier} · ${estimatedTokens} · ${estimatedCostUsd} via ${runner}${mode === 'antigravity_claude' ? ' (+ Antigravity framing)' : ''} · ${fileLabel} in ${REPO_LABELS[repoKey]}`;

    return { tier, estimatedTokens, estimatedCostUsd, runner, summary };
}

/**
 * Run a queued `code_change` job with headless Claude Code. Returns { output_markdown, output_payload }
 * so the job lands in "Needs You" (needs_approval). No commits happen here.
 */
async function runCodeChangeJob(job) {
    const payload = job.output_payload || {};
    const { key, dir, label } = resolveRepo(job);
    const executionMode = payload.executionMode === 'claude_direct' ? 'claude_direct' : 'antigravity_claude';

    if (!fs.existsSync(dir)) throw new Error(`Target repo not found: ${dir}`);
    if (!isClaudeCodeReady()) throw new Error(`Claude Code CLI not found at ${CLAUDE_BIN}`);

    // Snapshot pre-existing dirty files so we only ever stage what this job changed.
    const before = await gitSnapshot(dir);
    const beforeHashes = {};
    for (const file of before.map.keys()) {
        beforeHashes[file] = await fileHash(dir, file);
    }

    const framing = executionMode === 'antigravity_claude' ? await buildArchitecturalFraming(job, label) : '';
    const prompt = buildClaudePrompt(job, label, framing);

    console.log(`[Code Runner] Running Claude Code in ${dir} (${executionMode})...`);
    const claudeRes = await run(CLAUDE_BIN, ['-p', prompt, '--dangerously-skip-permissions'], {
        cwd: dir,
        timeout: CLAUDE_TIMEOUT_MS,
    });
    const claudeSummary = (claudeRes.stdout || '').trim() || (claudeRes.stderr || '').trim();

    const after = await gitSnapshot(dir);
    const specText = String(payload.verbatimSpec || job.prompt || job.title || '');
    const isDaemonRuntimeState = (file) =>
        file === 'mac-daemon/state.json' ||
        file.startsWith('mac-daemon/data/') ||
        file === 'render-webapp/src/lib/fallback-todos.json' ||
        file === 'render-webapp/src/lib/fallback-calendar.json';
    const rawChangedFiles = [];
    for (const [file, status] of after.map.entries()) {
        if (!before.map.has(file)) {
            rawChangedFiles.push(file);
        } else {
            const h = await fileHash(dir, file);
            if (h !== beforeHashes[file]) rawChangedFiles.push(file);
        }
    }
    // Files that were dirty before and are now clean were reverted by the agent
    for (const file of before.map.keys()) {
        if (!after.map.has(file)) rawChangedFiles.push(file);
    }
    const changedFiles = rawChangedFiles.filter((file) => !isDaemonRuntimeState(file) || specText.includes(file));

    const statusShort = (await run('git', ['status', '--short'], { cwd: dir })).stdout.trim();
    const diffStat = changedFiles.length
        ? (await run('git', ['diff', '--stat', '--', ...changedFiles], { cwd: dir })).stdout.trim()
        : '';
    const diffPreviewRaw = changedFiles.length
        ? (await run('git', ['diff', '--', ...changedFiles], { cwd: dir })).stdout
        : '';
    const diffPreview = diffPreviewRaw.length > 15000 ? `${diffPreviewRaw.slice(0, 15000)}\n… [diff truncated]` : diffPreviewRaw;

    const timedOut = claudeRes.killed;
    const syntaxCheck = await runSyntaxChecks(dir, changedFiles);
    const perfaiGate = changedFiles.length > 0 ? await runPerfaiGateReceipt(key) : null;
    let antigravityQa = null;
    if (executionMode === 'antigravity_claude' && changedFiles.length > 0) {
        antigravityQa = spawnAntigravityQaReview(job, label, { syntax: syntaxCheck, perfaiGate, changedFiles });
    }
    const creditEstimate = estimateCodeChangeCredits(job, { changedFiles });
    const output_markdown = [
        `### AI Builder — ${label}`,
        timedOut || !claudeRes.ok
            ? `\n> ⚠️ **WARNING — Claude Code did not finish cleanly (${timedOut ? 'timed out' : 'exited with an error'}).** Changes may be partial or broken; review the diff and syntax check before approving.\n`
            : '',
        `**Est. Credits / Cost:** ${creditEstimate.summary}`,
        `**Mode:** ${executionMode === 'claude_direct' ? 'Direct Claude Code' : 'Antigravity → Claude Code'} · **Repo:** \`${dir}\``,
        timedOut ? '\n> Claude Code hit the 8-minute timeout; review partial changes carefully.' : '',
        !claudeRes.ok && !timedOut ? `\n> Claude Code exited with an error: ${(claudeRes.error || '').slice(0, 300)}` : '',
        '\n#### Claude Code Summary',
        claudeSummary.slice(0, 8000) || '_No output_',
        '\n#### Files changed by this job',
        changedFiles.length ? changedFiles.map((f) => `- \`${f}\``).join('\n') : '_No file changes detected_',
        diffStat ? `\n\`\`\`\n${diffStat}\n\`\`\`` : '',
        syntaxReceiptMarkdown(syntaxCheck),
        perfaiGate ? perfaiGate.markdown : '',
        antigravityQa ? `\n#### QA Review\n${antigravityQa.output}` : '',
        '\n_Tap **Approve & Commit** to commit only these files (no push unless enabled)._',
    ]
        .filter(Boolean)
        .join('\n');

    return {
        output_markdown,
        output_payload: {
            ...payload,
            targetRepo: key,
            repoDir: dir,
            executionMode,
            changedFiles,
            gitStatusShort: statusShort.slice(0, 5000),
            diffStat,
            diffPreview,
            claudeExitOk: claudeRes.ok,
            claudeTimedOut: timedOut,
            antigravityQa,
            syntaxCheck,
            perfaiGate: perfaiGate ? perfaiGate.summary : null,
            pushOnApprove: payload.pushOnApprove === true,
            creditEstimate,
        },
    };
}

/** On 1-tap approve: stage & commit ONLY this job's files; push only if pushOnApprove === true. */
async function approveCodeChangeJob(job) {
    const payload = job.output_payload || {};
    const { dir } = resolveRepo(job);
    const files = Array.isArray(payload.changedFiles) ? payload.changedFiles.filter(Boolean) : [];
    if (files.length === 0) {
        return { ok: true, action: 'no_changes', committed: false };
    }

    // Idempotent re-approve: if every listed file is already clean (committed earlier / by hand), report that instead
    // of failing on an empty `git commit`.
    const pending = await run('git', ['status', '--porcelain', '--', ...files], { cwd: dir });
    if (pending.ok && pending.stdout.trim() === '') {
        const headSha = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
        return { ok: true, action: 'already_committed', committed: false, commitSha: headSha, files };
    }

    const add = await run('git', ['add', '-A', '--', ...files], { cwd: dir });
    if (!add.ok) return { ok: false, error: `git add failed: ${(add.stderr || add.error || '').slice(0, 400)}` };

    const cleanTitle = String(job.title || 'code change').replace(/[\r\n]+/g, ' ').replace(/!+/g, '').trim().slice(0, 72);
    const message = `feat(ai-builder): ${cleanTitle}`;
    const commit = await run('git', ['commit', '-m', message, '--', ...files], { cwd: dir });
    if (!commit.ok) return { ok: false, error: `git commit failed: ${(commit.stderr || commit.stdout || commit.error || '').slice(0, 400)}` };

    const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    let pushed = false;
    let pushError = null;
    if (payload.pushOnApprove === true) {
        const push = await run('git', ['push'], { cwd: dir, timeout: 120000 });
        pushed = push.ok;
        if (!push.ok) pushError = (push.stderr || push.error || '').slice(0, 400);
    }
    return { ok: true, action: 'committed', committed: true, commitSha: sha, message, files, pushed, pushError };
}

module.exports = {
    REPO_MAP,
    REPO_LABELS,
    isClaudeCodeReady,
    isAntigravityApiReady,
    runCodeChangeJob,
    approveCodeChangeJob,
    estimateCodeChangeCredits,
};
