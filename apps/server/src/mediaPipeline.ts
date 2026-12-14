import { randomUUID } from 'node:crypto';
import {
  AdaptiveThreshold,
  DEFAULT_BARK_OPTIONS,
  DEFAULT_NOISE_OPTIONS,
  classifyBark,
  type BarkClassifierOptions,
} from '@babymon/detection';

export type DetectionKind = 'noise' | 'bark' | 'motion';

export interface BarkResult {
  isBark: boolean;
  score: number;
}

export interface RecordingWindow {
  eventId: string;
  classification: DetectionKind;
  startedAt: number;
  endedAt: number;
  /** First and last detection time (the clip adds pre/post-event context around these). */
  activityStartedAt: number;
  lastActivityAt: number;
  /** Strongest raw bark-model score seen during the event (not a probability). */
  score: number;
}

export interface PipelineEvent {
  id: string;
  classification: DetectionKind;
  occurredAt: number;
  score: number;
}

export interface PipelineSettings {
  noise: { enabled: boolean; sigmas: number };
  bark: { enabled: boolean; threshold: number | undefined };
}

export interface DetectionMarker {
  eventId: string;
  kind: DetectionKind;
  at: number;
  score: number | null;
}

export interface MediaPipelineOptions {
  preEventMs?: number;
  postEventMs?: number;
  bark?: BarkClassifierOptions;
  classifyBark?: (samples: Float32Array, threshold?: number) => Promise<BarkResult>;
  settings?: () => PipelineSettings;
  onEvent?: (event: PipelineEvent) => void | Promise<void>;
  /** A stronger category was detected inside an already-open event (noise -> bark). */
  onEscalate?: (window: RecordingWindow) => void | Promise<void>;
  /** Individual, time-coalesced detections that make up an event. */
  onMarker?: (marker: DetectionMarker) => void | Promise<void>;
  onActivity?: (window: RecordingWindow) => void | Promise<void>;
  onRecording?: (window: RecordingWindow) => void | Promise<void>;
  onClassifierError?: (error: unknown) => void;
}

const PRECEDENCE: Record<DetectionKind, number> = { motion: 1, noise: 2, bark: 3 };
const MARKER_SPACING_MS = 5_000;
const FRAME_MS = 1_000;
const DEFAULT_SETTINGS: PipelineSettings = {
  noise: { enabled: true, sigmas: DEFAULT_NOISE_OPTIONS.sigmas },
  bark: { enabled: true, threshold: undefined },
};

/**
 * Analyzes decoded server-side audio (and motion pulses) and emits event and
 * recording time windows. Overlapping activity is merged into one event whose
 * classification escalates (motion < noise < bark) while every individual
 * detection is preserved as a marker. The media adapter owns the encoded
 * packet ring and performs stream-copy remuxing for the requested windows.
 */
export class MediaPipeline {
  private readonly preEventMs: number;
  private readonly postEventMs: number;
  private readonly noiseDetector: AdaptiveThreshold;
  private readonly classifyBark: NonNullable<MediaPipelineOptions['classifyBark']>;
  private readonly options: MediaPipelineOptions;
  private event: RecordingWindow | null = null;
  private eventEndsAt = 0;
  private readonly lastMarkerAt = new Map<DetectionKind, number>();

  constructor(options: MediaPipelineOptions = {}) {
    this.options = options;
    this.preEventMs = options.preEventMs ?? 15_000;
    this.postEventMs = options.postEventMs ?? 30_000;
    this.noiseDetector = new AdaptiveThreshold(DEFAULT_NOISE_OPTIONS);
    this.classifyBark =
      options.classifyBark ??
      (async (samples) => {
        const result = classifyBark(samples, options.bark ?? DEFAULT_BARK_OPTIONS);
        return { isBark: result.isBark, score: result.confidence };
      });
  }

  get activeEventId(): string | null {
    return this.event?.eventId ?? null;
  }

  async ingestAudio(samples: Float32Array, capturedAt: number): Promise<PipelineEvent | null> {
    if (samples.length === 0) return null;
    const settings = this.options.settings?.() ?? DEFAULT_SETTINGS;
    this.noiseDetector.setSigmas(settings.noise.sigmas);

    // The detector always learns the ambient level, even while disabled.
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

    let bark: BarkResult = { isBark: false, score: 0 };
    if (settings.bark.enabled) {
      try {
        bark = await this.classifyBark(samples, settings.bark.threshold);
      } catch (error) {
        // Inference failure must not also silence general noise detection.
        this.options.onClassifierError?.(error);
      }
    }

    let created: PipelineEvent | null = null;
    if (bark.isBark) {
      created = (await this.activity('bark', capturedAt, bark.score)) ?? created;
    } else if (noise && settings.noise.enabled) {
      created = (await this.activity('noise', capturedAt, 0)) ?? created;
    }
    return created;
  }

  /** A visual-motion pulse from the server-side motion detector. */
  async ingestMotion(capturedAt: number): Promise<PipelineEvent | null> {
    return this.activity('motion', capturedAt, 0);
  }

  private async activity(
    kind: DetectionKind,
    capturedAt: number,
    score: number,
  ): Promise<PipelineEvent | null> {
    const current = this.event;
    if (current) {
      this.eventEndsAt = Math.max(this.eventEndsAt, capturedAt + this.postEventMs);
      current.endedAt = this.eventEndsAt;
      current.lastActivityAt = Math.max(current.lastActivityAt, capturedAt);
      current.score = Math.max(current.score, kind === 'bark' ? score : 0);
      await this.mark(current.eventId, kind, capturedAt, kind === 'bark' ? score : null);
      if (PRECEDENCE[kind] > PRECEDENCE[current.classification]) {
        current.classification = kind;
        await this.options.onEscalate?.({ ...current });
      }
      await this.options.onActivity?.({ ...current });
      return null;
    }

    const event: RecordingWindow = {
      eventId: randomUUID(),
      classification: kind,
      startedAt: capturedAt - this.preEventMs,
      endedAt: capturedAt + this.postEventMs,
      activityStartedAt: capturedAt,
      lastActivityAt: capturedAt,
      score: kind === 'bark' ? score : 0,
    };
    this.event = event;
    this.eventEndsAt = event.endedAt;
    this.lastMarkerAt.clear();
    const result: PipelineEvent = {
      id: event.eventId,
      classification: kind,
      occurredAt: capturedAt,
      score: event.score,
    };
    await this.options.onEvent?.(result);
    await this.mark(event.eventId, kind, capturedAt, kind === 'bark' ? score : null);
    return result;
  }

  private async mark(
    eventId: string,
    kind: DetectionKind,
    at: number,
    score: number | null,
  ): Promise<void> {
    const last = this.lastMarkerAt.get(kind);
    if (last !== undefined && at - last < MARKER_SPACING_MS) return;
    this.lastMarkerAt.set(kind, at);
    await this.options.onMarker?.({ eventId, kind, at, score });
  }

  async flush(now: number): Promise<void> {
    if (!this.event || now < this.eventEndsAt) return;
    const recording = { ...this.event, endedAt: this.eventEndsAt };
    this.event = null;
    this.eventEndsAt = 0;
    await this.options.onRecording?.(recording);
  }
}

/** Duration of the detected activity itself, excluding pre/post-event context. */
export function activityDurationMs(window: RecordingWindow): number {
  return Math.max(FRAME_MS, window.lastActivityAt - window.activityStartedAt + FRAME_MS);
}
