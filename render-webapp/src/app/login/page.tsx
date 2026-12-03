import { safeNextPath } from '@/lib/auth';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  invalid: 'Incorrect password.',
  rate: 'Too many attempts. Wait a few minutes and try again.',
  config: 'Login is not configured on the server (APP_PASSWORD / SESSION_SECRET).',
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const next = safeNextPath(Array.isArray(params.next) ? params.next[0] : params.next);
  const errorKey = Array.isArray(params.error) ? params.error[0] : params.error;
  const error = errorKey ? ERRORS[errorKey] || ERRORS.invalid : null;

  return (
    <main className="flex min-h-screen items-center justify-center px-4">
      <form
        method="post"
        action="/api/auth/login"
        className="w-full max-w-sm space-y-4 rounded-xl border border-slate-700 bg-slate-900 p-6"
      >
        <h1 className="text-lg font-semibold">Day Planner</h1>
        <input type="hidden" name="next" value={next} />
        <label className="block text-sm text-slate-300" htmlFor="password">
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          autoFocus
          className="w-full rounded-md border border-slate-600 bg-slate-800 px-3 py-2 text-slate-100 outline-none focus:border-indigo-400"
        />
        {error && <p className="text-sm text-red-400">{error}</p>}
        <button
          type="submit"
          className="w-full rounded-md bg-indigo-500 px-3 py-2 font-medium text-white hover:bg-indigo-400"
        >
          Sign in
        </button>
      </form>
    </main>
  );
}
