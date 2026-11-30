// Notes → Knowledge Base graduation (agent_jobs.job_type === 'knowledge_promote').
//
// queued   → fetch the note, compute the target path, draft the file (verbatim for resources), stage as needs_approval.
// approved → write the file, git commit ONLY that file in the target repo (never push), move the note to "Promoted".
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { supabase } = require('./supabase');
const { callGeminiWithRetry } = require('./gemini-helper');
const { todayEastern } = require('./vault-notes');

const DESKTOP = '/Users/justinevans/Desktop';

const KNOWLEDGE_TARGETS = {
    'Training-Agent': {
        repoRoot: path.join(DESKTOP, 'Training-Agent'),
        resourceDir: path.join(DESKTOP, 'Training-Agent/.agents/skills/turn90-synapse-trainer/references'),
    },
    Turn90: {
        repoRoot: path.join(DESKTOP, 'Turn90'),
        resourceDir: path.join(DESKTOP, 'Turn90/.agents/skills/case-management-evaluation/references'),
    },
    'SYNAPSE App': {
        repoRoot: path.join(DESKTOP, 'SYNAPSE App'),
        resourceDir: path.join(DESKTOP, 'SYNAPSE App/docs/knowledge'),
    },
    Assistant: {
        repoRoot: path.join(DESKTOP, 'Assistant'),
        resourceDir: path.join(DESKTOP, 'Assistant/references'),
    },
};

const DEFAULT_TARGET_REPO = 'Training-Agent';
const PROMOTED_FOLDER = 'Promoted';

function slugifyKnowledge(input, max = 60) {
    return (
        String(input || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, max)
            .replace(/-$/, '') || 'note'
    );
}

/**
 * Letterly Verbatim Rule: only fix obvious speech-to-text spellings of known proper nouns.
 * Nothing else about Justin's wording is changed.
 */
function fixSttSpellings(text) {
    return String(text || '')
        .replace(/\bturn\s*-?\s*(?:90|ninety)\b/gi, 'Turn90')
        .replace(/\bL\.?\s?S\.?\s?[\/\\-]?\s?C\.?\s?M\.?\s?I\b/gi, 'LS/CMI')
        .replace(/\bsyn[ -]?apse\b/gi, 'SYNAPSE')
        .replace(/\b843\s*-?\s*f\.?\s*c\b\.?/gi, '843FC');
}

function resolveTarget(targetRepo) {
    const key = Object.prototype.hasOwnProperty.call(KNOWLEDGE_TARGETS, targetRepo) ? targetRepo : DEFAULT_TARGET_REPO;
    return { key, ...KNOWLEDGE_TARGETS[key] };
}

function computeTargetPath({ mode, targetRepo, slug }) {
    const target = resolveTarget(targetRepo);
    if (mode === 'skill') {
        return { ...target, targetPath: path.join(target.repoRoot, '.agents/skills', slug, 'SKILL.md') };
    }
    return { ...target, targetPath: path.join(target.resourceDir, `${slug}.md`) };
}

/** Pick a slug whose target file doesn't exist yet (or is already this note's promotion, so retries stay stable). */
function chooseAvailableSlug({ baseSlug, mode, targetRepo, noteId }) {
    for (let i = 0; i < 50; i++) {
        const slug = i === 0 ? baseSlug : `${baseSlug}-${i + 1}`;
        const resolved = computeTargetPath({ mode, targetRepo, slug });
        if (!fs.existsSync(resolved.targetPath)) return { slug, ...resolved };
        try {
            const existing = fs.readFileSync(resolved.targetPath, 'utf8');
            if (noteId && existing.includes(`notes:${noteId}`)) return { slug, ...resolved };
        } catch {}
    }
    const slug = `${baseSlug}-${Date.now()}`;
    return { slug, ...computeTargetPath({ mode, targetRepo, slug }) };
}

function yamlQuote(value) {
    return `"${String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim()}"`;
}

/** Third-person skill description (Gemini, with a deterministic fallback). Never touches the verbatim body. */
async function draftSkillDescription({ title, content, targetRepo, revisionFeedback }) {
    const fallback = `Provides Justin's verbatim guidance on ${title || 'this topic'}. Use when work in ${targetRepo} touches ${
        title || 'this topic'
    }.`;
    try {
        const response = await callGeminiWithRetry({
            model: 'gemini-3.8-flash',
            contents: `Write ONE sentence (max 45 words) for the "description" field of an agent SKILL.md frontmatter.
It must be written in the third person (e.g. "Guides ...", "Provides ..."), say what the skill covers AND when to use it.
Do not use exclamation points. Return only the sentence, no quotes.
${revisionFeedback ? `Revision feedback from Justin: ${revisionFeedback}\n` : ''}
Target repo: ${targetRepo}
Note title: ${title}
Note content:
${String(content || '').slice(0, 6000)}`,
            config: { temperature: 0.2 },
        });
        const sentence = String(response.text || '')
            .replace(/^["'`]+|["'`]+$/g, '')
            .replace(/\s+/g, ' ')
            .replace(/!+/g, '.')
            .trim();
        return sentence && sentence.length <= 400 ? sentence : fallback;
    } catch (e) {
        console.warn('[Knowledge Promote] Gemini description failed, using fallback:', e.message);
        return fallback;
    }
}

function stripExistingFrontmatter(text) {
    return String(text || '').replace(/^---\n[\s\S]*?\n---\n?/, '');
}

async function fetchNote(noteId) {
    if (!supabase || !noteId) return null;
    const { data, error } = await supabase.from('notes').select('*').eq('id', noteId).maybeSingle();
    if (error) throw new Error(`Could not load note ${noteId}: ${error.message}`);
    return data || null;
}

/** queued → needs_approval. Returns { output_markdown, output_payload } for processQueuedJob. */
async function handleKnowledgePromoteDraft(job) {
    const payload = job.output_payload || {};
    const noteId = String(payload.noteId || '').trim();
    if (!noteId) throw new Error('knowledge_promote job is missing output_payload.noteId');
    const note = await fetchNote(noteId);
    if (!note) throw new Error(`Note ${noteId} not found`);

    const mode = payload.mode === 'skill' ? 'skill' : 'resource';
    const targetRepo = resolveTarget(payload.targetRepo).key;
    const title = fixSttSpellings(String(note.title || payload.noteTitle || 'Untitled Note').trim());
    const baseSlug = slugifyKnowledge(payload.slug || title);
    const { slug, targetPath, repoRoot } = chooseAvailableSlug({ baseSlug, mode, targetRepo, noteId });

    // Verbatim body: only obvious STT spellings are fixed; any previous "Promoted to:" footer is dropped.
    const verbatimBody = fixSttSpellings(stripExistingFrontmatter(note.content))
        .replace(/\n+---\nPromoted to: .*$/s, '')
        .trim();
    const dateStr = todayEastern();
    const provenance = `<!-- Promoted from ToDo App Notes (notes:${noteId}, folder: ${note.folder || 'Notes'}) on ${dateStr}. Verbatim — do not paraphrase. -->`;

    let draftedContent;
    if (mode === 'skill') {
        const description = await draftSkillDescription({
            title,
            content: verbatimBody,
            targetRepo,
            revisionFeedback: job.revision_feedback,
        });
        draftedContent =
            `---\nname: ${slug}\ndescription: ${yamlQuote(description)}\n---\n\n` +
            `# ${title}\n\n${provenance}\n\n${verbatimBody}\n`;
    } else {
        draftedContent = `# ${title}\n\n${provenance}\n\n${verbatimBody}\n`;
    }

    const fence = draftedContent.includes('```') ? '~~~~' : '```';
    const output_markdown =
        `**Graduate to Knowledge Base** — ${mode === 'skill' ? 'Skill (SKILL.md)' : 'Resource (verbatim reference)'} → **${targetRepo}**\n\n` +
        `**Target path:** \`${targetPath}\`\n\n` +
        `Approving writes this file and commits it locally in \`${repoRoot}\` (no push), then moves the note to **${PROMOTED_FOLDER}**.\n\n` +
        `---\n\n${fence}markdown\n${draftedContent}${fence}\n`;

    return {
        output_markdown,
        output_payload: {
            ...payload,
            noteId,
            noteTitle: title,
            mode,
            targetRepo,
            slug,
            targetPath,
            draftedContent,
        },
    };
}

function runGit(repoRoot, args) {
    return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', timeout: 30000 }).trim();
}

function commitKnowledgeFile({ repoRoot, targetPath, slug }) {
    try {
        runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
    } catch {
        return { committed: false, skipped: `${repoRoot} is not a git repository` };
    }
    const rel = path.relative(repoRoot, targetPath);
    try {
        runGit(repoRoot, ['add', '--', rel]);
        const staged = runGit(repoRoot, ['diff', '--cached', '--name-only', '--', rel]);
        if (!staged) return { committed: false, skipped: 'no changes to commit (already committed)' };
        runGit(repoRoot, ['commit', '-m', `docs(knowledge): promote ${slug} from Notes`, '--', rel]);
        return { committed: true, sha: runGit(repoRoot, ['rev-parse', 'HEAD']) };
    } catch (e) {
        return { committed: false, error: String(e.stderr || e.message || e).split('\n').slice(0, 3).join(' ') };
    }
}

/** approved → executed. Returns execution_result; throws on hard failures (caller marks the job failed). */
async function executeKnowledgePromote(job) {
    const payload = job.output_payload || {};
    const { noteId, slug, draftedContent } = payload;
    const targetPath = String(payload.targetPath || '');
    if (!targetPath || !draftedContent) throw new Error('Nothing drafted yet — regenerate this promotion.');

    // Only ever write inside one of the known target repos.
    const target = Object.values(KNOWLEDGE_TARGETS).find((t) => targetPath.startsWith(`${t.repoRoot}${path.sep}`));
    if (!target) throw new Error(`Refusing to write outside known knowledge repos: ${targetPath}`);
    const normalized = path.resolve(targetPath);
    if (normalized !== targetPath || !normalized.endsWith('.md')) throw new Error(`Invalid target path: ${targetPath}`);

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
    if (existing !== null && !existing.includes(`notes:${noteId}`)) {
        throw new Error(`Target file already exists and was not created from this note: ${targetPath}. Regenerate to pick a new slug.`);
    }
    if (existing !== draftedContent) fs.writeFileSync(targetPath, draftedContent);

    const commit = commitKnowledgeFile({ repoRoot: target.repoRoot, targetPath, slug: slug || path.basename(targetPath, '.md') });

    let noteUpdated = false;
    if (supabase && noteId) {
        const note = await fetchNote(noteId).catch(() => null);
        if (note) {
            const footer = `\n\n---\nPromoted to: ${targetPath}`;
            const content = String(note.content || '').includes(`Promoted to: ${targetPath}`)
                ? note.content
                : `${String(note.content || '').replace(/\s+$/, '')}${footer}`;
            const { error } = await supabase
                .from('notes')
                .update({ folder: PROMOTED_FOLDER, content, updated_at: new Date().toISOString() })
                .eq('id', noteId);
            noteUpdated = !error;
        }
    }

    return {
        action: 'knowledge_promoted',
        targetPath,
        noteId: noteId || null,
        noteUpdated,
        commit,
    };
}

module.exports = {
    handleKnowledgePromoteDraft,
    executeKnowledgePromote,
    fixSttSpellings,
    KNOWLEDGE_TARGETS,
};
