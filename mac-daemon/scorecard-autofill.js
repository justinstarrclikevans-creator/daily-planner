/**
 * AI L10 Scorecard Auto-Fill (Turn90 EOS L10 Scorecards — tab "Q3 2026").
 *
 *  - Leadership Scorecard (1WqKNF0f…): Justin · "# of pre-scheduled programs training per week" (Google Calendar)
 *                                      Justin · "# of participants enrolled" → "CHS x / COL y / SPB z"
 *  - Center Director Scorecard (1USL3pHO…): CHS/SPB/COL · "# of people who are at week 9 or higher" (>= 56 days as of Friday)
 *  - Program Scorecard (18WUCpy5…): Jenn/TB/Diyoung · "did not have a regular case management session this week"
 *                                   Jenn/TB/Diyoung · "in week 2 without a case plan"
 *
 * Apricot metrics come from apricot_latest.xlsx (same sheet/column conventions as generate_combined_report.py),
 * supplemented by Turn90 Postgres (webapp case plans + CM sessions/evaluations).
 * Only empty cells are written unless force === true. 403s are recorded as needs_editor_share — never thrown.
 *
 * CLI: node scorecard-autofill.js [--week=YYYY-MM-DD] [--dry-run] [--force]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const TZ = 'America/New_York';
const SUPERVISION_DIR = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report';
const APRICOT_XLSX = path.join(SUPERVISION_DIR, 'apricot_exports', 'apricot_latest.xlsx');
const PYTHON_BIN = '/Library/Frameworks/Python.framework/Versions/3.14/bin/python3';
const OUTPUT_PATH = path.join(__dirname, 'data', 'scorecard_latest.json');
const SHEET_TAB = 'Q3 2026';
const JUSTIN_EMAIL = 'justin@turnninety.com';

const CENTERS = ['Charleston', 'Columbia', 'Spartanburg'];
const CENTER_ABBR = { Charleston: 'CHS', Columbia: 'COL', Spartanburg: 'SPB' };
const PROGRAM_WHO = { Charleston: 'TB', Columbia: 'Jenn', Spartanburg: 'Diyoung' };

const TRAINING_TITLE_RE =
    /\b(training|coaching|facilitation|lscmi|ls\/cmi|case management|program huddle|curriculum|role[- ]?play|synapse\s+training|workshop)\b/i;

const SCORECARDS = [
    { key: 'leadership', label: 'Leadership Scorecard', spreadsheetId: '1WqKNF0fTtYMMSdZnoYZV7nPlxkfy_1Vha4xEJbkJBF4' },
    { key: 'centerDirector', label: 'Center Director Scorecard', spreadsheetId: '1USL3pHOyyPz34Wn4PYVm0k0xnEwlxEZvF5QnCoqrpfk' },
    { key: 'program', label: 'Program Scorecard', spreadsheetId: '18WUCpy5mBmOt7mv4jRQbQkifnI5HXcsQzbbhAddUaLE' },
];

// ---------------------------------------------------------------------------
// Date helpers (all YYYY-MM-DD strings, Eastern wall-clock)
// ---------------------------------------------------------------------------
function todayEt() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(ymd, n) {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function weekday(ymd) {
    return new Date(`${ymd}T12:00:00Z`).getUTCDay(); // 0=Sun … 6=Sat
}

function mondayOf(ymd) {
    const wd = weekday(ymd);
    return addDays(ymd, wd === 0 ? -6 : 1 - wd);
}

function daysBetween(a, b) {
    return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

/** ISO timestamp for HH:MM:SS Eastern on ymd (DST-aware). */
function easternIso(ymd, hms) {
    for (const off of ['-05:00', '-04:00']) {
        const iso = `${ymd}T${hms}${off}`;
        const hour = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso));
        if (Number(hour) === Number(hms.slice(0, 2))) return new Date(iso).toISOString();
    }
    return new Date(`${ymd}T${hms}-05:00`).toISOString();
}

function weekBounds(weekMonday) {
    return {
        monday: weekMonday,
        wednesday: addDays(weekMonday, 2),
        friday: addDays(weekMonday, 4),
        sunday: addDays(weekMonday, 6),
    };
}

/**
 * Default targets: the just-completed week (what the L10 reviews) gets every metric;
 * the current week gets snapshot metrics only (all metrics on Friday) and only if its column already exists.
 */
function resolveTargetWeeks({ week = null, today = todayEt() } = {}) {
    if (week) return [{ weekMonday: mondayOf(week), role: 'explicit', snapshotOnly: false, createColumn: true }];
    const wd = weekday(today);
    const thisMonday = mondayOf(today);
    if (wd === 0 || wd === 6) {
        return [{ weekMonday: thisMonday, role: 'lastCompleted', snapshotOnly: false, createColumn: true }];
    }
    return [
        { weekMonday: addDays(thisMonday, -7), role: 'lastCompleted', snapshotOnly: false, createColumn: true },
        { weekMonday: thisMonday, role: 'current', snapshotOnly: wd !== 5, createColumn: wd >= 4 },
    ];
}

// ---------------------------------------------------------------------------
// Apricot (xlsx) extraction — mirrors generate_combined_report.py conventions
// ---------------------------------------------------------------------------
const APRICOT_PY = String.raw`
import json, re, sys
from datetime import date, datetime
import openpyxl

xlsx_path, since_iso = sys.argv[1], sys.argv[2]
since = datetime.strptime(since_iso, "%Y-%m-%d").date()

def parse_date(val):
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    s = str(val).strip()
    if not s or s in ("--", "None", "N/A", "null"):
        return None
    for fmt in ("%m/%d/%Y", "%Y-%m-%d", "%m-%d-%Y", "%m/%d/%y", "%Y/%m/%d"):
        try:
            return datetime.strptime(s[:10], fmt).date()
        except ValueError:
            continue
    return None

def norm_str(val):
    if val is None:
        return ""
    s = str(val).strip()
    return "" if s in ("None", "--") else s

def norm_center(val):
    s = norm_str(val)
    low = s.lower()
    if not s:
        return ""
    if "charleston" in low or low == "chs":
        return "Charleston"
    if "columbia" in low or low == "col":
        return "Columbia"
    if "spartanburg" in low or low == "spb":
        return "Spartanburg"
    if "macdougal" in low:
        return "MacDougal Prison"
    return s

def norm_program(val):
    low = norm_str(val).lower()
    if "first shift" in low:
        return "First Shift"
    if "reentry" in low:
        return "Reentry Navigation"
    if "pre-release" in low or "prerelease" in low:
        return "Prerelease"
    return norm_str(val)

def read_sheet_rows(wb, names):
    name = next((n for n in names if n in wb.sheetnames), None)
    if not name:
        return []
    it = wb[name].iter_rows(values_only=True)
    try:
        headers = [norm_str(h) for h in next(it)]
    except StopIteration:
        return []
    out = []
    for row in it:
        if not any(c is not None and str(c).strip() != "" for c in row):
            continue
        out.append({h: (row[i] if i < len(row) else None) for i, h in enumerate(headers) if h})
    return out

FS_SCHEDULE_COL_RE = re.compile(r"schedule|part[- ]?time|half[- ]?time|full[- ]?time|participation\s+status|phase", re.I)
FS_HALF_TIME_VAL_RE = re.compile(r"\b(?:half[- ]?time|part[- ]?time)\b", re.I)
CENTERS = ("Charleston", "Columbia", "Spartanburg")

wb = openpyxl.load_workbook(xlsx_path, data_only=True, read_only=True)
raw_enr = read_sheet_rows(wb, ["Enrollments and Exits - Rows"])
raw_cp = read_sheet_rows(wb, ["First Shift Case Plan - Rows"])
raw_notes = read_sheet_rows(wb, ["Case Notes - Rows"])
raw_points = read_sheet_rows(wb, ["Points - Rows", "First Shift Points - Rows"])
raw_bio = read_sheet_rows(wb, ["Bio Info - Rows"])
raw_bc = read_sheet_rows(wb, ["Briefcase - Rows"])

inferred = {}
for rows in (raw_enr, raw_points, raw_cp, raw_bio, raw_bc, raw_notes):
    for r in rows:
        rid = norm_str(r.get("Record ID"))
        c = norm_center(r.get("At which Turn90 Center is the client...") or r.get("Preferred enrollment location"))
        if rid and c in CENTERS and rid not in inferred:
            inferred[rid] = c

seen = set()
enrollments = []
for e in raw_enr:
    rid = norm_str(e.get("Record ID"))
    prog = norm_program(e.get("Program Enrollment:") or e.get("Which Program?"))
    if not rid or prog != "First Shift":
        continue
    key = (rid, norm_str(e.get("Enrollment Start Date:")), norm_str(e.get("Date enrollment ended:")))
    if key in seen:
        continue
    seen.add(key)
    s_dt = parse_date(e.get("Enrollment Start Date:"))
    e_dt = parse_date(e.get("Date enrollment ended:"))
    half = False
    for k, v in e.items():
        if "release" in k.lower() or not FS_SCHEDULE_COL_RE.search(k):
            continue
        if FS_HALF_TIME_VAL_RE.search(norm_str(v)):
            half = True
    enrollments.append({
        "record_id": rid,
        "first": norm_str(e.get("First")),
        "last": norm_str(e.get("Last")),
        "center": norm_center(e.get("At which Turn90 Center is the client...")) or inferred.get(rid, "Charleston"),
        "start": s_dt.isoformat() if s_dt else None,
        "end": e_dt.isoformat() if e_dt else None,
        "half_time": half,
    })

# Case plan: "missing" = no row / blank Focus Area 1 (same split as the combined report).
case_plans = {}
for r in raw_cp:
    rid = norm_str(r.get("Record ID"))
    if not rid:
        continue
    fa1 = norm_str(r.get("Focus Area 1"))
    created = parse_date(r.get("Date First Shift Case Plan created"))
    if fa1 or rid not in case_plans:
        case_plans[rid] = {"exists": bool(fa1), "created": created.isoformat() if created else None}

# CM session notes: same keyword test as has_cm_week in generate_combined_report.py.
cm_dates = {}
for n in raw_notes:
    rid = norm_str(n.get("Record ID"))
    dt = parse_date(n.get("Date of activity:"))
    if not rid or not dt or dt < since:
        continue
    ctx = norm_str(n.get("Service Context")).lower()
    inter = norm_str(n.get("What happened during this interaction")).lower()
    notes = norm_str(n.get("Notes")).lower()
    if ("case management" in ctx or "case management" in inter or "coaching" in inter
            or "briefcase" in notes or "case plan" in notes or "1-on-1" in ctx or "1-on-1" in inter):
        cm_dates.setdefault(rid, set()).add(dt.isoformat())

print(json.dumps({
    "xlsx": xlsx_path,
    "enrollments": enrollments,
    "case_plans": case_plans,
    "cm_dates": {k: sorted(v) for k, v in cm_dates.items()},
}))
`;

function loadApricotFacts(sinceIso, xlsxPath = APRICOT_XLSX) {
    if (!fs.existsSync(xlsxPath)) throw new Error(`Apricot export not found: ${xlsxPath}`);
    const bins = fs.existsSync(PYTHON_BIN) ? [PYTHON_BIN, 'python3'] : ['python3'];
    let lastErr = null;
    for (const bin of bins) {
        try {
            const out = execFileSync(bin, ['-c', APRICOT_PY, xlsxPath, sinceIso], {
                encoding: 'utf8',
                timeout: 180_000,
                maxBuffer: 64 * 1024 * 1024,
            });
            const facts = JSON.parse(out);
            facts.xlsxMtime = fs.statSync(xlsxPath).mtime.toISOString();
            return facts;
        } catch (e) {
            lastErr = e;
        }
    }
    throw new Error(`Apricot parse failed: ${String(lastErr?.stderr || lastErr?.message || lastErr).slice(0, 600)}`);
}

// ---------------------------------------------------------------------------
// Turn90 Postgres supplements (webapp case plans + CM sessions)
// ---------------------------------------------------------------------------
function nameTokens(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z\s_-]/g, '')
        .split(/[\s_-]+/)
        .filter(Boolean);
}

/** True when the participant's first and last name tokens all appear in the candidate tokens. */
function nameMatches(participant, tokens) {
    const want = [...nameTokens(participant.first).slice(0, 1), ...nameTokens(participant.last)];
    return want.length >= 2 && want.every((t) => tokens.includes(t));
}

async function loadTurn90Supplements(sinceIso) {
    const out = { casePlanFiles: [], cmSessions: [], error: null };
    let db;
    try {
        db = require('./turn90-db');
        if (!db.isPostgresEnabled()) return { ...out, error: 'TURN90_DATABASE_URL not set' };
    } catch (e) {
        return { ...out, error: e.message };
    }
    try {
        const files = await db.queryTurn90(
            `select storage_path, uploaded_at from first_shift.storage_files where storage_path ilike '%\\_participant\\_case\\_plan.md'`
        );
        out.casePlanFiles = files.map((f) => {
            const base = path.basename(String(f.storage_path)).replace(/_participant_case_plan\.md$/i, '');
            const tokens = nameTokens(base);
            const center = CENTERS.find((c) => tokens.includes(c.toLowerCase())) || null;
            return { path: f.storage_path, tokens, center, uploadedAt: f.uploaded_at ? new Date(f.uploaded_at).toISOString().slice(0, 10) : null };
        });
    } catch (e) {
        out.error = `storage_files: ${e.message}`;
    }
    const sessionQueries = [
        [`select participant_name, apricot_id, center, left(session_date, 10) as d from first_shift.participant_cm_sessions where left(session_date, 10) >= $1`, 'participant_cm_sessions'],
        [`select participant_name, apricot_id, location as center, left(created_at, 10) as d from first_shift.case_management_evaluations where left(created_at, 10) >= $1`, 'case_management_evaluations'],
    ];
    for (const [sql, label] of sessionQueries) {
        try {
            const rows = await db.queryTurn90(sql, [sinceIso]);
            for (const r of rows) {
                if (!r.d) continue;
                out.cmSessions.push({ source: label, tokens: nameTokens(r.participant_name), apricotId: r.apricot_id ? String(r.apricot_id) : null, center: r.center || null, date: r.d });
            }
        } catch (e) {
            out.error = `${out.error ? `${out.error}; ` : ''}${label}: ${e.message}`;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Google Calendar — Justin's pre-scheduled programs training events
// ---------------------------------------------------------------------------
async function getJustinCalendarClient() {
    const { getAllGoogleAuths } = require('./google');
    const { calendar } = require('googleapis/build/src/apis/calendar');
    for (const { client } of await getAllGoogleAuths()) {
        try {
            const cal = calendar({ version: 'v3', auth: client });
            const res = await cal.calendarList.get({ calendarId: 'primary' });
            if (String(res.data?.id || '').toLowerCase() === JUSTIN_EMAIL) return cal;
        } catch {
            // token can't read calendars — try the next one
        }
    }
    return null;
}

async function countTrainingEvents(cal, weekMonday) {
    const { monday, sunday } = weekBounds(weekMonday);
    const events = [];
    let pageToken;
    do {
        const res = await cal.events.list({
            calendarId: 'primary',
            timeMin: easternIso(monday, '00:00:00'),
            timeMax: easternIso(sunday, '23:59:59'),
            singleEvents: true,
            orderBy: 'startTime',
            maxResults: 250,
            pageToken,
        });
        events.push(...(res.data.items || []));
        pageToken = res.data.nextPageToken;
    } while (pageToken);
    const matched = events.filter((ev) => {
        if (ev.status === 'cancelled') return false;
        const self = (ev.attendees || []).find((a) => a.self);
        if (self && self.responseStatus === 'declined') return false;
        return TRAINING_TITLE_RE.test(String(ev.summary || ''));
    });
    return {
        count: matched.length,
        events: matched.map((ev) => ({ title: ev.summary, start: ev.start?.dateTime || ev.start?.date })),
    };
}

// ---------------------------------------------------------------------------
// Metric computation
// ---------------------------------------------------------------------------
/** Per-participant FS intervals; an open row is closed by any later-recorded exit on/after its start. */
function buildIntervals(enrollments) {
    const byRid = new Map();
    for (const e of enrollments) {
        if (!e.start) continue;
        if (!byRid.has(e.record_id)) byRid.set(e.record_id, []);
        byRid.get(e.record_id).push({ ...e });
    }
    const intervals = [];
    for (const rows of byRid.values()) {
        const exits = rows.map((r) => r.end).filter(Boolean);
        for (const r of rows) {
            if (!r.end) {
                const closing = exits.filter((x) => x >= r.start).sort()[0];
                if (closing) r.end = closing;
            }
            intervals.push(r);
        }
    }
    return intervals;
}

/** Active FS participants as of a date: started on/before startBy and not exited before notExitedBefore. */
function activeParticipants(intervals, { startBy, notExitedBefore }) {
    const byRid = new Map();
    for (const r of intervals) {
        if (r.start > startBy) continue;
        if (r.end && r.end < notExitedBefore) continue;
        const prev = byRid.get(r.record_id);
        if (!prev || r.start > prev.start) byRid.set(r.record_id, r);
    }
    return [...byRid.values()];
}

function hasTurn90CasePlan(p, supplements) {
    return supplements.casePlanFiles.some((f) => (!f.center || f.center === p.center) && nameMatches(p, f.tokens));
}

function hadTurn90CmSession(p, supplements, from, to) {
    return supplements.cmSessions.some(
        (s) => s.date >= from && s.date <= to && (s.apricotId === p.record_id || nameMatches(p, s.tokens))
    );
}

function computeWeekMetrics({ weekMonday, facts, supplements, trainingCount, today = todayEt() }) {
    const wk = weekBounds(weekMonday);
    const intervals = buildIntervals(facts.enrollments);
    const snapshotDate = wk.friday < today ? wk.friday : today;

    const enrolled = activeParticipants(intervals, { startBy: snapshotDate, notExitedBefore: snapshotDate });
    const weekActive = activeParticipants(intervals, { startBy: wk.wednesday, notExitedBefore: wk.friday });
    const cmTo = wk.friday < today ? wk.friday : today;

    const perCenter = {};
    for (const center of CENTERS) {
        const enrolledHere = enrolled.filter((p) => p.center === center);
        const week9 = enrolledHere.filter((p) => daysBetween(p.start, wk.friday) >= 56);
        const activeHere = weekActive.filter((p) => p.center === center);
        const noCm = activeHere.filter((p) => {
            if (p.half_time) return false;
            const apricot = (facts.cm_dates[p.record_id] || []).some((d) => d >= wk.monday && d <= cmTo);
            return !apricot && !hadTurn90CmSession(p, supplements, wk.monday, cmTo);
        });
        const noCasePlan = activeHere.filter((p) => {
            if (daysBetween(p.start, wk.friday) < 7) return false;
            if (facts.case_plans[p.record_id]?.exists) return false;
            return !hasTurn90CasePlan(p, supplements);
        });
        const names = (list) => list.map((p) => `${p.first} ${p.last}`.trim());
        perCenter[center] = {
            enrolled: enrolledHere.length,
            enrolledNames: names(enrolledHere),
            week9Plus: week9.length,
            week9PlusNames: names(week9),
            activeThisWeek: activeHere.length,
            noCmSession: noCm.length,
            noCmSessionNames: names(noCm),
            week2NoCasePlan: noCasePlan.length,
            week2NoCasePlanNames: names(noCasePlan),
        };
    }
    const enrolledString = CENTERS.map((c) => `${CENTER_ABBR[c]} ${perCenter[c].enrolled}`).join(' / ');
    return { weekMonday, snapshotDate, trainingCount, enrolledString, perCenter };
}

/** Rows to write per scorecard for a computed week. snapshot = true for "as-of" metrics. */
function scorecardRowValues(scorecardKey, m) {
    if (scorecardKey === 'leadership') {
        return [
            { who: 'Justin', measurable: 'pre-scheduled programs training per week', value: m.trainingCount, snapshot: false },
            { who: 'Justin', measurable: '# of participants enrolled', value: m.enrolledString, snapshot: true },
        ];
    }
    if (scorecardKey === 'centerDirector') {
        return CENTERS.map((c) => ({ who: CENTER_ABBR[c], measurable: 'week 9 or higher', value: m.perCenter[c].week9Plus, snapshot: true }));
    }
    return CENTERS.flatMap((c) => [
        { who: PROGRAM_WHO[c], measurable: 'did not have a regular case management session this week', value: m.perCenter[c].noCmSession, snapshot: false },
        { who: PROGRAM_WHO[c], measurable: 'in week 2 without a case plan', value: m.perCenter[c].week2NoCasePlan, snapshot: false },
    ]);
}

async function computeScorecardMetrics({ weeks, today = todayEt() } = {}) {
    const targets = weeks || resolveTargetWeeks({ today });
    const since = targets.map((t) => t.weekMonday).sort()[0];
    const facts = loadApricotFacts(since);
    const supplements = await loadTurn90Supplements(since);
    const warnings = [];
    if (supplements.error) warnings.push(`Turn90 DB: ${supplements.error}`);

    let cal = null;
    try {
        cal = await getJustinCalendarClient();
        if (!cal) warnings.push(`Google Calendar: no OAuth token for ${JUSTIN_EMAIL}`);
    } catch (e) {
        warnings.push(`Google Calendar: ${e.message}`);
    }

    const weeksOut = [];
    for (const t of targets) {
        let training = { count: null, events: [] };
        if (cal) {
            try {
                training = await countTrainingEvents(cal, t.weekMonday);
            } catch (e) {
                warnings.push(`Google Calendar ${t.weekMonday}: ${e.message}`);
            }
        }
        const metrics = computeWeekMetrics({ weekMonday: t.weekMonday, facts, supplements, trainingCount: training.count, today });
        weeksOut.push({ ...t, ...metrics, trainingEvents: training.events });
    }
    return {
        sources: {
            apricotXlsx: facts.xlsx,
            apricotExportedAt: facts.xlsxMtime,
            turn90CasePlanFiles: supplements.casePlanFiles.length,
            turn90CmSessions: supplements.cmSessions.length,
        },
        warnings,
        weeks: weeksOut,
    };
}

// ---------------------------------------------------------------------------
// Google Sheets sync
// ---------------------------------------------------------------------------
function getSheetsApi() {
    const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
    const key = String(process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    if (!email || !key) throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY not configured');
    const { JWT } = require('google-auth-library');
    const { sheets } = require('googleapis/build/src/apis/sheets');
    const auth = new JWT({ email, key, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    return sheets({ version: 'v4', auth });
}

function colLetter(idx) {
    let n = idx + 1;
    let s = '';
    while (n > 0) {
        const r = (n - 1) % 26;
        s = String.fromCharCode(65 + r) + s;
        n = Math.floor((n - 1) / 26);
    }
    return s;
}

function isForbidden(e) {
    return Number(e?.code || e?.response?.status || e?.status) === 403;
}

/** Parse a header cell into YYYY-MM-DD (YYYY-MM-DD, M/D/YYYY, M/D[/YY], Sheets serial). Year-less dates pick the year nearest refYmd. */
function parseHeaderDate(raw, refYmd) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const pad = (n) => String(n).padStart(2, '0');
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
    m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
    if (m) {
        if (m[3]) {
            const y = m[3].length === 2 ? `20${m[3]}` : m[3];
            return `${y}-${pad(m[1])}-${pad(m[2])}`;
        }
        const refYear = Number(refYmd.slice(0, 4));
        const options = [refYear - 1, refYear, refYear + 1].map((y) => `${y}-${pad(m[1])}-${pad(m[2])}`);
        return options.sort((a, b) => Math.abs(daysBetween(a, refYmd)) - Math.abs(daysBetween(b, refYmd)))[0];
    }
    if (/^\d{5}(\.\d+)?$/.test(s)) {
        const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86_400_000);
        return d.toISOString().slice(0, 10);
    }
    return null;
}

/** Header label for a new week column, matching the sheet's existing style (M/D vs YYYY-MM-DD). */
function headerLabelFor(weekMonday, existingHeaders) {
    const usesShort = existingHeaders.some((h) => /^\d{1,2}\/\d{1,2}$/.test(String(h).trim()));
    if (!usesShort) return weekMonday;
    const [, mm, dd] = weekMonday.split('-');
    return `${Number(mm)}/${Number(dd)}`;
}

async function ensureSheetColumns(api, spreadsheetId, tabTitle, minColumns) {
    const meta = await api.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties(sheetId,title,gridProperties.columnCount)',
    });
    const sheet = (meta.data.sheets || []).find((s) => s.properties?.title === tabTitle);
    const currentCols = sheet?.properties?.gridProperties?.columnCount || 0;
    if (!sheet || currentCols >= minColumns) return;
    const endIndex = Math.max(minColumns + 4, currentCols + 8);
    await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
            requests: [
                {
                    insertDimension: {
                        range: {
                            sheetId: sheet.properties.sheetId,
                            dimension: 'COLUMNS',
                            startIndex: currentCols,
                            endIndex,
                        },
                        inheritFromBefore: currentCols > 0,
                    },
                },
            ],
        },
    });
}

async function syncOneScorecard(api, def, weeks, { force = false, dryRun = false } = {}) {
    const result = { key: def.key, label: def.label, spreadsheetId: def.spreadsheetId, status: 'ok', writes: [], skipped: [], computedValues: [] };
    for (const w of weeks) {
        for (const row of scorecardRowValues(def.key, w)) {
            if (w.snapshotOnly && !row.snapshot) continue;
            if (row.value === null || row.value === undefined) continue;
            result.computedValues.push({ week: w.weekMonday, who: row.who, measurable: row.measurable, value: row.value });
        }
    }

    let values;
    try {
        const res = await api.spreadsheets.values.get({ spreadsheetId: def.spreadsheetId, range: `'${SHEET_TAB}'!A1:AZ20` });
        values = res.data.values || [];
    } catch (e) {
        if (isForbidden(e)) return { ...result, status: 'needs_editor_share', access: 'read', serviceAccount: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL };
        return { ...result, status: 'error', error: e.message };
    }

    const headerIdx = values.findIndex((r) => /^who$/i.test(String(r?.[0] || '').trim()));
    if (headerIdx < 0) return { ...result, status: 'error', error: 'Header row ("Who") not found' };
    const header = [...values[headerIdx]];
    const headerRowNum = headerIdx + 1;
    const goalIdx = header.findIndex((h) => /^goal$/i.test(String(h || '').trim()));
    const firstDateIdx = goalIdx >= 0 ? goalIdx + 1 : 4;

    const updates = [];
    let maxColUsed = 0;
    for (const w of weeks) {
        let col = -1;
        let lastDateCol = firstDateIdx - 1;
        for (let i = firstDateIdx; i < header.length; i++) {
            const d = parseHeaderDate(header[i], w.weekMonday);
            if (!d) continue;
            lastDateCol = i;
            if (d === w.weekMonday) col = i;
        }
        if (col < 0) {
            if (!w.createColumn) {
                result.skipped.push({ week: w.weekMonday, reason: 'no column for this week (current-week columns are only filled if they already exist)' });
                continue;
            }
            col = lastDateCol + 1;
            while (String(header[col] ?? '').trim()) col++;
            const label = headerLabelFor(w.weekMonday, header.slice(firstDateIdx));
            header[col] = label;
            updates.push({ range: `'${SHEET_TAB}'!${colLetter(col)}${headerRowNum}`, values: [[label]] });
            result.writes.push({ week: w.weekMonday, cell: `${colLetter(col)}${headerRowNum}`, value: label, kind: 'header' });
        }
        if (col > maxColUsed) maxColUsed = col;
        for (const row of scorecardRowValues(def.key, w)) {
            if (w.snapshotOnly && !row.snapshot) continue;
            if (row.value === null || row.value === undefined) {
                result.skipped.push({ week: w.weekMonday, who: row.who, measurable: row.measurable, reason: 'value unavailable' });
                continue;
            }
            const rIdx = values.findIndex(
                (r, i) =>
                    i > headerIdx &&
                    String(r?.[0] || '').trim().toLowerCase() === row.who.toLowerCase() &&
                    String(r?.[2] || '').toLowerCase().includes(row.measurable.toLowerCase())
            );
            if (rIdx < 0) {
                result.skipped.push({ week: w.weekMonday, who: row.who, measurable: row.measurable, reason: 'row not found' });
                continue;
            }
            const existing = String(values[rIdx]?.[col] ?? '').trim();
            const cell = `${colLetter(col)}${rIdx + 1}`;
            if (existing && !force) {
                result.skipped.push({ week: w.weekMonday, who: row.who, measurable: row.measurable, cell, reason: `already filled (${existing})`, computed: row.value });
                continue;
            }
            updates.push({ range: `'${SHEET_TAB}'!${cell}`, values: [[row.value]] });
            result.writes.push({ week: w.weekMonday, who: row.who, measurable: row.measurable, cell, value: row.value, previous: existing || null });
        }
    }

    if (!updates.length) return { ...result, status: 'up_to_date' };
    if (dryRun) return { ...result, status: 'dry_run' };
    try {
        await ensureSheetColumns(api, def.spreadsheetId, SHEET_TAB, maxColUsed + 1);
        await api.spreadsheets.values.batchUpdate({
            spreadsheetId: def.spreadsheetId,
            requestBody: { valueInputOption: 'USER_ENTERED', data: updates },
        });
        return { ...result, status: 'written' };
    } catch (e) {
        if (isForbidden(e)) {
            return { ...result, status: 'needs_editor_share', access: 'write', serviceAccount: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, pendingWrites: result.writes, writes: [] };
        }
        return { ...result, status: 'error', error: e.message, pendingWrites: result.writes, writes: [] };
    }
}

async function syncScorecardsToGoogleSheets(metrics, { force = false, dryRun = false } = {}) {
    let api;
    try {
        api = getSheetsApi();
    } catch (e) {
        return SCORECARDS.map((def) => ({ key: def.key, label: def.label, spreadsheetId: def.spreadsheetId, status: 'error', error: e.message }));
    }
    const out = [];
    for (const def of SCORECARDS) {
        try {
            out.push(await syncOneScorecard(api, def, metrics.weeks, { force, dryRun }));
        } catch (e) {
            out.push({ key: def.key, label: def.label, spreadsheetId: def.spreadsheetId, status: 'error', error: e.message });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Orchestration + L10 markdown
// ---------------------------------------------------------------------------
async function runScorecardAutofill({ mode = 'manual', week = null, dryRun = false, force = false } = {}) {
    const startedAt = new Date().toISOString();
    const today = todayEt();
    const weeks = resolveTargetWeeks({ week, today });
    const metrics = await computeScorecardMetrics({ weeks, today });
    const sheets = await syncScorecardsToGoogleSheets(metrics, { force, dryRun });
    const report = { mode, generatedAt: startedAt, today, dryRun, force, ...metrics, sheets };
    if (!dryRun) {
        try {
            fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
            const tmp = `${OUTPUT_PATH}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(report, null, 2));
            fs.renameSync(tmp, OUTPUT_PATH);
        } catch (e) {
            report.warnings.push(`Could not persist ${OUTPUT_PATH}: ${e.message}`);
        }
    }
    return report;
}

function sheetStatusLine(s) {
    if (s.status === 'needs_editor_share') {
        return `${s.label}: not updated — needs editor access shared with the scorecard service account (${s.access || 'write'} blocked)`;
    }
    if (s.status === 'written') return `${s.label}: ${s.writes.filter((w) => w.kind !== 'header').length} cell(s) auto-filled`;
    if (s.status === 'up_to_date') return `${s.label}: already up to date`;
    if (s.status === 'dry_run') return `${s.label}: preview only`;
    return `${s.label}: sync error (${s.error || s.status})`;
}

function formatScorecardMarkdownForL10(result, type = 'program') {
    if (!result || !Array.isArray(result.weeks) || !result.weeks.length) return '(scorecard auto-fill unavailable this run)';
    const lines = [];
    for (const w of result.weeks) {
        const label = w.role === 'current' ? `Current week (week of ${w.weekMonday}, as of ${w.snapshotDate})` : `Week of ${w.weekMonday}`;
        lines.push(`${label}:`);
        if (type === 'leadership') {
            if (!w.snapshotOnly) lines.push(`- Justin pre-scheduled programs trainings: ${w.trainingCount ?? 'needs update'} (goal 2)`);
            lines.push(`- First Shift participants enrolled: ${w.enrolledString} (goal CHS 6 / COL 6 / SPB 6)`);
            lines.push(`- Participants at Week 9 or higher: ${CENTERS.map((c) => `${CENTER_ABBR[c]} ${w.perCenter[c].week9Plus}`).join(' / ')} (goal 0 each)`);
        } else {
            for (const c of CENTERS) {
                const p = w.perCenter[c];
                const parts = [`enrolled ${p.enrolled}`, `Week 9+ ${p.week9Plus}${p.week9PlusNames.length ? ` (${p.week9PlusNames.join(', ')})` : ''}`];
                if (!w.snapshotOnly) {
                    parts.push(`no case management session this week ${p.noCmSession}${p.noCmSessionNames.length ? ` (${p.noCmSessionNames.join(', ')})` : ''}`);
                    parts.push(`Week 2+ without a case plan ${p.week2NoCasePlan}${p.week2NoCasePlanNames.length ? ` (${p.week2NoCasePlanNames.join(', ')})` : ''}`);
                }
                lines.push(`- ${c} (${PROGRAM_WHO[c]}): ${parts.join('; ')} (goal 0 for Week 9+, missed sessions, and missing case plans)`);
            }
        }
    }
    const relevant = type === 'leadership' ? ['leadership', 'centerDirector'] : ['program', 'centerDirector'];
    for (const s of result.sheets || []) if (relevant.includes(s.key)) lines.push(`- ${sheetStatusLine(s)}`);
    return lines.join('\n');
}

module.exports = {
    computeScorecardMetrics,
    syncScorecardsToGoogleSheets,
    runScorecardAutofill,
    formatScorecardMarkdownForL10,
    resolveTargetWeeks,
    parseHeaderDate,
    SCORECARDS,
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
if (require.main === module) {
    const args = process.argv.slice(2);
    const weekArg = (args.find((a) => a.startsWith('--week=')) || '').slice('--week='.length) || null;
    if (weekArg && !/^\d{4}-\d{2}-\d{2}$/.test(weekArg)) {
        console.error('--week must be YYYY-MM-DD');
        process.exit(1);
    }
    (async () => {
        const res = await runScorecardAutofill({ mode: 'cli', week: weekArg, dryRun: args.includes('--dry-run'), force: args.includes('--force') });
        console.log(JSON.stringify(res, null, 2));
        console.log('\n--- L10 (program) ---\n' + formatScorecardMarkdownForL10(res, 'program'));
        console.log('\n--- L10 (leadership) ---\n' + formatScorecardMarkdownForL10(res, 'leadership'));
    })()
        .catch((e) => {
            console.error('[Scorecard Autofill] Error:', e.message || e);
            process.exitCode = 1;
        })
        .finally(() => {
            try {
                require('./turn90-db').closeTurn90Pool();
            } catch {}
        });
}
