'use client';

import React, { useMemo, useState, useEffect, useCallback } from 'react';
import {
  CANONICAL_NOTE_FOLDERS,
  KnowledgePromoteMode,
  KnowledgePromotePayload,
  KnowledgeTargetRepo,
  Note,
  supabase,
} from '@/lib/supabase';
import {
  FileText,
  Plus,
  Search,
  Trash2,
  Save,
  Folder,
  Check,
  Send,
  ArrowLeft,
  BookOpen,
  Pencil,
  GraduationCap,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import FormattedDocument, { stripMarkdownForPreview } from './FormattedDocument';

type NoteGroupId = 'personal' | 'training' | 'archived';

const KNOWLEDGE_CANDIDATE_FOLDERS = ['Training (Turn90 & SYNAPSE)', 'Knowledge Base', 'Later'];
const ARCHIVED_FOLDER_PATTERN = /archiv|reject|dismiss|skipped/i;
const LEGACY_BRIEF_FOLDER = 'Archived Briefs';
const LEGACY_BRIEF_SOURCES = ['training_brief', 'l10_brief'];
const PROMOTED_FOLDER = 'Promoted';

/** Briefs live exclusively in AI CEO → Briefs (Program Briefs Archive); legacy brief notes never show in Notes. */
function isLegacyBriefNote(n: Note): boolean {
  return n.folder === LEGACY_BRIEF_FOLDER || LEGACY_BRIEF_SOURCES.includes(String(n.source || ''));
}

const NOTE_GROUPS: { id: NoteGroupId; label: string; defaultOpen: boolean }[] = [
  { id: 'personal', label: 'Personal Notes', defaultOpen: true },
  { id: 'training', label: 'Training & AI Rules', defaultOpen: false },
  { id: 'archived', label: 'Archived', defaultOpen: false },
];

function groupForFolder(folder: string): NoteGroupId {
  const f = folder || 'Notes';
  if (ARCHIVED_FOLDER_PATTERN.test(f)) return 'archived';
  if (KNOWLEDGE_CANDIDATE_FOLDERS.includes(f) || f === PROMOTED_FOLDER) return 'training';
  return 'personal';
}

const KNOWLEDGE_TARGET_REPOS: { value: KnowledgeTargetRepo; label: string }[] = [
  { value: 'Training-Agent', label: 'Training-Agent (clinical & SYNAPSE coaching)' },
  { value: 'Turn90', label: 'Turn90' },
  { value: 'SYNAPSE App', label: 'SYNAPSE App' },
  { value: 'Assistant', label: 'Assistant' },
];

type NotesWorkspaceProps = {
  notes: Note[];
  onRefresh: () => Promise<void>;
  onNotesChange: React.Dispatch<React.SetStateAction<Note[]>>;
};

export default function NotesWorkspace({
  notes: allNotes,
  onRefresh,
  onNotesChange,
}: NotesWorkspaceProps) {
  // Notes is strictly Justin's personal vault, app backlog & Knowledge Base candidates — never briefs.
  const notes = useMemo(() => allNotes.filter((n) => !isLegacyBriefNote(n)), [allNotes]);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    notes[0]?.id || null
  );
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedFolder, setSelectedFolder] = useState<string>('All');

  const [draftTitle, setDraftTitle] = useState('');
  const [draftFolder, setDraftFolder] = useState('Notes');
  const [draftContent, setDraftContent] = useState('');
  const [appendLine, setAppendLine] = useState('');

  const [isSaving, setIsSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [viewMode, setViewMode] = useState<'read' | 'edit'>('read');

  // Save as Permanent AI Rule panel
  const [graduateOpen, setGraduateOpen] = useState(false);
  const [promoteMode, setPromoteMode] = useState<KnowledgePromoteMode>('resource');
  const [promoteRepo, setPromoteRepo] = useState<KnowledgeTargetRepo>('Training-Agent');
  const [isStagingPromotion, setIsStagingPromotion] = useState(false);
  const [promoteMessage, setPromoteMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // The 7 canonical "One Brain" folders are always visible (in order), followed by any other folders in use.
  const folders = useMemo(() => {
    const set = new Set<string>(['All', ...CANONICAL_NOTE_FOLDERS]);
    for (const n of notes) {
      if (n.folder) set.add(n.folder);
    }
    return Array.from(set);
  }, [notes]);

  // Folders bucketed into the 3 sidebar carets (Personal Notes / Training & AI Rules / Archived).
  const foldersByGroup = useMemo(() => {
    const groups: Record<NoteGroupId, string[]> = { personal: [], training: [], archived: [] };
    for (const f of folders) {
      if (f === 'All') continue;
      groups[groupForFolder(f)].push(f);
    }
    return groups;
  }, [folders]);

  const groupCounts = useMemo(() => {
    const counts: Record<NoteGroupId, number> = { personal: 0, training: 0, archived: 0 };
    for (const n of notes) counts[groupForFolder(n.folder)]++;
    return counts;
  }, [notes]);

  const folderCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const n of notes) {
      const f = n.folder || 'Notes';
      counts[f] = (counts[f] || 0) + 1;
    }
    return counts;
  }, [notes]);

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notes.filter((n) => {
      if (selectedFolder !== 'All' && n.folder !== selectedFolder) return false;
      if (!q) return true;
      return (
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q) ||
        n.folder.toLowerCase().includes(q)
      );
    });
  }, [notes, searchQuery, selectedFolder]);

  const selectedNote = useMemo(
    () => notes.find((n) => n.id === selectedNoteId) || null,
    [notes, selectedNoteId]
  );

  // Keep a valid selection when notes load
  useEffect(() => {
    if (!selectedNoteId && notes.length > 0) {
      setSelectedNoteId(notes[0].id);
    } else if (
      selectedNoteId &&
      notes.length > 0 &&
      !notes.some((n) => n.id === selectedNoteId)
    ) {
      setSelectedNoteId(notes[0].id);
    }
  }, [notes, selectedNoteId]);

  // Sync draft state when switching selected note
  useEffect(() => {
    if (selectedNote) {
      setDraftTitle(selectedNote.title || '');
      setDraftFolder(selectedNote.folder || 'Notes');
      setDraftContent(selectedNote.content || '');
      setSaveMessage(null);
      setPromoteMessage(null);
      setViewMode((selectedNote.content || '').trim() ? 'read' : 'edit');
    } else {
      setDraftTitle('');
      setDraftFolder('Notes');
      setDraftContent('');
    }
  }, [selectedNote?.id]);

  const isDirty = Boolean(
    selectedNote &&
      (draftTitle !== selectedNote.title ||
        draftFolder !== selectedNote.folder ||
        draftContent !== selectedNote.content)
  );

  const handleCreateNote = async () => {
    if (isCreating) return;
    setIsCreating(true);
    try {
      const res = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Untitled Note',
          content: '',
          folder: selectedFolder !== 'All' ? selectedFolder : 'Notes',
          source: 'webapp',
        }),
      });
      const json = await res.json();
      if (res.ok && json.note) {
        onNotesChange((prev) => [json.note, ...prev]);
        setSelectedNoteId(json.note.id);
        setMobileShowEditor(true);
        setDraftTitle(json.note.title);
        setDraftFolder(json.note.folder);
        setDraftContent(json.note.content);
        setViewMode('edit');
        setSaveMessage('Created new note');
      }
    } finally {
      setIsCreating(false);
    }
  };

  const handleSaveNote = useCallback(
    async (overrideContent?: string) => {
      if (!selectedNote) return;
      setIsSaving(true);
      setSaveMessage(null);
      const noteId = selectedNote.id;
      const titleToSave = draftTitle.trim() || 'Untitled Note';
      const folderToSave = draftFolder.trim() || 'Notes';
      const contentToSave =
        overrideContent !== undefined ? overrideContent : draftContent;

      try {
        let savedNote: Note | null = null;
        try {
          const res = await fetch('/api/notes', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: noteId,
              title: titleToSave,
              folder: folderToSave,
              content: contentToSave,
            }),
          });
          if (res.ok) {
            const json = await res.json();
            savedNote = json.note || null;
          }
        } catch {}

        if (!savedNote) {
          const { data } = await supabase
            .from('notes')
            .update({
              title: titleToSave,
              folder: folderToSave,
              content: contentToSave,
              updated_at: new Date().toISOString(),
            })
            .eq('id', noteId)
            .select();
          if (Array.isArray(data) && data[0]) {
            savedNote = data[0] as Note;
          }
        }

        if (savedNote) {
          onNotesChange((prev) =>
            prev
              .map((n) => (n.id === noteId ? savedNote! : n))
              .sort(
                (a, b) =>
                  new Date(b.updated_at || 0).getTime() -
                  new Date(a.updated_at || 0).getTime()
              )
          );
          setSaveMessage('Saved');
          setTimeout(() => setSaveMessage(null), 2000);
        } else {
          setSaveMessage('Failed to save');
        }
      } catch {
        setSaveMessage('Error saving note');
      } finally {
        setIsSaving(false);
      }
    },
    [selectedNote, draftTitle, draftFolder, draftContent, onNotesChange]
  );

  // Debounced autosave (800ms after typing stops)
  useEffect(() => {
    if (!selectedNote || !isDirty || isSaving) return;
    const timer = setTimeout(() => {
      handleSaveNote();
    }, 800);
    return () => clearTimeout(timer);
  }, [selectedNote?.id, isDirty, isSaving, draftTitle, draftFolder, draftContent, handleSaveNote]);

  const handleAppendLine = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = appendLine.trim();
    if (!trimmed || !selectedNote) return;

    const nextContent = draftContent
      ? `${draftContent.replace(/\s+$/, '')}\n${trimmed}`
      : trimmed;
    setDraftContent(nextContent);
    setAppendLine('');
    await handleSaveNote(nextContent);
  };

  const handleStagePromotion = async () => {
    if (!selectedNote || isStagingPromotion) return;
    if (!draftContent.trim()) {
      setPromoteMessage({ ok: false, text: 'This note is empty — add content before saving it as a permanent AI rule.' });
      return;
    }
    setIsStagingPromotion(true);
    setPromoteMessage(null);
    try {
      // Make sure the daemon drafts from the latest text.
      if (isDirty) await handleSaveNote();
      const title = draftTitle.trim() || selectedNote.title || 'Untitled Note';
      const outputPayload: KnowledgePromotePayload = {
        noteId: selectedNote.id,
        noteTitle: title,
        mode: promoteMode,
        targetRepo: promoteRepo,
      };
      const res = await fetch('/api/agents/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentRole: 'ceo',
          jobType: 'knowledge_promote',
          status: 'queued',
          title: `Save as Permanent AI Rule: "${title}" → ${promoteRepo} ${promoteMode === 'skill' ? 'skill' : 'resource'}`,
          prompt: `Promote note "${title}" to the ${promoteRepo} knowledge base as a ${promoteMode}.`,
          outputPayload,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setPromoteMessage({ ok: false, text: `Could not save as a permanent AI rule: ${json.error || `HTTP ${res.status}`}` });
        return;
      }
      setPromoteMessage({
        ok: true,
        text: 'Sent. The draft will appear in Briefs & Approvals → Needs Your Review for approval, then it is saved to your AI Coach rules.',
      });
    } catch (err: any) {
      setPromoteMessage({ ok: false, text: `Could not save as a permanent AI rule: ${err?.message || String(err)}` });
    } finally {
      setIsStagingPromotion(false);
    }
  };

  const handleDeleteNote = async (id: string) => {
    const target = notes.find((n) => n.id === id);
    if (!target) return;
    if (!window.confirm(`Delete note "${target.title}"?`)) return;

    onNotesChange((prev) => prev.filter((n) => n.id !== id));
    if (selectedNoteId === id) {
      const next = notes.find((n) => n.id !== id);
      setSelectedNoteId(next?.id || null);
      setMobileShowEditor(false);
    }

    await fetch(`/api/notes?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  };

  return (
    <main className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#111318]">
      {/* Header */}
      <header className="px-4 md:px-5 py-3 border-b border-white/[0.06] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 shrink-0">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-base font-bold text-white flex items-center gap-2">
              <FileText className="h-4 w-4 text-indigo-400" />
              <span>Notes</span>
              <span className="text-xs font-normal text-slate-400">
                ({notes.length})
              </span>
            </h1>
            <p className="hidden sm:block text-[11px] text-slate-500 mt-0.5">
              Create, edit, append to, and organize your notes directly in Supabase.
            </p>
          </div>

          <button
            type="button"
            onClick={handleCreateNote}
            disabled={isCreating}
            className="sm:hidden flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative flex-1 sm:w-64 sm:flex-none">
            <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-2.5 md:top-2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search notes..."
              className="w-full bg-[#1B1E26] border border-white/[0.06] rounded-lg pl-8 pr-3 py-1.5 text-base md:text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500/50"
            />
          </div>

          <button
            type="button"
            onClick={onRefresh}
            className="px-2.5 py-2 md:py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-xs text-slate-300 transition-colors shrink-0"
          >
            Refresh
          </button>

          <button
            type="button"
            onClick={handleCreateNote}
            disabled={isCreating}
            className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold transition-colors disabled:opacity-50 shrink-0"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Note</span>
          </button>
        </div>
      </header>

      {/* Body: Note List + Note Editor */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Note List Column */}
        <div
          className={`${
            mobileShowEditor ? 'hidden xl:flex' : 'flex'
          } w-full xl:w-80 min-h-0 border-r border-white/[0.06] flex-col bg-[#13161E] shrink-0`}
        >
          <nav
            aria-label="Note folders"
            className="p-2 border-b border-white/[0.06] space-y-1 max-h-[45vh] overflow-y-auto shrink-0"
          >
            <button
              type="button"
              aria-pressed={selectedFolder === 'All'}
              onClick={() => setSelectedFolder('All')}
              className={`w-full flex items-center justify-between gap-2 min-h-[36px] px-2.5 rounded-lg text-xs text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                selectedFolder === 'All'
                  ? 'bg-indigo-600/25 text-indigo-200 font-semibold'
                  : 'text-slate-300 hover:bg-white/[0.05] hover:text-white'
              }`}
            >
              <span>All notes</span>
              <span className="text-[10px] text-slate-500">{notes.length}</span>
            </button>

            {NOTE_GROUPS.map((g) => {
              const groupFolders = foldersByGroup[g.id];
              return (
                <details key={g.id} open={g.defaultOpen} className="group">
                  <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer select-none flex items-center gap-1.5 min-h-[36px] px-2 rounded-lg text-slate-300 hover:bg-white/[0.05] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60">
                    <ChevronRight
                      className="h-3.5 w-3.5 shrink-0 text-slate-500 group-open:rotate-90 transition-transform"
                      aria-hidden="true"
                    />
                    <span className="flex-1 text-[11px] font-semibold uppercase tracking-wider">{g.label}</span>
                    <span className="text-[10px] font-medium text-slate-500" aria-label={`${groupCounts[g.id]} notes`}>
                      {groupCounts[g.id]}
                    </span>
                  </summary>
                  <ul className="mt-0.5 mb-1 pl-5 space-y-0.5">
                    {groupFolders.length === 0 ? (
                      <li className="px-2.5 py-2 text-[11px] text-slate-500">No folders yet.</li>
                    ) : (
                      groupFolders.map((folder) => {
                        const active = selectedFolder === folder;
                        return (
                          <li key={folder}>
                            <button
                              type="button"
                              aria-pressed={active}
                              onClick={() => setSelectedFolder(folder)}
                              className={`w-full flex items-center justify-between gap-2 min-h-[36px] px-2.5 rounded-lg text-xs text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                                active
                                  ? 'bg-indigo-600/25 text-indigo-200 font-semibold'
                                  : 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200'
                              }`}
                            >
                              <span className="flex items-center gap-1.5 min-w-0">
                                <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span className="truncate">{folder}</span>
                              </span>
                              <span className="text-[10px] text-slate-500 shrink-0">{folderCounts[folder] || 0}</span>
                            </button>
                          </li>
                        );
                      })
                    )}
                  </ul>
                </details>
              );
            })}
          </nav>

          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {filteredNotes.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                {notes.length === 0
                  ? 'No notes yet. Click "New Note" to create one.'
                  : 'No notes match your search.'}
              </div>
            ) : (
              filteredNotes.map((note) => {
                const isSelected = note.id === selectedNoteId;
                const preview = stripMarkdownForPreview(note.content, 100);
                const updatedLabel = note.updated_at
                  ? new Date(note.updated_at).toLocaleDateString('en-US', {
                      month: 'short',
                      day: 'numeric',
                    })
                  : '';

                return (
                  <button
                    key={note.id}
                    type="button"
                    onClick={() => {
                      setSelectedNoteId(note.id);
                      setMobileShowEditor(true);
                    }}
                    className={`w-full text-left p-2.5 rounded-xl border transition-colors ${
                      isSelected
                        ? 'bg-indigo-600/15 border-indigo-500/40'
                        : 'bg-transparent border-transparent hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white truncate">
                        {note.title || 'Untitled Note'}
                      </span>
                      <span className="text-[10px] text-slate-500 shrink-0">
                        {updatedLabel}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 line-clamp-2 mt-1">
                      {preview || 'Empty note'}
                    </p>
                    <div className="mt-1.5 flex items-center gap-1 text-[10px] text-slate-500">
                      <Folder className="h-2.5 w-2.5" />
                      <span>{note.folder || 'Notes'}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Note Editor Column */}
        <div
          className={`${
            mobileShowEditor ? 'flex' : 'hidden xl:flex'
          } flex-1 min-h-0 flex-col overflow-hidden bg-[#111318]`}
        >
          {selectedNote ? (
            <>
              <div className="px-3 xl:px-6 py-2.5 xl:py-3 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <button
                    type="button"
                    onClick={() => setMobileShowEditor(false)}
                    className="xl:hidden p-1.5 -ml-1 rounded-lg text-slate-300 hover:bg-white/[0.06] shrink-0"
                    aria-label="Back to notes list"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <input
                    type="text"
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    onBlur={() => {
                      if (isDirty && !isSaving) handleSaveNote();
                    }}
                    placeholder="Note title..."
                    className="flex-1 min-w-[120px] bg-transparent text-base font-bold text-white placeholder:text-slate-600 focus:outline-none"
                  />
                  <div className="hidden sm:flex items-center gap-1.5 bg-[#1B1E26] border border-white/[0.06] rounded-lg px-2 py-1">
                    <Folder className="h-3 w-3 text-slate-500" />
                    <input
                      type="text"
                      value={draftFolder}
                      onChange={(e) => setDraftFolder(e.target.value)}
                      onBlur={() => {
                        if (isDirty && !isSaving) handleSaveNote();
                      }}
                      placeholder="Folder"
                      list="notes-folder-options"
                      className="w-40 bg-transparent text-base md:text-[11px] text-slate-300 focus:outline-none"
                    />
                    <datalist id="notes-folder-options">
                      {folders
                        .filter((f) => f !== 'All')
                        .map((f) => (
                          <option key={f} value={f} />
                        ))}
                    </datalist>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <div
                    role="group"
                    aria-label="Note view mode"
                    className="flex items-center rounded-lg bg-[#1B1E26] border border-white/[0.06] p-0.5"
                  >
                    <button
                      type="button"
                      onClick={() => setViewMode('read')}
                      aria-pressed={viewMode === 'read'}
                      className={`flex items-center gap-1.5 min-h-[32px] px-2.5 py-1 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                        viewMode === 'read'
                          ? 'bg-indigo-600/30 text-indigo-200'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.05]'
                      }`}
                    >
                      <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Read</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('edit')}
                      aria-pressed={viewMode === 'edit'}
                      className={`flex items-center gap-1.5 min-h-[32px] px-2.5 py-1 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/60 ${
                        viewMode === 'edit'
                          ? 'bg-indigo-600/30 text-indigo-200'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.05]'
                      }`}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Edit</span>
                    </button>
                  </div>
                  {saveMessage && (
                    <span className="text-[11px] text-emerald-400 flex items-center gap-1">
                      <Check className="h-3 w-3" />
                      {saveMessage}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => handleSaveNote()}
                    disabled={isSaving || !isDirty}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      isDirty
                        ? 'bg-indigo-600 hover:bg-indigo-500 text-white'
                        : 'bg-white/[0.05] text-slate-400'
                    } disabled:opacity-50`}
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{isSaving ? 'Saving...' : isDirty ? 'Save' : 'Saved'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteNote(selectedNote.id)}
                    title="Delete note"
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Save as Permanent AI Rule */}
              <section className="px-3 xl:px-6 py-2 border-b border-white/[0.06] bg-[#13161E] shrink-0">
                <button
                  type="button"
                  aria-expanded={graduateOpen}
                  aria-controls="graduate-kb-panel"
                  onClick={() => setGraduateOpen((v) => !v)}
                  className="w-full flex items-center justify-between gap-2 min-h-[32px] text-left"
                >
                  <span className="inline-flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                    <GraduationCap className="h-3.5 w-3.5 text-teal-400" aria-hidden="true" />
                    Save as Permanent AI Rule
                    {selectedNote.folder === PROMOTED_FOLDER && (
                      <span className="normal-case tracking-normal font-medium text-teal-300">· already saved</span>
                    )}
                  </span>
                  {graduateOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                  )}
                </button>
                {graduateOpen && (
                  <div id="graduate-kb-panel" className="mt-2 mb-1 rounded-xl bg-[#1B1E26] border border-white/[0.06] p-3 space-y-3">
                    <fieldset className="space-y-1.5">
                      <legend className="text-[11px] font-semibold text-slate-400">Mode</legend>
                      <div className="flex flex-wrap gap-1.5">
                        {(
                          [
                            { value: 'resource', label: 'Reference (kept word-for-word)' },
                            { value: 'skill', label: 'Coaching skill' },
                          ] as const
                        ).map((m) => (
                          <button
                            key={m.value}
                            type="button"
                            aria-pressed={promoteMode === m.value}
                            onClick={() => setPromoteMode(m.value)}
                            className={`min-h-[30px] px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors ${
                              promoteMode === m.value
                                ? 'bg-teal-600 border-teal-500 text-white'
                                : 'bg-white/[0.04] border-white/[0.08] text-slate-300 hover:bg-white/[0.09]'
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                    <div className="flex flex-col gap-1">
                      <label htmlFor="graduate-target-repo" className="text-[11px] font-semibold text-slate-400">
                        Which AI coach
                      </label>
                      <select
                        id="graduate-target-repo"
                        value={promoteRepo}
                        onChange={(e) => setPromoteRepo(e.target.value as KnowledgeTargetRepo)}
                        className="w-full sm:w-auto bg-[#111318] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-base sm:text-xs text-slate-200 focus:outline-none focus:border-teal-500"
                      >
                        {KNOWLEDGE_TARGET_REPOS.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <button
                        type="button"
                        onClick={handleStagePromotion}
                        disabled={isStagingPromotion}
                        className="inline-flex items-center justify-center gap-1.5 min-h-[32px] px-3.5 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold disabled:opacity-50"
                      >
                        <GraduationCap className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{isStagingPromotion ? 'Sending...' : 'Save as Permanent AI Rule'}</span>
                      </button>
                      <p className="text-[11px] text-slate-500">
                        Wording is kept verbatim. Nothing is written until you approve the draft.
                      </p>
                    </div>
                    <div role="status" aria-live="polite">
                      {promoteMessage && (
                        <p className={`text-[11px] ${promoteMessage.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {promoteMessage.text}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </section>

              {viewMode === 'read' ? (
                <div className="flex-1 min-h-0 bg-[#141821]/60 px-5 sm:px-8 py-5 sm:py-7 overflow-y-auto">
                  {draftContent.trim() ? (
                    <FormattedDocument content={draftContent} />
                  ) : (
                    <p className="text-sm text-slate-500">
                      This note is empty.{' '}
                      <button
                        type="button"
                        onClick={() => setViewMode('edit')}
                        className="text-indigo-300 underline underline-offset-2 hover:text-indigo-200"
                      >
                        Start writing
                      </button>{' '}
                      or add a line below.
                    </p>
                  )}
                </div>
              ) : (
              <div className="flex-1 p-4 md:p-6 overflow-y-auto flex flex-col">
                <textarea
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                  onBlur={() => {
                    if (isDirty && !isSaving) handleSaveNote();
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      handleSaveNote();
                    }
                  }}
                  placeholder="Write or paste your note here..."
                  className="flex-1 w-full bg-transparent text-base md:text-sm leading-relaxed text-slate-200 placeholder:text-slate-600 focus:outline-none resize-none font-sans"
                />
              </div>
              )}

              {/* Quick Append Bar */}
              <form
                onSubmit={handleAppendLine}
                className="px-3 md:px-6 py-2.5 md:py-3 border-t border-white/[0.06] bg-[#151820] flex items-center gap-2 shrink-0"
              >
                <input
                  type="text"
                  value={appendLine}
                  onChange={(e) => setAppendLine(e.target.value)}
                  placeholder="Add to this note..."
                  className="flex-1 bg-[#1B1E26] border border-white/[0.08] rounded-lg px-3 py-1.5 text-base md:text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500/50"
                />
                <button
                  type="submit"
                  disabled={!appendLine.trim() || isSaving}
                  className="flex items-center gap-1.5 px-3 py-2 md:py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40 transition-colors shrink-0"
                >
                  <Send className="h-3 w-3" />
                  <span className="hidden sm:inline">Add to Note</span>
                  <span className="sm:hidden">Add</span>
                </button>
              </form>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-slate-500 gap-3 p-6">
              <FileText className="h-10 w-10 text-slate-600" />
              <p className="text-sm">Select a note or create a new one.</p>
              <button
                type="button"
                onClick={handleCreateNote}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Create New Note</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
