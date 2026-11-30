// Recurring issue detection across prior briefs (training_brief + l10_brief).
// Compares the current brief's flags / IDS issues / open loops / gaps against the last few prior
// briefs of the same scope stored in Supabase agent_jobs. Grounded strictly in prior brief text:
// Gemini may only report issues that it can quote evidence for, and every result is re-verified
// deterministically before it is returned. Falls back to pure lexical overlap matching.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { Type } = require('@google/genai');
const { callGeminiWithRetry } = require('./gemini-helper');

const PRIOR_BRIEF_LIMIT = 6;
const PRIOR_BRIEF_CHARS = 6000;
const MAX_RECURRING = 8;

const STOPWORDS = new Set(
    `a an and are as at be been but by for from has have he her his i if in into is it its of on or our she so
    than that the their them then there these they this to was we were will with you your not no do does did
    can could should would may might also just more most very about after before over under again each per
    session sessions brief today week class classroom center staff justin needs need update new still`
        .split(/\s+/)
        .filter(Boolean)
);

function tokenize(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[`*_#>\[\]()]/g, ' ')
        .split(/[^a-z0-9']+/)
        .map((w) => w.replace(/^'+|'+$/g, ''))
        .filter((w) => w.length > 2 && !STOPWORDS.has(w))
        .map((w) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w));
}

function cleanLine(line) {
    return String(line || '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/^\[[ xX]\]\s+/, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Top-level-ish bullet lines from markdown, optionally restricted to sections whose heading matches. */
function bulletLines(markdown, headingRe = null) {
    const out = [];
    let inScope = !headingRe;
    for (const line of String(markdown || '').split('\n')) {
        const h = line.match(/^#{2,6}\s+(.+?)\s*#*\s*$/);
        if (h) {
            if (headingRe) inScope = headingRe.test(h[1]);
            continue;
        }
        if (!inScope) continue;
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
            const text = cleanLine(line);
            if (text.length >= 12) out.push(text);
        }
    }
    return out;
}

/** Candidate "issues" from the current brief (flags, IDS issues, open loops, gaps / missing items). */
function extractCandidateIssues({ jobType, currentMarkdown, currentPayload }) {
    const payload = currentPayload || {};
    const candidates = [];
    const push = (text, entity = '') => {
        const t = cleanLine(text);
        if (t && t.length >= 12) candidates.push({ text: t.slice(0, 400), entity: String(entity || '').trim() });
    };

    if (jobType === 'l10_brief') {
        const items = payload.l10HitlItems || {};
        (items.idsIssues || []).forEach((i) => push(i.text));
        (items.openLoops || []).forEach((l) => push(l.text, l.person));
        if (!candidates.length) {
            bulletLines(currentMarkdown, /\bIDS\b|Issues|Open Loops|Scorecard|Compliance/i).forEach((t) => push(t));
        }
    } else {
        (payload.classroomHitlItems || []).forEach((i) => {
            String(i.coachingFeedback || '')
                .split('\n')
                .filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l))
                .slice(0, 6)
                .forEach((l) => push(l, i.facilitator || i.location));
        });
        (payload.cmHitlItems || []).forEach((i) => {
            String(i.feedback || '')
                .split('\n')
                .filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l))
                .slice(0, 6)
                .forEach((l) => push(l, i.caseManager || i.location));
        });
        bulletLines(
            currentMarkdown,
            /Improve|Don'?t|Gap|Miss|Template|Waitlist|Talk-?Time|Role-?Play|Focus|Coaching|Flag/i
        ).forEach((t) => push(t));
    }

    const seen = new Set();
    return candidates
        .filter((c) => {
            const key = c.text.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .slice(0, 40);
}

async function fetchPriorBriefs({ supabase, jobType, briefScope, center, l10Type, currentJobId }) {
    if (!supabase) return [];
    let query = supabase
        .from('agent_jobs')
        .select('id, title, created_at, output_markdown, output_payload, status')
        .eq('job_type', jobType)
        .in('status', ['needs_approval', 'approved', 'executed'])
        .order('created_at', { ascending: false })
        .limit(30);
    if (currentJobId) query = query.neq('id', currentJobId);
    const { data, error } = await query;
    if (error) {
        console.error('[Brief History] Failed fetching prior briefs:', error.message);
        return [];
    }
    const norm = (v) => String(v || '').trim().toLowerCase();
    return (data || [])
        .filter((row) => {
            const p = row.output_payload || {};
            if (!String(row.output_markdown || '').trim()) return false;
            if (jobType === 'l10_brief') return norm(p.l10Type || 'program') === norm(l10Type || 'program');
            const scope = p.briefScope || 'combined';
            if (briefScope === 'classroom_center') return scope === 'classroom_center' && norm(p.center) === norm(center);
            if (briefScope === 'case_management') return scope === 'case_management';
            return scope === 'combined';
        })
        .slice(0, PRIOR_BRIEF_LIMIT)
        .map((row) => ({
            id: row.id,
            date: String(row.output_payload?.briefDate || row.created_at || '').slice(0, 10),
            markdown: String(row.output_markdown || ''),
        }));
}

function overlapScore(aTokens, bTokens) {
    if (!aTokens.length || !bTokens.length) return 0;
    const b = new Set(bTokens);
    const a = new Set(aTokens);
    let hit = 0;
    for (const t of a) if (b.has(t)) hit++;
    return hit / Math.min(a.size, b.size);
}

/** Best-matching prior bullet line for a candidate issue, or null. */
function bestPriorMatch(candidateTokens, priorLines) {
    let best = null;
    for (const line of priorLines) {
        const score = overlapScore(candidateTokens, line.tokens);
        const shared = candidateTokens.filter((t) => line.tokenSet.has(t)).length;
        if (shared >= 3 && score >= 0.5 && (!best || score > best.score)) best = { line: line.text, score };
    }
    return best;
}

function preparePriorLines(prior) {
    return bulletLines(prior.markdown).map((text) => {
        const tokens = tokenize(text);
        return { text, tokens, tokenSet: new Set(tokens) };
    });
}

function deterministicRecurring(candidates, priors, todayStr) {
    const priorLines = priors.map((p) => ({ prior: p, lines: preparePriorLines(p) }));
    const results = [];
    for (const c of candidates) {
        const tokens = tokenize(c.text);
        if (tokens.length < 3) continue;
        const hits = [];
        for (const { prior, lines } of priorLines) {
            const m = bestPriorMatch(tokens, lines);
            if (m) hits.push({ date: prior.date, line: m.line });
        }
        if (!hits.length) continue;
        const dates = hits.map((h) => h.date).filter(Boolean).sort();
        results.push({
            issue: c.text,
            entity: c.entity || '',
            occurrences: hits.length + 1,
            firstSeenDate: dates[0] || todayStr,
            lastSeenDate: todayStr,
            evidence: `${hits[0].date}: "${hits[0].line.slice(0, 240)}"`,
        });
    }
    return results;
}

/** Verify a model-proposed evidence quote actually appears (approximately) in that prior brief's text. */
function evidenceIsGrounded(quote, priorMarkdown) {
    const q = String(quote || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (q.length < 8) return false;
    const hay = String(priorMarkdown || '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').toLowerCase();
    if (hay.includes(q)) return true;
    const qTokens = tokenize(q);
    const hTokens = new Set(tokenize(hay));
    if (qTokens.length < 3) return false;
    return qTokens.filter((t) => hTokens.has(t)).length / qTokens.length >= 0.8;
}

async function geminiRecurring(candidates, priors, todayStr) {
    const prompt = `You detect RECURRING issues: problems in TODAY's brief that were ALSO flagged in one or more PRIOR briefs.

STRICT GROUNDING RULES:
- Only report an issue if it appears in TODAY's candidate list AND you can quote supporting text that appears verbatim in a PRIOR brief.
- "evidenceQuotes" must be exact short excerpts (8-200 chars) copied from the prior brief text, keyed by that brief's id.
- Never invent issues, people, dates, or quotes. Never include numeric classroom scores.
- If nothing recurs, return an empty list.

TODAY'S CANDIDATE ISSUES (index: text [entity]):
${candidates.map((c, i) => `${i}: ${c.text}${c.entity ? ` [${c.entity}]` : ''}`).join('\n')}

PRIOR BRIEFS:
${priors.map((p) => `--- id=${p.id} date=${p.date} ---\n${p.markdown.slice(0, PRIOR_BRIEF_CHARS)}`).join('\n\n')}
`;
    const response = await callGeminiWithRetry({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    recurring: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                candidateIndex: { type: Type.INTEGER },
                                issue: { type: Type.STRING },
                                entity: { type: Type.STRING },
                                evidenceQuotes: {
                                    type: Type.ARRAY,
                                    items: {
                                        type: Type.OBJECT,
                                        properties: {
                                            briefId: { type: Type.STRING },
                                            quote: { type: Type.STRING },
                                        },
                                        required: ['briefId', 'quote'],
                                    },
                                },
                            },
                            required: ['candidateIndex', 'issue', 'evidenceQuotes'],
                        },
                    },
                },
                required: ['recurring'],
            },
        },
    });
    let parsed;
    try {
        parsed = JSON.parse(String(response.text || '').trim());
    } catch (e) {
        return null;
    }
    const byId = new Map(priors.map((p) => [String(p.id), p]));
    const out = [];
    for (const r of parsed?.recurring || []) {
        const cand = candidates[Number(r.candidateIndex)];
        if (!cand) continue;
        const grounded = (r.evidenceQuotes || []).filter((q) => {
            const prior = byId.get(String(q.briefId));
            return prior && evidenceIsGrounded(q.quote, prior.markdown);
        });
        const uniqueBriefs = [...new Set(grounded.map((q) => String(q.briefId)))];
        if (!uniqueBriefs.length) continue;
        const dates = uniqueBriefs.map((id) => byId.get(id).date).filter(Boolean).sort();
        const first = grounded[0];
        out.push({
            issue: cand.text,
            entity: String(r.entity || cand.entity || '').trim(),
            occurrences: uniqueBriefs.length + 1,
            firstSeenDate: dates[0] || todayStr,
            lastSeenDate: todayStr,
            evidence: `${byId.get(String(first.briefId)).date}: "${String(first.quote).trim().slice(0, 240)}"`,
        });
    }
    return out;
}

/**
 * Detect issues in the current brief that also appeared in prior briefs of the same scope.
 * Never throws; returns [] on any failure.
 */
async function detectRecurringIssues({
    supabase,
    jobType,
    currentMarkdown,
    currentPayload,
    briefScope = 'combined',
    center = null,
    l10Type = null,
    currentJobId = null,
    todayStr = new Date().toISOString().slice(0, 10),
} = {}) {
    try {
        const candidates = extractCandidateIssues({ jobType, currentMarkdown, currentPayload });
        if (!candidates.length) return [];
        const priors = await fetchPriorBriefs({ supabase, jobType, briefScope, center, l10Type, currentJobId });
        if (!priors.length) return [];

        let results = null;
        if (process.env.GEMINI_API_KEY) {
            try {
                results = await geminiRecurring(candidates, priors, todayStr);
            } catch (e) {
                console.error('[Brief History] Gemini recurring detection failed; using overlap fallback:', e.message);
            }
        }
        const fallback = deterministicRecurring(candidates, priors, todayStr);
        if (!results) results = fallback;
        else {
            // Merge deterministic hits the model missed (same issue text is de-duped).
            const have = new Set(results.map((r) => r.issue.toLowerCase()));
            for (const f of fallback) if (!have.has(f.issue.toLowerCase())) results.push(f);
        }

        return results
            .sort((a, b) => b.occurrences - a.occurrences || a.firstSeenDate.localeCompare(b.firstSeenDate))
            .slice(0, MAX_RECURRING);
    } catch (e) {
        console.error('[Brief History] detectRecurringIssues failed:', e.message);
        return [];
    }
}

function escapeMdCell(s) {
    return String(s || '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
}

/** Prepend a prominent "⚠️ Recurring Issues" section to the brief markdown (keeps a leading H1 title first). */
function prependRecurringIssuesSection(markdown, recurringIssues) {
    const md = String(markdown || '');
    if (!Array.isArray(recurringIssues) || recurringIssues.length === 0) return md;
    if (/^##\s+⚠️ Recurring Issues/m.test(md)) return md;
    const section = [
        '## ⚠️ Recurring Issues (Repeat Flags)',
        '',
        ...recurringIssues.map(
            (r) =>
                `- **${escapeMdCell(r.issue)}**${r.entity ? ` — _${escapeMdCell(r.entity)}_` : ''} · seen **${r.occurrences}×** since ${r.firstSeenDate}\n  - Prior evidence: ${escapeMdCell(r.evidence)}`
        ),
        '',
    ].join('\n');
    const lines = md.split('\n');
    if (/^#\s+/.test(lines[0] || '')) {
        // Keep the H1 and an immediate italic sources line on top.
        let idx = 1;
        while (idx < lines.length && (lines[idx].trim() === '' || /^_.*_$/.test(lines[idx].trim()))) idx++;
        return [...lines.slice(0, idx), section, ...lines.slice(idx)].join('\n');
    }
    return `${section}\n${md}`;
}

module.exports = {
    detectRecurringIssues,
    prependRecurringIssuesSection,
    _internals: { extractCandidateIssues, deterministicRecurring, evidenceIsGrounded, tokenize, bulletLines },
};
