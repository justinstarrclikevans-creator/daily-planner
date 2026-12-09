// Start Your Day Well — Daily Liturgy ("a few thoughts a day") + Council of Elders check-in.
// Wraps the local LiturgyApp (`daily_liturgy.py --json`). Read-only: no iMessage/audio side effects in --json mode.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { callGeminiWithRetry } = require('./gemini-helper');

const LITURGY_PYTHON = '/Users/justinevans/LiturgyApp/venv/bin/python';
const LITURGY_SCRIPT = '/Users/justinevans/LiturgyApp/daily_liturgy.py';
const ELDERS_COUNCIL_PATH = path.join(__dirname, 'elders-council.json');
const MAX_MARKDOWN_CHARS = 1400;
const FEATURED_ELDER_COUNT = 2;
const PRE_MEETING_RULE =
    '**Pre-Meeting Rule:** Before every meeting today, pause 60 seconds, drop your shoulders, and ask your Council how to show up. Reply in this Slack thread anytime before a meeting or decision to confer with your Elders.';

function runLiturgyScript() {
    return new Promise((resolve, reject) => {
        execFile(
            LITURGY_PYTHON,
            [LITURGY_SCRIPT, '--json'],
            { timeout: 60000, maxBuffer: 5 * 1024 * 1024 },
            (err, stdout, stderr) => {
                if (err) {
                    const detail = String(stderr || '').trim().split('\n').slice(-3).join(' ');
                    reject(new Error(`daily_liturgy.py failed: ${err.message}${detail ? ` — ${detail}` : ''}`));
                    return;
                }
                resolve(String(stdout || ''));
            }
        );
    });
}

/** The script may print stray lines before the JSON; parse the last line that looks like a JSON object. */
function parseLiturgyJson(stdout) {
    const trimmed = stdout.trim();
    try {
        return JSON.parse(trimmed);
    } catch (_) {
        const lines = trimmed.split('\n').reverse();
        for (const line of lines) {
            const l = line.trim();
            if (!l.startsWith('{')) continue;
            try {
                return JSON.parse(l);
            } catch (_) { /* keep looking */ }
        }
    }
    throw new Error('daily_liturgy.py --json did not return valid JSON.');
}

function loadEldersCouncil() {
    try {
        const parsed = JSON.parse(fs.readFileSync(ELDERS_COUNCIL_PATH, 'utf8'));
        return Array.isArray(parsed) ? parsed.filter((e) => e && e.name && e.prompt) : [];
    } catch (e) {
        console.warn('[Liturgy] Could not load elders-council.json:', e.message);
        return [];
    }
}

/** Day ordinal (days since epoch) for a YYYY-MM-DD date — deterministic rotation per calendar day. */
function dayOrdinal(dateIso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateIso || ''));
    const ms = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : Date.now();
    return Math.floor(ms / 86400000);
}

/** Pick N consecutive Elders starting at ordinal % length, so every Elder rotates through. */
function selectFeaturedElders(elders, dateIso, count = FEATURED_ELDER_COUNT) {
    if (!elders.length) return [];
    const n = Math.min(count, elders.length);
    const start = (dayOrdinal(dateIso) * n) % elders.length;
    return Array.from({ length: n }, (_, i) => elders[(start + i) % elders.length]);
}

function buildCouncilSection(featuredElders) {
    const lines = ['**🪑 Confer with Your Council of Elders:**'];
    for (const e of featuredElders) lines.push(`• **Elders** — ${e.prompt}`);
    lines.push('', PRE_MEETING_RULE);
    return lines.join('\n');
}

function clipSentence(text, max) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max);
    const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    if (lastStop > max * 0.5) return cut.slice(0, lastStop + 1);
    return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:\s-]+$/, '')}…`;
}

function buildFallbackThoughts(data, budget) {
    const ex = data.shortExtracts || {};
    const opening = clipSentence(ex.openingPrayer || 'Go before me to show me the way.', 200);
    const sources = [ex.commonPrayer, ex.thichNhatHanh, ex.cac, ex.personalReflection].filter(Boolean).slice(0, 3);
    const perThought = Math.max(120, Math.floor((budget - opening.length - 120) / Math.max(1, sources.length)));
    const bullets = sources.map((s) => `• ${clipSentence(s, perThought)}`);
    return [
        '**🙏 Opening Breath:**',
        opening,
        '',
        '**🌿 A Few Thoughts for Today:**',
        ...(bullets.length ? bullets : ['• Breathe, slow down, and let today unfold one task at a time.']),
    ].join('\n');
}

async function buildThoughtsWithGemini(data, budget) {
    const sections = data.sections || {};
    const src = (label, text) => (text ? `### ${label}\n${String(text).slice(0, 3500)}` : '');
    const prompt = `You are distilling Justin's daily liturgy into a short morning Slack note he can read in 30 seconds.

Write EXACTLY this Markdown (no preamble, no code fences, no other sections), under ${budget} characters total:
**🙏 Opening Breath:**
<1–2 grounding lines drawn from his Opening Prayer ("Go before me to show me the way...")>

**🌿 A Few Thoughts for Today:**
• <thought 1: 1–2 sentences>
• <thought 2: 1–2 sentences>
• <thought 3: 1–2 sentences>

Rules: draw each thought faithfully from today's readings below (Common Prayer, Thich Nhat Hanh, Personal Reflection, Richard Rohr/CAC); you may name the source briefly in italics; never invent quotes; plain warm language; no exclamation marks.

${src('Opening Prayer', sections.openingPrayer)}

${src('Common Prayer', sections.commonPrayer)}

${src('Thich Nhat Hanh', sections.thichNhatHanh)}

${src('Personal Reflection', sections.personalReflection)}

${src('Richard Rohr (CAC)', sections.cac)}`;
    const response = await callGeminiWithRetry({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: { temperature: 0.3 },
    });
    let text = String(response?.text || '').trim();
    text = text.replace(/^```(?:markdown|md)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    if (!text || !/Opening Breath/i.test(text) || !/Few Thoughts/i.test(text) || text.length > budget) return '';
    return text;
}

async function generateLiturgyBrief() {
    const data = parseLiturgyJson(await runLiturgyScript());
    const { dateIso, dateLabel, sections } = data || {};
    if (!sections || !Object.values(sections).some((v) => v && String(v).trim())) {
        throw new Error('daily_liturgy.py --json returned an empty liturgy.');
    }

    const eldersCouncil = loadEldersCouncil();
    const featuredElders = selectFeaturedElders(eldersCouncil, dateIso);
    const councilSection = buildCouncilSection(featuredElders);
    const thoughtsBudget = MAX_MARKDOWN_CHARS - councilSection.length - 4;

    let thoughts = '';
    let distilledBy = 'fallback';
    try {
        thoughts = await buildThoughtsWithGemini(data, thoughtsBudget);
        if (thoughts) distilledBy = 'gemini';
    } catch (e) {
        console.warn('[Liturgy] Gemini distill unavailable, using shortExtracts fallback:', e.message || e);
    }
    if (!thoughts) thoughts = buildFallbackThoughts(data, thoughtsBudget);

    let markdown = `${thoughts}\n\n${councilSection}`;
    if (markdown.length > MAX_MARKDOWN_CHARS) {
        // Last-resort guard: trim the thoughts so the Council section always survives intact.
        const room = MAX_MARKDOWN_CHARS - councilSection.length - 3;
        markdown = `${thoughts.slice(0, Math.max(0, room)).replace(/\s+\S*$/, '')}…\n\n${councilSection}`;
    }

    return {
        title: `Start Your Day Well — Liturgy & Council of Elders (${dateLabel || dateIso || ''})`.trim(),
        markdown,
        payload: {
            briefDate: dateIso,
            dateLabel,
            source: 'liturgy_app',
            hasCac: Boolean(sections?.cac),
            featuredElders,
            eldersCouncil,
            rawSections: sections,
            distilledBy,
        },
    };
}

module.exports = { generateLiturgyBrief, selectFeaturedElders };
