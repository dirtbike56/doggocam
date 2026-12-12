import { describe, expect, it } from 'vitest';
import { MediaPipeline, type RecordingWindow } from '../src/mediaPipeline.js';

describe('MediaPipeline', () => {
  it('produces an independent recording window without viewers', async () => {
    const events: string[] = [];
    const recordings: RecordingWindow[] = [];
    const pipeline = new MediaPipeline({
      classifyBark: async () => ({ isBark: true, score: 0.83 }),
      onEvent: (event) => {
        events.push(event.id);
      },
      onRecording: (recording) => {
        recordings.push(recording);
      },
    });
    await pipeline.ingestAudio(new Float32Array(16_000), 20_000);
    await pipeline.flush(50_001);
    expect(events).toHaveLength(1);
    expect(recordings[0]).toMatchObject({
      eventId: events[0],
      classification: 'bark',
      startedAt: 5_000,
      endedAt: 50_000,
    });
  });

  it('merges activity and extends the post-event window', async () => {
    let eventCount = 0;
    const recordings: RecordingWindow[] = [];
    const pipeline = new MediaPipeline({
      classifyBark: async () => ({ isBark: true, score: 0.8 }),
      onEvent: () => {
        eventCount += 1;
      },
      onRecording: (recording) => {
        recordings.push(recording);
      },
    });
    await pipeline.ingestAudio(new Float32Array(16_000), 20_000);
    await pipeline.ingestAudio(new Float32Array(16_000), 45_000);
    await pipeline.flush(60_000);
    await pipeline.flush(75_001);
    expect(eventCount).toBe(1);
    expect(recordings[0]?.endedAt).toBe(75_000);
  });
});
