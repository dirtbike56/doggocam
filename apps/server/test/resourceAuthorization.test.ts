import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { saveRecording } from '../src/recordings.js';

const DEVICE_ID = 'e1b5b620-dabc-4e31-b50a-6c8c0f1f89c8';
const testDirectory = mkdtempSync(path.join(tmpdir(), 'doggocam-resource-auth-'));
const recordingDirectory = path.join(testDirectory, 'recordings');

describe('device resource authorization', () => {
  const app = buildTestApp();
  const passwordHash = hashPassword('a-long-enough-test-password');
  const ownerId = 'c3b4e655-7b67-4b6b-b61d-16fdfc023557';
  const guestId = 'd2a3e544-6a56-4a5a-a50c-05eceb012446';
  const strangerId = 'a1b2c333-5d44-4e66-a777-b8c9d0e1f222';
  const tokens = new Map<string, string>();

  afterEach(() => {
    app.hub.stopHeartbeat();
    app.mediaIngest.stopAll();
    app.sessions.close();
    rmSync(testDirectory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('grants explicit share access and revokes it without requiring admin roles', async () => {
    const registration = await app.app.request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'new-viewer@example.test',
        password: 'a-long-enough-test-password',
      }),
    });
    expect(registration.status).toBe(201);
    expect(app.sessions.findUserByEmail('new-viewer@example.test')?.role).toBe('viewer');
    const duplicateRegistration = await app.app.request('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'NEW-VIEWER@example.test',
        password: 'a-long-enough-test-password',
      }),
    });
    expect(duplicateRegistration.status).toBe(409);

    const accounts: Array<[string, string]> = [
      [ownerId, 'owner@example.test'],
      [guestId, 'guest@example.test'],
      [strangerId, 'stranger@example.test'],
    ];
    for (const [id, email] of accounts) {
      app.sessions.createUser(id, email, passwordHash, 'viewer');
      tokens.set(id, app.auth.authenticate(email, 'a-long-enough-test-password')!);
    }
    app.sessions.startSession('session-1', ownerId, '2026-01-01T00:00:00.000Z', DEVICE_ID);
    app.sessions.addEvent({
      id: 'event-1',
      sessionId: 'session-1',
      classification: 'bark',
      occurredAt: '2026-01-01T00:00:01.000Z',
      durationMs: null,
      confidence: 0.8,
    });
    saveRecording(recordingDirectory, 'event-1', Uint8Array.from([0, 1, 2, 3, 4, 5]));

    expect((await request('/api/sessions/session-1/events', guestId)).status).toBe(403);
    const shareResponse = await request(`/api/devices/${DEVICE_ID}/shares`, ownerId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'guest@example.test' }),
    });
    expect(shareResponse.status).toBe(201);
    const sharedEvents = await request('/api/sessions/session-1/events', guestId);
    expect(sharedEvents.status).toBe(200);
    expect(await sharedEvents.json()).toMatchObject({
      events: [{ hasRecording: true, hasThumbnail: false, recordingExtension: 'webm' }],
    });
    expect((await request('/api/sessions/session-1/events', strangerId)).status).toBe(403);

    const clip = await request('/api/events/event-1/recording', guestId, {
      headers: { Range: 'bytes=2-4' },
    });
    expect(clip.status).toBe(206);
    expect(clip.headers.get('content-range')).toBe('bytes 2-4/6');
    expect([...new Uint8Array(await clip.arrayBuffer())]).toEqual([2, 3, 4]);
    expect((await request('/api/events/event-1/recording', strangerId)).status).toBe(403);

    const mediaRequests: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      mediaRequests.push({ url: String(input), method });
      if (method === 'POST') {
        return new Response('answer sdp', {
          status: 201,
          headers: {
            Location: `http://mediamtx:8889/doggocam-${DEVICE_ID}/whep/session-1`,
          },
        });
      }
      return new Response(null, { status: 204 });
    });
    const deniedWhep = await request(
      `/api/media/whep?deviceId=${DEVICE_ID}`,
      strangerId,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: 'offer sdp',
      },
    );
    expect(deniedWhep.status).toBe(403);
    const whep = await request(`/api/media/whep?deviceId=${DEVICE_ID}`, guestId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: 'offer sdp',
    });
    expect(whep.status).toBe(201);
    const whepSessionId = whep.headers.get('X-DoggoCam-WHEP-Session');
    expect(whepSessionId).toBeTruthy();
    expect((await request(`/api/media/whep/${whepSessionId}`, strangerId, {
      method: 'DELETE',
    })).status).toBe(404);
    expect(mediaRequests).toHaveLength(1);

    const revokeResponse = await request(
      `/api/devices/${DEVICE_ID}/shares/${guestId}`,
      ownerId,
      { method: 'DELETE' },
    );
    expect(revokeResponse.status).toBe(200);
    expect(await revokeResponse.json()).toMatchObject({ terminatedMediaSessions: 1 });
    expect(mediaRequests[1]).toEqual({
      url: `http://mediamtx:8889/doggocam-${DEVICE_ID}/whep/session-1`,
      method: 'DELETE',
    });
    expect((await request('/api/sessions/session-1/events', guestId)).status).toBe(403);
    expect((await request(
      `/api/media/whep?deviceId=${DEVICE_ID}`,
      guestId,
      { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: 'offer sdp' },
    )).status).toBe(403);
    expect((await request(`/api/media/whep/${whepSessionId}`, guestId, {
      method: 'DELETE',
    })).status).toBe(404);
  });

  async function request(url: string, userId: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Cookie', `doggocam_session=${tokens.get(userId)}`);
    return app.app.request(url, { ...init, headers });
  }
});

function buildTestApp() {
  vi.stubEnv('DATABASE_PATH', ':memory:');
  vi.stubEnv('RECORDINGS_DIR', recordingDirectory);
  vi.stubEnv('MEDIA_BUFFER_DIR', path.join(testDirectory, 'buffer'));
  vi.stubEnv('MEDIA_INGEST_URL', 'http://mediamtx:8889/doggocam/whip');
  return buildApp();
}
