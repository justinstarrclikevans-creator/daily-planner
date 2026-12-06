const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const MCP_URL = 'https://mcp.letterly.app/mcp';
const OAUTH_TOKENS_PATH = path.join(__dirname, 'token_letterly.json');
// Legacy shared store — read once only to seed token_letterly.json if it doesn't exist yet.
const LEGACY_OAUTH_TOKENS_PATH = '/Users/justinevans/.gemini/antigravity/mcp_oauth_tokens.json';

// Single-flight lock: concurrent crons (15-min + hourly) share one in-flight refresh so a
// rotating refresh_token is never spent twice.
let refreshPromise = null;

function writeJsonAtomic(filePath, data) {
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
}

// Returns the parsed token store ({ [MCP_URL]: { token, client_id, token_url } }) or null.
function loadTokenStore() {
    if (fs.existsSync(OAUTH_TOKENS_PATH)) {
        return JSON.parse(fs.readFileSync(OAUTH_TOKENS_PATH, 'utf8'));
    }
    if (fs.existsSync(LEGACY_OAUTH_TOKENS_PATH)) {
        try {
            const legacy = JSON.parse(fs.readFileSync(LEGACY_OAUTH_TOKENS_PATH, 'utf8'));
            const entry = legacy[MCP_URL] || legacy['letterly'];
            if (entry) {
                const store = { [MCP_URL]: entry };
                writeJsonAtomic(OAUTH_TOKENS_PATH, store);
                console.log('[Letterly MCP] Migrated Letterly OAuth entry from legacy store to token_letterly.json');
                return store;
            }
        } catch (e) {
            console.error('[Letterly MCP] Failed to read legacy token store:', e.message);
        }
    }
    return null;
}

async function doRefreshOAuthToken() {
    try {
        const raw = loadTokenStore();
        if (!raw) return null;
        const entry = raw[MCP_URL] || raw['letterly'];
        if (!entry || !entry.token?.refresh_token || !entry.token_url) return null;

        const params = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: entry.token.refresh_token,
            client_id: entry.client_id || '',
            resource: MCP_URL
        });
        const resp = await fetch(entry.token_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString()
        });
        if (resp.ok) {
            const refreshed = await resp.json();
            entry.token.access_token = refreshed.access_token || entry.token.access_token;
            if (refreshed.refresh_token) entry.token.refresh_token = refreshed.refresh_token;
            if (refreshed.expires_in) {
                entry.token.expiry = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();
            }
            writeJsonAtomic(OAUTH_TOKENS_PATH, raw);
            console.log('[Letterly MCP] Successfully refreshed OAuth access token.');
            return entry.token.access_token;
        } else {
            const body = await resp.text().catch(() => '');
            console.error('[Letterly MCP] Refresh token call failed HTTP:', resp.status, body.slice(0, 300));
            return null;
        }
    } catch (e) {
        console.error('[Letterly MCP] Token refresh error:', e.message);
        return null;
    }
}

function refreshOAuthToken() {
    if (!refreshPromise) {
        refreshPromise = doRefreshOAuthToken().finally(() => {
            refreshPromise = null;
        });
    }
    return refreshPromise;
}

async function getValidAccessToken(forceRefresh = false) {
    if (forceRefresh) {
        return await refreshOAuthToken();
    }

    try {
        const raw = loadTokenStore();
        if (!raw) {
            if (process.env.LETTERLY_ACCESS_TOKEN && process.env.LETTERLY_ACCESS_TOKEN.trim()) {
                return process.env.LETTERLY_ACCESS_TOKEN.trim();
            }
            console.error('[Letterly MCP] Missing token_letterly.json — run auth-letterly-mcp.js');
            return null;
        }

        const entry = raw[MCP_URL] || raw['letterly'];
        if (!entry || !entry.token || !entry.token.access_token) {
            if (process.env.LETTERLY_ACCESS_TOKEN) return process.env.LETTERLY_ACCESS_TOKEN.trim();
            console.error('[Letterly MCP] No token found for', MCP_URL);
            return null;
        }

        // Check if token is near expiry (within 2 minutes) or already expired
        if (entry.token.expiry) {
            const expiryTime = new Date(entry.token.expiry).getTime();
            if (isNaN(expiryTime) || Date.now() > (expiryTime - 120000)) {
                console.log('[Letterly MCP] Token expired or nearing expiry; refreshing...');
                const refreshed = await refreshOAuthToken();
                if (refreshed) return refreshed;
            }
        }

        return entry.token.access_token;
    } catch (e) {
        console.error('[Letterly MCP] Error reading token file:', e.message);
        return process.env.LETTERLY_ACCESS_TOKEN || null;
    }
}

async function callLetterlyMCPTool(toolName, args = {}, isRetry = false) {
    let accessToken = await getValidAccessToken(false);
    if (!accessToken) return null;

    let resp = await fetch(MCP_URL, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream'
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: Date.now(),
            method: 'tools/call',
            params: {
                name: toolName,
                arguments: args
            }
        })
    });

    if (resp.status === 401 && !isRetry) {
        console.warn('[Letterly MCP] Received HTTP 401. Forcing token refresh and retrying once...');
        accessToken = await refreshOAuthToken();
        if (accessToken) {
            return await callLetterlyMCPTool(toolName, args, true);
        }
    }

    if (!resp.ok) {
        throw new Error(`Letterly MCP HTTP ${resp.status}`);
    }

    const text = await resp.text();
    // Parse SSE or JSON response
    const dataLines = text.split('\n').filter(line => line.startsWith('data: '));
    for (const line of dataLines) {
        const jsonStr = line.replace(/^data:\s*/, '').trim();
        try {
            const parsed = JSON.parse(jsonStr);
            if (parsed.result?.content) {
                return parsed.result.content.map(c => c.text || '').join('\n');
            }
        } catch (e) {}
    }

    try {
        const parsed = JSON.parse(text);
        if (parsed.result?.content) {
            return parsed.result.content.map(c => c.text || '').join('\n');
        }
    } catch (e) {}

    return null;
}

function parseTimestamp(rawDateStr) {
    if (!rawDateStr) return 0;
    const str = String(rawDateStr).trim();
    // Check if numeric unix timestamp
    if (/^\d{10,13}$/.test(str)) {
        let num = parseInt(str, 10);
        if (num < 10000000000) num *= 1000;
        return num;
    }
    const parsed = Date.parse(str);
    return isNaN(parsed) ? 0 : parsed;
}

function parseListNotesOutput(rawText) {
    if (!rawText) return [];
    
    // First, check if rawText is JSON
    try {
        const parsed = JSON.parse(rawText);
        const list = Array.isArray(parsed) ? parsed : (parsed.notes || parsed.items || []);
        if (Array.isArray(list) && list.length > 0) {
            return list.map(item => ({
                id: item.id || item.note_id,
                title: item.title || item.name || `Note #${item.id}`,
                created: parseTimestamp(item.created_at || item.created),
                updated: parseTimestamp(item.updated_at || item.updated || item.created_at),
                preview: item.transcription || item.content || item.preview || JSON.stringify(item)
            }));
        }
    } catch (e) {}

    // Fallback: parse text blocks
    const notes = [];
    const blocks = rawText.split(/\n(?=Note\s*#?\d+:)/i);
    for (const block of blocks) {
        const headerMatch = block.match(/Note\s*#?(\d+):\s*(.+)/i);
        if (!headerMatch) continue;
        const id = parseInt(headerMatch[1], 10);
        const title = headerMatch[2].trim();
        const createdMatch = block.match(/Created:\s*([^\n]+)/i);
        const updatedMatch = block.match(/Updated:\s*([^\n]+)/i);
        const created = createdMatch ? parseTimestamp(createdMatch[1]) : 0;
        const updated = updatedMatch ? parseTimestamp(updatedMatch[1]) : created;
        notes.push({
            id,
            title,
            created: created || Date.now(),
            updated: updated || created || Date.now(),
            preview: block
        });
    }
    return notes;
}

async function getRecentLetterlyNotes(sinceTimestamp = 0, { excludeIds = null } = {}) {
    try {
        console.log('[Letterly MCP] Checking recent recordings via MCP...');
        const rawList = await callLetterlyMCPTool('list_notes', { page: 1, page_size: 20 });
        if (!rawList) {
            console.log('[Letterly MCP] No response returned from list_notes.');
            return [];
        }
        
        const parsedList = parseListNotesOutput(rawList);
        console.log(`[Letterly MCP] Retrieved ${parsedList.length} total notes from account.`);
        
        // Default to looking back 14 days if sinceTimestamp is 0, to make sure recent recordings are included
        const minTime = sinceTimestamp || (Date.now() - 14 * 24 * 60 * 60 * 1000);

        const exclude = excludeIds ? new Set(Array.from(excludeIds).map(String)) : null;
        const recentNotes = parsedList.filter(n =>
            Math.max(n.created, n.updated) >= minTime && !(exclude && exclude.has(String(n.id)))
        );
        if (recentNotes.length === 0) {
            console.log(`[Letterly MCP] 0 notes newer than timestamp ${new Date(minTime).toLocaleString()}.`);
            return [];
        }

        console.log(`[Letterly MCP] Found ${recentNotes.length} notes matching time window.`);
        const fullNotes = [];
        for (const item of recentNotes) {
            try {
                const fullText = await callLetterlyMCPTool('get_note', { note_id: item.id, offset: 0 });
                let content = item.preview;
                if (fullText && !fullText.toLowerCase().includes('rate limit') && !fullText.toLowerCase().startsWith('error')) {
                    content = fullText;
                }
                fullNotes.push({
                    id: item.id,
                    title: item.title,
                    timestamp: Math.max(item.created, item.updated),
                    content: content
                });
            } catch (err) {
                console.error(`[Letterly MCP] Error fetching full note #${item.id}:`, err.message);
                fullNotes.push({
                    id: item.id,
                    title: item.title,
                    timestamp: Math.max(item.created, item.updated),
                    content: item.preview
                });
            }
        }
        return fullNotes;
    } catch (err) {
        console.error('[Letterly MCP] Failed to fetch Letterly notes:', err.message);
        return [];
    }
}

/** Fetch one page of the Letterly note list (parsed). Used by the training backfill. */
async function listLetterlyNotesPage(page = 1, pageSize = 50) {
    const raw = await callLetterlyMCPTool('list_notes', { page, page_size: pageSize });
    return { raw, notes: parseListNotesOutput(raw) };
}

/** Fetch the full raw transcript of one Letterly note (falls back to null on error/rate-limit). */
async function getLetterlyNoteFull(noteId) {
    const fullText = await callLetterlyMCPTool('get_note', { note_id: noteId, offset: 0 });
    if (!fullText) return null;
    const lower = fullText.toLowerCase();
    if (lower.includes('rate limit') || lower.startsWith('error')) return null;
    return fullText;
}

module.exports = {
    getRecentLetterlyNotes,
    callLetterlyMCPTool,
    listLetterlyNotesPage,
    getLetterlyNoteFull,
    parseListNotesOutput
};
