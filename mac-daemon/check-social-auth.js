#!/usr/bin/env node
'use strict';

/**
 * 843 FC social responder CLI.
 *
 *   node check-social-auth.js                         # --verify (default): check Bluesky + Instagram auth
 *   node check-social-auth.js --poll-once             # run one real poll (first run seeds history, no replies)
 *   node check-social-auth.js --poll-once --dry-run   # classify + preview, send/stage/persist nothing
 *   node check-social-auth.js --poll-once --include-recent-hours=6
 *                                                     # on first boot, handle items from the last 6h instead of seeding them
 *
 * Never prints raw App Passwords, JWTs or Meta tokens.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

function parseArgs(argv) {
    const args = { verify: false, pollOnce: false, dryRun: false, includeRecentHours: 0, help: false, errors: [] };
    for (const a of argv) {
        if (a === '--verify') args.verify = true;
        else if (a === '--poll-once') args.pollOnce = true;
        else if (a === '--dry-run') args.dryRun = true;
        else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--include-recent-hours=')) {
            const n = Number(a.split('=')[1]);
            if (Number.isFinite(n) && n >= 0) args.includeRecentHours = n;
            else args.errors.push(`Invalid ${a} (expected a non-negative number)`);
        } else args.errors.push(`Unknown argument: ${a}`);
    }
    if (!args.pollOnce) args.verify = true;
    if (args.dryRun && !args.pollOnce) args.pollOnce = true;
    return args;
}

const ok = (b) => (b ? '✅' : '❌');

function printVerify(r) {
    console.log(`\nSOCIAL_AUTO_REPLY_MODE: ${r.mode}`);

    console.log('\n— Bluesky —');
    const b = r.bluesky;
    if (!b.configured) {
        console.log('⚪ Not configured (set BLUESKY_843FC_HANDLE + BLUESKY_843FC_APP_PASSWORD in mac-daemon/.env).');
    } else if (!b.ok) {
        console.log(`❌ Login failed for @${b.handle} via ${b.service}: ${b.error}`);
    } else {
        console.log(`✅ Logged in as @${b.resolvedHandle} (${b.did})`);
        console.log(`   PDS: ${b.pds}`);
        console.log(`   ${ok(b.notificationsOk)} Notifications (replies / mentions / quotes)${b.notificationsOk ? '' : ` — ${b.notificationsError}`}`);
        if (b.dmOk) console.log('   ✅ DMs (chat.bsky.convo via Atproto-Proxy)');
        else if (b.dmScopeMissing) console.log('   ⚠️  DMs blocked: this App Password lacks DM access. Re-create it in Bluesky → Settings → App Passwords with "Allow access to your direct messages" checked.');
        else console.log(`   ❌ DMs: ${b.dmError}`);
    }

    console.log('\n— Instagram —');
    const i = r.instagram;
    if (!i.configured) {
        console.log('⚪ Not configured (set INSTAGRAM_843FC_ACCESS_TOKEN in mac-daemon/.env).');
    } else if (!i.ok) {
        console.log(`❌ Auth failed (${i.tokenKind} token): ${i.error}`);
    } else {
        console.log(`✅ @${i.username || '(unknown username)'} — IG id ${i.igId}${i.pageId ? `, Page id ${i.pageId}` : ''}`);
        console.log(`   Login type: ${i.loginType} (${i.tokenKind}) · API: ${i.apiBase}`);
        if (i.tokenRefreshedAt) console.log(`   Token last auto-refreshed: ${i.tokenRefreshedAt}`);
        if (i.dmSkipped) console.log('   ⚪ DMs skipped (INSTAGRAM_843FC_COMMENTS_ONLY=true)');
        else console.log(`   ${ok(i.dmOk)} DMs / conversations endpoint${i.dmOk ? ` (${i.conversations} recent threads)` : ` — ${i.dmError}`}`);
        console.log(`   ${ok(i.commentsOk)} Media comments endpoint${i.commentsOk ? '' : ` — ${i.commentsError}`}`);
    }

    console.log('\n— State —');
    console.log(`   ${r.state.path}`);
    for (const [src, at] of Object.entries(r.state.bootstrapped)) console.log(`   ${src}: ${at ? `bootstrapped ${at}` : 'not yet bootstrapped (first poll will seed history, no replies)'}`);
    console.log(`   processed ids: ${r.state.processedIds} · last poll: ${r.state.lastPollAt || 'never'}`);
}

function printPoll(r) {
    if (r.skipped) {
        console.log(`Poll skipped: ${r.skipped}`);
        return;
    }
    console.log(`\nPoll ${r.dryRun ? '(DRY RUN — nothing sent, staged or saved)' : ''} · mode=${r.mode}`);
    for (const [src, s] of Object.entries(r.sources)) {
        console.log(`  ${s.ok ? '✅' : '❌'} ${src}: ${s.ok ? `fetched ${s.fetched}, unprocessed ${s.unprocessed}${s.seeded !== undefined ? `, ${r.dryRun ? 'would seed' : 'seeded'} ${s.seeded}` : ''}` : s.error}`);
    }
    for (const p of r.previews) {
        console.log(`\n  [${p.action}] ${p.channel} from ${p.from || '?'} (${p.category})${p.escalationReason ? ` — ${p.escalationReason}` : ''}`);
        if (p.replyText) console.log(`    ↳ ${p.replyText}`);
    }
    console.log(`\nAuto-sent ${r.autoSent} · staged for Trello ${r.staged} · ignored ${r.ignored} · seeded ${r.seeded}`);
    if (r.errors.length) console.log(`Errors:\n  - ${r.errors.join('\n  - ')}`);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
        return 0;
    }
    if (args.errors.length) {
        console.error(args.errors.join('\n'));
        return 2;
    }
    const { verifySocialAuth, pollSocialResponder, redact } = require('./social-responder');
    try {
        if (args.verify) printVerify(await verifySocialAuth());
        if (args.pollOnce) printPoll(await pollSocialResponder({ dryRun: args.dryRun, includeRecentHours: args.includeRecentHours }));
        return 0;
    } catch (e) {
        console.error(`Error: ${redact(e && e.message ? e.message : e)}`);
        return 1;
    }
}

if (require.main === module) {
    main().then((code) => process.exit(code));
}

module.exports = { parseArgs };
