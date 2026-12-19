// Daily Classroom & Case Management Training Briefs (Turn90 & SYNAPSE): per-center classroom HITL,
// case management HITL, and the legacy combined brief.
// Reads REAL local feedback sources only; never fabricates dates; never shows numeric classroom scores.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { Type } = require('@google/genai');
const { callGeminiWithRetry } = require('./gemini-helper');
const { ensureDir, todayEastern, TRAINER_DAILY_BRIEFS_DIR } = require('./vault-notes');
const { supabase } = require('./supabase');
const { detectRecurringIssues, prependRecurringIssuesSection } = require('./brief-history');
const { coachingRulesPromptBlock } = require('./coaching-rules');
const { queryTurn90, isPostgresEnabled } = require('./turn90-db');

const SQLITE_DB_PATH = '/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/app_database.sqlite';
const DROPBOX_FEEDBACK_DIR = '/Users/justinevans/Library/CloudStorage/Dropbox/Classroom Feedback';
const CASE_FEEDBACK_CACHE = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/case_feedback_cache.json';
const ACTIVE_BRIEFCASE_REPORT_PATH = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/reports/Active_Briefcase_Report_Latest.md';

function readBriefcasePacingFlags() {
    try {
        if (!fs.existsSync(ACTIVE_BRIEFCASE_REPORT_PATH)) return '';
        return fs.readFileSync(ACTIVE_BRIEFCASE_REPORT_PATH, 'utf8').slice(0, 6000);
    } catch {
        return '';
    }
}
const TRAINING_FOLDER = 'Training (Turn90 & SYNAPSE)';

const MAX_FIELD_CHARS = 2500;

function clip(str, max = MAX_FIELD_CHARS) {
    const s = String(str || '').trim();
    return s.length > max ? `${s.slice(0, max)}… [truncated]` : s;
}

function sqliteJson(sql) {
    if (!fs.existsSync(SQLITE_DB_PATH)) return [];
    try {
        const py = 'import sqlite3, json, sys; conn = sqlite3.connect(sys.argv[1], timeout=5.0); conn.row_factory = sqlite3.Row; rows = [dict(r) for r in conn.execute(sys.argv[2])]; print(json.dumps(rows))';
        const out = execFileSync('python3', ['-c', py, SQLITE_DB_PATH, sql], {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            timeout: 30000,
        });
        const trimmed = (out || '').trim();
        return trimmed ? JSON.parse(trimmed) : [];
    } catch (e) {
        console.error('[Training Brief] sqlite3 query failed:', e.message.split('\n')[0]);
        return [];
    }
}

// Canonical Turn90 classroom centers (Reentry Navigation has no classroom evaluations).
const CLASSROOM_CENTERS = ['Charleston', 'Columbia', 'Spartanburg'];
const CENTER_ALIASES = {
    Charleston: ['charleston', 'chs', 'chas'],
    Columbia: ['columbia', 'col', 'cola'],
    Spartanburg: ['spartanburg', 'spb', 'sparta'],
    'Prison Program': ['prison program', 'prison', 'pp', 'incarcerated'],
};

function canonicalCenter(center) {
    const c = String(center || '').trim().toLowerCase();
    return CLASSROOM_CENTERS.find((name) => name.toLowerCase() === c || (CENTER_ALIASES[name] || []).includes(c)) || null;
}

/** True when an evaluation's free-text location belongs to the given canonical center (name or common code). */
function locationMatchesCenter(location, center) {
    const canonical = canonicalCenter(center);
    if (!canonical) return false;
    const loc = String(location || '').trim().toLowerCase();
    if (!loc) return false;
    return (CENTER_ALIASES[canonical] || []).some((alias) => {
        if (alias.length <= 4) return new RegExp(`(^|[^a-z])${alias}([^a-z]|$)`).test(loc);
        return loc.includes(alias);
    });
}

/** True when an evaluation's location belongs to the Prison Program (never surfaced as a classroom HITL item). */
function isPrisonProgramLocation(location) {
    const loc = String(location || '').trim().toLowerCase();
    if (!loc) return false;
    return CENTER_ALIASES['Prison Program'].some((alias) =>
        alias.length <= 4 ? new RegExp(`(^|[^a-z])${alias}([^a-z]|$)`).test(loc) : loc.includes(alias)
    );
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Most recent prior class day in Eastern time (YYYY-MM-DD).
 * Mon -> previous Friday (-3), Sun -> Friday (-2), Sat -> Friday (-1), Tue–Fri -> yesterday (-1).
 */
function previousClassDateEastern(now = new Date()) {
    const today = todayEastern(now);
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(now);
    const offsetDays = weekday === 'Mon' ? 3 : weekday === 'Sun' ? 2 : 1;
    const [y, m, d] = today.split('-').map(Number);
    const target = new Date(Date.UTC(y, m - 1, d - offsetDays));
    return target.toISOString().slice(0, 10);
}

function centerSlug(center) {
    return String(center || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'center';
}

async function pgJson(sql, params = []) {
    try {
        return await queryTurn90(sql, params);
    } catch (e) {
        console.error('[Training Brief] Postgres query failed:', String(e.message || e).split('\n')[0]);
        return [];
    }
}

// Postgres (first_shift) equivalents of the SQLite date expressions. Dates are stored as ISO text.
const PG_CLASS_DATE = `COALESCE(NULLIF(class_date, ''), LEFT(created_at, 10))`;
const PG_STATUS_FILTER = `(status IS NULL OR status IN ('published', 'needs_review'))`;
const pgSinceDays = (param) => `TO_CHAR(NOW() - (${param} || ' days')::interval, 'YYYY-MM-DD')`;

async function fetchClassroomEvaluations(days, { center = null, targetDate = null, limit = 12, allowFallback = true } = {}) {
    // Deliberately exclude every numeric score column — classroom scores are never shown.
    const cols = `id, location, session_title, facilitator_name, class_date, created_at, class_headcount,
        detected_session_type, summary_markdown, coaching_feedback`;
    if (isPostgresEnabled()) {
        return mapClassroomResult(await fetchClassroomRowsPg(cols, days, { center, targetDate, limit, allowFallback }));
    }
    const statusFilter = `(status IS NULL OR status IN ('published', 'needs_review'))`;
    const windowSql = `date(COALESCE(class_date, created_at)) >= date('now', '-${Number(days)} days')`;
    let rows;
    let windowLabel = `last ${days} days`;
    if (targetDate) {
        // Single-date scope: strictly this class date (and center, if set) — never fall back to older dates.
        if (!ISO_DATE_RE.test(String(targetDate))) {
            throw new Error(`[Training Brief] targetDate must be YYYY-MM-DD (got "${targetDate}")`);
        }
        rows = sqliteJson(
            `SELECT ${cols} FROM class_facilitation_evaluations
             WHERE ${statusFilter} AND date(COALESCE(class_date, created_at)) = '${targetDate}'
             ORDER BY COALESCE(class_date, created_at) DESC LIMIT 500;`
        );
        if (center) rows = rows.filter((r) => locationMatchesCenter(r.location, center));
        rows = rows.slice(0, Number(limit) || 12);
        windowLabel = center ? `${targetDate} — ${canonicalCenter(center) || center} only` : targetDate;
    } else if (center) {
        // Per-center scope: strictly this center, strictly in-window — never fall back to older/other-center data.
        rows = sqliteJson(
            `SELECT ${cols} FROM class_facilitation_evaluations
             WHERE ${statusFilter} AND ${windowSql}
             ORDER BY COALESCE(class_date, created_at) DESC LIMIT 500;`
        )
            .filter((r) => locationMatchesCenter(r.location, center))
            .slice(0, 12);
        windowLabel = `last ${days} days — ${canonicalCenter(center) || center} only`;
    } else {
        rows = sqliteJson(
            `SELECT ${cols} FROM class_facilitation_evaluations
             WHERE ${statusFilter} AND ${windowSql}
             ORDER BY COALESCE(class_date, created_at) DESC LIMIT ${Number(limit)};`
        );
        if (rows.length === 0 && allowFallback) {
            rows = sqliteJson(
                `SELECT ${cols} FROM class_facilitation_evaluations WHERE ${statusFilter}
                 ORDER BY COALESCE(class_date, created_at) DESC LIMIT 8;`
            );
            windowLabel = 'most recent 8 evaluations (none in window — actual session dates shown)';
        }
    }
    return mapClassroomResult({ windowLabel, rows });
}

async function fetchClassroomRowsPg(cols, days, { center, targetDate, limit, allowFallback }) {
    const table = 'first_shift.class_facilitation_evaluations';
    const dayCount = String(Number(days));
    let rows;
    let windowLabel = `last ${days} days`;
    if (targetDate) {
        // Single-date scope: strictly this class date (and center, if set) — never fall back to older dates.
        if (!ISO_DATE_RE.test(String(targetDate))) {
            throw new Error(`[Training Brief] targetDate must be YYYY-MM-DD (got "${targetDate}")`);
        }
        rows = await pgJson(
            `SELECT ${cols} FROM ${table}
             WHERE ${PG_STATUS_FILTER} AND ${PG_CLASS_DATE} = $1
             ORDER BY COALESCE(NULLIF(class_date, ''), created_at) DESC LIMIT 500`,
            [String(targetDate)]
        );
        if (center) rows = rows.filter((r) => locationMatchesCenter(r.location, center));
        rows = rows.slice(0, Number(limit) || 12);
        windowLabel = center ? `${targetDate} — ${canonicalCenter(center) || center} only` : targetDate;
    } else if (center) {
        // Per-center scope: strictly this center, strictly in-window — never fall back to older/other-center data.
        rows = (
            await pgJson(
                `SELECT ${cols} FROM ${table}
                 WHERE ${PG_STATUS_FILTER} AND ${PG_CLASS_DATE} >= ${pgSinceDays('$1')}
                 ORDER BY COALESCE(NULLIF(class_date, ''), created_at) DESC LIMIT 500`,
                [dayCount]
            )
        )
            .filter((r) => locationMatchesCenter(r.location, center))
            .slice(0, 12);
        windowLabel = `last ${days} days — ${canonicalCenter(center) || center} only`;
    } else {
        rows = await pgJson(
            `SELECT ${cols} FROM ${table}
             WHERE ${PG_STATUS_FILTER} AND ${PG_CLASS_DATE} >= ${pgSinceDays('$1')}
             ORDER BY COALESCE(NULLIF(class_date, ''), created_at) DESC LIMIT $2`,
            [dayCount, Number(limit) || 12]
        );
        if (rows.length === 0 && allowFallback) {
            rows = await pgJson(
                `SELECT ${cols} FROM ${table} WHERE ${PG_STATUS_FILTER}
                 ORDER BY COALESCE(NULLIF(class_date, ''), created_at) DESC LIMIT 8`
            );
            windowLabel = 'most recent 8 evaluations (none in window — actual session dates shown)';
        }
    }
    return { windowLabel, rows };
}

function mapClassroomResult({ windowLabel, rows }) {
    return {
        windowLabel,
        rows: rows.map((r) => ({
            evalId: Number.isInteger(Number(r.id)) ? Number(r.id) : null,
            sessionDate: r.class_date || (r.created_at || '').slice(0, 10) || 'unknown date',
            location: r.location,
            sessionTitle: r.session_title,
            facilitator: r.facilitator_name,
            headcount: r.class_headcount,
            sessionType: r.detected_session_type,
            summary: clip(stripScores(r.summary_markdown)),
            coachingFeedback: clip(stripScores(r.coaching_feedback)),
        })),
    };
}

async function fetchCaseManagementEvaluations(days, { limit = 10, allowFallback = true } = {}) {
    const cols = `id, location, session_title, cm_name, session_type, created_at, summary_markdown, feedback,
        next_session_recommendations, referrals_detected, apricot_notes`;
    const pg = isPostgresEnabled();
    let rows = pg
        ? await pgJson(
              `SELECT ${cols} FROM first_shift.case_management_evaluations
               WHERE LEFT(created_at, 10) >= ${pgSinceDays('$1')}
               ORDER BY created_at DESC LIMIT $2`,
              [String(Number(days)), Number(limit) || 10]
          )
        : sqliteJson(
              `SELECT ${cols} FROM case_management_evaluations
         WHERE date(created_at) >= date('now', '-${Number(days)} days')
         ORDER BY created_at DESC LIMIT ${Number(limit)};`
          );
    let windowLabel = `last ${days} days`;
    if (rows.length === 0 && allowFallback) {
        rows = pg
            ? await pgJson(`SELECT ${cols} FROM first_shift.case_management_evaluations ORDER BY created_at DESC LIMIT 5`)
            : sqliteJson(`SELECT ${cols} FROM case_management_evaluations ORDER BY created_at DESC LIMIT 5;`);
        windowLabel = 'most recent 5 evaluations (none in window — actual session dates shown)';
    }
    return {
        windowLabel,
        rows: rows.map((r) => ({
            evalId: Number.isInteger(Number(r.id)) ? Number(r.id) : null,
            sessionDate: (r.created_at || '').slice(0, 10) || 'unknown date',
            location: r.location,
            sessionTitle: r.session_title,
            caseManager: r.cm_name,
            sessionType: r.session_type,
            summary: clip(stripScores(r.summary_markdown)),
            feedback: clip(stripScores(r.feedback)),
            nextSessionRecommendations: clip(r.next_session_recommendations, 1200),
            referralsDetected: clip(r.referrals_detected, 600),
            apricotNotes: clip(r.apricot_notes, 1200),
        })),
    };
}

/** Remove numeric score lines (e.g. "Total Score: 87/100", "Score: 4.5") so no scores reach the model. */
function stripScores(text) {
    return String(text || '')
        .split('\n')
        .filter((line) => !/\bscore\b[^\n]*\d/i.test(line) && !/\b\d{1,3}\s*\/\s*100\b/.test(line))
        .join('\n')
        .replace(/\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5)\b/g, '')
        .trim();
}

function readDocxText(filePath) {
    const py = [
        'import sys, zipfile, xml.etree.ElementTree as ET',
        "W='{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'",
        'z=zipfile.ZipFile(sys.argv[1])',
        "root=ET.fromstring(z.read('word/document.xml'))",
        'out=[]',
        "for p in root.iter(W+'p'):",
        "    t=''.join((n.text or '') for n in p.iter(W+'t'))",
        '    if t.strip(): out.append(t)',
        "sys.stdout.write('\\n'.join(out))",
    ].join('\n');
    try {
        return execFileSync('python3', ['-I', '-c', py, filePath], { encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e) {
        console.error(`[Training Brief] Failed reading ${path.basename(filePath)}:`, e.message.split('\n')[0]);
        return '';
    }
}

function fetchDropboxClassroomFeedback(limit = 4) {
    // Disabled by default in background PM2 daemon because macOS CloudStorage/FileProvider can block headless stat/open syscalls.
    if (process.env.INCLUDE_DROPBOX_FEEDBACK !== '1') return [];
    try {
        if (!fs.existsSync(DROPBOX_FEEDBACK_DIR)) return [];
        const files = fs
            .readdirSync(DROPBOX_FEEDBACK_DIR)
            .filter((f) => f.toLowerCase().endsWith('.docx') && !f.startsWith('~$'))
            .map((f) => {
                const full = path.join(DROPBOX_FEEDBACK_DIR, f);
                const st = fs.statSync(full);
                return { name: f, full, mtime: st.mtimeMs, blocks: st.blocks, size: st.size };
            })
            // Skip macOS FileProvider `dataless` cloud-evicted files (blocks === 0 && size > 0) so we never block on Dropbox hydration
            .filter((f) => f.size > 0 && f.blocks > 0)
            .sort((a, b) => b.mtime - a.mtime)
            .slice(0, limit);
        return files
            .map((f) => ({ file: f.name, text: clip(stripScores(readDocxText(f.full)), 4000) }))
            .filter((f) => f.text);
    } catch (e) {
        console.error('[Training Brief] Dropbox feedback read failed:', e.message);
        return [];
    }
}

function fetchActiveRecordIdsFromBriefcaseReport() {
    try {
        if (!fs.existsSync(ACTIVE_BRIEFCASE_REPORT_PATH)) return null;
        const md = fs.readFileSync(ACTIVE_BRIEFCASE_REPORT_PATH, 'utf8');
        const ids = new Set();
        const re = /^\|\s*(\d{4,7})\s*\|/gm;
        let m;
        while ((m = re.exec(md)) !== null) ids.add(m[1]);
        return ids.size > 0 ? ids : null;
    } catch {
        return null;
    }
}

function fetchCaseFeedbackCache(limit = 15) {
    try {
        if (!fs.existsSync(CASE_FEEDBACK_CACHE)) return [];
        const data = JSON.parse(fs.readFileSync(CASE_FEEDBACK_CACHE, 'utf8'));
        const activeIds = fetchActiveRecordIdsFromBriefcaseReport();
        let entries = Array.isArray(data) ? data.map((v, i) => [String(i), v]) : Object.entries(data || {});
        if (activeIds) {
            entries = entries.filter(([k]) => {
                const rid = String(k || '').split(':')[0];
                return !/^\d{4,7}$/.test(rid) || activeIds.has(rid);
            });
        }
        // Prefer entries mentioning the most recent note dates
        const dated = entries.map(([k, v]) => {
            const text = typeof v === 'string' ? v : JSON.stringify(v);
            const m = text.match(/(\d{4}-\d{2}-\d{2})/);
            return { key: k, text: clip(text, 700), date: m ? m[1] : '' };
        });
        dated.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        return dated.slice(0, limit).map(({ text, date }) => ({ noteDate: date || 'undated', text }));
    } catch (e) {
        console.error('[Training Brief] case_feedback_cache read failed:', e.message);
        return [];
    }
}

function parseJsonLoose(text) {
    let cleaned = String(text || '').trim();
    const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) cleaned = fence[1].trim();
    try {
        return JSON.parse(cleaned);
    } catch (e) {
        const a = cleaned.indexOf('{');
        const b = cleaned.lastIndexOf('}');
        if (a !== -1 && b > a) {
            try { return JSON.parse(cleaned.slice(a, b + 1)); } catch (e2) {}
        }
    }
    return null;
}

/** Strip a single outer ```markdown / ```md / ``` fence wrapping the whole document. */
function stripOuterMarkdownFence(text) {
    const s = String(text || '').trim();
    const m = s.match(/^```(?:markdown|md)?[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/i);
    return m ? m[1].trim() : s;
}

function tryParseObject(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    try {
        const v = JSON.parse(s);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch (e) {
        // fall through to loose parse
    }
    const v = parseJsonLoose(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function looksLikeJsonWrapper(text) {
    const s = String(text || '').trim();
    return /^```json/i.test(s) || s.startsWith('{') || /"briefMarkdown"\s*:/.test(s);
}

/**
 * Resiliently extract { briefMarkdown, proposedSlackCheckins } from a Gemini response.
 * Never lets a raw ```json / { "briefMarkdown": ... } wrapper leak through as briefMarkdown.
 */
function extractTrainingBriefPayload(rawText, _depth = 0) {
    let cleaned = String(rawText || '').trim();
    const outerFence = cleaned.match(/^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/i);
    if (outerFence) cleaned = outerFence[1].trim();

    let parsed = tryParseObject(cleaned);
    if (!parsed) {
        const repaired = cleaned.replace(/"\s*\],\s*"proposedSlackCheckins"/g, '",\n"proposedSlackCheckins"');
        if (repaired !== cleaned) parsed = tryParseObject(repaired);
    }

    let briefMarkdown = '';
    let proposedSlackCheckins = [];

    if (parsed) {
        briefMarkdown = typeof parsed.briefMarkdown === 'string' ? parsed.briefMarkdown : '';
        proposedSlackCheckins = parsed.proposedSlackCheckins;
    } else {
        const mdMatch = cleaned.match(/"briefMarkdown"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (mdMatch) {
            try {
                briefMarkdown = JSON.parse(`"${mdMatch[1]}"`);
            } catch (e) {
                briefMarkdown = '';
            }
        }
        const checkinsMatch = cleaned.match(/"proposedSlackCheckins"\s*:\s*(\[[\s\S]*?\])/);
        if (checkinsMatch) {
            try {
                proposedSlackCheckins = JSON.parse(checkinsMatch[1]);
            } catch (e) {
                proposedSlackCheckins = [];
            }
        }
        // Plain Markdown response (no JSON wrapper at all) is acceptable as-is.
        if (!briefMarkdown && !looksLikeJsonWrapper(cleaned)) briefMarkdown = cleaned;
    }

    briefMarkdown = stripOuterMarkdownFence(briefMarkdown);
    // Handle a doubly-wrapped payload (briefMarkdown itself containing the JSON wrapper).
    if (looksLikeJsonWrapper(briefMarkdown) && /"briefMarkdown"\s*:/.test(briefMarkdown)) {
        const inner = _depth < 2 ? extractTrainingBriefPayload(briefMarkdown, _depth + 1) : { briefMarkdown: '' };
        briefMarkdown = inner.briefMarkdown;
        if (!Array.isArray(proposedSlackCheckins) || proposedSlackCheckins.length === 0) {
            proposedSlackCheckins = inner.proposedSlackCheckins || [];
        }
    }

    return {
        briefMarkdown: String(briefMarkdown || '').trim(),
        proposedSlackCheckins: Array.isArray(proposedSlackCheckins) ? proposedSlackCheckins : [],
    };
}

/** Final guard: remove any numeric score that slipped into classroom content. */
function scrubClassroomScores(markdown) {
    return String(markdown || '')
        .replace(/\b\d{1,3}(?:\.\d+)?\s*\/\s*(?:100|10|5)\b/g, '')
        .replace(/\b(?:total |overall |facilitation )?score(?:d)?\s*(?:of|:)?\s*\d{1,3}(?:\.\d+)?%?/gi, '')
        .replace(/[ \t]{2,}/g, ' ');
}

const TRAINING_RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        briefMarkdown: { type: Type.STRING },
        proposedSlackCheckins: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    recipientName: { type: Type.STRING },
                    messageText: { type: Type.STRING },
                },
                required: ['recipientName', 'messageText'],
            },
        },
    },
    required: ['briefMarkdown', 'proposedSlackCheckins'],
};

const BASE_GROUNDING_RULES = `GROUNDING RULES (non-negotiable):
- Use ONLY the source data below. Never invent sessions, people, quotes, or dates. When citing a session, use its actual sessionDate/location/facilitator.
- NEVER include numeric scores, percentages, ratings or rankings for classroom facilitation. Describe quality qualitatively only.
- Be specific and practical; reference what actually happened.
- PLAIN INFORMATION ONLY: Never output code blocks, backticks, JSON, database/table names, eval IDs, or file paths. Write in clear everyday English. This applies to the written brief and check-in text itself; the required structured response format is still used. Keep verbatim quotes with their [MM:SS] timestamps exactly as they appear in the source.`;

/** 2026-12-17 supervisor calibration for classroom facilitation coaching (talk-time, MI probes, skill-step coaching). */
const FACILITATION_CALIBRATION_RULES = `
CLASSROOM FACILITATION CALIBRATION (non-negotiable):
- 50/50 NON-VIDEO TALK-TIME: The talk-time target is 50% Facilitator / 50% Participants measured ONLY on live human speech. NEVER count curriculum video audio (e.g., Amy's instructional videos) as facilitator talk-time. Facilitators are required to read scripted workbook passages and scenarios aloud — NEVER call scripted delivery "monologuing", "lecturing" or "talking too much". Only flag talk-time when non-video facilitator speech clearly exceeds ~55%, and then coach toward short reflective listening statements.
- MI PROBES & CLARIFYING QUESTIONS ARE ALLOWED: Probing characterizations or clarifying questions that test a point and invite the participant or group to clarify or push back (e.g., characterizing a case-study character's reaction and asking "right?", or a neutral question about details) are valid Motivational Interviewing probes and pivots back to the group. NEVER flag them as "debating", "correcting participant comments" or "failing to pivot". Only coach question phrasing when a real-life probe was harsh or accusatory instead of open and neutral.
- SKILL-STEP COACHING IS ALLOWED: Facilitators SHOULD directly coach and correct how participants follow the concrete steps of a CBT skill, thinking report or worksheet. NEVER flag skill-step procedural corrections as "debating", "overdirecting" or "rigid correction". (Do still affirm a participant's recall of another positive CBT tool, like Stop & Think, before redirecting to today's target skill.)`;

/** Grounding rules + calibration + Justin's saved supervisor coaching rules (re-read on every brief so new rules apply immediately). */
function groundingRules() {
    return `${BASE_GROUNDING_RULES}${FACILITATION_CALIBRATION_RULES}${coachingRulesPromptBlock()}`;
}

const CHECKIN_INSTRUCTIONS = `Also propose 1-3 OPTIONAL Slack coaching check-ins to specific staff mentioned in the data, written in Justin's supportive, direct voice (first person, short, specific, no exclamation points, no scores).

Return ONLY JSON:
{
  "briefMarkdown": "...",
  "proposedSlackCheckins": [{ "recipientName": "First name", "messageText": "..." }]
}`;

const CLASSROOM_SECTIONS = `## Classroom Facilitation Trends
### What Went Well
### Do's & Don'ts
### SYNAPSE Practices
### Pro-Social Modeling vs. Role-Play
### Talk-Time
### How to Improve`;

const CM_SECTIONS = `## Case Management & Briefcase Trends
### 6-Part Session Template
(how well sessions followed the 6-part CM session template; gaps)
### 9 Waitlist Items (Briefcase)
(which of the 9 Briefcase/Apricot waitlist items are being missed or done well)`;

const AM_PM_ROLEPLAY_RULE =
    "ROLE-PLAY DISCERNMENT RULE (AM & PM): Many Turn90 classroom sessions — both Morning (Q1 CBT Core) and Afternoon (Q3 Workplace Success) — do NOT include role-plays. NEVER write 'Roleplays did not happen' or criticize missing/skipped role-plays for ANY session, Morning or Afternoon, unless the source evaluation's coaching feedback or summary explicitly flags that the lesson scheduled a behavioral role-play and the facilitator skipped it.";

/** True when a line complains that role-plays did not happen / were skipped / missing / compressed. */
function isMissingRoleplayComplaint(line) {
    const lower = String(line || '').toLowerCase();
    if (!/role[\s-]?plays?|behavioral practice/.test(lower)) return false;
    return /\b(?:did\s*n[o']t|didn't|never|no)\b[^.]{0,40}\b(?:happen|occur|conduct|run|do|complete|include|practice)|\b(?:skip(?:ped|ping)?|miss(?:ed|ing)|absent|compress(?:ed)?|lack(?:ed|ing)?|omit(?:ted)?|not\s+(?:observed|conducted|completed|included|done|held|practiced))\b|\bwithout\b/.test(lower);
}

/**
 * True when source evaluation text (coachingFeedback / summary) explicitly flags a SCHEDULED role-play that was skipped
 * (e.g. "the lesson scheduled a role-play but the facilitator skipped it"). Generic "no role-plays" remarks do not count.
 */
function sourceFlagsSkippedScheduledRoleplay(sourceText) {
    const chunks = String(sourceText || '')
        .split(/\n|(?<=[.!?])\s+/)
        .map((c) => c.trim())
        .filter(Boolean);
    return chunks.some(
        (c) =>
            isMissingRoleplayComplaint(c) &&
            /\b(?:scheduled|planned|announced|assigned|expected|called\s+for|required|was\s+supposed\s+to|ran\s+out\s+of\s+time)\b/i.test(c) &&
            !/\b(?:not|no|never)\s+(?:been\s+)?(?:scheduled|planned|expected|assigned|required)\b|\bunscheduled\b/i.test(c)
    );
}

/**
 * Deterministic post-filter: remove any bullet under a "Don'ts" / "How to Improve" heading that complains role-plays did
 * not happen / were skipped / were missing — for AM AND PM sessions — unless the source evaluation's coachingFeedback /
 * summary (sourceText) explicitly flagged a skipped scheduled role-play.
 */
function stripUnscheduledRoleplayDonts(markdown, { sourceText = '' } = {}) {
    const text = String(markdown || '');
    if (!text || sourceFlagsSkippedScheduledRoleplay(sourceText)) return text;
    const lines = text.split('\n');
    const out = [];
    let inDonts = false;
    let dontsHeaderIdx = -1;
    let keptInSection = 0;
    let removedInSection = 0;
    const isHeading = (l) => /^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*:?\s*$/.test(l);
    const closeSection = () => {
        if (inDonts && removedInSection > 0 && keptInSection === 0 && dontsHeaderIdx >= 0) {
            out.splice(dontsHeaderIdx + 1, 0, '- No major flags today.');
        }
        inDonts = false;
        dontsHeaderIdx = -1;
        keptInSection = 0;
        removedInSection = 0;
    };
    const isImproveHeading = (l) => /don[’']ts|how\s+to\s+improve|needs\s+work/i.test(l);
    for (const line of lines) {
        if (isHeading(line) || (isImproveHeading(line) && /^\s*(?:#|\*\*)/.test(line))) {
            closeSection();
            if (isImproveHeading(line)) {
                inDonts = true;
                dontsHeaderIdx = out.length;
            }
            out.push(line);
            continue;
        }
        if (inDonts && /^\s*[-*•]\s+/.test(line)) {
            if (isMissingRoleplayComplaint(line)) {
                removedInSection += 1;
                continue;
            }
            keptInSection += 1;
        }
        out.push(line);
    }
    closeSection();
    return out.join('\n');
}

function buildTrainingPrompt({ scope, center, dateStr, classroom, caseMgmt, dropbox, caseCache, newOnly = false, targetDate = null, shiftCoverage = null }) {
    if (scope === 'classroom_center') {
        const classDate = targetDate || dateStr;
        const coverage = shiftCoverage || { facilitators: [], amCount: 0, pmCount: 0 };
        const facilitatorLine = coverage.facilitators.join(', ') || 'Unknown';
        const missingLine = `No valid recording uploaded for ${classDate}.`;
        const amLine = coverage.amCount > 0 ? '(1 plain-English sentence summarizing the Morning class)' : missingLine;
        const pmLine = coverage.pmCount > 0 ? '(1 plain-English sentence summarizing the Afternoon class)' : missingLine;
        return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's Classroom Feedback report for the ${center} center for classes held on ${classDate}.
Scope this report STRICTLY to ${center} classroom facilitation on ${classDate}. Never discuss older dates, other centers or case management.

${groundingRules()}
- Classroom facilitation is qualitative only: zero numeric scores, ratings, percentages or rankings.
- Zero example leakage: never cite examples, names or dialogue from manuals, skills or reference documents — only from the evaluations below.
- "briefMarkdown" is clean prose Markdown only: zero code blocks, zero JSON.
- OVERRIDE ON QUOTES FOR THIS BRIEF: Do NOT include verbatim transcript quotes, [MM:SS] timestamps, dialogue excerpts, or specific examples in this brief. Justin will ask for examples via Q&A if he needs them.

FORMAT "briefMarkdown" EXACTLY with this structure (keep the first four lines verbatim except the parenthetical placeholders):
# Classroom Feedback — ${center} (${classDate})
- **Facilitator(s):** ${facilitatorLine}
- **Morning (AM):** ${amLine}
- **Afternoon (PM):** ${pmLine}

## What Went Well
- (max 2–3 short plain-English bullets, 1 line each)

## How to Improve
- (max 1–2 short plain-English bullets, 1 line each — or exactly "- No major flags today." if clean)

Use ONLY the header lines and the two sections above — no Overview, no Quick Coaching Focus, no other sections.

STYLE RULES FOR WHAT WENT WELL / HOW TO IMPROVE:
- Write each bullet as a single short, plain statement (roughly 4–12 words) naming what happened directly — e.g., "Used reflective statements after participant shares", "Facilitator used confusing questions", "Facilitator did not pivot to group".
- Do NOT include quotes, [MM:SS] timestamps, multi-sentence explanations, or specific dialogue examples.
- Ground every bullet strictly in the evaluations below: evaluate Neutrality / Group Pivot, Script Adherence, SYNAPSE Core Practices, Pro-Social Modeling (Classroom Facilitation vs. Role-Play), and Facilitator Talk-Time when evidenced; never invent issues.
- ${AM_PM_ROLEPLAY_RULE}
- Sessions uploaded for ${classDate}: Morning (AM) ${coverage.amCount > 0 ? 'PRESENT' : 'NOT uploaded'}; Afternoon (PM) ${coverage.pmCount > 0 ? 'PRESENT' : 'NOT uploaded'}.

${CHECKIN_INSTRUCTIONS.replace('specific staff mentioned in the data', `${center} facilitators mentioned in the data`)}

${center.toUpperCase()} CLASSROOM FACILITATION EVALUATIONS (${classroom.windowLabel}):
${JSON.stringify(classroom.rows.map((r) => ({ ...r, shift: r.sessionCount > 1 ? 'AM & PM' : detectShiftLabel(r.sessionTitle) || 'unknown' })))}
`;
    }
    if (scope === 'case_management') {
        return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's Daily Case Management HITL Brief for ${dateStr}.
Scope this brief STRICTLY to case management (Briefcase/Apricot). Do not discuss classroom facilitation.

${groundingRules()}

FORMAT "briefMarkdown" EXACTLY with these sections:
# Case Management HITL Brief — ${dateStr}
_Sources: ${caseMgmt.windowLabel} (${caseMgmt.rows.length} CM evaluations, ${caseCache.length} case feedback cache entries)_
## Case Management Focus Today
(1 focus, 2-3 sentences, tied to evidence)
${CM_SECTIONS}
## Suggested Micro-Drills for Case Managers
(2-4 numbered 5-10 minute drills)

${CHECKIN_INSTRUCTIONS.replace('specific staff mentioned in the data', 'case managers mentioned in the data')}

CASE MANAGEMENT EVALUATIONS (${caseMgmt.windowLabel}):
${JSON.stringify(caseMgmt.rows)}

CASE FEEDBACK CACHE (Apricot/Briefcase notes, newest ${caseCache.length}):
${JSON.stringify(caseCache)}

ACTIVE BRIEFCASE PACING REPORT (explicitly flag active First Shift participants NOT on pace to finish Briefcase by Week 4, AND active First Shift participants in Week 5+ who have 100% completed Briefcase):
${readBriefcasePacingFlags() || '(not available)'}
`;
    }
    return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's consolidated Daily Training & CM HITL Brief for ${dateStr}.
Turn90 runs 5 centers: Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program. Classroom sessions below cover Charleston, Columbia and Spartanburg${newOnly ? ', and include ONLY sessions recorded since the last brief' : ''}.

${groundingRules()}

KEEP IT CONCISE: every session already has its own structured HITL review card (full summary + coaching feedback) shown next to this brief.
Do NOT repeat per-session summaries or long walls of text — synthesize across sessions only.

${AM_PM_ROLEPLAY_RULE}

FORMAT "briefMarkdown" EXACTLY with these sections:
# Daily Training & CM HITL Brief — ${dateStr}
_Sources: (one line listing what data window was used, e.g. "${classroom.windowLabel}" for classroom, "${caseMgmt.windowLabel}" for case management)_
## 30-Second Executive Summary
(3-5 short bullets MAX, one line each: the cross-center patterns, wins, and risks Justin must know — name the facilitator/case manager, center and sessionDate for each)
## Suggested Micro-Drills
(2-3 numbered 5-10 minute drills, one line each)

${CHECKIN_INSTRUCTIONS.replace('specific staff mentioned in the data', 'specific staff mentioned in the data (facilitators or case managers)')}

CLASSROOM FACILITATION EVALUATIONS (${classroom.windowLabel}):
${JSON.stringify(classroom.rows)}

CASE MANAGEMENT EVALUATIONS (${caseMgmt.windowLabel}):
${JSON.stringify(caseMgmt.rows)}

DROPBOX CLASSROOM FEEDBACK DOCS (newest ${dropbox.length}):
${JSON.stringify(dropbox)}

CASE FEEDBACK CACHE (Apricot/Briefcase notes, newest ${caseCache.length}):
${JSON.stringify(caseCache)}

ACTIVE BRIEFCASE PACING REPORT (explicitly flag active First Shift participants NOT on pace to finish Briefcase by Week 4, AND active First Shift participants in Week 5+ who have 100% completed Briefcase):
${readBriefcasePacingFlags() || '(not available)'}
`;
}

const HITL_ITEM_LIMIT = 15;
const PRIOR_BRIEF_SCAN_LIMIT = 30;

/**
 * Evaluation ids already surfaced as HITL items in prior training briefs (last 30 needs_approval /
 * approved / executed rows, excluding the current job). Never throws — on error returns empty sets
 * (so a Supabase hiccup re-briefs sessions rather than silently dropping new ones).
 */
async function fetchPreviouslyBriefedEvalIds(supabaseClient, currentJobId) {
    const classroomEvalIds = new Set();
    const cmEvalIds = new Set();
    if (!supabaseClient) return { classroomEvalIds, cmEvalIds };
    try {
        let query = supabaseClient
            .from('agent_jobs')
            .select('id, output_payload')
            .eq('job_type', 'training_brief')
            .in('status', ['needs_approval', 'approved', 'executed'])
            .order('created_at', { ascending: false })
            .limit(PRIOR_BRIEF_SCAN_LIMIT);
        if (currentJobId) query = query.neq('id', currentJobId);
        const { data, error } = await query;
        if (error) {
            console.error('[Training Brief] Could not load previously briefed eval ids:', error.message);
            return { classroomEvalIds, cmEvalIds };
        }
        for (const row of data || []) {
            const payload = row.output_payload || {};
            // Full-day combined classroom cards carry every underlying AM/PM row id in evalIds.
            const collect = (items, target) => {
                for (const item of Array.isArray(items) ? items : []) {
                    const id = Number(item?.evalId);
                    if (Number.isInteger(id)) target.add(id);
                    for (const extra of Array.isArray(item?.evalIds) ? item.evalIds : []) {
                        const n = Number(extra);
                        if (Number.isInteger(n)) target.add(n);
                    }
                }
            };
            collect(payload.classroomHitlItems, classroomEvalIds);
            collect(payload.cmHitlItems, cmEvalIds);
        }
    } catch (e) {
        console.error('[Training Brief] fetchPreviouslyBriefedEvalIds failed:', e.message);
    }
    return { classroomEvalIds, cmEvalIds };
}

// ---------------------------------------------------------------------------
// Full-day classroom cards: one HITL item per facilitator per center per day
// ---------------------------------------------------------------------------

/** 'AM' / 'PM' / '' from a session title like "Columbia Morning (AM) - 2026-11-30 - Module 5: Low Frustration". */
function detectShiftLabel(sessionTitle) {
    const title = String(sessionTitle || '');
    if (/\bmorning\b|\(am\)/i.test(title)) return 'AM';
    if (/\bafternoon\b|\(pm\)/i.test(title)) return 'PM';
    return '';
}

/** "Module 5: Low Frustration" from "Center Morning (AM) - 2026-11-30 - Module 5: Low Frustration"; '' if absent. */
function extractModuleLabel(sessionTitle) {
    const m = String(sessionTitle || '').match(/\bModule\s+\d+\b.*$/i);
    return m ? m[0].trim() : '';
}

const TIMESTAMP_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\](?!\s*\((?:AM|PM)\))/g;

/** Tag every untagged [MM:SS] with its shift label, e.g. "[08:21]" -> "[08:21] (AM)". */
function tagTimestamps(text, label) {
    if (!label) return String(text || '');
    return String(text || '').replace(TIMESTAMP_RE, `[$1] (${label})`);
}

/** Every [MM:SS] (optionally followed by a shift tag) in the model output must exist in that shift's source text. */
function timestampsGrounded(text, sessions) {
    const re = /\[(\d{1,2}:\d{2}(?::\d{2})?)\](?:\s*\(([^)]+)\))?/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
        const ts = `[${m[1]}]`;
        const tag = (m[2] || '').trim();
        const pool = sessions.filter((sess) => !tag || sess.label === tag);
        const searchIn = pool.length ? pool : sessions;
        if (!searchIn.some((sess) => `${sess.summary}\n${sess.coachingFeedback}`.includes(ts))) return false;
    }
    return true;
}

function deterministicFullDayFeedback(sessions) {
    const heading = (sess) =>
        sess.shift === 'AM' ? '**Morning (AM):**' : sess.shift === 'PM' ? '**Afternoon (PM):**' : `**${sess.sessionTitle || sess.label}:**`;
    const summary = sessions
        .filter((sess) => sess.summary.trim())
        .map((sess) => `${heading(sess)} ${tagTimestamps(sess.summary.trim(), sess.label)}`)
        .join('\n\n');
    const coachingFeedback = sessions
        .filter((sess) => sess.coachingFeedback.trim())
        .map((sess) => `${heading(sess)}\n\n${tagTimestamps(sess.coachingFeedback.trim(), sess.label)}`)
        .join('\n\n');
    return {
        summary: scrubClassroomScores(stripScores(summary)),
        coachingFeedback: scrubClassroomScores(stripScores(coachingFeedback)),
    };
}

const FULL_DAY_RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        summary: { type: Type.STRING },
        coachingFeedback: { type: Type.STRING },
    },
    required: ['summary', 'coachingFeedback'],
};

async function synthesizeFullDayFeedback(sorted) {
    const sessions = sorted.map((r, idx) => {
        const shift = detectShiftLabel(r.sessionTitle);
        return {
            shift,
            label: shift || `Session ${idx + 1}`,
            sessionTitle: String(r.sessionTitle || ''),
            summary: stripScores(r.summary || ''),
            coachingFeedback: stripScores(r.coachingFeedback || ''),
        };
    });
    const labels = Array.from(new Set(sessions.map((sess) => sess.label)));
    const hasAm = sessions.some((s) => s.shift === 'AM');
    const hasPm = sessions.some((s) => s.shift === 'PM');
    const isMulti = sessions.length > 1;
    // Source evaluation text — the only thing that can justify a skipped-role-play critique.
    const roleplaySourceText = sessions.map((sess) => `${sess.summary}\n${sess.coachingFeedback}`).join('\n');
    const taskLead = isMulti
        ? 'Combine all classes taught by this facilitator on this date into ONE unified full-day coaching overview.'
        : 'Summarize this class evaluation into ONE concise coaching overview.';
    const shiftNote = isMulti ? ` and any differences between ${labels.join(' and ')}` : '';
    const prompt = `You are the Turn90 & SYNAPSE training lead. ${taskLead}

${groundingRules()}
- Zero example leakage: never cite examples, names or dialogue from manuals, skills or reference documents — only from the session feedback below.
- Classroom facilitation is qualitative only: zero numeric scores, ratings, percentages or rankings.
- OVERRIDE ON QUOTES: Do NOT include verbatim transcript quotes, [MM:SS] timestamps, dialogue excerpts, or specific examples. Justin will use "Ask a Question" if he wants examples.
- ${AM_PM_ROLEPLAY_RULE}
- Shifts present today: Morning (AM) ${hasAm ? 'PRESENT' : 'NOT uploaded'}; Afternoon (PM) ${hasPm ? 'PRESENT' : 'NOT uploaded'}.

OUTPUT:
- "summary": 2-3 plain-English sentences giving a general overview of the evaluation (module(s), participation, and key patterns${shiftNote}).
- "coachingFeedback": clean Markdown with exactly these two bold headings:
  **Do's (What Went Well):**
  - (short, simple plain-English statements — 1 line each)

  **Don'ts (What Needs Work):**
  - (short, simple plain-English statements — 1 line each, e.g., "Facilitator used confusing questions", "Facilitator did not pivot to group")
- Keep every bullet to one short, plain statement (roughly 4-12 words). Do NOT include transcript quotes, [MM:SS] timestamps, specific examples, multi-sentence explanations, or "Try Asking This Next Time" scripts.

SOURCE SESSIONS (${sessions.length}):
${sessions
    .map(
        (sess) => `=== ${sess.label} — ${sess.sessionTitle} ===
Summary:
${sess.summary || '(none)'}

Coaching feedback:
${sess.coachingFeedback || '(none)'}`
    )
    .join('\n\n')}`;

    try {
        const response = await callGeminiWithRetry({
            model: 'gemini-3.8-flash',
            contents: prompt,
            config: {
                temperature: 0.2,
                responseMimeType: 'application/json',
                responseSchema: FULL_DAY_RESPONSE_SCHEMA,
            },
        });
        const parsed = tryParseObject(response.text || '') || {};
        const summary = scrubClassroomScores(stripScores(String(parsed.summary || ''))).trim();
        const coachingFeedback = stripUnscheduledRoleplayDonts(
            scrubClassroomScores(stripScores(String(parsed.coachingFeedback || ''))).trim(),
            { sourceText: roleplaySourceText }
        );
        if (summary && coachingFeedback && timestampsGrounded(`${summary}\n${coachingFeedback}`, sessions)) {
            return { summary, coachingFeedback };
        }
        console.warn('[Training Brief] Full-day synthesis empty or cited an ungrounded timestamp — using deterministic merge.');
    } catch (e) {
        console.error('[Training Brief] Full-day synthesis failed — using deterministic merge:', e.message);
    }
    const fallback = deterministicFullDayFeedback(sessions);
    return { ...fallback, coachingFeedback: stripUnscheduledRoleplayDonts(fallback.coachingFeedback, { sourceText: roleplaySourceText }) };
}

/**
 * Collapse classroom rows into one card per facilitator + center + session date (e.g. AM + PM → "Full Day (AM & PM)").
 * Preserves newest-first group order. Single-session groups also pass through synthesizeFullDayFeedback so they use the
 * concise overview + plain Do's & Don'ts bullet format while keeping evalIds: [evalId] and sessionCount: 1.
 */
async function combineClassroomRowsByFacilitatorDay(rows) {
    const groups = new Map();
    for (const r of rows || []) {
        if (!r) continue;
        const key = `${String(r.facilitator || '').trim().toLowerCase()}|${(
            canonicalCenter(r.location) || String(r.location || '').trim()
        ).toLowerCase()}|${r.sessionDate || 'unknown'}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }

    const shiftRank = { AM: 0, PM: 1 };
    const combined = [];
    for (const group of groups.values()) {
        if (group.length === 1) {
            const row = group[0];
            const { summary, coachingFeedback } = await synthesizeFullDayFeedback([row]);
            combined.push({
                ...row,
                summary,
                coachingFeedback,
                evalIds: row.evalId != null ? [row.evalId] : [],
                sessionCount: 1,
            });
            continue;
        }
        const sorted = [...group].sort((a, b) => {
            const ra = shiftRank[detectShiftLabel(a.sessionTitle)] ?? 2;
            const rb = shiftRank[detectShiftLabel(b.sessionTitle)] ?? 2;
            if (ra !== rb) return ra - rb;
            return (a.evalId ?? Number.MAX_SAFE_INTEGER) - (b.evalId ?? Number.MAX_SAFE_INTEGER);
        });
        const evalIds = sorted.map((r) => r.evalId).filter((id) => Number.isInteger(id));
        const evalId = evalIds[0] ?? sorted[0].evalId;
        const centerLabel = canonicalCenter(sorted[0].location) || sorted[0].location || 'Center';
        const shifts = sorted.map((r) => detectShiftLabel(r.sessionTitle)).filter(Boolean);
        const shiftPart = shifts.length >= 2 ? 'Full Day (AM & PM)' : shifts[0] || `${sorted.length} Sessions`;
        const modules = Array.from(new Set(sorted.map((r) => extractModuleLabel(r.sessionTitle)).filter(Boolean)));
        const sessionTitle = [`${centerLabel} ${shiftPart}`, sorted[0].sessionDate, modules.join(' / ')].filter(Boolean).join(' - ');
        const { summary, coachingFeedback } = await synthesizeFullDayFeedback(sorted);
        combined.push({ ...sorted[0], evalId, evalIds, sessionCount: sorted.length, sessionTitle, summary, coachingFeedback });
    }
    return combined;
}

/**
 * Generate a training brief.
 * briefScope: 'combined' (consolidated Charleston/Columbia/Spartanburg classroom + CM HITL brief),
 * 'classroom_center' (legacy: one center's classroom evals only), or 'case_management' (legacy: CM only).
 * newOnly (default true): only sessions whose evalId has not appeared in a prior brief's HITL items.
 */
async function generateDailyTrainingBrief({
    days = 7,
    briefScope = 'combined',
    center = null,
    targetDate = null,
    currentJobId = null,
    newOnly = true,
} = {}) {
    const dateStr = todayEastern();
    const scope = ['classroom_center', 'case_management'].includes(briefScope) ? briefScope : 'combined';
    const centerName = scope === 'classroom_center' ? canonicalCenter(center) || String(center || '').trim() : null;
    if (scope === 'classroom_center' && !centerName) {
        throw new Error('[Training Brief] classroom_center brief requires a center');
    }

    // Per-center reports cover exactly one previous class day (AM + PM), never older dates.
    const effectiveTargetDate = scope === 'classroom_center' ? targetDate || previousClassDateEastern() : null;

    const emptySet = { windowLabel: 'not in scope', rows: [] };
    // Per-center daily reports always include both of that day's classes, even if one shift
    // already appeared in an earlier brief.
    const filterNew = scope === 'classroom_center' ? false : newOnly !== false;
    const classroom =
        scope === 'case_management'
            ? emptySet
            : scope === 'classroom_center'
              ? await fetchClassroomEvaluations(days, { center: centerName, targetDate: effectiveTargetDate, allowFallback: false })
              : await fetchClassroomEvaluations(days, {
                    limit: filterNew ? 60 : 12,
                    // New-only briefs never fall back to stale out-of-window sessions.
                    allowFallback: !filterNew,
                });
    const caseMgmt =
        scope === 'classroom_center'
            ? emptySet
            : await fetchCaseManagementEvaluations(days, { limit: filterNew ? 40 : 10, allowFallback: !filterNew });

    // Prison Program sessions are never classroom HITL items.
    classroom.rows = classroom.rows.filter((r) => !isPrisonProgramLocation(r.location));

    if (filterNew) {
        const { classroomEvalIds, cmEvalIds } = await fetchPreviouslyBriefedEvalIds(supabase, currentJobId);
        classroom.rows = classroom.rows.filter((r) => r.evalId == null || !classroomEvalIds.has(r.evalId)).slice(0, HITL_ITEM_LIMIT);
        caseMgmt.rows = caseMgmt.rows.filter((r) => r.evalId == null || !cmEvalIds.has(r.evalId)).slice(0, HITL_ITEM_LIMIT);
        if (scope !== 'case_management') classroom.windowLabel = `${classroom.windowLabel} — new since last brief`;
        if (scope !== 'classroom_center') caseMgmt.windowLabel = `${caseMgmt.windowLabel} — new since last brief`;
    }
    // Shift coverage from the raw (uncombined) rows — captured before AM/PM merge.
    const shiftCoverage = {
        amCount: classroom.rows.filter((r) => /\bmorning\b|\(am\)/i.test(r.sessionTitle || '')).length,
        pmCount: classroom.rows.filter((r) => /\bafternoon\b|\(pm\)/i.test(r.sessionTitle || '')).length,
        facilitators: Array.from(new Set(classroom.rows.map((r) => r.facilitator).filter(Boolean))),
    };
    // One card per facilitator per center per day (AM + PM classes merged into a single full-day evaluation).
    const rawClassroomCount = classroom.rows.length;
    // Raw per-session summary + coachingFeedback (pre-merge): a skipped-role-play critique must be grounded here.
    const rawRoleplaySourceText = classroom.rows.map((r) => `${r.summary || ''}\n${r.coachingFeedback || ''}`).join('\n');
    if (scope !== 'case_management' && classroom.rows.length > 0) {
        classroom.rows = await combineClassroomRowsByFacilitatorDay(classroom.rows);
    }
    const dropbox = scope === 'combined' ? fetchDropboxClassroomFeedback(4) : [];
    const caseCache = scope === 'classroom_center' ? [] : fetchCaseFeedbackCache(15);

    const sourceCounts = {
        classroomEvaluations: classroom.rows.length,
        classroomRawSessions: rawClassroomCount,
        caseManagementEvaluations: caseMgmt.rows.length,
        dropboxFeedbackDocs: dropbox.length,
        caseFeedbackCacheEntries: caseCache.length,
    };
    console.log(`[Training Brief] (${scope}${centerName ? `: ${centerName}` : ''}${filterNew ? ', new only' : ''}) Sources:`, JSON.stringify(sourceCounts));

    // Quiet day: nothing new recorded since the last brief → archive without an inbox card.
    if (filterNew && classroom.rows.length === 0 && caseMgmt.rows.length === 0) {
        console.log('[Training Brief] No new classroom or CM sessions since the last brief.');
        return {
            noNewSessions: true,
            output_markdown: `# Daily Training & CM HITL Brief — ${dateStr}\n\nNo new classroom or case management sessions recorded since the last brief.`,
            output_payload: {
                briefDate: dateStr,
                briefScope: scope,
                sourceCounts,
                classroomHitlItems: [],
                cmHitlItems: [],
                proposedSlackCheckins: [],
                recurringIssues: [],
            },
        };
    }

    let briefMarkdown = '';
    let proposedSlackCheckins = [];
    const totalSources = Object.values(sourceCounts).reduce((a, b) => a + b, 0);

    if (scope === 'classroom_center' && classroom.rows.length === 0) {
        // No recordings for that class day: clean 3-line report, zero Gemini call (still surfaced every morning).
        briefMarkdown = [
            `# Classroom Feedback — ${centerName} (${effectiveTargetDate})`,
            `- **Morning (AM):** No valid recording uploaded for ${effectiveTargetDate}.`,
            `- **Afternoon (PM):** No valid recording uploaded for ${effectiveTargetDate}.`,
        ].join('\n');
    } else if (scope === 'case_management' && totalSources === 0) {
        briefMarkdown = `# Case Management HITL Brief — ${dateStr}\n\nNo new case management evaluations or case feedback notes recorded in this window (last ${days} days).`;
    } else if (totalSources === 0) {
        briefMarkdown = `# Daily Classroom & Case Management Training Brief — ${dateStr}\n\n_No local feedback sources were readable today (SQLite DB, Dropbox Classroom Feedback, case feedback cache). Nothing was generated to avoid fabricating content._`;
    } else {
        const prompt = buildTrainingPrompt({
            scope,
            center: centerName,
            dateStr,
            classroom,
            caseMgmt,
            dropbox,
            caseCache,
            newOnly: filterNew,
            targetDate: effectiveTargetDate,
            shiftCoverage,
        });
        const response = await callGeminiWithRetry({
            model: 'gemini-3.8-flash',
            contents: prompt,
            config: {
                temperature: 0.3,
                responseMimeType: 'application/json',
                responseSchema: TRAINING_RESPONSE_SCHEMA,
            },
        });
        const extracted = extractTrainingBriefPayload(response.text || '');
        briefMarkdown = extracted.briefMarkdown;
        if (!briefMarkdown) {
            throw new Error('[Training Brief] Gemini response could not be parsed into briefMarkdown');
        }
        proposedSlackCheckins = extracted.proposedSlackCheckins
            .filter((c) => c && c.recipientName && c.messageText)
            .slice(0, 3)
            .map((c) => ({
                recipientName: String(c.recipientName).trim(),
                messageText: scrubClassroomScores(String(c.messageText).replace(/!+/g, '.').trim()),
                selected: false,
            }));
    }

    briefMarkdown = scrubClassroomScores(briefMarkdown);
    if (scope === 'classroom_center') {
        briefMarkdown = stripUnscheduledRoleplayDonts(briefMarkdown, { sourceText: rawRoleplaySourceText });
    }

    const built = buildHitlItems(classroom.rows, caseMgmt.rows, HITL_ITEM_LIMIT);
    const classroomHitlItems = scope === 'case_management' ? [] : built.classroomHitlItems;
    const cmHitlItems = scope === 'classroom_center' ? [] : built.cmHitlItems;

    const basePayload = {
        briefDate: dateStr,
        briefScope: scope,
        ...(centerName ? { center: centerName } : {}),
        ...(effectiveTargetDate ? { targetDate: effectiveTargetDate } : {}),
        sourceCounts,
        newOnly: filterNew,
        classroomWindow: classroom.windowLabel,
        caseManagementWindow: caseMgmt.windowLabel,
        proposedSlackCheckins,
        classroomHitlItems,
        cmHitlItems,
    };

    // Recurring issues vs. prior briefs of the same scope (same center for classroom briefs).
    const isEmptyCenterReport = scope === 'classroom_center' && classroom.rows.length === 0;
    const recurringIssues = isEmptyCenterReport
        ? []
        : await detectRecurringIssues({
              supabase,
              jobType: 'training_brief',
              currentMarkdown: briefMarkdown,
              currentPayload: basePayload,
              briefScope: scope,
              center: centerName,
              currentJobId,
              todayStr: dateStr,
          });
    briefMarkdown = scrubClassroomScores(prependRecurringIssuesSection(briefMarkdown, recurringIssues));

    // Write Markdown copy to Training-Agent references
    const fileName =
        scope === 'classroom_center'
            ? `${effectiveTargetDate}-${centerSlug(centerName)}-classroom-brief.md`
            : scope === 'case_management'
              ? `${dateStr}-cm-brief.md`
              : `${dateStr}-training-brief.md`;
    let filePath = null;
    try {
        ensureDir(TRAINER_DAILY_BRIEFS_DIR);
        filePath = path.join(TRAINER_DAILY_BRIEFS_DIR, fileName);
        fs.writeFileSync(filePath, `${briefMarkdown}\n`);
    } catch (e) {
        console.error('[Training Brief] Failed writing markdown file:', e.message);
    }

    // Briefs live exclusively in agent_jobs — no notes row is written here.

    return {
        output_markdown: briefMarkdown,
        output_payload: { ...basePayload, filePath, recurringIssues },
    };
}

/**
 * Structured Human-in-the-Loop review items (15 most recent of each). Rows are already ordered newest-first.
 * Classroom items are strictly qualitative — no numeric scores ever; Prison Program is never a classroom item.
 */
function buildHitlItems(classroomRows, cmRows, limit = HITL_ITEM_LIMIT) {
    const classroomHitlItems = (classroomRows || [])
        .filter((r) => r && r.evalId != null && !isPrisonProgramLocation(r.location))
        .slice(0, limit)
        .map((r) => ({
            evalId: r.evalId,
            type: 'classroom',
            sessionDate: r.sessionDate || '',
            location: r.location || '',
            sessionTitle: r.sessionTitle || '',
            facilitator: r.facilitator || '',
            evalIds: Array.isArray(r.evalIds) && r.evalIds.length ? r.evalIds : [r.evalId],
            ...(r.sessionCount && r.sessionCount > 1 ? { sessionCount: r.sessionCount } : {}),
            summary: scrubClassroomScores(r.summary || ''),
            coachingFeedback: scrubClassroomScores(r.coachingFeedback || ''),
            decision: null,
            supervisorCorrection: '',
        }));
    const cmHitlItems = (cmRows || [])
        .filter((r) => r && r.evalId != null)
        .slice(0, limit)
        .map((r) => ({
            evalId: r.evalId,
            type: 'case_management',
            sessionDate: r.sessionDate || '',
            location: r.location || '',
            sessionTitle: r.sessionTitle || '',
            caseManager: r.caseManager || '',
            sessionType: r.sessionType || '',
            summary: r.summary || '',
            feedback: r.feedback || '',
            nextSessionRecommendations: r.nextSessionRecommendations || '',
            decision: null,
            supervisorCorrection: '',
        }));
    return { classroomHitlItems, cmHitlItems };
}

module.exports = {
    generateDailyTrainingBrief,
    fetchPreviouslyBriefedEvalIds,
    combineClassroomRowsByFacilitatorDay,
    extractTrainingBriefPayload,
    stripOuterMarkdownFence,
    stripScores,
    TRAINING_FOLDER,
    CLASSROOM_CENTERS,
    previousClassDateEastern,
    _internals: {
        canonicalCenter,
        locationMatchesCenter,
        centerSlug,
        fetchClassroomEvaluations,
        fetchCaseManagementEvaluations,
        fetchDropboxClassroomFeedback,
        fetchCaseFeedbackCache,
        scrubClassroomScores,
        extractTrainingBriefPayload,
        buildHitlItems,
        fetchPreviouslyBriefedEvalIds,
        combineClassroomRowsByFacilitatorDay,
        detectShiftLabel,
        extractModuleLabel,
        stripUnscheduledRoleplayDonts,
        sourceFlagsSkippedScheduledRoleplay,
        isMissingRoleplayComplaint,
        AM_PM_ROLEPLAY_RULE,
        isPrisonProgramLocation,
        groundingRules,
    },
};
