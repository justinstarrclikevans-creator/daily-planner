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
 *
 * Also provisions the private executive #t90-master-ops (Justin + Amy + bot ONLY) for Master Supervision Reports —
 * zero classroom evaluations. It is not a center channel, so the Amy-absent assertion above is unaffected.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { WebClient } = require('@slack/web-api');
const centerOps = require('./center-ops');

const args = new Set(process.argv.slice(2));
const VERIFY_ONLY = args.has('--verify-only');
const SKIP_TRELLO = args.has('--skip-trello') || VERIFY_ONLY;
const SKIP_ROLLUP = args.has('--skip-rollup') || VERIFY_ONLY;
const DISPATCH = args.has('--dispatch') && !VERIFY_ONLY;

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

async function ensureChannel(web, adminWeb, center, existing, botUserId) {
    let channel = existing.find((c) => c && c.name === center.channelName) || null;
    if (!channel) {
        if (VERIFY_ONLY) throw new Error(`#${center.channelName} does not exist (verify-only mode)`);
        try {
            const res = await web.conversations.create({ name: center.channelName, is_private: true });
            channel = res.channel;
            log(`Created private #${center.channelName} (${channel.id})`);
        } catch (e) {
            const err = e.data?.error || e.message;
            if (!adminWeb || (err !== 'restricted_action' && err !== 'missing_scope')) throw e;
            const res = await adminWeb.conversations.create({ name: center.channelName, is_private: true });
            channel = res.channel;
            log(`Created private #${center.channelName} (${channel.id}) via admin user token`);
            try {
                await adminWeb.conversations.invite({ channel: channel.id, users: botUserId });
                log(`  invited bot ${botUserId} to #${center.channelName}`);
            } catch (ie) {
                const ierr = ie.data?.error || ie.message;
                if (ierr !== 'already_in_channel' && ierr !== 'cant_invite_self') {
                    throw new Error(`invite bot ${botUserId}: ${ierr}`);
                }
            }
        }
    } else {
        log(`Found #${center.channelName} (${channel.id}${channel.is_private ? ', private' : ', PUBLIC'})`);
        if (!channel.is_private) console.warn(`[Provision] ⚠️ #${center.channelName} is public — expected private.`);
        if (!channel.is_member && !VERIFY_ONLY) {
            if (channel.is_private) {
                if (!adminWeb) throw new Error(`bot (${botUserId}) is not a member of private #${center.channelName} — invite the app first`);
                try {
                    await adminWeb.conversations.invite({ channel: channel.id, users: botUserId });
                    log(`  invited bot ${botUserId} to existing private #${center.channelName}`);
                } catch (ie) {
                    const ierr = ie.data?.error || ie.message;
                    if (ierr !== 'already_in_channel' && ierr !== 'cant_invite_self') {
                        throw new Error(`invite bot ${botUserId}: ${ierr}`);
                    }
                }
            } else {
                await web.conversations.join({ channel: channel.id });
            }
        }
    }
    return channel;
}

async function inviteMembers(web, adminWeb, channelId, members) {
    const invited = [];
    for (const userId of members) {
        if (centerOps.isExcludedUser(userId)) throw new Error(`refusing to invite excluded user ${userId}`);
        try {
            await web.conversations.invite({ channel: channelId, users: userId });
            invited.push(userId);
        } catch (e) {
            const err = e.data?.error || e.message;
            if (err === 'already_in_channel' || err === 'cant_invite_self') continue;
            if (adminWeb && (err === 'restricted_action' || err === 'missing_scope' || err === 'not_in_channel')) {
                try {
                    await adminWeb.conversations.invite({ channel: channelId, users: userId });
                    invited.push(userId);
                    continue;
                } catch (ae) {
                    const aerr = ae.data?.error || ae.message;
                    if (aerr === 'already_in_channel' || aerr === 'cant_invite_self') continue;
                    throw new Error(`invite ${userId}: ${aerr}`);
                }
            }
            throw new Error(`invite ${userId}: ${err}`);
        }
    }
    return invited;
}

async function provisionCenter(web, adminWeb, center, existing, botUserId) {
    const channel = await ensureChannel(web, adminWeb, center, existing, botUserId);
    const configured = center.members.filter((m) => m !== botUserId);
    const invited = VERIFY_ONLY ? [] : await inviteMembers(web, adminWeb, channel.id, configured);
    if (invited.length) log(`  invited: ${invited.join(', ')}`);

    let members = await listMembers(web, channel.id);
    for (const excluded of centerOps.EXCLUDED_USER_IDS) {
        if (!members.includes(excluded)) continue;
        if (VERIFY_ONLY) throw new Error(`EXCLUDED USER ${excluded} IS IN #${center.channelName}`);
        console.error(`[Provision] 🚨 ${excluded} found in #${center.channelName} — removing.`);
        try {
            await web.conversations.kick({ channel: channel.id, user: excluded });
        } catch (e) {
            const err = e.data?.error || e.message;
            if (adminWeb && (err === 'restricted_action' || err === 'missing_scope' || err === 'not_in_channel')) {
                try {
                    await adminWeb.conversations.kick({ channel: channel.id, user: excluded });
                } catch (ae) {
                    throw new Error(`EXCLUDED USER ${excluded} IS IN #${center.channelName} and kick failed: ${ae.data?.error || ae.message}`);
                }
            } else {
                throw new Error(`EXCLUDED USER ${excluded} IS IN #${center.channelName} and kick failed: ${err}`);
            }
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

const MASTER_FALLBACK_NAME = 't90-exec-ops';

async function inviteMasterMembers(web, adminWeb, channelId, members) {
    // Separate from inviteMembers() on purpose: that helper refuses excluded users (Amy) for the 5 center channels.
    const invited = [];
    for (const userId of members) {
        try {
            await web.conversations.invite({ channel: channelId, users: userId });
            invited.push(userId);
        } catch (e) {
            const err = e.data?.error || e.message;
            if (err === 'already_in_channel' || err === 'cant_invite_self') continue;
            if (adminWeb && (err === 'restricted_action' || err === 'missing_scope' || err === 'not_in_channel')) {
                try {
                    await adminWeb.conversations.invite({ channel: channelId, users: userId });
                    invited.push(userId);
                    continue;
                } catch (ae) {
                    const aerr = ae.data?.error || ae.message;
                    if (aerr === 'already_in_channel' || aerr === 'cant_invite_self') continue;
                    throw new Error(`invite ${userId}: ${aerr}`);
                }
            }
            throw new Error(`invite ${userId}: ${err}`);
        }
    }
    return invited;
}

/**
 * Private #t90-master-ops for Justin + Amy (Master Supervision Reports only). Falls back to #t90-exec-ops only when
 * Slack reports name_taken (an archived/inaccessible channel already holds the name).
 */
async function provisionMasterOps(web, adminWeb, existing, botUserId) {
    const master = centerOps.MASTER_OPS_CHANNEL;
    const allowed = new Set([centerOps.JUSTIN_USER_ID, centerOps.AMY_USER_ID, botUserId]);
    let target = { ...master };
    let channel;
    try {
        channel = await ensureChannel(web, adminWeb, target, existing, botUserId);
    } catch (e) {
        if ((e.data?.error || e.message) !== 'name_taken') throw e;
        console.warn(`[Provision] ⚠️ #${master.channelName} name_taken (archived/inaccessible) — falling back to #${MASTER_FALLBACK_NAME}`);
        target = { ...master, channelName: MASTER_FALLBACK_NAME };
        channel = await ensureChannel(web, adminWeb, target, existing, botUserId);
    }

    const wanted = [centerOps.JUSTIN_USER_ID, centerOps.AMY_USER_ID, botUserId];
    const invited = VERIFY_ONLY ? [] : await inviteMasterMembers(web, adminWeb, channel.id, wanted.filter((m) => m !== botUserId));
    if (invited.length) log(`  invited: ${invited.join(', ')}`);

    const members = await listMembers(web, channel.id);
    const missing = wanted.filter((m) => !members.includes(m));
    if (missing.length) throw new Error(`members missing from #${target.channelName}: ${missing.join(', ')}`);
    const extra = members.filter((m) => !allowed.has(m));
    if (extra.length) throw new Error(`#${target.channelName} must contain only Justin, Amy, and the bot — unexpected members: ${extra.join(', ')}`);

    log(`  ✓ #${target.channelName}: Justin, Amy, and bot verified (no other members)`);
    return {
        channelId: channel.id,
        channelName: channel.name || target.channelName,
        members: [centerOps.JUSTIN_USER_ID, centerOps.AMY_USER_ID],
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

    const adminToken = process.env.SLACK_ADMIN_USER_TOKEN || process.env.SLACK_USER_TOKEN || '';
    const adminWeb = adminToken ? new WebClient(adminToken) : null;

    const botChannels = await listAllChannels(web);
    const byId = new Map(botChannels.filter(Boolean).map((c) => [c.id, c]));
    if (adminWeb) {
        try {
            const adminChannels = await listAllChannels(adminWeb);
            for (const c of adminChannels) {
                if (c && c.id && !byId.has(c.id)) byId.set(c.id, c);
            }
        } catch (e) {
            console.warn('[Provision] Admin channel list fallback skipped:', e.data?.error || e.message || e);
        }
    }
    const existing = Array.from(byId.values());
    const registry = centerOps.readCenterChannels();
    const failures = [];
    let amyViolation = false;

    for (const center of centerOps.CENTERS) {
        try {
            registry[center.key] = await provisionCenter(web, adminWeb, center, existing, botUserId);
        } catch (e) {
            const msg = e.data?.error || e.message || String(e);
            if (/EXCLUDED USER/.test(msg)) amyViolation = true;
            failures.push(`${center.label}: ${msg}`);
            console.error(`[Provision] ✗ ${center.label}: ${msg}`);
        }
    }

    // Executive master channel (Justin + Amy). Center channels above keep their Amy-absent assertion untouched.
    try {
        registry[centerOps.MASTER_OPS_CHANNEL.key] = await provisionMasterOps(web, adminWeb, existing, botUserId);
    } catch (e) {
        const msg = e.data?.error || e.message || String(e);
        failures.push(`${centerOps.MASTER_OPS_CHANNEL.label}: ${msg}`);
        console.error(`[Provision] ✗ ${centerOps.MASTER_OPS_CHANNEL.label}: ${msg}`);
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
                try {
                    const m = await centerOps.postMasterOpsReport({ slackClient: web, reportDate });
                    if (m.skipped) console.warn(`[Provision] Master Ops report skipped: ${m.reason}`);
                    else log(`Master Ops Roll-Up ${m.updated ? 'refreshed' : 'posted'} for ${reportDate} (ts ${m.ts})${m.filesUploaded?.length ? ` · uploaded ${m.filesUploaded.join(', ')}` : ''}`);
                } catch (me) {
                    failures.push(`Master Ops: ${me.data?.error || me.message}`);
                    console.error('[Provision] Master Ops post failed:', me.data?.error || me.message || me);
                }
                if (DISPATCH) {
                    const { stripScores } = require('./training-brief');
                    const d = await centerOps.dispatchCenterFlags({ slackClient: web, reportDate, stripScoresFn: stripScores, auto: true });
                    log(`Dispatched ${reportDate} to center channels: posted=${d.posted.length} (${d.posted.join(', ') || 'none'}), skipped=${d.skipped.length}, errors=${d.errors.length}`);
                    for (const err of d.errors) failures.push(`Dispatch: ${err}`);
                }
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
    log('✓ All 5 center channels provisioned and verified (Amy absent from all) + #t90-master-ops verified (Justin, Amy, bot only).');
    return 0;
}

main()
    .then((code) => process.exit(code))
    .catch((e) => {
        console.error('[Provision] Fatal:', e.data?.error || e.message || e);
        process.exit(1);
    });
