import { afterEach, expect, it, vi } from 'vitest';
import {
  activityQuery, groupEvents, orderedSessions, pageEvents, requestActivity,
  type ActivityEvent,
} from './activity';

afterEach(() => vi.unstubAllGlobals());

const event: ActivityEvent = {
  id: '1', sessionId: 'live', classification: 'motion', occurredAt: '2026-01-10T09:00:00Z',
  durationMs: 1200, confidence: null, favorite: false, viewed: false,
  hasRecording: true, hasThumbnail: true, recordingExtension: 'mp4', recordingStatus: 'ready',
  markers: { bark: 0, noise: 0, motion: 1 },
};

it('prioritizes the watched active camera and preserves newest-first events per session', () => {
  const live = { id: 'live', startedAt: '2026-01-09', endedAt: null, deviceId: 'camera' };
  const sessions = orderedSessions([
    { ...live, id: 'past', endedAt: '2026-01-10' },
    { ...live, id: 'other', deviceId: 'other', startedAt: '2026-01-10' },
    live,
  ], 'camera');
  expect(sessions.map(s => s.id)).toEqual(['live', 'other', 'past']);
  const groups = groupEvents([
    { ...event, id: '2', sessionId: 'past' }, event,
    { ...event, id: '3', occurredAt: '2026-01-10T08:00:00Z' },
    { ...event, id: '4', occurredAt: '2026-01-01T01:00:00Z' },
  ], sessions, '2026-01-08');
  expect(groups.map(([id, items]) => [id, items.map(e => e.id)])).toEqual([
    ['live', ['1', '3']], ['past', ['2']],
  ]);
});

it('keeps tied timestamps together for the exclusive before cursor', () => {
  const earlier = { ...event, occurredAt: '2026-01-08T09:00:00Z' };
  expect(pageEvents([...Array(99).fill(event), earlier, earlier])).toHaveLength(99);
});

it('uses the backend classification, session and local inclusive end date', () => {
  const url = new URL(activityQuery('motion', 'a&b', '2026-01-02'), 'https://example.test');
  expect(url.searchParams.get('type')).toBe('motion');
  expect(url.searchParams.get('sessionId')).toBe('a&b');
  expect(url.searchParams.get('before')).toBe(new Date(2026, 0, 3).toISOString());
  expect(activityQuery('all', '', '')).not.toContain('type=');
});

it('includes credentials and reports denied event updates', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const url = '/api/events/1/viewed';
  await expect(requestActivity(url, { method: 'POST' })).rejects.toThrow(/denied/);
  expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'include', method: 'POST' }));
});
