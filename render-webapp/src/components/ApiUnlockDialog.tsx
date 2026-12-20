'use client';

import React, { useEffect, useRef, useState } from 'react';

type UnlockState = { checked: boolean; required: boolean; unlocked: boolean };

/**
 * Native <dialog> passcode gate. Renders nothing unless TODO_API_SECRET is set on the
 * server and this browser lacks a valid HttpOnly `todo_api_secret` cookie.
 */
export default function ApiUnlockDialog() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<UnlockState>({ checked: false, required: false, unlocked: false });
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/unlock', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        setState({
          checked: true,
          required: Boolean(data?.required),
          unlocked: data ? Boolean(data.unlocked) : true,
        });
      })
      .catch(() => {
        if (!cancelled) setState({ checked: true, required: false, unlocked: true });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const visible = state.checked && state.required && !state.unlocked;

  useEffect(() => {
    if (visible && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [visible]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/auth/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: passcode }),
      });
      if (res.ok) {
        dialogRef.current?.close();
        setState((s) => ({ ...s, unlocked: true }));
        window.location.reload();
        return;
      }
      const data = await res.json().catch(() => null);
      setError(data?.error || 'Unable to unlock. Please try again.');
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!visible) return null;

  return (
    <>
      <style>{`
        dialog.todo-unlock-dialog:modal { overscroll-behavior: contain; }
        dialog.todo-unlock-dialog::backdrop {
          overflow: hidden;
          overscroll-behavior: contain;
          background: rgba(15, 23, 42, 0.65);
          backdrop-filter: blur(4px);
        }
      `}</style>
      <dialog
        ref={dialogRef}
        aria-labelledby="todo-unlock-title"
        onCancel={(e) => e.preventDefault()}
        className="todo-unlock-dialog m-auto w-[min(92vw,26rem)] rounded-2xl border border-white/[0.08] bg-[#151820] p-0 text-slate-100 shadow-2xl"
      >
        <div className="p-6 space-y-5">
          <div className="flex items-center gap-2">
            <div
              aria-hidden="true"
              className="h-7 w-7 rounded-lg bg-gradient-to-tr from-indigo-500 to-violet-500 flex items-center justify-center text-white font-bold text-sm shadow"
            >
              P
            </div>
            <h1 id="todo-unlock-title" className="text-lg font-semibold tracking-tight text-white">
              Unlock Planner
            </h1>
          </div>

          <form method="post" action="/api/auth/unlock" onSubmit={handleSubmit} className="space-y-4">
            <p id="todo-unlock-hint" className="text-sm text-slate-400">
              Enter your planner API passcode to unlock edits on this browser.
            </p>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="todo-api-passcode" className="text-sm font-medium text-slate-200">
                API Passcode
              </label>
              <div className="flex items-stretch gap-2">
                <input
                  id="todo-api-passcode"
                  name="secret"
                  type={showPasscode ? 'text' : 'password'}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  autoFocus
                  aria-invalid={Boolean(error) || undefined}
                  aria-describedby={error ? 'todo-unlock-error' : 'todo-unlock-hint'}
                  value={passcode}
                  onChange={(e) => {
                    setPasscode(e.target.value);
                    if (error) setError(null);
                  }}
                  style={{ fontSize: 'max(1rem, 1em)', minHeight: '48px' }}
                  className="flex-1 min-w-0 rounded-xl border border-white/[0.1] bg-[#111318] px-3 text-slate-100 placeholder:text-slate-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 aria-[invalid=true]:border-rose-500/70"
                />
                <button
                  type="button"
                  aria-pressed={showPasscode}
                  onClick={() => setShowPasscode((v) => !v)}
                  style={{ minHeight: '48px' }}
                  className="shrink-0 rounded-xl border border-white/[0.1] bg-white/[0.04] px-3 text-sm font-medium text-slate-300 hover:bg-white/[0.08] focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  {showPasscode ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            <p
              id="todo-unlock-error"
              role="status"
              aria-live="polite"
              className="min-h-[1.25rem] text-sm text-rose-400"
            >
              {error}
            </p>

            <button
              type="submit"
              disabled={submitting}
              style={{ minHeight: '48px' }}
              className="w-full rounded-xl bg-indigo-600 px-4 text-sm font-semibold text-white shadow hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 focus-visible:ring-offset-[#151820]"
            >
              {submitting ? 'Unlocking...' : 'Unlock Planner'}
            </button>
          </form>
        </div>
      </dialog>
    </>
  );
}
