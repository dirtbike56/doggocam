import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { saveRecording } from '../src/recordings.js';

const DEVICE_ID = 'e1b5b620-dabc-4e31-b50a-6c8c0f1f89c8';
const testDirectory = mkdtempSync(path.join(tmpdir(), 'doggocam-activity-'));
const recordingDirectory = path.join(testDirectory, 'recordings');

vi.stubEnv('DATABASE_PATH', ':memory:');
vi.stubEnv('RECORDINGS_DIR', recordingDirectory);
vi.stubEnv('MEDIA_BUFFER_DIR', path.join(testDirectory, 'buffer'));
vi.stubEnv('NOTIFICATION_WEBHOOK_URL', '');
const built = buildApp();

const cookies = new Map<string, string>();
for (const [id, email] of [
  ['owner', 'owner@example.test'],
  ['guest', 'guest@example.test'],
  ['stranger', 'stranger@example.test'],
] as const) {
  built.sessions.createUser(id, email, hashPassword('a-long-enough-test-password'), 'viewer');
  cookies.set(id, `doggocam_session=${built.auth.authenticate(email, 'a-long-enough-test-password')!}`);
}
built.sessions.startSession('session-1', 'owner', '2026-01-01T00:00:00.000Z', DEVICE_ID);
built.sessions.createDeviceShare(DEVICE_ID, 'owner', 'guest@example.test');
built.sessions.addEvent({
  id: 'bark-1',
  sessionId: 'session-1',
  classification: 'bark',
  occurredAt: '2026-01-01T10:00:00.000Z',
  durationMs: 9_000,
  confidence: 0.8,
});
built.sessions.addEvent({
  id: 'motion-1',
  sessionId: 'session-1',
  classification: 'motion',
  occurredAt: '2026-01-01T11:00:00.000Z',
  durationMs: 3_000,
  confidence: null,
});
built.sessions.setRecordingStatus('bark-1', 'ready');
built.sessions.setRecordingStatus('motion-1', 'failed', 'The clip could not be assembled.');
saveRecording(recordingDirectory, 'bark-1', Uint8Array.from([1, 2, 3]));

function call(user: string | null, method: string, url: string, body?: unknown) {
  return built.app.request(url, {
    method,
    headers: {
      ...(user ? { cookie: cookies.get(user)! } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

afterAll(() => {
  built.hub.stopHeartbeat();
  built.mediaIngest.stopAll();
  built.sessions.close();
  rmSync(testDirectory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('activity timeline API', () => {
  it('requires authentication and scopes events to owned or shared devices', async () => {
    expect((await call(null, 'GET', '/api/activity')).status).toBe(401);
    const stranger = (await (await call('stranger', 'GET', '/api/activity')).json()) as { events: unknown[] };
    expect(stranger.events).toEqual([]);
    expect((await call('stranger', 'GET', '/api/events/bark-1')).status).toBe(403);
    expect((await call('stranger', 'POST', '/api/events/bark-1/viewed')).status).toBe(403);
    expect((await call('stranger', 'PUT', '/api/events/bark-1/favorite', { favorite: true })).status).toBe(403);

    const guest = (await (await call('guest', 'GET', '/api/activity')).json()) as {
      events: Array<{ id: string }>;
      unviewed: number;
    };
    expect(guest.events.map((event) => event.id)).toEqual(['motion-1', 'bark-1']);
    expect(guest.unviewed).toBe(2);
  });

  it('reports recording availability explicitly, including failures', async () => {
    const body = (await (await call('owner', 'GET', '/api/activity')).json()) as {
      events: Array<{ id: string; recordingStatus: string; recordingError: string | null; hasRecording: boolean }>;
      sessions: Array<{ counts: Record<string, number> }>;
    };
    const byId = Object.fromEntries(body.events.map((event) => [event.id, event]));
    expect(byId['bark-1']).toMatchObject({ recordingStatus: 'ready', hasRecording: true });
    expect(byId['motion-1']).toMatchObject({
      recordingStatus: 'failed',
      recordingError: 'The clip could not be assembled.',
      hasRecording: false,
    });
    expect(body.sessions[0]?.counts).toMatchObject({ bark: 1, motion: 1 });
  });

  it('filters by type and tracks viewed and favorite state per user', async () => {
    const motion = (await (await call('owner', 'GET', '/api/activity?type=motion')).json()) as {
      events: Array<{ id: string }>;
    };
    expect(motion.events.map((event) => event.id)).toEqual(['motion-1']);
    expect((await call('owner', 'GET', '/api/activity?type=bogus')).status).toBe(400);

    expect((await call('owner', 'POST', '/api/events/bark-1/viewed')).status).toBe(204);
    const owner = (await (await call('owner', 'GET', '/api/activity')).json()) as {
      events: Array<{ id: string; viewed: boolean }>;
      unviewed: number;
    };
    expect(owner.events.find((event) => event.id === 'bark-1')?.viewed).toBe(true);
    expect(owner.unviewed).toBe(1);
    // Viewed state is per account: the guest still sees it as new.
    const guest = (await (await call('guest', 'GET', '/api/activity')).json()) as { unviewed: number };
    expect(guest.unviewed).toBe(2);

    expect((await call('guest', 'PUT', '/api/events/bark-1/favorite', { favorite: 'yes' })).status).toBe(400);
    expect((await call('guest', 'PUT', '/api/events/bark-1/favorite', { favorite: true })).status).toBe(200);
    expect(built.sessions.favoriteEventIds().has('bark-1')).toBe(true);
    const detail = (await (await call('owner', 'GET', '/api/events/bark-1')).json()) as {
      event: { favorite: boolean };
      markers: unknown[];
    };
    expect(detail.event.favorite).toBe(true);
  });
});

describe('detection settings and notification API', () => {
  it('lets only the owner change detection settings; shared viewers can read them', async () => {
    const url = `/api/devices/${DEVICE_ID}/settings`;
    const initial = (await (await call('guest', 'GET', url)).json()) as {
      settings: { motion: { enabled: boolean }; bark: { sensitivity: string } };
    };
    expect(initial.settings.motion.enabled).toBe(false);
    expect((await call('guest', 'PATCH', url, { motion: { enabled: true } })).status).toBe(403);
    expect((await call('stranger', 'GET', url)).status).toBe(403);
    expect((await call('owner', 'PATCH', url, { motion: { enabled: true, sensitivity: 'high' } })).status).toBe(200);
    expect((await call('owner', 'PATCH', url, { bark: { sensitivity: 'extreme' } })).status).toBe(400);
    expect(built.sessions.getDeviceSettings(DEVICE_ID)).toMatchObject({
      motion: { enabled: true, sensitivity: 'high' },
      bark: { enabled: true, sensitivity: 'medium' },
    });
  });

  it('validates preference updates strictly and merges partial changes', async () => {
    expect((await call('owner', 'PATCH', '/api/notifications/preferences', { unknown: true })).status).toBe(400);
    expect((await call('owner', 'PATCH', '/api/notifications/preferences', { cooldownsSec: { bark: -5 } })).status).toBe(400);
    expect((await call('owner', 'PATCH', '/api/notifications/preferences', { quietHours: { start: '25:00' } })).status).toBe(400);
    expect((await call('owner', 'PATCH', '/api/notifications/preferences', { timezone: 'Not/AZone' })).status).toBe(400);
    const response = await call('owner', 'PATCH', '/api/notifications/preferences', {
      motion: false,
      cooldownsSec: { noise: 300 },
      quietHours: { enabled: true, start: '21:30' },
      timezone: 'America/Los_Angeles',
    });
    expect(response.status).toBe(200);
    const { preferences } = (await response.json()) as {
      preferences: { bark: boolean; motion: boolean; cooldownsSec: Record<string, number>; quietHours: Record<string, unknown> };
    };
    expect(preferences).toMatchObject({ bark: true, motion: false });
    expect(preferences.cooldownsSec).toMatchObject({ noise: 300, bark: 30 });
    expect(preferences.quietHours).toEqual({ enabled: true, start: '21:30', end: '07:00' });
  });

  it('reports delivery status for the test button, including a missing webhook', async () => {
    const prefs = (await (await call('owner', 'GET', '/api/notifications/preferences')).json()) as {
      webhookConfigured: boolean;
    };
    expect(prefs.webhookConfigured).toBe(false);
    const result = (await (await call('owner', 'POST', '/api/notifications/test')).json()) as {
      outcome: { status: string; reason: string };
    };
    expect(result.outcome).toMatchObject({ status: 'suppressed', reason: 'webhook-not-configured' });
    const deliveries = (await (await call('owner', 'GET', '/api/notifications/deliveries')).json()) as {
      deliveries: Array<{ status: string }>;
    };
    expect(deliveries.deliveries[0]?.status).toBe('suppressed');
    expect((await call(null, 'POST', '/api/notifications/test')).status).toBe(401);
  });

  it('exposes the classifier engine and fallback status without presenting it as calibrated', async () => {
    expect((await call(null, 'GET', '/api/diagnostics/classifier')).status).toBe(401);
    const body = (await (await call('owner', 'GET', '/api/diagnostics/classifier')).json()) as {
      classifier: { engine: string; fallback: string; thresholds: Record<string, number>; barkClasses: string[] };
      motion: { engine: string };
    };
    expect(body.classifier).toMatchObject({ engine: 'yamnet-onnx', fallback: 'none' });
    expect(body.classifier.thresholds.high).toBeLessThan(body.classifier.thresholds.low);
    expect(body.classifier.barkClasses).toContain('bark');
    expect(body.motion.engine).toBe('frame-difference');
  });
});
