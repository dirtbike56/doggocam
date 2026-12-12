import { randomUUID } from 'node:crypto';
import {
  AdaptiveThreshold,
  DEFAULT_BARK_OPTIONS,
  DEFAULT_NOISE_OPTIONS,
  classifyBark,
  type BarkClassifierOptions,
} from '@babymon/detection';

export interface BarkResult {
  isBark: boolean;
  score: number;
}

export interface RecordingWindow {
  eventId: string;
  classification: 'noise' | 'bark';
  startedAt: number;
  endedAt: number;
}

export interface PipelineEvent {
  id: string;
  classification: 'noise' | 'bark';
  occurredAt: number;
  score: number;
}

export interface MediaPipelineOptions {
  preEventMs?: number;
  postEventMs?: number;
  bark?: BarkClassifierOptions;
  classifyBark?: (samples: Float32Array) => Promise<BarkResult>;
  onEvent?: (event: PipelineEvent) => void | Promise<void>;
  onActivity?: (window: RecordingWindow) => void | Promise<void>;
  onRecording?: (window: RecordingWindow) => void | Promise<void>;
}

/**
 * Analyzes decoded server-side audio and emits event/recording time windows.
 * The media adapter owns the encoded packet ring and performs stream-copy
 * remuxing for the requested windows.
 */
export class MediaPipeline {
  private readonly preEventMs: number;
  private readonly postEventMs: number;
  private readonly noiseDetector: AdaptiveThreshold;
  private readonly classifyBark: (samples: Float32Array) => Promise<BarkResult>;
  private readonly onEvent?: MediaPipelineOptions['onEvent'];
  private readonly onActivity?: MediaPipelineOptions['onActivity'];
  private readonly onRecording?: MediaPipelineOptions['onRecording'];
  private event: RecordingWindow | null = null;
  private eventEndsAt = 0;

  constructor(options: MediaPipelineOptions = {}) {
    this.preEventMs = options.preEventMs ?? 15_000;
    this.postEventMs = options.postEventMs ?? 30_000;
    this.noiseDetector = new AdaptiveThreshold(DEFAULT_NOISE_OPTIONS);
    this.classifyBark =
      options.classifyBark ??
      (async (samples) => {
        const result = classifyBark(samples, options.bark ?? DEFAULT_BARK_OPTIONS);
        return { isBark: result.isBark, score: result.confidence };
      });
    this.onEvent = options.onEvent;
    this.onActivity = options.onActivity;
    this.onRecording = options.onRecording;
  }

  async ingestAudio(samples: Float32Array, capturedAt: number): Promise<PipelineEvent | null> {
    if (samples.length === 0) return null;
    let noise = false;
    const detectorChunk = Math.max(1, Math.floor(samples.length / 10));
    for (let offset = 0; offset < samples.length; offset += detectorChunk) {
      const end = Math.min(samples.length, offset + detectorChunk);
      let energy = 0;
      for (let index = offset; index < end; index += 1) {
        const sample = samples[index] ?? 0;
        energy += sample * sample;
      }
      noise = this.noiseDetector.sample(Math.sqrt(energy / (end - offset))) || noise;
    }

    const bark = await this.classifyBark(samples);
    if (!noise && !bark.isBark) return null;

    if (this.event) {
      this.eventEndsAt = Math.max(this.eventEndsAt, capturedAt + this.postEventMs);
      this.event.endedAt = this.eventEndsAt;
      await this.onActivity?.({ ...this.event });
      return null;
    }

    const event: RecordingWindow = {
      eventId: randomUUID(),
      classification: bark.isBark ? 'bark' : 'noise',
      startedAt: capturedAt - this.preEventMs,
      endedAt: capturedAt + this.postEventMs,
    };
    this.event = event;
    this.eventEndsAt = event.endedAt;
    const result: PipelineEvent = {
      id: event.eventId,
      classification: event.classification,
      occurredAt: capturedAt,
      score: bark.isBark ? bark.score : 0,
    };
    await this.onEvent?.(result);
    return result;
  }

  async flush(now: number): Promise<void> {
    if (!this.event || now < this.eventEndsAt) return;
    const recording = { ...this.event, endedAt: this.eventEndsAt };
    this.event = null;
    this.eventEndsAt = 0;
    await this.onRecording?.(recording);
  }
}
