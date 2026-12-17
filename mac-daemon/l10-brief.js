// Dual L10 Pre-Meeting Briefs (Program L10 — Tuesdays, Leadership L10 — Wednesdays 12:00–13:30).
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { callGeminiWithRetry } = require('./gemini-helper');
const { getRecentSlackMessages } = require('./slack');
const { getL10AgendaNote, todayEastern } = require('./vault-notes');
const { extractTrainingBriefPayload, stripOuterMarkdownFence } = require('./training-brief');
const { detectRecurringIssues, prependRecurringIssuesSection } = require('./brief-history');
const { runScorecardAutofill, formatScorecardMarkdownForL10 } = require('./scorecard-autofill');

const L10_SCOPES = {
    leadership: {
        label: 'Leadership L10',
        when: 'Wednesdays 12:00–13:30',
        scope: [
            'Org rocks (quarterly priorities) — on/off track',
            'Finance, HR & Gusto (payroll, hiring, benefits)',
            'Goodwill / SC Works / donor & funder partnerships',
            'Strategic ventures & growth bets',
        ],
        people: ['amy', 'katie', 'sean', 'daisy'],
    },
    program: {
        label: 'Program L10',
        when: 'Tuesdays (13:15–14:30 window)',
        scope: [
            '5-center scorecards: Charleston, Columbia, Spartanburg, Reentry Navigation, Prison Program',
            'Apricot / Briefcase 9-item compliance',
            'LS/CMI completions',
            'Classroom & Case Management Training Brief takeaways',
            'SkillCat progress',
        ],
        people: ['matt', 'jenn', 'diyoung', 'tb', 'lashawn', 'stacy', 'casey'],
    },
};

async function fetchOpenTasks(limit = 60) {
    if (!supabase) return [];
    const { data, error } = await supabase
        .from('tasks')
        .select('title, description, due_date, list_name, updated_at')
        .eq('status', 'pending')
        .order('updated_at', { ascending: false })
        .limit(limit);
    if (error) return [];
    return (data || []).map((t) => ({
        title: t.title,
        due: t.due_date,
        notes: String(t.description || '').slice(0, 300),
    }));
}

// Training briefs live exclusively in agent_jobs (no longer in notes) — pull the latest few from there.
async function fetchRecentTrainingHighlights() {
    if (!supabase) return [];
    const { data, error } = await supabase
        .from('agent_jobs')
        .select('title, output_markdown, updated_at, status')
        .eq('job_type', 'training_brief')
        .in('status', ['needs_approval', 'approved', 'executed'])
        .order('updated_at', { ascending: false })
        .limit(6); // per-center classroom + CM briefs are now separate jobs
    if (error) return [];
    return (data || []).map((j) => ({
        title: j.title,
        updated: j.updated_at,
        content: String(j.output_markdown || '').slice(0, 2500),
    }));
}

// ---------------------------------------------------------------------------
// Structured HITL items parsed from the brief markdown (also mirrored in render-webapp/src/lib/l10-hitl.ts)
// ---------------------------------------------------------------------------

const BULLET_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;

function cleanItemText(text) {
    return String(text || '')
        .replace(/^\[[ xX]\]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Split markdown into { heading, lines } blocks keyed by `##` headings. */
function splitSections(markdown) {
    const sections = [];
    let current = null;
    for (const line of String(markdown || '').split('\n')) {
        const h = line.match(/^##\s+(.+?)\s*#*\s*$/);
        if (h && !line.startsWith('###')) {
            current = { heading: h[1].trim(), lines: [] };
            sections.push(current);
        } else if (current) {
            current.lines.push(line);
        }
    }
    return sections;
}

function findSection(sections, re) {
    return sections.find((s) => re.test(s.heading)) || null;
}

/** Top-level bullets (nested bullets are folded into their parent's text). */
function topLevelBullets(lines) {
    const out = [];
    let baseIndent = null;
    for (const line of lines || []) {
        const m = line.match(BULLET_RE);
        if (!m) continue;
        const indent = m[1].replace(/\t/g, '    ').length;
        const text = cleanItemText(m[2]);
        if (!text) continue;
        if (baseIndent === null || indent <= baseIndent) {
            baseIndent = baseIndent === null ? indent : Math.min(baseIndent, indent);
            out.push(text);
        } else if (out.length) {
            out[out.length - 1] = `${out[out.length - 1]} — ${text}`;
        }
    }
    return out;
}

function stripMd(text) {
    return String(text || '').replace(/\*\*|__|`/g, '').trim();
}

/** Open loops: supports `### Person` sub-headings, `- **#person:** text`, `- Person: text`, and nested bullets. */
function parseOpenLoops(lines) {
    const loops = [];
    let headingPerson = '';
    let bulletPerson = '';
    let baseIndent = null;
    for (const line of lines || []) {
        const sub = line.match(/^#{3,6}\s+(.+?)\s*$/);
        if (sub) {
            headingPerson = stripMd(sub[1]).replace(/^#/, '').replace(/:$/, '').trim();
            bulletPerson = '';
            baseIndent = null;
            continue;
        }
        const m = line.match(BULLET_RE);
        if (!m) continue;
        const indent = m[1].replace(/\t/g, '    ').length;
        if (baseIndent === null) baseIndent = indent;
        const raw = cleanItemText(m[2]);
        if (!raw) continue;
        const labeled = raw.match(/^(?:\*\*|__)?#?([A-Za-z][A-Za-z .'/-]{0,40}?)(?::\s*(?:\*\*|__)|(?:\*\*|__)\s*:|:)\s*(.*)$/);
        if (indent <= baseIndent && labeled) {
            const person = labeled[1].trim();
            const rest = stripMd(labeled[2]);
            if (rest) {
                loops.push({ person, text: rest });
                bulletPerson = '';
            } else {
                bulletPerson = person; // e.g. "- **#matt:**" followed by nested bullets
            }
            continue;
        }
        if (indent > baseIndent && bulletPerson) {
            loops.push({ person: bulletPerson, text: stripMd(raw) });
            continue;
        }
        if (indent > baseIndent && loops.length) {
            const last = loops[loops.length - 1];
            last.text = `${last.text} — ${stripMd(raw)}`;
            continue;
        }
        loops.push({ person: headingPerson || bulletPerson || '', text: stripMd(raw) });
    }
    return loops.filter((l) => l.text);
}

function makeId(prefix, idx) {
    return `${prefix}-${idx + 1}`;
}

/**
 * Build output_payload.l10HitlItems from a generated L10 brief.
 * Default decisions: idsIssues → keep, suggestedTodos → add_todo, openLoops → keep_open, rocksHeadlines → acknowledge.
 */
function buildL10HitlItems(markdown, l10Type = 'program') {
    const sections = splitSections(markdown);
    const ids = findSection(sections, /\bIDS\b|Issues to/i);
    const todosSection = findSection(sections, /To-?Dos?|Headlines/i);
    const loops = findSection(sections, /Open Loops/i);
    const rocks =
        l10Type === 'leadership'
            ? findSection(sections, /Rocks/i)
            : findSection(sections, /Rocks/i) || findSection(sections, /Scorecard/i);

    const idsIssues = topLevelBullets(ids?.lines).map(stripMd).filter(Boolean).map((text, i) => ({ id: makeId('ids', i), text, decision: 'keep', note: '' }));

    const suggestedTodos = [];
    const rocksHeadlines = [];
    for (const raw of topLevelBullets(todosSection?.lines)) {
        const plain = stripMd(raw);
        const headline = plain.match(/^Headline\s*[:\-—]\s*(.*)$/i);
        if (headline) {
            rocksHeadlines.push(headline[1].trim() || plain);
            continue;
        }
        const todo = plain.match(/^To-?Do\s*[:\-—]\s*(.*)$/i);
        suggestedTodos.push(todo ? todo[1].trim() || plain : plain);
    }
    if (rocks && rocks !== todosSection) rocksHeadlines.unshift(...topLevelBullets(rocks.lines).map(stripMd));

    return {
        idsIssues,
        suggestedTodos: suggestedTodos
            .filter(Boolean)
            .map((text, i) => ({ id: makeId('todo', i), text, decision: 'add_todo', note: '' })),
        openLoops: parseOpenLoops(loops?.lines).map((l, i) => ({
            id: makeId('loop', i),
            person: l.person,
            text: l.text,
            decision: 'keep_open',
            note: '',
        })),
        rocksHeadlines: rocksHeadlines
            .filter(Boolean)
            .map((text, i) => ({ id: makeId('rock', i), text, decision: 'acknowledge', note: '' })),
    };
}

const ACTIVE_BRIEFCASE_REPORT_PATH = '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report/reports/Active_Briefcase_Report_Latest.md';

function readActiveBriefcaseReportSnippet() {
    try {
        if (!fs.existsSync(ACTIVE_BRIEFCASE_REPORT_PATH)) return '';
        const text = fs.readFileSync(ACTIVE_BRIEFCASE_REPORT_PATH, 'utf8');
        return text.slice(0, 8000);
    } catch {
        return '';
    }
}

async function generateL10Brief(l10Type = 'program', { currentJobId = null } = {}) {
    const type = l10Type === 'leadership' ? 'leadership' : 'program';
    const cfg = L10_SCOPES[type];
    const dateStr = todayEastern();

    const sevenDaysAgo = Date.now() / 1000 - 7 * 24 * 60 * 60;
    const [agendaNote, openTasks, slackMessages, trainingHighlights] = await Promise.all([
        getL10AgendaNote(type, { createIfMissing: true }).catch(() => null),
        fetchOpenTasks().catch(() => []),
        getRecentSlackMessages(sevenDaysAgo).catch(() => []),
        type === 'program' ? fetchRecentTrainingHighlights().catch(() => []) : Promise.resolve([]),
    ]);
    const briefcaseReport = type === 'program' ? readActiveBriefcaseReportSnippet() : '';

    // Auto-fill the EOS scorecards first; a Sheets / Apricot hiccup must never break brief generation.
    let scorecardResult = null;
    try {
        scorecardResult = await runScorecardAutofill({ mode: type });
    } catch (e) {
        console.warn(`[L10 Brief] Scorecard auto-fill failed (non-fatal): ${e.message || e}`);
        scorecardResult = { error: String(e.message || e) };
    }
    const scorecardMarkdown = formatScorecardMarkdownForL10(scorecardResult, type);

    const slackDigest = (slackMessages || [])
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
        .slice(0, 40)
        .map((m) => ({ channel: m.channel, isHuddle: Boolean(m.isHuddle), text: String(m.text || '').slice(0, 1200) }));

    const prompt = `You are Justin Evans's chief of staff preparing a crisp 1-page ${cfg.label} Pre-Meeting Brief (meeting: ${cfg.when}) for ${dateStr}.
Scope this brief STRICTLY to:
${cfg.scope.map((s) => `- ${s}`).join('\n')}
Open loops to surface by person: ${cfg.people.map((p) => `#${p}`).join(', ')}.

RULES:
- Use only the data below. Do not invent numbers, names, or commitments. If a scorecard number is unknown, write "needs update".
- Quote Justin's running-agenda items EXACTLY as written (they are his verbatim words) — do not paraphrase them.
- No exclamation points. Scannable Markdown, ~1 page.
- PLAIN INFORMATION ONLY: Never output code blocks, backticks, JSON, database/table names, eval IDs, or file paths. Write in clear everyday English.

FORMAT:
# ${cfg.label} Pre-Meeting Brief — ${dateStr}
## Justin's Running Agenda Items (verbatim)
## ${type === 'program' ? 'Scorecard & Compliance Watch' : 'Rocks, Finance & People'}
## ${type === 'program' ? 'Training & Coaching Takeaways' : 'Partnerships & Strategic Ventures'}
## Open Loops by Person
## Issues to IDS (Identify, Discuss, Solve)
## Suggested Headlines / To-Dos
(In this last section, start every bullet with either "Headline:" or "To-Do:". Write each To-Do as one concrete action Justin can add to his task list. Under Open Loops by Person, start each bullet with the person's name followed by a colon.)

RUNNING AGENDA NOTE ("${agendaNote?.title || 'none yet'}"):
${String(agendaNote?.content || '(empty)').slice(0, 12000)}

LIVE AUTO-FILLED SCORECARD METRICS (authoritative — use these exact numbers in Scorecard & Compliance Watch / Rocks, Finance & People):
${scorecardMarkdown}

OPEN TASKS:
${JSON.stringify(openTasks)}

RECENT SLACK & HUDDLE HIGHLIGHTS (last 7 days):
${JSON.stringify(slackDigest)}

${type === 'program' ? `RECENT TRAINING / SUPERVISION HIGHLIGHTS:\n${JSON.stringify(trainingHighlights)}\n\nACTIVE BRIEFCASE PACING REPORT (flag anyone not on pace to finish Briefcase by Week 4, AND flag active First Shift participants in Week 5+ who have 100% completed Briefcase):\n${briefcaseReport || '(not generated yet)'}` : ''}
`;

    const response = await callGeminiWithRetry({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: { temperature: 0.25 },
    });
    let markdown = String(response.text || '').trim();
    // If Gemini wrapped the brief in JSON ({ "briefMarkdown": ... } or ```json fences), unwrap it.
    if (/^```json/i.test(markdown) || (markdown.startsWith('{') && /"briefMarkdown"\s*:/.test(markdown))) {
        const unwrapped = extractTrainingBriefPayload(markdown).briefMarkdown;
        if (unwrapped) markdown = unwrapped;
    }
    markdown = stripOuterMarkdownFence(markdown);
    markdown = markdown.replace(/!+(?=\s|$)/g, '.');

    // Briefs live exclusively in agent_jobs — no notes row is written here.
    const l10HitlItems = buildL10HitlItems(markdown, type);

    // Recurring IDS issues / open loops vs. prior briefs of the same L10 type.
    const recurringIssues = await detectRecurringIssues({
        supabase,
        jobType: 'l10_brief',
        currentMarkdown: markdown,
        currentPayload: { l10Type: type, l10HitlItems },
        l10Type: type,
        currentJobId,
        todayStr: dateStr,
    });
    markdown = prependRecurringIssuesSection(markdown, recurringIssues);

    return {
        output_markdown: markdown,
        output_payload: {
            l10Type: type,
            briefDate: dateStr,
            agendaNoteId: agendaNote?.id || null,
            l10HitlItems,
            recurringIssues,
            scorecardAutofill: scorecardResult,
            sourceCounts: {
                openTasks: openTasks.length,
                slackMessages: slackDigest.length,
                trainingHighlights: trainingHighlights.length,
            },
        },
    };
}

module.exports = { generateL10Brief, buildL10HitlItems, L10_SCOPES };
