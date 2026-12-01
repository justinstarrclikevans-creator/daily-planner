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

function centerSlug(center) {
    return String(center || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'center';
}

function fetchClassroomEvaluations(days, { center = null } = {}) {
    // Deliberately exclude every numeric score column — classroom scores are never shown.
    const cols = `id, location, session_title, facilitator_name, class_date, created_at, class_headcount,
        detected_session_type, summary_markdown, coaching_feedback`;
    const statusFilter = `(status IS NULL OR status IN ('published', 'needs_review'))`;
    const windowSql = `date(COALESCE(class_date, created_at)) >= date('now', '-${Number(days)} days')`;
    let rows;
    let windowLabel = `last ${days} days`;
    if (center) {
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
             ORDER BY COALESCE(class_date, created_at) DESC LIMIT 12;`
        );
        if (rows.length === 0) {
            rows = sqliteJson(
                `SELECT ${cols} FROM class_facilitation_evaluations WHERE ${statusFilter}
                 ORDER BY COALESCE(class_date, created_at) DESC LIMIT 8;`
            );
            windowLabel = 'most recent 8 evaluations (none in window — actual session dates shown)';
        }
    }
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

function fetchCaseManagementEvaluations(days) {
    const cols = `id, location, session_title, cm_name, session_type, created_at, summary_markdown, feedback,
        next_session_recommendations, referrals_detected, apricot_notes`;
    let rows = sqliteJson(
        `SELECT ${cols} FROM case_management_evaluations
         WHERE date(created_at) >= date('now', '-${Number(days)} days')
         ORDER BY created_at DESC LIMIT 10;`
    );
    let windowLabel = `last ${days} days`;
    if (rows.length === 0) {
        rows = sqliteJson(`SELECT ${cols} FROM case_management_evaluations ORDER BY created_at DESC LIMIT 5;`);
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

function fetchCaseFeedbackCache(limit = 15) {
    try {
        if (!fs.existsSync(CASE_FEEDBACK_CACHE)) return [];
        const data = JSON.parse(fs.readFileSync(CASE_FEEDBACK_CACHE, 'utf8'));
        const entries = Array.isArray(data) ? data.map((v, i) => [String(i), v]) : Object.entries(data || {});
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

const GROUNDING_RULES = `GROUNDING RULES (non-negotiable):
- Use ONLY the source data below. Never invent sessions, people, quotes, or dates. When citing a session, use its actual sessionDate/location/facilitator.
- NEVER include numeric scores, percentages, ratings or rankings for classroom facilitation. Describe quality qualitatively only.
- Be specific and practical; reference what actually happened.`;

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

function buildTrainingPrompt({ scope, center, dateStr, classroom, caseMgmt, dropbox, caseCache }) {
    if (scope === 'classroom_center') {
        return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's Daily Classroom HITL Brief for the ${center} center for ${dateStr}.
Scope this brief STRICTLY to ${center} classroom facilitation. Do not discuss other centers or case management.

${GROUNDING_RULES}

FORMAT "briefMarkdown" EXACTLY with these sections:
# Classroom HITL Brief — ${center} (${dateStr})
_Sources: ${classroom.windowLabel} (${classroom.rows.length} classroom evaluations)_
## ${center} Training Focus Today
(1 focus, 2-3 sentences, tied to evidence)
${CLASSROOM_SECTIONS}
## Suggested Micro-Drills for ${center}
(2-4 numbered 5-10 minute drills)

${CHECKIN_INSTRUCTIONS.replace('specific staff mentioned in the data', `${center} facilitators mentioned in the data`)}

${center.toUpperCase()} CLASSROOM FACILITATION EVALUATIONS (${classroom.windowLabel}):
${JSON.stringify(classroom.rows)}
`;
    }
    if (scope === 'case_management') {
        return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's Daily Case Management HITL Brief for ${dateStr}.
Scope this brief STRICTLY to case management (Briefcase/Apricot). Do not discuss classroom facilitation.

${GROUNDING_RULES}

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
    return `You are the Turn90 & SYNAPSE training lead writing Justin Evans's Daily Classroom & Case Management Training Brief for ${dateStr}.
Turn90 runs 5 centers: Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program.

${GROUNDING_RULES}

FORMAT "briefMarkdown" EXACTLY with these sections:
# Daily Classroom & Case Management Training Brief — ${dateStr}
_Sources: (one line listing what data window was used, e.g. "${classroom.windowLabel}" for classroom, "${caseMgmt.windowLabel}" for case management)_
## Cross-Center Training Focus Today
(1 focus, 2-3 sentences, tied to evidence)
${CLASSROOM_SECTIONS}
${CM_SECTIONS}
## Suggested Micro-Drills for Turn90 & SYNAPSE Training
(3-5 numbered 5-10 minute drills)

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

/**
 * Generate a training brief.
 * briefScope: 'combined' (legacy single brief), 'classroom_center' (one center's classroom evals only),
 * or 'case_management' (CM evals + case feedback cache only).
 */
async function generateDailyTrainingBrief({ days = 7, briefScope = 'combined', center = null, currentJobId = null } = {}) {
    const dateStr = todayEastern();
    const scope = ['classroom_center', 'case_management'].includes(briefScope) ? briefScope : 'combined';
    const centerName = scope === 'classroom_center' ? canonicalCenter(center) || String(center || '').trim() : null;
    if (scope === 'classroom_center' && !centerName) {
        throw new Error('[Training Brief] classroom_center brief requires a center');
    }

    const emptySet = { windowLabel: 'not in scope', rows: [] };
    const classroom = scope === 'case_management' ? emptySet : fetchClassroomEvaluations(days, { center: centerName });
    const caseMgmt = scope === 'classroom_center' ? emptySet : fetchCaseManagementEvaluations(days);
    const dropbox = scope === 'combined' ? fetchDropboxClassroomFeedback(4) : [];
    const caseCache = scope === 'classroom_center' ? [] : fetchCaseFeedbackCache(15);

    const sourceCounts = {
        classroomEvaluations: classroom.rows.length,
        caseManagementEvaluations: caseMgmt.rows.length,
        dropboxFeedbackDocs: dropbox.length,
        caseFeedbackCacheEntries: caseCache.length,
    };
    console.log(`[Training Brief] (${scope}${centerName ? `: ${centerName}` : ''}) Sources:`, JSON.stringify(sourceCounts));

    let briefMarkdown = '';
    let proposedSlackCheckins = [];
    const totalSources = Object.values(sourceCounts).reduce((a, b) => a + b, 0);

    if (scope === 'classroom_center' && classroom.rows.length === 0) {
        briefMarkdown = `# Classroom HITL Brief — ${centerName} (${dateStr})\n\nNo new classroom evaluations recorded for ${centerName} in this window (${classroom.windowLabel}).`;
    } else if (scope === 'case_management' && totalSources === 0) {
        briefMarkdown = `# Case Management HITL Brief — ${dateStr}\n\nNo new case management evaluations or case feedback notes recorded in this window (last ${days} days).`;
    } else if (totalSources === 0) {
        briefMarkdown = `# Daily Classroom & Case Management Training Brief — ${dateStr}\n\n_No local feedback sources were readable today (SQLite DB, Dropbox Classroom Feedback, case feedback cache). Nothing was generated to avoid fabricating content._`;
    } else {
        const prompt = buildTrainingPrompt({ scope, center: centerName, dateStr, classroom, caseMgmt, dropbox, caseCache });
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

    const built = buildHitlItems(classroom.rows, caseMgmt.rows);
    const classroomHitlItems = scope === 'case_management' ? [] : built.classroomHitlItems;
    const cmHitlItems = scope === 'classroom_center' ? [] : built.cmHitlItems;

    const basePayload = {
        briefDate: dateStr,
        briefScope: scope,
        ...(centerName ? { center: centerName } : {}),
        sourceCounts,
        classroomWindow: classroom.windowLabel,
        caseManagementWindow: caseMgmt.windowLabel,
        proposedSlackCheckins,
        classroomHitlItems,
        cmHitlItems,
    };

    // Recurring issues vs. prior briefs of the same scope (same center for classroom briefs).
    const recurringIssues = await detectRecurringIssues({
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
            ? `${dateStr}-${centerSlug(centerName)}-classroom-brief.md`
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
 * Structured Human-in-the-Loop review items (6 most recent of each). Rows are already ordered newest-first.
 * Classroom items are strictly qualitative — no numeric scores ever.
 */
function buildHitlItems(classroomRows, cmRows, limit = 6) {
    const classroomHitlItems = (classroomRows || [])
        .filter((r) => r && r.evalId != null)
        .slice(0, limit)
        .map((r) => ({
            evalId: r.evalId,
            type: 'classroom',
            sessionDate: r.sessionDate || '',
            location: r.location || '',
            sessionTitle: r.sessionTitle || '',
            facilitator: r.facilitator || '',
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
    extractTrainingBriefPayload,
    stripOuterMarkdownFence,
    stripScores,
    TRAINING_FOLDER,
    CLASSROOM_CENTERS,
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
    },
};
