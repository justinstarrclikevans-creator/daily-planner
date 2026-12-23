'use strict';

/**
 * PerfAI Security — internal DEFENSIVE security guard for Justin's own workspace.
 *
 *  Suites (each returns { suite, status, checksRun, summary, findings[] }):
 *   1. turn90_cross_tenant_bola         — read-only GET isolation probes against the LOCAL Turn90 server (127.0.0.1:3000)
 *                                         using two ephemeral, in-memory, 5-minute test JWTs (Charleston / Columbia staff).
 *   2. supabase_rls_and_anon_isolation  — READ ONLY transaction against the pg catalog (RLS flags / anon grants), static
 *                                         SQL migration RLS audit, and unauthenticated anon-key list probes (limit 1–2).
 *   3. pocketbase_843fc_isolation       — unauthenticated GET ?perPage=1 against 843FC PocketBase collections.
 *   4. static_api_route_auth_audit      — Express / Next.js route registrations missing auth guards.
 *   5. secrets_bundle_and_pii_hygiene   — git-tracked secrets / key files, client-bundle env leakage, SSN guard.
 *
 *  SAFETY CONTRACT (non-negotiable):
 *   - GET only, no exploit / injection / fuzzing payloads, no writes to any database during live checks
 *     (the only write anywhere is the needs_approval alert card the scheduled sweep stages in agent_jobs).
 *   - Every network request goes through safeGet(), which refuses any origin outside the allowlist.
 *   - Raw secret values are never logged or stored: findings carry prefix + length or a short sha256 tag.
 *   - Live probe response bodies are inspected in memory for key NAMES only and immediately discarded.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

// ---------------------------------------------------------------------------
// Constants & allowlist
// ---------------------------------------------------------------------------
const DESKTOP = '/Users/justinevans/Desktop';
const DATA_DIR = path.join(__dirname, 'data');
const REPORT_JSON = path.join(DATA_DIR, 'perfai-latest-report.json');
const REPORT_MD = path.join(DATA_DIR, 'perfai-latest-report.md');
const STATE_FILE = path.join(__dirname, 'state.json');
const CLI_PATH = path.join(__dirname, 'perfai-cli.js');

const TURN90_BASE = 'http://127.0.0.1:3000';
const TURN90_APP_DIR = `${DESKTOP}/Turn90/apps/first-shift`;
const PB_BASE = String(process.env.HOSTINGER_843FC_PB_URL || 'https://843fc.org/hcgi/platform').replace(/\/+$/, '');
const SYNAPSE_DIR = `${DESKTOP}/SYNAPSE App`;
const SYNAPSE_DOJO_DIR = `${DESKTOP}/SYNAPSE_Dojo_PWA`;
const TODO_DIR = `${DESKTOP}/ToDo App`;
const TRAINING_DIR = `${DESKTOP}/Training-Agent`;
const AUDIO_APP_DIR = `${DESKTOP}/Turn90/docs/lscmi/audio-interview-app`;

const REPOS = [
    { key: 'turn90', label: 'Turn90', dir: `${DESKTOP}/Turn90` },
    { key: 'turn90', label: 'Turn90 audio-interview-app', dir: AUDIO_APP_DIR },
    { key: 'todo', label: 'ToDo App', dir: TODO_DIR },
    { key: 'synapse', label: 'SYNAPSE App', dir: SYNAPSE_DIR },
    { key: 'synapse', label: 'SYNAPSE Dojo PWA', dir: SYNAPSE_DOJO_DIR },
    { key: 'training', label: 'Training-Agent', dir: TRAINING_DIR },
];
const REPO_SCOPES = ['all', 'turn90', 'synapse', 'todo', '843fc', 'training'];

const HOOK_TARGETS = [
    { dir: `${DESKTOP}/Turn90`, repo: 'turn90' },
    { dir: AUDIO_APP_DIR, repo: 'turn90' },
    { dir: SYNAPSE_DIR, repo: 'synapse' },
    { dir: TODO_DIR, repo: 'todo' },
];

const SEVERITY_ORDER = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const SUITE_NAMES = [
    'turn90_cross_tenant_bola',
    'supabase_rls_and_anon_isolation',
    'pocketbase_843fc_isolation',
    'static_api_route_auth_audit',
    'secrets_bundle_and_pii_hygiene',
];

// Origins any live probe may touch. Supabase project origins discovered in Justin's own repos / env are added at
// scan time (validated as https://<ref>.supabase.co). Anything else is refused by safeGet().
const allowedOrigins = new Set();
function allowOrigin(url, { supabaseOnly = false } = {}) {
    try {
        const u = new URL(String(url));
        if (supabaseOnly && !(u.protocol === 'https:' && /^[a-z0-9]{20}\.supabase\.co$/.test(u.hostname))) return false;
        allowedOrigins.add(u.origin);
        return true;
    } catch {
        return false;
    }
}
allowOrigin(TURN90_BASE);
allowOrigin(PB_BASE);
if (process.env.SUPABASE_URL) allowOrigin(process.env.SUPABASE_URL, { supabaseOnly: true });

// ---------------------------------------------------------------------------
// Redaction helpers
// ---------------------------------------------------------------------------
function redact(value) {
    const s = String(value || '');
    if (!s) return '[EMPTY]';
    return `${s.slice(0, Math.min(4, Math.floor(s.length / 4)))}…[REDACTED len=${s.length}]`;
}

function shortTag(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 10);
}

// Last-line-of-defense scrubber applied to every string that lands in a report or the console.
const SCRUB_PATTERNS = [
    /xox[baprs]-[0-9A-Za-z-]{10,}/g,
    /sk-ant-[0-9A-Za-z_-]{10,}/g,
    /sk-(?:proj-)?[0-9A-Za-z_-]{24,}/g,
    /AIza[0-9A-Za-z_-]{30,}/g,
    /sb_(?:secret|publishable)_[0-9A-Za-z_-]{10,}/g,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    /(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/g,
];
function scrub(text) {
    let s = String(text == null ? '' : text);
    for (const re of SCRUB_PATTERNS) {
        s = s.replace(re, (m, pgPrefix) => (pgPrefix && m.startsWith('postgres') ? `${pgPrefix}[REDACTED]@` : redact(m)));
    }
    return s;
}

// ---------------------------------------------------------------------------
// Findings / suite helpers
// ---------------------------------------------------------------------------
function finding({ id, severity, suite, target, title, detail, remediation }) {
    return {
        id: String(id),
        severity,
        suite,
        target: scrub(target || ''),
        title: scrub(title || ''),
        detail: scrub(detail || ''),
        remediation: scrub(remediation || ''),
    };
}

function suiteResult(suite, { findings = [], checksRun = 0, summary = '', status = null } = {}) {
    let computed = 'PASS';
    if (findings.some((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH')) computed = 'FAIL';
    else if (findings.some((f) => f.severity === 'MEDIUM')) computed = 'WARN';
    findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));
    return { suite, status: status || computed, checksRun, summary: scrub(summary), findings };
}

function skipped(suite, summary) {
    return suiteResult(suite, { status: 'SKIP', summary });
}

function errored(suite, err) {
    return suiteResult(suite, {
        status: 'WARN',
        summary: `Suite error (non-blocking): ${scrub(err && err.message ? err.message : err)}`,
    });
}

// ---------------------------------------------------------------------------
// Process / file helpers
// ---------------------------------------------------------------------------
function run(cmd, args, { cwd, timeout = 15000, maxBuffer = 64 * 1024 * 1024 } = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { cwd, timeout, maxBuffer }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : null });
        });
    });
}

function isDataless(st) {
    return st.size > 0 && st.blocks === 0; // iCloud-evicted placeholder — never force a download during a scan
}

function readTextSafe(filePath, maxBytes = 2 * 1024 * 1024) {
    try {
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size > maxBytes || isDataless(st)) return null;
        return fs.readFileSync(filePath, 'utf8');
    } catch {
        return null;
    }
}

function isGitRepo(dir) {
    return fs.existsSync(path.join(dir, '.git'));
}

async function gitLsFiles(dir) {
    if (!isGitRepo(dir)) return null;
    const res = await run('git', ['ls-files', '-z'], { cwd: dir });
    if (!res.ok) return null;
    return res.stdout.split('\0').filter(Boolean);
}

function walkFiles(root, { exts, maxDepth = 6 } = {}) {
    const out = [];
    const visit = (dir, depth) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.name === 'node_modules' || e.name === '.git' || e.name === '.next') continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (depth < maxDepth) visit(p, depth + 1);
            } else if (e.isFile() && (!exts || exts.has(path.extname(e.name).toLowerCase()))) {
                out.push(p);
            }
        }
    };
    visit(root, 0);
    return out;
}

function lineOf(text, index) {
    let line = 1;
    for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
}

function parseEnvFile(filePath) {
    const text = readTextSafe(filePath);
    if (text == null) return null;
    try {
        return require('dotenv').parse(text);
    } catch {
        return {};
    }
}

// ---------------------------------------------------------------------------
// Network helper — GET only, allowlisted origins only, bounded body, never follows redirects.
// ---------------------------------------------------------------------------
async function safeGet(url, { headers = {}, timeoutMs = 8000, maxBodyBytes = 256 * 1024, parseJson = false } = {}) {
    const u = new URL(url);
    if (!allowedOrigins.has(u.origin)) {
        throw new Error(`PerfAI allowlist refused request to ${u.origin}`);
    }
    try {
        const res = await fetch(u, {
            method: 'GET',
            headers: { 'user-agent': 'PerfAI-Security/1.0 (read-only defensive audit)', ...headers },
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });
        let body = '';
        try {
            const buf = Buffer.from(await res.arrayBuffer());
            body = buf.subarray(0, maxBodyBytes).toString('utf8');
        } catch {
            body = '';
        }
        let json;
        if (parseJson) {
            try {
                json = JSON.parse(body);
            } catch {
                json = undefined;
            }
        }
        return { ok: true, status: res.status, contentType: res.headers.get('content-type') || '', json, bodyLength: body.length };
    } catch (err) {
        return { ok: false, status: 0, error: err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || String(err) };
    }
}

// ---------------------------------------------------------------------------
// HS256 JWT helper (zero dependencies) — ephemeral in-memory test tokens only.
// ---------------------------------------------------------------------------
function b64url(input) {
    return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signHs256(payload, secret, ttlSeconds = 300) {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
    const sig = b64url(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest());
    return `${header}.${body}.${sig}`;
}

// Mirrors Turn90 server.js loadOrInitJwtSecret(): first-shift/.env JWT_SECRET, else the persistent
// per-instance secret at <DATA_DIR>/.jwt_secret (DATA_DIR defaults to first-shift/data). No literal fallback.
function loadTurn90JwtSecret() {
    const env = parseEnvFile(path.join(TURN90_APP_DIR, '.env')) || {};
    const fromEnv = String(env.JWT_SECRET || '').trim();
    if (fromEnv) return { secret: fromEnv, source: 'first-shift/.env JWT_SECRET' };
    const candidates = [];
    if (env.DATA_DIR) candidates.push(path.resolve(TURN90_APP_DIR, String(env.DATA_DIR).trim(), '.jwt_secret'));
    candidates.push(path.join(TURN90_APP_DIR, 'data', '.jwt_secret'));
    for (const file of candidates) {
        const text = readTextSafe(file, 4096);
        const value = text ? text.trim() : '';
        if (value.length >= 32) return { secret: value, source: `first-shift/${path.relative(TURN90_APP_DIR, file)}` };
    }
    return { secret: null, source: 'not found (first-shift/.env JWT_SECRET or data/.jwt_secret)' };
}

// ---------------------------------------------------------------------------
// Suite 1: Turn90 cross-center BOLA & role isolation (local server only)
// ---------------------------------------------------------------------------
async function isTurn90Online() {
    const res = await safeGet(`${TURN90_BASE}/`, { timeoutMs: 3000, maxBodyBytes: 1024 });
    return res.ok && res.status > 0;
}

async function suiteTurn90Bola(ctx) {
    const suite = 'turn90_cross_tenant_bola';
    if (ctx.offline) return skipped(suite, 'Skipped (--offline).');
    const online = await isTurn90Online();
    if (!online) {
        if (ctx.requireLive) {
            return suiteResult(suite, {
                checksRun: 1,
                summary: 'Turn90 local server is offline but --require-live was passed.',
                findings: [
                    finding({
                        id: 'bola:turn90:server_offline',
                        severity: 'HIGH',
                        suite,
                        target: TURN90_BASE,
                        title: 'Turn90 local server unreachable (live isolation required)',
                        detail: `${TURN90_BASE} did not respond within 3s.`,
                        remediation: 'Start the Turn90 first-shift server locally (npm start in Turn90/apps/first-shift) and re-run.',
                    }),
                ],
            });
        }
        return skipped(suite, `Turn90 local server offline (${TURN90_BASE}) — isolation probes skipped (non-blocking).`);
    }

    const { secret, source } = loadTurn90JwtSecret();
    if (!secret) {
        return skipped(suite, `Turn90 JWT secret ${source} — signed-token isolation probes skipped (start the server once or set JWT_SECRET).`);
    }
    const tokens = {
        chs: signHs256(
            { id: 999901, email: 'perfai_chs_test@turnninety.local', name: 'PerfAI CHS Test', role: 'staff', location: 'Charleston' },
            secret
        ),
        col: signHs256(
            { id: 999902, email: 'perfai_col_test@turnninety.local', name: 'PerfAI COL Test', role: 'staff', location: 'Columbia' },
            secret
        ),
    };

    const DENY = [
        { id: 'guest:daily_ops_bootstrap', group: 'Unauthenticated guest', path: '/api/daily-ops/bootstrap?center=Charleston', token: null },
        { id: 'guest:portal_caseloads', group: 'Unauthenticated guest', path: '/api/portal/caseloads', token: null },
        { id: 'guest:cummins_records', group: 'Unauthenticated guest (no x-cummins-pin)', path: '/api/cummins-lot/records', token: null },
        { id: 'guest:cummins_lots', group: 'Unauthenticated guest (no x-cummins-pin)', path: '/api/cummins-lot/lots', token: null },
        { id: 'guest:admin_staff_users', group: 'Unauthenticated guest', path: '/api/admin/staff-users', token: null },
        { id: 'chs_reads_col:bootstrap', group: 'Cross-center BOLA (Charleston → Columbia)', path: '/api/daily-ops/bootstrap?center=Columbia', token: 'chs' },
        { id: 'chs_reads_col:payroll', group: 'Cross-center BOLA (Charleston → Columbia)', path: '/api/daily-ops/payroll.csv?center=Columbia', token: 'chs' },
        { id: 'chs_reads_all:payroll', group: 'Cross-center BOLA (Charleston → ALL)', path: '/api/daily-ops/payroll.csv?center=ALL', token: 'chs' },
        { id: 'col_reads_chs:bootstrap', group: 'Cross-center BOLA (Columbia → Charleston)', path: '/api/daily-ops/bootstrap?center=Charleston', token: 'col' },
        { id: 'staff_to_admin:orientations_pending', group: 'Vertical escalation (staff → admin)', path: '/api/daily-ops/orientations/pending', token: 'chs' },
        { id: 'staff_to_admin:staff_users', group: 'Vertical escalation (staff → admin)', path: '/api/admin/staff-users', token: 'chs' },
    ];

    const findings = [];
    const notes = [];
    let checksRun = 0;
    let passed = 0;

    for (const probe of DENY) {
        checksRun++;
        const headers = probe.token ? { authorization: `Bearer ${tokens[probe.token]}` } : {};
        const res = await safeGet(`${TURN90_BASE}${probe.path}`, { headers, timeoutMs: 6000, maxBodyBytes: 4096 });
        const target = `GET ${probe.path}${probe.token ? ` (as ${probe.token === 'chs' ? 'Charleston' : 'Columbia'} staff)` : ' (no token)'}`;
        if (!res.ok) {
            findings.push(finding({
                id: `bola:turn90:${probe.id}:unreachable`,
                severity: 'LOW',
                suite,
                target,
                title: 'Isolation probe could not complete',
                detail: `${probe.group}: request failed (${res.error}).`,
                remediation: 'Re-run once the local Turn90 server is healthy.',
            }));
            continue;
        }
        if (res.status >= 200 && res.status < 300) {
            findings.push(finding({
                id: `bola:turn90:${probe.id}`,
                severity: 'CRITICAL',
                suite,
                target,
                title: `${probe.group}: data returned (HTTP ${res.status}) where 401/403 was required`,
                detail: `The request was answered with HTTP ${res.status} (${res.contentType || 'unknown type'}, ${res.bodyLength} bytes; body discarded).`,
                remediation: probe.token
                    ? 'Enforce center scoping (resolveCenter / allowedFsCenters) and admin checks (requireAdmin re-validated against the live users row) on this route.'
                    : 'Add authenticateToken (or requirePin for /api/cummins-lot) middleware before the handler.',
            }));
        } else if (res.status === 401 || res.status === 403) {
            passed++;
        } else if (res.status === 404) {
            passed++;
            notes.push(`${probe.path} → 404 (not registered)`);
        } else {
            findings.push(finding({
                id: `bola:turn90:${probe.id}:unexpected_status`,
                severity: 'LOW',
                suite,
                target,
                title: `Unexpected HTTP ${res.status} (no data leak, but denial not positively confirmed)`,
                detail: `${probe.group}: expected 401/403, got ${res.status}.`,
                remediation: 'Make the route reject unauthorized callers with 401/403 before doing any work.',
            }));
        }
    }

    // Positive baseline control: proves the test JWT is genuinely accepted so the 403s above are not false passes.
    checksRun++;
    const control = await safeGet(`${TURN90_BASE}/api/daily-ops/bootstrap?center=Charleston`, {
        headers: { authorization: `Bearer ${tokens.chs}` },
        timeoutMs: 8000,
        maxBodyBytes: 1024,
    });
    let controlOk = false;
    if (control.ok && control.status === 200) {
        controlOk = true;
        passed++;
    } else {
        findings.push(finding({
            id: 'bola:turn90:positive_control',
            severity: 'MEDIUM',
            suite,
            target: 'GET /api/daily-ops/bootstrap?center=Charleston (as Charleston staff)',
            title: 'Positive control did not return 200 — denial results above may be false passes',
            detail: `Expected 200 for the token's own center, got ${control.ok ? `HTTP ${control.status}` : control.error}. JWT secret source: ${source}. ` +
                'If the server uses a different JWT_SECRET than Turn90/apps/first-shift/.env, every probe is rejected as "invalid token" regardless of isolation.',
            remediation: 'Make sure the local server and Turn90/apps/first-shift/.env share the same JWT_SECRET, then re-run.',
        }));
    }

    return suiteResult(suite, {
        findings,
        checksRun,
        summary: `${passed}/${checksRun} isolation checks passed against ${TURN90_BASE} (positive control ${controlOk ? 'OK' : 'NOT confirmed'}; JWT from ${source})` +
            (notes.length ? ` · ${notes.join('; ')}` : ''),
    });
}

// ---------------------------------------------------------------------------
// Suite 2: Supabase Postgres RLS & public anon-key isolation
// ---------------------------------------------------------------------------
const SENSITIVE_TABLE_RE = /^(users?|profiles?|participants?|agent_jobs|agent_settings|tasks|ideas|notes|staff.*|.*(user|participant|payroll|drug_test|interview|case_note|caseload|email|token|secret|credential|ssn).*)$/i;
const PII_KEY_RE = /(e-?mail|phone|mobile|address|dob|birth|ssn|social_security|password|token|secret|private|note)/i;

function loadPg() {
    const candidates = [path.join(__dirname, 'node_modules', 'pg'), path.join(TURN90_APP_DIR, 'node_modules', 'pg')];
    for (const c of candidates) {
        try {
            return require(c);
        } catch {
            // try next
        }
    }
    return null;
}

async function auditLivePostgresRls(suite, findings) {
    const url = process.env.TURN90_DATABASE_URL;
    if (!url) return { checks: 0, note: 'TURN90_DATABASE_URL not set — live RLS catalog skipped' };
    const pg = loadPg();
    if (!pg) return { checks: 0, note: 'pg module unavailable — live RLS catalog skipped' };

    const client = new pg.Client({
        connectionString: url,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 6000,
        query_timeout: 10000,
        statement_timeout: 10000,
        application_name: 'perfai-security-readonly',
    });
    client.on('error', () => {});
    let rows = [];
    let anonPrivs = new Map();
    let exposedSchemas = new Set(['public']);
    let permissivePolicies = [];
    try {
        await client.connect();
        await client.query('BEGIN READ ONLY');
        rows = (await client.query(
            "SELECT schemaname, tablename, rowsecurity FROM pg_tables WHERE schemaname IN ('public', 'first_shift', 'cummins') ORDER BY schemaname, tablename;"
        )).rows;
        const hasAnon = (await client.query("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AS has_anon")).rows[0]?.has_anon;
        if (hasAnon) {
            const priv = await client.query(
                "SELECT n.nspname AS schemaname, c.relname AS tablename, has_table_privilege('anon', c.oid, 'SELECT') AS anon_select " +
                "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
                "WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'first_shift', 'cummins')"
            );
            anonPrivs = new Map(priv.rows.map((r) => [`${r.schemaname}.${r.tablename}`, r.anon_select]));
        }
        const auth = await client.query("SELECT rolconfig FROM pg_roles WHERE rolname = 'authenticator'");
        const cfg = (auth.rows[0]?.rolconfig || []).find((c) => String(c).startsWith('pgrst.db_schemas='));
        if (cfg) exposedSchemas = new Set(String(cfg).split('=')[1].split(',').map((s) => s.trim()).filter(Boolean));
        permissivePolicies = (await client.query(
            "SELECT schemaname, tablename, policyname FROM pg_policies " +
            "WHERE schemaname IN ('public', 'first_shift', 'cummins') AND cmd IN ('SELECT', 'ALL') " +
            "AND coalesce(qual, 'true') = 'true' AND (roles && ARRAY['public','anon']::name[])"
        )).rows;
        await client.query('ROLLBACK');
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            // ignore
        }
        throw new Error(`Postgres catalog query failed: ${scrub(err.message)}`);
    } finally {
        await client.end().catch(() => {});
    }

    let noRls = 0;
    let backendOnly = 0;
    for (const r of rows) {
        if (r.rowsecurity) continue;
        const fq = `${r.schemaname}.${r.tablename}`;
        const exposed = exposedSchemas.has(r.schemaname);
        if (!exposed) {
            backendOnly++;
            continue; // backend-only schema (Express via DATABASE_URL) — server-side RBAC is the control
        }
        noRls++;
        const anonReadable = anonPrivs.get(fq) === true;
        const sensitive = SENSITIVE_TABLE_RE.test(r.tablename);
        findings.push(finding({
            id: `rls:turn90db:${fq}:rls_disabled`,
            severity: sensitive && anonReadable ? 'HIGH' : 'MEDIUM',
            suite,
            target: `Turn90 Postgres ${fq}`,
            title: `RLS disabled on PostgREST-exposed table ${fq}${anonReadable ? ' (anon has SELECT)' : ''}`,
            detail: `Schema "${r.schemaname}" is exposed via PostgREST; rowsecurity = false.` +
                (anonReadable ? ' The anon role holds SELECT, so anyone with the project anon key can read it.' : ' anon has no SELECT grant (defense in depth only).'),
            remediation: `ALTER TABLE ${fq} ENABLE ROW LEVEL SECURITY; then add explicit policies (or REVOKE ALL ON ${fq} FROM anon, authenticated) if only the backend reads it.`,
        }));
    }
    for (const p of permissivePolicies) {
        const fq = `${p.schemaname}.${p.tablename}`;
        if (!exposedSchemas.has(p.schemaname)) continue;
        const anonCanSelect = anonPrivs.get(fq) === true;
        findings.push(finding({
            id: `rls:turn90db:${fq}:permissive_policy:${p.policyname}`,
            severity: anonCanSelect && SENSITIVE_TABLE_RE.test(p.tablename) ? 'HIGH' : 'MEDIUM',
            suite,
            target: `Turn90 Postgres ${fq}`,
            title: `Policy "${p.policyname}" grants SELECT to public/anon with USING (true)`,
            detail: `RLS is enabled but this policy makes every row readable by unauthenticated callers${anonCanSelect ? ' (anon also holds a SELECT grant, so the project anon key reads every row)' : ' (anon has no SELECT grant, so exposure depends on future grants)'}.`,
            remediation: 'Scope the policy USING clause to auth.uid() / an owner column, or restrict it to the authenticated / service_role roles.',
        }));
    }
    return {
        checks: rows.length,
        note: `pg catalog: ${rows.length} tables (${noRls} exposed without RLS, ${backendOnly} backend-only schema tables without RLS)`,
    };
}

function auditSqlMigrations(suite, findings, project, files) {
    const created = new Map(); // table -> file
    const enabled = new Set();
    for (const file of files) {
        const sql = readTextSafe(file);
        if (sql == null) continue;
        const clean = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const createRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?(\w+)"?\.)?"?(\w+)"?\s*\(/gi;
        let m;
        while ((m = createRe.exec(clean))) {
            const schema = (m[1] || 'public').toLowerCase();
            if (schema !== 'public') continue;
            created.set(m[2].toLowerCase(), path.basename(file));
        }
        const rlsRe = /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:"?(\w+)"?\.)?"?(\w+)"?\s+enable\s+row\s+level\s+security/gi;
        while ((m = rlsRe.exec(clean))) {
            if ((m[1] || 'public').toLowerCase() === 'public') enabled.add(m[2].toLowerCase());
        }
    }
    let missing = 0;
    for (const [table, file] of created) {
        if (enabled.has(table)) continue;
        missing++;
        findings.push(finding({
            id: `rls:sql:${project}:${table}`,
            severity: 'MEDIUM',
            suite,
            target: `${project} ${file}`,
            title: `public.${table} created without ENABLE ROW LEVEL SECURITY in migrations`,
            detail: `CREATE TABLE public.${table} appears in ${file}, but no ALTER TABLE ... ENABLE ROW LEVEL SECURITY was found in ${project}'s SQL.`,
            remediation: `Add "ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;" plus least-privilege policies to the migration.`,
        }));
    }
    return { checks: created.size, note: `${project} SQL: ${created.size} public tables, ${missing} without RLS` };
}

function decodeJwtPayload(token) {
    try {
        const part = String(token).split('.')[1];
        return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    } catch {
        return null;
    }
}

function discoverSynapseAnonConfig() {
    const files = walkFiles(path.join(SYNAPSE_DIR, 'src'), { exts: new Set(['.ts', '.tsx', '.js', '.jsx']) });
    const env = parseEnvFile(path.join(SYNAPSE_DIR, '.env')) || {};
    let url = env.EXPO_PUBLIC_SUPABASE_URL || null;
    let key = env.EXPO_PUBLIC_SUPABASE_ANON_KEY || null;
    for (const f of files) {
        if (url && key) break;
        const text = readTextSafe(f);
        if (!text) continue;
        if (!url) {
            const m = text.match(/https:\/\/[a-z0-9]{20}\.supabase\.co/);
            if (m) url = m[0];
        }
        if (!key) {
            const pub = text.match(/sb_publishable_[0-9A-Za-z_-]{10,}/);
            if (pub) key = pub[0];
            else {
                for (const jm of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g)) {
                    if (decodeJwtPayload(jm[0])?.role === 'anon') {
                        key = jm[0];
                        break;
                    }
                }
            }
        }
    }
    return url && key ? { url, key } : null;
}

// ToDo webapp anon config now lives only in env files (the literal was removed from src/lib/supabase.ts).
function discoverTodoAnonConfig() {
    const webDir = path.join(TODO_DIR, 'render-webapp');
    let url = null;
    let key = null;
    for (const name of ['.env', '.env.local', '.env.production', '.env.production.local']) {
        const env = parseEnvFile(path.join(webDir, name)) || {};
        if (!url && env.NEXT_PUBLIC_SUPABASE_URL) url = String(env.NEXT_PUBLIC_SUPABASE_URL).trim();
        if (!key && env.NEXT_PUBLIC_SUPABASE_ANON_KEY) key = String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY).trim();
        if (url && key) break;
    }
    if (!url && process.env.SUPABASE_URL) url = process.env.SUPABASE_URL;
    if (!key && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    return url && key ? { url, key } : null;
}

async function anonListProbe(suite, findings, { project, baseUrl, anonKey, table, sensitiveByName = false }) {
    if (!allowOrigin(baseUrl, { supabaseOnly: true })) return { checked: false };
    const headers = { apikey: anonKey, authorization: `Bearer ${anonKey}` };
    const idRes = await safeGet(`${baseUrl.replace(/\/+$/, '')}/rest/v1/${table}?select=id&limit=2`, { headers, parseJson: true });
    if (!idRes.ok || idRes.status !== 200 || !Array.isArray(idRes.json) || idRes.json.length === 0) {
        return { checked: idRes.ok, exposed: false, status: idRes.status };
    }
    // Rows are listable by an unauthenticated anon caller — inspect column NAMES of up to 2 rows (values discarded).
    const fullRes = await safeGet(`${baseUrl.replace(/\/+$/, '')}/rest/v1/${table}?select=*&limit=2`, { headers, parseJson: true });
    const rows = Array.isArray(fullRes.json) ? fullRes.json : [];
    const piiKeys = new Set();
    for (const row of rows) {
        for (const [k, v] of Object.entries(row || {})) {
            if (PII_KEY_RE.test(k) && v !== null && v !== '' && v !== undefined) piiKeys.add(k);
        }
    }
    const columns = rows[0] ? Object.keys(rows[0]) : [];
    const leaksPii = piiKeys.size > 0;
    const sensitiveTable = sensitiveByName && SENSITIVE_TABLE_RE.test(table);
    findings.push(finding({
        id: `rls:anon:${project}:${table}`,
        severity: leaksPii || sensitiveTable ? 'HIGH' : 'MEDIUM',
        suite,
        target: `${project} ${new URL(baseUrl).hostname} /rest/v1/${table}`,
        title: leaksPii
            ? `Unauthenticated anon key can list ${table} rows including private fields (${[...piiKeys].join(', ')})`
            : sensitiveTable
                ? `Unauthenticated anon key can list rows of sensitive table ${table}`
                : `Unauthenticated anon key can list ${table} rows (no private fields detected)`,
        detail: `GET /rest/v1/${table}?select=id&limit=2 with only the public anon key returned ${idRes.json.length} row(s). ` +
            `Visible columns: ${columns.slice(0, 25).join(', ') || 'n/a'}. Values were not stored or logged.`,
        remediation: leaksPii || sensitiveTable
            ? `Tighten RLS on public.${table}: drop anon/public SELECT policies, restrict SELECT to authenticated owners (auth.uid()), and route server-side reads through the service role. ` +
              'If some fields must be public (e.g. a leaderboard), expose them through a view/RPC that omits private columns.'
            : `Confirm ${table} is intentionally public; otherwise restrict its SELECT policy to authenticated owners.`,
    }));
    return { checked: true, exposed: true, status: idRes.status };
}

async function suiteSupabaseRls(ctx) {
    const suite = 'supabase_rls_and_anon_isolation';
    const findings = [];
    const notes = [];
    let checksRun = 0;
    const scope = ctx.repo;

    // 1. Live Turn90 Postgres RLS catalog
    if (!ctx.offline && (scope === 'all' || scope === 'turn90')) {
        try {
            const r = await auditLivePostgresRls(suite, findings);
            checksRun += r.checks;
            notes.push(r.note);
        } catch (err) {
            notes.push(`live catalog unavailable (${scrub(err.message)})`);
        }
    }

    // 2. Static SQL migration RLS audit
    if (scope === 'all' || scope === 'synapse') {
        const f = path.join(SYNAPSE_DIR, 'supabase_setup.sql');
        if (fs.existsSync(f)) {
            const r = auditSqlMigrations(suite, findings, 'SYNAPSE App', [f]);
            checksRun += r.checks;
            notes.push(r.note);
        }
    }
    if (scope === 'all' || scope === 'todo') {
        const dir = path.join(TODO_DIR, 'supabase');
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).map((n) => path.join(dir, n)) : [];
        if (files.length) {
            const r = auditSqlMigrations(suite, findings, 'ToDo App', files);
            checksRun += r.checks;
            notes.push(r.note);
        }
    }

    // 3. Unauthenticated anon-key list probes (read-only, limit 2)
    if (!ctx.offline) {
        if (scope === 'all' || scope === 'synapse') {
            const cfg = discoverSynapseAnonConfig();
            if (cfg) {
                const r = await anonListProbe(suite, findings, { project: 'SYNAPSE App', baseUrl: cfg.url, anonKey: cfg.key, table: 'profiles' });
                checksRun++;
                notes.push(`SYNAPSE anon profiles probe: ${r.checked ? (r.exposed ? 'rows listable' : `denied/empty (HTTP ${r.status})`) : 'unreachable'}`);
            } else {
                notes.push('SYNAPSE anon config not found in src/');
            }
        }
        if (scope === 'all' || scope === 'todo') {
            const cfg = discoverTodoAnonConfig();
            const url = cfg && cfg.url;
            const key = cfg && cfg.key;
            let sameProject = false;
            try {
                // Only probe the ToDo project itself; when the daemon env has no SUPABASE_URL, trust the webapp .env.
                sameProject = Boolean(url) && (!process.env.SUPABASE_URL || new URL(url).origin === new URL(process.env.SUPABASE_URL).origin);
            } catch {
                sameProject = false;
            }
            if (!url || !key) {
                notes.push('ToDo anon probes skipped: NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY not found in render-webapp/.env(.local)');
            } else if (!sameProject) {
                notes.push('ToDo anon probes skipped: render-webapp Supabase URL differs from daemon SUPABASE_URL');
            }
            if (url && key && sameProject) {
                let exposed = 0;
                for (const table of ['agent_jobs', 'agent_settings', 'tasks', 'ideas', 'projects']) {
                    const r = await anonListProbe(suite, findings, { project: 'ToDo App', baseUrl: url, anonKey: key, table, sensitiveByName: true });
                    checksRun++;
                    if (r.exposed) exposed++;
                }
                notes.push(`ToDo anon probes: ${exposed}/5 tables listable with the public anon key`);
            }
        }
    }

    return suiteResult(suite, { findings, checksRun, summary: notes.join(' · ') || 'No applicable checks for this scope.' });
}

// ---------------------------------------------------------------------------
// Suite 3: 843FC PocketBase collection isolation
// ---------------------------------------------------------------------------
async function suitePocketbase(ctx) {
    const suite = 'pocketbase_843fc_isolation';
    if (ctx.offline) return skipped(suite, 'Skipped (--offline).');
    if (!(ctx.repo === 'all' || ctx.repo === '843fc')) return skipped(suite, `Not in scope for --repo=${ctx.repo}.`);
    if (ctx.mode === 'gate' || ctx.mode === 'quick') return skipped(suite, 'Skipped in fast gate mode (run scan --repo=843fc).');

    const PRIVATE = ['users', '_superusers', 'subscribers', 'members', 'donations', 'contacts'];
    const PB_PII_RE = /(e-?mail|phone|password|token|tokenKey|address|card|amount)/i;
    const findings = [];
    let checksRun = 0;
    let reachable = 0;
    const statuses = [];

    for (const name of PRIVATE) {
        checksRun++;
        const res = await safeGet(`${PB_BASE}/api/collections/${encodeURIComponent(name)}/records?perPage=1`, { timeoutMs: 8000, parseJson: true });
        if (!res.ok) {
            statuses.push(`${name}:ERR`);
            continue;
        }
        reachable++;
        statuses.push(`${name}:${res.status}`);
        if ([401, 403, 404].includes(res.status)) continue;
        if (res.status === 200) {
            const items = Array.isArray(res.json?.items) ? res.json.items : [];
            const piiKeys = new Set();
            for (const it of items) {
                for (const [k, v] of Object.entries(it || {})) if (PB_PII_RE.test(k) && v !== '' && v != null) piiKeys.add(k);
            }
            if (items.length && piiKeys.size) {
                findings.push(finding({
                    id: `pb:843fc:${name}:pii_public`,
                    severity: 'CRITICAL',
                    suite,
                    target: `${PB_BASE}/api/collections/${name}/records`,
                    title: `Unauthenticated request lists "${name}" records with private fields (${[...piiKeys].join(', ')})`,
                    detail: `HTTP 200 with ${items.length} item(s) on perPage=1 (totalItems=${res.json?.totalItems ?? '?'}). Values discarded.`,
                    remediation: `In PocketBase Admin → Collections → ${name} → API Rules, set List/View rules to admin-only (leave empty) or @request.auth.id != "".`,
                }));
            } else if (items.length) {
                findings.push(finding({
                    id: `pb:843fc:${name}:records_public`,
                    severity: 'MEDIUM',
                    suite,
                    target: `${PB_BASE}/api/collections/${name}/records`,
                    title: `Unauthenticated request lists "${name}" records (no PII fields detected)`,
                    detail: `HTTP 200 with ${items.length} item(s) (totalItems=${res.json?.totalItems ?? '?'}).`,
                    remediation: `Confirm "${name}" is intentionally public; otherwise lock its List/View API rules.`,
                }));
            }
            // 200 with empty items → list rule filters anonymous callers to nothing: OK.
        } else {
            findings.push(finding({
                id: `pb:843fc:${name}:unexpected_status`,
                severity: 'LOW',
                suite,
                target: `${PB_BASE}/api/collections/${name}/records`,
                title: `Unexpected HTTP ${res.status} for private collection`,
                detail: 'Not a leak, but denial (401/403/404) was not positively confirmed.',
                remediation: 'Verify the collection API rules in PocketBase Admin.',
            }));
        }
    }

    checksRun++;
    const posts = await safeGet(`${PB_BASE}/api/collections/posts/records?perPage=1`, { timeoutMs: 8000, maxBodyBytes: 8192 });
    statuses.push(`posts:${posts.ok ? posts.status : 'ERR'}`);
    if (posts.ok) reachable++;

    if (reachable === 0) return skipped(suite, `PocketBase unreachable at ${PB_BASE} (${statuses.join(', ')}).`);
    if (posts.ok && posts.status !== 200) {
        findings.push(finding({
            id: 'pb:843fc:posts:not_public',
            severity: 'LOW',
            suite,
            target: `${PB_BASE}/api/collections/posts/records`,
            title: `Public "posts" collection returned HTTP ${posts.status}`,
            detail: 'Informational: the public blog feed is expected to be readable (200).',
            remediation: 'If the 843fc.org blog relies on this collection, confirm its List rule is public.',
        }));
    }
    return suiteResult(suite, { findings, checksRun, summary: `${PB_BASE} → ${statuses.join(', ')}` });
}

// ---------------------------------------------------------------------------
// Suite 4: Static API route auth audit (Express + Next.js)
// ---------------------------------------------------------------------------
const EXPRESS_GUARD_RE = /\b(authenticateToken|requirePin|requireAdmin|requireRole|adminOnly|requireAuth|requireStaff|requireStaffOrAdmin)\b/;
const INLINE_GUARD_RE = /\b(tryAttachOptionalUser|jwt\.verify|isLiveAdminUser|timingSafeEqual|CRON_SECRET)\b|x-[a-z-]*secret/;
// Intentionally public: auth bootstrap + health + public namespaces.
const EXPRESS_PUBLIC_RE = /^\/api\/(auth\/(login|logout|register|pin-login|forgot-password|reset-password|verify[\w-]*)|health|public\/.*|voice-calibration\/.*)$/;
// Static reference catalogs with no participant data (one aggregated LOW note).
const EXPRESS_REFERENCE_RE = /^\/api\/(training\/cbt-modules|jobs|reentry\/resources|briefcase\/schema|lscmi\/probation-planner-definitions|templates\/all|documents\/guides)$/;
// Login-screen uploads that are deliberately usable without a session (optional auth).
const EXPRESS_PUBLIC_UPLOAD_RE = /^\/api\/(upload-audio|interviews\/manual-entry)$/;
// Login-screen LS/CMI intake endpoints (progress polling + live 158-item turn evaluator). Advisory only
// when the registration carries its named pre-login guard (job-id validation and/or per-IP rate limit).
const EXPRESS_PRELOGIN_INTAKE_RE = /^\/api\/(interviews\/upload-jobs\/:jobId|lscmi\/interview-158-turn)$/;
const EXPRESS_PRELOGIN_GUARD_RE = /\b(guardPreLoginUploadJob|rateLimitPreLoginIntake)\b/;
const EXPRESS_SENSITIVE_RE = /^\/api\/(admin|supervision|documents|file-content|interviews|voice|pm|cm|participant|portal|workspace|lscmi|daily-ops|cummins-lot|submit-feedback|adjust-action-plan)/;

function auditExpressRoutes(suite, findings) {
    const files = [path.join(TURN90_APP_DIR, 'server.js')];
    const servicesDir = path.join(TURN90_APP_DIR, 'services');
    if (fs.existsSync(servicesDir)) {
        for (const n of fs.readdirSync(servicesDir)) if (n.endsWith('.js')) files.push(path.join(servicesDir, n));
    }

    // Router-level guards: app.use([...prefixes], ... authenticateToken ...)
    const guardedPrefixes = [];
    const serverSrc = readTextSafe(files[0], 8 * 1024 * 1024) || '';
    const prefixArr = serverSrc.match(/ADMIN_PREVIEW_GATED_PREFIXES\s*=\s*\[([\s\S]*?)\]/);
    if (prefixArr && /app\.use\(\s*ADMIN_PREVIEW_GATED_PREFIXES[\s\S]{0,300}authenticateToken/.test(serverSrc)) {
        for (const m of prefixArr[1].matchAll(/['"`](\/api\/[^'"`]+)['"`]/g)) guardedPrefixes.push(m[1]);
    }
    for (const m of serverSrc.matchAll(/app\.use\(\s*['"`](\/api\/[^'"`]+)['"`]\s*,\s*([^)]{0,200})/g)) {
        if (EXPRESS_GUARD_RE.test(m[2])) guardedPrefixes.push(m[1]);
    }

    let total = 0;
    const reference = [];
    for (const file of files) {
        const src = file === files[0] ? serverSrc : readTextSafe(file, 8 * 1024 * 1024);
        if (!src) continue;
        // File-local middleware arrays (e.g. `const staffGuards = [authenticateToken, requireRole('staff')]`) so
        // `app.get('/api/x', ...staffGuards, handler)` is recognized as guarded just like inline middleware.
        const localArrays = new Map();
        for (const am of src.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]+)\]/g)) localArrays.set(am[1], am[2]);
        const expandSpreads = (text) =>
            localArrays.size ? text.replace(/\.\.\.\s*([A-Za-z_$][\w$]*)/g, (all, ident) => (localArrays.has(ident) ? localArrays.get(ident) : all)) : text;
        const re = /app\.(get|post|put|patch|delete)\s*\(\s*['"`](\/api\/[^'"`]+)['"`]/g;
        const regs = [];
        let m;
        while ((m = re.exec(src))) regs.push({ index: m.index, end: re.lastIndex, method: m[1].toUpperCase(), route: m[2] });
        for (let i = 0; i < regs.length; i++) {
            const r = regs[i];
            total++;
            const next = regs[i + 1] ? regs[i + 1].index : Math.min(src.length, r.end + 6000);
            const block = src.slice(r.end, next);
            const head = expandSpreads(block.split(/=>|\bfunction\b/)[0].slice(0, 600)); // middleware list before the handler
            if (EXPRESS_GUARD_RE.test(head)) continue;
            if (guardedPrefixes.some((p) => r.route === p || r.route.startsWith(`${p}/`))) continue;
            if (EXPRESS_PUBLIC_RE.test(r.route)) continue;
            const rel = path.relative(TURN90_APP_DIR, file);
            const line = lineOf(src, r.index);
            if (EXPRESS_REFERENCE_RE.test(r.route) && r.method === 'GET') {
                reference.push(r.route);
                continue;
            }
            const inline = INLINE_GUARD_RE.test(block.slice(0, 6000));
            const mutation = r.method !== 'GET';
            let severity;
            let title;
            let remediation = 'Add authenticateToken + requireRole(...) (or requireAdmin for /api/admin/*) middleware to this registration.';
            if (EXPRESS_PRELOGIN_INTAKE_RE.test(r.route) && EXPRESS_PRELOGIN_GUARD_RE.test(head)) {
                severity = r.method === 'GET' && r.route.endsWith('interview-158-turn') ? 'LOW' : 'MEDIUM';
                title = 'Intentional pre-login LS/CMI intake endpoint (rate-limited, anonymous allowed)';
                remediation = 'Advisory: keep the pre-login guard (job-id format check + per-IP rate limit), return progress-only payloads to anonymous callers, and keep the Gemini daily cap in place.';
            } else if (EXPRESS_PUBLIC_UPLOAD_RE.test(r.route)) {
                severity = 'MEDIUM';
                title = 'Login-screen upload accepts anonymous callers (optional auth)';
                remediation = 'Keep anonymous upload only if required; add per-IP rate limiting, file-size/type bounds and a Gemini cost cap for unauthenticated callers.';
            } else if (inline) {
                severity = 'MEDIUM';
                title = 'Route relies on inline/optional auth instead of middleware';
                remediation = 'Verify the handler rejects anonymous callers before reading data; prefer authenticateToken middleware.';
            } else if (EXPRESS_SENSITIVE_RE.test(r.route) || mutation) {
                severity = 'HIGH';
                title = mutation
                    ? `Unauthenticated ${r.method} mutation / side-effect route`
                    : 'Unauthenticated read of participant/admin data';
            } else {
                severity = 'MEDIUM';
                title = 'Unauthenticated GET route (confirm intentionally public)';
            }
            findings.push(finding({
                id: `routes:turn90:${r.method}:${r.route}`,
                severity,
                suite,
                target: `Turn90 ${rel}:${line}`,
                title: `${title}: ${r.method} ${r.route}`,
                detail: EXPRESS_PRELOGIN_INTAKE_RE.test(r.route) && EXPRESS_PRELOGIN_GUARD_RE.test(head)
                    ? `Anonymous access is intentional for the login-screen "Record New LS/CMI Interview" flow; guarded by ${head.match(EXPRESS_PRELOGIN_GUARD_RE)[1]}.`
                    : `No authenticateToken / requirePin / requireAdmin / requireRole middleware on this registration and no guarded router prefix covers it${inline ? ' (handler uses optional/inline auth)' : ''}.`,
                remediation,
            }));
        }
    }
    if (reference.length) {
        findings.push(finding({
            id: 'routes:turn90:public_reference_catalogs',
            severity: 'LOW',
            suite,
            target: 'Turn90 server.js',
            title: `${reference.length} public reference-catalog GET route(s)`,
            detail: `Classified as intentionally public static catalogs: ${reference.join(', ')}.`,
            remediation: 'No action unless any of these starts returning participant-specific data.',
        }));
    }
    return { checks: total, note: `Turn90 Express: ${total} /api registrations audited` };
}

const NEXT_AUTH_RE = /(getServerSession|auth\(\)|currentUser\(|supabase\.auth\.getUser|getUser\(|headers\(\)\.get\(\s*['"](authorization|x-[a-z-]+)['"]|(req|request)\.headers\.get\(\s*['"](authorization|x-[a-z-]*(secret|token|key|signature)[a-z-]*)['"]|timingSafeEqual|CRON_SECRET|WEBHOOK_SECRET|_SECRET\b|verifySignature|searchParams\.get\(\s*['"](secret|token|key)['"])/;
const NEXT_BOUNDS_RE = /(\.length\s*>|maxLength|\.slice\(0,|z\.object|zod|content-length|MAX_[A-Z_]*(BYTES|LEN|CHARS|SIZE))/;

function auditNextRoutes(suite, findings, project, appDir) {
    const apiDir = path.join(appDir, 'src', 'app', 'api');
    if (!fs.existsSync(apiDir)) return { checks: 0, note: `${project}: no src/app/api` };
    const hasMiddlewareGuard = ['src/middleware.ts', 'middleware.ts', 'src/middleware.js'].some((p) => {
        const t = readTextSafe(path.join(appDir, p));
        return t && /\/api/.test(t) && NEXT_AUTH_RE.test(t);
    });
    const files = walkFiles(apiDir, { exts: new Set(['.ts', '.js']) }).filter((f) => /\/route\.(ts|js)$/.test(f));
    let unguarded = 0;
    for (const file of files) {
        const src = readTextSafe(file);
        if (!src) continue;
        const methods = [...src.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
        const mutations = [...new Set(methods.filter((m) => m !== 'GET'))];
        if (!mutations.length || hasMiddlewareGuard || NEXT_AUTH_RE.test(src)) continue;
        unguarded++;
        const routePath = `/api/${path.relative(apiDir, path.dirname(file)).split(path.sep).join('/')}`;
        const bounded = NEXT_BOUNDS_RE.test(src);
        findings.push(finding({
            id: `routes:${project.toLowerCase().replace(/\W+/g, '_')}:${routePath}`,
            severity: 'MEDIUM',
            suite,
            target: `${project} ${path.relative(appDir, file)}`,
            title: `Mutation API without auth/secret guard: ${mutations.join('/')} ${routePath}`,
            detail: `No session, Authorization header, shared-secret or signature check found in this route handler (and no middleware.ts guards /api). ` +
                `${bounded ? 'Some input bounds are present.' : 'No input size bounds detected.'} On a public Render URL anyone can call it.`,
            remediation: 'Require a session check or a shared secret header (compared with crypto.timingSafeEqual), and cap request body / field sizes.',
        }));
    }
    return { checks: files.length, note: `${project}: ${files.length} Next.js route(s), ${unguarded} unguarded mutation route(s)${hasMiddlewareGuard ? ' (middleware guard present)' : ''}` };
}

async function suiteStaticRoutes(ctx) {
    const suite = 'static_api_route_auth_audit';
    const findings = [];
    const notes = [];
    let checksRun = 0;
    const s = ctx.repo;
    if ((s === 'all' || s === 'turn90') && fs.existsSync(TURN90_APP_DIR)) {
        const r = auditExpressRoutes(suite, findings);
        checksRun += r.checks;
        notes.push(r.note);
    }
    if (s === 'all' || s === 'todo') {
        const r = auditNextRoutes(suite, findings, 'ToDo render-webapp', path.join(TODO_DIR, 'render-webapp'));
        checksRun += r.checks;
        notes.push(r.note);
    }
    if (s === 'all' || s === 'synapse') {
        const r = auditNextRoutes(suite, findings, 'SYNAPSE Dojo PWA', SYNAPSE_DOJO_DIR);
        checksRun += r.checks;
        notes.push(r.note);
    }
    if (!notes.length) return skipped(suite, `No route code in scope for --repo=${s}.`);
    return suiteResult(suite, { findings, checksRun, summary: notes.join(' · ') });
}

// ---------------------------------------------------------------------------
// Suite 5: Git-tracked secrets, client-bundle keys & SSN guard
// ---------------------------------------------------------------------------
// Patterns are assembled from fragments so this file never matches its own scanner.
const PK_HEADER = ['-----BEGIN', ' (?:RSA |EC |OPENSSH )?', 'PRIVATE KEY-----'].join('');
// A real key has a base64 body right after the header (raw newlines or JSON-escaped \\n) — string-handling code does not.
const PK_WITH_BODY = `${PK_HEADER}(?:\\\\[nr]|\\s)*[A-Za-z0-9+/=]{40,}`;
const SECRET_PATTERNS = [
    { name: 'slack_token', label: 'Slack token', severity: 'CRITICAL', re: new RegExp('xox[baprs]-[0-9A-Za-z-]{20,}', 'g') },
    { name: 'anthropic_key', label: 'Anthropic API key', severity: 'CRITICAL', re: new RegExp('sk-' + 'ant-[0-9A-Za-z_-]{20,}', 'g') },
    { name: 'openai_key', label: 'OpenAI API key', severity: 'CRITICAL', re: new RegExp('\\bsk-(?:proj-)?[0-9A-Za-z][0-9A-Za-z_-]{31,}', 'g') },
    { name: 'google_api_key', label: 'Google/Gemini API key', severity: 'HIGH', re: new RegExp('AI' + 'za[0-9A-Za-z_-]{35}', 'g') },
    { name: 'private_key', label: 'PEM private key', severity: 'CRITICAL', re: new RegExp(PK_WITH_BODY, 'g') },
    { name: 'supabase_secret_key', label: 'Supabase secret key', severity: 'CRITICAL', re: new RegExp('sb_' + 'secret_[0-9A-Za-z_-]{20,}', 'g') },
    {
        name: 'supabase_service_role_jwt',
        label: 'Supabase service_role JWT',
        severity: 'CRITICAL',
        re: new RegExp('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\\.([A-Za-z0-9_-]{20,})\\.[A-Za-z0-9_-]{20,}', 'g'),
        validate: (m) => decodeJwtPayload(m[0])?.role === 'service_role',
    },
];
const SCAN_EXTS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.json', '.md']);
const SSN_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;
const SELF_FILES = new Set(['mac-daemon/perfai-security.js', 'mac-daemon/perfai-cli.js']);

function looksLikePlaceholder(value) {
    const body = value.replace(/^(xox[baprs]-|sk-ant-|sk-proj-|sk-|AIza|sb_secret_)/, '');
    if (new Set(body).size < 8) return true;
    return /(x{6,}|your[_-]?|example|placeholder|dummy|redacted|\.\.\.)/i.test(value);
}

function isTrackedSecretFile(rel) {
    const base = path.basename(rel);
    if (/^\.env(\.local|\.production|\.prod|\.development|\.staging)?$/.test(base)) return { kind: 'env', severity: 'CRITICAL' };
    if (/^\.env\..*\.local$/.test(base)) return { kind: 'env', severity: 'CRITICAL' };
    if (/^service-account.*\.json$/i.test(base)) return { kind: 'service_account', severity: 'CRITICAL' };
    if (/\.pem$/i.test(base)) return { kind: 'pem', severity: 'CRITICAL', needsPrivateKey: true };
    if (/^token(_[\w-]+)?\.json$/i.test(base)) return { kind: 'oauth_token', severity: 'CRITICAL', needsRefreshToken: true };
    if (/^credentials\.json$/i.test(base)) return { kind: 'oauth_client', severity: 'HIGH', needsClientSecret: true };
    return null;
}

// Values currently configured in Justin's own .env files — used only to compare in memory (never printed).
const configuredSecrets = new Set();
function loadConfiguredSecrets() {
    if (configuredSecrets.size) return;
    const envFiles = [
        path.join(__dirname, '.env'),
        path.join(TURN90_APP_DIR, '.env'),
        path.join(TODO_DIR, 'render-webapp', '.env'),
        path.join(SYNAPSE_DIR, '.env'),
    ];
    for (const f of envFiles) {
        const env = parseEnvFile(f) || {};
        for (const v of Object.values(env)) if (v && v.trim().length >= 20) configuredSecrets.add(v.trim());
    }
}

async function scanRepoSecrets(suite, findings, repo) {
    loadConfiguredSecrets();
    const files = await gitLsFiles(repo.dir);
    if (!files) return { checks: 0, note: `${repo.label}: not a git repo / unavailable` };
    let scanned = 0;
    const pkRe = new RegExp(PK_WITH_BODY);
    for (const rel of files) {
        if (rel.includes('node_modules/') || SELF_FILES.has(rel)) continue;
        const abs = path.join(repo.dir, rel);

        const tracked = isTrackedSecretFile(rel);
        if (tracked) {
            let confirmed = true;
            if (tracked.needsPrivateKey || tracked.needsRefreshToken || tracked.needsClientSecret) {
                const t = readTextSafe(abs) || '';
                if (tracked.needsPrivateKey) confirmed = pkRe.test(t);
                if (tracked.needsRefreshToken) confirmed = /"refresh_token"\s*:\s*"[^"]{10,}"/.test(t);
                if (tracked.needsClientSecret) confirmed = /"client_secret"\s*:\s*"[^"]{8,}"/.test(t);
            }
            if (confirmed && fs.existsSync(abs)) {
                findings.push(finding({
                    id: `secrets:${repo.key}:${rel}:tracked_${tracked.kind}`,
                    severity: tracked.severity,
                    suite,
                    target: `${repo.label}/${rel}`,
                    title: `Secret-bearing file tracked in git (${tracked.kind})`,
                    detail: `${rel} is committed to ${repo.label}'s git index; anyone with repo access (or a leaked clone) gets its credentials.`,
                    remediation: `git rm --cached "${rel}", add it to .gitignore, ROTATE every credential it contains, and consider purging history (git filter-repo).`,
                }));
            }
        }

        const ext = path.extname(rel).toLowerCase();
        if (!SCAN_EXTS.has(ext) || path.basename(rel) === 'package-lock.json') continue;
        const text = readTextSafe(abs, 1024 * 1024);
        if (text == null) continue;
        scanned++;
        for (const p of SECRET_PATTERNS) {
            p.re.lastIndex = 0;
            const seen = new Set();
            let m;
            while ((m = p.re.exec(text))) {
                if (p.name !== 'private_key' && looksLikePlaceholder(m[0])) continue;
                if (p.validate && !p.validate(m)) continue;
                const tag = p.name === 'private_key' ? `L${lineOf(text, m.index)}` : shortTag(m[0]);
                if (seen.has(tag)) continue;
                seen.add(tag);
                let severity = p.severity;
                let note = '';
                const lineText = text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index) === -1 ? undefined : text.indexOf('\n', m.index));
                if (configuredSecrets.has(m[0])) {
                    severity = 'CRITICAL';
                    note = ' This value matches a CURRENTLY CONFIGURED key in one of your .env files.';
                } else if (p.name === 'google_api_key' && /google-services\.json$/.test(rel)) {
                    severity = 'LOW';
                    note = ' Firebase Android config keys are public by design; ensure the key is restricted to the app package / SHA-1 in Google Cloud Console.';
                } else if (p.name !== 'private_key' && /\b(mock|fake|dummy|example|sample|fixture)\w*/i.test(lineText)) {
                    severity = 'LOW';
                    note = ' Looks like a test fixture (does not match any configured key); confirm it was never a real key, or replace it with an obviously fake value.';
                }
                findings.push(finding({
                    id: `secrets:${repo.key}:${rel}:${p.name}:${tag}`,
                    severity,
                    suite,
                    target: `${repo.label}/${rel}:${lineOf(text, m.index)}`,
                    title: `${p.label} hard-coded in tracked source`,
                    detail: `Matched value ${p.name === 'private_key' ? '[PEM header]' : redact(m[0])} (sha256 tag ${shortTag(m[0])}).${note}`,
                    remediation: 'Move it to an untracked .env / platform secret, ROTATE the key at the provider, and purge it from git history.',
                }));
            }
        }
    }
    return { checks: scanned, note: `${repo.label}: ${files.length} tracked / ${scanned} scanned` };
}

const CLIENT_PREFIX_RE = /^(EXPO_PUBLIC_|NEXT_PUBLIC_|VITE_|REACT_APP_)/;
const SERVER_ONLY_KEY_RE = /(GEMINI|OPENAI|ANTHROPIC|ELEVENLABS|CLAUDE|RESEND|STRIPE_SECRET|SECRET|PRIVATE|PASSWORD)/;

function auditClientBundleEnv(suite, findings, project, dir) {
    let checks = 0;
    let entries = [];
    try {
        entries = fs.readdirSync(dir).filter((n) => /^\.env(\..+)?$/.test(n) && !/example|sample|template/i.test(n));
    } catch {
        return 0;
    }
    for (const name of entries) {
        const env = parseEnvFile(path.join(dir, name));
        if (!env) continue;
        for (const key of Object.keys(env)) {
            checks++;
            if (!CLIENT_PREFIX_RE.test(key) || !env[key]) continue;
            const isServiceRole = /SERVICE_ROLE|SUPABASE_SECRET/.test(key);
            if (!isServiceRole && !SERVER_ONLY_KEY_RE.test(key)) continue;
            findings.push(finding({
                id: `bundle:${project.toLowerCase().replace(/\W+/g, '_')}:${name}:${key}`,
                severity: isServiceRole ? 'CRITICAL' : 'MEDIUM',
                suite,
                target: `${project}/${name}`,
                title: isServiceRole
                    ? `${key} is exposed to the client bundle`
                    : `Paid/server key ${key} is compiled into the client bundle`,
                detail: isServiceRole
                    ? 'A client-prefixed SERVICE_ROLE key ships to every browser/device and bypasses all RLS.'
                    : `Client-prefixed env vars are inlined into the shipped JS/APK/IPA bundle (value ${redact(env[key])}); anyone can extract and bill against the key.`,
                remediation: isServiceRole
                    ? `Remove the client prefix immediately, ROTATE the service role key in Supabase, and only use it server-side.`
                    : 'Proxy the provider call through a Supabase Edge Function / server route that holds the un-prefixed key, and restrict the key by app/referrer before public store scale.',
            }));
        }
    }
    return checks;
}

function auditJwtFallback(suite, findings) {
    const serverPath = path.join(TURN90_APP_DIR, 'server.js');
    const src = readTextSafe(serverPath, 8 * 1024 * 1024);
    if (!src) return 0;
    const m = src.match(/JWT_SECRET\s*=\s*process\.env\.JWT_SECRET\s*\|\|\s*['"`]([^'"`]+)['"`]/);
    if (!m) return 1;
    const env = parseEnvFile(path.join(TURN90_APP_DIR, '.env')) || {};
    findings.push(finding({
        id: 'secrets:turn90:server.js:jwt_secret_fallback',
        severity: 'HIGH',
        suite,
        target: `Turn90 apps/first-shift/server.js:${lineOf(src, m.index)}`,
        title: 'JWT_SECRET falls back to a hard-coded literal committed to git',
        detail: `If JWT_SECRET is unset in any environment, tokens are signed with a value (${redact(m[1])}) readable by anyone with repo access, ` +
            `so admin tokens can be forged. Local first-shift/.env ${env.JWT_SECRET ? 'sets' : 'does NOT set'} JWT_SECRET.`,
        remediation: 'Fail closed: throw at startup when JWT_SECRET is missing (at least in production), set a long random JWT_SECRET in Render + local .env, and rotate (re-login) all sessions.',
    }));
    return 1;
}

function scanSsnFiles(suite, findings, label, files, rootDir) {
    let checks = 0;
    for (const abs of files) {
        const text = readTextSafe(abs, 5 * 1024 * 1024);
        if (text == null) continue;
        checks++;
        SSN_RE.lastIndex = 0;
        const hits = [];
        let m;
        while ((m = SSN_RE.exec(text))) hits.push(lineOf(text, m.index));
        if (!hits.length) continue;
        const rel = path.relative(rootDir, abs);
        findings.push(finding({
            id: `ssn:${label.toLowerCase().replace(/\W+/g, '_')}:${rel}`,
            severity: 'CRITICAL',
            suite,
            target: `${label}/${rel}`,
            title: `${hits.length} SSN-formatted value(s) in ${label}`,
            detail: `SSN pattern found on line(s) ${hits.slice(0, 10).join(', ')}${hits.length > 10 ? '…' : ''}. Values are never printed.`,
            remediation: 'Remove/mask the SSN(s) (***-**-1234 at most), purge from git history if tracked, and log a HIPAA/PII incident review if participant data.',
        }));
    }
    return checks;
}

async function suiteSecrets(ctx) {
    const suite = 'secrets_bundle_and_pii_hygiene';
    const findings = [];
    const notes = [];
    let checksRun = 0;
    const s = ctx.repo;

    const repos = s === 'all' ? REPOS : REPOS.filter((r) => r.key === s);
    for (const repo of repos) {
        if (!fs.existsSync(repo.dir)) continue;
        const r = await scanRepoSecrets(suite, findings, repo);
        checksRun += r.checks;
        notes.push(r.note);
    }

    if (s === 'all' || s === 'turn90') checksRun += auditJwtFallback(suite, findings);
    if (s === 'all' || s === 'synapse') {
        checksRun += auditClientBundleEnv(suite, findings, 'SYNAPSE App', SYNAPSE_DIR);
        checksRun += auditClientBundleEnv(suite, findings, 'SYNAPSE Dojo PWA', SYNAPSE_DOJO_DIR);
    }
    if (s === 'all' || s === 'todo') checksRun += auditClientBundleEnv(suite, findings, 'ToDo render-webapp', path.join(TODO_DIR, 'render-webapp'));

    // HIPAA / participant SSN guard
    if (s === 'all' || s === 'training') {
        const tracked = (await gitLsFiles(TRAINING_DIR)) || [];
        const md = tracked.filter((f) => f.endsWith('.md')).map((f) => path.join(TRAINING_DIR, f));
        const n = scanSsnFiles(suite, findings, 'Training-Agent', md, TRAINING_DIR);
        checksRun += n;
        notes.push(`SSN guard: ${n} Training-Agent markdown file(s)`);
    }
    if (s === 'all' || s === 'turn90') {
        const pub = path.join(TURN90_APP_DIR, 'public');
        const files = walkFiles(pub, { exts: new Set(['.html', '.js', '.json', '.css', '.txt', '.md', '.csv']) });
        const n = scanSsnFiles(suite, findings, 'Turn90 public', files, pub);
        checksRun += n;
        notes.push(`SSN guard: ${n} Turn90 public asset(s)`);
    }

    return suiteResult(suite, { findings, checksRun, summary: notes.join(' · ') });
}

// ---------------------------------------------------------------------------
// Orchestration & reports
// ---------------------------------------------------------------------------
function normalizeOptions(opts = {}) {
    const mode = ['full', 'gate', 'quick'].includes(opts.mode) ? opts.mode : 'full';
    const repo = REPO_SCOPES.includes(String(opts.repo || 'all').toLowerCase()) ? String(opts.repo || 'all').toLowerCase() : 'all';
    return { mode, repo, offline: Boolean(opts.offline), requireLive: Boolean(opts.requireLive), writeReport: opts.writeReport !== false };
}

async function runSuiteSafely(name, fn, ctx) {
    const started = Date.now();
    try {
        const res = await fn(ctx);
        res.durationMs = Date.now() - started;
        return res;
    } catch (err) {
        const res = errored(name, err);
        res.durationMs = Date.now() - started;
        return res;
    }
}

/**
 * Run a PerfAI Security scan.
 * @param {{ mode?: 'full'|'gate'|'quick', repo?: string, offline?: boolean, requireLive?: boolean, writeReport?: boolean }} opts
 */
async function runPerfaiScan(opts = {}) {
    const ctx = normalizeOptions(opts);
    const started = Date.now();
    const plan = [];

    if (ctx.mode === 'full') {
        if (ctx.repo === 'all' || ctx.repo === 'turn90') plan.push(['turn90_cross_tenant_bola', suiteTurn90Bola]);
        plan.push(['supabase_rls_and_anon_isolation', suiteSupabaseRls]);
        plan.push(['pocketbase_843fc_isolation', suitePocketbase]);
        plan.push(['static_api_route_auth_audit', suiteStaticRoutes]);
        plan.push(['secrets_bundle_and_pii_hygiene', suiteSecrets]);
    } else {
        // gate / quick: fast local-only checks scoped to one repo, + BOLA for Turn90 when the local server is up.
        plan.push(['secrets_bundle_and_pii_hygiene', suiteSecrets]);
        plan.push(['static_api_route_auth_audit', suiteStaticRoutes]);
        if (ctx.repo === 'turn90' || ctx.repo === 'all') plan.push(['turn90_cross_tenant_bola', suiteTurn90Bola]);
    }

    const suites = await Promise.all(plan.map(([name, fn]) => runSuiteSafely(name, fn, ctx)));
    suites.sort((a, b) => SUITE_NAMES.indexOf(a.suite) - SUITE_NAMES.indexOf(b.suite));

    const findings = suites.flatMap((s) => s.findings);
    const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const f of findings) counts[f.severity]++;
    const blockingCount = counts.CRITICAL + counts.HIGH;

    const report = {
        generatedAt: new Date().toISOString(),
        mode: ctx.mode,
        repo: ctx.repo,
        durationMs: Date.now() - started,
        passed: blockingCount === 0,
        blockingCount,
        counts,
        suites,
    };
    if (ctx.writeReport) {
        try {
            writeReports(report);
        } catch (err) {
            report.reportWriteError = err.message;
        }
    }
    return report;
}

function writeAtomic(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
}

function mdEscape(s) {
    return String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderMarkdown(report) {
    const when = new Date(report.generatedAt).toLocaleString('en-US', { timeZone: 'America/New_York' });
    const lines = [
        '# 🛡️ PerfAI Security Report',
        '',
        `**Generated:** ${when} ET · **Mode:** ${report.mode} · **Scope:** ${report.repo} · **Duration:** ${(report.durationMs / 1000).toFixed(1)}s`,
        '',
        `**Verdict:** ${report.passed ? '✅ PASS — no CRITICAL/HIGH findings' : `❌ FAIL — ${report.blockingCount} blocking (CRITICAL/HIGH) finding(s)`}`,
        '',
        '| CRITICAL | HIGH | MEDIUM | LOW |',
        '|---:|---:|---:|---:|',
        `| ${report.counts.CRITICAL} | ${report.counts.HIGH} | ${report.counts.MEDIUM} | ${report.counts.LOW} |`,
        '',
        '## Suites',
        '',
        '| Suite | Status | Checks | Findings | Summary |',
        '|---|---|---:|---:|---|',
        ...report.suites.map((s) => `| \`${s.suite}\` | ${s.status} | ${s.checksRun} | ${s.findings.length} | ${mdEscape(s.summary)} |`),
        '',
    ];
    const all = report.suites.flatMap((s) => s.findings);
    const blocking = all.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH');
    if (blocking.length) {
        lines.push('## Blocking findings (fix first)', '');
        for (const f of blocking) {
            lines.push(`### [${f.severity}] ${f.title}`, '', `- **Target:** ${f.target}`, `- **Detail:** ${f.detail}`, `- **Remediation:** ${f.remediation}`, `- **ID:** \`${f.id}\``, '');
        }
    }
    const rest = all.filter((f) => f.severity === 'MEDIUM' || f.severity === 'LOW');
    if (rest.length) {
        lines.push('## Advisory findings', '', '| Severity | Title | Target | Remediation |', '|---|---|---|---|');
        for (const f of rest) lines.push(`| ${f.severity} | ${mdEscape(f.title)} | ${mdEscape(f.target)} | ${mdEscape(f.remediation)} |`);
        lines.push('');
    }
    if (!all.length) lines.push('_No findings._', '');
    return lines.join('\n');
}

function writeReports(report) {
    writeAtomic(REPORT_JSON, JSON.stringify(report, null, 2));
    writeAtomic(REPORT_MD, renderMarkdown(report));
}

function getLatestPerfaiReport() {
    try {
        return JSON.parse(fs.readFileSync(REPORT_JSON, 'utf8'));
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Scheduled sweep + Trello alert staging
// ---------------------------------------------------------------------------
function readState() {
    try {
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function patchState(patch) {
    // Read-modify-write of only the PerfAI keys; sync.js saveState() merges these back from disk.
    const state = readState();
    Object.assign(state, patch);
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function fingerprintFindings(findings) {
    const ids = findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').map((f) => f.id).sort();
    return crypto.createHash('sha256').update(ids.join('\n')).digest('hex');
}

/** Map a finding to an AI Builder repo key (code-runner REPO_MAP) or null when no repo fix applies. */
function repoKeyForFinding(f) {
    const t = `${f.id} ${f.target}`;
    if (/turn90/i.test(t)) return 'turn90';
    if (/SYNAPSE App/.test(f.target) || /:synapse:/.test(f.id) || /SYNAPSE App/.test(t)) return 'synapse';
    if (/ToDo/i.test(t) || /:todo:/.test(f.id)) return 'todo';
    return null;
}

function buildRemediationPrompt(blocking, report) {
    return [
        'PerfAI Security found the following CRITICAL/HIGH issues. Remediate ONLY the findings that belong to the repository you are running in.',
        'Rules: minimal, surgical fixes; never print or commit secret values; if a secret is exposed, remove it from tracked code and note that Justin must ROTATE it (you cannot rotate keys).',
        'Do not weaken existing auth; prefer adding authenticateToken/requireRole/requireAdmin middleware or session checks. Keep intentionally public routes public.',
        `After fixing, run: node "${CLI_PATH}" gate --repo=<this repo> and include its output in your summary.`,
        '',
        ...blocking.map((f, i) => `${i + 1}. [${f.severity}] ${f.title}\n   Target: ${f.target}\n   Detail: ${f.detail}\n   Fix: ${f.remediation}\n   ID: ${f.id}`),
        '',
        `Report generated ${report.generatedAt} (full report: ${REPORT_MD}).`,
    ].join('\n');
}

async function stagePerfaiAlertCard(report, blocking, fingerprint) {
    const { supabase } = require('./supabase');
    if (!supabase) return { staged: false, reason: 'no_supabase' };
    const reposAffected = [...new Set(blocking.map(repoKeyForFinding).filter(Boolean))];
    const nowIso = new Date().toISOString();
    const id = crypto.randomUUID();
    const title = `🛡️ PerfAI Security Alert — ${blocking.length} High/Critical Issue(s) Detected`;
    const output_markdown = [
        `**Verdict:** ❌ ${report.counts.CRITICAL} CRITICAL · ${report.counts.HIGH} HIGH · ${report.counts.MEDIUM} MEDIUM · ${report.counts.LOW} LOW`,
        `**Repos needing fixes:** ${reposAffected.join(', ') || 'none (manual / infrastructure fixes only)'}`,
        '',
        ...blocking.slice(0, 25).map((f) => `- **[${f.severity}]** ${f.title}\n  - ${f.target}\n  - Fix: ${f.remediation}`),
        blocking.length > 25 ? `\n…and ${blocking.length - 25} more (see ${REPORT_MD}).` : '',
        '',
        '---',
        'Move to **Approved / Send** to queue one headless Claude Code remediation build per affected repo ' +
            '(each lands back here as its own diff card for review before anything is committed). Archive to dismiss.',
    ].join('\n');
    const { error } = await supabase.from('agent_jobs').insert([
        {
            id,
            agent_role: 'builder',
            job_type: 'code_change',
            title,
            prompt: buildRemediationPrompt(blocking, report),
            status: 'needs_approval',
            output_markdown,
            output_payload: {
                source: 'perfai_security',
                perfaiAlert: true,
                fingerprint,
                reposAffected,
                findingIds: blocking.map((f) => f.id),
                reportPath: REPORT_MD,
                pushOnApprove: false,
            },
            revision_feedback: '',
            execution_result: {},
            execution_error: '',
            created_at: nowIso,
            updated_at: nowIso,
        },
    ]);
    if (error) throw new Error(error.message);
    try {
        const { syncNeedsApprovalToTrello } = require('./trello-sync');
        await syncNeedsApprovalToTrello({ executeInline: false });
    } catch (err) {
        console.error('[PerfAI Security] Trello sync after staging failed (card stays in webapp Needs You):', err.message || err);
    }
    return { staged: true, jobId: id };
}

/**
 * On approval of a PerfAI alert card: queue one Claude Code `code_change` job per affected repo (idempotent).
 * Called from agent-worker.js executeApprovedJob.
 */
async function queuePerfaiRemediationJobs(alertJob, supabase) {
    const payload = alertJob.output_payload || {};
    const repos = Array.isArray(payload.reposAffected) ? payload.reposAffected : [];
    const { data: existing, error: exErr } = await supabase
        .from('agent_jobs')
        .select('id, title')
        .eq('job_type', 'code_change')
        .eq('output_payload->>sourceJobId', String(alertJob.id));
    if (exErr) throw new Error(exErr.message);
    if (existing && existing.length) {
        return { action: 'perfai_remediation_already_queued', spawnedJobIds: existing.map((j) => j.id) };
    }
    const nowIso = new Date().toISOString();
    const rows = repos.map((targetRepo) => ({
        id: crypto.randomUUID(),
        agent_role: 'builder',
        job_type: 'code_change',
        title: `PerfAI Security Fix: ${targetRepo} (${(payload.findingIds || []).length} finding(s))`.slice(0, 180),
        prompt: alertJob.prompt,
        status: 'queued',
        output_payload: {
            targetRepo,
            verbatimSpec: alertJob.prompt,
            pushOnApprove: false,
            source: 'perfai_security_fix',
            sourceJobId: alertJob.id,
            executionMode: 'claude_direct',
        },
        created_at: nowIso,
        updated_at: nowIso,
    }));
    if (rows.length) {
        const { error } = await supabase.from('agent_jobs').insert(rows);
        if (error) throw new Error(error.message);
    }
    return {
        action: rows.length ? 'perfai_remediation_queued' : 'perfai_acknowledged_no_repo_fixes',
        queuedCount: rows.length,
        spawnedJobIds: rows.map((r) => r.id),
        repos,
    };
}

let sweepInFlight = null;

async function runScheduledPerfaiSweep({ stageAlertOnFailure = true } = {}) {
    if (sweepInFlight) return { skipped: true, reason: 'already_running' };
    sweepInFlight = (async () => {
        const report = await runPerfaiScan({ mode: 'full', repo: 'all' });
        const all = report.suites.flatMap((s) => s.findings);
        const blocking = all.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH');
        const state = readState();
        const result = { passed: report.passed, counts: report.counts, staged: false, fingerprint: '' };

        if (!blocking.length) {
            patchState({ perfaiLastAlertFingerprint: '', perfaiLastScanAt: report.generatedAt });
            console.log(`[PerfAI Security] ✅ Clean sweep — 0 CRITICAL/HIGH (${report.counts.MEDIUM} MEDIUM, ${report.counts.LOW} LOW advisory) in ${(report.durationMs / 1000).toFixed(1)}s.`);
            return result;
        }

        const fingerprint = fingerprintFindings(all);
        result.fingerprint = fingerprint;
        if (stageAlertOnFailure && fingerprint !== state.perfaiLastAlertFingerprint) {
            const staged = await stagePerfaiAlertCard(report, blocking, fingerprint);
            result.staged = staged.staged;
            result.jobId = staged.jobId;
            // Only remember the fingerprint once the card is actually staged, so a transient failure retries tomorrow.
            patchState({ perfaiLastAlertFingerprint: staged.staged ? fingerprint : state.perfaiLastAlertFingerprint || '', perfaiLastScanAt: report.generatedAt });
            console.log(`[PerfAI Security] ❌ ${blocking.length} CRITICAL/HIGH finding(s) — ${staged.staged ? 'alert staged on Trello Needs Approval (1-Tap)' : `alert not staged (${staged.reason})`}.`);
        } else {
            patchState({ perfaiLastScanAt: report.generatedAt });
            console.log(stageAlertOnFailure
                ? `[PerfAI Security] ${blocking.length} CRITICAL/HIGH finding(s) unchanged since last alert — no new card.`
                : `[PerfAI Security] ${blocking.length} CRITICAL/HIGH finding(s) — alert staging disabled for this run.`);
        }
        return result;
    })();
    try {
        return await sweepInFlight;
    } finally {
        sweepInFlight = null;
    }
}

// ---------------------------------------------------------------------------
// Pre-push hook installer
// ---------------------------------------------------------------------------
const HOOK_BEGIN = '# >>> PerfAI Security pre-push gate >>>';
const HOOK_END = '# <<< PerfAI Security pre-push gate <<<';

function hookBlock(repo) {
    return [
        HOOK_BEGIN,
        '# Managed by mac-daemon/perfai-security.js (installPrePushHooks). Emergency override: git push --no-verify',
        'if command -v node >/dev/null 2>&1; then',
        `  node "${CLI_PATH}" gate --repo=${repo} || exit 1`,
        'else',
        '  echo "[PerfAI Security] node not found on PATH — pre-push gate skipped." >&2',
        'fi',
        HOOK_END,
    ].join('\n');
}

async function resolveHooksDir(repoDir) {
    const res = await run('git', ['rev-parse', '--git-path', 'hooks'], { cwd: repoDir });
    if (!res.ok) return null;
    const p = res.stdout.trim();
    return path.isAbsolute(p) ? p : path.join(repoDir, p);
}

async function installPrePushHooks() {
    const results = [];
    for (const t of HOOK_TARGETS) {
        if (!isGitRepo(t.dir)) {
            results.push({ dir: t.dir, repo: t.repo, ok: false, action: 'skipped', reason: 'not a git repository' });
            continue;
        }
        try {
            const hooksDir = (await resolveHooksDir(t.dir)) || path.join(t.dir, '.git', 'hooks');
            fs.mkdirSync(hooksDir, { recursive: true });
            const hookPath = path.join(hooksDir, 'pre-push');
            const block = hookBlock(t.repo);
            let content;
            let action;
            if (fs.existsSync(hookPath)) {
                const existing = fs.readFileSync(hookPath, 'utf8');
                const re = new RegExp(`${HOOK_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${HOOK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
                if (re.test(existing)) {
                    content = existing.replace(re, block);
                    action = content === existing ? 'unchanged' : 'updated';
                } else {
                    // Preserve existing hook logic; insert our gate right after the shebang so it runs first.
                    const lines = existing.split('\n');
                    if (lines[0].startsWith('#!')) content = [lines[0], block, ...lines.slice(1)].join('\n');
                    else content = ['#!/bin/sh', block, existing].join('\n');
                    action = 'merged';
                }
            } else {
                content = `#!/bin/sh\n${block}\n`;
                action = 'created';
            }
            if (action !== 'unchanged') fs.writeFileSync(hookPath, content);
            fs.chmodSync(hookPath, 0o755);
            results.push({ dir: t.dir, repo: t.repo, hookPath, ok: true, action });
        } catch (err) {
            results.push({ dir: t.dir, repo: t.repo, ok: false, action: 'error', reason: err.message });
        }
    }
    return results;
}

module.exports = {
    runPerfaiScan,
    installPrePushHooks,
    getLatestPerfaiReport,
    runScheduledPerfaiSweep,
    queuePerfaiRemediationJobs,
    renderMarkdown,
    REPORT_JSON,
    REPORT_MD,
};
