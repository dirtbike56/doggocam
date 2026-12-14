import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MediaPipeline,
  activityDurationMs,
  type DetectionMarker,
  type PipelineSettings,
  type RecordingWindow,
} from '../src/mediaPipeline.js';
import { selectSegments } from '../src/mediaIngest.js';
import { SessionStore } from '../src/sessionStore.js';

const SECOND = new Float32Array(16_000);
const LOUD = new Float32Array(16_000).fill(0.6);

/** Quiet frames teach the adaptive threshold an ambient level before a sudden loud sound. */
async function learnAmbient(pipeline: MediaPipeline, until: number): Promise<void> {
  for (let at = 0; at < until; at += 1_000) await pipeline.ingestAudio(SECOND, at);
}

describe('event classification and merging', () => {
  it('records loud non-bark sound as noise and a model hit as barking', async () => {
    const noise: string[] = [];
    const noisePipeline = new MediaPipeline({
      classifyBark: async () => ({ isBark: false, score: 0.02 }),
      onEvent: (event) => {
        noise.push(event.classification);
      },
    });
    await learnAmbient(noisePipeline, 20_000);
    for (let at = 20_000; at < 24_000; at += 1_000) await noisePipeline.ingestAudio(LOUD, at);
    expect(noise).toEqual(['noise']);

    const bark: string[] = [];
    const barkPipeline = new MediaPipeline({
      classifyBark: async () => ({ isBark: true, score: 0.7 }),
      onEvent: (event) => {
        bark.push(event.classification);
      },
    });
    await barkPipeline.ingestAudio(SECOND, 1_000);
    expect(bark).toEqual(['bark']);
  });

  it('escalates a noise event to barking and keeps every individual detection', async () => {
    const markers: DetectionMarker[] = [];
    const escalations: string[] = [];
    const recordings: RecordingWindow[] = [];
    let barking = false;
    const pipeline = new MediaPipeline({
      classifyBark: async () => (barking ? { isBark: true, score: 0.66 } : { isBark: false, score: 0 }),
      onMarker: (marker) => {
        markers.push(marker);
      },
      onEscalate: (window) => {
        escalations.push(window.classification);
      },
      onRecording: (window) => {
        recordings.push(window);
      },
    });
    await learnAmbient(pipeline, 20_000);
    for (let at = 20_000; at < 23_000; at += 1_000) await pipeline.ingestAudio(LOUD, at);
    barking = true;
    await pipeline.ingestAudio(LOUD, 27_000);
    await pipeline.ingestAudio(LOUD, 28_000);
    await pipeline.flush(70_000);

    expect(escalations).toEqual(['bark']);
    expect(markers.map((marker) => marker.kind)).toEqual(['noise', 'bark']);
    expect(markers[1]?.score).toBeCloseTo(0.66);
    expect(recordings).toHaveLength(1);
    expect(recordings[0]).toMatchObject({
      classification: 'bark',
      activityStartedAt: 20_000,
      lastActivityAt: 28_000,
      startedAt: 5_000,
      endedAt: 58_000,
    });
    expect(activityDurationMs(recordings[0]!)).toBe(9_000);
  });

  it('keeps noise detection alive when bark inference throws, and reports the failure', async () => {
    const errors: unknown[] = [];
    const events: string[] = [];
    const pipeline = new MediaPipeline({
      classifyBark: async () => {
        throw new Error('model unavailable');
      },
      onClassifierError: (error) => errors.push(error),
      onEvent: (event) => {
        events.push(event.classification);
      },
    });
    await learnAmbient(pipeline, 20_000);
    for (let at = 20_000; at < 22_000; at += 1_000) await pipeline.ingestAudio(LOUD, at);
    expect(events).toEqual(['noise']);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('honors per-category enablement and starts motion events independently of audio', async () => {
    let settings: PipelineSettings = {
      noise: { enabled: true, sigmas: 3 },
      bark: { enabled: false, threshold: undefined },
    };
    const kinds: string[] = [];
    const pipeline = new MediaPipeline({
      settings: () => settings,
      classifyBark: async () => ({ isBark: true, score: 0.9 }),
      onEvent: (event) => {
        kinds.push(event.classification);
      },
    });
    await pipeline.ingestAudio(SECOND, 1_000);
    expect(kinds).toEqual([]); // bark detection is off

    await pipeline.ingestMotion(10_000);
    expect(kinds).toEqual(['motion']);

    settings = { ...settings, bark: { enabled: true, threshold: 0.3 } };
    await pipeline.ingestAudio(SECOND, 11_000); // escalates the open motion event
    await pipeline.flush(60_000);
    await pipeline.ingestAudio(SECOND, 70_000);
    expect(kinds).toEqual(['motion', 'bark']);
  });
});

describe('pre/post-event clip window', () => {
  it('selects only completed segments overlapping 15 s before to 30 s after the activity', () => {
    const segments = Array.from({ length: 40 }, (_, index) => ({
      filename: `segment-${index}.mkv`,
      startAt: 100_000 + index * 2_000,
      endAt: 102_000 + index * 2_000,
    }));
    // Activity at t=130 s: window is 115 s..160 s.
    const picked = selectSegments(segments, { startedAt: 115_000, endedAt: 160_000 });
    expect(picked[0]?.startAt).toBe(114_000);
    expect(picked.at(-1)?.endAt).toBe(160_000);
    expect(picked).toHaveLength(23);
    expect(selectSegments([], { startedAt: 0, endedAt: 1 })).toEqual([]);
  });
});

describe('event persistence and history', () => {
  function tempDatabase(): { filename: string; cleanup: () => void } {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-events-'));
    return { filename: path.join(directory, 'db.sqlite'), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  }

  it('persists events, markers, favorites and views across a restart without any viewer', () => {
    const { filename, cleanup } = tempDatabase();
    try {
      let store = new SessionStore(filename);
      store.createUser('owner', 'owner@example.test', 'hash', 'viewer');
      store.startSession('session-1', 'owner', '2026-01-01T00:00:00.000Z', 'device-1');
      store.addEvent(
        {
          id: 'event-1',
          sessionId: 'session-1',
          classification: 'noise',
          occurredAt: '2026-01-01T10:00:00.000Z',
          durationMs: null,
          confidence: null,
        },
        'yamnet-onnx',
      );
      store.addMarker('event-1', '2026-01-01T10:00:00.000Z', 'noise', null);
      store.addMarker('event-1', '2026-01-01T10:00:06.000Z', 'bark', 0.7);
      store.setEventClassification('event-1', 'bark', 0.7);
      store.setEventDuration('event-1', 9_000);
      store.setRecordingStatus('event-1', 'ready');
      store.setEventFavorite('event-1', true);
      store.close();

      store = new SessionStore(filename);
      const [event] = store.queryActivity('owner');
      expect(event).toMatchObject({
        id: 'event-1',
        classification: 'bark',
        durationMs: 9_000,
        confidence: 0.7,
        recordingStatus: 'ready',
        favorite: true,
        viewed: false,
        deviceId: 'device-1',
        markers: { noise: 1, bark: 1, motion: 0 },
      });
      expect(store.countUnviewed('owner')).toBe(1);
      store.markEventViewed('event-1', 'owner');
      expect(store.queryActivity('owner')[0]?.viewed).toBe(true);
      expect(store.countUnviewed('owner')).toBe(0);
      expect(store.favoriteEventIds().has('event-1')).toBe(true);
      store.close();
    } finally {
      cleanup();
    }
  });

  it('migrates a pre-revision database in place, keeping existing events', () => {
    const { filename, cleanup } = tempDatabase();
    try {
      const sqlite = process.getBuiltinModule('node:sqlite')!;
      const legacy = new sqlite.DatabaseSync(filename);
      legacy.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')));
        CREATE TABLE monitoring_sessions (id TEXT PRIMARY KEY, started_at TEXT NOT NULL, ended_at TEXT,
          owner_user_id TEXT, device_id TEXT);
        CREATE TABLE monitoring_events (id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES monitoring_sessions(id),
          classification TEXT NOT NULL CHECK (classification IN ('noise', 'bark', 'system')),
          occurred_at TEXT NOT NULL, duration_ms INTEGER, confidence REAL);
        CREATE TABLE notification_preferences (user_id TEXT PRIMARY KEY, noise INTEGER NOT NULL DEFAULT 1,
          bark INTEGER NOT NULL DEFAULT 1, disconnect INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE notification_cooldowns (user_id TEXT NOT NULL, kind TEXT NOT NULL
          CHECK (kind IN ('noise', 'bark', 'disconnect')), last_sent_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, kind));
        INSERT INTO users VALUES ('owner', 'o@example.test', 'hash', 'viewer');
        INSERT INTO monitoring_sessions VALUES ('s1', '2026-01-01T00:00:00.000Z', NULL, 'owner', 'device-1');
        INSERT INTO monitoring_events VALUES ('old-bark', 's1', 'bark', '2026-01-01T01:00:00.000Z', 45000, 0.83);
        INSERT INTO notification_preferences VALUES ('owner', 0, 1, 1);
      `);
      legacy.close();

      const store = new SessionStore(filename);
      expect(store.getEvent('old-bark')).toMatchObject({
        classification: 'bark',
        durationMs: 45_000,
        confidence: 0.83,
        recordingStatus: 'ready',
      });
      expect(store.getNotificationPreferences('owner')).toMatchObject({ noise: false, bark: true, motion: true });
      // The rebuilt constraints accept the new category and cooldown kinds.
      store.addEvent({
        id: 'new-motion',
        sessionId: 's1',
        classification: 'motion',
        occurredAt: '2026-01-01T02:00:00.000Z',
        durationMs: null,
        confidence: null,
      });
      expect(store.claimNotificationCooldown('owner', 'recordingFailure', 1_000, 30_000)).toBe(true);
      store.close();
      // Reopening an already-migrated database is a no-op.
      expect(new SessionStore(filename).queryActivity('owner')).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  it('scopes the activity feed to owned and shared devices and filters by type', () => {
    const store = new SessionStore(':memory:');
    store.createUser('owner', 'owner@example.test', 'hash', 'viewer');
    store.createUser('guest', 'guest@example.test', 'hash', 'viewer');
    store.createUser('other', 'other@example.test', 'hash', 'viewer');
    store.startSession('s1', 'owner', '2026-01-01T00:00:00.000Z', 'device-1');
    store.startSession('s2', 'other', '2026-01-01T00:00:00.000Z', 'device-2');
    store.createDeviceShare('device-1', 'owner', 'guest@example.test');
    for (const [id, sessionId, classification, at] of [
      ['a', 's1', 'bark', '2026-01-01T10:00:00.000Z'],
      ['b', 's1', 'motion', '2026-01-01T11:00:00.000Z'],
      ['c', 's2', 'noise', '2026-01-01T12:00:00.000Z'],
    ] as const) {
      store.addEvent({ id, sessionId, classification, occurredAt: at, durationMs: null, confidence: null });
    }
    expect(store.queryActivity('owner').map((event) => event.id)).toEqual(['b', 'a']);
    expect(store.queryActivity('guest').map((event) => event.id)).toEqual(['b', 'a']);
    expect(store.queryActivity('guest', { type: 'motion' }).map((event) => event.id)).toEqual(['b']);
    expect(store.queryActivity('other').map((event) => event.id)).toEqual(['c']);
    expect(store.queryActivity('owner', { all: true })).toHaveLength(3);
    expect(store.queryActivity('owner', { before: '2026-01-01T11:00:00.000Z' }).map((e) => e.id)).toEqual(['a']);
    store.close();
  });
});
