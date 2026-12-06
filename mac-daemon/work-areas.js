'use strict';

/**
 * CommonJS port of render-webapp/src/lib/workAreas.ts — keep the two in sync.
 * Adds getAreaEmoji() for Slack HQ headers.
 */

const AREA_PREFIX = 'area:';

function formatAreaListName(id) {
    return `${AREA_PREFIX}${id}`;
}

const WORK_AREAS = [
    {
        id: 'coding',
        name: 'Coding & Apps',
        color: '#8B5CF6',
        description: 'App features, bugs, scripts, servers, databases, AI workflows',
    },
    {
        id: 'emails',
        name: 'Emails',
        color: '#3B82F6',
        description: 'Email replies, inbox follow-ups, sending messages by email',
    },
    {
        id: 'slack',
        name: 'Slack',
        color: '#E11D48',
        description: 'Slack messages, DMs, threads, huddles, and team pings',
    },
    {
        id: 'calls',
        name: 'Phone Calls & Outreach',
        color: '#10B981',
        description: 'Phone calls, texts, and checking in with people',
    },
    {
        id: 'admin',
        name: 'Admin & Finance',
        color: '#F59E0B',
        description: 'Gusto, Stripe, budgets, banking, HR, sign-ups, operations',
    },
    {
        id: 'research',
        name: 'Research & Review',
        color: '#06B6D4',
        description: 'Looking things up, analyzing data/metrics, reviewing docs/spreadsheets, grants',
    },
    {
        id: 'writing',
        name: 'Writing & Content',
        color: '#EC4899',
        description: 'Handouts, SOPs, book/memoir, drafts, curriculum, scripts',
    },
    {
        id: 'personal',
        name: 'Errands & Personal',
        color: '#14B8A6',
        description: 'Home, errands, personal life, health, quotes/reflections',
    },
    {
        id: 'other',
        name: 'Other',
        color: '#64748B',
        description: 'Everything else',
    },
];

const AREA_EMOJI = {
    coding: '💻',
    emails: '📧',
    slack: '💬',
    calls: '📞',
    admin: '🧾',
    research: '🔎',
    writing: '✍️',
    personal: '🏠',
    other: '📌',
};

function getAreaEmoji(id) {
    return AREA_EMOJI[id] || AREA_EMOJI.other;
}

const LEGACY_LIST_NAMES = new Set(['', 'general', 'personal', 'first shift', 'football']);

function getWorkAreaById(id) {
    return WORK_AREAS.find((a) => a.id === id) || WORK_AREAS[WORK_AREAS.length - 1];
}

function parseStoredWorkArea(listName) {
    const raw = String(listName || '').trim();
    if (!raw) return null;
    const lower = raw.toLowerCase();

    if (lower.startsWith(AREA_PREFIX)) {
        const candidate = lower.slice(AREA_PREFIX.length).trim();
        if (WORK_AREAS.some((a) => a.id === candidate)) {
            return candidate;
        }
        return null;
    }

    if (LEGACY_LIST_NAMES.has(lower)) {
        return null;
    }

    const byId = WORK_AREAS.find((a) => a.id === lower);
    if (byId) return byId.id;

    const byName = WORK_AREAS.find((a) => a.name.toLowerCase() === lower);
    if (byName) return byName.id;

    return null;
}

const LEADING_VERB_PATTERNS = {
    calls: /^(call|phone|ring|dial|text|sms|reach out|follow up with|check (up|in) with|connect with|talk to|speak (to|with))\b/i,
    slack: /^(slack|dm|ping|message .* on slack)\b/i,
    emails: /^(email|e-mail|reply to|respond to|send .*email|follow up on .*intro)/i,
    coding: /^(code|build|develop|fix|deploy|refactor|export .*pathways|have the app|create a feedback loop|add our own jobs)/i,
    admin: /^(update the budget|provide a valid bank|sign up|get everyone signed up|approve|pay|submit|file)\b/i,
    research: /^(look up|look at|research|analyze|analyse|identify metrics|review .*spreadsheet|audit|compare|investigate|https?:\/\/)/i,
    writing: /^(write|draft|outline|create .*handout)/i,
};

const AREA_KEYWORDS = {
    coding: [
        /\bcode\b/i,
        /\bcoding\b/i,
        /\bapp\b/i,
        /\bandroid\b/i,
        /\bios\b/i,
        /\bwebapp\b/i,
        /\bwebsite\b/i,
        /\bserver\b/i,
        /\bdatabase\b/i,
        /\bapi\b/i,
        /\bgithub\b/i,
        /\bdeploy\b/i,
        /\bscript\b/i,
        /\bantigravity\b/i,
        /\bclaude\b/i,
        /\bbug\b/i,
        /\brefactor\b/i,
        /\bbriefcase\b/i,
        /\bskillcat\b/i,
        /\bfeedback loop\b/i,
        /\bagent\b/i,
        /\bletterly\b/i,
    ],
    emails: [
        /\bemail\b/i,
        /\be-mail\b/i,
        /\bgmail\b/i,
        /\binbox\b/i,
        /\breply to\b/i,
        /\brespond to\b/i,
        /\bintroduction\b/i,
        /\bpartnership\b/i,
    ],
    slack: [/\bslack\b/i, /\bhuddle\b/i, /\bdm\b/i, /\bthread\b/i, /\bping\b/i],
    calls: [
        /\bcall\b/i,
        /\bphone\b/i,
        /\bvoicemail\b/i,
        /\btext\b/i,
        /\bsms\b/i,
        /\breach out\b/i,
        /\bconnect with\b/i,
        /\bcheck up with\b/i,
        /\bcheck in with\b/i,
        /\btalk to\b/i,
    ],
    admin: [
        /\bgusto\b/i,
        /\bstripe\b/i,
        /\bbank account\b/i,
        /\bbudget\b/i,
        /\binvoice\b/i,
        /\breceipt\b/i,
        /\bpayroll\b/i,
        /\btime off\b/i,
        /\bpto\b/i,
        /\bdebit card\b/i,
        /\bcredit card\b/i,
        /\btax\b/i,
        /\binsurance\b/i,
        /\bsign up\b/i,
        /\bsigned up\b/i,
        /\bregister\b/i,
        /\bsubscription\b/i,
        /\bexpense\b/i,
    ],
    research: [
        /\blook up\b/i,
        /\blook at\b/i,
        /\bresearch\b/i,
        /\banalyze\b/i,
        /\banalyse\b/i,
        /\breview\b/i,
        /\baudit\b/i,
        /\bspreadsheet\b/i,
        /\bmetrics\b/i,
        /\bwaitlist\b/i,
        /\bgrant\b/i,
        /https?:\/\//i,
        /\bcompare\b/i,
        /\binvestigate\b/i,
    ],
    writing: [
        /\bwrite\b/i,
        /\bdraft\b/i,
        /\bhandout\b/i,
        /\bhandouts\b/i,
        /\bsop\b/i,
        /\bmemoir\b/i,
        /\bbook\b/i,
        /\bblog\b/i,
        /\bcurriculum\b/i,
        /\bslides\b/i,
        /\bproposal\b/i,
        /\bnewsletter\b/i,
        /\boutline\b/i,
    ],
    personal: [
        /\bgroceries\b/i,
        /\bgrocery\b/i,
        /\bbuy\b/i,
        /\border\b/i,
        /\bclean\b/i,
        /\bvet\b/i,
        /\bdoctor\b/i,
        /\bdentist\b/i,
        /\berrand\b/i,
        /\bhome\b/i,
        /\bhouse\b/i,
        /\bfamily\b/i,
        /\bmeditation\b/i,
        /\bquote\b/i,
        /\bpeace\b/i,
        /\bsoccer field\b/i,
        /\bamazon\b/i,
        /\bups store\b/i,
        /\bmoon gate\b/i,
    ],
};

/**
 * Classify a task into a Work Area. Accepts either the webapp shape ({ listName }) or a raw
 * Supabase row ({ list_name }).
 */
function classifyTaskArea(task = {}) {
    const stored = parseStoredWorkArea(task.listName ?? task.list_name);
    if (stored) {
        return getWorkAreaById(stored);
    }

    if (String(task.source || '').toLowerCase().includes('slack')) {
        return getWorkAreaById('slack');
    }

    const title = String(task.title || '').trim();
    const description = String(task.description || '').trim();

    const scores = {
        coding: 0,
        emails: 0,
        slack: 0,
        calls: 0,
        admin: 0,
        research: 0,
        writing: 0,
        personal: 0,
    };

    for (const area of WORK_AREAS) {
        if (area.id === 'other') continue;
        const areaId = area.id;

        const leadingPattern = LEADING_VERB_PATTERNS[areaId];
        if (leadingPattern && leadingPattern.test(title)) {
            scores[areaId] += 10;
        }

        for (const kw of AREA_KEYWORDS[areaId]) {
            if (kw.test(title)) {
                scores[areaId] += 4;
            }
            if (description && kw.test(description)) {
                scores[areaId] += 1;
            }
        }
    }

    if (task.source === 'email') {
        scores.emails += 3;
    }
    if (task.source === 'slack') {
        scores.slack += 3;
    }

    let bestAreaId = 'other';
    let maxScore = 0;

    for (const area of WORK_AREAS) {
        if (area.id === 'other') continue;
        const score = scores[area.id];
        if (score > maxScore) {
            maxScore = score;
            bestAreaId = area.id;
        }
    }

    return getWorkAreaById(bestAreaId);
}

module.exports = {
    WORK_AREAS,
    AREA_PREFIX,
    AREA_EMOJI,
    formatAreaListName,
    getWorkAreaById,
    parseStoredWorkArea,
    classifyTaskArea,
    getAreaEmoji,
};
