const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase, syncTaskToSupabase } = require('./supabase');
const { callGeminiWithRetry, getGeminiMonthlyBudgetStatus } = require('./gemini-helper');
const { hasGmailSendScope, sendGmailEmail } = require('./google');
const { isLeadOceanConfigured, searchPeople, enrichPerson } = require('./leadocean');
const {
  isRerunMcpConfigured,
  triggerRerunWebhook,
  callRerunMcpTool,
  parseRerunEmailDraft,
  maybeMirrorSynapseSprintToRerun,
} = require('./rerun');
const fs = require('fs');
const { readFileSafe } = require('./icloud-fs');
const { resolveSlackRecipient, sendSlackMessageToRecipient } = require('./slack');
const { addReminder } = require('./reminders');
const { generateDailyTrainingBrief } = require('./training-brief');
const { drainPendingHitlQuestions } = require('./hitl-qa');
const { generateL10Brief, buildL10HitlItems, L10_SCOPES } = require('./l10-brief');
const { generateLiturgyBrief } = require('./liturgy-brief');
const { generateFridayAdminBrief } = require('./friday-admin-brief');
const { generateFridayLscmiBrief } = require('./friday-lscmi-brief');
const { sendApprovedSocialReply, BANNED_TERMS_RE: SOCIAL_BANNED_TERMS_RE } = require('./social-responder');
const { handleKnowledgePromoteDraft, executeKnowledgePromote, fixSttSpellings } = require('./knowledge-promote');
const { REPO_MAP, runCodeChangeJob, approveCodeChangeJob, estimateCodeChangeCredits } = require('./code-runner');
const { isAppSumoScoutJob } = require('./trello-sync');
const { execFileSync } = require('child_process');
const {
  todayEastern,
  TRAINER_DAILY_BRIEFS_DIR,
  insertNote,
  appendToL10Agenda,
  writeTrainingTranscript,
} = require('./vault-notes');
const { appendCoachingRule, normalizeRuleScope } = require('./coaching-rules');
const approvalQueue = require('./approval-queue');
const {
  isHostinger843fcConfigured,
  isRobinReachConfigured,
  publishToHostinger843fc,
  scheduleIncrementalRobinReach,
  draftBlogPostFromBrief,
} = require('./publishing');

const CLAUDE_CODE_BIN = '/Users/justinevans/.local/bin/claude';
const ANTIGRAVITY_API_BIN = '/Users/justinevans/.gemini/antigravity/bin/agentapi';
const LETTERLY_TOKENS_PATH = path.join(__dirname, 'token_letterly.json');

const TURN90_SQLITE_DB_PATH = '/Users/justinevans/Desktop/Turn90/docs/lscmi/audio-interview-app/data/app_database.sqlite';
const HITL_FEEDBACK_LOG_PATH =
  '/Users/justinevans/Desktop/Training-Agent/.agents/skills/turn90-synapse-trainer/references/hitl-feedback-log.md';
const HITL_DECISIONS = new Set(['approve', 'override', 'flag_retrain']);

const POLL_INTERVAL_MS = 15000;
const HEARTBEAT_INTERVAL_MS = 60000;

let workerStarted = false;
let missingTableWarned = false;
let isDraining = false;
let codeChangeRunning = false;
const inFlightIds = new Set();

function isMissingTableError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err.details || err.hint || err || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('Could not find the table') ||
    msg.includes('does not exist') ||
    msg.includes('relation "public.agent_')
  );
}

function logMissingSchemaOnce(err) {
  if (!missingTableWarned) {
    missingTableWarned = true;
    console.warn(
      '[Agent Worker] Waiting for Supabase tables (agent_ventures, agent_jobs, agent_settings). ' +
        'Run supabase/agent_schema.sql in your Supabase SQL Editor to activate autonomous agents.',
      err?.message || ''
    );
  }
}

function parseJsonFromGemini(text) {
  if (!text || typeof text !== 'string') return null;
  let cleaned = text.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {
        // continue
      }
    }
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      try {
        return JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
      } catch {
        // continue
      }
    }
  }
  return null;
}

async function generateTextWithGemini(prompt, { useSearch = false, temperature = 0.35 } = {}) {
  const options = {
    model: 'gemini-3.8-flash',
    contents: prompt,
    config: {
      temperature,
      ...(useSearch ? { tools: [{ googleSearch: {} }] } : {}),
    },
  };

  try {
    const res = await callGeminiWithRetry(options, 2);
    if (res && res.text) return res.text;
  } catch (err) {
    if (useSearch) {
      console.warn('[Agent Worker] Google Search grounding failed, falling back to standard Gemini:', err?.message || err);
      const fallbackRes = await callGeminiWithRetry(
        {
          model: 'gemini-3.8-flash',
          contents: prompt,
          config: { temperature },
        },
        2
      );
      if (fallbackRes && fallbackRes.text) return fallbackRes.text;
    } else {
      throw err;
    }
  }
  throw new Error('Gemini returned an empty response or credits are exhausted.');
}

async function getAgentSettings() {
  if (!supabase) return null;
  const { data, error } = await supabase.from('agent_settings').select('*').eq('id', 'default').maybeSingle();
  if (error) {
    if (isMissingTableError(error)) {
      logMissingSchemaOnce(error);
      return null;
    }
    return null;
  }
  return data;
}

async function getVentureById(ventureId) {
  if (!supabase || !ventureId) return null;
  const { data } = await supabase.from('agent_ventures').select('*').eq('id', ventureId).maybeSingle();
  return data || null;
}

async function getProjectById(projectId) {
  if (!supabase || !projectId) return null;
  const { data } = await supabase.from('projects').select('*').eq('id', projectId).maybeSingle();
  return data || null;
}

async function getTaskById(taskId) {
  if (!supabase || !taskId) return null;
  const { data } = await supabase.from('tasks').select('*').eq('id', taskId).maybeSingle();
  return data || null;
}

// Deliverables are saved to Apple Notes (never Supabase/Render).
async function saveDeliverableNote({ title, content, folder, source = 'ai_ceo' }) {
  if (!content) return null;
  const note = await insertNote({
    title: String(title || 'AI Agent Deliverable').trim().slice(0, 180) || 'AI Agent Deliverable',
    content: String(content),
    folder: String(folder || 'AI CEO').trim() || 'AI CEO',
    source,
  });
  if (!note) console.error('[Agent Worker] Failed saving deliverable to Apple Notes.');
  return note;
}

const FALLBACK_CALENDAR_PATH = path.join(__dirname, '..', 'render-webapp', 'src', 'lib', 'fallback-calendar.json');
const MAX_HEARTBEAT_CALENDAR_EVENTS = 60;

function readLiveCalendarEvents() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FALLBACK_CALENDAR_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(0, MAX_HEARTBEAT_CALENDAR_EVENTS) : null;
  } catch (_) {
    // null (not []) so the webapp keeps its own fallback instead of blanking the timeline
    return null;
  }
}

function safeGeminiBudgetStatus() {
  try {
    return getGeminiMonthlyBudgetStatus();
  } catch (err) {
    return { error: err.message };
  }
}

async function updateDaemonHeartbeat() {
  if (!supabase) return;
  try {
    const gmailStatus = hasGmailSendScope();
    const capabilities = {
      gmailSendReady: gmailStatus.ready,
      gmailTokenFile: gmailStatus.tokenFile,
      leadoceanConfigured: isLeadOceanConfigured(),
      rerunMcpConfigured: isRerunMcpConfigured(),
      geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
      slackReady: Boolean((process.env.SLACK_USER_TOKEN || '').trim()),
      letterlyReady:
        fs.existsSync(LETTERLY_TOKENS_PATH) || Boolean((process.env.LETTERLY_ACCESS_TOKEN || '').trim()),
      claudeCodeReady: fs.existsSync(CLAUDE_CODE_BIN),
      antigravityApiReady: fs.existsSync(ANTIGRAVITY_API_BIN),
      calendarEvents: readLiveCalendarEvents(),
      geminiBudget: safeGeminiBudgetStatus(),
      hostinger843fcConfigured: isHostinger843fcConfigured(),
      robinReachConfigured: isRobinReachConfigured(),
    };

    const { error } = await supabase.from('agent_settings').upsert(
      {
        id: 'default',
        daemon_heartbeat_at: new Date().toISOString(),
        daemon_capabilities: capabilities,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' }
    );

    if (error) {
      if (isMissingTableError(error)) {
        logMissingSchemaOnce(error);
      } else {
        console.warn('[Agent Worker] Heartbeat update warning:', error.message);
      }
    } else {
      missingTableWarned = false;
    }
  } catch (err) {
    if (isMissingTableError(err)) logMissingSchemaOnce(err);
  }
}

function buildFeedbackSection(job) {
  if (!job.revision_feedback || !String(job.revision_feedback).trim()) return '';
  return `\n\nREVISION FEEDBACK FROM HUMAN FOUNDER (HIGHEST PRIORITY — APPLY THESE CHANGES):\n${job.revision_feedback.trim()}\n`;
}

// ---------------------------------------------------------------------------
// 843FC policy: NEVER generate, queue, or suggest cold outreach emails for 843FC.
// Warm / requested sample messages (Slack DMs, follow-up replies, partner check-ins)
// are still drafted as needs_approval cards for 1-click approval.
// ---------------------------------------------------------------------------
const FC843_PATTERN = /\b843\s*-?\s*fc\b/i;
const FC843_SKIP_NOTE = '843FC cold emails disabled';
const FC843_SPONSOR_SKIP_NOTE = '843FC sponsor proposals disabled';
const SPONSOR_PROPOSAL_RE = /\b(sponsor|sponsors|sponsorship|sponsorships|sponsor_prospects)\b/i;
const COLD_EMAIL_JOB_TYPES = new Set(['lead_search', 'email_outreach']);

function mentions843fc(...values) {
  return values.some((v) => {
    if (!v) return false;
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    return FC843_PATTERN.test(text);
  });
}

function is843fcJob(job, venture, project = null) {
  const payload = job?.output_payload || {};
  return mentions843fc(
    job?.title,
    job?.prompt,
    payload.ventureName,
    payload.company,
    payload.folder,
    venture?.name,
    venture?.slug,
    venture?.idea_prompt,
    venture?.target_audience,
    project?.name
  );
}

/** Warm = explicitly requested reply / follow-up / partner check-in (not prospecting a stranger). */
function isWarmOutreach(job) {
  const payload = job?.output_payload || {};
  return payload.isWarm === true || payload.outreachKind === 'warm' || payload.outreachKind === 'follow_up';
}

/**
 * True when this job would generate, queue or send a COLD outreach email for 843FC.
 * lead_search (prospecting → cold drafts) and non-warm email_outreach are blocked.
 */
function is843fcColdEmailBlocked(job, venture, project = null) {
  if (!job || !COLD_EMAIL_JOB_TYPES.has(job.job_type)) return false;
  if (job.job_type === 'email_outreach' && isWarmOutreach(job)) return false;
  return is843fcJob(job, venture, project);
}

/** True when this job would generate, propose, research or draft 843FC sponsors / sponsorship asks. */
function is843fcSponsorProposalBlocked(job, venture, project = null) {
  // Blog posts / social schedules are drafted under the no-sponsor-language rule (see publishing.js)
  // and their conversion footer mentions player scholarships, so they are never sponsor proposals.
  if (job?.job_type === 'blog_post' || job?.job_type === 'social_schedule') return false;
  // Social replies quote the inbound message verbatim (which may say "sponsor"); the outbound replyText
  // itself is validated against BANNED_TERMS_RE before sending.
  if (job?.job_type === 'social_reply') return false;
  if (!job || !is843fcJob(job, venture, project)) return false;
  if (job.job_type === 'code_change') {
    const specText = `${job?.title || ''} ${job?.prompt || ''} ${job?.output_payload?.verbatimSpec || ''}`;
    return SPONSOR_PROPOSAL_RE.test(specText);
  }
  return SPONSOR_PROPOSAL_RE.test(`${job?.title || ''} ${job?.prompt || ''} ${JSON.stringify(job?.output_payload || {})}`);
}

function build843fcPolicySection() {
  return '\n\nHARD POLICY: NEVER generate, queue, or suggest cold outreach emails (prospecting strangers, lead lists → emails) for 843FC (also written "843 FC" / "843fc"). For 843FC, only propose warm, requested messages — Slack DMs, follow-up replies, partner check-ins — which Justin approves with 1 click. NEVER generate, propose, research, or draft potential 843FC sponsors or sponsorship asks.\n';
}

async function markJobSkippedByPolicy(job, extra = {}) {
  const nowIso = new Date().toISOString();
  const skippedPolicy = extra.policy || FC843_SKIP_NOTE;
  console.log(`[Agent Worker] Policy skip (${skippedPolicy}): "${job.title}"`);
  await supabase
    .from('agent_jobs')
    .update({
      status: 'rejected',
      execution_error: '',
      execution_result: { action: 'skipped_by_policy', skippedPolicy, ...extra },
      updated_at: nowIso,
    })
    .eq('id', job.id);
}

async function handlePlanVenture(job, venture) {
  const ventureName = venture?.name || job.title || 'New Venture';
  const ideaPrompt = venture?.idea_prompt || job.prompt || job.title;
  const targetAudience = venture?.target_audience || '';
  const icpQuery = venture?.icp_query || '';

  const prompt = `You are the AI CEO for Justin Evans. Turn this venture/project idea into a sharp, practical execution plan.

Venture Name: ${ventureName}
Idea / Goal: ${ideaPrompt}
Target Audience Hint: ${targetAudience || 'Not specified — infer the highest-leverage ICP'}
LeadOcean ICP Query Hint: ${icpQuery || 'Not specified'}
${buildFeedbackSection(job)}${build843fcPolicySection()}

Return ONLY valid JSON matching this exact structure (no prose outside JSON):
{
  "strategyMarkdown": "# ${ventureName}\\n\\n## Positioning & Value Proposition\\n...\\n## Target Customer & Pricing\\n...\\n## 7-Day Launch Plan\\n...",
  "targetAudience": "Concise 1-sentence description of the primary buyer/audience",
  "icpQuery": "Short 2-5 word B2B search query suitable for LeadOcean people search (e.g. 'VP Operations healthcare' or 'HR Director manufacturing')",
  "humanTasks": [
    {
      "title": "Active imperative task title starting with a verb (no hashtags, no exclamation marks)",
      "estimatedMinutes": 15,
      "priority": "high",
      "notes": "Why this matters and the immediate first step"
    }
  ],
  "recommendedAgentJobs": [
    {
      "agentRole": "researcher",
      "jobType": "market_research",
      "title": "Competitor & Positioning Brief for ${ventureName}",
      "prompt": "Research top 5 competitors, pricing benchmarks, and SEO angles for ${ventureName}: ${ideaPrompt}"
    },
    {
      "agentRole": "content",
      "jobType": "content_draft",
      "title": "Launch Landing Copy & Outreach Playbook for ${ventureName}",
      "prompt": "Draft hero copy, value props, and 2 social launch posts for ${ventureName}"
    }
  ]
}

Provide 3-5 realistic humanTasks and 1-2 recommendedAgentJobs. NEVER propose or queue lead_search jobs unless Justin explicitly asks to search for leads.`;

  const rawText = await generateTextWithGemini(prompt, { useSearch: true, temperature: 0.35 });
  const parsed = parseJsonFromGemini(rawText);

  const strategyMarkdown =
    parsed?.strategyMarkdown ||
    `# ${ventureName} — AI CEO Plan\n\n${rawText}`;
  const resolvedAudience = parsed?.targetAudience || targetAudience;
  const resolvedIcp = parsed?.icpQuery || icpQuery || ventureName;
  const humanTasks = Array.isArray(parsed?.humanTasks)
    ? parsed.humanTasks.map((t) => ({
        title: String(t.title || '').replace(/!+/g, '').trim(),
        estimatedMinutes: Math.max(5, Math.min(120, Number(t.estimatedMinutes) || 15)),
        priority: ['high', 'medium', 'low'].includes(t.priority) ? t.priority : 'medium',
        notes: String(t.notes || '').trim(),
        selected: true,
      })).filter((t) => t.title)
    : [];

  const recommendedAgentJobs = Array.isArray(parsed?.recommendedAgentJobs)
    ? parsed.recommendedAgentJobs.map((j) => ({
        agentRole: j.agentRole || 'researcher',
        jobType: j.jobType || 'market_research',
        title: String(j.title || 'Follow-up Agent Task').trim(),
        prompt: String(j.prompt || ideaPrompt).trim(),
        selected: true,
      }))
    : [
        {
          agentRole: 'researcher',
          jobType: 'market_research',
          title: `Competitor & Market Brief: ${ventureName}`,
          prompt: `Research competitors, pricing, and messaging angles for ${ventureName}: ${ideaPrompt}`,
          selected: true,
        },
      ];

  const blocks843fcCold = is843fcJob(job, venture);
  const filteredAgentJobs = blocks843fcCold
    ? recommendedAgentJobs.filter((j) => !COLD_EMAIL_JOB_TYPES.has(j.jobType))
    : recommendedAgentJobs;

  if (venture?.id) {
    await supabase
      .from('agent_ventures')
      .update({
        strategy_markdown: strategyMarkdown,
        target_audience: resolvedAudience,
        icp_query: resolvedIcp,
        stage: 'active',
        updated_at: new Date().toISOString(),
      })
      .eq('id', venture.id);
  }

  return {
    output_markdown: strategyMarkdown,
    output_payload: {
      humanTasks,
      recommendedAgentJobs: filteredAgentJobs,
      icpQuery: resolvedIcp,
      targetAudience: resolvedAudience,
      ...(blocks843fcCold && filteredAgentJobs.length !== recommendedAgentJobs.length
        ? { skippedPolicy: FC843_SKIP_NOTE }
        : {}),
    },
  };
}

async function handleMarketResearch(job, venture) {
  const context = venture
    ? `Venture: ${venture.name}\nIdea: ${venture.idea_prompt}\nTarget Audience: ${venture.target_audience}\n`
    : '';
  const prompt = `You are a sharp Market & Competitor Research Analyst.
${context}Task: ${job.title}
Instructions: ${job.prompt || venture?.idea_prompt || job.title}
${buildFeedbackSection(job)}

Produce a clean, scannable Markdown brief covering:
1. **Top 3-5 Competitors / Alternatives** (name, positioning, pricing if public)
2. **Market Gaps & Differentiation Angle**
3. **Target Buyer Pain Points & Search Keywords**
4. **Recommended Immediate Next Move**

Keep it factual, specific, and actionable.`;

  const markdown = await generateTextWithGemini(prompt, { useSearch: true, temperature: 0.3 });
  return {
    output_markdown: markdown,
    output_payload: {
      topic: job.title,
      ventureName: venture?.name || '',
    },
  };
}

async function deriveLeadQuery(rawPrompt, venture) {
  const candidate = (rawPrompt || venture?.icp_query || venture?.target_audience || venture?.name || '').trim();
  if (candidate && candidate.length <= 55 && !candidate.includes('\n')) {
    return candidate;
  }
  const distilled = await generateTextWithGemini(
    `Distill this lead search request into a concise 2-5 word B2B job-title/industry search query for a people database (e.g. "VP Operations logistics" or "HR Director healthcare"). Return ONLY the 2-5 words with no quotes.\n\nRequest: ${candidate}\nVenture: ${venture?.idea_prompt || ''}`,
    { useSearch: false, temperature: 0.1 }
  );
  return distilled.replace(/["'`\n]/g, ' ').trim().slice(0, 60) || venture?.name || 'Founder';
}

function formatLeadsMarkdown(leads, query, provider, notice = '') {
  const header = `### Prospect Search Results (${provider === 'leadocean' ? 'LeadOcean Live Data' : 'Gemini Preview'})\n**Query:** \`${query}\` • **Found:** ${leads.length} leads\n`;
  const noteLine = notice ? `\n> ${notice}\n` : '';
  if (!leads.length) {
    return `${header}${noteLine}\nNo matching prospects were returned for this query. Try broadening the ICP query and revising.`;
  }

  const rows = leads
    .map((l, idx) => {
      const emailText = l.email || '—';
      const linkText = l.linkedinUrl ? `[LinkedIn](${l.linkedinUrl})` : '—';
      return `| ${idx + 1} | ${l.name || '—'} | ${l.title || '—'} | ${l.company || '—'} | ${emailText} | ${linkText} |`;
    })
    .join('\n');

  return `${header}${noteLine}\n| # | Name | Title | Company | Email | Profile |\n|---|---|---|---|---|---|${rows ? `\n${rows}` : ''}`;
}

async function handleLeadSearch(job, venture) {
  const rawGoal = [job.prompt, job.revision_feedback].filter(Boolean).join(' — ');
  const query = await deriveLeadQuery(rawGoal, venture);

  let leads = [];
  let provider = 'gemini_preview';
  let notice = '';
  let quota = null;

  if (isLeadOceanConfigured()) {
    const searchRes = await searchPeople({ q: query, limit: 8 });
    if (!searchRes.ok) {
      throw new Error(searchRes.error || 'LeadOcean search failed.');
    }
    provider = 'leadocean';
    quota = searchRes.quota || null;
    leads = (searchRes.people || []).slice(0, 8);

    // Enrich up to 5 leads missing emails
    let enrichedCount = 0;
    for (let i = 0; i < leads.length && enrichedCount < 5; i++) {
      const person = leads[i];
      if (!person.email && (person.linkedinUrl || person.id)) {
        enrichedCount++;
        const enriched = await enrichPerson({
          linkedin_url: person.linkedinUrl || undefined,
          person_id: person.id || undefined,
        });
        if (enriched.ok && enriched.person) {
          leads[i] = {
            ...person,
            ...enriched.person,
            email: enriched.person.email || person.email,
          };
        }
      }
    }
  } else {
    notice =
      'LeadOcean API key is not configured yet (`LEADOCEAN_API_KEY` in `mac-daemon/.env`), so this is a Gemini research preview. Add your LeadOcean API key for live verified B2B emails & enrichments.';
    const previewPrompt = `Identify 5 real organizations and decision-maker roles matching this target prospect query: "${query}".
Venture Context: ${venture ? `${venture.name} — ${venture.idea_prompt}` : job.prompt}
${buildFeedbackSection(job)}

Return ONLY valid JSON array of objects:
[
  {
    "name": "Contact or Role Placeholder if private",
    "title": "Exact Decision Maker Title",
    "company": "Real Company Name",
    "domain": "company.com",
    "email": "",
    "linkedinUrl": "",
    "location": "City, State"
  }
]
Leave "email" empty unless a public general contact email is verified on the company website.`;

    const previewText = await generateTextWithGemini(previewPrompt, { useSearch: true, temperature: 0.25 });
    const parsed = parseJsonFromGemini(previewText);
    if (Array.isArray(parsed)) {
      leads = parsed.map((item, idx) => ({
        id: `preview-${idx + 1}`,
        name: String(item.name || 'Decision Maker').trim(),
        title: String(item.title || '').trim(),
        company: String(item.company || '').trim(),
        domain: String(item.domain || '').trim(),
        email: String(item.email || '').trim(),
        linkedinUrl: String(item.linkedinUrl || '').trim(),
        location: String(item.location || '').trim(),
      }));
    }
  }

  const normalizedLeads = leads.map((l, idx) => ({
    ...l,
    id: l.id || `lead-${idx + 1}`,
    selected: Boolean(l.email),
  }));

  const markdown = formatLeadsMarkdown(normalizedLeads, query, provider, notice);
  return {
    output_markdown: markdown,
    output_payload: {
      query,
      provider,
      quota,
      leads: normalizedLeads,
    },
  };
}

async function handleEmailOutreach(job, venture) {
  const existing = job.output_payload || {};
  const to = String(existing.to || '').trim();
  const toName = String(existing.toName || '').trim();
  const company = String(existing.company || '').trim();
  const title = String(existing.title || '').trim();
  const linkedinUrl = String(existing.linkedinUrl || '').trim();

  const warm = isWarmOutreach(job);
  const prompt = `You are a top-performing B2B Outreach Copywriter writing on behalf of Justin Evans.
Write a crisp, human, high-reply-rate ${warm ? 'warm follow-up / check-in email to someone Justin already knows or who asked to hear from him' : 'cold outreach email'} (under 135 words, plain text, no hype, no exclamation points).${build843fcPolicySection()}

Venture Context: ${venture ? `${venture.name} — ${venture.idea_prompt}` : 'Personal/Business Outreach'}
Recipient Name: ${toName || 'Unknown'}
Recipient Title: ${title || 'Unknown'}
Company: ${company || 'Unknown'}
Recipient Email: ${to || 'Leave empty if not provided'}
Task Instructions: ${job.prompt || job.title}
${buildFeedbackSection(job)}

Return ONLY valid JSON:
{
  "to": "${to}",
  "subject": "Short specific subject line (3-7 words)",
  "body": "Plain text email body with greeting, personalized value hook, and simple low-friction CTA"
}`;

  const rawText = await generateTextWithGemini(prompt, { useSearch: Boolean(company), temperature: 0.4 });
  const parsed = parseJsonFromGemini(rawText);

  const finalTo = String(parsed?.to || to || '').trim();
  const subject = String(parsed?.subject || job.title || 'Quick question').trim();
  const body = String(parsed?.body || rawText).trim();

  const previewMarkdown = `**To:** ${finalTo || '_Enter recipient email before approving_'}\n**Subject:** ${subject}\n\n---\n\n${body}`;

  return {
    output_markdown: previewMarkdown,
    output_payload: {
      ...existing,
      to: finalTo,
      toName,
      company,
      title,
      linkedinUrl,
      subject,
      body,
      isEmail: true,
    },
  };
}

async function handleContentDraft(job, venture) {
  const prompt = `You are a Content & SEO Strategist writing for Justin Evans.
Venture: ${venture ? `${venture.name} — ${venture.idea_prompt}` : 'General'}
Target Audience: ${venture?.target_audience || 'General professionals'}
Assignment: ${job.title}
Instructions: ${job.prompt || job.title}
${buildFeedbackSection(job)}${build843fcPolicySection()}

Write a ready-to-publish Markdown draft (include suggested headline, hook/meta description if relevant, clear sections, and a concise CTA). Avoid generic AI fluff.`;

  const markdown = await generateTextWithGemini(prompt, { useSearch: true, temperature: 0.45 });
  return {
    output_markdown: markdown,
    output_payload: {
      ventureName: venture?.name || '',
      contentType: job.title,
    },
  };
}

async function handleBlogPostDraft(job, venture) {
  const existing = job.output_payload || {};
  const draft = await draftBlogPostFromBrief({
    title: existing.title || job.title,
    brief: [
      job.prompt || job.title,
      venture ? `Venture: ${venture.name} — ${venture.idea_prompt || ''}` : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    verbatimStory: existing.verbatimStory || '',
    tag: existing.tag || '843 FC',
    feedback: job.revision_feedback || '',
    generateTextWithGemini,
    parseJsonFromGemini,
  });
  const socialList = draft.robinReachPosts
    .map((p, i) => `${i + 1}. **${p.slotLabel}**\n${p.content}`)
    .join('\n\n');
  return {
    title: draft.title,
    output_markdown: `# ${draft.title}\n\n_/blog/${draft.slug} · ${draft.tag}_\n\n> ${draft.excerpt}\n\n${draft.contentMarkdown}\n\n---\n\n## RobinReach shares (spaced, scheduled on approval)\n\n${socialList}${
      draft.policyWarnings?.length ? `\n\n⚠️ Policy check flagged: ${draft.policyWarnings.join(', ')} — edit before approving.` : ''
    }`,
    output_payload: {
      ...existing,
      title: draft.title,
      slug: draft.slug,
      tag: draft.tag,
      excerpt: draft.excerpt,
      cover: draft.cover,
      contentHtml: draft.contentHtml,
      contentMarkdown: draft.contentMarkdown,
      robinReachPosts: draft.robinReachPosts,
      ...(draft.policyWarnings?.length ? { policyWarnings: draft.policyWarnings } : {}),
    },
  };
}

async function handleTaskAssist(job, venture) {
  const task = await getTaskById(job.source_task_id);
  const project = await getProjectById(job.project_id || task?.project_id);

  const taskTitle = task?.title || job.title;
  const taskDesc = task?.description || job.prompt || '';
  const projectContext = project ? `Project: ${project.name}\nGoal: ${project.goal || ''}\nRules: ${project.instructions || ''}` : '';

  const prompt = `You are Justin's autonomous execution assistant. Justin delegated this ToDo task to you so you can complete the heavy lifting and put a ready-to-approve deliverable in his "Needs You" inbox.

Task Title: ${taskTitle}
Task Notes/Context: ${taskDesc}
${projectContext}
${venture ? `Venture Context: ${venture.name} — ${venture.idea_prompt}` : ''}
Additional Instructions: ${job.prompt || ''}
${buildFeedbackSection(job)}${build843fcPolicySection()}

Decide if this task is primarily sending an email ("isEmail": true) or producing a research/plan/draft deliverable ("isEmail": false).
Return ONLY valid JSON:
{
  "isEmail": false,
  "to": "",
  "subject": "",
  "body": "",
  "deliverableMarkdown": "## Completed Draft / Action Plan\\n..."
}`;

  const rawText = await generateTextWithGemini(prompt, { useSearch: true, temperature: 0.3 });
  const parsed = parseJsonFromGemini(rawText);

  const isEmail = Boolean(parsed?.isEmail && (parsed?.subject || parsed?.body));
  const deliverableMarkdown = isEmail
    ? `**To:** ${parsed.to || '_Enter recipient email_'}\n**Subject:** ${parsed.subject}\n\n---\n\n${parsed.body}`
    : String(parsed?.deliverableMarkdown || rawText);

  return {
    output_markdown: deliverableMarkdown,
    output_payload: {
      isEmail,
      to: String(parsed?.to || '').trim(),
      subject: String(parsed?.subject || '').trim(),
      body: String(parsed?.body || '').trim(),
      sourceTaskTitle: taskTitle,
    },
  };
}

async function handleRerunCoworkerPrep(job, venture, settings) {
  const existing = job.output_payload || {};
  const coworkers = Array.isArray(settings?.rerun_coworkers) ? settings.rerun_coworkers : [];
  const matchedCoworker =
    coworkers.find((c) => c.id === existing.coworkerId || c.name === existing.coworkerName) || coworkers[0] || null;

  const webhookUrl = existing.rerunWebhookUrl || existing.webhookUrl || matchedCoworker?.webhookUrl || venture?.rerun_webhook_url || settings?.default_rerun_webhook_url || '';

  const prompt = `Prepare a crisp, structured task brief to hand off to an autonomous Rerun AI Coworker.
Coworker: ${existing.coworkerName || matchedCoworker?.name || 'Rerun Coworker'}
Role: ${matchedCoworker?.role || 'Operations & Execution'}
Venture: ${venture ? `${venture.name} — ${venture.idea_prompt}` : 'General'}
Requested Task: ${job.title}
Instructions: ${job.prompt || job.title}
${buildFeedbackSection(job)}

Return clear Markdown with:
1. **Objective**
2. **Inputs & Context**
3. **Expected Output / Callback Instructions**`;

  const markdown = await generateTextWithGemini(prompt, { useSearch: false, temperature: 0.3 });
  return {
    output_markdown: markdown,
    output_payload: {
      ...existing,
      coworkerId: existing.coworkerId || matchedCoworker?.id || '',
      coworkerName: existing.coworkerName || matchedCoworker?.name || 'Rerun Coworker',
      rerunWebhookUrl: webhookUrl,
    },
  };
}

// Slack drafts staged as 'queued' (e.g. from the webapp "Stage 1-Tap Staff Slack" button) only get their
// recipient resolved here. They ALWAYS land in 'needs_approval' — nothing is sent until Justin approves.
async function handleSlackMessagePrep(job) {
  const existing = job.output_payload || {};
  const recipientQuery = String(existing.recipientName || existing.recipientQuery || '').trim();
  const messageText = String(existing.messageText || job.prompt || '').trim();
  let resolved = { ok: false, userId: null, channelId: null, displayName: recipientQuery, handle: '', error: 'No recipient' };
  if (recipientQuery && !existing.slackUserId && !existing.slackChannelId) {
    resolved = await resolveSlackRecipient(recipientQuery);
  } else if (existing.slackUserId || existing.slackChannelId) {
    resolved = {
      ok: true,
      userId: existing.slackUserId || null,
      channelId: existing.slackChannelId || null,
      displayName: recipientQuery,
      handle: existing.slackHandle || '',
      error: null,
    };
  }
  const recipientName = resolved.displayName || recipientQuery || 'Staff member';
  return {
    output_markdown: `**Slack DM to:** ${recipientName}${resolved.ok ? '' : ' _(recipient not resolved — edit before approving)_'}\n\n---\n\n${messageText}`,
    output_payload: {
      ...existing,
      isSlack: true,
      recipientName,
      recipientQuery,
      slackUserId: resolved.userId || null,
      slackChannelId: resolved.channelId || null,
      slackHandle: resolved.handle || '',
      resolveError: resolved.ok ? null : resolved.error || 'unresolved',
      messageText,
    },
  };
}

/** Job types that send something external and therefore must NEVER run without Justin's explicit approval. */
const EXTERNAL_SEND_JOB_TYPES = new Set(['social_reply', 'slack_message', 'email_outreach', 'email_draft', 'blog_post', 'social_schedule', 'report_dispatch']);

/** False for any job that would send externally (e.g. social_reply) — those only run after 1-tap approval. */
function isAutoExecutableWithoutExternalSend(job) {
  if (!job || !job.job_type) return false;
  if (EXTERNAL_SEND_JOB_TYPES.has(job.job_type)) return false;
  const payload = job.output_payload || {};
  if (payload.isEmail || payload.isSlack || payload.isSocialReply) return false;
  return true;
}

// ---------------------------------------------------------------------------
// AppSumo Build-vs-Buy Scout → queued Claude Code builds
// ---------------------------------------------------------------------------
const APPSUMO_TARGET_REPOS = new Set(['todo', 'turn90', 'synapse', 'liturgy']);

/** Deterministic fallback: `- **<Name>** ...` bullets under the **Build Free With Claude Code** heading. */
function parseAppSumoBuildsFromMarkdown(markdown) {
  const text = String(markdown || '');
  const start = text.search(/\*\*Build Free With Claude Code\*\*/i);
  if (start === -1) return [];
  const headingLine = text.slice(start).split('\n')[0];
  // Same-line "None" / "None today" after the heading → nothing to build.
  if (/\*\*Build Free With Claude Code\*\*\s*[:—–-]?\s*_?none(\s+today)?\.?_?\s*$/i.test(headingLine)) return [];
  const lines = text.slice(start).split('\n').slice(1);
  const builds = [];
  let current = null;
  for (const line of lines) {
    // Stop at the next markdown heading / standalone bold section heading / horizontal rule.
    if (/^\s*(#{1,6}\s|\*\*[^*]+\*\*\s*:?\s*$|-{3,}\s*$)/.test(line)) break;
    if (!current && /^\s*([-*]\s+)?_?none(\s+today)?\.?_?\s*$/i.test(line)) return [];
    const bullet = line.match(/^\s*[-*]\s+\*\*(.+?)\*\*\s*[:—–-]?\s*(.*)$/);
    if (bullet) {
      const name = bullet[1].trim();
      if (/^none(\s+today)?\.?$/i.test(name)) return [];
      current = { name, title: name, targetRepo: 'todo', spec: [name, bullet[2].trim()].filter(Boolean).join(': ') };
      builds.push(current);
    } else if (current && line.trim()) {
      current.spec += `\n${line.trim()}`;
    }
  }
  return builds;
}

async function extractAppSumoBuilds(job) {
  const markdown = String(job.output_markdown || '');
  const feedback = String(job.revision_feedback || '').trim();
  const prompt = `You read an AppSumo Build-vs-Buy Scout report and extract ONLY the items listed under "Build Free With Claude Code" that Justin wants built.
${feedback ? `Justin's feedback on this card (apply it — drop, add, or modify items accordingly):\n"""${feedback.slice(-4000)}"""\n` : ''}
For each item return:
- "name": the item name as written.
- "title": a short build title (under 80 characters).
- "targetRepo": one of "todo", "turn90", "synapse", "liturgy":
  - "todo" for mac-daemon, render-webapp, Gmail, Trello, Slack HQ, or 843 FC tools/scripts.
  - "turn90" for Turn90 First Shift / Apricot / supervision reports / classroom evals.
  - "synapse" for the SYNAPSE mobile/Expo app.
  - "liturgy" for LiturgyApp.
- "spec": a complete, self-contained build spec for Claude Code (what to build, where, acceptance criteria), using only facts from the report.
If the section says "None" / "None today" or has no items, return {"builds": []}.

Return ONLY JSON: { "builds": [{ "name": "...", "title": "...", "targetRepo": "todo|turn90|synapse|liturgy", "spec": "..." }] }

REPORT:
"""${markdown.slice(0, 20000)}"""`;

  try {
    const res = await callGeminiWithRetry(
      { model: 'gemini-3.8-flash', contents: prompt, config: { temperature: 0.1, responseMimeType: 'application/json' } },
      2
    );
    const parsed = parseJsonFromGemini(res?.text || '');
    if (parsed && Array.isArray(parsed.builds)) {
      return parsed.builds
        .filter((b) => b && String(b.spec || '').trim() && String(b.title || b.name || '').trim())
        .map((b) => {
          const name = String(b.name || b.title).trim();
          return {
            name,
            title: String(b.title || name).trim(),
            targetRepo: APPSUMO_TARGET_REPOS.has(b.targetRepo) ? b.targetRepo : 'todo',
            spec: String(b.spec).trim(),
          };
        });
    }
    console.warn('[Agent Worker] AppSumo build extraction returned unusable JSON — using markdown fallback.');
  } catch (err) {
    console.warn('[Agent Worker] AppSumo build extraction failed — using markdown fallback:', err?.message || err);
  }
  return parseAppSumoBuildsFromMarkdown(markdown);
}

async function queueAppSumoScoutBuilds(currentJob) {
  const builds = await extractAppSumoBuilds(currentJob);
  if (builds.length === 0) {
    await markJobExecuted(currentJob.id, { action: 'appsumo_acknowledged', queuedCount: 0 });
    return;
  }

  // Idempotency: if this scout card already spawned code_change jobs, report those instead of re-inserting.
  const { data: existing, error: existingErr } = await supabase
    .from('agent_jobs')
    .select('id, title')
    .eq('job_type', 'code_change')
    .eq('output_payload->>sourceJobId', String(currentJob.id));
  if (existingErr) throw new Error(existingErr.message);

  let queuedTitles;
  let spawnedJobIds;
  if (existing && existing.length) {
    queuedTitles = existing.map((j) => j.title);
    spawnedJobIds = existing.map((j) => j.id);
  } else {
    const nowIso = new Date().toISOString();
    const rows = builds.map((b) => {
      const targetRepo = b.targetRepo || 'todo';
      return {
        id: crypto.randomUUID(),
        venture_id: currentJob.venture_id || null,
        project_id: currentJob.project_id || null,
        agent_role: 'builder',
        job_type: 'code_change',
        title: `AppSumo Build: ${b.title}`.slice(0, 180),
        prompt: b.spec,
        status: 'queued',
        output_payload: {
          targetRepo,
          verbatimSpec: b.spec,
          pushOnApprove: true,
          source: 'appsumo_scout',
          sourceJobId: currentJob.id,
          buildName: b.name,
          creditEstimate: estimateCodeChangeCredits({
            title: b.title,
            prompt: b.spec,
            output_payload: { targetRepo, verbatimSpec: b.spec },
          }),
        },
        created_at: nowIso,
        updated_at: nowIso,
      };
    });
    const { error: insErr } = await supabase.from('agent_jobs').insert(rows);
    if (insErr) throw new Error(insErr.message);
    queuedTitles = rows.map((r) => r.title);
    spawnedJobIds = rows.map((r) => r.id);
  }

  await markJobExecuted(currentJob.id, {
    action: 'appsumo_builds_queued',
    queuedCount: queuedTitles.length,
    queuedTitles,
    spawnedJobIds,
  });
  console.log(`[Agent Worker] AppSumo Scout: queued ${queuedTitles.length} Claude Code build(s) from job ${currentJob.id}.`);
  setImmediate(() => drainAgentJobs().catch(() => {}));
}

async function markJobExecuted(jobId, execution_result) {
  const nowIso = new Date().toISOString();
  await supabase
    .from('agent_jobs')
    .update({ status: 'executed', executed_at: nowIso, execution_error: '', execution_result, updated_at: nowIso })
    .eq('id', jobId);
}

async function markJobFailed(jobId, message) {
  await supabase
    .from('agent_jobs')
    .update({ status: 'failed', execution_error: String(message), updated_at: new Date().toISOString() })
    .eq('id', jobId);
}

// ---------------------------------------------------------------------------
// Training brief Human-in-the-Loop (HITL) review processing
// ---------------------------------------------------------------------------

/** SQL string literal: single quotes doubled, NUL bytes stripped. Passed to sqlite3 via execFileSync args (no shell). */
function sqlStringLiteral(value) {
  return `'${String(value ?? '').replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}

/**
 * Append a supervisor override to one Turn90 evaluation row. Idempotent: skips if the exact block is already present
 * (e.g. on Retry Execution). Returns true if a row was updated.
 */
function appendHitlOverrideToSqlite({ table, column, evalId, correction, dateStr }) {
  if (!['class_facilitation_evaluations', 'case_management_evaluations'].includes(table)) throw new Error('bad table');
  if (!['coaching_feedback', 'feedback'].includes(column)) throw new Error('bad column');
  const id = Number(evalId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`invalid evalId: ${evalId}`);
  if (!fs.existsSync(TURN90_SQLITE_DB_PATH)) throw new Error('Turn90 SQLite DB not found');

  const block = sqlStringLiteral(`\n\n---\n**Supervisor HITL Override (${dateStr}):** ${correction}`);
  const sql =
    `UPDATE ${table} SET ${column} = COALESCE(${column}, '') || ${block} ` +
    `WHERE id = ${id} AND instr(COALESCE(${column}, ''), ${block}) = 0; SELECT changes();`;
  const out = execFileSync('sqlite3', ['-cmd', '.timeout 5000', TURN90_SQLITE_DB_PATH, sql], {
    encoding: 'utf8',
    timeout: 20000,
  });
  return Number(String(out || '').trim().split('\n').pop()) > 0;
}

function oneLine(text, max = 280) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** All Turn90 eval row ids behind a HITL item (full-day classroom cards carry AM + PM ids in evalIds). */
function hitlTargetIds(raw) {
  return (Array.isArray(raw?.evalIds) && raw.evalIds.length ? raw.evalIds : [raw?.evalId])
    .map(Number)
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

function formatHitlEvalIds(item) {
  const targetIds = hitlTargetIds(item);
  return targetIds.length > 1 ? targetIds.map((id) => `#${id}`).join(', ') : `#${item.evalId}`;
}

function formatHitlLogEntry(item, kind, dateStr, overrideApplied) {
  const isClassroom = kind === 'classroom';
  const decisionLabel =
    item.decision === 'approve' ? 'Approved' : item.decision === 'override' ? 'Override' : 'Flagged for Coaching';
  const person = isClassroom ? item.facilitator : item.caseManager;
  const aiText = isClassroom ? item.coachingFeedback || item.summary : item.feedback || item.summary;
  const lines = [
    `### ${dateStr} — ${isClassroom ? 'Class Facilitation' : 'Case Management'} — ${decisionLabel}`,
    `- **Eval:** ${isClassroom ? 'class_facilitation_evaluations' : 'case_management_evaluations'} ${formatHitlEvalIds(item)}` +
      ` | **${isClassroom ? 'Facilitator' : 'Case Manager'}:** ${oneLine(person, 80) || 'unknown'}` +
      ` | **Location:** ${oneLine(item.location, 80) || 'unknown'} | **Session date:** ${oneLine(item.sessionDate, 20) || 'unknown'}`,
  ];
  const title = [item.sessionTitle, !isClassroom ? item.sessionType : ''].filter(Boolean).map((t) => oneLine(t, 120));
  if (title.length) lines.push(`- **Session:** ${title.join(' — ')}`);
  lines.push(`- **AI ${isClassroom ? 'coaching feedback' : 'feedback'} (excerpt):** ${oneLine(aiText) || '_none_'}`);
  if (item.supervisorCorrection) {
    lines.push(`- **Supervisor ${item.decision === 'override' ? 'correction' : 'note'}:** ${oneLine(item.supervisorCorrection, 2000)}`);
  }
  if (item.decision === 'override') {
    lines.push(`- **Written to evaluation record:** ${overrideApplied ? 'yes' : 'no'}`);
  }
  return `${lines.join('\n')}\n`;
}

function appendHitlFeedbackLog(entries) {
  if (!entries.length) return;
  fs.mkdirSync(path.dirname(HITL_FEEDBACK_LOG_PATH), { recursive: true });
  if (!fs.existsSync(HITL_FEEDBACK_LOG_PATH)) {
    fs.writeFileSync(
      HITL_FEEDBACK_LOG_PATH,
      '# HITL Feedback Log — Turn90 & SYNAPSE Trainer\n\n' +
        "Justin's supervisor reviews of AI classroom coaching and case management feedback from the Daily Training Brief. " +
        'Use approvals as positive examples, overrides as corrections to adopt, and flags as coaching priorities. ' +
        'Classroom facilitation is qualitative only — never score it.\n\n'
    );
  }
  fs.appendFileSync(HITL_FEEDBACK_LOG_PATH, `\n${entries.join('\n')}`);
}

/** Process classroomHitlItems / cmHitlItems from an approved training_brief payload. Never throws. */
function processTrainingBriefHitl(payload, { jobId } = {}) {
  const dateStr = todayEastern();
  const summary = { reviewedCount: 0, overridesApplied: 0, flaggedCount: 0 };
  const errors = [];
  const logEntries = [];
  const lists = [
    { key: 'classroomHitlItems', kind: 'classroom', table: 'class_facilitation_evaluations', column: 'coaching_feedback' },
    { key: 'cmHitlItems', kind: 'case_management', table: 'case_management_evaluations', column: 'feedback' },
  ];

  for (const { key, kind, table, column } of lists) {
    const items = Array.isArray(payload?.[key]) ? payload[key] : [];
    for (const raw of items) {
      if (!raw || !HITL_DECISIONS.has(raw.decision)) continue;
      const targetIds = hitlTargetIds(raw);
      if (!targetIds.length) {
        errors.push(`${kind}: skipped item with invalid evalId ${raw.evalId}`);
        continue;
      }
      const evalId = Number.isSafeInteger(Number(raw.evalId)) && Number(raw.evalId) > 0 ? Number(raw.evalId) : targetIds[0];
      const item = { ...raw, evalId, supervisorCorrection: String(raw.supervisorCorrection || '').trim().slice(0, 4000) };
      summary.reviewedCount++;
      if (item.decision === 'flag_retrain') summary.flaggedCount++;

      let overrideApplied = false;
      if (item.decision === 'override' && item.supervisorCorrection) {
        // Full-day classroom cards: write the override to every underlying AM/PM row.
        for (const id of targetIds) {
          try {
            const applied = appendHitlOverrideToSqlite({ table, column, evalId: id, correction: item.supervisorCorrection, dateStr });
            if (applied) {
              overrideApplied = true;
              summary.overridesApplied++;
            }
          } catch (e) {
            errors.push(`${kind} #${id}: override not written (${String(e.message || e).split('\n')[0]})`);
          }
        }
      }
      logEntries.push(formatHitlLogEntry(item, kind, dateStr, overrideApplied));
    }
  }

  try {
    const marker = `<!-- hitl job ${jobId || 'unknown'} -->`;
    const alreadyLogged =
      jobId && fs.existsSync(HITL_FEEDBACK_LOG_PATH) && fs.readFileSync(HITL_FEEDBACK_LOG_PATH, 'utf8').includes(marker);
    if (logEntries.length && !alreadyLogged) {
      logEntries[0] = `${marker}\n${logEntries[0]}`;
      appendHitlFeedbackLog(logEntries);
    }
  } catch (e) {
    errors.push(`HITL log write failed: ${e.message}`);
  }
  if (errors.length) console.error('[Agent Worker] Training brief HITL issues:', errors.join(' | '));
  return { hitlSummary: summary, hitlErrors: errors };
}

// ---------------------------------------------------------------------------
// Training brief → Training-Agent knowledge base (verbatim supervisor corrections)
// ---------------------------------------------------------------------------

/**
 * Append corrections flagged `saveToKnowledgeBase` to a dated markdown note in Training-Agent daily-briefs/.
 * Justin's wording is preserved verbatim (only obvious STT spellings are fixed). Idempotent per job + eval. Never throws.
 */
function saveTrainingCorrectionsToKnowledgeBase(payload, { jobId } = {}) {
  const savedKnowledgeFiles = [];
  const errors = [];
  const dateStr = String(payload?.briefDate || todayEastern()).slice(0, 10);
  const entries = [];
  const lists = [
    { key: 'classroomHitlItems', label: 'Class Facilitation', personKey: 'facilitator' },
    { key: 'cmHitlItems', label: 'Case Management', personKey: 'caseManager' },
  ];
  for (const { key, label, personKey } of lists) {
    for (const item of Array.isArray(payload?.[key]) ? payload[key] : []) {
      const correction = String(item?.supervisorCorrection || '').trim();
      if (!item || item.saveToKnowledgeBase !== true || !correction) continue;
      const marker = `<!-- kb job ${jobId || 'unknown'} ${key} #${item.evalId} -->`;
      const decisionLabel = item.decision === 'override' ? 'Override' : item.decision === 'flag_retrain' ? 'Flagged for Coaching' : 'Note';
      entries.push({
        marker,
        text:
          `${marker}\n### ${label} — ${decisionLabel} — ${oneLine(item[personKey], 80) || 'unknown'}\n` +
          `- **Eval:** ${formatHitlEvalIds(item)} | **Location:** ${oneLine(item.location, 80) || 'unknown'} | **Session date:** ${
            oneLine(item.sessionDate, 20) || 'unknown'
          }\n` +
          (item.sessionTitle ? `- **Session:** ${oneLine(item.sessionTitle, 160)}\n` : '') +
          `\n**Supervisor correction (Justin, verbatim):**\n\n${fixSttSpellings(correction)
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')}\n`,
      });
    }
  }
  if (!entries.length) return { savedKnowledgeFiles, errors };

  try {
    fs.mkdirSync(TRAINER_DAILY_BRIEFS_DIR, { recursive: true });
    const filePath = path.join(TRAINER_DAILY_BRIEFS_DIR, `${dateStr}-supervisor-corrections.md`);
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const fresh = entries.filter((e) => !existing.includes(e.marker));
    if (!existing) {
      fs.writeFileSync(
        filePath,
        `# Supervisor Corrections — ${dateStr}\n\n` +
          "Justin's verbatim supervisor corrections from the Daily Training Brief HITL review. " +
          'Adopt these as the corrected coaching standard. Classroom facilitation is qualitative only — never score it.\n'
      );
    }
    if (fresh.length) fs.appendFileSync(filePath, `\n${fresh.map((e) => e.text).join('\n')}`);
    savedKnowledgeFiles.push(filePath);
  } catch (e) {
    errors.push(`Knowledge base save failed: ${e.message}`);
  }
  return { savedKnowledgeFiles, errors };
}

// ---------------------------------------------------------------------------
// Staging helpers (1-Tap Approval Gate — everything outbound lands as needs_approval)
// ---------------------------------------------------------------------------

/** Insert a NEW needs_approval slack_message card. Never sends. Returns the inserted id or null. */
async function stageSlackApprovalCard({ recipientQuery, messageText, title, sourceJobId, extraPayload = {} }) {
  const query = String(recipientQuery || '').trim();
  const text = String(messageText || '').trim();
  if (!text) return null;
  const resolved = query
    ? await resolveSlackRecipient(query).catch((e) => ({ ok: false, error: e.message }))
    : { ok: false, error: 'No recipient — add one before approving' };
  const recipientName = resolved.displayName || query;
  const nowIso = new Date().toISOString();
  const id = crypto.randomUUID();
  const { error } = await supabase.from('agent_jobs').insert([
    {
      id,
      agent_role: 'outreach',
      job_type: 'slack_message',
      title: title || `Slack ${recipientName || 'staff'}`,
      prompt: text,
      status: 'needs_approval',
      output_markdown: `**Slack DM to:** ${recipientName || '_(no recipient yet)_'}${
        resolved.ok ? '' : ' _(recipient not resolved — edit before approving)_'
      }\n\n---\n\n${text}`,
      output_payload: {
        isSlack: true,
        recipientName,
        recipientQuery: query,
        slackUserId: resolved.userId || null,
        slackChannelId: resolved.channelId || null,
        slackHandle: resolved.handle || '',
        resolveError: resolved.ok ? null : resolved.error || 'unresolved',
        messageText: text,
        sourceJobId,
        ...extraPayload,
      },
      revision_feedback: '',
      execution_result: {},
      execution_error: '',
      created_at: nowIso,
      updated_at: nowIso,
    },
  ]);
  return error ? null : id;
}

const L10_DECISIONS = {
  idsIssues: new Set(['keep', 'defer', 'drop']),
  suggestedTodos: new Set(['add_todo', 'stage_outreach', 'skip']),
  openLoops: new Set(['stage_checkin', 'resolved', 'keep_open']),
  rocksHeadlines: new Set(['acknowledge', 'add_correction']),
};
const L10_DEFAULT_DECISIONS = { idsIssues: 'keep', suggestedTodos: 'add_todo', openLoops: 'keep_open', rocksHeadlines: 'acknowledge' };

function normalizeL10HitlItems(raw) {
  const out = {};
  for (const key of Object.keys(L10_DECISIONS)) {
    out[key] = (Array.isArray(raw?.[key]) ? raw[key] : [])
      .filter((i) => i && String(i.text || '').trim())
      .map((i, idx) => ({
        ...i,
        id: String(i.id || `${key}-${idx + 1}`),
        text: String(i.text).trim(),
        ...(key === 'openLoops' ? { person: String(i.person || '').trim() } : {}),
        decision: L10_DECISIONS[key].has(i.decision) ? i.decision : L10_DEFAULT_DECISIONS[key],
        note: String(i.note || '').trim().slice(0, 1000),
      }));
  }
  return out;
}

/** Guess a staff recipient for an outreach item from the L10 people list (e.g. "Ask Katie about payroll"). */
function guessL10Recipient(text, l10Type) {
  const people = [...(L10_SCOPES[l10Type]?.people || []), ...Object.values(L10_SCOPES).flatMap((s) => s.people)];
  const lower = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9#]+/g, ' ')} `;
  return people.find((p) => lower.includes(` ${p} `) || lower.includes(` #${p} `)) || '';
}

function splitAtomicTodoLines(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  const parts = raw
    .split(/\n+|(?:\s*;\s*)/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)])\s+/, '').replace(/!+/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return Array.from(new Set(parts));
}

/** Approved l10_brief: create ToDos, stage outreach/check-in approval cards, record every decision. */
async function processL10BriefApproval(job) {
  const payload = job.output_payload || {};
  const l10Type = payload.l10Type === 'leadership' ? 'leadership' : 'program';
  const label = l10Type === 'leadership' ? 'Leadership L10' : 'Program L10';
  const briefDate = payload.briefDate || todayEastern();
  const items = normalizeL10HitlItems(
    payload.l10HitlItems && typeof payload.l10HitlItems === 'object'
      ? payload.l10HitlItems
      : buildL10HitlItems(job.output_markdown, l10Type)
  );
  const errors = [];
  const shortId = String(job.id).slice(0, 8);

  // 1. ToDos → Individual Supabase tasks + individual Apple Reminders (never one long note). Idempotent via ref marker.
  const createdTodos = [];
  for (const item of items.suggestedTodos.filter((i) => i.decision === 'add_todo')) {
    const atomicTitles = splitAtomicTodoLines(item.text);
    for (let idx = 0; idx < atomicTitles.length; idx++) {
      const title = atomicTitles[idx].slice(0, 240);
      const ref = atomicTitles.length === 1 ? `ref ${shortId}-${item.id}` : `ref ${shortId}-${item.id}-${idx + 1}`;
      const { data: existing } = await supabase
        .from('tasks')
        .select('id')
        .eq('source', 'l10_brief')
        .ilike('description', `%${ref}%`)
        .limit(1);
      if (Array.isArray(existing) && existing.length) {
        createdTodos.push({ itemId: item.id, taskId: existing[0].id, title, existing: true });
        continue;
      }
      const nowIso = new Date().toISOString();
      const description = `${item.note ? `${item.note}\n\n` : ''}(from ${label} brief ${briefDate} · ${ref})\n\n[⏱ 15m]`;
      const row = {
        id: crypto.randomUUID(),
        title,
        description,
        list_name: 'Personal',
        status: 'pending',
        source: 'l10_brief',
        estimated_minutes: 15,
        in_play_queue: false,
        subtasks: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      const { error } = await supabase.from('tasks').insert([row]);
      if (error) {
        errors.push(`todo "${title}": ${error.message}`);
      } else {
        await addReminder('General', title, description, 'none').catch(() => false);
        createdTodos.push({ itemId: item.id, taskId: row.id, title });
      }
    }
  }

  // 2. Outreach / check-ins → NEW needs_approval Slack cards (never sent here). Idempotent per source item.
  const { data: priorCards } = await supabase
    .from('agent_jobs')
    .select('id, output_payload')
    .eq('job_type', 'slack_message')
    .contains('output_payload', { sourceJobId: job.id });
  const alreadyStaged = new Map(
    (priorCards || []).map((c) => [String(c.output_payload?.sourceItemId || ''), c.id]).filter(([k]) => k)
  );
  const stagedCards = [];
  const toStage = [
    ...items.suggestedTodos
      .filter((i) => i.decision === 'stage_outreach')
      .map((i) => ({
        item: i,
        kind: 'outreach',
        recipient: guessL10Recipient(i.text, l10Type),
        // Justin's note is used verbatim as the message when present.
        message: i.note || `Following up from ${label}: ${i.text}`,
      })),
    ...items.openLoops
      .filter((i) => i.decision === 'stage_checkin')
      .map((i) => ({
        item: i,
        kind: 'checkin',
        recipient: i.person.replace(/^#/, ''),
        message: i.note || `Quick check-in before ${label}: ${i.text}`,
      })),
  ];
  for (const { item, kind, recipient, message } of toStage) {
    if (alreadyStaged.has(item.id)) {
      stagedCards.push({ itemId: item.id, kind, jobId: alreadyStaged.get(item.id), existing: true });
      continue;
    }
    const cardId = await stageSlackApprovalCard({
      recipientQuery: recipient,
      messageText: message,
      title: `Slack ${recipient || 'staff'}: ${label} ${kind === 'checkin' ? 'check-in' : 'outreach'}`,
      sourceJobId: job.id,
      extraPayload: { sourceItemId: item.id, sourceKind: `l10_${kind}` },
    });
    if (cardId) stagedCards.push({ itemId: item.id, kind, jobId: cardId, recipient });
    else errors.push(`could not stage ${kind} card for "${oneLine(item.text, 80)}"`);
  }

  return {
    action: 'l10_brief_processed',
    l10Type,
    briefDate,
    idsIssues: items.idsIssues,
    openLoops: items.openLoops,
    rocksHeadlines: items.rocksHeadlines,
    suggestedTodos: items.suggestedTodos,
    createdTodos,
    stagedCards,
    ...(errors.length ? { errors } : {}),
  };
}

async function processQueuedJob(job) {
  if (!supabase || !job?.id || inFlightIds.has(job.id)) return;
  inFlightIds.add(job.id);

  try {
    // Atomic claim so two cycles never process the same queued job
    const { data: claimed, error: claimErr } = await supabase
      .from('agent_jobs')
      .update({
        status: 'running',
        execution_error: '',
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id)
      .eq('status', 'queued')
      .select();

    if (claimErr) {
      if (isMissingTableError(claimErr)) logMissingSchemaOnce(claimErr);
      return;
    }
    if (!claimed || claimed.length === 0) return;

    const currentJob = claimed[0];
    console.log(`[Agent Worker] Running ${currentJob.agent_role}/${currentJob.job_type}: "${currentJob.title}"`);

    const [venture, settings, project] = await Promise.all([
      getVentureById(currentJob.venture_id),
      getAgentSettings(),
      getProjectById(currentJob.project_id),
    ]);

    // 843FC: never generate cold outreach emails. Lead searches still run (research only),
    // but nothing is pre-selected and approval will not queue cold email drafts.
    if (currentJob.job_type === 'email_outreach' && is843fcColdEmailBlocked(currentJob, venture, project)) {
      await markJobSkippedByPolicy(currentJob, { to: currentJob.output_payload?.to || '' });
      return;
    }

    // 843FC: never generate, propose, research, or draft sponsors / sponsorship asks.
    if (is843fcSponsorProposalBlocked(currentJob, venture, project)) {
      await markJobSkippedByPolicy(currentJob, { policy: FC843_SPONSOR_SKIP_NOTE });
      return;
    }

    // AI Builder: attach a pre-run credit estimate so the card shows cost while Claude Code runs.
    if (currentJob.job_type === 'code_change' && !currentJob.output_payload?.creditEstimate) {
      const creditEstimate = estimateCodeChangeCredits(currentJob);
      currentJob.output_payload = { ...(currentJob.output_payload || {}), creditEstimate };
      await supabase
        .from('agent_jobs')
        .update({ output_payload: currentJob.output_payload, updated_at: new Date().toISOString() })
        .eq('id', currentJob.id);
    }

    // Letterly vault note (queued by the render-webapp webhook) — written to Apple Notes on this Mac only.
    if (currentJob.job_type === 'apple_note_save') {
      const p = currentJob.output_payload || {};
      const { title, content, verbatimTranscript, folder, l10Target, isTrainingCorpus, dateStr, marker, letterlyNoteId } = p;
      let saved = null;
      if (l10Target === 'leadership' || l10Target === 'program') {
        saved = await appendToL10Agenda(l10Target, verbatimTranscript || content || '', {
          dateStr: dateStr || todayEastern(),
          marker: marker || '',
        });
      } else {
        saved = await insertNote({ title, content, folder, source: 'letterly' });
      }
      if (!saved) {
        await markJobFailed(currentJob.id, 'Could not save note to Apple Notes.');
        return;
      }
      maybeMirrorSynapseSprintToRerun({
        noteId: letterlyNoteId || saved.id,
        title,
        verbatimText: verbatimTranscript || content,
        folder,
        dateStr,
      }).catch(() => null);
      let transcriptPath = null;
      if (isTrainingCorpus && verbatimTranscript) {
        transcriptPath = writeTrainingTranscript({
          id: letterlyNoteId,
          title: title || `Letterly #${letterlyNoteId}`,
          verbatimText: verbatimTranscript,
          dateStr: dateStr || todayEastern(),
        });
      }
      await markJobExecuted(currentJob.id, {
        savedToAppleNotes: true,
        folder: saved.folder || folder || 'Notes',
        appleNoteId: saved.id,
        ...(l10Target ? { l10Target } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
      });
      console.log(`[Agent Worker] Saved Letterly #${letterlyNoteId} to Apple Notes (${saved.folder || folder}).`);
      return;
    }

    let result;
    switch (currentJob.job_type) {
      case 'plan_venture':
        result = await handlePlanVenture(currentJob, venture);
        break;
      case 'market_research':
        result = await handleMarketResearch(currentJob, venture);
        break;
      case 'lead_search': {
        const promptLower = String(currentJob.prompt || '').toLowerCase();
        const explicitLeadRequest =
          currentJob.output_payload?.explicitLeadRequest === true ||
          /\b(lead|leads|prospect|prospects|leadocean|find\s+\d+\s+|search\s+for\s+leads)\b/i.test(promptLower);
        if (!explicitLeadRequest || currentJob.output_payload?.fromVenturePlan === true) {
          await supabase
            .from('agent_jobs')
            .update({
              status: 'rejected',
              execution_result: { skippedPolicy: 'Lead searches only run when explicitly requested by Justin.' },
              updated_at: new Date().toISOString(),
            })
            .eq('id', currentJob.id);
          return;
        }
        result = await handleLeadSearch(currentJob, venture);
        if (is843fcColdEmailBlocked(currentJob, venture, project)) {
          const leads = (result.output_payload?.leads || []).map((l) => ({ ...l, selected: false }));
          result.output_payload = { ...result.output_payload, leads, skippedPolicy: FC843_SKIP_NOTE };
          result.output_markdown = `> **Policy:** ${FC843_SKIP_NOTE}. Approving saves this list to Notes only — no cold emails will be drafted. Warm check-ins can be staged as 1-tap Slack/email cards.\n\n${result.output_markdown}`;
        }
        break;
      }
      case 'email_outreach':
        result = await handleEmailOutreach(currentJob, venture);
        break;
      case 'content_draft':
        result = await handleContentDraft(currentJob, venture);
        break;
      case 'blog_post':
        result = await handleBlogPostDraft(currentJob, venture);
        break;
      case 'task_assist':
        result = await handleTaskAssist(currentJob, venture);
        break;
      case 'rerun_coworker':
        result = await handleRerunCoworkerPrep(currentJob, venture, settings);
        break;
      case 'slack_message':
        result = await handleSlackMessagePrep(currentJob);
        break;
      case 'training_brief':
        result = await generateDailyTrainingBrief({
          days: Number(currentJob.output_payload?.days) || 7,
          briefScope: currentJob.output_payload?.briefScope || 'combined',
          center: currentJob.output_payload?.center || null,
          targetDate: currentJob.output_payload?.targetDate || null,
          currentJobId: currentJob.id,
          newOnly: currentJob.output_payload?.newOnly !== false,
        });
        result.output_payload = { ...(currentJob.output_payload || {}), ...(result.output_payload || {}) };
        delete result.output_payload.noteId;
        if (result.noNewSessions === true) {
          // Quiet day: archive straight to Briefs (executed) — zero Needs You clutter.
          const nowIsoQuiet = new Date().toISOString();
          await supabase
            .from('agent_jobs')
            .update({
              status: 'executed',
              executed_at: nowIsoQuiet,
              output_markdown: result.output_markdown || '',
              output_payload: result.output_payload,
              execution_result: { action: 'training_brief_no_new_sessions', noNewSessions: true },
              execution_error: '',
              updated_at: nowIsoQuiet,
            })
            .eq('id', currentJob.id);
          console.log(`[Agent Worker] No new sessions — archived "${currentJob.title}" without a Needs You card.`);
          return;
        }
        break;
      case 'l10_brief':
        result = await generateL10Brief(currentJob.output_payload?.l10Type === 'leadership' ? 'leadership' : 'program', {
          currentJobId: currentJob.id,
        });
        result.output_payload = { ...(currentJob.output_payload || {}), ...(result.output_payload || {}) };
        if (!result.output_payload.l10HitlItems) {
          result.output_payload.l10HitlItems = buildL10HitlItems(result.output_markdown, result.output_payload.l10Type);
        }
        delete result.output_payload.noteId;
        break;
      case 'liturgy_brief': {
        const liturgy = await generateLiturgyBrief();
        result = {
          title: liturgy.title,
          output_markdown: liturgy.markdown,
          output_payload: { ...(currentJob.output_payload || {}), ...liturgy.payload },
        };
        break;
      }
      case 'friday_admin_brief': {
        const adminBrief = await generateFridayAdminBrief();
        result = {
          title: adminBrief.title,
          output_markdown: adminBrief.markdown,
          output_payload: { ...(currentJob.output_payload || {}), ...adminBrief.payload },
        };
        break;
      }
      case 'friday_lscmi_brief': {
        const lscmiBrief = await generateFridayLscmiBrief({ days: currentJob.output_payload?.days || 7 });
        result = {
          title: lscmiBrief.title,
          output_markdown: lscmiBrief.markdown,
          output_payload: { ...(currentJob.output_payload || {}), ...lscmiBrief.payload },
        };
        break;
      }
      case 'knowledge_promote':
        result = await handleKnowledgePromoteDraft(currentJob);
        break;
      case 'code_change':
        result = await runCodeChangeJob(currentJob);
        if (!result.output_payload?.creditEstimate) {
          result.output_payload = {
            ...(result.output_payload || {}),
            creditEstimate: estimateCodeChangeCredits({ ...currentJob, output_payload: result.output_payload }),
          };
        }
        break;
      default:
        result = await handleMarketResearch(currentJob, venture);
        break;
    }

    await supabase
      .from('agent_jobs')
      .update({
        status: 'needs_approval',
        ...(result.title ? { title: result.title } : {}),
        output_markdown: result.output_markdown || '',
        output_payload: result.output_payload || {},
        execution_error: '',
        updated_at: new Date().toISOString(),
      })
      .eq('id', currentJob.id);

    console.log(`[Agent Worker] Ready for approval ("Needs You"): "${currentJob.title}"`);
  } catch (err) {
    console.error(`[Agent Worker] Job failed (${job.id}):`, err?.message || err);
    await supabase
      .from('agent_jobs')
      .update({
        status: 'failed',
        execution_error: String(err?.message || err),
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id);
  } finally {
    inFlightIds.delete(job.id);
  }
}

async function maybeDispatchRerunForJob(job, venture, settings) {
  const payload = job.output_payload || {};
  const explicitUrl = String(payload.rerunWebhookUrl || '').trim();
  const coworkers = Array.isArray(settings?.rerun_coworkers) ? settings.rerun_coworkers : [];
  const matchingCoworkers = coworkers.filter(
    (c) =>
      c &&
      c.webhookUrl &&
      Array.isArray(c.autoTriggers) &&
      c.autoTriggers.includes(job.job_type)
  );

  const targets = [];
  if (explicitUrl) {
    targets.push({ name: payload.coworkerName || 'Selected Rerun Coworker', webhookUrl: explicitUrl });
  }
  for (const cw of matchingCoworkers) {
    if (!targets.some((t) => t.webhookUrl === cw.webhookUrl)) {
      targets.push({ name: cw.name, webhookUrl: cw.webhookUrl });
    }
  }
  if (targets.length === 0 && payload.dispatchToRerun && (venture?.rerun_webhook_url || settings?.default_rerun_webhook_url)) {
    targets.push({
      name: 'Default Rerun Webhook',
      webhookUrl: venture?.rerun_webhook_url || settings?.default_rerun_webhook_url,
    });
  }

  const results = [];
  for (const target of targets) {
    const res = await triggerRerunWebhook(target.webhookUrl, {
      event: `job_executed:${job.job_type}`,
      jobId: job.id,
      ventureId: job.venture_id,
      ventureName: venture?.name || '',
      projectId: job.project_id,
      title: job.title,
      markdown: job.output_markdown,
      payload,
    });
    results.push({ coworker: target.name, ...res });
  }
  return results;
}

/**
 * Put an approved job back into "Needs You" with an explanation (missing credentials, partial failure).
 * Progress already made (e.g. hostingerPublishedUrl) is persisted so a re-approval never double-publishes.
 * The Slack HQ message pointer is cleared so a fresh card (with Approve buttons) is re-posted.
 */
async function revertJobToNeedsApproval(job, payload, message) {
  const { slackHqMessageTs, slackHqChannelId, ...rest } = payload || {};
  console.warn(`[Agent Worker] ${job.job_type} "${job.title}" back to Needs You: ${message}`);
  await supabase
    .from('agent_jobs')
    .update({
      status: 'needs_approval',
      execution_error: String(message),
      output_payload: { ...rest, lastExecutionError: String(message), lastExecutionErrorAt: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    })
    .eq('id', job.id);
}

async function saveJobPayload(jobId, payload) {
  await supabase
    .from('agent_jobs')
    .update({ output_payload: payload, updated_at: new Date().toISOString() })
    .eq('id', jobId);
}

async function executeBlogPostJob(currentJob, payload) {
  let next = { ...payload };
  let hostingerUrl = String(next.hostingerPublishedUrl || '').trim();

  if (!hostingerUrl) {
    if (!isHostinger843fcConfigured()) {
      await revertJobToNeedsApproval(
        currentJob,
        next,
        'Not published: add HOSTINGER_843FC_EMAIL and HOSTINGER_843FC_PASSWORD (or HOSTINGER_843FC_TOKEN) to mac-daemon/.env, restart daily-planner-sync, then approve again.'
      );
      return;
    }
    const pub = await publishToHostinger843fc({
      title: next.title || currentJob.title,
      slug: next.slug,
      tag: next.tag || '843 FC',
      excerpt: next.excerpt || '',
      contentHtml: next.contentHtml,
      cover: next.cover || '',
      status: 'published',
    });
    if (!pub.ok) {
      await revertJobToNeedsApproval(currentJob, next, `843fc.org publish failed: ${pub.error || 'unknown error'}`);
      return;
    }
    hostingerUrl = pub.url;
    next = {
      ...next,
      slug: pub.slug || next.slug,
      hostingerPublishedUrl: pub.url,
      hostingerRecordId: pub.recordId,
      hostingerPublishedAt: new Date().toISOString(),
    };
    await saveJobPayload(currentJob.id, next); // persist before scheduling so a retry never re-publishes
    console.log(`[Agent Worker] Published to 843fc.org: ${pub.url}`);
  }

  let rrRes = next.robinReachResult || null;
  const posts = Array.isArray(next.robinReachPosts) ? next.robinReachPosts : [];
  const doneIdx = new Set(Array.isArray(next.robinReachScheduledIndexes) ? next.robinReachScheduledIndexes : []);
  const pending = posts
    .map((post, i) => ({ post, i }))
    .filter(({ post, i }) => !doneIdx.has(i) && String(post?.content || '').trim());
  if (!next.robinReachScheduled && pending.length) {
    if (isRobinReachConfigured()) {
      rrRes = await scheduleIncrementalRobinReach({ posts: pending.map((x) => x.post), blogUrl: hostingerUrl });
      for (const r of rrRes.results || []) {
        if (r.ok && pending[r.index]) doneIdx.add(pending[r.index].i);
      }
      const allDone = pending.every(({ i }) => doneIdx.has(i));
      next = {
        ...next,
        robinReachScheduledIndexes: [...doneIdx].sort((a, b) => a - b),
        robinReachScheduled: allDone,
        robinReachResult: rrRes,
      };
      await saveJobPayload(currentJob.id, next);
      if (!allDone) {
        // Blog is live; keep the job in Needs You so Justin can retry only the unscheduled social posts.
        await revertJobToNeedsApproval(
          currentJob,
          next,
          `Published to ${hostingerUrl}, but RobinReach scheduled ${doneIdx.size}/${posts.length} post(s): ${rrRes.error || 'unknown error'}. Approve again to retry the remaining social posts only.`
        );
        return;
      }
      console.log(`[Agent Worker] Scheduled ${rrRes.scheduledCount} RobinReach share(s) for ${hostingerUrl}`);
    } else {
      rrRes = { ok: false, needsCredentials: true, error: 'Missing ROBINREACH_API_KEY in mac-daemon/.env — social posts not scheduled.' };
    }
  }

  const savedNote = await saveDeliverableNote({
    title: next.title || currentJob.title,
    content: `${hostingerUrl}\n\n${currentJob.output_markdown || next.contentMarkdown || ''}`,
    folder: '843FC',
    source: 'ai_ceo',
  });
  await markJobExecuted(currentJob.id, {
    action: 'blog_published_and_scheduled',
    hostingerUrl,
    robinReach: rrRes,
    noteId: savedNote?.id || null,
  });
}

async function executeSocialScheduleJob(currentJob, payload) {
  if (!isRobinReachConfigured()) {
    await revertJobToNeedsApproval(
      currentJob,
      payload,
      'Not scheduled: add ROBINREACH_API_KEY to mac-daemon/.env, restart daily-planner-sync, then approve again.'
    );
    return;
  }
  const posts = Array.isArray(payload.robinReachPosts) ? payload.robinReachPosts : [];
  const rrRes = await scheduleIncrementalRobinReach({ posts, blogUrl: payload.blogUrl || payload.hostingerPublishedUrl || '' });
  if (!rrRes.ok) {
    await revertJobToNeedsApproval(currentJob, payload, `RobinReach scheduling failed: ${rrRes.error || 'unknown error'}`);
    return;
  }
  await markJobExecuted(currentJob.id, { action: 'social_scheduled', robinReach: rrRes });
}

let centerOpsSlackClient = null;
function getCenterOpsSlackClient() {
  if (!process.env.SLACK_BOT_TOKEN) return null;
  if (!centerOpsSlackClient) {
    const { WebClient } = require('@slack/web-api');
    centerOpsSlackClient = new WebClient(process.env.SLACK_BOT_TOKEN);
  }
  return centerOpsSlackClient;
}

async function executeDirectorRuleProposal(currentJob, payload) {
  const centerOps = require('./center-ops');
  const center = centerOps.getCenter(payload.centerKey);
  const ruleText = fixSttSpellings(String(payload.ruleText || '').trim()).trim();
  if (!center || !ruleText) {
    await markJobFailed(currentJob.id, 'Director rule proposal is missing its center or rule text.');
    return;
  }
  const scope = normalizeRuleScope(payload.ruleScope);
  const moduleNote = /\bmodule\s*7\b/i.test(ruleText) ? ` (${centerOps.MODULE_RULE_TEXT})` : '';
  const { files, errors } = appendCoachingRule({
    ruleText: `[${center.label} — proposed by Center Director <@${payload.directorUserId || 'unknown'}>, approved by Justin] ${ruleText}${moduleNote}`,
    scope,
    jobId: currentJob.id,
  });
  const suppressCategories = Array.isArray(payload.suppressCategories) ? payload.suppressCategories : [];
  try {
    centerOps.markTier2ProposalApproved({ jobId: currentJob.id, centerKey: center.key, suppressCategories });
  } catch (e) {
    errors.push(`center-overrides.json: ${e.message}`);
  }
  if (files.length === 0 && !suppressCategories.length) {
    await markJobFailed(currentJob.id, `Could not save director rule: ${errors.join('; ')}`);
    return;
  }

  let slackConfirmed = false;
  const slack = getCenterOpsSlackClient();
  if (slack && payload.slackChannelId && payload.slackThreadTs) {
    try {
      const stopped = suppressCategories.length
        ? `\n• No longer flagging for ${center.label}: ${suppressCategories.map((c) => centerOps.FLAG_CATEGORY_LABELS[c] || c).join(', ')}`
        : '';
      await slack.chat.postMessage({
        channel: payload.slackChannelId,
        thread_ts: payload.slackThreadTs,
        text: `✅ Justin approved this rule change for ${center.label}. It's now part of the AI coaching/flagging rules.\n> ${ruleText.replace(/\n/g, '\n> ')}${stopped}`,
        unfurl_links: false,
        unfurl_media: false,
      });
      slackConfirmed = true;
    } catch (e) {
      errors.push(`slack confirm: ${e.data?.error || e.message}`);
    }
    if (payload.reportDate) {
      await centerOps.refreshCenterFlagCard({ slackClient: slack, reportDate: payload.reportDate, centerKey: center.key }).catch(() => {});
      await centerOps.updateCombinedRollupInJustinHq({ slackClient: slack, reportDate: payload.reportDate }).catch(() => {});
    }
  }

  await markJobExecuted(currentJob.id, {
    action: 'director_rule_applied',
    center: center.key,
    scope,
    files,
    suppressCategories,
    slackConfirmed,
    ...(errors.length ? { errors } : {}),
  });
  console.log(`[Agent Worker] Applied ${center.label} director rule proposal (${scope}) → ${files.length} file(s).`);
}

/**
 * Approved report_dispatch:
 *  - daily_supervision_and_evals → #t90-master-ops (if includeMasterOps) + listed #t90-*-ops center channels
 *    (classroom evals only if includeClassroomEvals; rejected training_brief jobs are never sent).
 *  - pre_orientation_audit → pre-orientation-check.js dispatchApprovedPreOrientation(payload).
 */
async function executeReportDispatch(currentJob, payload, deps = {}) {
  const ra = require('./report-approval');
  const subType = payload.subType || ra.SUBTYPE_DAILY;
  try {
    if (subType === ra.SUBTYPE_PRE_ORIENTATION) {
      const poc = deps.preOrientationCheck || require('./pre-orientation-check');
      const res = await poc.dispatchApprovedPreOrientation({ ...payload, slackClient: deps.slackClient || null });
      if (res.skipped) {
        await markJobFailed(currentJob.id, `Pre-Orientation dispatch skipped (${res.reason}).`);
        return;
      }
      await markJobExecuted(currentJob.id, {
        action: 'report_dispatched',
        subType,
        posted: (res.posted || []).map((x) => x.label),
        ...(res.errors?.length ? { errors: res.errors } : {}),
      });
      return;
    }

    const centerOps = deps.centerOps || require('./center-ops');
    let slack = deps.slackClient || null;
    if (!slack) {
      if (!process.env.SLACK_BOT_TOKEN) {
        await markJobFailed(currentJob.id, 'SLACK_BOT_TOKEN not configured — cannot dispatch the report.');
        return;
      }
      const { WebClient } = require('@slack/web-api');
      slack = new WebClient(process.env.SLACK_BOT_TOKEN);
    }
    const reportDate = payload.reportDate || centerOps.findLatestReportDate();
    if (!reportDate) {
      await markJobFailed(currentJob.id, 'No supervision report date found to dispatch.');
      return;
    }
    const errors = [];
    let masterOps = null;
    if (payload.includeMasterOps !== false) {
      try {
        masterOps = await centerOps.postMasterOpsReport({ slackClient: slack, reportDate });
      } catch (e) {
        errors.push(`Master Ops: ${e.data?.error || e.message}`);
      }
    }
    const centerKeys = Array.isArray(payload.centers) ? ra.centerKeysFromLabels(payload.centers) : null;
    let dispatch = { posted: [], skipped: [], errors: [] };
    if (!centerKeys || centerKeys.length) {
      let stripScoresFn = null;
      try {
        stripScoresFn = require('./training-brief').stripScores || null;
      } catch {
        /* optional */
      }
      dispatch = await centerOps.dispatchCenterFlags({
        slackClient: slack,
        reportDate,
        stripScoresFn,
        auto: true, // approved by Justin via the 1-tap gate
        centers: centerKeys,
        includeClassroomEvals: payload.includeClassroomEvals !== false,
      });
      if (masterOps) await centerOps.updateMasterOpsInSlack({ slackClient: slack, reportDate }).catch(() => {});
    }
    const allErrors = [...errors, ...(dispatch.errors || [])];
    if (!masterOps?.posted && !masterOps?.updated && !(dispatch.posted || []).length && !(dispatch.skipped || []).length && allErrors.length) {
      await markJobFailed(currentJob.id, `Report dispatch failed: ${allErrors.join(' · ')}`);
      return;
    }
    await markJobExecuted(currentJob.id, {
      action: 'report_dispatched',
      subType,
      reportDate,
      masterOps: Boolean(masterOps && (masterOps.posted || masterOps.updated)),
      posted: dispatch.posted || [],
      skipped: dispatch.skipped || [],
      includeClassroomEvals: payload.includeClassroomEvals !== false,
      ...(allErrors.length ? { errors: allErrors } : {}),
    });
    console.log(`[Agent Worker] Dispatched approved ${reportDate} report → ${[masterOps ? '#t90-master-ops' : '', ...(dispatch.posted || [])].filter(Boolean).join(', ') || 'nothing new'}.`);
  } catch (e) {
    await markJobFailed(currentJob.id, `Report dispatch failed: ${e.data?.error || e.message || e}`);
  }
}

async function executeApprovedJob(job) {
  if (!supabase || !job?.id || inFlightIds.has(job.id)) return;
  inFlightIds.add(job.id);
  let claimedJob = null;

  try {
    // Approval Queue gate: atomic approved → executing claim (at-most-once), stale-approval expiry,
    // payload-hash integrity check and restart-orphan hold. Nothing below runs unless the claim succeeds.
    try {
      claimedJob = await approvalQueue.claimApprovedJob(supabase, job.id);
    } catch (claimErr) {
      if (isMissingTableError(claimErr?.supabaseError || claimErr)) logMissingSchemaOnce(claimErr?.supabaseError || claimErr);
      else console.error(`[Agent Worker] Approval claim failed (${job.id}):`, claimErr?.message || claimErr);
      return;
    }
    if (!claimedJob) return;

    const currentJob = claimedJob;
    const payload = currentJob.output_payload || {};
    const [venture, settings, project] = await Promise.all([
      getVentureById(currentJob.venture_id),
      getAgentSettings(),
      getProjectById(currentJob.project_id),
    ]);

    // 843FC policy: never execute sponsor proposals / sponsorship asks, even if a legacy draft was approved.
    if (is843fcSponsorProposalBlocked(currentJob, venture, project)) {
      await markJobSkippedByPolicy(currentJob, { policy: FC843_SPONSOR_SKIP_NOTE });
      return;
    }

    const nowIso = new Date().toISOString();

    // 0a. Slack message (text or file attachment) — sent ONLY now that Justin tapped Approve (status === 'approved').
    if (currentJob.job_type === 'slack_message') {
      if (currentJob.status !== 'approved') return;
      const messageText = String(payload.messageText || '').trim();
      const filePath = String(payload.filePath || '').trim();
      let userId = payload.slackUserId || null;
      let channelId = payload.slackChannelId || null;
      let handle = payload.slackHandle || '';
      const recipientName = String(payload.recipientName || '').trim();

      // Re-resolve if Justin edited the recipient on the card, or if the card was staged without a Slack ID.
      if ((recipientName && payload.recipientEdited === true) || (!userId && !channelId && recipientName)) {
        const resolved = await resolveSlackRecipient(recipientName);
        if (!resolved.ok) {
          await markJobFailed(currentJob.id, resolved.error || `Could not resolve Slack user "${recipientName}".`);
          return;
        }
        userId = resolved.userId;
        channelId = resolved.channelId;
        handle = resolved.handle || handle;
      }

      if (!messageText && !filePath) {
        await markJobFailed(currentJob.id, 'Slack message text and file attachment are both empty.');
        return;
      }
      if (!userId && !channelId && !recipientName) {
        await markJobFailed(currentJob.id, 'Slack recipient is missing. Edit the recipient and retry.');
        return;
      }

      if (filePath) {
        if (!fs.existsSync(filePath)) {
          await markJobFailed(currentJob.id, `Slack attachment file not found: ${filePath}`);
          return;
        }
        const uploadToken = process.env.SLACK_ADMIN_USER_TOKEN || process.env.SLACK_USER_TOKEN;
        if (!uploadToken) {
          await markJobFailed(currentJob.id, 'Missing SLACK_ADMIN_USER_TOKEN / SLACK_USER_TOKEN for Slack file upload.');
          return;
        }
        const { WebClient } = require('@slack/web-api');
        const uploadClient = new WebClient(uploadToken);
        // SLACK_ADMIN_USER_TOKEN carries files:write, while SLACK_USER_TOKEN carries im:write/im:read
        // for the same user (Justin). Open/resolve DM channels with SLACK_USER_TOKEN first.
        const dmClient = new WebClient(process.env.SLACK_USER_TOKEN || uploadToken);
        let targetChannel = channelId;
        if (!targetChannel && userId) {
          try {
            const opened = await dmClient.conversations.open({ users: userId });
            targetChannel = opened.channel?.id || null;
          } catch (dmErr) {
            const resolved = await resolveSlackRecipient(recipientName || userId).catch(() => ({ ok: false }));
            targetChannel = resolved.channelId || null;
          }
        }
        if (!targetChannel) {
          await markJobFailed(currentJob.id, 'Could not resolve target Slack channel ID for file upload.');
          return;
        }
        console.log(`[Agent Worker] Uploading approved Slack attachment ${path.basename(filePath)} to ${recipientName || targetChannel}...`);
        await uploadClient.filesUploadV2({
          channel_id: targetChannel,
          file: readFileSafe(filePath),
          filename: path.basename(filePath),
          title: path.basename(filePath, path.extname(filePath)),
          ...(messageText ? { initial_comment: messageText } : {}),
        });
        await markJobExecuted(currentJob.id, {
          action: 'slack_file_sent',
          recipientName,
          slackUserId: userId || undefined,
          slackHandle: handle || undefined,
          channel: targetChannel,
          filePath,
          filename: path.basename(filePath),
        });
        console.log(`[Agent Worker] Uploaded approved Slack attachment ${path.basename(filePath)} to ${recipientName || targetChannel}.`);
        return;
      }

      console.log(`[Agent Worker] Sending approved Slack DM to ${recipientName || userId}...`);
      const sendRes = await sendSlackMessageToRecipient({ userId, channelId, recipientName, text: messageText });
      if (!sendRes.ok) {
        await markJobFailed(currentJob.id, sendRes.error || 'Slack send failed.');
        return;
      }
      await markJobExecuted(currentJob.id, {
        action: 'slack_sent',
        recipientName,
        slackUserId: sendRes.userId || userId,
        slackHandle: handle || undefined,
        channel: sendRes.channel,
        messageTs: sendRes.ts,
      });
      console.log(`[Agent Worker] Sent approved Slack DM (${sendRes.ts}) to ${recipientName || userId}.`);
      return;
    }

    // 0a2. Letterly Suggested To-Dos — approved as a whole (webapp / AI CEO). Add every still-pending item;
    //      items already added or skipped one-by-one in Slack HQ are left alone.
    if (currentJob.job_type === 'letterly_todo_proposals') {
      const proposedTasks = Array.isArray(payload.proposedTasks) ? payload.proposedTasks : [];
      const noteId = String(payload.letterlyNoteId || '');
      let addedCount = 0;
      const errors = [];
      for (const item of proposedTasks) {
        if (!item || item.status !== 'pending' || !String(item.title || '').trim()) continue;
        const title = String(item.title).trim();
        const description = `Source: Letterly Voice Note "${payload.recordingTitle || `Letterly #${noteId}`}"${payload.recordedAtEt ? ` (${payload.recordedAtEt})` : ''} [Letterly #${noteId}]\nYour Verbatim Words: "${String(item.verbatimQuote || '').trim()}"`;
        try {
          // Supabase row first, so the Reminders poll links onto it instead of inserting a duplicate.
          await syncTaskToSupabase({
            title,
            description,
            listName: 'General',
            projectId: null,
            tags: [],
            subtasks: [],
            estimatedMinutes: null,
            priority: 'none',
            source: 'letterly',
          });
          await addReminder('General', title, description, 'none').catch(() => false);
          item.status = 'added';
          addedCount++;
        } catch (e) {
          errors.push(`"${title}": ${e.message || e}`);
        }
      }
      await supabase
        .from('agent_jobs')
        .update({ output_payload: { ...payload, proposedTasks }, updated_at: new Date().toISOString() })
        .eq('id', currentJob.id);
      await markJobExecuted(currentJob.id, {
        action: 'letterly_todos_added',
        addedCount,
        ...(errors.length ? { errors } : {}),
      });
      console.log(`[Agent Worker] Added ${addedCount} approved Letterly to-do(s) from job ${currentJob.id}.`);
      return;
    }

    // 0b. Training brief — lives only in agent_jobs. Selected check-ins become NEW needs_approval Slack cards;
    //     corrections flagged "Save correction to Training-Agent" are appended verbatim to daily-briefs/.
    if (currentJob.job_type === 'training_brief') {
      const selected = (Array.isArray(payload.proposedSlackCheckins) ? payload.proposedSlackCheckins : []).filter(
        (c) => c && c.selected === true && c.recipientName && c.messageText
      );
      const { data: priorCards } = await supabase
        .from('agent_jobs')
        .select('id, output_payload')
        .eq('job_type', 'slack_message')
        .contains('output_payload', { sourceJobId: currentJob.id });
      const alreadyStaged = new Set((priorCards || []).map((c) => String(c.output_payload?.recipientQuery || '')));
      let stagedSlackCards = 0;
      for (const checkin of selected) {
        if (alreadyStaged.has(checkin.recipientName)) {
          stagedSlackCards++;
          continue;
        }
        const cardId = await stageSlackApprovalCard({
          recipientQuery: checkin.recipientName,
          messageText: checkin.messageText,
          title: `Slack ${checkin.recipientName}: training check-in`,
          sourceJobId: currentJob.id,
        });
        if (cardId) stagedSlackCards++;
      }
      const { hitlSummary, hitlErrors } = processTrainingBriefHitl(payload, { jobId: currentJob.id });
      const { savedKnowledgeFiles, errors: kbErrors } = saveTrainingCorrectionsToKnowledgeBase(payload, { jobId: currentJob.id });
      const allErrors = [...hitlErrors, ...kbErrors];
      await markJobExecuted(currentJob.id, {
        action: 'training_brief_saved',
        stagedSlackCards,
        hitlSummary,
        savedKnowledgeFiles,
        ...(allErrors.length ? { hitlErrors: allErrors } : {}),
      });
      return;
    }

    // 0c. L10 brief — structured HITL: ToDos → tasks, outreach/check-ins → NEW needs_approval cards. No notes row.
    if (currentJob.job_type === 'l10_brief') {
      const result = await processL10BriefApproval(currentJob);
      await markJobExecuted(currentJob.id, result);
      return;
    }

    // 0c0. Daily Liturgy — read-only acknowledgement. No external side effects.
    if (currentJob.job_type === 'liturgy_brief') {
      await markJobExecuted(currentJob.id, { action: 'liturgy_brief_read', acknowledgedAt: new Date().toISOString() });
      return;
    }

    // 0c0a. Daily Changelog — read-only acknowledgement (top of Trello "Today", same as the liturgy).
    if (currentJob.job_type === 'daily_changelog') {
      await markJobExecuted(currentJob.id, { action: 'daily_changelog_read', acknowledgedAt: new Date().toISOString() });
      return;
    }

    // 0c0a2. Staff report dispatch (Card A6) — runs ONLY after Justin's 1-tap approval in Trello / webapp.
    if (currentJob.job_type === 'report_dispatch') {
      await executeReportDispatch(currentJob, payload);
      return;
    }

    // 0c0b. Friday Admin Inbox Sweep — read-only acknowledgement. No emails sent.
    if (currentJob.job_type === 'friday_admin_brief') {
      await markJobExecuted(currentJob.id, { action: 'friday_admin_brief_reviewed', acknowledgedAt: new Date().toISOString() });
      return;
    }

    // 0c0b2. Weekly LS/CMI & Center Director Scoring Report — read-only acknowledgement. Nothing sent to staff.
    if (currentJob.job_type === 'friday_lscmi_brief') {
      await markJobExecuted(currentJob.id, { action: 'friday_lscmi_brief_reviewed', acknowledgedAt: new Date().toISOString() });
      return;
    }

    // 0c0c. Center Director Tier 2 rule proposal — approved by Justin (Trello 1-tap). Append the rule to the coaching
    // rule files, apply any approved "stop flagging" suppression to center-overrides.json, confirm in the Slack thread.
    if (currentJob.job_type === 'director_rule_proposal') {
      await executeDirectorRuleProposal(currentJob, payload);
      return;
    }

    // 0c1. Supervisor coaching rule ("Change How Feedback Is Given") — local file append only. Never emails/Slacks.
    if (currentJob.job_type === 'knowledge_rule_save') {
      const ruleText = fixSttSpellings(String(payload.ruleText || '').trim()).trim();
      if (!ruleText) {
        await markJobFailed(currentJob.id, 'Coaching rule text is empty.');
        return;
      }
      const scope = normalizeRuleScope(payload.scope);
      const { files, errors } = appendCoachingRule({
        ruleText,
        scope,
        sourceJobId: payload.sourceJobId || null,
        jobId: currentJob.id,
      });
      if (files.length === 0) {
        await markJobFailed(currentJob.id, `Could not save coaching rule: ${errors.join('; ')}`);
        return;
      }
      await markJobExecuted(currentJob.id, {
        action: 'coaching_rule_saved',
        scope,
        files,
        ...(errors.length ? { errors } : {}),
      });
      console.log(`[Agent Worker] Saved supervisor coaching rule (${scope}) to ${files.length} file(s).`);
      return;
    }

    // 0c2. Knowledge promotion — write file, commit locally in the target repo (no push), move note to "Promoted".
    if (currentJob.job_type === 'knowledge_promote') {
      const result = await executeKnowledgePromote(currentJob);
      await markJobExecuted(currentJob.id, result);
      return;
    }

    // 0d. Code change — commit only this job's files (push only if pushOnApprove === true).
    if (currentJob.job_type === 'code_change') {
      // PerfAI Security alert card: approval queues one Claude Code remediation build per affected repo
      // (each returns to Needs Approval as its own diff card). Nothing is committed from the alert itself.
      if (payload.source === 'perfai_security' && payload.perfaiAlert === true) {
        const { queuePerfaiRemediationJobs } = require('./perfai-security');
        const queued = await queuePerfaiRemediationJobs(currentJob, supabase);
        await markJobExecuted(currentJob.id, queued);
        console.log(`[Agent Worker] PerfAI Security: ${queued.action} (${(queued.spawnedJobIds || []).length} job(s)) from alert ${currentJob.id}.`);
        setImmediate(() => drainAgentJobs().catch(() => {}));
        return;
      }
      const commitRes = await approveCodeChangeJob(currentJob);
      if (!commitRes.ok) {
        await markJobFailed(currentJob.id, commitRes.error || 'Commit failed.');
        return;
      }
      await markJobExecuted(currentJob.id, commitRes);
      return;
    }

    // 0e. Blog post — publish to 843fc.org, then schedule spaced RobinReach shares. Runs ONLY after 1-tap approval.
    if (currentJob.job_type === 'blog_post') {
      await executeBlogPostJob(currentJob, payload);
      return;
    }

    // 0f. Social schedule — spaced RobinReach posts (e.g. 843FC reels). Runs ONLY after 1-tap approval.
    if (currentJob.job_type === 'social_schedule') {
      await executeSocialScheduleJob(currentJob, payload);
      return;
    }

    // 0g. 843 FC social reply (Bluesky / Instagram DM, comment or mention). Runs ONLY after 1-tap approval.
    if (currentJob.job_type === 'social_reply') {
      const replyText = String(payload.replyText || '').trim();
      if (!replyText) {
        await markJobFailed(currentJob.id, 'Social reply text is empty. Comment on the Trello card (or edit in the webapp) to draft one.');
        return;
      }
      if (SOCIAL_BANNED_TERMS_RE.test(replyText)) {
        await markJobFailed(currentJob.id, 'Social reply contains a banned 843 FC term (sponsor*/backline). Revise the draft and re-approve.');
        return;
      }
      try {
        const res = await sendApprovedSocialReply({ ...payload, replyText });
        await markJobExecuted(currentJob.id, {
          action: 'social_reply_sent',
          platform: res.platform,
          channelType: res.channelType,
          recipient: res.recipient,
          sentResult: res.sentResult,
        });
        console.log(`[Agent Worker] Sent approved ${res.platform} ${res.channelType} reply to ${res.recipient}.`);
      } catch (err) {
        const errMsg = err?.message || String(err);
        console.error('[Agent Worker] Social reply send failed:', errMsg);
        await markJobFailed(currentJob.id, errMsg);
      }
      return;
    }

    // 1a. 843FC policy: never send cold outreach emails, even if a legacy draft was approved.
    if (currentJob.job_type === 'email_outreach' && is843fcColdEmailBlocked(currentJob, venture, project)) {
      await markJobSkippedByPolicy(currentJob, { to: payload.to || '' });
      return;
    }

    // 1. Auto-send email immediately upon approval
    if (
      currentJob.job_type === 'email_outreach' ||
      currentJob.job_type === 'email_draft' ||
      (currentJob.job_type === 'task_assist' && payload.isEmail && payload.to)
    ) {
      const to = String(payload.to || '').trim();
      const subject = String(payload.subject || currentJob.title || '').trim();
      const body = String(payload.body || currentJob.output_markdown || '').trim();

      if (!to) {
        await supabase
          .from('agent_jobs')
          .update({
            status: 'failed',
            execution_error: 'Recipient email ("to") is missing. Edit the email recipient and retry.',
            updated_at: nowIso,
          })
          .eq('id', currentJob.id);
        return;
      }

      console.log(`[Agent Worker] Auto-sending approved Gmail to ${to}...`);
      const cc = String(payload.cc || '').trim();
      const sendRes = await sendGmailEmail({
        to,
        subject,
        body,
        cc,
        bcc: payload.bcc || '',
        replyTo: payload.replyTo || '',
        inReplyTo: payload.inReplyTo || '',
        references: payload.references || '',
        threadId: payload.threadId || '',
        attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
        accountEmail: payload.accountEmail || payload.account || '',
      });

      if (!sendRes.ok) {
        const friendlyErr = sendRes.needsReauth
          ? 'Gmail auto-send requires one-time OAuth permission. Run: node "/Users/justinevans/Desktop/ToDo App/mac-daemon/auth-gmail-send.js"'
          : sendRes.error || 'Failed to send email via Gmail.';

        await supabase
          .from('agent_jobs')
          .update({
            status: 'failed',
            execution_error: friendlyErr,
            updated_at: nowIso,
          })
          .eq('id', currentJob.id);
        return;
      }

      await supabase
        .from('agent_jobs')
        .update({
          status: 'executed',
          executed_at: nowIso,
          execution_error: '',
          execution_result: {
            action: 'gmail_sent',
            messageId: sendRes.messageId,
            threadId: sendRes.threadId,
            tokenFile: sendRes.tokenFile,
            ...(sendRes.fromAccount ? { fromAccount: sendRes.fromAccount } : {}),
            ...(sendRes.attachmentCount ? { attachmentCount: sendRes.attachmentCount } : {}),
            to,
            ...(cc ? { cc } : {}),
            subject,
          },
          updated_at: nowIso,
        })
        .eq('id', currentJob.id);

      console.log(`[Agent Worker] Sent Gmail (${sendRes.messageId}) to ${to}${cc ? ` (CC: ${cc})` : ''}!`);
      return;
    }

    // 2. Plan Venture: create approved human tasks + spawn selected next agent jobs + save note
    if (currentJob.job_type === 'plan_venture') {
      const humanTasks = Array.isArray(payload.humanTasks)
        ? payload.humanTasks.filter((t) => t && t.title && t.selected !== false)
        : [];
      const selectedJobs = Array.isArray(payload.recommendedAgentJobs)
        ? payload.recommendedAgentJobs.filter((j) => j && j.title && j.selected !== false)
        : [];
      const venture843fc = is843fcJob(currentJob, venture, project);
      const nextJobs = venture843fc
        ? selectedJobs.filter((j) => !COLD_EMAIL_JOB_TYPES.has(j.jobType))
        : selectedJobs;
      const planSkippedPolicy = nextJobs.length !== selectedJobs.length ? FC843_SKIP_NOTE : null;

      let createdTaskCount = 0;
      if (humanTasks.length > 0) {
        const taskRows = humanTasks.map((t) => ({
          id: crypto.randomUUID(),
          project_id: currentJob.project_id || null,
          title: String(t.title).replace(/!+/g, '').trim(),
          description: t.notes ? `${t.notes}\n\n[⏱ ${t.estimatedMinutes || 15}m]` : `[⏱ ${t.estimatedMinutes || 15}m]`,
          list_name: project?.name || venture?.name || 'General',
          status: 'pending',
          source: 'ai_ceo',
          estimated_minutes: Number(t.estimatedMinutes) || 15,
          in_play_queue: false,
          subtasks: [],
          created_at: nowIso,
          updated_at: nowIso,
        }));
        const { error: taskErr } = await supabase.from('tasks').insert(taskRows);
        if (!taskErr) createdTaskCount = taskRows.length;
      }

      let queuedJobCount = 0;
      if (nextJobs.length > 0) {
        const jobRows = nextJobs.map((j) => ({
          id: crypto.randomUUID(),
          venture_id: currentJob.venture_id || null,
          project_id: currentJob.project_id || null,
          agent_role: j.agentRole || 'researcher',
          job_type: j.jobType || 'market_research',
          title: j.title,
          prompt: j.prompt || venture?.idea_prompt || '',
          status: 'queued',
          ...(j.jobType === 'code_change'
            ? {
                output_payload: {
                  creditEstimate: estimateCodeChangeCredits({ title: j.title, prompt: j.prompt, output_payload: {} }),
                },
              }
            : {}),
          created_at: nowIso,
          updated_at: nowIso,
        }));
        const { error: jobErr } = await supabase.from('agent_jobs').insert(jobRows);
        if (!jobErr) queuedJobCount = jobRows.length;
      }

      const savedNote = await saveDeliverableNote({
        title: `${venture?.name || currentJob.title} — AI CEO Strategy`,
        content: currentJob.output_markdown,
        folder: `AI CEO / ${venture?.name || 'Ventures'}`,
      });

      const rerunDispatches = await maybeDispatchRerunForJob(currentJob, venture, settings);

      await supabase
        .from('agent_jobs')
        .update({
          status: 'executed',
          executed_at: nowIso,
          execution_error: '',
          execution_result: {
            action: 'venture_launched',
            createdTaskCount,
            queuedJobCount,
            noteId: savedNote?.id || null,
            rerunDispatches,
            ...(planSkippedPolicy ? { skippedPolicy: planSkippedPolicy } : {}),
          },
          updated_at: nowIso,
        })
        .eq('id', currentJob.id);
      return;
    }

    // 3. Lead Search: save lead table note + queue personalized email_outreach drafts for selected leads with email
    if (currentJob.job_type === 'lead_search') {
      const leads = Array.isArray(payload.leads) ? payload.leads : [];
      const leadSkippedPolicy = is843fcColdEmailBlocked(currentJob, venture, project) ? FC843_SKIP_NOTE : null;
      const selectedWithEmail = leadSkippedPolicy
        ? []
        : leads
            .filter((l) => l && l.selected !== false && l.email && String(l.email).includes('@'))
            .slice(0, 5);

      const savedNote = await saveDeliverableNote({
        title: `${venture?.name || 'Prospecting'} — Leads (${payload.query || ''})`,
        content: currentJob.output_markdown,
        folder: `Leads / ${venture?.name || 'Prospecting'}`,
      });

      let draftedCount = 0;
      if (selectedWithEmail.length > 0) {
        const outreachJobs = selectedWithEmail.map((lead) => ({
          id: crypto.randomUUID(),
          venture_id: currentJob.venture_id || null,
          project_id: currentJob.project_id || null,
          agent_role: 'outreach',
          job_type: 'email_outreach',
          title: `Outreach to ${lead.name}${lead.company ? ` (${lead.company})` : ''}`,
          prompt: `Write a personalized outreach email to ${lead.name}, ${lead.title || 'leader'} at ${lead.company || 'their company'} regarding ${venture?.name || 'our offering'}.`,
          status: 'queued',
          output_payload: {
            to: lead.email,
            toName: lead.name,
            company: lead.company || '',
            title: lead.title || '',
            linkedinUrl: lead.linkedinUrl || '',
          },
          created_at: nowIso,
          updated_at: nowIso,
        }));
        const { error: qErr } = await supabase.from('agent_jobs').insert(outreachJobs);
        if (!qErr) draftedCount = outreachJobs.length;
      }

      const rerunDispatches = await maybeDispatchRerunForJob(currentJob, venture, settings);

      await supabase
        .from('agent_jobs')
        .update({
          status: 'executed',
          executed_at: nowIso,
          execution_error: '',
          execution_result: {
            action: 'leads_saved_and_queued',
            noteId: savedNote?.id || null,
            outreachJobsQueued: draftedCount,
            rerunDispatches,
            ...(leadSkippedPolicy ? { skippedPolicy: leadSkippedPolicy } : {}),
          },
          updated_at: nowIso,
        })
        .eq('id', currentJob.id);
      return;
    }

    // 4. Rerun Coworker: inbound deliverable approved by Justin (pushed via /api/agents/rerun-webhook).
    // Outbound handoffs always carry mcpTool or the rerunWebhookUrl key set by handleRerunCoworkerPrep.
    const isOutboundRerunHandoff =
      Boolean(String(payload.mcpTool || '').trim()) ||
      Object.prototype.hasOwnProperty.call(payload, 'rerunWebhookUrl') ||
      Boolean(String(payload.webhookUrl || '').trim());
    if (currentJob.job_type === 'rerun_coworker' && !isOutboundRerunHandoff) {
      const parsedEmail = parseRerunEmailDraft(currentJob);
      // Trello in-card edits are synced into output_payload.to/subject/body — those always win.
      if (payload.to || payload.subject || payload.body) {
        const editedTo = String(payload.to || '').trim();
        if (editedTo) parsedEmail.to = editedTo;
        if (String(payload.subject || '').trim()) parsedEmail.subject = String(payload.subject).trim();
        if (String(payload.body || '').trim()) parsedEmail.body = String(payload.body).trim();
        if (editedTo && /@/.test(editedTo)) parsedEmail.isEmail = true;
      }
      if (parsedEmail.isEmail) {
        if (is843fcColdEmailBlocked(currentJob, venture, project)) {
          await markJobSkippedByPolicy(currentJob, { to: parsedEmail.to });
          return;
        }
        console.log(`[Agent Worker] Sending approved Rerun email draft to ${parsedEmail.to}...`);
        const sendRes = await sendGmailEmail({
          to: parsedEmail.to,
          subject: parsedEmail.subject,
          body: parsedEmail.body,
          cc: String(payload.cc || '').trim(),
          attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
          accountEmail: payload.accountEmail || payload.account || '',
        });
        if (!sendRes.ok) {
          const friendlyErr = sendRes.needsReauth
            ? 'Gmail auto-send requires one-time OAuth permission. Run: node "/Users/justinevans/Desktop/ToDo App/mac-daemon/auth-gmail-send.js"'
            : sendRes.error || 'Failed to send email via Gmail.';
          await markJobFailed(currentJob.id, friendlyErr);
          return;
        }
        await markJobExecuted(currentJob.id, {
          action: 'gmail_sent',
          source: 'rerun_coworker',
          messageId: sendRes.messageId,
          threadId: sendRes.threadId,
          tokenFile: sendRes.tokenFile,
          to: parsedEmail.to,
          subject: parsedEmail.subject,
        });
        console.log(`[Agent Worker] Sent Rerun email draft (${sendRes.messageId}) to ${parsedEmail.to}.`);
        return;
      }

      // 4a. AppSumo Build-vs-Buy Scout: queue a Claude Code build per selected item (never Apple Notes).
      if (isAppSumoScoutJob(currentJob)) {
        await queueAppSumoScoutBuilds(currentJob);
        return;
      }

      // Other non-email rerun deliverables: Apple Notes only for SYNAPSE/book content or an explicit opt-in.
      const isBookDeliverable = /\b(synapse|book|chapter)\b/i.test(currentJob.title || '');
      if (!isBookDeliverable && payload.saveToAppleNotes !== true) {
        await markJobExecuted(currentJob.id, { action: 'acknowledged', source: 'rerun_coworker' });
        return;
      }
      const savedNote = await saveDeliverableNote({
        title: currentJob.title,
        content: currentJob.output_markdown,
        folder: isBookDeliverable ? 'SYNAPSE Book' : 'AI CEO / Rerun',
        source: 'rerun',
      });
      await markJobExecuted(currentJob.id, {
        action: 'saved_to_notes',
        source: 'rerun_coworker',
        noteId: savedNote?.id || null,
      });
      return;
    }

    // 4b. Rerun Coworker outbound handoff (MCP tool / webhook) — unchanged.
    if (currentJob.job_type === 'rerun_coworker') {
      const mcpTool = String(payload.mcpTool || '').trim();
      const webhookUrl = String(
        payload.rerunWebhookUrl ||
          payload.webhookUrl ||
          venture?.rerun_webhook_url ||
          settings?.default_rerun_webhook_url ||
          ''
      ).trim();

      if (mcpTool) {
        const mcpRes = await callRerunMcpTool(mcpTool, payload.mcpArgs || {
          title: currentJob.title,
          prompt: currentJob.output_markdown || currentJob.prompt,
          ventureName: venture?.name || '',
        });
        if (!mcpRes.ok) {
          await supabase
            .from('agent_jobs')
            .update({
              status: 'failed',
              execution_error: mcpRes.error || 'Rerun MCP call failed.',
              updated_at: nowIso,
            })
            .eq('id', currentJob.id);
          return;
        }
        await supabase
          .from('agent_jobs')
          .update({
            status: 'executed',
            executed_at: nowIso,
            execution_error: '',
            execution_result: { action: 'rerun_mcp_executed', mcpTool, result: mcpRes.result },
            updated_at: nowIso,
          })
          .eq('id', currentJob.id);
        return;
      }

      if (!webhookUrl) {
        await supabase
          .from('agent_jobs')
          .update({
            status: 'failed',
            execution_error: 'No Rerun Webhook URL configured. Add one in the Connections tab or Venture settings.',
            updated_at: nowIso,
          })
          .eq('id', currentJob.id);
        return;
      }

      const hookRes = await triggerRerunWebhook(webhookUrl, {
        event: 'rerun_coworker_handoff',
        jobId: currentJob.id,
        ventureId: currentJob.venture_id,
        ventureName: venture?.name || '',
        projectId: currentJob.project_id,
        coworkerName: payload.coworkerName || 'Rerun Coworker',
        title: currentJob.title,
        markdown: currentJob.output_markdown,
        payload,
      });

      if (!hookRes.ok) {
        await supabase
          .from('agent_jobs')
          .update({
            status: 'failed',
            execution_error: hookRes.error || 'Rerun webhook call failed.',
            updated_at: nowIso,
          })
          .eq('id', currentJob.id);
        return;
      }

      await supabase
        .from('agent_jobs')
        .update({
          status: 'executed',
          executed_at: nowIso,
          execution_error: '',
          execution_result: {
            action: 'rerun_webhook_triggered',
            status: hookRes.status,
            coworkerName: payload.coworkerName || 'Rerun Coworker',
            responseBody: hookRes.body,
          },
          updated_at: nowIso,
        })
        .eq('id', currentJob.id);
      return;
    }

    // 5. Market Research, Content Draft, or non-email Task Assist -> save to Notes (+ optional Rerun dispatch)
    const savedNote = await saveDeliverableNote({
      title: currentJob.title,
      content: currentJob.output_markdown,
      folder: venture?.name ? `AI CEO / ${venture.name}` : `AI CEO / ${project?.name || 'Deliverables'}`,
    });

    const rerunDispatches = await maybeDispatchRerunForJob(currentJob, venture, settings);

    await supabase
      .from('agent_jobs')
      .update({
        status: 'executed',
        executed_at: nowIso,
        execution_error: '',
        execution_result: {
          action: 'saved_to_notes',
          noteId: savedNote?.id || null,
          rerunDispatches,
        },
        updated_at: nowIso,
      })
      .eq('id', currentJob.id);
  } catch (err) {
    console.error(`[Agent Worker] Execution failed (${job.id}):`, err?.message || err);
    await supabase
      .from('agent_jobs')
      .update({
        status: 'failed',
        execution_error: String(err?.message || err),
        updated_at: new Date().toISOString(),
      })
      .eq('id', job.id);
  } finally {
    if (claimedJob) await approvalQueue.releaseClaim(supabase, claimedJob);
    inFlightIds.delete(job.id);
  }
}

const ORPHAN_RUNNING_MS = 25 * 60 * 1000; // > Claude Code's 8-minute cap with ample margin
const ORPHAN_RUNNING_ERROR = 'Daemon restarted while this job was running — tap Retry to run cleanly.';

/**
 * 'running' jobs untouched for 25+ minutes that this process is not working on were orphaned by a daemon restart
 * mid-run. Fail them (compare-and-set on status + updated_at) so they surface for a clean Retry instead of hanging.
 */
async function recoverOrphanedRunningJobs() {
  const cutoff = new Date(Date.now() - ORPHAN_RUNNING_MS).toISOString();
  const { data: stale, error } = await supabase
    .from('agent_jobs')
    .select('id,title,job_type,updated_at')
    .eq('status', 'running')
    .lt('updated_at', cutoff)
    .limit(25);
  if (error) {
    if (!isMissingTableError(error)) console.warn('[Agent Worker] Orphaned-running sweep failed:', error.message || error);
    return;
  }
  for (const job of stale || []) {
    if (inFlightIds.has(job.id)) continue;
    const { data: failed, error: upErr } = await supabase
      .from('agent_jobs')
      .update({ status: 'failed', execution_error: ORPHAN_RUNNING_ERROR, updated_at: new Date().toISOString() })
      .eq('id', job.id)
      .eq('status', 'running')
      .eq('updated_at', job.updated_at)
      .select('id');
    if (upErr) {
      if (!isMissingTableError(upErr)) console.warn(`[Agent Worker] Could not fail orphaned job ${job.id}:`, upErr.message || upErr);
      continue;
    }
    if (failed && failed.length) console.log(`[Agent Worker] Orphaned 'running' job → failed (daemon restart): ${job.job_type} "${String(job.title || '').slice(0, 80)}"`);
  }
}

const repoLockLogged = new Map(); // queued job id -> blocking job id (log each deferral once)

/**
 * Another code_change build in the same repo with uncommitted edits (running, or awaiting approval with changedFiles)
 * → return it so this build is deferred; two builds must never entangle working-tree edits in one repo.
 */
async function findRepoBuildConflict(job) {
  const raw = job.output_payload?.targetRepo;
  const repoKey = REPO_MAP[raw] ? raw : 'todo';
  const { data, error } = await supabase
    .from('agent_jobs')
    .select('id,title,status,output_payload')
    .eq('job_type', 'code_change')
    .in('status', ['running', 'needs_approval'])
    .eq('output_payload->>targetRepo', repoKey)
    .neq('id', job.id)
    .limit(50);
  if (error) {
    if (isMissingTableError(error)) return null;
    return { id: 'unknown', status: 'lookup_error', title: String(error.message || error).slice(0, 80), repoKey };
  }
  const blocker = (data || []).find((r) => Array.isArray(r.output_payload?.changedFiles) && r.output_payload.changedFiles.length > 0);
  return blocker ? { ...blocker, repoKey } : null;
}

async function drainAgentJobs() {
  if (!supabase || isDraining) return;
  isDraining = true;

  try {
    // 0. Fail 'running' jobs orphaned by a daemon restart (never re-run them silently).
    await recoverOrphanedRunningJobs().catch((e) => {
      if (!isMissingTableError(e)) console.warn('[Agent Worker] Orphaned-running sweep failed:', e?.message || e);
    });

    // 1. Execute newly approved jobs immediately (prioritize sending approved emails)
    const { data: approvedJobs, error: appErr } = await supabase
      .from('agent_jobs')
      .select('*')
      .eq('status', 'approved')
      .order('updated_at', { ascending: true })
      .limit(10);

    if (appErr) {
      if (isMissingTableError(appErr)) logMissingSchemaOnce(appErr);
      return;
    }

    for (const job of approvedJobs || []) {
      await executeApprovedJob(job);
    }

    // 2. Process queued jobs
    const { data: queuedJobs, error: qErr } = await supabase
      .from('agent_jobs')
      .select('*')
      .eq('status', 'queued')
      .order('created_at', { ascending: true })
      .limit(5);

    if (qErr) {
      if (isMissingTableError(qErr)) logMissingSchemaOnce(qErr);
      return;
    }

    for (const job of queuedJobs || []) {
      // External-send jobs that somehow landed in 'queued' (e.g. a webapp re-run) go back to approval, never auto-run.
      if (
        (job.job_type === 'social_reply' && !isAutoExecutableWithoutExternalSend(job)) ||
        job.job_type === 'report_dispatch' ||
        job.job_type === 'daily_changelog'
      ) {
        await supabase
          .from('agent_jobs')
          .update({ status: 'needs_approval', updated_at: new Date().toISOString() })
          .eq('id', job.id)
          .eq('status', 'queued');
        continue;
      }
      if (job.job_type === 'code_change') {
        // Claude Code runs can take up to 8 minutes — run in the background (one at a time)
        // so approvals (Slack/email) keep executing promptly. Atomic claim prevents duplicates.
        if (codeChangeRunning) continue;
        const blocker = await findRepoBuildConflict(job);
        if (blocker) {
          if (repoLockLogged.get(job.id) !== blocker.id) {
            repoLockLogged.set(job.id, blocker.id);
            console.log(`[Agent Worker] Deferring code_change "${String(job.title || '').slice(0, 60)}" — ${blocker.repoKey} repo has uncommitted edits from ${blocker.status} job ${blocker.id}.`);
          }
          continue;
        }
        repoLockLogged.delete(job.id);
        codeChangeRunning = true;
        processQueuedJob(job).finally(() => {
          codeChangeRunning = false;
        });
        continue;
      }
      await processQueuedJob(job);
    }

    // 3. Answer pending HITL clarification questions on training_brief cards (full-transcript path).
    await drainPendingHitlQuestions();

    // 4. Approval Queue supervision: log enqueues / webapp rejects / expiries to data/approval-decisions.jsonl.
    await approvalQueue.superviseQueue(supabase).catch((e) => {
      if (!isMissingTableError(e?.supabaseError || e)) console.warn('[Agent Worker] Approval supervision sweep failed:', e?.message || e);
    });
  } catch (err) {
    if (isMissingTableError(err)) {
      logMissingSchemaOnce(err);
    } else {
      console.error('[Agent Worker] Drain error:', err?.message || err);
    }
  } finally {
    isDraining = false;
  }
}

function startAgentWorker() {
  if (workerStarted) return;
  workerStarted = true;

  if (!supabase) {
    console.log('[Agent Worker] Supabase not configured. Autonomous agent worker skipped.');
    return;
  }

  console.log('[Agent Worker] Starting AI CEO, LeadOcean, Rerun & Gmail Auto-Send worker...');
  updateDaemonHeartbeat();
  drainAgentJobs();

  setInterval(() => updateDaemonHeartbeat(), HEARTBEAT_INTERVAL_MS);
  setInterval(() => drainAgentJobs(), POLL_INTERVAL_MS);

  try {
    supabase
      .channel('agent-jobs-daemon-listener')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'agent_jobs' }, () => {
        setTimeout(() => drainAgentJobs(), 250);
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'agent_jobs' }, (payload) => {
        const nextStatus = payload?.new?.status;
        if (nextStatus === 'approved' || nextStatus === 'queued') {
          setTimeout(() => drainAgentJobs(), 150);
        }
        if (payload?.new?.job_type === 'training_brief') {
          setTimeout(() => drainPendingHitlQuestions(), 150);
        }
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          console.log('[Agent Worker] Realtime listener active for instant approval execution.');
        }
      });
  } catch (err) {
    console.warn('[Agent Worker] Realtime listener fallback to 15s polling:', err?.message || err);
  }
}

if (require.main === module) {
  startAgentWorker();
}

module.exports = {
  startAgentWorker,
  drainAgentJobs,
  executeApprovedJob,
  updateDaemonHeartbeat,
  getAgentSettings,
  is843fcColdEmailBlocked,
  is843fcSponsorProposalBlocked,
  isAutoExecutableWithoutExternalSend,
  stageSlackApprovalCard,
  executeReportDispatch,
};
