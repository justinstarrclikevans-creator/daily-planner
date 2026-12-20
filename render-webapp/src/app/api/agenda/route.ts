import { NextRequest, NextResponse } from 'next/server';
import { guardApiMutation, MAX_API_BODY_BYTES } from '@/lib/apiGuard';
import {
  buildAgendaPrompt,
  clampTotalMinutes,
  fallbackAgenda,
  isAgendaSessionType,
  validateAgenda,
} from '@/lib/agenda';

export const dynamic = 'force-dynamic';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MAX_ATTEMPTS = 2;

async function callGemini(prompt: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.6 },
        }),
        signal: controller.signal,
      }
    );
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const json = await res.json();
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error('Gemini returned an empty response.');
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST /api/agenda  { sessionType, goal, totalMinutes }
 * → { success, agenda, source: 'ai' | 'fallback', reconciled, warning? }
 * Always returns a schema-valid agenda whose block minutes sum exactly to totalMinutes.
 */
export async function POST(req: NextRequest) {
  const denied = guardApiMutation(req, {
    secret: process.env.TODO_API_SECRET,
    maxBytes: MAX_API_BODY_BYTES,
  });
  if (denied) return denied;
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const { sessionType } = body;
  if (!isAgendaSessionType(sessionType)) {
    return NextResponse.json({ error: 'sessionType must be fc843_practice, fc843_mentorship, or synapse_dojo.' }, { status: 400 });
  }
  const goal = String(body.goal ?? '').trim();
  if (!goal) return NextResponse.json({ error: 'Goal is required.' }, { status: 400 });
  const totalMinutes = clampTotalMinutes(body.totalMinutes);

  if (!GEMINI_API_KEY) {
    return NextResponse.json({
      success: true,
      agenda: fallbackAgenda(sessionType, goal, totalMinutes),
      source: 'fallback',
      reconciled: false,
      warning: 'GEMINI_API_KEY is not set on the server — showing the template agenda.',
    });
  }

  const basePrompt = buildAgendaPrompt(sessionType, goal, totalMinutes);
  let lastError = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const prompt =
        attempt === 0
          ? basePrompt
          : `${basePrompt}\n\nYour previous response was invalid (${lastError}). Return ONLY the JSON object with a "blocks" array.`;
      const raw = await callGemini(prompt);
      const result = validateAgenda(raw, sessionType, goal, totalMinutes);
      if (result.ok) {
        return NextResponse.json({ success: true, agenda: result.agenda, source: 'ai', reconciled: result.reconciled });
      }
      lastError = result.error;
    } catch (e: unknown) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  console.error('[api/agenda] AI generation failed, using fallback:', lastError);
  return NextResponse.json({
    success: true,
    agenda: fallbackAgenda(sessionType, goal, totalMinutes),
    source: 'fallback',
    reconciled: false,
    warning: `AI generation failed (${lastError}) — showing the template agenda.`,
  });
}
