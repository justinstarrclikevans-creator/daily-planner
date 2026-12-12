import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import fallbackRaw from './fallback-todos.json';
import fallbackCalendarRaw from './fallback-calendar.json';
import taggingRules from './tagging-rules.json';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://irlqhowgimaxmnpiocmp.supabase.co';
// Anon key comes only from the environment (render-webapp/.env locally, Render env vars in prod).
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

let browserClient: SupabaseClient | null = null;

/**
 * Lazily creates the anon Supabase client on first use. createClient() throws when the key is
 * empty, so it must never run at module import time: server routes import only types/constants
 * from this module, and `next build` may run without NEXT_PUBLIC_SUPABASE_ANON_KEY set.
 */
export function getSupabaseClient(): SupabaseClient {
  if (!browserClient) {
    if (!supabaseAnonKey && typeof window !== 'undefined') {
      console.warn('[supabase] NEXT_PUBLIC_SUPABASE_ANON_KEY is not set; Supabase requests will be rejected.');
    }
    // Placeholder keeps createClient from throwing; requests simply fail auth until the env var is set.
    browserClient = createClient(supabaseUrl, supabaseAnonKey || 'missing-anon-key');
  }
  return browserClient;
}

/** Drop-in for the previous eagerly created client: property access is forwarded to the lazy client. */
export const supabase: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop) {
    const client = getSupabaseClient();
    const value = Reflect.get(client as object, prop, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});

export type Subtask = {
  id: string;
  title: string;
  isCompleted: boolean;
};

export type TaskPriority = 'high' | 'medium' | 'low';

export type Task = {
  id: string;
  projectId?: string | null;
  title: string;
  description?: string | null;
  listName: string;
  status: 'pending' | 'completed';
  dueDate?: string | null;
  source?: string;
  appleReminderId?: string | null;
  estimatedMinutes: number;
  actualSeconds?: number;
  priority: TaskPriority;
  inPlayQueue: boolean;
  firstFiveMinutes?: string | null;
  subtasks: Subtask[];
  tags?: string[];
  createdAt?: string;
  completedAt?: string | null;
};

export type Project = {
  id: string;
  name: string;
  slug: string;
  color: string;
  icon: string;
  goal: string;
  keywords?: string[];
  instructions?: string;
  scheduleRule?: string;
  customActiveDays?: number[];
};

export type Note = {
  id: string;
  title: string;
  content: string;
  folder: string;
  apple_note_id?: string | null;
  source?: string;
  created_at?: string;
  updated_at?: string;
};

export type SunsamaChannel = {
  tag: string;
  label: string;
  color: string;
  isCustom?: boolean;
};

export const CHANNEL_COLORS = [
  '#6366F1', // indigo
  '#EF4444', // red
  '#10B981', // emerald
  '#F59E0B', // amber
  '#8B5CF6', // violet
  '#3B82F6', // blue
  '#EC4899', // pink
  '#14B8A6', // teal
  '#F97316', // orange
  '#06B6D4', // cyan
];

export const SUNSAMA_CHANNELS: SunsamaChannel[] = [
  { tag: 'general', label: 'general', color: '#64748B' },
  ...taggingRules.projects.map((p, idx) => ({
    tag: p.tag.toLowerCase(),
    label: p.label,
    color: CHANNEL_COLORS[idx % CHANNEL_COLORS.length],
  })),
];

export const DEFAULT_PROJECTS: Project[] = [
  {
    id: '11111111-1111-1111-1111-111111111111',
    name: 'General',
    slug: 'general',
    color: '#6366F1',
    icon: 'folder',
    goal: 'Default open list for all unassigned tasks',
    keywords: [],
    instructions: 'Default list for tasks until assigned to a specific project.',
  },
];

export function extractSubtasks(description?: string | null): Subtask[] {
  if (!description) return [];
  const lines = description.split('\n');
  const items: Subtask[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('- [ ] ')) {
      items.push({ id: crypto.randomUUID(), title: trimmed.substring(6).trim(), isCompleted: false });
    } else if (trimmed.toLowerCase().startsWith('- [x] ')) {
      items.push({ id: crypto.randomUUID(), title: trimmed.substring(6).trim(), isCompleted: true });
    }
  }
  return items;
}

export function extractHashtags(text?: string | null): string[] {
  if (!text) return [];
  const matches = text.match(/#([a-zA-Z0-9_\-]+)/g) || [];
  return Array.from(new Set(matches.map((m) => m.substring(1).toLowerCase())));
}

export function cleanTaskTitle(title: string): string {
  return (title || '')
    .replace(/!+/g, '')
    .replace(/\s*#[a-zA-Z0-9_\-]+/g, '')
    .replace(/\[⏱\s*\d+m\]/g, '')
    .trim() || title;
}

export type CalendarTimelineEvent = {
  id: string;
  title: string;
  start: string;
  end?: string;
  durationMinutes: number;
  location?: string;
  calendarName?: string;
};

export function getChannelForTask(
  task: Task,
  channels: SunsamaChannel[] = SUNSAMA_CHANNELS
): SunsamaChannel {
  const tags = [
    ...(task.tags || []),
    ...extractHashtags(task.title),
    ...extractHashtags(task.description),
  ].map((t) => t.toLowerCase());

  for (const ch of channels) {
    if (ch.tag !== 'general' && tags.includes(ch.tag)) {
      return ch;
    }
  }

  const general = channels.find((c) => c.tag === 'general');
  return general || channels[0] || SUNSAMA_CHANNELS[0];
}

export function buildTaskDescription(params: {
  cleanNotes?: string;
  estimatedMinutes?: number;
  inPlayQueue?: boolean;
  subtasks?: Subtask[];
  tags?: string[];
}): string {
  const headerTokens: string[] = [];
  if (params.estimatedMinutes && params.estimatedMinutes > 0) {
    headerTokens.push(`[⏱ ${params.estimatedMinutes}m]`);
  }
  if (params.inPlayQueue) {
    headerTokens.push('[▶️ Queue]');
  }
  if (params.tags && params.tags.length > 0) {
    for (const raw of params.tags) {
      const clean = raw.replace(/^#/, '').trim().toLowerCase();
      if (clean) headerTokens.push(`#${clean}`);
    }
  }

  const lines: string[] = [];
  if (headerTokens.length > 0) {
    lines.push(headerTokens.join(' '));
  }
  if (params.cleanNotes && params.cleanNotes.trim()) {
    lines.push(params.cleanNotes.trim());
  }
  if (params.subtasks && params.subtasks.length > 0) {
    for (const s of params.subtasks) {
      lines.push(`- [${s.isCompleted ? 'x' : ' '}] ${s.title}`);
    }
  }
  return lines.join('\n').trim();
}

export function extractCleanNotes(description?: string | null): string {
  if (!description) return '';
  const lines = description
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (t.startsWith('- [ ] ') || t.toLowerCase().startsWith('- [x] ')) return false;
      if (t.startsWith('⚡ First 5 Minutes:')) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/\[⏱\s*\d+m\]/g, '')
        .replace(/\[▶️\s*Queue\]/g, '')
        .replace(/#[a-zA-Z0-9_\-]+/g, '')
        .trim()
    )
    .filter(Boolean);
  return lines.join('\n').trim();
}

export function serializeSubtasksIntoDescription(originalDesc: string | null | undefined, subtasks: Subtask[]): string {
  const base = originalDesc || '';
  const lines = base.split('\n').filter((l) => !l.trim().startsWith('- [ ] ') && !l.trim().toLowerCase().startsWith('- [x] '));
  const subtaskLines = subtasks.map((s) => `- [${s.isCompleted ? 'x' : ' '}] ${s.title}`);
  return [...lines, ...subtaskLines].join('\n').trim();
}

export function isTaskScheduledForFuture(dueDate?: string | null): boolean {
  if (!dueDate) return false;
  const due = new Date(dueDate);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDueDate = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
  return startOfDueDate > startOfToday;
}

export function matchTaskToProject(
  task: { projectId?: string | null; listName?: string | null; title?: string; description?: string | null },
  projects: Project[]
): Project {
  if (task.projectId) {
    const byId = projects.find((p) => p.id === task.projectId);
    if (byId) return byId;
  }
  const general = projects.find((p) => p.slug === 'general' || p.name.toLowerCase() === 'general');
  return general || projects[0] || DEFAULT_PROJECTS[0];
}

export function getFallbackCalendarEvents(): CalendarTimelineEvent[] {
  return (fallbackCalendarRaw as any[]).map((ev, idx) => ({
    id: ev.id || `cal-${idx}`,
    title: ev.title || ev.summary || 'Calendar Event',
    start: ev.start,
    end: ev.end,
    durationMinutes: ev.durationMinutes || 30,
    location: ev.location || '',
    calendarName: ev.calendarName || 'Calendar',
  }));
}

export function getFallbackTasks(projects: Project[]): Task[] {
  return (fallbackRaw as any[])
    .filter((item) => !(item.notes || '').includes('[Calendar Event]'))
    .map((item, idx) => {
      const id = item.appleReminderId || `fallback-${idx}`;
      const subtasks = extractSubtasks(item.notes);

      let estimatedMinutes = 15;
      const durMatch = (item.notes || '').match(/\[⏱\s*(\d+)m\]/);
      if (durMatch && durMatch[1]) {
        estimatedMinutes = parseInt(durMatch[1], 10);
      }

      let priority: TaskPriority = 'medium';
      const notesLower = (item.notes || '').toLowerCase();
      if (notesLower.includes('[🔥 high]') || notesLower.includes('priority: high')) {
        priority = 'high';
      } else if (notesLower.includes('[🌱 low]') || notesLower.includes('priority: low')) {
        priority = 'low';
      }

      const inPlayQueue = (item.notes || '').includes('[▶️ Queue]');
      const cleanNotes = (item.notes || '').replace(/\s*#[a-zA-Z0-9_\-]+/g, '').trim();

      const task: Task = {
        id,
        projectId: null,
        title: cleanTaskTitle(item.title),
        description: cleanNotes,
        listName: 'General',
        status: 'pending',
        dueDate: item.dueDate || null,
        appleReminderId: item.appleReminderId || id,
        estimatedMinutes,
        priority,
        inPlayQueue,
        subtasks,
        tags: [],
        createdAt: new Date().toISOString(),
      };
      return task;
    });
}

export type AgentRole = 'ceo' | 'researcher' | 'leads' | 'outreach' | 'content' | 'rerun' | 'trainer' | 'builder';

// The 7 canonical "One Brain" note folders (always visible in Notes).
export const CANONICAL_NOTE_FOLDERS = [
  'Training (Turn90 & SYNAPSE)',
  'Turn90 Ops & Dual L10s',
  'SYNAPSE & Book',
  '843FC',
  'Liturgy & Quotes',
  'App Build Backlog',
  'Home & Budget',
] as const;

export type CanonicalNoteFolder = (typeof CANONICAL_NOTE_FOLDERS)[number];

export type AgentJobType =
  | 'plan_venture'
  | 'market_research'
  | 'lead_search'
  | 'email_outreach'
  | 'content_draft'
  | 'task_assist'
  | 'rerun_coworker'
  | 'slack_message'
  | 'code_change'
  | 'training_brief'
  | 'l10_brief'
  | 'liturgy_brief'
  | 'knowledge_promote'
  | 'knowledge_rule_save';

export type CodeChangeRepo = 'todo' | 'turn90' | 'synapse' | 'liturgy' | 'resource';

/** output_payload.creditEstimate on code_change / build jobs (mac-daemon/code-runner.js). */
export type CreditEstimate = {
  tier: 'Low' | 'Medium' | 'High';
  /** e.g. "~25k–50k tokens" */
  estimatedTokens: string;
  /** e.g. "~$0.15–$0.35" */
  estimatedCostUsd: string;
  runner: 'Claude Code' | 'Gemini';
  summary: string;
};
export type CodeChangeExecutionMode = 'antigravity_claude' | 'claude_direct';

export type SlackMessagePayload = {
  isSlack?: boolean;
  recipientName?: string;
  recipientQuery?: string;
  recipientEdited?: boolean;
  slackUserId?: string | null;
  slackChannelId?: string | null;
  slackHandle?: string;
  resolveError?: string | null;
  messageText?: string;
  verbatimQuote?: string;
};

export type ProposedSlackCheckin = {
  recipientName: string;
  messageText: string;
  selected?: boolean;
};

export type TrainingBriefHitlDecision = 'approve' | 'override' | 'flag_retrain';

/** One clarifying question Justin asked on a HITL review card (output_payload[listKey][idx].qaThread). */
export type HitlQaEntry = {
  id: string;
  question: string;
  answer?: string;
  status: 'pending' | 'answered' | 'error';
  source?: 'full_transcript' | 'brief_summary_fallback';
  askedAt: string;
  answeredAt?: string;
  error?: string;
};

export type TrainingBriefHitlListKey = 'classroomHitlItems' | 'cmHitlItems';

/** Human-in-the-Loop review item for training_brief jobs (classroomHitlItems / cmHitlItems). */
export type TrainingBriefHitlItem = {
  evalId: number;
  /** Full-day classroom cards: every underlying Turn90 eval row id (AM + PM). Single-session items carry [evalId]. */
  evalIds?: number[];
  /** Number of classes merged into this card (only present when > 1). */
  sessionCount?: number;
  type: 'classroom' | 'case_management';
  sessionDate: string;
  location: string;
  sessionTitle: string;
  summary: string;
  /** Classroom only — qualitative coaching feedback (never numeric scores). */
  facilitator?: string;
  coachingFeedback?: string;
  /** Case management only. */
  caseManager?: string;
  sessionType?: string;
  feedback?: string;
  nextSessionRecommendations?: string;
  decision: TrainingBriefHitlDecision | null;
  supervisorCorrection: string;
  /** When true (override / flag_retrain only), the verbatim correction is saved to Training-Agent daily-briefs/. */
  saveToKnowledgeBase?: boolean;
  /** Clarification Q&A thread — answered by mac-daemon (full transcript) or Render (summary fallback). */
  qaThread?: HitlQaEntry[];
};

/** A flag that also appeared in prior briefs of the same scope (mac-daemon/brief-history.js). */
export type RecurringIssue = {
  issue: string;
  entity: string;
  occurrences: number;
  firstSeenDate: string;
  lastSeenDate: string;
  evidence: string;
  /** Who: facilitator / case manager name (e.g. "Matt Carlisle"). */
  person?: string;
  /** Where: canonical center (e.g. "Spartanburg"). */
  center?: string;
  /** When: sorted distinct session dates across prior + current hits. */
  sessionDates?: string[];
};

export type BriefScope = 'classroom_center' | 'case_management' | 'program_archive' | 'combined';

export const CLASSROOM_BRIEF_CENTERS = ['Charleston', 'Columbia', 'Spartanburg'] as const;
export type ClassroomBriefCenter = (typeof CLASSROOM_BRIEF_CENTERS)[number];

/** output_payload for training_brief jobs. */
export type TrainingBriefPayload = {
  days?: number;
  briefDate?: string;
  briefScope?: BriefScope;
  /** classroom_center briefs only. */
  center?: string;
  sourceCounts?: Record<string, number>;
  classroomWindow?: string;
  caseManagementWindow?: string;
  filePath?: string | null;
  proposedSlackCheckins?: ProposedSlackCheckin[];
  classroomHitlItems?: TrainingBriefHitlItem[];
  cmHitlItems?: TrainingBriefHitlItem[];
  recurringIssues?: RecurringIssue[];
};

/** Structured Human-in-the-Loop decisions for l10_brief jobs (output_payload.l10HitlItems). */
export type L10HitlDecision = {
  idsIssues: 'keep' | 'defer' | 'drop';
  suggestedTodos: 'add_todo' | 'stage_outreach' | 'skip';
  openLoops: 'stage_checkin' | 'resolved' | 'keep_open';
  rocksHeadlines: 'acknowledge' | 'add_correction';
};

export type L10HitlListKey = keyof L10HitlDecision;

export type L10HitlItem<K extends L10HitlListKey = L10HitlListKey> = {
  id: string;
  text: string;
  decision: L10HitlDecision[K];
  note: string;
  /** openLoops only. */
  person?: string;
};

export type L10HitlItems = {
  idsIssues: L10HitlItem<'idsIssues'>[];
  suggestedTodos: L10HitlItem<'suggestedTodos'>[];
  openLoops: (L10HitlItem<'openLoops'> & { person: string })[];
  rocksHeadlines: L10HitlItem<'rocksHeadlines'>[];
};

export type L10BriefPayload = {
  l10Type?: 'program' | 'leadership';
  briefDate?: string;
  agendaNoteId?: string | null;
  sourceCounts?: Record<string, number>;
  l10HitlItems?: L10HitlItems;
  briefScope?: BriefScope;
  recurringIssues?: RecurringIssue[];
};

export type KnowledgePromoteMode = 'resource' | 'skill';
export type KnowledgeTargetRepo = 'Training-Agent' | 'Turn90' | 'SYNAPSE App' | 'Assistant';

/** output_payload for knowledge_promote jobs (Notes → Knowledge Base graduation). */
export type KnowledgePromotePayload = {
  noteId: string;
  noteTitle: string;
  mode: KnowledgePromoteMode;
  targetRepo: KnowledgeTargetRepo;
  /** Filled in by the daemon when the draft is staged for approval. */
  slug?: string;
  targetPath?: string;
  draftedContent?: string;
};

export type AgentJobStatus =
  | 'queued'
  | 'running'
  | 'needs_approval'
  | 'approved'
  | 'executed'
  | 'rejected'
  | 'failed';

export type RerunCoworkerConfig = {
  id: string;
  name: string;
  role: string;
  webhookUrl: string;
  autoTriggers: AgentJobType[];
};

export type DaemonCapabilities = {
  gmailSendReady?: boolean;
  gmailTokenFile?: string | null;
  leadoceanConfigured?: boolean;
  rerunMcpConfigured?: boolean;
  geminiConfigured?: boolean;
  slackReady?: boolean;
  letterlyReady?: boolean;
  claudeCodeReady?: boolean;
  antigravityApiReady?: boolean;
};

export type AgentSettings = {
  id: string;
  default_rerun_webhook_url: string;
  rerun_coworkers: RerunCoworkerConfig[];
  default_from_email: string;
  auto_send_on_approve: boolean;
  /** Important To-Do SMS/iMessage nudges from mac-daemon/todo-nudger.js (default true). */
  sms_nudges_enabled?: boolean;
  daemon_heartbeat_at?: string | null;
  daemon_capabilities?: DaemonCapabilities;
  updated_at?: string;
};

export type AgentVenture = {
  id: string;
  project_id?: string | null;
  name: string;
  slug: string;
  idea_prompt: string;
  target_audience: string;
  icp_query: string;
  stage: 'planning' | 'active' | 'paused' | string;
  autopilot_enabled: boolean;
  strategy_markdown: string;
  rerun_webhook_url: string;
  created_at?: string;
  updated_at?: string;
};

export type LeadRecord = {
  id?: string;
  name: string;
  firstName?: string;
  lastName?: string;
  title?: string;
  company?: string;
  email?: string;
  linkedinUrl?: string;
  location?: string;
  domain?: string;
  selected?: boolean;
};

export type EmailOutreachPayload = {
  to?: string;
  toName?: string;
  company?: string;
  title?: string;
  linkedinUrl?: string;
  subject?: string;
  body?: string;
  isEmail?: boolean;
};

export type AgentJob = {
  id: string;
  venture_id?: string | null;
  project_id?: string | null;
  source_task_id?: string | null;
  agent_role: AgentRole | string;
  job_type: AgentJobType | string;
  title: string;
  prompt: string;
  status: AgentJobStatus | string;
  output_markdown: string;
  output_payload: Record<string, any>;
  revision_feedback: string;
  execution_result: Record<string, any>;
  execution_error: string;
  created_at?: string;
  updated_at?: string;
  executed_at?: string | null;
};

export type InnerWhyData = {
  necessity: string;
  aptitude: string;
  motive: string;
  enjoyment: string;
  statement: string;
  updatedAt: string;
};

export type DailyProcessGoal = {
  text: string;
  dateKey: string; // YYYY-MM-DD in America/New_York
  rating?: number; // 1..5
  createdAt: string;
  ratedAt?: string;
};

export type SynapseAnchorState = {
  innerWhy: InnerWhyData | null;
  currentGoal: DailyProcessGoal | null;
  goalHistory: DailyProcessGoal[];
  skippedReviewDateKey?: string | null;
};

export function getEasternDateKey(date: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}
