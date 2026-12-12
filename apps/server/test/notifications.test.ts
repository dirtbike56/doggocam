import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotificationService } from '../src/notifications.js';
import { SessionStore } from '../src/sessionStore.js';

describe('NotificationService', () => {
  it('delivers independently by recipient and alert kind with cooldowns', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-notifications-'));
    const filename = path.join(directory, 'sessions.sqlite');
    let store = new SessionStore(filename);
    try {
      store.createUser('user-a', 'a@example.test', 'hash', 'viewer');
      store.createUser('user-b', 'b@example.test', 'hash', 'viewer');
      const payloads: Array<Record<string, unknown>> = [];
      let now = 100_000;
      const deliver: typeof fetch = async (_input, init) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(null, { status: 200 });
      };
      const service = new NotificationService(
        store,
        'http://home-assistant.local/api/webhook/test',
        () => now,
        deliver,
      );
      await service.sendMany(['user-a', 'user-b'], 'bark', { eventId: 'one' });
      store.close();

      store = new SessionStore(filename);
      const restartedService = new NotificationService(
        store,
        'http://home-assistant.local/api/webhook/test',
        () => now,
        deliver,
      );
      await restartedService.send('user-a', 'bark', { eventId: 'two' });
      await restartedService.send('user-a', 'noise', { eventId: 'three' });
      expect(payloads).toHaveLength(3);
      expect(payloads.map((payload) => payload.recipientId)).toEqual([
        'user-a',
        'user-b',
        'user-a',
      ]);
      now += 30_001;
      await restartedService.send('user-a', 'bark', { eventId: 'four' });
      expect(payloads).toHaveLength(4);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
