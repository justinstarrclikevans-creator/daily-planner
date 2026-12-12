const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const PORT = 3333;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const OAUTH_TOKENS_PATH = path.join(__dirname, 'token_letterly.json');

function writeJsonAtomic(filePath, data) {
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
}

async function main() {
    // 1. Dynamically register a fresh MCP OAuth client (RFC 7591)
    const regResp = await fetch('https://api.letterly.app/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_name: 'ToDo Companion Letterly MCP',
            redirect_uris: [REDIRECT_URI],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none'
        })
    });
    if (!regResp.ok) {
        throw new Error(`Dynamic client registration failed (${regResp.status}): ${await regResp.text()}`);
    }
    const regData = await regResp.json();
    const CLIENT_ID = regData.client_id;

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');

    const authUrl = 'https://api.letterly.app/authorize?' + new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'notes:read user:read',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        resource: 'https://mcp.letterly.app/mcp'
    });

    const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
        if (reqUrl.pathname !== '/callback') {
            res.writeHead(404);
            res.end();
            return;
        }

        const code = reqUrl.searchParams.get('code');
        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(`<h3>Letterly OAuth error: ${errParam}</h3>`);
            return;
        }
        if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end('<h3>Error: Missing authorization code from Letterly.</h3>');
            return;
        }

        console.log('[Letterly OAuth] Received authorization code. Exchanging for token...');
        try {
            const tokenParams = new URLSearchParams({
                grant_type: 'authorization_code',
                client_id: CLIENT_ID,
                code,
                redirect_uri: REDIRECT_URI,
                code_verifier: verifier,
                resource: 'https://mcp.letterly.app/mcp'
            });

            const tokenResp = await fetch('https://api.letterly.app/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: tokenParams.toString()
            });

            if (!tokenResp.ok) {
                const errBody = await tokenResp.text();
                throw new Error(`Token exchange failed (${tokenResp.status}): ${errBody}`);
            }

            const tokenData = await tokenResp.json();

            let allTokens = {};
            if (fs.existsSync(OAUTH_TOKENS_PATH)) {
                try {
                    allTokens = JSON.parse(fs.readFileSync(OAUTH_TOKENS_PATH, 'utf8'));
                } catch {}
            }

            allTokens['https://mcp.letterly.app/mcp'] = {
                token: {
                    access_token: tokenData.access_token,
                    refresh_token: tokenData.refresh_token,
                    expiry: new Date(Date.now() + (tokenData.expires_in || 3600) * 1000).toISOString()
                },
                client_id: CLIENT_ID,
                token_url: 'https://api.letterly.app/token'
            };

            writeJsonAtomic(OAUTH_TOKENS_PATH, allTokens);
            console.log('[Letterly OAuth] Saved refreshable OAuth token to token_letterly.json');

            const envPath = path.join(__dirname, '.env');
            // Strip any stale static LETTERLY_ACCESS_TOKEN so a dead 1h token never masks a refresh failure.
            if (fs.existsSync(envPath)) {
                const envContent = fs.readFileSync(envPath, 'utf8');
                const cleaned = envContent.replace(/^[ \t]*(?:export[ \t]+)?LETTERLY_ACCESS_TOKEN=.*(?:\r?\n|$)/gm, '');
                if (cleaned !== envContent) {
                    fs.writeFileSync(envPath, cleaned);
                    console.log('[Letterly OAuth] Removed stale LETTERLY_ACCESS_TOKEN from .env');
                }
            }

            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`
                <html>
                <body style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: white;">
                    <div style="text-align: center; max-width: 480px; padding: 40px; background: #1e293b; border-radius: 20px;">
                        <div style="font-size: 48px; margin-bottom: 12px;">✅</div>
                        <h2 style="margin: 0 0 10px 0;">Letterly MCP Connected!</h2>
                        <p style="color: #94a3b8; font-size: 15px; line-height: 1.5;">
                            OAuth access + refresh tokens saved. Your Mac daemon is restarting now.
                        </p>
                        <p style="color: #64748b; font-size: 13px; margin-top: 20px;">You can close this tab now.</p>
                    </div>
                </body>
                </html>
            `);

            setTimeout(() => {
                try {
                    // dotenv loaded the old .env into this process; don't let --update-env push it into PM2.
                    const restartEnv = { ...process.env };
                    delete restartEnv.LETTERLY_ACCESS_TOKEN;
                    execSync('pm2 restart daily-planner-sync --update-env', { stdio: 'inherit', env: restartEnv });
                } catch (e) {
                    console.error('[Letterly OAuth] PM2 restart warning:', e.message);
                }
                server.close();
                process.exit(0);
            }, 400);
        } catch (err) {
            console.error('[Letterly OAuth] Error:', err.message);
            res.writeHead(500, { 'Content-Type': 'text/html' });
            res.end(`<h3>OAuth Error: ${err.message}</h3>`);
        }
    });

    server.listen(PORT, () => {
        console.log(`LETTERLY_AUTH_READY port=${PORT} client_id=${CLIENT_ID}`);
        console.log(`AUTH_URL=${authUrl}`);
    });
}

main().catch((err) => {
    console.error('[Letterly OAuth] Fatal:', err.message);
    process.exit(1);
});
