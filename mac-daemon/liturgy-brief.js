// Start Your Day Well — Daily Liturgy (verbatim readings, delivered to Trello "Today").
// Wraps the local LiturgyApp (`daily_liturgy.py --json`). Read-only: no iMessage/audio side effects in --json mode.
const { execFile } = require('child_process');

const LITURGY_PYTHON = '/Users/justinevans/LiturgyApp/venv/bin/python';
const LITURGY_SCRIPT = '/Users/justinevans/LiturgyApp/daily_liturgy.py';
// Trello card descriptions allow 16,384 chars; leave headroom for the card footer + jobId marker.
const MAX_MARKDOWN_CHARS = 14000;

const OPENING =
    'In the name of the Father, the one true source (pray for what I need), the Son, the incarnation of that source (pray to channel that source of love, peace, and strength), and the Holy Spirit, that which connects all things living and unliving (pray to connect to the Spirit and listen for guidance).';
const CLOSING = 'If I want to see God, I have the means to do it. God is love. God is peace. And peace is God.';

const READING_SECTIONS = [
    ['commonPrayer', '📖 Common Prayer'],
    ['thichNhatHanh', '🪷 Thich Nhat Hanh'],
    ['personalReflection', '✍️ Personal Reflection'],
    ['cac', '🕊️ Richard Rohr (CAC)'],
];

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

/** Normalize line endings only — the reading text itself is kept verbatim. */
function cleanReading(text) {
    return String(text || '')
        .replace(/\r\n?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Keep whole paragraphs only, never cutting mid-sentence. Used solely if the full liturgy would exceed
 * MAX_MARKDOWN_CHARS; returns the paragraphs that fit plus a flag saying whether anything was dropped.
 */
function fitParagraphs(text, budget) {
    if (text.length <= budget) return { text, truncated: false };
    const kept = [];
    let used = 0;
    for (const para of text.split(/\n{2,}/)) {
        const cost = para.length + (kept.length ? 2 : 0);
        if (used + cost > budget) break;
        kept.push(para);
        used += cost;
    }
    return { text: kept.join('\n\n'), truncated: true };
}

function buildLiturgyMarkdown(sections) {
    const head = `**🙏 Opening**\n\n${OPENING}`;
    const tail = `**🌅 Closing**\n\n${CLOSING}`;
    const readings = READING_SECTIONS
        .map(([key, label]) => ({ label, text: cleanReading(sections?.[key]) }))
        .filter((r) => r.text);

    const render = (blocks) =>
        [head, ...blocks.map((b) => `---\n\n**${b.label}**\n\n${b.text}`), `---\n\n${tail}`].join('\n\n');

    let markdown = render(readings);
    if (markdown.length <= MAX_MARKDOWN_CHARS) return { markdown, truncated: false };

    // Over budget: trim each reading at paragraph boundaries, giving later readings an equal share of what's left.
    const note = '_(continued in the LiturgyApp)_';
    const overhead = render(readings.map((r) => ({ ...r, text: '' }))).length;
    let remaining = MAX_MARKDOWN_CHARS - overhead;
    const fitted = readings.map((r, i) => {
        const share = Math.floor(remaining / (readings.length - i));
        const { text, truncated } = fitParagraphs(r.text, Math.max(0, share - note.length - 2));
        const out = truncated ? `${text}${text ? '\n\n' : ''}${note}` : text;
        remaining -= out.length;
        return { ...r, text: out };
    });
    markdown = render(fitted);
    return { markdown, truncated: true };
}

async function generateLiturgyBrief() {
    const data = parseLiturgyJson(await runLiturgyScript());
    const { dateIso, dateLabel, sections } = data || {};
    if (!sections || !Object.values(sections).some((v) => v && String(v).trim())) {
        throw new Error('daily_liturgy.py --json returned an empty liturgy.');
    }

    const { markdown, truncated } = buildLiturgyMarkdown(sections);

    return {
        title: `Daily Liturgy — ${dateLabel || dateIso || ''}`.trim(),
        markdown,
        payload: {
            briefDate: dateIso,
            dateIso,
            dateLabel,
            source: 'liturgy_app',
            hasCac: Boolean(sections?.cac),
            rawSections: sections,
            truncated,
        },
    };
}

module.exports = { generateLiturgyBrief, buildLiturgyMarkdown };
