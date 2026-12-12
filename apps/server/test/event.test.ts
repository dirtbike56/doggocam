import { describe, expect, it } from 'vitest';
import { SessionStore } from '../src/sessionStore.js';
import { CODE, connectAndSend, FakeSocket, makeHub } from './helpers.js';

describe('camera events', () => {
  it('persists validated events against the hosted session', () => {
    const store = new SessionStore(':memory:');
    const { hub } = makeHub({ sessions: store });
    const camera = new FakeSocket();
    const cameraConnection = connectAndSend(hub, camera, '10.0.0.2', {
      t: 'host',
      code: CODE,
    });

    hub.message(
      cameraConnection,
      JSON.stringify({
        t: 'event',
        classification: 'noise',
        durationMs: 1200,
        confidence: null,
      }),
    );

    const session = store.listSessions()[0]!;
    expect(store.listEvents(session.id)).toMatchObject([
      { classification: 'noise', durationMs: 1200, confidence: null },
    ]);
    hub.stopHeartbeat();
    store.close();
  });

  it('does not allow viewers to create events', () => {
    const store = new SessionStore(':memory:');
    const { hub } = makeHub({ sessions: store });
    const camera = new FakeSocket();
    const viewer = new FakeSocket();
    connectAndSend(hub, camera, '10.0.0.2', { t: 'host', code: CODE });
    const viewerConnection = connectAndSend(hub, viewer, '10.0.0.3', {
      t: 'join',
      code: CODE,
      viewerId: 'viewer-1',
    });
    hub.message(viewerConnection, JSON.stringify({ t: 'event', classification: 'bark' }));
    expect(store.listSessions()[0] && store.listEvents(store.listSessions()[0]!.id)).toEqual([]);
    hub.stopHeartbeat();
    store.close();
  });
});
