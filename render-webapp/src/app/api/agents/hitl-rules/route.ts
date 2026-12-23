import { NextRequest, NextResponse } from 'next/server';
import { guardApiMutation, MAX_API_BODY_BYTES } from '@/lib/apiGuard';
import { supabaseFetch, isMissingRelationResponse } from '@/lib/supabaseServer';
import { stampApproval } from '@/lib/approvalGate';

export const dynamic = 'force-dynamic';

const MAX_RULE_CHARS = 4000;
const RULE_SCOPES = ['classroom', 'case_management', 'both'] as const;
type RuleScope = (typeof RULE_SCOPES)[number];

const SCOPE_LABELS: Record<RuleScope, string> = {
  classroom: 'Classroom',
  case_management: 'Case Management',
  both: 'Classroom + Case Management',
};

/**
 * POST /api/agents/hitl-rules — "Change How Feedback Is Given".
 * Creates an `approved` knowledge_rule_save job; mac-daemon picks it up via Realtime and appends the rule
 * (verbatim, STT spellings fixed) to the Training-Agent + Turn90 coaching rules files. Never emails or Slacks.
 */
export async function POST(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({}));
    const ruleText = String(body?.ruleText ?? '').trim();
    if (!ruleText) {
      return NextResponse.json({ error: 'ruleText is required.' }, { status: 400 });
    }
    if (ruleText.length > MAX_RULE_CHARS) {
      return NextResponse.json({ error: `ruleText must be ${MAX_RULE_CHARS} characters or fewer.` }, { status: 400 });
    }
    const scope: RuleScope = RULE_SCOPES.includes(body?.scope) ? body.scope : 'both';
    const sourceJobId = typeof body?.sourceJobId === 'string' && body.sourceJobId.trim() ? body.sourceJobId.trim() : null;
    const nowIso = new Date().toISOString();

    const preview = ruleText.replace(/\s+/g, ' ').slice(0, 80);
    const title = `Coaching rule (${SCOPE_LABELS[scope]}): ${preview}${ruleText.length > 80 ? '…' : ''}`;
    const jobPayload = {
      id: crypto.randomUUID(),
      agent_role: 'ceo',
      job_type: 'knowledge_rule_save',
      title,
      prompt: 'Save supervisor coaching feedback rule to the Training-Agent and Turn90 coaching rules files.',
      // Approved immediately: a local file append only — nothing is sent to anyone.
      status: 'approved',
      output_markdown: ruleText,
      // Inserted as 'approved' → bind the approval to this exact content so the daemon's integrity gate accepts it.
      output_payload: stampApproval(
        {
          job_type: 'knowledge_rule_save',
          title,
          output_markdown: ruleText,
          output_payload: { ruleText, scope, sourceJobId, createdAt: nowIso },
        },
        'webapp_hitl_rule'
      ),
      revision_feedback: '',
      execution_result: {},
      execution_error: '',
      created_at: nowIso,
      updated_at: nowIso,
    };

    const res = await supabaseFetch('/agent_jobs', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(jobPayload),
    });
    if (!res || !res.ok) {
      const errText = res ? await res.text() : 'Supabase unreachable';
      return NextResponse.json(
        { error: errText, needsMigration: res ? isMissingRelationResponse(res.status, errText) : false },
        { status: res?.status || 502 }
      );
    }
    const rows = await res.json();
    return NextResponse.json({ success: true, job: Array.isArray(rows) ? rows[0] : jobPayload });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
