import { describe, expect, it, vi } from 'vitest';
import { CameraPresence, EventNotifier } from '../src/eventNotifier.js';
import { MediaPipeline } from '../src/mediaPipeline.js';
import { NotificationService, inQuietHours } from '../src/notifications.js';
import { SessionStore, defaultNotificationPreferences } from '../src/sessionStore.js';

const HOOK = 'http://home-assistant.local:8123/api/webhook/secret-hook-id';

interface Harness {
  store: SessionStore;
  service: NotificationService;
  sent: Array<Record<string, unknown>>;
  clock: { now: number };
  timers: Array<{ at: number; run: () => void; cancelled: boolean }>;
  advance: (ms: number) => void;
  failures: { remaining: number; status: number };
}

function harness(options: { webhook?: string | undefined; retryDelaysMs?: number[] } = {}): Harness {
  const store = new SessionStore(':memory:');
  store.createUser('owner', 'owner@example.test', 'hash', 'viewer');
  store.startSession('s1', 'owner', '2026-01-01T00:00:00.000Z', 'device-1');
  const sent: Array<Record<string, unknown>> = [];
  const clock = { now: Date.parse('2026-01-01T17:42:00.000Z') };
  const timers: Harness['timers'] = [];
  const failures = { remaining: 0, status: 500 };
  const deliver: typeof fetch = async (_url, init) => {
    if (failures.remaining > 0) {
      failures.remaining -= 1;
      return new Response(null, { status: failures.status });
    }
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(null, { status: 200 });
  };
  const service = new NotificationService(
    store,
    'webhook' in options ? options.webhook : HOOK,
    () => clock.now,
    deliver,
    {
      schedule: (run, delay) => timers.push({ at: clock.now + delay, run, cancelled: false }),
      retryDelaysMs: options.retryDelaysMs ?? [1_000, 5_000],
      publicBaseUrl: 'https://192.168.0.179/',
      petName: 'Juniper',
    },
  );
  return {
    store,
    service,
    sent,
    clock,
    timers,
    failures,
    advance(ms) {
      clock.now += ms;
      for (const timer of [...timers]) {
        if (!timer.cancelled && timer.at <= clock.now) {
          timer.cancelled = true;
          timer.run();
        }
      }
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('notification delivery', () => {
  it('sends Home Assistant payloads with titles, local time, event id and an authenticated deep link', async () => {
    const h = harness();
    h.store.setNotificationPreferences('owner', { timezone: 'America/Los_Angeles' });
    const outcome = await h.service.send('owner', 'bark', {
      eventId: 'event-9',
      deviceId: 'device-1',
      occurredAt: '2026-01-01T18:42:00.000Z',
      score: 0.81,
    });
    expect(outcome.status).toBe('sent');
    expect(h.sent[0]).toMatchObject({
      kind: 'bark',
      recipientId: 'owner',
      eventId: 'event-9',
      title: 'Juniper is barking',
      message: 'Barking detected at 10:42 AM.',
      localTime: '10:42 AM',
      url: 'https://192.168.0.179/activity?event=event-9',
    });
    await h.service.send('owner', 'noise', { eventId: 'event-10', occurredAt: '2026-01-01T18:47:00.000Z' });
    expect(h.sent[1]).toMatchObject({
      title: 'Noise detected',
      message: 'Activity detected near Juniper at 10:47 AM.',
    });
    expect(h.store.listDeliveries('owner').map((d) => [d.kind, d.status])).toEqual([
      ['noise', 'sent'],
      ['bark', 'sent'],
    ]);
  });

  it('applies independent category toggles, cooldowns and per-event deduplication', async () => {
    const h = harness();
    h.store.setNotificationPreferences('owner', { motion: false, cooldownsSec: { bark: 10, noise: 120 } });
    expect((await h.service.send('owner', 'motion', { eventId: 'e1' })).reason).toBe('disabled');
    expect((await h.service.send('owner', 'bark', { eventId: 'e1' })).status).toBe('sent');
    // Same category and event again: an episode produces one notification.
    expect((await h.service.send('owner', 'bark', { eventId: 'e1' })).reason).toBe('duplicate');
    expect((await h.service.send('owner', 'bark', { eventId: 'e2' })).reason).toBe('cooldown');
    h.advance(11_000);
    expect((await h.service.send('owner', 'bark', { eventId: 'e3' })).status).toBe('sent');
    expect((await h.service.send('owner', 'noise', { eventId: 'e4' })).status).toBe('sent');
    h.advance(60_000);
    // The noise category has its own, longer cooldown.
    expect((await h.service.send('owner', 'noise', { eventId: 'e5' })).reason).toBe('cooldown');
    expect(h.sent.map((payload) => payload.eventId)).toEqual(['e1', 'e3', 'e4']);
    // Suppressed attempts are visible in the delivery log.
    expect(h.store.listDeliveries('owner').filter((d) => d.status === 'suppressed').map((d) => d.reason)).toContain('cooldown');
  });

  it('deduplicates recording failures independently of detection alerts and cooldowns', async () => {
    const h = harness();
    h.store.setNotificationPreferences('owner', { cooldownsSec: { recordingFailure: 0 } });
    const event = { eventId: 'clip-1' };
    await h.service.send('owner', 'bark', event);
    await h.service.send('owner', 'recordingFailure', event);
    const repeat = await h.service.send('owner', 'recordingFailure', event);
    expect(repeat.reason).toBe('duplicate');
    expect(h.sent.map(item => item.kind)).toEqual(['bark', 'recording_failure']);
    h.store.setNotificationPreferences('owner', { recordingFailure: false });
    expect((await h.service.send('owner', 'recordingFailure', { eventId: 'clip-2' })).reason).toBe('disabled');
  });

  it('holds alerts during quiet hours but still delivers camera-health notifications', async () => {
    const h = harness();
    h.store.setNotificationPreferences('owner', {
      timezone: 'America/Los_Angeles',
      quietHours: { enabled: true, start: '22:00', end: '07:00' },
    });
    // 17:42 UTC = 09:42 Pacific: outside quiet hours.
    expect((await h.service.send('owner', 'bark', { eventId: 'day' })).status).toBe('sent');
    h.advance(6 * 3_600_000); // 15:42 Pacific
    h.advance(7 * 3_600_000); // 22:42 Pacific
    expect((await h.service.send('owner', 'noise', { eventId: 'night' })).reason).toBe('quiet-hours');
    expect((await h.service.send('owner', 'disconnect', { deviceId: 'device-1' })).status).toBe('sent');
    expect(h.sent.map((p) => p.kind)).toEqual(['bark', 'disconnect']);
    const prefs = h.store.getNotificationPreferences('owner');
    expect(inQuietHours(prefs, new Date('2026-01-02T06:30:00.000Z'))).toBe(true); // 22:30 Pacific
    expect(inQuietHours(prefs, new Date('2026-01-02T16:00:00.000Z'))).toBe(false); // 08:00 Pacific
  });

  it('retries failed deliveries a bounded number of times and records the outcome', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ retryDelaysMs: [1_000, 5_000] });
    h.failures.remaining = 2;
    const outcome = await h.service.send('owner', 'bark', { eventId: 'retry-1' });
    expect(outcome.status).toBe('failed'); // first attempt failed; retries are scheduled
    expect(h.store.listDeliveries('owner')[0]).toMatchObject({ status: 'pending', attempts: 1, error: 'HTTP 500' });
    h.advance(1_000);
    await flush();
    expect(h.store.listDeliveries('owner')[0]).toMatchObject({ status: 'pending', attempts: 2 });
    h.advance(5_000);
    await flush();
    // Third and final attempt succeeds.
    expect(h.store.listDeliveries('owner')[0]).toMatchObject({ status: 'sent', attempts: 3 });
    expect(h.sent).toHaveLength(1);

    h.failures.remaining = 99;
    h.advance(60_000);
    await h.service.send('owner', 'noise', { eventId: 'retry-2' });
    h.advance(1_000);
    await flush();
    h.advance(5_000);
    await flush();
    h.advance(60_000);
    await flush();
    expect(h.store.listDeliveries('owner')[0]).toMatchObject({ status: 'failed', attempts: 3 });
    // The webhook id is a credential and must never reach the logs.
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret-hook-id');
    error.mockRestore();
  });

  it('reports an unconfigured webhook instead of silently dropping notifications', async () => {
    const h = harness({ webhook: undefined });
    expect(h.service.webhookConfigured).toBe(false);
    const outcome = await h.service.send('owner', 'bark', { eventId: 'x' });
    expect(outcome).toMatchObject({ status: 'suppressed', reason: 'webhook-not-configured' });
    expect(h.store.listDeliveries('owner')[0]?.reason).toBe('webhook-not-configured');
  });

  it('sends test notifications through the same path without consuming cooldowns', async () => {
    const h = harness();
    await h.service.send('owner', 'bark', { test: true });
    await h.service.send('owner', 'bark', { test: true });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ test: true, title: 'DoggoCam test notification' });
    expect((await h.service.send('owner', 'bark', { eventId: 'real' })).status).toBe('sent');
  });
});

describe('episode notification policy', () => {
  function notifier() {
    const h = harness();
    const pending: Array<() => void> = [];
    let clock = 0;
    const events = new EventNotifier(h.service, h.store, {
      classifyWindowMs: 8_000,
      now: () => clock,
      schedule: (run) => {
        pending.push(run);
        return () => {};
      },
    });
    const event = { eventId: 'ev', deviceId: 'device-1', sessionId: 's1', occurredAt: '2026-01-01T17:42:00.000Z' };
    return { h, events, event, pending, setClock: (ms: number) => (clock = ms) };
  }

  it('announces barking immediately and never adds a duplicate noise alert', async () => {
    const { h, events, event, pending, setClock } = notifier();
    events.detection(event, 'noise', null);
    expect(h.sent).toHaveLength(0); // waiting out the classification window
    setClock(3_000);
    events.detection(event, 'bark', 0.7);
    await flush();
    pending.forEach((run) => run());
    events.eventEnded('ev');
    await flush();
    expect(h.sent.map((p) => p.kind)).toEqual(['bark']);
    expect(h.sent[0]).toMatchObject({ eventId: 'ev', score: 0.7, classification: 'bark' });
  });

  it('sends the general noise alert once the window passes without a bark', async () => {
    const { h, events, event, pending, setClock } = notifier();
    events.detection(event, 'noise', null);
    setClock(8_000);
    pending.forEach((run) => run());
    await flush();
    expect(h.sent.map((p) => p.kind)).toEqual(['noise']);
    events.detection(event, 'noise', null);
    events.eventEnded('ev');
    await flush();
    expect(h.sent).toHaveLength(1);
  });

  it('keeps the recorded event even when notifications are throttled', async () => {
    const { h, events, event, setClock } = notifier();
    h.store.addEvent({ id: 'ev', sessionId: 's1', classification: 'bark', occurredAt: event.occurredAt, durationMs: null, confidence: 0.7 });
    h.store.setNotificationPreferences('owner', { bark: false });
    setClock(1_000);
    events.detection(event, 'bark', 0.7);
    await flush();
    expect(h.sent).toHaveLength(0);
    expect(h.store.queryActivity('owner')).toHaveLength(1);
  });
});

describe('background delivery without any viewer', () => {
  it('turns server-analysed audio into a webhook notification with a deep link', async () => {
    const h = harness();
    const events = new EventNotifier(h.service, h.store, { classifyWindowMs: 0, now: () => h.clock.now });
    const pipeline = new MediaPipeline({
      classifyBark: async () => ({ isBark: true, score: 0.8 }),
      onEvent: (event) => {
        h.store.addEvent({
          id: event.id,
          sessionId: 's1',
          classification: event.classification,
          occurredAt: new Date(event.occurredAt).toISOString(),
          durationMs: null,
          confidence: event.score,
        });
      },
      onMarker: (marker) =>
        events.detection(
          { eventId: marker.eventId, deviceId: 'device-1', sessionId: 's1', occurredAt: new Date(marker.at).toISOString() },
          marker.kind,
          marker.score,
        ),
    });
    await pipeline.ingestAudio(new Float32Array(16_000), h.clock.now);
    await flush();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ kind: 'bark', deviceId: 'device-1' });
    expect(String(h.sent[0]?.url)).toMatch(/^https:\/\/192\.168\.0\.179\/activity\?event=/);
    expect(h.store.queryActivity('owner')).toHaveLength(1);
  });
});

describe('camera presence', () => {
  it('ignores short outages, announces long ones once, and announces the return', async () => {
    const h = harness();
    const pending: Array<{ run: () => void; cancelled: boolean }> = [];
    const presence = new CameraPresence(h.service, h.store, {
      debounceMs: 30_000,
      schedule: (run) => {
        const entry = { run, cancelled: false };
        pending.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    });
    // Page reload: offline then online again inside the grace period.
    presence.offline('device-1', 's1', false);
    presence.online('device-1', 's1');
    pending.filter((entry) => !entry.cancelled).forEach((entry) => entry.run());
    await flush();
    expect(h.sent).toHaveLength(0);

    presence.offline('device-1', 's1', false);
    presence.offline('device-1', 's1', false);
    pending.filter((entry) => !entry.cancelled).forEach((entry) => entry.run());
    await flush();
    expect(h.sent.map((p) => p.kind)).toEqual(['disconnect']);
    h.advance(60_000);
    presence.online('device-1', 's1');
    await flush();
    expect(h.sent.map((p) => p.kind)).toEqual(['disconnect', 'reconnect']);
    expect(defaultNotificationPreferences().cooldownsSec.reconnect).toBe(30);
  });
});
