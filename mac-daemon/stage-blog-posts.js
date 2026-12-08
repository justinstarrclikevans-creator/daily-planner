#!/usr/bin/env node
// Stage launch blog posts from the content engine as 'needs_approval' blog_post jobs.
// Nothing is published here: each post becomes a 1-tap "Publish & Schedule RobinReach" card in #justin-hq.
//
// Usage: node mac-daemon/stage-blog-posts.js [postsDir]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { supabase } = require('./supabase');
const { findPolicyViolations, slugify } = require('./publishing');

const POSTS_DIR = process.argv[2] || '/Users/justinevans/Desktop/Assistant/content-engine/posts';

/** JSON.parse, tolerating stray shell-style escapes like `\$` (invalid in JSON) by dropping the backslash. */
function parseLenientJson(raw) {
    try {
        return JSON.parse(raw);
    } catch (err) {
        const repaired = raw.replace(/\\(["\\/bfnrtu])|\\(.)/g, (m, valid, stray) => (valid ? m : stray));
        return JSON.parse(repaired);
    }
}

function decodeEntities(s) {
    return String(s || '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
        .replace(/&ldquo;|&rdquo;/g, '"')
        .replace(/&mdash;/g, '—')
        .replace(/&ndash;/g, '–')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** Light HTML → Markdown for the review card / webapp preview (headings, paragraphs, lists, emphasis, links). */
function htmlToMarkdown(html) {
    return decodeEntities(
        String(html || '')
            .replace(/\r/g, '')
            .replace(/<h([2-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Number(n))} ${t.trim()}\n\n`)
            .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => `\n- ${t.trim()}`)
            .replace(/<\/(ul|ol)>/gi, '\n\n')
            .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, t) => `\n\n> ${t.replace(/<[^>]+>/g, '').trim()}\n\n`)
            .replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**')
            .replace(/<(em|i)>([\s\S]*?)<\/\1>/gi, '*$2*')
            .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
            .replace(/<\/p>/gi, '\n\n')
            .replace(/<[^>]+>/g, '')
    )
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function buildOutputMarkdown(payload) {
    const social = payload.robinReachPosts
        .map((p, i) => `${i + 1}. **${p.slotLabel}**\n${p.content}`)
        .join('\n\n');
    return [
        `# ${payload.title}`,
        `_/blog/${payload.slug} · ${payload.tag}_`,
        payload.excerpt ? `> ${payload.excerpt}` : '',
        payload.contentMarkdown,
        '---',
        `## RobinReach shares (spaced, scheduled on approval)`,
        social || '_(none)_',
    ]
        .filter(Boolean)
        .join('\n\n');
}

function toPayload(post, file) {
    const title = String(post.title || '').trim();
    const contentHtml = String(post.contentHtml || post.content || '').trim();
    if (!title || !contentHtml) throw new Error(`${file}: missing title or content`);
    const robinReachPosts = (Array.isArray(post.robinReachPosts) ? post.robinReachPosts : [])
        .filter((p) => p && String(p.content || '').trim())
        .map((p, i) => ({
            slotLabel: String(p.slotLabel || `Share ${i + 1}`).trim(),
            content: String(p.content).trim(),
            ...(Array.isArray(p.mediaUrls) && p.mediaUrls.length ? { mediaUrls: p.mediaUrls } : {}),
        }));
    return {
        title,
        slug: String(post.slug || '').trim() || slugify(title),
        tag: String(post.tag || '843 FC').trim(),
        excerpt: String(post.excerpt || '').trim(),
        cover: String(post.cover || '').trim(),
        contentHtml,
        contentMarkdown: htmlToMarkdown(contentHtml),
        robinReachPosts,
        sourceFile: path.join(POSTS_DIR, file),
        stagedBy: 'stage-blog-posts',
    };
}

async function findActiveJobForSlug(slug) {
    const { data, error } = await supabase
        .from('agent_jobs')
        .select('id, status')
        .eq('job_type', 'blog_post')
        .eq('output_payload->>slug', slug)
        .neq('status', 'rejected')
        .limit(1);
    if (error) throw new Error(`Supabase lookup failed for "${slug}": ${error.message}`);
    return data && data[0] ? data[0] : null;
}

async function main() {
    if (!supabase) throw new Error('Supabase client not configured (check mac-daemon/.env).');
    if (!fs.existsSync(POSTS_DIR)) throw new Error(`Posts directory not found: ${POSTS_DIR}`);
    const files = fs
        .readdirSync(POSTS_DIR)
        .filter((f) => f.toLowerCase().endsWith('.json'))
        .sort((a, b) => a.localeCompare(b));
    if (!files.length) {
        console.log(`[Stage Blog] No .json posts in ${POSTS_DIR}`);
        return;
    }

    const summary = { staged: [], skipped: [], failed: [] };
    for (const file of files) {
        try {
            const post = parseLenientJson(fs.readFileSync(path.join(POSTS_DIR, file), 'utf8'));
            const payload = toPayload(post, file);

            const violations = findPolicyViolations(payload);
            if (violations.length) {
                summary.failed.push({ file, reason: `policy: contains ${violations.join(', ')}` });
                console.warn(`[Stage Blog] ✗ ${file}: blocked by policy (${violations.join(', ')}) — fix the source and re-run.`);
                continue;
            }

            const existing = await findActiveJobForSlug(payload.slug);
            if (existing) {
                summary.skipped.push({ file, slug: payload.slug, jobId: existing.id, status: existing.status });
                console.log(`[Stage Blog] = ${file}: already staged (job ${existing.id}, ${existing.status}) — skipping.`);
                continue;
            }

            const nowIso = new Date().toISOString();
            const row = {
                id: crypto.randomUUID(),
                venture_id: null,
                project_id: null,
                source_task_id: null,
                agent_role: 'content',
                job_type: 'blog_post',
                title: payload.title,
                prompt: `Publish "${payload.title}" to 843fc.org/blog/${payload.slug} and schedule ${payload.robinReachPosts.length} spaced RobinReach shares.`,
                status: 'needs_approval',
                output_markdown: buildOutputMarkdown(payload),
                output_payload: payload,
                revision_feedback: '',
                execution_result: {},
                execution_error: '',
                created_at: nowIso,
                updated_at: nowIso,
            };
            const { data, error } = await supabase.from('agent_jobs').insert([row]).select('id');
            if (error) throw new Error(error.message);
            const jobId = data?.[0]?.id || row.id;
            summary.staged.push({ file, slug: payload.slug, jobId });
            console.log(`[Stage Blog] ✓ ${file} → job ${jobId} (/blog/${payload.slug}, ${payload.robinReachPosts.length} social posts)`);
        } catch (err) {
            summary.failed.push({ file, reason: err.message || String(err) });
            console.error(`[Stage Blog] ✗ ${file}: ${err.message || err}`);
        }
    }

    console.log(
        `[Stage Blog] Done — staged ${summary.staged.length}, skipped ${summary.skipped.length}, failed ${summary.failed.length}. ` +
            'Cards post to #justin-hq via the running daemon (Slack HQ Needs You sweep).'
    );
    if (summary.failed.length) process.exitCode = 1;
}

main()
    .catch((err) => {
        console.error('[Stage Blog] Fatal:', err.message || err);
        process.exitCode = 1;
    })
    .finally(() => setTimeout(() => process.exit(process.exitCode || 0), 250));
