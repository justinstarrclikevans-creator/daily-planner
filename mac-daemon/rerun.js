const DEFAULT_RERUN_MCP_URL = 'https://app.rerun.build/api/mcp/account';
const REQUEST_TIMEOUT_MS = 15000;

function getRerunMcpToken() {
  return (process.env.RERUN_MCP_TOKEN || process.env.RERUN_API_KEY || '').trim();
}

function isRerunMcpConfigured() {
  return Boolean(getRerunMcpToken());
}

function validateWebhookUrl(webhookUrl) {
  let parsed;
  try {
    parsed = new URL(String(webhookUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid webhook URL format.' };
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    return { ok: false, error: 'Webhook URL must use https:// (or http://localhost for local testing).' };
  }
  return { ok: true, url: parsed.toString() };
}

async function triggerRerunWebhook(webhookUrl, payload = {}) {
  const check = validateWebhookUrl(webhookUrl);
  if (!check.ok) {
    return { ok: false, status: 0, body: null, error: check.error };
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const secret = (process.env.RERUN_CALLBACK_SECRET || '').trim();
  if (secret) {
    headers['X-Rerun-Secret'] = secret;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(check.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: 'todo-companion-ai-ceo',
        timestamp: new Date().toISOString(),
        ...payload,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const text = await res.text();
    let parsedBody = text;
    try {
      parsedBody = text ? JSON.parse(text) : null;
    } catch {
      // keep raw text
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        body: parsedBody,
        error: `Rerun webhook returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
      };
    }

    return { ok: true, status: res.status, body: parsedBody, error: null };
  } catch (err) {
    clearTimeout(timeoutId);
    const msg = err?.name === 'AbortError' ? 'Rerun webhook request timed out after 15s.' : err.message || String(err);
    return { ok: false, status: 0, body: null, error: msg };
  }
}

async function callRerunMcpTool(toolName, args = {}) {
  const token = getRerunMcpToken();
  if (!token) {
    return { ok: false, status: 0, error: 'RERUN_MCP_TOKEN (or RERUN_API_KEY) is not configured in mac-daemon/.env' };
  }
  if (!toolName || !String(toolName).trim()) {
    return { ok: false, status: 400, error: 'toolName is required for Rerun MCP call.' };
  }

  const mcpUrl = (process.env.RERUN_MCP_URL || DEFAULT_RERUN_MCP_URL).trim();
  const check = validateWebhookUrl(mcpUrl);
  if (!check.ok) {
    return { ok: false, status: 0, error: check.error };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(check.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: String(toolName).trim(),
          arguments: args || {},
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `Rerun MCP HTTP ${res.status}: ${json?.error?.message || text.slice(0, 200)}`,
      };
    }

    if (json?.error) {
      return {
        ok: false,
        status: res.status,
        error: json.error.message || JSON.stringify(json.error),
      };
    }

    return { ok: true, status: res.status, result: json?.result ?? json };
  } catch (err) {
    clearTimeout(timeoutId);
    const msg = err?.name === 'AbortError' ? 'Rerun MCP request timed out after 15s.' : err.message || String(err);
    return { ok: false, status: 0, error: msg };
  }
}

const EMAIL_RE = /^[^\s@<>|]+@[^\s@<>|]+\.[^\s@<>|]+$/;
const MD_TO_RE = /^\s*\*\*To:\*\*\s*([^\s\n<>|]+@[^\s\n<>|]+)/im;
const MD_SUBJECT_RE = /^\s*\*\*Subject:\*\*\s*(.+)$/im;

function stripEmailHeaderLines(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  // Skip leading blank lines and **To:** / **Subject:** header lines.
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*\*\*(To|Subject):\*\*/i.test(line)) {
      i++;
      continue;
    }
    break;
  }
  // Optional horizontal rule separating header from body.
  if (i < lines.length && /^\s*-{3,}\s*$/.test(lines[i])) i++;
  return lines.slice(i).join('\n').trim();
}

/**
 * Detect whether a rerun_coworker job's deliverable is an outbound email draft.
 * Checks output_payload (to / recipientEmail) first, then the top of output_markdown
 * for `**To:** <email>` and optional `**Subject:** <line>` headers.
 */
function parseRerunEmailDraft(job) {
  if (!job) return { isEmail: false };
  const payload = job.output_payload || {};
  const markdown = String(job.output_markdown || '');

  let to = String(payload.to || payload.recipientEmail || '').trim();
  let subject = String(payload.subject || '').trim();
  let body = '';

  if (to && EMAIL_RE.test(to)) {
    body = String(payload.body || '').trim() || stripEmailHeaderLines(markdown);
    if (!subject) {
      const sm = markdown.match(MD_SUBJECT_RE);
      if (sm) subject = sm[1].trim();
    }
  } else {
    const tm = markdown.match(MD_TO_RE);
    to = tm ? tm[1].trim() : '';
    if (!to || !EMAIL_RE.test(to)) return { isEmail: false };
    const sm = markdown.match(MD_SUBJECT_RE);
    if (sm) subject = sm[1].trim();
    body = stripEmailHeaderLines(markdown);
  }

  return { isEmail: true, to, subject: subject || job.title || 'Follow-up', body };
}

const SYNAPSE_SPRINT_RE = /\b(synapse|book|chapter|manuscript|name framework|inner why|splashmap|splashmapping|tlc|tlcs|gpcsl|dojo)\b/i;

/**
 * Mirror a Letterly voice sprint about the SYNAPSE book into the Rerun book agent's workspace.
 * Never throws.
 */
async function maybeMirrorSynapseSprintToRerun({ noteId, title, verbatimText, folder, dateStr } = {}) {
  try {
    const agentId = (process.env.SYNAPSE_BOOK_RERUN_AGENT_ID || '').trim();
    if (!agentId || !isRerunMcpConfigured() || !verbatimText) return { skipped: true };

    const haystack = (folder || '') + '\n' + (title || '') + '\n' + verbatimText;
    if (!SYNAPSE_SPRINT_RE.test(haystack)) return { skipped: true };

    const path =
      'voice-sprints/' +
      (dateStr || new Date().toISOString().slice(0, 10)) +
      '_letterly-' +
      String(noteId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '') +
      '.md';
    const content =
      '# ' + (title || 'Letterly Voice Sprint') +
      '\n- Date: ' + (dateStr || '') +
      '\n- Letterly ID: ' + (noteId || '') +
      '\n- Folder: ' + (folder || '') +
      '\n\n## Verbatim Transcript\n\n' + verbatimText + '\n';

    const res = await callRerunMcpTool('upload_workspace_file', { agentId, path, content, encoding: 'utf8' });
    if (!res.ok) {
      console.warn(`[Rerun] SYNAPSE sprint mirror failed (${path}):`, res.error);
      return { ok: false, error: res.error };
    }
    console.log(`[Rerun] Mirrored SYNAPSE voice sprint to Rerun workspace: ${path}`);
    return { ok: true, path };
  } catch (err) {
    console.warn('[Rerun] SYNAPSE sprint mirror error:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

module.exports = {
  isRerunMcpConfigured,
  triggerRerunWebhook,
  callRerunMcpTool,
  parseRerunEmailDraft,
  maybeMirrorSynapseSprintToRerun,
};
