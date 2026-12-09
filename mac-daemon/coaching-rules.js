/**
 * Supervisor Coaching Feedback Rules — Justin's permanent "Change How Feedback Is Given" rules.
 *
 * Saved from the webapp (POST /api/agents/hitl-rules → agent_jobs `knowledge_rule_save`) and appended
 * verbatim (STT spellings fixed only) to BOTH rule files. Read back into the GROUNDING_RULES of the
 * Daily Training brief (training-brief.js) and HITL Q&A (hitl-qa.js) so future AI feedback follows them.
 */
const fs = require('fs');
const path = require('path');
const { readFileSafe, appendFileSafe } = require('./icloud-fs');

const TRAINER_COACHING_RULES_PATH =
    '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/coaching-feedback-rules.md';
const TURN90_COACHING_RULES_PATH =
    '/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/coaching_feedback_rules.md';
const COACHING_RULE_FILES = [TRAINER_COACHING_RULES_PATH, TURN90_COACHING_RULES_PATH];
const MAX_RULES_CHARS = 4000;

const RULE_SCOPE_LABELS = {
    classroom: 'Classroom',
    case_management: 'Case Management',
    both: 'Classroom + Case Management',
};

function normalizeRuleScope(scope) {
    return Object.prototype.hasOwnProperty.call(RULE_SCOPE_LABELS, scope) ? scope : 'both';
}

/** Read the Training-Agent coaching rules file (if present), capped at 4,000 chars. Never throws. */
function readCoachingFeedbackRules(maxChars = MAX_RULES_CHARS) {
    try {
        if (!fs.existsSync(TRAINER_COACHING_RULES_PATH)) return '';
        const text = String(readFileSafe(TRAINER_COACHING_RULES_PATH, 'utf8') || '').trim();
        if (!text) return '';
        // Keep the NEWEST rules when the file exceeds the cap (entries are appended chronologically).
        return text.length > maxChars ? `… [older rules omitted]\n${text.slice(-maxChars)}` : text;
    } catch (e) {
        console.error('[Coaching Rules] Failed reading coaching-feedback-rules.md:', e.message);
        return '';
    }
}

/** Prompt block appended to GROUNDING_RULES. Empty string when there are no saved rules. */
function coachingRulesPromptBlock() {
    const rules = readCoachingFeedbackRules();
    if (!rules) return '';
    return `
SUPERVISOR COACHING FEEDBACK RULES (Justin's permanent rules for HOW feedback is given — follow them; they never override the non-negotiables above, e.g. zero numeric classroom scores and verbatim [MM:SS] quote grounding):
${rules}`;
}

function fileHeader(filePath) {
    return `# Supervisor Coaching Feedback Rules\n\n<!-- Saved from the ToDo App "Change How Feedback Is Given" box. Verbatim (STT spellings fixed only) — do not paraphrase. Source file: ${path.basename(
        filePath
    )} -->\n`;
}

/**
 * Append one timestamped rule entry to BOTH coaching rule files. Returns { files, errors }.
 * `ruleText` must already be STT-fixed by the caller (Justin's wording otherwise preserved).
 */
function appendCoachingRule({ ruleText, scope, sourceJobId = null, jobId = null, now = new Date() }) {
    const text = String(ruleText || '').trim();
    if (!text) return { files: [], errors: ['ruleText is empty'] };
    const scopeKey = normalizeRuleScope(scope);
    const stamp = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    })
        .format(now)
        .replace(',', '');
    const provenance = [jobId ? `job:${jobId}` : '', sourceJobId ? `from brief:${sourceJobId}` : ''].filter(Boolean).join(', ');
    const entry = `\n## ${stamp} ET — ${RULE_SCOPE_LABELS[scopeKey]}${provenance ? ` <!-- ${provenance} -->` : ''}\n\n${text}\n`;

    const files = [];
    const errors = [];
    for (const filePath of COACHING_RULE_FILES) {
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const exists = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
            appendFileSafe(filePath, `${exists ? '' : fileHeader(filePath)}${entry}`);
            files.push(filePath);
        } catch (e) {
            errors.push(`${filePath}: ${e.message}`);
        }
    }
    return { files, errors };
}

module.exports = {
    TRAINER_COACHING_RULES_PATH,
    TURN90_COACHING_RULES_PATH,
    COACHING_RULE_FILES,
    readCoachingFeedbackRules,
    coachingRulesPromptBlock,
    appendCoachingRule,
    normalizeRuleScope,
};
