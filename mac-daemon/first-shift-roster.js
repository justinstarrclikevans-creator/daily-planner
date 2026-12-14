'use strict';

/**
 * First Shift Friday Roster — Slack forms + seat-saving SkillCat automation for the 3 First Shift centers
 * (#t90-charleston-ops, #t90-columbia-ops, #t90-spartanburg-ops).
 *
 *  1. EXITS FIRST: download earned SkillCat certificates → delete_employee.php (frees the seat) → Exit notice in
 *     #first-shift-payments.
 *  2. NEW PARTICIPANTS SECOND: payment onboarding card (Name, Apricot ID, SSN, DOB, Address, Email) in
 *     #first-shift-payments → SkillCat add_employee.php + "Week 1 - Turn90" (learning_plan 1430) → PII-redacted
 *     receipt in the center channel.
 *
 * Non-negotiables enforced here:
 *  - U02AGAUDSFL (Amy) is never served and never configured into any #t90-*-ops center.
 *  - Raw SSN / DOB / home address live ONLY in memory and ONLY travel to #first-shift-payments (C0BA0AUGNKB) via
 *    SLACK_ADMIN_USER_TOKEN || SLACK_USER_TOKEN (the bot is not a member). They are never written to disk, the
 *    roster cache, the SkillCat queue, the audit log (masked last-4 only), Supabase, Trello, or #t90-*-ops.
 *  - Modals open from a synchronous in-memory JSON cache (no Python / xlsx work between click and views.open).
 *  - All SkillCat work is serialized through one promise mutex; queued exits always run before enrollments.
 *
 * Runtime files (git-ignored, mac-daemon/data/):
 *  - fs-roster-lookup-cache.json   roster lookup cache (no SSN / DOB / address)
 *  - skillcat-roster-queue.json    SkillCat ops waiting on a Google SSO refresh (no SSN / DOB / address)
 *  - fs-roster-audit.jsonl         masked audit trail
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const JUSTIN_USER_ID = 'U02AGGN2E1Z';
const AMY_USER_ID = 'U02AGAUDSFL';
const EXCLUDED_USER_IDS = new Set([AMY_USER_ID]);
const JUSTIN_HQ_CHANNEL_ID = 'C0CPZMR1B9A';
const PAYMENTS_CHANNEL_ID = process.env.FIRST_SHIFT_PAYMENTS_CHANNEL_ID || 'C0BA0AUGNKB';
const TZ = 'America/New_York';

const TURN90_PIPELINE_DIR = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report';
const WORKER_PATH = path.join(TURN90_PIPELINE_DIR, 'skillcat_roster_worker.py');
const FRAMEWORK_PYTHON = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const PYTHON = fs.existsSync(FRAMEWORK_PYTHON) ? FRAMEWORK_PYTHON : 'python3';

const DATA_DIR = path.join(__dirname, 'data');
const CACHE_PATH = path.join(DATA_DIR, 'fs-roster-lookup-cache.json');
const QUEUE_PATH = path.join(DATA_DIR, 'skillcat-roster-queue.json');
const AUDIT_PATH = path.join(DATA_DIR, 'fs-roster-audit.jsonl');
const CHANNELS_PATH = path.join(__dirname, 'center-ops-channels.json');
const STATE_PATH = path.join(__dirname, 'state.json');

const WEEK1_LP_NAME = 'Week 1 - Turn90';
const SLACK_OPTION_LIMIT = 100;
const PROMPT_ACTIONS_BLOCK_ID = 'fs_roster_prompt_actions';
const PROMPT_STATUS_BLOCK_ID = 'fs_roster_status';
const EXITS_CALLBACK_ID = 'fs_roster_exits_modal';
const NEW_CALLBACK_ID = 'fs_roster_new_modal';
const PREFILL_ACTION_ID = 'fs_roster_prefill_intake';
const PROMPT_HISTORY_KEEP = 10;

const FIRST_SHIFT_CENTER_DEFS = Object.freeze([
    { key: 'charleston', label: 'Charleston', channelName: 't90-charleston-ops', defaultChannelId: 'C0CQP05T0QN' },
    { key: 'columbia', label: 'Columbia', channelName: 't90-columbia-ops', defaultChannelId: 'C0CRK9URSSU' },
    { key: 'spartanburg', label: 'Spartanburg', channelName: 't90-spartanburg-ops', defaultChannelId: 'C0CQJMNCL4T' },
]);
const CENTER_KEYS = FIRST_SHIFT_CENTER_DEFS.map((c) => c.key);

const EXIT_REASONS = Object.freeze([
    'Job Placed / External Employment',
    'Returned to Reentry Navigation',
    'Voluntary / Dropped',
    'Discharged / Non-Compliance',
    'Incarcerated / Detained',
    'Other (see notes)',
]);

const NEW_FIELD_BASES = ['full_name', 'ssn', 'dob', 'address', 'email', 'apricot_id'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function clip(text, max) {
    const s = String(text ?? '');
    return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function escapeMrkdwn(text) {
    return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function plain(text, max = 150) {
    return { type: 'plain_text', text: clip(text, max) || ' ', emoji: true };
}

function normName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
        console.warn(`[FS Roster] Could not parse ${path.basename(filePath)}:`, e.message);
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
}

function maskSsn(ssn) {
    const digits = String(ssn || '').replace(/\D/g, '');
    return digits.length >= 4 ? `***-**-${digits.slice(-4)}` : '***-**-****';
}

function isExcludedUser(userId) {
    return EXCLUDED_USER_IDS.has(String(userId || ''));
}

// ---------------------------------------------------------------------------
// Centers + authorization
// ---------------------------------------------------------------------------
let channelsCache = { at: 0, data: null };

function readCenterChannels() {
    if (!channelsCache.data || Date.now() - channelsCache.at > 60_000) {
        channelsCache = { at: Date.now(), data: readJson(CHANNELS_PATH, {}) || {} };
    }
    return channelsCache.data;
}

/** First Shift center config (channel ID + members from center-ops-channels.json; Amy is always stripped). */
function getFirstShiftCenter(centerKey) {
    const def = FIRST_SHIFT_CENTER_DEFS.find((c) => c.key === String(centerKey || '').toLowerCase());
    if (!def) return null;
    const cfg = readCenterChannels()[def.key] || {};
    const members = Array.from(new Set([JUSTIN_USER_ID, ...((cfg.members || []).map(String))])).filter((m) => !isExcludedUser(m));
    return { ...def, channelId: cfg.channelId || def.defaultChannelId, members };
}

function getFirstShiftCenters() {
    return CENTER_KEYS.map(getFirstShiftCenter);
}

function getFirstShiftCenterByChannel(channelId) {
    return getFirstShiftCenters().find((c) => c.channelId === channelId) || null;
}

/** Justin or a configured member of that First Shift center — never Amy. */
function canUserSubmitCenterRoster(centerKey, userId) {
    if (!userId || isExcludedUser(userId)) return false;
    const center = getFirstShiftCenter(centerKey);
    if (!center) return false;
    return userId === JUSTIN_USER_ID || center.members.includes(userId);
}

// ---------------------------------------------------------------------------
// Slack clients
// ---------------------------------------------------------------------------
let botClient = null;
let paymentsClient = null;

function getBotClient(slackClient) {
    if (slackClient) return slackClient;
    if (!botClient) {
        const token = process.env.SLACK_BOT_TOKEN;
        if (!token) throw new Error('SLACK_BOT_TOKEN is not set');
        const { WebClient } = require('@slack/web-api');
        botClient = new WebClient(token);
    }
    return botClient;
}

/** #first-shift-payments client — the bot is NOT a member of C0BA0AUGNKB. */
function getPaymentsClient() {
    if (!paymentsClient) {
        const token = String(process.env.SLACK_ADMIN_USER_TOKEN || process.env.SLACK_USER_TOKEN || '').trim();
        if (!token) throw new Error('SLACK_ADMIN_USER_TOKEN / SLACK_USER_TOKEN is not set for #first-shift-payments');
        const { WebClient } = require('@slack/web-api');
        paymentsClient = new WebClient(token);
    }
    return paymentsClient;
}

function getUploadClient(slackClient) {
    const token = String(process.env.SLACK_ADMIN_USER_TOKEN || process.env.SLACK_USER_TOKEN || '').trim();
    if (!token) return getBotClient(slackClient);
    const { WebClient } = require('@slack/web-api');
    return new WebClient(token);
}

function makeDefaultPostToHq(slackClient) {
    return (payload) =>
        getBotClient(slackClient).chat.postMessage({ unfurl_links: false, unfurl_media: false, ...payload, channel: JUSTIN_HQ_CHANNEL_ID });
}

async function safeHq(postToHq, text, { withLoginButton = false } = {}) {
    try {
        const blocks = withLoginButton
            ? [
                  { type: 'section', text: { type: 'mrkdwn', text: clip(text, 2900) } },
                  {
                      type: 'actions',
                      block_id: 'fs_roster_skillcat_login_actions',
                      elements: [
                          {
                              type: 'button',
                              text: plain('🔑 Sign In to SkillCat & Run Queue', 75),
                              action_id: 'fs_roster_skillcat_login',
                              value: 'login',
                              style: 'primary',
                          },
                      ],
                  },
              ]
            : undefined;
        await postToHq(blocks ? { text, blocks } : { text });
    } catch (e) {
        console.warn('[FS Roster] #justin-hq notice failed:', e.data?.error || e.message);
    }
}

// ---------------------------------------------------------------------------
// Python worker
// ---------------------------------------------------------------------------
function childEnv() {
    const env = { ...process.env, PYTHONUNBUFFERED: '1' };
    for (const key of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']) {
        if (env[key] && !fs.existsSync(env[key])) delete env[key];
    }
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
        const val = env[key];
        if (val && (val.includes('127.0.0.1') || val.includes('localhost'))) delete env[key];
    }
    return env;
}

function parseLastJsonLine(stdout) {
    const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].startsWith('{')) continue;
        try {
            return JSON.parse(lines[i]);
        } catch {
            /* keep looking */
        }
    }
    return null;
}

/** Run skillcat_roster_worker.py; resolves with its single-line JSON result. `input` is piped via stdin (never a file). */
function runWorker(args, { input = null, timeoutMs = 120_000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(
            PYTHON,
            ['-I', WORKER_PATH, ...args],
            { cwd: TURN90_PIPELINE_DIR, env: childEnv(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const parsed = parseLastJsonLine(stdout);
                if (parsed) return resolve(parsed);
                const why = err ? (err.killed ? `timed out after ${Math.round(timeoutMs / 1000)}s` : err.message) : 'no JSON output';
                reject(new Error(`skillcat_roster_worker ${args[0]} failed: ${clip(why, 200)} ${clip(String(stderr || '').trim().split('\n').pop(), 200)}`));
            }
        );
        if (input != null) {
            child.stdin.on('error', () => {});
            child.stdin.end(input);
        }
    });
}

// ---------------------------------------------------------------------------
// Fast roster lookup cache (read synchronously when building modals)
// ---------------------------------------------------------------------------
const EMPTY_CACHE = Object.freeze({ active_by_center: {}, intake_by_center: {}, skillcat_learners: [], directory: [] });
let memCache = { mtimeMs: 0, data: EMPTY_CACHE };
let refreshPromise = null;

function getRosterCacheSync() {
    try {
        const st = fs.statSync(CACHE_PATH);
        if (st.mtimeMs !== memCache.mtimeMs) {
            memCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) };
        }
    } catch {
        /* missing / mid-write: keep the last good copy */
    }
    return memCache.data;
}

function refreshRosterCacheAsync({ scrapeApricotFirst = false } = {}) {
    if (refreshPromise) return refreshPromise;
    const args = ['--build-cache', '--out', CACHE_PATH];
    if (scrapeApricotFirst) args.push('--scrape-apricot-first');
    refreshPromise = runWorker(args, { timeoutMs: scrapeApricotFirst ? 300_000 : 90_000 })
        .then((res) => {
            getRosterCacheSync();
            return res;
        })
        .finally(() => {
            refreshPromise = null;
        });
    return refreshPromise;
}

function ensureRosterCache() {
    if (fs.existsSync(CACHE_PATH)) return Promise.resolve(getRosterCacheSync());
    return refreshRosterCacheAsync().then(() => getRosterCacheSync());
}

function findDirectoryMatches(cache, name, centerLabel) {
    const want = normName(name);
    if (!want) return [];
    const hits = (cache.directory || []).filter((d) => d.norm_name === want);
    if (hits.length > 1 && centerLabel) {
        const inCenter = hits.filter((d) => d.center === centerLabel);
        if (inCenter.length) return inCenter;
    }
    return hits;
}

function findSkillcatLearner(cache, { apricotId, name }) {
    const learners = cache.skillcat_learners || [];
    if (apricotId) {
        const byId = learners.filter((l) => l.apricot_id && String(l.apricot_id) === String(apricotId));
        if (byId.length === 1) return byId[0];
    }
    const want = normName(name);
    const byName = learners.filter((l) => normName(l.name) === want);
    return byName.length === 1 ? byName[0] : null;
}

// ---------------------------------------------------------------------------
// State (state.json → firstShiftRoster; sync.js saveState preserves this key)
// ---------------------------------------------------------------------------
function readRosterState() {
    const state = readJson(STATE_PATH, {}) || {};
    return state.firstShiftRoster || {};
}

function mutateRosterState(fn) {
    const state = readJson(STATE_PATH, {}) || {};
    const fsr = state.firstShiftRoster || {};
    fn(fsr);
    const dates = Object.keys(fsr.prompts || {}).sort();
    for (const d of dates.slice(0, Math.max(0, dates.length - PROMPT_HISTORY_KEEP))) delete fsr.prompts[d];
    state.firstShiftRoster = fsr;
    writeJsonAtomic(STATE_PATH, state);
    return fsr;
}

// ---------------------------------------------------------------------------
// Audit log (masked — never raw SSN / DOB / address)
// ---------------------------------------------------------------------------
function appendAudit(entry) {
    const safe = {
        timestamp: new Date().toISOString(),
        action: entry.action,
        center: entry.center || '',
        name: entry.name || '',
        apricotId: entry.apricotId || '',
        submittedBy: entry.submittedBy || '',
    };
    if (entry.ssnLast4) safe.ssnLast4 = entry.ssnLast4;
    if (entry.skillcatStatus) safe.skillcatStatus = entry.skillcatStatus;
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.appendFileSync(AUDIT_PATH, JSON.stringify(safe) + '\n');
    } catch (e) {
        console.warn('[FS Roster] Audit append failed:', e.message);
    }
}

// ---------------------------------------------------------------------------
// SkillCat queue + mutex
// ---------------------------------------------------------------------------
let skillcatChain = Promise.resolve();

/** Serialize all SkillCat work (simultaneous center submissions run one after another). */
function withSkillcatLock(fn) {
    const run = skillcatChain.then(fn, fn);
    skillcatChain = run.catch(() => {});
    return run;
}

function readQueue() {
    const q = readJson(QUEUE_PATH, null);
    if (Array.isArray(q)) return { version: 1, items: q };
    return q && Array.isArray(q.items) ? q : { version: 1, items: [] };
}

const QUEUE_FIELDS = ['type', 'center', 'name', 'firstname', 'lastname', 'email', 'apricot_id', 'skillcat_userid'];

/** Exits go ahead of every queued enrollment; enrollments go to the back. Only whitelisted, non-PII fields are kept. */
function enqueueSkillcatItems(items, meta = {}) {
    if (!items.length) return 0;
    const q = readQueue();
    const clean = items.map((raw) => {
        const it = { id: crypto.randomUUID(), queued_at: new Date().toISOString(), attempts: 0, meta: {} };
        for (const k of QUEUE_FIELDS) if (raw[k] != null && raw[k] !== '') it[k] = String(raw[k]);
        for (const k of ['channel', 'thread_ts', 'submitted_by']) if (meta[k]) it.meta[k] = String(meta[k]);
        return it;
    });
    const exits = clean.filter((i) => i.type === 'exit');
    const enrolls = clean.filter((i) => i.type === 'enrollment');
    const existingExits = q.items.filter((i) => i.type === 'exit');
    const existingEnrolls = q.items.filter((i) => i.type !== 'exit');
    q.items = [...existingExits, ...exits, ...existingEnrolls, ...enrolls];
    q.updated_at = new Date().toISOString();
    writeJsonAtomic(QUEUE_PATH, q);
    return clean.length;
}

function queueLength() {
    return readQueue().items.length;
}

// ---------------------------------------------------------------------------
// Block Kit — Friday prompt card
// ---------------------------------------------------------------------------
function buildFridayPromptBlocks(centerKey) {
    const center = getFirstShiftCenter(centerKey);
    return [
        { type: 'header', text: plain(`📋 Friday First Shift Roster & SkillCat Sync — ${center.label}`, 150) },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text:
                    `*Step 1 (Run First to Save SkillCat Seats):* Tap *1️⃣ Log Anyone Who Left First* to report anyone who exited First Shift. ` +
                    `This downloads their SkillCat certificates, removes them from SkillCat to free seats, and notifies <#${PAYMENTS_CHANNEL_ID}|first-shift-payments>.`,
            },
        },
        {
            type: 'section',
            text: {
                type: 'mrkdwn',
                text:
                    `*Step 2 (New Participants Starting Monday):* Tap *2️⃣ Add New Participant* for each new First Shift participant ` +
                    `(collects Name, SSN, DOB, Address & Email, auto-pulls their Apricot ID, sends payment setup to <#${PAYMENTS_CHANNEL_ID}|first-shift-payments>, ` +
                    `and signs them up for SkillCat *${WEEK1_LP_NAME}*). _Tip: You can also select anyone who left right inside the New Participant form to do everything in one step._`,
            },
        },
        {
            type: 'actions',
            block_id: PROMPT_ACTIONS_BLOCK_ID,
            elements: [
                { type: 'button', text: plain('1️⃣ Log Anyone Who Left First', 75), action_id: 'fs_roster_open_exits', value: center.key, style: 'danger' },
                { type: 'button', text: plain('2️⃣ Add New Participant', 75), action_id: 'fs_roster_open_new', value: center.key, style: 'primary' },
                { type: 'button', text: plain('✅ No Changes This Week', 75), action_id: 'fs_roster_no_changes', value: center.key },
            ],
        },
    ];
}

async function postFridayRosterPrompt(centerKey, { slackClient = null, force = false, threadTs = null } = {}) {
    const center = getFirstShiftCenter(centerKey);
    if (!center) throw new Error(`Unknown First Shift center: ${centerKey}`);
    const today = todayEt();
    const prior = readRosterState().prompts?.[today]?.[center.key];
    if (prior && !force) return { skipped: true, reason: 'already_posted_today', center: center.key, ts: prior.ts };
    const web = getBotClient(slackClient);
    const res = await web.chat.postMessage({
        channel: center.channelId,
        text: `📋 Friday First Shift Roster & SkillCat Sync — ${center.label}`,
        blocks: buildFridayPromptBlocks(center.key),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
    });
    mutateRosterState((fsr) => {
        fsr.prompts = fsr.prompts || {};
        fsr.prompts[today] = fsr.prompts[today] || {};
        fsr.prompts[today][center.key] = { channel: center.channelId, ts: res.ts, postedAt: new Date().toISOString(), forced: Boolean(force) };
        fsr.lastFridayPromptDate = today;
    });
    // Keep dropdowns fresh for the forms staff are about to open.
    refreshRosterCacheAsync().catch((e) => console.warn('[FS Roster] Cache refresh failed:', e.message));
    return { posted: true, center: center.key, channel: center.channelId, ts: res.ts };
}

async function postAllFridayRosterPrompts({ slackClient = null, force = false } = {}) {
    const results = [];
    for (const key of CENTER_KEYS) {
        try {
            results.push(await postFridayRosterPrompt(key, { slackClient, force }));
        } catch (e) {
            console.error(`[FS Roster] Prompt for ${key} failed:`, e.data?.error || e.message);
            results.push({ center: key, error: e.data?.error || e.message });
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// Block Kit — modals
// ---------------------------------------------------------------------------
function encodeMeta(meta) {
    return JSON.stringify({ c: meta.c, ch: meta.ch || '', ts: meta.ts || '' }).slice(0, 2900);
}

function decodeMeta(raw) {
    try {
        const m = JSON.parse(raw || '{}');
        return { c: String(m.c || ''), ch: String(m.ch || ''), ts: String(m.ts || '') };
    } catch {
        return { c: '', ch: '', ts: '' };
    }
}

function learnerOptionValue(item) {
    const name = String(item.name || '').replace(/\|/g, ' ');
    return clip(`${item.apricot_id || ''}|${item.skillcat_userid || ''}|${name}`, 150);
}

function parseLearnerOptionValue(value) {
    const [apricotId = '', uid = '', ...rest] = String(value || '').split('|');
    return { apricot_id: apricotId.trim(), skillcat_userid: uid.trim(), name: rest.join('|').trim() };
}

function learnerOption(item) {
    const tags = [];
    if (item.apricot_id) tags.push(`#${item.apricot_id}`);
    tags.push((item.on_skillcat ?? Boolean(item.skillcat_userid)) ? 'SkillCat' : 'not on SkillCat');
    if (item.apricot_active === false) tags.push('exited in Apricot');
    return { text: plain(clip(`${item.name} (${tags.join(' · ')})`, 75), 75), value: learnerOptionValue(item) };
}

/** Center roster (+ unassigned SkillCat learners) as option groups, capped at Slack's 100-option limit. */
function buildLearnerOptionSource(centerKey, cache = getRosterCacheSync()) {
    const center = getFirstShiftCenter(centerKey);
    const own = (cache.active_by_center?.[center.key] || []).filter((i) => i.name);
    const seen = new Set(own.map((i) => learnerOptionValue(i)));
    const others = (cache.skillcat_learners || [])
        .filter((l) => l.center === 'Unassigned' && l.name)
        .map((l) => ({ ...l, on_skillcat: true }))
        .filter((l) => !seen.has(learnerOptionValue(l)));
    const ownOpts = own.slice(0, SLACK_OPTION_LIMIT).map(learnerOption);
    const otherOpts = others.slice(0, Math.max(0, SLACK_OPTION_LIMIT - ownOpts.length)).map(learnerOption);
    if (!ownOpts.length && !otherOpts.length) return null;
    if (!otherOpts.length) return { options: ownOpts };
    if (!ownOpts.length) return { options: otherOpts };
    return {
        option_groups: [
            { label: plain(`${center.label} — Active First Shift / SkillCat`, 75), options: ownOpts },
            { label: plain('Other SkillCat Learners', 75), options: otherOpts },
        ],
    };
}

function textInput(blockId, label, { optional = false, multiline = false, placeholder, initial, maxLength, hint } = {}) {
    const element = { type: 'plain_text_input', action_id: 'value', multiline };
    if (placeholder) element.placeholder = plain(placeholder, 150);
    if (initial) element.initial_value = String(initial);
    if (maxLength) element.max_length = maxLength;
    const block = { type: 'input', block_id: blockId, optional, label: plain(label, 2000), element };
    if (hint) block.hint = plain(hint, 2000);
    return block;
}

function buildExitsModal(centerKey, metadata = {}) {
    const center = getFirstShiftCenter(centerKey);
    const source = buildLearnerOptionSource(center.key);
    const blocks = [
        {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: `Exits run *first*: certificates are downloaded, then each person is removed from SkillCat to free their seat, and <#${PAYMENTS_CHANNEL_ID}|first-shift-payments> is notified.` }],
        },
    ];
    if (source) {
        blocks.push({
            type: 'input',
            block_id: 'exited_select',
            optional: true,
            label: plain('Select Participant(s) Who Left'),
            element: { type: 'multi_static_select', action_id: 'value', placeholder: plain('Choose from this center’s roster'), ...source },
        });
    } else {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '_Roster list is still loading — type names below._' }] });
    }
    blocks.push(
        textInput('manual_names', 'Or Type Name(s) Not Listed Above (one per line, optional)', { optional: true, multiline: true }),
        {
            type: 'input',
            block_id: 'exit_date',
            label: plain('Exit / Last Day Date'),
            element: { type: 'datepicker', action_id: 'value', initial_date: todayEt() },
        },
        {
            type: 'input',
            block_id: 'exit_reason',
            label: plain('Reason for Leaving'),
            element: {
                type: 'static_select',
                action_id: 'value',
                placeholder: plain('Choose a reason'),
                options: EXIT_REASONS.map((r) => ({ text: plain(r, 75), value: r })),
            },
        },
        textInput('exit_notes', 'Notes for Payments / Ops (optional)', { optional: true, multiline: true, maxLength: 1000 })
    );
    return {
        type: 'modal',
        callback_id: EXITS_CALLBACK_ID,
        private_metadata: encodeMeta({ ...metadata, c: center.key }),
        title: plain(`${center.label} — Who Left`, 24),
        submit: plain('Remove & Notify', 24),
        close: plain('Cancel', 24),
        blocks,
    };
}

function buildNewParticipantModal(centerKey, metadata = {}, prefill = {}) {
    const center = getFirstShiftCenter(centerKey);
    const cache = getRosterCacheSync();
    const source = buildLearnerOptionSource(center.key, cache);
    const sfx = prefill.sfx ? String(prefill.sfx).replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) : '';
    const bid = (base) => (sfx ? `${base}__${sfx}` : base);
    const blocks = [];

    if (source) {
        blocks.push({
            type: 'input',
            block_id: 'prior_exits',
            optional: true,
            label: plain('Step 1 (Optional): Anyone who left to remove from SkillCat FIRST?'),
            hint: plain('Frees SkillCat seats & downloads certs BEFORE adding new person'),
            element: {
                type: 'multi_static_select',
                action_id: 'value',
                placeholder: plain('Frees SkillCat seats & downloads certs BEFORE adding new person'),
                ...source,
            },
        });
    }

    const intake = (cache.intake_by_center?.[center.key] || []).filter((i) => i.name && i.apricot_id).slice(0, SLACK_OPTION_LIMIT);
    if (intake.length) {
        blocks.push({
            type: 'input',
            block_id: 'intake_pick',
            optional: true,
            dispatch_action: true,
            label: plain('Quick-Fill from Waitlist / Recent Apricot Intake (optional)'),
            element: {
                type: 'static_select',
                action_id: PREFILL_ACTION_ID,
                placeholder: plain('Pick to auto-fill the fields below'),
                options: intake.map((i) => ({ text: plain(clip(`${i.name} (#${i.apricot_id}) — ${i.source}`, 75), 75), value: String(i.apricot_id) })),
            },
        });
    }

    blocks.push(
        { type: 'divider' },
        textInput(bid('full_name'), 'Full Name (First and Last)', { initial: prefill.full_name, maxLength: 120 }),
        textInput('ssn', 'Social Security Number (SSN)', { placeholder: 'XXX-XX-XXXX', maxLength: 11, hint: `Sent only to #first-shift-payments — never shown in #${center.channelName}.` }),
        textInput(bid('dob'), 'Date of Birth (MM/DD/YYYY)', { placeholder: 'MM/DD/YYYY', initial: prefill.dob, maxLength: 10 }),
        textInput(bid('address'), 'Home Address (Street, City, State, Zip)', { multiline: true, initial: prefill.address, maxLength: 300 }),
        textInput(bid('email'), 'Email Address (required for SkillCat signup & login)', { placeholder: 'participant@email.com', initial: prefill.email, maxLength: 200 }),
        textInput(bid('apricot_id'), 'Apricot Record ID (leave blank to auto-pull from Apricot)', { optional: true, initial: prefill.apricot_id, maxLength: 12 })
    );

    return {
        type: 'modal',
        callback_id: NEW_CALLBACK_ID,
        private_metadata: encodeMeta({ ...metadata, c: center.key }),
        title: plain(`${center.label} — New Person`, 24),
        submit: plain('Submit', 24),
        close: plain('Cancel', 24),
        blocks,
    };
}

// ---------------------------------------------------------------------------
// Validation (sync — runs before ack so errors render inline)
// ---------------------------------------------------------------------------
function findPrefixed(values, base) {
    for (const [blockId, actions] of Object.entries(values || {})) {
        if (blockId === base || blockId.startsWith(`${base}__`)) {
            const a = actions?.value || Object.values(actions || {})[0] || {};
            return { blockId, action: a };
        }
    }
    return { blockId: base, action: {} };
}

function normalizeDob(raw) {
    const s = String(raw || '').trim();
    let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    let y;
    let mo;
    let d;
    if (m) [, mo, d, y] = m.map(Number);
    else if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, mo, d] = m.map(Number);
    else return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    const thisYear = Number(todayEt().slice(0, 4));
    if (y < 1900 || y > thisYear || dt.getTime() > Date.now()) return null;
    return `${String(mo).padStart(2, '0')}/${String(d).padStart(2, '0')}/${y}`;
}

function normalizeSsn(raw) {
    const digits = String(raw || '').replace(/[\s-]/g, '');
    if (!/^\d{9}$/.test(digits)) return null;
    return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
}

function validateExitsModal(view) {
    const values = view?.state?.values || {};
    const selected = (values.exited_select?.value?.selected_options || []).map((o) => parseLearnerOptionValue(o.value));
    const manual = String(values.manual_names?.value?.value || '')
        .split('\n')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .map((name) => ({ name, apricot_id: '', skillcat_userid: '' }));
    const errors = {};
    if (!selected.length && !manual.length) errors.manual_names = 'Select at least one participant above or type a name here.';
    const reason = values.exit_reason?.value?.selected_option?.value || '';
    if (!reason) errors.exit_reason = 'Choose a reason.';
    const exitDate = values.exit_date?.value?.selected_date || todayEt();
    const notes = String(values.exit_notes?.value?.value || '').trim();
    return { errors: Object.keys(errors).length ? errors : null, data: { exits: [...selected, ...manual], exitDate, reason, notes } };
}

/** Returns { errors, data }. data.ssn exists only in memory and is consumed by processNewParticipantSubmission. */
function validateNewParticipantModal(view) {
    const values = view?.state?.values || {};
    const f = {};
    for (const base of NEW_FIELD_BASES) f[base] = findPrefixed(values, base);
    const get = (base) => String(f[base].action?.value || '').trim();
    const errors = {};

    const fullName = get('full_name').replace(/\s+/g, ' ');
    if (fullName.split(' ').filter(Boolean).length < 2) errors[f.full_name.blockId] = 'Enter first and last name.';
    const ssn = normalizeSsn(get('ssn'));
    if (!ssn) errors[f.ssn.blockId] = 'SSN must be exactly 9 digits (XXX-XX-XXXX).';
    const dob = normalizeDob(get('dob'));
    if (!dob) errors[f.dob.blockId] = 'Enter a valid date of birth (MM/DD/YYYY).';
    const address = get('address').replace(/\s*\n\s*/g, ', ');
    if (address.length < 6) errors[f.address.blockId] = 'Enter the full home address.';
    const email = get('email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors[f.email.blockId] = 'Enter a valid email address (SkillCat login).';
    const apricotId = get('apricot_id').replace(/^#/, '');
    if (apricotId && !/^\d{3,10}$/.test(apricotId)) errors[f.apricot_id.blockId] = 'Apricot Record ID should be digits only (or leave blank).';

    const priorExits = (values.prior_exits?.value?.selected_options || []).map((o) => parseLearnerOptionValue(o.value));
    return {
        errors: Object.keys(errors).length ? errors : null,
        data: { fullName, ssn, dob, address, email, apricotId, priorExits, ssnBlockId: f.ssn.blockId },
    };
}

// ---------------------------------------------------------------------------
// Apricot ID resolution
// ---------------------------------------------------------------------------
async function resolveApricotId({ name, dob = '', centerLabel = '', refresh = false }) {
    const cache = getRosterCacheSync();
    const hits = findDirectoryMatches(cache, name, centerLabel);
    if (hits.length === 1) return { apricotId: hits[0].apricot_id, source: 'cache' };
    try {
        const args = ['--lookup-apricot', '--name', name, '--center', centerLabel];
        if (dob) args.push('--dob', '-'); // DOB travels via stdin, never argv (process listings)
        if (refresh) args.push('--refresh-if-missing', '--out', CACHE_PATH);
        const res = await runWorker(args, { input: dob ? String(dob) : null, timeoutMs: refresh ? 180_000 : 45_000 });
        if (res?.apricot_id) return { apricotId: String(res.apricot_id), source: res.source || 'apricot_xlsx', ambiguous: Boolean(res.ambiguous) };
    } catch (e) {
        console.warn('[FS Roster] Apricot lookup failed:', e.message);
    }
    if (hits.length > 1) return { apricotId: hits.sort((a, b) => Number(b.apricot_id) - Number(a.apricot_id))[0].apricot_id, source: 'cache', ambiguous: true };
    return { apricotId: null, source: null };
}

// ---------------------------------------------------------------------------
// Result formatting
// ---------------------------------------------------------------------------
function exitStatusText(rec, queued) {
    if (queued) return 'Queued pending SkillCat SSO refresh';
    switch (rec?.status) {
        case 'removed':
            return `Removed & seat freed${rec.cert_files?.length ? ' (cert archived)' : ' (no earned certificates)'}`;
        case 'not_in_skillcat':
            return 'Not on SkillCat';
        case 'ambiguous_match':
            return '⚠️ Not removed — more than one SkillCat learner has this name (select from the list instead)';
        case 'dry_run':
            return 'Dry run — not removed';
        default:
            return `⚠️ Not removed (${clip(rec?.error || rec?.status || 'unknown error', 120)})`;
    }
}

function enrollStatusText(rec, queued, email) {
    if (queued) return `Queued — will enroll & assign *${WEEK1_LP_NAME}* after SkillCat SSO refresh (${escapeMrkdwn(email)})`;
    switch (rec?.status) {
        case 'enrolled_and_assigned_week1':
            return `Enrolled & assigned *${WEEK1_LP_NAME}* (${escapeMrkdwn(email)})`;
        case 'existing_assigned_week1':
            return `Already on SkillCat — assigned *${WEEK1_LP_NAME}* (${escapeMrkdwn(email)})`;
        case 'dry_run':
            return 'Dry run — not enrolled';
        default:
            return `⚠️ SkillCat signup failed (${clip(escapeMrkdwn(rec?.error || rec?.status || 'unknown error'), 160)}) — Justin has been notified`;
    }
}

async function uploadCertificates(slackClient, channel, threadTs, recs) {
    const uploader = getUploadClient(slackClient);
    let n = 0;
    for (const rec of recs) {
        for (const file of rec.cert_files || []) {
            if (!fs.existsSync(file)) continue;
            try {
                await uploader.filesUploadV2({
                    channel_id: channel,
                    ...(threadTs ? { thread_ts: threadTs } : {}),
                    file: fs.readFileSync(file),
                    filename: path.basename(file),
                    title: `SkillCat certificate(s) — ${rec.name}`,
                });
                n++;
            } catch (e) {
                console.warn('[FS Roster] Certificate upload failed:', e.data?.error || e.message);
            }
        }
    }
    return n;
}

async function postInThread(slackClient, channel, threadTs, text, existingTs = null) {
    const web = getBotClient(slackClient);
    if (existingTs) {
        try {
            return await web.chat.update({ channel, ts: existingTs, text: clip(text, 3900) });
        } catch (e) {
            console.warn('[FS Roster] chat.update failed, posting new message:', e.data?.error || e.message);
        }
    }
    return web.chat.postMessage({ channel, text: clip(text, 3900), ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false });
}

// ---------------------------------------------------------------------------
// Pipelines
// ---------------------------------------------------------------------------
async function drainQueueUnlocked({ slackClient = null, postToHq = null, quiet = false } = {}) {
    if (!queueLength()) return { skipped: true, reason: 'empty' };
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    let res;
    try {
        res = await runWorker(['--drain-queue', QUEUE_PATH], { timeoutMs: 600_000 });
    } catch (e) {
        if (!quiet) await safeHq(hq, `⚠️ SkillCat queue drain failed: ${clip(e.message, 300)}`);
        return { ok: false, error: e.message };
    }
    if (res.auth_required && !res.drained) {
        if (!quiet) await safeHq(hq, `⚠️ SkillCat Google SSO still needs a refresh — ${res.remaining} queued SkillCat action(s) waiting. Tap below to open the Google sign-in window on your Mac and auto-run the queue.`, { withLoginButton: true });
        return res;
    }

    // Per-thread updates (thread / channel came from queue meta — never PII).
    const byThread = new Map();
    for (const rec of [...(res.exits || []).map((r) => ({ ...r, kind: 'exit' })), ...(res.enrollments || []).map((r) => ({ ...r, kind: 'enrollment' }))]) {
        if (['auth_lost', 'not_started_auth_lost'].includes(rec.status)) continue;
        const channel = rec.meta?.channel || getFirstShiftCenter(String(rec.center || '').toLowerCase())?.channelId;
        if (!channel) continue;
        const key = `${channel}|${rec.meta?.thread_ts || ''}`;
        if (!byThread.has(key)) byThread.set(key, { channel, threadTs: rec.meta?.thread_ts || null, recs: [] });
        byThread.get(key).recs.push(rec);
    }
    for (const { channel, threadTs, recs } of byThread.values()) {
        const lines = recs.map((r) =>
            r.kind === 'exit'
                ? `• *${escapeMrkdwn(r.name)}* — ${exitStatusText(r, false)}`
                : `• *${escapeMrkdwn(r.name)}* — ${enrollStatusText(r, false, r.email || '')}`
        );
        try {
            await postInThread(slackClient, channel, threadTs, `🔁 *Queued SkillCat actions completed*\n${lines.join('\n')}`);
            await uploadCertificates(slackClient, channel, threadTs, recs.filter((r) => r.kind === 'exit'));
        } catch (e) {
            console.warn('[FS Roster] Queue thread update failed:', e.data?.error || e.message);
        }
    }

    const failed = (res.failed_permanently || []).map((f) => `${f.type} ${f.name}: ${f.error}`);
    if (!quiet || res.drained || failed.length) {
        await safeHq(
            hq,
            `🔁 SkillCat queue drained: ${res.drained} done (${res.seats_freed || 0} seat(s) freed), ${res.remaining} remaining.` +
                (failed.length ? `\n⚠️ Gave up after repeated failures:\n• ${failed.map((f) => clip(f, 200)).join('\n• ')}` : '')
        );
    }
    refreshRosterCacheAsync().catch(() => {});
    return res;
}

function drainSkillcatQueue(opts = {}) {
    return withSkillcatLock(() => drainQueueUnlocked(opts));
}

/**
 * Exit pipeline: resolve Apricot IDs → SkillCat (certificates → delete) → #first-shift-payments → center thread receipt.
 * exits: [{ name, apricot_id, skillcat_userid }]
 */
async function processExitsSubmission({ centerKey, exits, exitDate, reason, notes = '', submittedBy, meta = {}, slackClient = null, postToHq = null }) {
    const center = getFirstShiftCenter(centerKey);
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    const cache = getRosterCacheSync();
    const channel = meta.ch || center.channelId;
    const threadTs = meta.ts || null;

    const placeholder = await postInThread(slackClient, channel, threadTs, `⏳ Processing ${exits.length} exit(s) — downloading SkillCat certificates and freeing seats…`).catch(() => null);

    // 1. Resolve Apricot IDs (+ SkillCat user IDs / email from cache).
    const resolved = [];
    for (const ex of exits) {
        const item = { ...ex };
        if (!item.apricot_id) item.apricot_id = (await resolveApricotId({ name: item.name, centerLabel: center.label })).apricotId || '';
        const learner = findSkillcatLearner(cache, { apricotId: item.apricot_id, name: item.name });
        if (!item.skillcat_userid && learner) item.skillcat_userid = learner.skillcat_userid;
        item.email = learner?.email || '';
        resolved.push(item);
    }

    // 2. SkillCat — exits only, serialized.
    let job = null;
    let queued = false;
    await withSkillcatLock(async () => {
        try {
            job = await runWorker(['--execute-job', '-'], {
                input: JSON.stringify({ center: center.label, exits: resolved.map((r) => ({ ...r, center: center.label })), enrollments: [] }),
                timeoutMs: 600_000,
            });
        } catch (e) {
            job = { ok: false, error: e.message, exits: [] };
        }
        // 3. Queue on SSO failure (incl. any exit the worker could not start).
        const pending = job.auth_required
            ? resolved.filter((r, i) => !job.exits?.[i] || ['auth_lost', 'not_started_auth_lost', ''].includes(job.exits[i].status || ''))
            : [];
        if (pending.length) {
            enqueueSkillcatItems(
                pending.map((r) => ({ type: 'exit', center: center.label, name: r.name, apricot_id: r.apricot_id, skillcat_userid: r.skillcat_userid, email: r.email })),
                { channel, thread_ts: threadTs, submitted_by: submittedBy }
            );
            queued = true;
        }
    });
    const recFor = (i) => job?.exits?.[i] || null;
    const isQueued = (i) => queued && (!recFor(i) || ['auth_lost', 'not_started_auth_lost', ''].includes(recFor(i).status || ''));

    // 4. #first-shift-payments — one exit notice per person (no SSN / DOB / address).
    let paymentsOk = true;
    for (let i = 0; i < resolved.length; i++) {
        const r = resolved[i];
        const lines = [
            `📤 *First Shift Participant Exit — ${center.label}*`,
            `• *Name:* ${escapeMrkdwn(r.name)}`,
            `• *Apricot ID:* ${r.apricot_id ? `#${r.apricot_id}` : 'Not found in Apricot — verify manually'}`,
            `• *Exit Date:* ${exitDate}`,
            `• *Reason:* ${escapeMrkdwn(reason)}`,
        ];
        if (notes) lines.push(`• *Notes:* ${escapeMrkdwn(clip(notes, 1000))}`);
        lines.push(`• *SkillCat Status:* ${exitStatusText(recFor(i), isQueued(i))}`, `• *Reported By:* <@${submittedBy}>`);
        try {
            await getPaymentsClient().chat.postMessage({ channel: PAYMENTS_CHANNEL_ID, text: lines.join('\n'), unfurl_links: false, unfurl_media: false });
        } catch (e) {
            paymentsOk = false;
            console.error('[FS Roster] #first-shift-payments exit post failed:', e.data?.error || e.message);
        }
        appendAudit({ action: 'exit', center: center.label, name: r.name, apricotId: r.apricot_id, submittedBy, skillcatStatus: isQueued(i) ? 'queued' : recFor(i)?.status || 'error' });
    }

    if (queued) {
        const n = resolved.filter((_, i) => isQueued(i)).length;
        await safeHq(
            hq,
            `⚠️ SkillCat Google SSO needs a quick refresh — queued ${n} exit(s) for *${center.label}* (certificates & seat removal will auto-run right after sign-in). ` +
                `<#${PAYMENTS_CHANNEL_ID}|first-shift-payments> was ${paymentsOk ? 'already notified' : 'NOT notified (post failed)'}. Tap below to open SkillCat Google sign-in on your Mac.`,
            { withLoginButton: true }
        );
    } else if (!job?.ok && job?.error) {
        await safeHq(hq, `⚠️ ${center.label} SkillCat exit job error: ${clip(job.error, 300)}`);
    }
    if (!paymentsOk) await safeHq(hq, `⚠️ Could not post ${center.label} exit notice(s) to #first-shift-payments — please forward manually.`);

    // 5. Center thread receipt + certificate uploads.
    const receipt = [
        `📤 *First Shift Exit(s) Logged — ${center.label}*`,
        ...resolved.map((r, i) => `• *${escapeMrkdwn(r.name)}*${r.apricot_id ? ` (#${r.apricot_id})` : ''} — ${exitStatusText(recFor(i), isQueued(i))}`),
        `• *Exit Date:* ${exitDate} · *Reason:* ${escapeMrkdwn(reason)}`,
        `• *First Shift Payments:* ${paymentsOk ? `Notified <#${PAYMENTS_CHANNEL_ID}|first-shift-payments>` : '⚠️ Notification failed — Justin alerted'}`,
        `• *Submitted By:* <@${submittedBy}>`,
    ].join('\n');
    await postInThread(slackClient, channel, threadTs, receipt, placeholder?.ts).catch((e) => console.warn('[FS Roster] Exit receipt failed:', e.data?.error || e.message));
    await uploadCertificates(slackClient, channel, threadTs, job?.exits || []);

    // 6. Refresh dropdowns.
    refreshRosterCacheAsync().catch(() => {});
    return { job, queued, paymentsOk };
}

/** New participant pipeline. `participant.ssn` / `.dob` / `.address` are memory-only and dropped after the payments post. */
async function processNewParticipantSubmission({ centerKey, participant, priorExits = [], submittedBy, meta = {}, slackClient = null, postToHq = null }) {
    const center = getFirstShiftCenter(centerKey);
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    const channel = meta.ch || center.channelId;
    const threadTs = meta.ts || null;
    const name = participant.fullName;
    const email = participant.email;

    // 1. Inline Step 1 exits run FIRST (certs → SkillCat delete → payments exit notice).
    if (priorExits.length) {
        await processExitsSubmission({
            centerKey,
            exits: priorExits,
            exitDate: todayEt(),
            reason: 'Left First Shift (reported via New Participant form)',
            submittedBy,
            meta,
            slackClient,
            postToHq: hq,
        });
    }

    const placeholder = await postInThread(slackClient, channel, threadTs, `⏳ Onboarding new participant *${escapeMrkdwn(name)}*…`).catch(() => null);

    // 2. Auto-pull the Apricot Record ID.
    let apricotId = participant.apricotId || '';
    if (!apricotId) {
        apricotId = (await resolveApricotId({ name, dob: participant.dob, centerLabel: center.label, refresh: true })).apricotId || '';
    }

    // 3. #first-shift-payments onboarding card (the ONLY place SSN / DOB / address are sent).
    let paymentsOk = false;
    const ssnLast4 = maskSsn(participant.ssn);
    try {
        const card = [
            `🆕 *New First Shift Participant — ${center.label}*`,
            `• *Name:* ${escapeMrkdwn(name)}`,
            `• *Apricot ID:* ${apricotId ? `#${apricotId}` : 'Pending Apricot sync — not yet in Report #486'}`,
            `• *SSN:* ${participant.ssn}`,
            `• *DOB:* ${participant.dob}`,
            `• *Address:* ${escapeMrkdwn(participant.address)}`,
            `• *Email:* ${escapeMrkdwn(email)}`,
            `• *Reported By:* <@${submittedBy}>`,
        ].join('\n');
        await getPaymentsClient().chat.postMessage({ channel: PAYMENTS_CHANNEL_ID, text: card, unfurl_links: false, unfurl_media: false });
        paymentsOk = true;
    } catch (e) {
        console.error('[FS Roster] #first-shift-payments onboarding post failed:', e.data?.error || e.message);
    } finally {
        // Drop raw PII from memory immediately — only the masked last-4 survives for the audit receipt.
        participant.ssn = null;
        participant.dob = null;
        participant.address = null;
    }
    if (!paymentsOk) {
        await safeHq(hq, `⚠️ Could not post the ${center.label} new-participant card for ${name} to #first-shift-payments. Ask the center to re-submit the form (PII is never stored, so it can't be retried automatically).`);
    }

    // 4. SkillCat — drain any queued work first (exits before enrollments), then enroll + Week 1 - Turn90.
    const [firstname, ...rest] = name.split(' ');
    const enrollment = { name, firstname, lastname: rest.join(' '), email, apricot_id: apricotId, center: center.label };
    let rec = null;
    let queued = false;
    await withSkillcatLock(async () => {
        if (queueLength()) await drainQueueUnlocked({ slackClient, postToHq: hq, quiet: true }).catch(() => {});
        let job;
        try {
            job = await runWorker(['--execute-job', '-'], { input: JSON.stringify({ center: center.label, exits: [], enrollments: [enrollment] }), timeoutMs: 600_000 });
        } catch (e) {
            job = { ok: false, error: e.message, enrollments: [] };
        }
        rec = job.enrollments?.[0] || { status: 'error', error: job.error };
        if (job.auth_required && !['enrolled_and_assigned_week1', 'existing_assigned_week1'].includes(rec.status)) {
            enqueueSkillcatItems([{ type: 'enrollment', ...enrollment }], { channel, thread_ts: threadTs, submitted_by: submittedBy });
            queued = true;
        }
    });
    if (queued) {
        await safeHq(
            hq,
            `⚠️ SkillCat Google SSO needs a quick refresh — queued SkillCat signup for *${escapeMrkdwn(name)}* (${center.label}). <#${PAYMENTS_CHANNEL_ID}|first-shift-payments> was ${paymentsOk ? 'already notified' : 'NOT notified'}. Tap below to open SkillCat Google sign-in on your Mac.`,
            { withLoginButton: true }
        );
    } else if (!['enrolled_and_assigned_week1', 'existing_assigned_week1', 'dry_run'].includes(rec?.status)) {
        await safeHq(hq, `⚠️ SkillCat signup for ${name} (${center.label}) did not complete: ${clip(rec?.error || rec?.status || 'unknown', 300)}`);
    }

    // 5. PII-redacted receipt in the center thread (ZERO SSN / DOB / address).
    const receipt = [
        `✅ *New First Shift Participant Onboarded — ${center.label}*`,
        `• *Participant:* ${escapeMrkdwn(name)} (*Apricot ID:* ${apricotId ? `#${apricotId}` : 'pending Apricot sync'})`,
        `• *First Shift Payments:* ${paymentsOk ? `Sent onboarding details to <#${PAYMENTS_CHANNEL_ID}|first-shift-payments> _(PII redacted here)_` : '⚠️ Could not reach #first-shift-payments — Justin alerted; please re-submit'}`,
        `• *SkillCat:* ${enrollStatusText(rec, queued, email)}`,
        `• *Submitted By:* <@${submittedBy}>`,
    ].join('\n');
    await postInThread(slackClient, channel, threadTs, receipt, placeholder?.ts).catch((e) => console.warn('[FS Roster] New participant receipt failed:', e.data?.error || e.message));

    // 6. Masked audit + cache refresh.
    appendAudit({ action: 'new_participant', center: center.label, name, apricotId, submittedBy, ssnLast4, skillcatStatus: queued ? 'queued' : rec?.status });
    refreshRosterCacheAsync().catch(() => {});
    return { apricotId, paymentsOk, skillcat: rec, queued };
}

// ---------------------------------------------------------------------------
// Slack interaction entry points (called from slack-hq.js onInteractive)
// ---------------------------------------------------------------------------
function resolveCenterKeyFromBody(body, action) {
    const candidates = [action?.value, decodeMeta(body?.view?.private_metadata).c, getFirstShiftCenterByChannel(body?.channel?.id || body?.container?.channel_id)?.key];
    return candidates.map((c) => String(c || '').toLowerCase()).find((c) => CENTER_KEYS.includes(c)) || null;
}

function isRosterCallback(callbackId) {
    return callbackId === EXITS_CALLBACK_ID || callbackId === NEW_CALLBACK_ID;
}

/**
 * Sync pre-ack step for view_submission. Returns { errors } (ack with response_action: 'errors'),
 * or { run } — call ack() first, then run({ slackClient, postToHq }).
 */
function prepareRosterSubmission(body) {
    const view = body?.view || {};
    const meta = decodeMeta(view.private_metadata);
    const userId = body?.user?.id;
    const isExits = view.callback_id === EXITS_CALLBACK_ID;
    if (!canUserSubmitCenterRoster(meta.c, userId)) {
        const firstInput = (view.blocks || []).find((b) => b.type === 'input');
        return { errors: { [firstInput?.block_id || 'manual_names']: 'You are not authorized to submit roster changes for this center.' } };
    }
    if (isExits) {
        const { errors, data } = validateExitsModal(view);
        if (errors) return { errors };
        return {
            run: (ctx) =>
                processExitsSubmission({ centerKey: meta.c, ...data, submittedBy: userId, meta, slackClient: ctx.slackClient, postToHq: ctx.postToHq }),
        };
    }
    const { errors, data } = validateNewParticipantModal(view);
    if (errors) return { errors };
    // Drop the raw SSN from the inbound Slack payload object; `data` is the only in-memory copy from here on.
    try {
        if (view.state?.values?.[data.ssnBlockId]) delete view.state.values[data.ssnBlockId];
    } catch {
        /* ignore */
    }
    const participant = { fullName: data.fullName, ssn: data.ssn, dob: data.dob, address: data.address, email: data.email, apricotId: data.apricotId };
    return {
        run: (ctx) =>
            processNewParticipantSubmission({
                centerKey: meta.c,
                participant,
                priorExits: data.priorExits,
                submittedBy: userId,
                meta,
                slackClient: ctx.slackClient,
                postToHq: ctx.postToHq,
            }),
    };
}

async function handleNoChanges(body, centerKey, slackClient) {
    const web = getBotClient(slackClient);
    const channel = body.channel?.id || body.container?.channel_id;
    const ts = body.message?.ts || body.container?.message_ts;
    const center = getFirstShiftCenter(centerKey);
    appendAudit({ action: 'no_changes', center: center.label, submittedBy: body.user?.id });
    if (!channel || !ts) return;
    const blocks = (body.message?.blocks || buildFridayPromptBlocks(centerKey)).filter((b) => b.block_id !== PROMPT_STATUS_BLOCK_ID);
    blocks.push({
        type: 'context',
        block_id: PROMPT_STATUS_BLOCK_ID,
        elements: [{ type: 'mrkdwn', text: `✅ <@${body.user?.id}> confirmed *no roster changes this week* (${todayEt()}). Buttons stay live if anything changes.` }],
    });
    await web.chat.update({ channel, ts, text: `Friday roster — no changes (${center.label})`, blocks: blocks.slice(0, 50) });
}

async function handleIntakePrefill(body, action, centerKey, slackClient) {
    const web = getBotClient(slackClient);
    const apricotId = String(action.selected_option?.value || '').trim();
    if (!apricotId || !body.view?.id) return;
    const cache = getRosterCacheSync();
    const item = (cache.intake_by_center?.[centerKey] || []).find((i) => String(i.apricot_id) === apricotId) || {};
    const prefill = { sfx: `p${apricotId}`, full_name: item.name || '', apricot_id: apricotId, email: item.email || '' };
    try {
        // DOB / address are read live from the Apricot export into memory only (never cached).
        const bio = await runWorker(['--bio-autofill', '--record-id', apricotId], { timeoutMs: 20_000 });
        if (bio?.found) {
            prefill.dob = bio.dob || '';
            prefill.address = bio.address || '';
            prefill.email = prefill.email || bio.email || '';
        }
    } catch (e) {
        console.warn('[FS Roster] Bio autofill unavailable:', e.message);
    }
    const meta = decodeMeta(body.view.private_metadata);
    const view = buildNewParticipantModal(centerKey, meta, prefill);
    try {
        await web.views.update({ view_id: body.view.id, hash: body.view.hash, view });
    } catch (e) {
        if (e.data?.error === 'hash_conflict') await web.views.update({ view_id: body.view.id, view });
        else throw e;
    }
}

let loginInFlight = false;

async function launchSkillcatLoginAndDrain({ slackClient = null, postToHq = null } = {}) {
    const hq = postToHq || makeDefaultPostToHq(slackClient);
    if (loginInFlight) {
        await safeHq(hq, 'ℹ️ SkillCat Google SSO window is already open on your Mac — complete sign-in there.');
        return { ok: false, reason: 'already_open' };
    }
    loginInFlight = true;
    await safeHq(hq, '🔑 Opened SkillCat Google SSO window on your Mac — click *justin@turnninety.com* once and it will close automatically, save your 6-month session, and run any queued roster actions.');
    try {
        const res = await withSkillcatLock(() => runWorker(['--login'], { timeoutMs: 260_000 }));
        if (!res?.auth) {
            await safeHq(hq, `⚠️ SkillCat Google sign-in did not complete (${clip(res?.error || 'timed out', 200)}). Tap below to try again.`, { withLoginButton: true });
            return res;
        }
        await refreshRosterCacheAsync().catch(() => {});
        const pending = queueLength();
        if (pending) {
            await drainSkillcatQueue({ slackClient, postToHq: hq, quiet: false });
        } else {
            await safeHq(hq, `✅ SkillCat Google SSO connected (${res.learners || 0} active learners synced). Future Friday forms and morning reports will run automatically.`);
        }
        return res;
    } catch (e) {
        await safeHq(hq, `⚠️ SkillCat Google sign-in failed: ${clip(e.message, 250)}`, { withLoginButton: true });
        return { ok: false, error: e.message };
    } finally {
        loginInFlight = false;
    }
}

/** block_actions with action_id fs_roster_*. Caller has already acked and verified authorization. */
async function handleRosterBlockAction(body, action, { slackClient = null } = {}) {
    if (action.action_id === 'fs_roster_skillcat_login') {
        if (body.user?.id !== JUSTIN_USER_ID) return { handled: false, reason: 'unauthorized' };
        launchSkillcatLoginAndDrain({ slackClient }).catch((e) => console.error('[FS Roster] Interactive login error:', e.message || e));
        return { handled: true };
    }
    const centerKey = resolveCenterKeyFromBody(body, action);
    if (!centerKey || !canUserSubmitCenterRoster(centerKey, body.user?.id)) return { handled: false, reason: 'unauthorized' };
    const web = getBotClient(slackClient);
    const meta = {
        c: centerKey,
        ch: body.channel?.id || body.container?.channel_id || '',
        ts: body.message?.thread_ts || body.message?.ts || body.container?.message_ts || '',
    };
    switch (action.action_id) {
        case 'fs_roster_open_exits':
            await web.views.open({ trigger_id: body.trigger_id, view: buildExitsModal(centerKey, meta) });
            break;
        case 'fs_roster_open_new':
            await web.views.open({ trigger_id: body.trigger_id, view: buildNewParticipantModal(centerKey, meta) });
            break;
        case 'fs_roster_no_changes':
            await handleNoChanges(body, centerKey, slackClient);
            break;
        case PREFILL_ACTION_ID:
            await handleIntakePrefill(body, action, centerKey, slackClient);
            break;
        default:
            return { handled: false };
    }
    if (!fs.existsSync(CACHE_PATH)) refreshRosterCacheAsync().catch(() => {});
    return { handled: true };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function cli(argv) {
    const flags = Object.fromEntries(
        argv.filter((a) => a.startsWith('--')).map((a) => {
            const [k, v] = a.replace(/^--/, '').split('=');
            return [k, v === undefined ? true : v];
        })
    );
    if (flags['refresh-cache']) {
        const res = await refreshRosterCacheAsync({ scrapeApricotFirst: Boolean(flags['scrape-apricot']) });
        const text = fs.readFileSync(CACHE_PATH, 'utf8');
        const ssnLike = (text.match(/\b\d{3}-\d{2}-\d{4}\b/g) || []).length;
        const forbiddenKeys = ['"ssn"', '"dob"', '"address"', 'social_security'].filter((k) => text.toLowerCase().includes(k));
        console.log(JSON.stringify({ ...res, cache_ssn_like_values: ssnLike, cache_forbidden_keys: forbiddenKeys }, null, 2));
        return ssnLike || forbiddenKeys.length ? 2 : 0;
    }
    if (flags['post-all']) {
        console.log(JSON.stringify(await postAllFridayRosterPrompts({ force: Boolean(flags.force) }), null, 2));
        return 0;
    }
    if (flags['post-center']) {
        console.log(JSON.stringify(await postFridayRosterPrompt(String(flags['post-center']), { force: Boolean(flags.force) }), null, 2));
        return 0;
    }
    if (flags['drain-skillcat']) {
        console.log(JSON.stringify(await drainSkillcatQueue({}), null, 2));
        return 0;
    }
    console.log('Usage: node first-shift-roster.js --refresh-cache [--scrape-apricot] | --post-all [--force] | --post-center=<charleston|columbia|spartanburg> [--force] | --drain-skillcat');
    return 1;
}

if (require.main === module) {
    cli(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((e) => {
            console.error('[FS Roster] CLI error:', e.data?.error || e.message || e);
            process.exit(1);
        });
}

module.exports = {
    // config
    FIRST_SHIFT_CENTER_DEFS,
    PAYMENTS_CHANNEL_ID,
    EXITS_CALLBACK_ID,
    NEW_CALLBACK_ID,
    PREFILL_ACTION_ID,
    CACHE_PATH,
    QUEUE_PATH,
    AUDIT_PATH,
    getFirstShiftCenter,
    getFirstShiftCenters,
    getFirstShiftCenterByChannel,
    canUserSubmitCenterRoster,
    isRosterCallback,
    // cache
    ensureRosterCache,
    getRosterCacheSync,
    refreshRosterCacheAsync,
    // prompts
    buildFridayPromptBlocks,
    postFridayRosterPrompt,
    postAllFridayRosterPrompts,
    // modals + validation
    buildExitsModal,
    buildNewParticipantModal,
    validateExitsModal,
    validateNewParticipantModal,
    normalizeDob,
    normalizeSsn,
    maskSsn,
    parseLearnerOptionValue,
    // interactions
    prepareRosterSubmission,
    handleRosterBlockAction,
    // pipelines
    processExitsSubmission,
    processNewParticipantSubmission,
    drainSkillcatQueue,
    launchSkillcatLoginAndDrain,
    enqueueSkillcatItems,
    queueLength,
    withSkillcatLock,
};
