import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from '../src/sessionStore.js';
import { WHEPSessionRegistry } from '../src/whepSessions.js';

describe('WHEPSessionRegistry', () => {
  it('can terminate a shared viewer media session after an app database restart', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-whep-session-'));
    const filename = path.join(directory, 'sessions.sqlite');
    let store = new SessionStore(filename);
    try {
      const ownerId = 'c3b4e655-7b67-4b6b-b61d-16fdfc023557';
      const viewerId = 'd2a3e544-6a56-4a5a-a50c-05eceb012446';
      const deviceId = 'e1b5b620-dabc-4e31-b50a-6c8c0f1f89c8';
      store.createUser(ownerId, 'owner@example.test', 'hash', 'viewer');
      store.createUser(viewerId, 'viewer@example.test', 'hash', 'viewer');
      store.startSession('monitoring-session', ownerId, '2026-01-01T00:00:00.000Z', deviceId);
      const deleted: string[] = [];
      const deliver: typeof fetch = async (input, init) => {
        expect(init?.method).toBe('DELETE');
        deleted.push(String(input));
        return new Response(null, { status: 204 });
      };
      const mediaServer = new URL(`http://mediamtx:8889/doggocam-${deviceId}/whep`);
      const registry = new WHEPSessionRegistry(store, deliver);
      registry.register(
        viewerId,
        deviceId,
        mediaServer,
        `/doggocam-${deviceId}/whep/session-1`,
      );
      store.close();

      store = new SessionStore(filename);
      const restartedRegistry = new WHEPSessionRegistry(store, deliver);
      await expect(
        restartedRegistry.terminateDeviceUser(deviceId, viewerId),
      ).resolves.toEqual({ terminated: 1, failed: 0 });
      expect(deleted).toEqual([
        `http://mediamtx:8889/doggocam-${deviceId}/whep/session-1`,
      ]);
      expect(store.listWHEPSessionsForUser(deviceId, viewerId)).toHaveLength(0);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
