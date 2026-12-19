/**
 * Logged-In Page Snapshot Capture Job
 *
 * Drives the locally installed Google Chrome (headless, via the DevTools protocol over Node's built-in
 * WebSocket — no Puppeteer/Playwright dependency) against a dedicated, persistent Chrome profile that
 * Justin logs into once. Each run screenshots every configured target, classifies the result
 * (ok / auth_required / error), uploads a compressed JPEG to the private Supabase Storage bucket
 * `page-snapshots`, and records a row in `public.page_snapshots` for the webapp's Snapshots dashboard.
 *
 * Session security: cookies live only in the dedicated profile directory (mode 0700, outside the repo).
 * Chrome encrypts them with the macOS Keychain ("Chrome Safe Storage"); this module never reads,
 * exports, or logs cookies or credentials.
 *
 * CLI:
 *   node page-snapshots.js --login [targetId]   open visible Chrome on the snapshot profile to sign in
 *   node page-snapshots.js --run [--target id]  capture now (upload + dashboard row)
 *   node page-snapshots.js --run --dry-run      capture to data/page-snapshots/ only, no upload
 *   node page-snapshots.js --list               print configured targets
 *
 * Config: mac-daemon/page-snapshots-config.json (gitignored; see page-snapshots-config.example.json).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const CONFIG_PATH = process.env.SNAPSHOT_CONFIG_PATH || path.join(__dirname, 'page-snapshots-config.json');
const LOCAL_DIR = path.join(__dirname, 'data', 'page-snapshots');
const PROFILE_DIR = process.env.SNAPSHOT_CHROME_PROFILE ||
    path.join(os.homedir(), 'Library', 'Application Support', 'daily-planner-sync', 'snapshot-chrome-profile');
const CHROME_PATH = process.env.SNAPSHOT_CHROME_PATH ||
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BUCKET = 'page-snapshots';
const TABLE = 'page_snapshots';

const DEFAULTS = {
    retentionDays: 14,
    keepPerTarget: 60,
    viewport: { width: 1440, height: 900 },
    jpegQuality: 65,
    maxFullPageHeight: 6000,
    waitMs: 2500,
    navTimeoutMs: 30_000,
    targetTimeoutMs: 75_000,
};

// URL fragments that mean "we got bounced to a login / SSO wall". Ignored when the target URL itself matches.
const DEFAULT_LOGIN_PATTERNS = [
    '/login', '/log-in', '/signin', '/sign-in', '/sign_in', '/session/new', '/sso', '/oauth', '/auth/',
    'accounts.google.com', 'login.microsoftonline.com', 'okta.com', 'auth0.com', 'appleid.apple.com',
];

// ---------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------

function slug(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

function loadConfig() {
    if (!fs.existsSync(CONFIG_PATH)) return { ...DEFAULTS, targets: [], missing: true };
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const cfg = { ...DEFAULTS, ...raw, viewport: { ...DEFAULTS.viewport, ...(raw.viewport || {}) } };
    const seen = new Set();
    cfg.targets = (Array.isArray(raw.targets) ? raw.targets : [])
        .filter((t) => t && t.url && t.enabled !== false)
        .map((t) => {
            let id = slug(t.id || t.label || new URL(t.url).hostname);
            while (seen.has(id)) id = `${id}-2`;
            seen.add(id);
            return {
                id,
                label: String(t.label || id),
                url: String(t.url),
                expectSelector: t.expectSelector ? String(t.expectSelector) : null,
                loginUrlPatterns: Array.isArray(t.loginUrlPatterns) ? t.loginUrlPatterns.map(String) : [],
                fullPage: !!t.fullPage,
                waitMs: Number.isFinite(t.waitMs) ? Math.min(Math.max(t.waitMs, 0), 20_000) : cfg.waitMs,
            };
        });
    return cfg;
}

// ---------------------------------------------------------------------------------------------
// Classification (pure — covered by test-page-snapshots.js)
// ---------------------------------------------------------------------------------------------

/**
 * @param {{url:string, loginUrlPatterns?:string[], expectSelector?:string|null}} target
 * @param {{navError?:string|null, finalUrl?:string, probe?:{hasPassword?:boolean, expectFound?:boolean|null, hasChallenge?:boolean}|null}} result
 * @returns {{status:'ok'|'auth_required'|'error', reason:string|null}}
 */
function classifyCapture(target, { navError = null, finalUrl = '', probe = null } = {}) {
    if (navError) return { status: 'error', reason: navError };
    if (!probe) return { status: 'error', reason: 'Page did not respond to inspection.' };

    // A configured logged-in marker on the page is the strongest positive signal.
    if (target.expectSelector && probe.expectFound === true) return { status: 'ok', reason: null };

    if (probe.hasChallenge) return { status: 'auth_required', reason: 'CAPTCHA / anti-bot challenge shown — sign in manually via --login.' };

    const final = String(finalUrl || '').toLowerCase();
    const original = String(target.url || '').toLowerCase();
    const patterns = [...DEFAULT_LOGIN_PATTERNS, ...(target.loginUrlPatterns || [])].map((p) => p.toLowerCase());
    const hit = patterns.find((p) => p && final.includes(p) && !original.includes(p));
    if (hit) return { status: 'auth_required', reason: `Redirected to a login page (${hit}). Session expired — re-run --login.` };

    if (probe.hasPassword) return { status: 'auth_required', reason: 'Password field visible — session appears logged out (or an MFA prompt).' };

    if (target.expectSelector && probe.expectFound === false) {
        return { status: 'auth_required', reason: `Logged-in marker "${target.expectSelector}" not found on page.` };
    }
    return { status: 'ok', reason: null };
}

// ---------------------------------------------------------------------------------------------
// Chrome lifecycle
// ---------------------------------------------------------------------------------------------

function ensureProfileDir() {
    fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(PROFILE_DIR, 0o700); } catch { /* best effort */ }
}

/** Returns the pid of a live Chrome holding the snapshot profile, or null. */
function profileLockPid() {
    try {
        const link = fs.readlinkSync(path.join(PROFILE_DIR, 'SingletonLock')); // "<host>-<pid>"
        const pid = Number(link.slice(link.lastIndexOf('-') + 1));
        if (!pid) return null;
        process.kill(pid, 0);
        return pid;
    } catch {
        return null;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchChrome(viewport) {
    if (!fs.existsSync(CHROME_PATH)) throw new Error(`Chrome not found at ${CHROME_PATH} (set SNAPSHOT_CHROME_PATH).`);
    ensureProfileDir();
    const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');
    try { fs.unlinkSync(portFile); } catch { /* none */ }

    const child = spawn(CHROME_PATH, [
        '--headless=new',
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${PROFILE_DIR}`,
        `--window-size=${viewport.width},${viewport.height}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--hide-scrollbars',
        '--mute-audio',
        'about:blank',
    ], { stdio: 'ignore' });

    let exited = false;
    child.once('exit', () => { exited = true; });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
        if (exited) throw new Error('Chrome exited during startup (is the snapshot profile open in another Chrome window?).');
        try {
            const [port, wsPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
            if (port && wsPath) return { child, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
        } catch { /* not ready */ }
        await sleep(200);
    }
    killChrome(child);
    throw new Error('Timed out waiting for Chrome DevTools endpoint.');
}

function killChrome(child) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
    if (t.unref) t.unref();
}

/** Minimal flattened-session CDP client over Node's global WebSocket. */
function connectCdp(wsUrl) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let nextId = 1;
        const pending = new Map();
        const listeners = new Set();
        ws.onopen = () => resolve({
            send(method, params = {}, sessionId, timeoutMs = 30_000) {
                const id = nextId++;
                ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
                return new Promise((res, rej) => {
                    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timed out`)); }, timeoutMs);
                    pending.set(id, { res, rej, timer });
                });
            },
            waitFor(method, sessionId, timeoutMs) {
                return new Promise((res, rej) => {
                    const fn = (msg) => {
                        if (msg.method === method && msg.sessionId === sessionId) { cleanup(); res(msg.params); }
                    };
                    const timer = setTimeout(() => { cleanup(); rej(new Error(`${method} not received within ${timeoutMs}ms`)); }, timeoutMs);
                    const cleanup = () => { clearTimeout(timer); listeners.delete(fn); };
                    listeners.add(fn);
                });
            },
            close() { try { ws.close(); } catch { /* closed */ } },
        });
        ws.onerror = (e) => reject(new Error(`CDP connection failed: ${e?.message || 'websocket error'}`));
        ws.onclose = () => {
            for (const { rej, timer } of pending.values()) { clearTimeout(timer); rej(new Error('CDP connection closed')); }
            pending.clear();
        };
        ws.onmessage = (ev) => {
            let msg;
            try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
            if (msg.id && pending.has(msg.id)) {
                const { res, rej, timer } = pending.get(msg.id);
                clearTimeout(timer);
                pending.delete(msg.id);
                if (msg.error) rej(new Error(msg.error.message || 'CDP error')); else res(msg.result || {});
            } else if (msg.method) {
                for (const fn of listeners) fn(msg);
            }
        };
    });
}

function probeExpression(expectSelector) {
    return `(() => {
        const visible = (el) => !!(el && el.getClientRects().length);
        const sel = ${JSON.stringify(expectSelector || '')};
        let expectFound = null;
        if (sel) { try { expectFound = visible(document.querySelector(sel)); } catch { expectFound = false; } }
        const frames = [...document.querySelectorAll('iframe')].map((f) => f.src || '').join(' ');
        return {
            href: location.href,
            title: document.title || '',
            hasPassword: [...document.querySelectorAll('input[type="password"]')].some(visible),
            expectFound,
            hasChallenge: /recaptcha|hcaptcha|challenges\\.cloudflare\\.com|arkoselabs/i.test(frames) || /^just a moment/i.test(document.title || ''),
            textLength: (document.body && document.body.innerText || '').length,
        };
    })()`;
}

async function captureTarget(cdp, target, cfg) {
    const started = Date.now();
    const out = { target, finalUrl: null, title: null, image: null, width: cfg.viewport.width, height: cfg.viewport.height, navError: null, probe: null, httpStatus: null };
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    try {
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Page.enable', {}, sessionId);
        await cdp.send('Network.enable', {}, sessionId);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: cfg.viewport.width, height: cfg.viewport.height, deviceScaleFactor: 1, mobile: false,
        }, sessionId);

        const loaded = cdp.waitFor('Page.loadEventFired', sessionId, cfg.navTimeoutMs).catch((e) => e);
        const nav = await cdp.send('Page.navigate', { url: target.url }, sessionId, cfg.navTimeoutMs);
        if (nav.errorText) {
            out.navError = `Navigation failed: ${nav.errorText}`;
        } else {
            const loadRes = await loaded;
            if (loadRes instanceof Error) out.loadWarning = 'Load event timed out; captured current state.';
            await sleep(target.waitMs);
            const evalRes = await cdp.send('Runtime.evaluate', {
                expression: probeExpression(target.expectSelector), returnByValue: true,
            }, sessionId, 10_000);
            out.probe = evalRes?.result?.value || null;
            out.finalUrl = out.probe?.href || null;
            out.title = out.probe?.title || null;

            let clip;
            if (target.fullPage) {
                const m = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
                const h = Math.ceil((m.cssContentSize || m.contentSize || {}).height || cfg.viewport.height);
                out.height = Math.min(Math.max(h, cfg.viewport.height), cfg.maxFullPageHeight);
                clip = { x: 0, y: 0, width: cfg.viewport.width, height: out.height, scale: 1 };
            }
            const shot = await cdp.send('Page.captureScreenshot', {
                format: 'jpeg', quality: cfg.jpegQuality, ...(clip ? { clip, captureBeyondViewport: true } : {}),
            }, sessionId, 30_000);
            out.image = Buffer.from(shot.data, 'base64');
        }
    } finally {
        cdp.send('Target.closeTarget', { targetId }, undefined, 5000).catch(() => {});
    }
    out.durationMs = Date.now() - started;
    return out;
}

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms); }),
    ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------------------------
// Supabase persistence
// ---------------------------------------------------------------------------------------------

let storageClient;
function getClient() {
    if (storageClient !== undefined) return storageClient;
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) { storageClient = null; return null; }
    const { createClient } = require('@supabase/supabase-js');
    storageClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    return storageClient;
}

function isMissingTable(error) {
    const m = `${error?.code || ''} ${error?.message || ''}`.toLowerCase();
    return m.includes('pgrst205') || m.includes('42p01') || m.includes('could not find the table') || m.includes('does not exist');
}

let bucketReady = false;
async function ensureBucket(client) {
    if (bucketReady) return;
    const { error } = await client.storage.getBucket(BUCKET);
    if (error) {
        const { error: createErr } = await client.storage.createBucket(BUCKET, {
            public: false, fileSizeLimit: '8MB', allowedMimeTypes: ['image/jpeg'],
        });
        if (createErr && !/already exists/i.test(createErr.message || '')) throw new Error(`Bucket ${BUCKET}: ${createErr.message}`);
    }
    bucketReady = true;
}

async function persistSnapshot(client, row, image) {
    let imagePath = null;
    if (image) {
        await ensureBucket(client);
        const stamp = row.captured_at.replace(/[:.]/g, '-');
        imagePath = `${row.target_id}/${row.captured_at.slice(0, 10)}/${stamp}.jpg`;
        const { error } = await client.storage.from(BUCKET).upload(imagePath, image, { contentType: 'image/jpeg', upsert: false });
        if (error) throw new Error(`Upload failed: ${error.message}`);
    }
    const { error } = await client.from(TABLE).insert({ ...row, image_path: imagePath });
    if (error) {
        if (imagePath) await client.storage.from(BUCKET).remove([imagePath]).catch(() => {});
        if (isMissingTable(error)) throw Object.assign(new Error('Table page_snapshots missing — apply supabase/page_snapshots_schema.sql.'), { missingTable: true });
        throw new Error(`Insert failed: ${error.message}`);
    }
}

async function deleteRows(client, rows) {
    if (!rows?.length) return 0;
    const paths = rows.map((r) => r.image_path).filter(Boolean);
    for (let i = 0; i < paths.length; i += 100) await client.storage.from(BUCKET).remove(paths.slice(i, i + 100));
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 100) await client.from(TABLE).delete().in('id', ids.slice(i, i + 100));
    return rows.length;
}

/** Retention: drop snapshots older than retentionDays, and cap history per target at keepPerTarget. */
async function pruneSnapshots(client, cfg, targetIds) {
    let removed = 0;
    const cutoff = new Date(Date.now() - cfg.retentionDays * 86_400_000).toISOString();
    const { data: old } = await client.from(TABLE).select('id, image_path').lt('captured_at', cutoff).limit(500);
    removed += await deleteRows(client, old);
    for (const id of targetIds) {
        const { data: extra } = await client.from(TABLE).select('id, image_path')
            .eq('target_id', id).order('captured_at', { ascending: false })
            .range(cfg.keepPerTarget, cfg.keepPerTarget + 499);
        removed += await deleteRows(client, extra);
    }
    return removed;
}

// ---------------------------------------------------------------------------------------------
// Job entry points
// ---------------------------------------------------------------------------------------------

let running = false;

/**
 * Capture every configured target once.
 * @param {{targetId?:string, dryRun?:boolean, mode?:string}} opts
 */
async function runPageSnapshots({ targetId = null, dryRun = false, mode = 'manual' } = {}) {
    if (running) return { skipped: true, reason: 'already_running' };
    const cfg = loadConfig();
    if (cfg.missing) return { skipped: true, reason: 'no_config' };
    const targets = targetId ? cfg.targets.filter((t) => t.id === targetId) : cfg.targets;
    if (!targets.length) return { skipped: true, reason: targetId ? `unknown_target:${targetId}` : 'no_targets' };

    const lockPid = profileLockPid();
    if (lockPid) return { skipped: true, reason: `profile_in_use (Chrome pid ${lockPid} — close the --login window)` };

    const client = dryRun ? null : getClient();
    if (!dryRun && !client) return { skipped: true, reason: 'supabase_not_configured' };

    running = true;
    try {
        return await captureAndPersist(cfg, targets, client, { dryRun, mode });
    } finally {
        running = false;
    }
}

async function captureAndPersist(cfg, targets, client, { dryRun, mode }) {
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const results = [];
    const warnings = [];
    let chrome = null;
    let cdp = null;
    const onExit = () => killChrome(chrome?.child);
    process.once('exit', onExit);
    fs.mkdirSync(LOCAL_DIR, { recursive: true });

    try {
        try {
            chrome = await launchChrome(cfg.viewport);
            cdp = await connectCdp(chrome.wsUrl);
        } catch (e) {
            // Browser never came up: record an explicit failure for every target so the dashboard shows it.
            for (const t of targets) results.push({ target: t, status: 'error', reason: `Browser launch failed: ${e.message}` });
        }

        for (const target of (cdp ? targets : [])) {
            const capturedAt = new Date().toISOString();
            let cap;
            try {
                cap = await withTimeout(captureTarget(cdp, target, cfg), cfg.targetTimeoutMs, `Capture of ${target.id}`);
            } catch (e) {
                cap = { target, navError: e.message, durationMs: cfg.targetTimeoutMs, image: null };
            }
            const { status, reason } = classifyCapture(target, cap);
            const result = { target, status, reason, capturedAt, cap };
            results.push(result);

            if (cap.image) {
                try { fs.writeFileSync(path.join(LOCAL_DIR, `${target.id}-latest.jpg`), cap.image, { mode: 0o600 }); } catch { /* disk issue non-fatal */ }
            }
            console.log(`[Page Snapshots] ${target.label}: ${status}${reason ? ` — ${reason}` : ''}${cap.image ? ` (${Math.round(cap.image.length / 1024)} KB)` : ''}`);
        }
    } finally {
        if (cdp) cdp.close();
        if (chrome) killChrome(chrome.child);
        process.removeListener('exit', onExit);
    }

    // Persist after Chrome is closed so uploads never hold the browser (and its memory) open.
    let persisted = 0;
    if (client) {
        for (const r of results) {
            const cap = r.cap || {};
            const row = {
                run_id: runId,
                target_id: r.target.id,
                label: r.target.label,
                url: r.target.url,
                final_url: cap.finalUrl || null,
                page_title: cap.title ? String(cap.title).slice(0, 300) : null,
                status: r.status,
                error: r.reason ? String(r.reason).slice(0, 1000) : null,
                image_bytes: cap.image ? cap.image.length : null,
                width: cap.image ? cap.width : null,
                height: cap.image ? cap.height : null,
                duration_ms: cap.durationMs || null,
                captured_at: r.capturedAt || new Date().toISOString(),
                metadata: {
                    mode,
                    fullPage: r.target.fullPage,
                    hostname: os.hostname(),
                    ...(cap.loadWarning ? { loadWarning: cap.loadWarning } : {}),
                    ...(cap.probe ? { hasPassword: !!cap.probe.hasPassword, expectFound: cap.probe.expectFound, textLength: cap.probe.textLength } : {}),
                },
            };
            try {
                await persistSnapshot(client, row, cap.image || null);
                persisted++;
            } catch (e) {
                warnings.push(`${r.target.id}: ${e.message}`);
                if (e.missingTable) break;
            }
        }
        try {
            const removed = await pruneSnapshots(client, cfg, targets.map((t) => t.id));
            if (removed) console.log(`[Page Snapshots] Retention pruned ${removed} old snapshot(s).`);
        } catch (e) {
            warnings.push(`retention: ${e.message}`);
        }
    }

    const summary = {
        runId,
        mode,
        dryRun,
        finishedAt: new Date().toISOString(),
        persisted,
        warnings,
        results: results.map((r) => ({ targetId: r.target.id, label: r.target.label, status: r.status, reason: r.reason || null, finalUrl: r.cap?.finalUrl || null, bytes: r.cap?.image?.length || 0 })),
    };
    try { fs.writeFileSync(path.join(LOCAL_DIR, 'last-run.json'), JSON.stringify(summary, null, 2)); } catch { /* non-fatal */ }
    return summary;
}

/** Opens a visible Chrome window on the snapshot profile so Justin can sign in (MFA etc.) by hand. */
function openLoginWindow(targetId = null) {
    const cfg = loadConfig();
    const targets = targetId ? cfg.targets.filter((t) => t.id === targetId) : cfg.targets;
    ensureProfileDir();
    const urls = targets.length ? targets.map((t) => t.url) : ['about:blank'];
    return new Promise((resolve, reject) => {
        execFile('open', ['-na', 'Google Chrome', '--args', `--user-data-dir=${PROFILE_DIR}`, '--no-first-run', '--no-default-browser-check', ...urls],
            (err) => (err ? reject(err) : resolve(urls)));
    });
}

module.exports = { runPageSnapshots, openLoginWindow, classifyCapture, loadConfig, PROFILE_DIR };

if (require.main === module) {
    const args = process.argv.slice(2);
    const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
    (async () => {
        if (args.includes('--login')) {
            const id = args[args.indexOf('--login') + 1];
            const urls = await openLoginWindow(id && !id.startsWith('--') ? id : null);
            console.log(`Opened Chrome on the snapshot profile (${PROFILE_DIR}) for:\n  ${urls.join('\n  ')}`);
            console.log('Sign in to each site, then QUIT that Chrome window (Cmd+Q) so headless captures can use the profile.');
        } else if (args.includes('--list')) {
            const cfg = loadConfig();
            if (cfg.missing) console.log(`No config at ${CONFIG_PATH} — copy page-snapshots-config.example.json.`);
            for (const t of cfg.targets) console.log(`${t.id}\t${t.label}\t${t.url}`);
        } else if (args.includes('--run')) {
            const res = await runPageSnapshots({ targetId: val('--target'), dryRun: args.includes('--dry-run'), mode: 'cli' });
            console.log(JSON.stringify(res, null, 2));
            const failed = (res.results || []).some((r) => r.status !== 'ok');
            process.exitCode = res.skipped ? 2 : failed ? 1 : 0;
        } else {
            console.log('Usage: node page-snapshots.js --login [targetId] | --run [--target id] [--dry-run] | --list');
        }
    })().catch((e) => { console.error('[Page Snapshots] Fatal:', e.message || e); process.exitCode = 1; });
}
