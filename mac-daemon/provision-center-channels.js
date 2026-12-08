#!/usr/bin/env node
'use strict';

/**
 * Idempotent provisioning + verification for the 5 Turn90 center ops channels.
 *
 *   node provision-center-channels.js                # provision, verify, sync Trello approvals, post Roll-Up
 *   node provision-center-channels.js --verify-only  # no create/invite/kick/Trello/Slack posts — just verify
 *   node provision-center-channels.js --skip-trello --skip-rollup
 *
 * For each center: find (or create, private) #t90-*-ops, invite exactly the configured members, verify membership
 * via conversations.members, and ASSERT U02AGAUDSFL (Amy) is not present (kick if found, fail loudly if that fails).
 * Channel ids are saved to center-ops-channels.json. Exits non-zero if Amy is in any channel or any center failed.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { WebClient } = require('@slack/web-api');
const centerOps = require('./center-ops');

const args = new Set(process.argv.slice(2));
const VERIFY_ONLY = args.has('--verify-only');
const SKIP_TRELLO = args.has('--skip-trello') || VERIFY_ONLY;
const SKIP_ROLLUP = args.has('--skip-rollup') || VERIFY_ONLY;

function log(...a) {
    console.log('[Provision]', ...a);
}

async function listAllChannels(web) {
    const out = [];
    let cursor;
    do {
        const res = await web.conversations.list({ types: 'private_channel,public_channel', exclude_archived: true, limit: 1000, cursor });
        out.push(...(res.channels || []));
        cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out;
}

async function listMembers(web, channel) {
    const out = [];
    let cursor;
    do {
        const res = await web.conversations.members({ channel, limit: 1000, cursor });
        out.push(...(res.members || []));
        cursor = res.response_metadata?.next_cursor || undefined;
    } while (cursor);
    return out;
}

async function ensureChannel(web, center, existing, botUserId) {
    let channel = existing.find((c) => c && c.name === center.channelName) || null;
    if (!channel) {
        if (VERIFY_ONLY) throw new Error(`#${center.channelName} does not exist (verify-only mode)`);
        const res = await web.conversations.create({ name: center.channelName, is_private: true });
        channel = res.channel;
        log(`Created private #${center.channelName} (${channel.id})`);
    } else {
        log(`Found #${center.channelName} (${channel.id}${channel.is_private ? ', private' : ', PUBLIC'})`);
        if (!channel.is_private) console.warn(`[Provision] ⚠️ #${center.channelName} is public — expected private.`);
        if (!channel.is_member && !VERIFY_ONLY) {
            if (channel.is_private) throw new Error(`bot (${botUserId}) is not a member of private #${center.channelName} — invite the app first`);
            await web.conversations.join({ channel: channel.id });
        }
    }
    return channel;
}

async function inviteMembers(web, channelId, members) {
    const invited = [];
    for (const userId of members) {
        if (centerOps.isExcludedUser(userId)) throw new Error(`refusing to invite excluded user ${userId}`);
        try {
            await web.conversations.invite({ channel: channelId, users: userId });
            invited.push(userId);
        } catch (e) {
            const err = e.data?.error || e.message;
            if (err === 'already_in_channel' || err === 'cant_invite_self') continue;
            throw new Error(`invite ${userId}: ${err}`);
        }
    }
    return invited;
}

async function provisionCenter(web, center, existing, botUserId) {
    const channel = await ensureChannel(web, center, existing, botUserId);
    const configured = center.members.filter((m) => m !== botUserId);
    const invited = VERIFY_ONLY ? [] : await inviteMembers(web, channel.id, configured);
    if (invited.length) log(`  invited: ${invited.join(', ')}`);

    let members = await listMembers(web, channel.id);
    for (const excluded of centerOps.EXCLUDED_USER_IDS) {
        if (!members.includes(excluded)) continue;
        if (VERIFY_ONLY) throw new Error(`EXCLUDED USER ${excluded} IS IN #${center.channelName}`);
        console.error(`[Provision] 🚨 ${excluded} found in #${center.channelName} — removing.`);
        try {
            await web.conversations.kick({ channel: channel.id, user: excluded });
        } catch (e) {
            throw new Error(`EXCLUDED USER ${excluded} IS IN #${center.channelName} and kick failed: ${e.data?.error || e.message}`);
        }
        members = await listMembers(web, channel.id);
        if (members.includes(excluded)) throw new Error(`EXCLUDED USER ${excluded} STILL IN #${center.channelName} after kick`);
    }

    const missing = configured.filter((m) => !members.includes(m));
    if (missing.length) throw new Error(`configured members missing from #${center.channelName}: ${missing.join(', ')}`);
    const extra = members.filter((m) => m !== botUserId && !center.members.includes(m));
    if (extra.length) console.warn(`[Provision] ⚠️ #${center.channelName} has unconfigured members: ${extra.join(', ')} (left in place)`);

    log(`  ✓ #${center.channelName}: ${members.length} members verified, Amy absent`);
    return {
        channelId: channel.id,
        channelName: center.channelName,
        members: center.members.slice(),
        updatedAt: new Date().toISOString(),
    };
}

async function main() {
    const token = process.env.SLACK_BOT_TOKEN;
    if (!token) {
        console.error('[Provision] SLACK_BOT_TOKEN is not set in mac-daemon/.env');
        return 1;
    }
    const web = new WebClient(token);
    const auth = await web.auth.test();
    const botUserId = auth.user_id;
    log(`Authenticated as ${auth.user} (${botUserId}) in ${auth.team}${VERIFY_ONLY ? ' — VERIFY ONLY' : ''}`);
    if (botUserId !== centerOps.BOT_USER_ID) console.warn(`[Provision] ⚠️ bot user is ${botUserId}, config expects ${centerOps.BOT_USER_ID}`);

    const existing = await listAllChannels(web);
    const registry = centerOps.readCenterChannels();
    const failures = [];
    let amyViolation = false;

    for (const center of centerOps.CENTERS) {
        try {
            registry[center.key] = await provisionCenter(web, center, existing, botUserId);
        } catch (e) {
            const msg = e.data?.error || e.message || String(e);
            if (/EXCLUDED USER/.test(msg)) amyViolation = true;
            failures.push(`${center.label}: ${msg}`);
            console.error(`[Provision] ✗ ${center.label}: ${msg}`);
        }
    }
    if (!VERIFY_ONLY) {
        centerOps.writeCenterChannels(registry);
        log(`Saved ${Object.keys(registry).length} channel(s) to center-ops-channels.json`);
    }

    if (!SKIP_TRELLO) {
        try {
            const { syncNeedsApprovalToTrello } = require('./trello-sync');
            // executeInline:false — approvals detected here are executed by the daemon's agent-worker, not this CLI.
            const res = await syncNeedsApprovalToTrello({ executeInline: false });
            log('Trello 1-tap approvals:', JSON.stringify(res));
            if (res && res.error) failures.push(`Trello: ${res.error}`);
        } catch (e) {
            failures.push(`Trello: ${e.message || e}`);
            console.error('[Provision] Trello sync failed:', e.message || e);
        }
    }

    if (!SKIP_ROLLUP) {
        try {
            const reportDate = centerOps.findLatestReportDate();
            if (!reportDate) {
                console.warn('[Provision] No supervision report found — Roll-Up not posted.');
            } else {
                const res = await centerOps.postCombinedRollup({ slackClient: web, reportDate });
                log(`Combined Roll-Up ${res.updated ? 'refreshed' : 'posted'} in #justin-hq for ${reportDate} (ts ${res.ts})`);
            }
        } catch (e) {
            failures.push(`Roll-Up: ${e.data?.error || e.message}`);
            console.error('[Provision] Roll-Up failed:', e.data?.error || e.message || e);
        }
    }

    if (amyViolation) console.error('[Provision] 🚨 FAIL: U02AGAUDSFL (Amy) present in a #t90-*-ops channel.');
    if (failures.length) {
        console.error(`[Provision] ✗ ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`);
        return 1;
    }
    log('✓ All 5 center channels provisioned and verified (Amy absent from all).');
    return 0;
}

main()
    .then((code) => process.exit(code))
    .catch((e) => {
        console.error('[Provision] Fatal:', e.data?.error || e.message || e);
        process.exit(1);
    });
