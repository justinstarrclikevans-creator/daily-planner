'use strict';

/**
 * Deterministic offline unit tests for instagram-email-watcher.js.
 * Uses a temp state file and injected stubs — ZERO live Gmail / Supabase / Trello / Gemini calls.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-email-watcher-test-'));
process.env.IG_EMAIL_WATCHER_STATE_PATH = path.join(TMP_DIR, 'state.json');

const {
    parseInstagramCommentEmail,
    computeCommentFingerprint,
    buildTaskFromComment,
    pollInstagramCommentEmails,
} = require('./instagram-email-watcher');

let passed = 0;
function check(label, cond, extra = '') {
    assert.ok(cond, `${label}${extra ? `: ${extra}` : ''}`);
    passed += 1;
    console.log(`  ✅ PASS ${label}`);
}

async function run() {
    console.log('\n▶ 1. Standard IG comment email');
    const c1 = parseInstagramCommentEmail({
        from: 'Instagram <no-reply@mail.instagram.com>',
        subject: 'lowcountry_dad commented: "How do player scholarships work for U13?"',
        plainText: 'lowcountry_dad commented on your post.\nThis message was sent to justin@843fc.org and intended for 843fc.',
        htmlText: '<a href="https://www.instagram.com/p/DD843FCxyz/">View Comment</a>',
    });
    check('isComment === true', c1.isComment === true);
    check('interactionType === comment', c1.interactionType === 'comment');
    check('senderHandle === lowcountry_dad', c1.senderHandle === 'lowcountry_dad', c1.senderHandle);
    check('full commentText extracted', c1.commentText === 'How do player scholarships work for U13?', c1.commentText);
    check('exact postUrl extracted', c1.postUrl === 'https://www.instagram.com/p/DD843FCxyz/', c1.postUrl);

    console.log('\n▶ 2. IG comment-mention email with l.instagram.com wrapper');
    const c2 = parseInstagramCommentEmail({
        from: 'Instagram <no-reply@mail.instagram.com>',
        subject: 'nosa_fc_chs mentioned you in a comment: "@843fc see you Saturday!"',
        plainText: 'nosa_fc_chs mentioned you in a comment.',
        htmlText: '<a href="https://l.instagram.com/?u=https%3A%2F%2Fwww.instagram.com%2Freel%2FReel999%2F">Open Reel</a>',
    });
    check('isComment === true', c2.isComment === true);
    check('interactionType === mention', c2.interactionType === 'mention', c2.interactionType);
    check('senderHandle === nosa_fc_chs', c2.senderHandle === 'nosa_fc_chs', c2.senderHandle);
    check('l.instagram.com unwrapped to reel URL', c2.postUrl === 'https://www.instagram.com/reel/Reel999/', c2.postUrl);

    console.log('\n▶ 3. Forwarded email from justin@843fc.org');
    const c3 = parseInstagramCommentEmail({
        from: 'Justin Evans <justin@843fc.org>',
        subject: 'Fwd: coach_dan left a comment on your post',
        plainText: [
            '---------- Forwarded message ---------',
            'From: Instagram <no-reply@mail.instagram.com>',
            'Subject: coach_dan left a comment on your post',
            '',
            '@coach_dan',
            'Love what you guys are building for Charleston youth!',
            'View comment: https://www.instagram.com/p/Post777/',
            'Unsubscribe',
        ].join('\n'),
        htmlText: '',
    });
    check('isComment === true', c3.isComment === true, JSON.stringify(c3));
    check('senderHandle === coach_dan', c3.senderHandle === 'coach_dan', c3.senderHandle);
    check('comment snippet extracted from forwarded body', c3.commentText.includes('Love what you guys are building'), c3.commentText);
    check('postUrl extracted from forwarded body', c3.postUrl === 'https://www.instagram.com/p/Post777/', c3.postUrl);

    console.log('\n▶ 4. Login/security email rejected');
    const c4 = parseInstagramCommentEmail({
        from: 'Instagram <security@mail.instagram.com>',
        subject: "justinevans331, we've made it easy to get back on Instagram",
        plainText: 'Log in as justinevans331 with one click.',
        htmlText: '',
    });
    check('security email isComment === false', c4.isComment === false);
    check('reason === security_or_login', c4.reason === 'security_or_login', c4.reason);

    console.log('\n▶ 5. Comment email intended for personal account (justinevans331) rejected');
    const c5 = parseInstagramCommentEmail({
        from: 'Instagram <no-reply@mail.instagram.com>',
        subject: 'old_friend commented: "Nice photo!"',
        plainText: 'old_friend commented: "Nice photo!"\nThis message was sent to justinstarrclikevans@gmail.com and intended for justinevans331.',
        htmlText: '<a href="https://www.instagram.com/p/Personal123/">View</a>',
    });
    check('personal account email isComment === false', c5.isComment === false);
    check('reason === ignored_other_account', c5.reason === 'ignored_other_account', c5.reason);

    console.log('\n▶ 6. Fingerprint dedup + banned-term sanitization');
    const nowIso = new Date().toISOString();
    const inserted = [];
    let trelloSynced = 0;

    const dupMsgDirect = {
        messageKey: 'gmail:a:1',
        source: 'gmail',
        account: 'justinstarrclikevans@gmail.com',
        sentAt: nowIso,
        sentMs: Date.now(),
        from: 'Instagram <no-reply@mail.instagram.com>',
        subject: 'parent_sarah commented: "Can our business sponsor a player?"',
        plainText: 'parent_sarah commented: "Can our business sponsor a player?"',
        htmlText: '<a href="https://www.instagram.com/p/DD843FCxyz/">View</a>',
    };
    const dupMsgForwarded = {
        ...dupMsgDirect,
        messageKey: 'gmail:b:2',
        account: 'justin@turnninety.com',
        from: 'Justin Evans <justin@843fc.org>',
        subject: 'Fwd: parent_sarah commented: "Can our business sponsor a player?"',
        plainText: 'From: Instagram <no-reply@mail.instagram.com>\nparent_sarah commented: "Can our business sponsor a player?"',
    };

    const res = await pollInstagramCommentEmails({
        dryRun: false,
        fetchers: [async () => ({ messages: [dupMsgDirect, dupMsgForwarded], accountsScanned: ['test'], errors: [] })],
        classifier: async () => ({
            action: 'tier2_approval',
            category: 'donor_inquiry',
            replyText: 'Thanks! We love working with local sponsors and backline supporters.',
        }),
        insertTask: async (task) => {
            inserted.push(task);
            return task;
        },
        syncTrello: async () => {
            trelloSynced += 1;
        },
    });

    check('same comment direct + forwarded staged exactly once', res.staged === 1 && inserted.length === 1, JSON.stringify(res));
    check('duplicate counted as deduped === 1', res.deduped === 1, JSON.stringify(res));
    check('trello synced once', trelloSynced === 1, String(trelloSynced));
    const suggestedReplyPart = inserted[0].description.split('**Suggested 843 FC Reply')[1] || '';
    check('banned terms sanitized from suggested reply', suggestedReplyPart.length > 0 && !/\b(sponsor|sponsors|sponsored|sponsorship|sponsorships|backline)\b/i.test(suggestedReplyPart), suggestedReplyPart);
    check('task source is instagram', inserted[0].source === 'instagram');
    check('fingerprint matches direct vs forwarded', computeCommentFingerprint({ senderHandle: 'parent_sarah', commentText: 'Can our business sponsor a player?', sentAt: nowIso }) === computeCommentFingerprint({ senderHandle: '@PARENT_SARAH', commentText: '  Can our business sponsor a player?  ', sentAt: nowIso }));

    const directTask = buildTaskFromComment(c1, '', nowIso);
    check('empty reply falls back to @ai hint', directTask.description.includes('Comment `@ai` below'));

    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    console.log(`\ntest-instagram-email-watcher: ${passed}/${passed} assertions passed`);
}

run().catch((err) => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
});
