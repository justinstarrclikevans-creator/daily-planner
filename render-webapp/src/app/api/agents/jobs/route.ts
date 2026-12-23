import { NextRequest, NextResponse } from 'next/server';
import { supabaseFetch, isMissingRelationResponse } from '@/lib/supabaseServer';
import { HITL_LIST_KEYS, mergePayloadQaThreads, stripTempQaEntries } from '@/lib/hitl-qa';
import { guardApiMutation, MAX_API_BODY_BYTES } from '@/lib/apiGuard';
import { APPROVAL_GATE_KEY, stampApproval } from '@/lib/approvalGate';

/** Approval Queue: statuses a reviewer decision may start from (precondition enforced atomically in the PATCH filter). */
const DECIDABLE_FROM: Record<string, string[]> = {
  approve: ['needs_approval'],
  reject: ['needs_approval', 'failed', 'expired', 'queued'],
  retry_execute: ['failed', 'expired'],
};
/** Statuses that may only be reached through an explicit reviewer action — never via a raw `status` field. */
const REVIEWER_ONLY_STATUSES = new Set(['approved', 'executed', 'running']);

function denyMutation(req: NextRequest) {
  return guardApiMutation(req, { secret: process.env.TODO_API_SECRET, maxBytes: MAX_API_BODY_BYTES });
}

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const ventureId = searchParams.get('ventureId');
    const status = searchParams.get('status');
    const id = searchParams.get('id');

    const filters = ['select=*', 'order=created_at.desc', 'limit=100'];
    if (id) filters.push(`id=eq.${encodeURIComponent(id)}`);
    if (ventureId) filters.push(`venture_id=eq.${encodeURIComponent(ventureId)}`);
    if (status) filters.push(`status=eq.${encodeURIComponent(status)}`);

    const res = await supabaseFetch(`/agent_jobs?${filters.join('&')}`);
    if (!res) {
      return NextResponse.json({ jobs: [], needsMigration: false, error: 'Supabase unreachable' }, { status: 502 });
    }

    if (!res.ok) {
      const errText = await res.text();
      if (isMissingRelationResponse(res.status, errText)) {
        return NextResponse.json({ jobs: [], needsMigration: true });
      }
      return NextResponse.json({ jobs: [], needsMigration: false, error: errText }, { status: res.status });
    }

    const jobs = await res.json();
    return NextResponse.json({
      jobs: Array.isArray(jobs) ? jobs : [],
      needsMigration: false,
    });
  } catch (e) {
    return NextResponse.json({ jobs: [], needsMigration: false, error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const denied = denyMutation(req);
  if (denied) return denied;
  try {
    const body = await req.json();

    // Direct Rerun webhook test ping from Connections tab
    if (body.testWebhook === true) {
      const webhookUrl = String(body.webhookUrl || '').trim();
      let parsed: URL;
      try {
        parsed = new URL(webhookUrl);
      } catch {
        return NextResponse.json({ ok: false, error: 'Invalid webhook URL format.' }, { status: 400 });
      }

      const isHttps = parsed.protocol === 'https:';
      const isLocalHttp =
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

      if (!isHttps && !isLocalHttp) {
        return NextResponse.json(
          { ok: false, error: 'Webhook URL must use https:// (or http://localhost).' },
          { status: 400 }
        );
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      const secret = (process.env.RERUN_CALLBACK_SECRET || '').trim();
      if (secret) headers['X-Rerun-Secret'] = secret;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);
      try {
        const pingRes = await fetch(parsed.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            source: 'todo-companion-ai-ceo',
            event: 'test_ping',
            coworkerName: body.coworkerName || 'Rerun Coworker',
            timestamp: new Date().toISOString(),
            message: 'Test webhook ping from ToDo Webapp AI CEO.',
          }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        const text = await pingRes.text();
        if (!pingRes.ok) {
          return NextResponse.json(
            {
              ok: false,
              status: pingRes.status,
              error: `Webhook returned HTTP ${pingRes.status}${text ? `: ${text.slice(0, 180)}` : ''}`,
            },
            { status: 200 }
          );
        }
        return NextResponse.json({
          ok: true,
          status: pingRes.status,
          responsePreview: text.slice(0, 240),
        });
      } catch (err: any) {
        clearTimeout(timeoutId);
        return NextResponse.json(
          {
            ok: false,
            status: 0,
            error: err?.name === 'AbortError' ? 'Webhook timed out after 12s.' : err?.message || String(err),
          },
          { status: 200 }
        );
      }
    }

    const title = String(body.title || '').trim();
    if (!title) {
      return NextResponse.json({ error: 'Job title is required.' }, { status: 400 });
    }

    const nowIso = new Date().toISOString();
    const jobType = String(body.jobType || body.job_type || 'market_research');
    let requestedStatus = String(body.status || 'queued');
    // Strict 1-tap approval: outbound email / Slack jobs can only be created as drafts.
    // They reach 'approved' exclusively via the PATCH 'approve' action (Justin's tap).
    // Approval Queue: every agent action is created as queued (to draft) or needs_approval — never pre-approved.
    if (!['queued', 'needs_approval'].includes(requestedStatus)) {
      requestedStatus = 'queued';
    }
    const payload = {
      id: body.id || crypto.randomUUID(),
      venture_id: body.ventureId || body.venture_id || null,
      project_id: body.projectId || body.project_id || null,
      source_task_id: body.sourceTaskId || body.source_task_id || null,
      agent_role: String(body.agentRole || body.agent_role || 'researcher'),
      job_type: jobType,
      title,
      prompt: String(body.prompt || ''),
      status: requestedStatus,
      output_markdown: String(body.outputMarkdown || body.output_markdown || ''),
      output_payload: body.outputPayload || body.output_payload || {},
      revision_feedback: '',
      execution_result: {},
      execution_error: '',
      created_at: nowIso,
      updated_at: nowIso,
    };

    const res = await supabaseFetch('/agent_jobs', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload),
    });

    if (!res || !res.ok) {
      const errText = res ? await res.text() : 'Supabase unreachable';
      return NextResponse.json(
        {
          error: errText,
          needsMigration: res ? isMissingRelationResponse(res.status, errText) : false,
        },
        { status: res?.status || 502 }
      );
    }

    const created = await res.json();
    return NextResponse.json({
      success: true,
      job: Array.isArray(created) ? created[0] : payload,
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const denied = denyMutation(req);
  if (denied) return denied;
  try {
    const body = await req.json();
    const id = String(body.id || '').trim();
    if (!id) {
      return NextResponse.json({ error: 'Job id is required.' }, { status: 400 });
    }

    const action = String(body.action || '').trim();
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (body.outputMarkdown !== undefined || body.output_markdown !== undefined) {
      patch.output_markdown = String(body.outputMarkdown ?? body.output_markdown ?? '');
    }
    if (body.outputPayload !== undefined || body.output_payload !== undefined) {
      let nextPayload = body.outputPayload ?? body.output_payload ?? {};
      // HITL Q&A answers are written to output_payload by mac-daemon / hitl-ask while a client may still hold a stale
      // draft. Merge stored qaThreads back in (by qa.id, answered/error beats pending) so a draft save never erases them.
      if (nextPayload && HITL_LIST_KEYS.some((k) => Array.isArray(nextPayload[k]))) {
        nextPayload = stripTempQaEntries(nextPayload);
        const curRes = await supabaseFetch(`/agent_jobs?id=eq.${encodeURIComponent(id)}&select=output_payload&limit=1`);
        if (curRes && curRes.ok) {
          const rows = await curRes.json().catch(() => []);
          nextPayload = mergePayloadQaThreads(nextPayload, rows?.[0]?.output_payload);
        }
      }
      patch.output_payload = nextPayload;
    }
    if (body.title !== undefined) {
      // Title is part of the approval hash; status filters below keep it frozen once approved/executed.
      patch.title = String(body.title);
    }
    if (body.revisionFeedback !== undefined || body.revision_feedback !== undefined) {
      patch.revision_feedback = String(body.revisionFeedback ?? body.revision_feedback ?? '');
    }

    // Atomic precondition: the PATCH only matches rows still in an allowed "from" status.
    let statusFilter = '';
    const decisionKey = action === 'retry' && body.retryMode === 'execute' ? 'retry_execute' : action;
    switch (action) {
      case 'approve':
        patch.status = 'approved';
        patch.execution_error = '';
        break;
      case 'revise':
        patch.status = 'queued';
        patch.execution_error = '';
        statusFilter = '&status=not.in.(approved,executed)';
        break;
      case 'reject':
        patch.status = 'rejected';
        break;
      case 'retry':
        patch.status = body.retryMode === 'execute' ? 'approved' : 'queued';
        patch.execution_error = '';
        if (body.retryMode !== 'execute') statusFilter = '&status=not.in.(approved,executed)';
        break;
      default:
        if (body.status) {
          const requested = String(body.status);
          if (REVIEWER_ONLY_STATUSES.has(requested)) {
            return NextResponse.json({ error: `Status "${requested}" can only be set by a reviewer action.` }, { status: 400 });
          }
          patch.status = requested;
        }
        // Draft edits never touch an approved (about-to-execute / executing) action; titles also freeze once executed.
        statusFilter = patch.title !== undefined ? '&status=not.in.(approved,executed)' : '&status=neq.approved';
        break;
    }
    if (DECIDABLE_FROM[decisionKey]) {
      statusFilter = `&status=in.(${DECIDABLE_FROM[decisionKey].join(',')})`;
    }

    // Approve / retry-execute: bind the approval to the exact content being approved (payload hash stamp).
    if (patch.status === 'approved') {
      const curRes = await supabaseFetch(
        `/agent_jobs?id=eq.${encodeURIComponent(id)}&select=job_type,title,status,output_markdown,output_payload&limit=1`
      );
      const rows = curRes && curRes.ok ? await curRes.json().catch(() => []) : [];
      const current = rows?.[0];
      if (!current) {
        return NextResponse.json({ error: 'Job not found or Supabase unreachable.' }, { status: 404 });
      }
      patch.output_payload = stampApproval({
        job_type: current.job_type,
        title: (patch.title as string | undefined) ?? current.title,
        output_markdown: patch.output_markdown !== undefined ? patch.output_markdown : current.output_markdown,
        output_payload: patch.output_payload !== undefined ? patch.output_payload : current.output_payload,
      });
    } else if (patch.output_payload && typeof patch.output_payload === 'object') {
      // A stale client can never forge or carry forward a reviewer stamp outside an approve action.
      delete (patch.output_payload as Record<string, unknown>)[APPROVAL_GATE_KEY];
    }

    const res = await supabaseFetch(`/agent_jobs?id=eq.${encodeURIComponent(id)}${statusFilter}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    });

    if (!res || !res.ok) {
      const errText = res ? await res.text() : 'Supabase unreachable';
      return NextResponse.json({ error: errText }, { status: res?.status || 502 });
    }

    const updated = await res.json();
    if (statusFilter && Array.isArray(updated) && updated.length === 0) {
      return NextResponse.json(
        { error: 'This action was already decided or is executing — refresh to see its current status.' },
        { status: 409 }
      );
    }
    return NextResponse.json({
      success: true,
      job: Array.isArray(updated) ? updated[0] : null,
    });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const denied = denyMutation(req);
  if (denied) return denied;
  try {
    const { searchParams } = new URL(req.url);
    const id = String(searchParams.get('id') || '').trim();
    if (!id) {
      return NextResponse.json({ error: 'Job id is required.' }, { status: 400 });
    }

    const res = await supabaseFetch(`/agent_jobs?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });

    if (!res || !res.ok) {
      const errText = res ? await res.text() : 'Supabase unreachable';
      return NextResponse.json({ error: errText }, { status: res?.status || 502 });
    }

    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
