// Turn90 center-event & staff out-of-office follow-ups.
// Reads ended events from Turn90 center/travel/staff calendars (justin@turnninety.com only),
// drops routine noise deterministically, asks Gemini ONCE per run which events deserve a
// check-in, and stages each as a Needs You Slack approval card (never sends directly).

const { getTurn90StaffAndCenterEvents } = require('./google');
const { callGeminiWithRetry } = require('./gemini-helper');
const { supabase } = require('./supabase');

const JUSTIN_EMAIL = 'justin@turnninety.com';
const STATE_CAP = 500;
const MAX_CANDIDATES_PER_RUN = 60;
const SUPABASE_LOOKBACK_DAYS = 7;

const CENTER_LEADS = [
    { center: 'Charleston (CHS)', lead: 'TB', fullName: 'Terrence Brown' },
    { center: 'Columbia (COLA)', lead: 'Terrance Ferrell', fullName: 'Terrance Ferrell' },
    { center: 'Spartanburg (SPB)', lead: 'Matt', fullName: 'Matt Carlisle' },
];

const ROUTINE_CLASS_RE =
    /^(class(\s+q[1-4])?|q[1-4](\s+class)?|lab(\s+training)?|tee\s+q2\s+training|first\s+shift\s*\|\s*q2.*|no\s+class|data|lunch|prep|focus)$/i;
const HOLD_RE = /^hold\b/i;
const PTO_RE = /\b(pto|vacation|sick|day\s+off|holiday|thanksgiving)\b/i;
const OFF_REMOTE_RE = /^[a-z]+\s+(off|remote)\b/i;
const ROUTINE_CM_RE = /\b(cm|case\s+management|resume|apricot|scthrive|turn90\s+consultation)\b/i;
const PARTICIPANT_CM_TITLE_RE = /^([a-z]+\s+){1,2}cm$/i;
const INTERNAL_MEETING_RE = /\b(l10|standing\s+meeting|all[- ]staff|supervision)\b/i;
const JUSTIN_TITLE_RE = /^justin\b/i;

function isNoiseTurn90Event(ev) {
    const summary = String(ev?.summary || '').trim();
    if (!summary) return true;
    if (ROUTINE_CLASS_RE.test(summary)) return true;
    if (HOLD_RE.test(summary) || PTO_RE.test(summary) || OFF_REMOTE_RE.test(summary)) return true;
    if (PARTICIPANT_CM_TITLE_RE.test(summary) || /\bturn90\s+consultation\b/i.test(summary)) return true;

    const onCenterOrTravel = (ev.calendarSources || []).some((c) => c && c.isCenterCalendar);
    if (!onCenterOrTravel && ROUTINE_CM_RE.test(summary)) return true;

    if (INTERNAL_MEETING_RE.test(summary)) return true;

    if (JUSTIN_TITLE_RE.test(summary)) return true;
    const justinAccepted = (ev.attendees || []).some(
        (a) => String(a?.email || '').toLowerCase() === JUSTIN_EMAIL && a.responseStatus === 'accepted'
    );
    if (justinAccepted) return true;

    return false;
}

function loadStaffDirectory() {
    try {
        const rules = require('./tagging-rules.json');
        return (rules.people || []).map((p) => ({
            name: p.label || p.fullName,
            fullName: p.fullName || p.label,
            keywords: p.keywords || [],
        }));
    } catch (e) {
        return [];
    }
}

async function getStagedCalendarKeys() {
    const keys = new Set();
    try {
        const since = new Date(Date.now() - SUPABASE_LOOKBACK_DAYS * 86400_000).toISOString();
        const { data, error } = await supabase
            .from('agent_jobs')
            .select('output_payload')
            .eq('job_type', 'slack_message')
            .gte('created_at', since)
            .order('created_at', { ascending: false })
            .limit(1000);
        if (error) throw error;
        for (const row of data || []) {
            const k = row?.output_payload?.calendarEventKey;
            if (k) keys.add(String(k));
        }
    } catch (e) {
        console.warn('[Turn90 Calendar] Could not read agent_jobs for dedupe:', e.message || e);
    }
    return keys;
}

function rememberKeys(state, keys) {
    const existing = Array.isArray(state.processedCalendarFollowups) ? state.processedCalendarFollowups.map(String) : [];
    const merged = Array.from(new Set([...existing, ...keys.map(String)]));
    state.processedCalendarFollowups = merged.slice(-STATE_CAP);
}

function parseJsonLoose(text) {
    let t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
        return JSON.parse(t);
    } catch (e) {
        const m = t.match(/\{[\s\S]*\}/);
        if (m) {
            try { return JSON.parse(m[0]); } catch (_) {}
        }
    }
    return null;
}

function compactEvent(ev) {
    return {
        dedupeKey: ev.dedupeKey,
        summary: ev.summary,
        description: String(ev.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500),
        location: ev.location,
        eventType: ev.eventType,
        start: ev.start?.dateTime || ev.start?.date,
        end: ev.end?.dateTime || ev.end?.date,
        isAllDay: ev.isAllDay,
        creatorEmail: ev.creatorEmail,
        organizerEmail: ev.organizerEmail,
        attendees: (ev.attendees || []).map((a) => ({ email: a.email, name: a.displayName, response: a.responseStatus })),
        calendars: (ev.calendarSources || []).map((c) => ({
            name: c.summary,
            type: c.isCenterCalendar ? 'center_or_travel' : 'staff',
            staffEmail: c.staffEmail,
        })),
    };
}

function buildPrompt(candidates, staff) {
    return `You are triaging Turn90 calendar events that have ALREADY ENDED, to decide which ones Justin (Turn90 leader) should follow up on with a staff member via Slack.

STAFF DIRECTORY (use these names for recipientName):
${JSON.stringify(staff)}

CENTER DEFAULT LEADS:
${JSON.stringify(CENTER_LEADS)}

RULES
- qualifies=true ONLY for:
  a) Center-Level Events at CHS/COLA/SPB: tours, outside visitors, guest speakers or workshops, employer visits, graduations, community events. category = "center_event".
  b) Staff Out-of-Office / External Meetings: Statewide Travel, off-site partner/employer/agency meetings, external outreach, or work outOfOffice meetings. category = "out_of_office_meeting".
- qualifies=false for personal PTO, doctor/personal appointments, routine internal 1-on-1s, routine classes, internal staff meetings, or anything ambiguous or trivial.
- recipientName: the Turn90 staff member to check in with. Prefer staff explicitly named in the title; else the staff calendar owner or a non-Justin @turnninety.com creator/attendee (map the email to a directory name); else the center's default lead. NEVER Justin.
- messageText: 1-2 short, natural sentences in Justin's direct, supportive first-person voice asking how it went and whether any follow-up is needed. Reference the event specifically. ZERO exclamation marks. No greeting fluff, no sign-off.

Return ONLY JSON: { "items": [ { "dedupeKey": string, "qualifies": boolean, "category": "center_event" | "out_of_office_meeting" | null, "recipientName": string | null, "messageText": string | null } ] }
Include exactly one item per input event, echoing its dedupeKey.

EVENTS:
${JSON.stringify(candidates.map(compactEvent))}`;
}

async function processTurn90CalendarFollowups(state) {
    const events = await getTurn90StaffAndCenterEvents({ lookbackHours: 36 });
    const checked = events.length;

    const processed = new Set((state.processedCalendarFollowups || []).map(String));
    let candidates = events.filter((ev) => !isNoiseTurn90Event(ev) && !processed.has(ev.dedupeKey));

    if (candidates.length > 0) {
        const staged = await getStagedCalendarKeys();
        candidates = candidates.filter((ev) => !staged.has(ev.dedupeKey));
    }

    if (candidates.length === 0) {
        return { checked, candidates: 0, staged: 0 };
    }

    // Keep the single Gemini call bounded; anything beyond the cap is picked up next hour.
    const batch = candidates.slice(0, MAX_CANDIDATES_PER_RUN);

    const response = await callGeminiWithRetry({
        model: 'gemini-3.8-flash',
        contents: buildPrompt(batch, loadStaffDirectory()),
        config: { temperature: 0.2, responseMimeType: 'application/json' },
    });
    const parsed = response ? parseJsonLoose(response.text || '') : null;
    if (!parsed || !Array.isArray(parsed.items)) {
        // Don't mark as processed — retry next hour while still inside the lookback window.
        console.warn('[Turn90 Calendar] Gemini returned no usable items; will retry next run.');
        return { checked, candidates: batch.length, staged: 0 };
    }

    const { stageSlackApprovalCard } = require('./agent-worker');
    const byKey = new Map(batch.map((ev) => [ev.dedupeKey, ev]));
    let stagedCount = 0;

    for (const item of parsed.items) {
        if (!item || item.qualifies !== true) continue;
        const ev = byKey.get(String(item.dedupeKey || ''));
        if (!ev) continue;
        const recipientName = String(item.recipientName || '').trim();
        const messageText = String(item.messageText || '').replace(/!+/g, '.').trim();
        if (!recipientName || !messageText || /\bjustin\b/i.test(recipientName)) continue;
        const category = item.category === 'center_event' ? 'center_event' : 'out_of_office_meeting';

        try {
            const id = await stageSlackApprovalCard({
                recipientQuery: recipientName,
                messageText,
                title: 'Slack ' + recipientName + ': ' + ev.summary,
                sourceJobId: null,
                extraPayload: {
                    source: 'turn90_calendar_followup',
                    category,
                    calendarEventKey: ev.dedupeKey,
                    eventSummary: ev.summary,
                    eventEnd: ev.end,
                    calendars: ev.calendarSources.map((c) => c.summary),
                },
            });
            if (id) stagedCount++;
        } catch (e) {
            console.error(`[Turn90 Calendar] Failed to stage card for "${ev.summary}":`, e.message || e);
        }
    }

    rememberKeys(state, batch.map((ev) => ev.dedupeKey));
    return { checked, candidates: batch.length, staged: stagedCount };
}

module.exports = { processTurn90CalendarFollowups, isNoiseTurn90Event };
