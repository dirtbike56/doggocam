import { describe, expect, it } from 'vitest';
import { SessionStore } from '../src/sessionStore.js';
import { CODE, connectAndSend, FakeSocket, makeHub } from './helpers.js';

describe('SessionStore', () => {
  it('persists session and viewer lifecycle records', () => {
    const store = new SessionStore(':memory:');
    const { hub } = makeHub({ sessions: store });
    const camera = new FakeSocket();
    const viewer = new FakeSocket();

    connectAndSend(hub, camera, '10.0.0.2', { t: 'host', code: CODE });
    connectAndSend(hub, viewer, '10.0.0.3', {
      t: 'join',
      code: CODE,
      viewerId: 'viewer-1',
    });

    const session = store.listSessions()[0];
    expect(session).toMatchObject({ endedAt: null });
    expect(store.listViewers(session!.id)).toMatchObject([
      { viewerId: 'viewer-1', disconnectedAt: null },
    ]);

    hub.stopHeartbeat();
    store.close();
  });

  it('scopes sessions to the authenticated camera owner', () => {
    const store = new SessionStore(':memory:');
    store.createUser('user-a', 'owner@example.test', 'hash', 'viewer');
    const { hub } = makeHub({ sessions: store });
    const camera = new FakeSocket();
    const ownerConnection = hub.connect(camera, '10.0.0.2', 'user-a');
    hub.message(ownerConnection, JSON.stringify({ t: 'host', code: CODE }));
    const session = store.listSessions()[0]!;
    expect(store.sessionOwnedBy(session.id, 'user-a')).toBe(true);
    expect(store.sessionOwnedBy(session.id, 'user-b')).toBe(false);
    hub.stopHeartbeat();
    store.close();
  });

  it('stores notification preferences per user', () => {
    const store = new SessionStore(':memory:');
    store.createUser('user-a', 'a@example.test', 'hash', 'viewer');
    expect(store.getNotificationPreferences('user-a')).toMatchObject({
      noise: true,
      bark: true,
      motion: true,
      disconnect: true,
      reconnect: true,
      recordingFailure: true,
    });
    store.setNotificationPreferences('user-a', {
      noise: false,
      disconnect: false,
      cooldownsSec: { bark: 120 },
      quietHours: { enabled: true },
    });
    const saved = store.getNotificationPreferences('user-a');
    expect(saved).toMatchObject({ noise: false, bark: true, disconnect: false, motion: true });
    // Partial updates merge instead of resetting sibling settings.
    expect(saved.cooldownsSec.bark).toBe(120);
    expect(saved.cooldownsSec.noise).toBe(30);
    expect(saved.quietHours).toEqual({ enabled: true, start: '22:00', end: '07:00' });
    store.close();
  });

  it('grants users explicit shared access without changing their role', () => {
    const store = new SessionStore(':memory:');
    store.createUser('owner', 'owner@example.test', 'hash', 'viewer');
    store.createUser('guest', 'guest@example.test', 'hash', 'viewer');
    store.startSession('session-1', 'owner', '2026-01-01T00:00:00.000Z', 'device-1');
    expect(store.deviceOwner('device-1')).toEqual({ ownerUserId: 'owner' });
    expect(() =>
      store.startSession('session-2', 'guest', '2026-01-01T00:01:00.000Z', 'device-1'),
    ).toThrow('device belongs to another user');
    store.addEvent({
      id: 'event-1',
      sessionId: 'session-1',
      classification: 'noise',
      occurredAt: '2026-01-01T00:00:01.000Z',
      durationMs: null,
      confidence: null,
    });
    expect(store.sessionAccessibleBy('session-1', 'guest')).toBe(false);
    expect(store.eventAccessibleBy('event-1', 'guest')).toBe(false);
    store.createDeviceShare('device-1', 'owner', 'guest@example.test');
    expect(store.findUserById('guest')?.role).toBe('viewer');
    expect(store.sessionAccessibleBy('session-1', 'guest')).toBe(true);
    expect(store.eventAccessibleBy('event-1', 'guest')).toBe(true);
    expect(store.canAccessDevice('device-1', 'guest')).toBe(true);
    expect(store.listSessions('guest')).toHaveLength(1);
    expect(store.deviceRecipients('device-1')).toEqual(expect.arrayContaining(['owner', 'guest']));
    store.removeDeviceShare('device-1', 'owner', 'guest');
    expect(store.canAccessDevice('device-1', 'guest')).toBe(false);
    store.close();
  });
});
