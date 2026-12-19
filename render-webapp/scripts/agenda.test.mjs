// Run: node --experimental-strip-types --test scripts/agenda.test.mjs   (from render-webapp/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENDA_SESSION_TYPES,
  agendaToIcs,
  fallbackAgenda,
  reconcileMinutes,
  sumMinutes,
  validateAgenda,
} from '../src/lib/agenda.ts';

const TOTALS = [10, 15, 30, 45, 60, 75, 90, 120, 240, 480];

test('fallback agendas sum exactly to the requested total for every session type', () => {
  for (const type of AGENDA_SESSION_TYPES) {
    for (const total of TOTALS) {
      const a = fallbackAgenda(type, 'Improve first touch under pressure', total);
      assert.equal(sumMinutes(a.blocks), total, `${type} ${total}`);
      assert.ok(a.blocks.length >= 2);
      for (const b of a.blocks) {
        assert.ok(Number.isInteger(b.minutes) && b.minutes >= 1);
        assert.ok(b.title && typeof b.notes === 'string' && b.id);
      }
    }
  }
});

test('validateAgenda reconciles drifting LLM minutes to the exact total', () => {
  const raw = {
    title: 'Pressing practice',
    blocks: [
      { title: 'Warm-up', minutes: 12, notes: 'a' },
      { title: 'Rondo', minutes: 17.5, notes: 'b' },
      { title: 'Scrimmage', minutes: 40, notes: 'c' },
      { title: 'Huddle', minutes: 5, notes: 'd' },
    ],
  };
  for (const type of AGENDA_SESSION_TYPES) {
    for (const total of TOTALS) {
      const r = validateAgenda(raw, type, 'goal', total);
      assert.ok(r.ok, `${type} ${total}`);
      assert.equal(sumMinutes(r.agenda.blocks), total);
      assert.ok(r.agenda.blocks.every((b) => Number.isInteger(b.minutes) && b.minutes >= 1));
    }
  }
});

test('validateAgenda rejects unusable shapes and drops invalid blocks', () => {
  assert.equal(validateAgenda(null, 'synapse_dojo', 'g', 60).ok, false);
  assert.equal(validateAgenda({ blocks: 'nope' }, 'synapse_dojo', 'g', 60).ok, false);
  assert.equal(validateAgenda({ blocks: [{ title: 'only', minutes: 60 }] }, 'synapse_dojo', 'g', 60).ok, false);
  const r = validateAgenda(
    { blocks: [{ title: 'A', minutes: 30 }, { title: '', minutes: 10 }, { title: 'B', minutes: -4 }, { title: 'C', minutes: 30 }] },
    'synapse_dojo',
    'g',
    60
  );
  assert.ok(r.ok);
  assert.deepEqual(r.agenda.blocks.map((b) => b.title), ['A', 'C']);
  assert.equal(r.reconciled, false);
});

test('843 FC copy strips banned terms', () => {
  const r = validateAgenda(
    { blocks: [{ title: 'Thank our sponsors', minutes: 5 }, { title: 'Backline shape', minutes: 5, notes: 'Sponsorship talk' }] },
    'fc843_practice',
    'g',
    10
  );
  assert.ok(r.ok);
  const text = JSON.stringify(r.agenda);
  assert.doesNotMatch(text, /sponsor|backline/i);
});

test('reconcileMinutes handles all-zero weights', () => {
  const out = reconcileMinutes([{ minutes: 0 }, { minutes: 0 }, { minutes: 0 }], 10);
  assert.equal(sumMinutes(out), 10);
});

test('agendaToIcs produces RFC 5545 output with contiguous UTC events', () => {
  const agenda = fallbackAgenda('fc843_practice', 'Build out from the back, with commas; and semicolons', 90);
  const start = new Date('2026-12-19T14:00:00Z');
  const ics = agendaToIcs(agenda, start, 'blocks', new Date('2026-12-18T00:00:00Z'));
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.doesNotMatch(ics.replace(/\r\n/g, ''), /\n/); // only CRLF line endings
  for (const line of ics.split('\r\n')) assert.ok(new TextEncoder().encode(line).length <= 75, line);
  const unfolded = ics.replace(/\r\n /g, '');
  const starts = [...unfolded.matchAll(/^DTSTART:(\d{8}T\d{6}Z)$/gm)].map((m) => m[1]);
  const ends = [...unfolded.matchAll(/^DTEND:(\d{8}T\d{6}Z)$/gm)].map((m) => m[1]);
  assert.equal(starts.length, agenda.blocks.length);
  assert.equal(starts[0], '20261219T140000Z');
  assert.equal(ends[ends.length - 1], '20261219T153000Z');
  for (let i = 1; i < starts.length; i++) assert.equal(starts[i], ends[i - 1]);
  assert.ok(unfolded.includes('back\\, with commas\\; and semicolons')); // TEXT escaping
  const single = agendaToIcs(agenda, start, 'single');
  assert.equal((single.match(/BEGIN:VEVENT/g) || []).length, 1);
});
