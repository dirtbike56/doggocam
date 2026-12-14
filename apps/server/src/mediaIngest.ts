import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DEFAULT_MOTION_OPTIONS, MotionDetector } from '@babymon/detection';
import {
  MediaPipeline,
  activityDurationMs,
  type PipelineEvent,
  type PipelineSettings,
  type RecordingWindow,
} from './mediaPipeline.js';
import { finalizeRecordingFile, recordingUploadLimit } from './recordings.js';
import { barkThresholdFor, classifyWithYamnet } from './yamnet.js';
import { CameraPresence, EventNotifier } from './eventNotifier.js';
import type { NotificationService } from './notifications.js';
import type { Sensitivity, SessionStore } from './sessionStore.js';

export interface Segment {
  filename: string;
  startAt: number;
  endAt: number;
}

/** Completed buffer segments that overlap the event's pre-roll, activity and post-roll window. */
export function selectSegments(
  segments: readonly Segment[],
  window: Pick<RecordingWindow, 'startedAt' | 'endedAt'>,
): Segment[] {
  return segments
    .filter((segment) => segment.endAt > window.startedAt && segment.startAt < window.endedAt)
    .sort((a, b) => a.startAt - b.startAt);
}

interface Worker {
  deviceId: string;
  ownerUserId: string;
  sessionId: string;
  process: ChildProcess | null;
  stopped: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  generation: number;
  startedAt: number;
  segments: Segment[];
  lastAudioAt: number;
  offlineNotified: boolean;
  activeWindow: RecordingWindow | null;
  pipeline: MediaPipeline;
  audioTail: Buffer;
  pendingAudio: { samples: Float32Array; capturedAt: number } | null;
  audioBusy: boolean;
  restarts: number;
  healthTimer: ReturnType<typeof setInterval> | null;
  motionProcess: ChildProcess | null;
  motionDetector: { detector: MotionDetector; sensitivity: Sensitivity } | null;
  motionBuffer: Buffer;
  motionSpawnedAt: number;
  lastClassifierErrorLogAt: number;
}

const PRE_EVENT_MS = 15_000;
const POST_EVENT_MS = 30_000;
const AUDIO_FRAME_SAMPLES = 16_000;
const AUDIO_FRAME_BYTES = AUDIO_FRAME_SAMPLES * 4;
/** Segments are 2 s long; wait for the one holding the post-event tail to be listed. */
const FLUSH_GRACE_MS = 3_000;
const OFFLINE_AFTER_MS = 30_000;
const MOTION_GRID_W = 64;
const MOTION_GRID_H = 48;
const MOTION_FRAME_BYTES = MOTION_GRID_W * MOTION_GRID_H;
const NOISE_SIGMAS: Record<Sensitivity, number> = { low: 4, medium: 3, high: 2.25 };
const MOTION_AREA: Record<Sensitivity, number> = { low: 0.05, medium: 0.02, high: 0.008 };

export class MediaIngestManager {
  private readonly workers = new Map<string, Worker>();
  private readonly ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
  private readonly bufferDirectory =
    process.env.MEDIA_BUFFER_DIR ?? path.join(process.env.RECORDINGS_DIR ?? './data/recordings', '.buffer');

  readonly notifier: EventNotifier;
  readonly presence: CameraPresence;

  constructor(
    private readonly sessions: SessionStore,
    private readonly notifications: NotificationService,
    private readonly recordingsDirectory: string,
  ) {
    mkdirSync(this.bufferDirectory, { recursive: true });
    this.notifier = new EventNotifier(notifications, sessions);
    this.presence = new CameraPresence(notifications, sessions);
  }

  hasWorker(deviceId: string): boolean {
    return this.workers.has(deviceId);
  }

  isEventActive(eventId: string): boolean {
    for (const worker of this.workers.values()) {
      if (worker.pipeline.activeEventId === eventId) return true;
    }
    return false;
  }

  private pipelineSettings(deviceId: string): PipelineSettings {
    const settings = this.sessions.getDeviceSettings(deviceId);
    return {
      noise: { enabled: settings.noise.enabled, sigmas: NOISE_SIGMAS[settings.noise.sensitivity] },
      bark: { enabled: settings.bark.enabled, threshold: barkThresholdFor(settings.bark.sensitivity) },
    };
  }

  get activeCount(): number {
    return this.workers.size;
  }

  /** The camera re-hosted (new signaling session): keep attributing events to the live session. */
  setSession(deviceId: string, sessionId: string): void {
    const worker = this.workers.get(deviceId);
    if (worker) worker.sessionId = sessionId;
  }

  start(deviceId: string, ownerUserId: string, sessionId: string): void {
    const existing = this.workers.get(deviceId);
    if (existing) {
      existing.sessionId = sessionId;
      return;
    }
    const worker: Worker = {
      deviceId,
      ownerUserId,
      sessionId,
      process: null,
      stopped: false,
      retryTimer: null,
      pollTimer: null,
      generation: 0,
      startedAt: 0,
      segments: [],
      lastAudioAt: Date.now(),
      offlineNotified: false,
      activeWindow: null,
      audioTail: Buffer.alloc(0),
      pendingAudio: null,
      audioBusy: false,
      restarts: 0,
      healthTimer: null,
      motionProcess: null,
      motionDetector: null,
      motionBuffer: Buffer.alloc(0),
      motionSpawnedAt: 0,
      lastClassifierErrorLogAt: 0,
      pipeline: null as unknown as MediaPipeline,
    };
    worker.pipeline = new MediaPipeline({
      preEventMs: PRE_EVENT_MS,
      postEventMs: POST_EVENT_MS,
      settings: () => this.pipelineSettings(worker.deviceId),
      classifyBark: async (samples, threshold) => {
        const result = await classifyWithYamnet(samples, threshold);
        return { isBark: result.isBark, score: result.score };
      },
      onEvent: (event) => this.recordEvent(worker, event),
      onMarker: (marker) => {
        const occurredAt = new Date(marker.at).toISOString();
        this.sessions.addMarker(marker.eventId, occurredAt, marker.kind, marker.score);
        this.notifier.detection(
          { eventId: marker.eventId, deviceId: worker.deviceId, sessionId: worker.sessionId, occurredAt },
          marker.kind,
          marker.score,
        );
      },
      onEscalate: (window) => {
        this.sessions.setEventClassification(window.eventId, window.classification, window.score || null);
        worker.activeWindow = { ...window };
      },
      onActivity: (window) => {
        worker.activeWindow = { ...window };
      },
      onRecording: (window) => this.finalizeEvent(worker, window),
      onClassifierError: (error) => {
        // The model failing must be visible, but not once per audio frame.
        if (Date.now() - worker.lastClassifierErrorLogAt > 60_000) {
          worker.lastClassifierErrorLogAt = Date.now();
          console.error(
            'Bark model inference failed; noise detection continues without bark classification:',
            error instanceof Error ? error.message : 'unknown error',
          );
        }
      },
    });
    this.workers.set(deviceId, worker);
    worker.healthTimer = setInterval(() => this.checkHealth(worker), 1000);
    this.spawnWorker(worker);
  }

  stop(deviceId: string): void {
    const worker = this.workers.get(deviceId);
    if (!worker) return;
    worker.stopped = true;
    if (worker.retryTimer) clearTimeout(worker.retryTimer);
    if (worker.pollTimer) clearInterval(worker.pollTimer);
    if (worker.healthTimer) clearInterval(worker.healthTimer);
    worker.process?.kill('SIGTERM');
    worker.motionProcess?.kill('SIGTERM');
    this.workers.delete(deviceId);
  }

  stopAll(): void {
    for (const deviceId of this.workers.keys()) this.stop(deviceId);
  }

  private spawnWorker(worker: Worker): void {
    if (worker.stopped) return;
    const generation = worker.generation++;
    const directory = path.join(this.bufferDirectory, worker.deviceId, String(generation));
    mkdirSync(directory, { recursive: true });
    const listFile = path.join(directory, 'segments.csv');
    worker.startedAt = Date.now();
    const sourceUrl = `rtsp://${process.env.MEDIA_SERVER_HOST ?? 'mediamtx'}:8554/doggocam-${worker.deviceId}`;
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-rtsp_transport',
      'tcp',
      '-timeout', // FFmpeg 7's RTSP demuxer rejects -rw_timeout
      '5000000',
      '-i',
      sourceUrl,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c',
      'copy',
      '-f',
      'segment',
      '-segment_time',
      '2',
      '-segment_format',
      'matroska',
      '-reset_timestamps',
      '1',
      '-segment_list',
      listFile,
      '-segment_list_type',
      'csv',
      '-segment_list_size',
      '30',
      path.join(directory, 'segment-%06d.mkv'),
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_f32le',
      '-f',
      'f32le',
      'pipe:1',
    ];
    const child = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    worker.process = child;
    child.stdout?.on('data', (chunk: Buffer) => this.consumeAudio(worker, chunk));
    worker.pollTimer = setInterval(() => this.updateSegments(worker, listFile), 1000);
    child.once('error', () => this.scheduleRestart(worker));
    child.once('close', () => {
      if (worker.process === child) worker.process = null;
      this.scheduleRestart(worker);
    });
  }

  private consumeAudio(worker: Worker, chunk: Buffer): void {
    worker.lastAudioAt = Date.now();
    if (worker.offlineNotified) {
      worker.offlineNotified = false;
      this.presence.online(worker.deviceId, worker.sessionId);
    }
    worker.audioTail = Buffer.concat([worker.audioTail, chunk]);
    while (worker.audioTail.byteLength >= AUDIO_FRAME_BYTES) {
      const frame = worker.audioTail.subarray(0, AUDIO_FRAME_BYTES);
      worker.audioTail = worker.audioTail.subarray(AUDIO_FRAME_BYTES);
      const samples = new Float32Array(AUDIO_FRAME_SAMPLES);
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = frame.readFloatLE(index * 4);
      }
      const capturedAt = Date.now();
      worker.pendingAudio = { samples, capturedAt };
      if (!worker.audioBusy) void this.drainAudio(worker);
    }
  }

  private async drainAudio(worker: Worker): Promise<void> {
    worker.audioBusy = true;
    try {
      while (worker.pendingAudio && !worker.stopped) {
        const frame = worker.pendingAudio;
        worker.pendingAudio = null;
        try {
          await worker.pipeline.ingestAudio(frame.samples, frame.capturedAt);
          await worker.pipeline.flush(Date.now() - FLUSH_GRACE_MS);
        } catch (error) {
          console.error(
            'Server audio analysis failed; monitoring will retry with the next frame:',
            error instanceof Error ? error.message : 'unknown error',
          );
        }
      }
    } finally {
      worker.audioBusy = false;
      if (worker.pendingAudio && !worker.stopped) void this.drainAudio(worker);
    }
  }

  private updateSegments(worker: Worker, listFile: string): void {
    let rows: string[];
    try {
      rows = readFileSync(listFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    } catch {
      return;
    }
    for (const row of rows) {
      const [filename, startText, endText] = row.split(',');
      const startSeconds = Number(startText);
      const endSeconds = Number(endText);
      if (!filename || !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) continue;
      const fullPath = path.resolve(path.dirname(listFile), filename.replace(/^"|"$/g, ''));
      if (worker.segments.some((segment) => segment.filename === fullPath)) continue;
      worker.segments.push({
        filename: fullPath,
        startAt: worker.startedAt + startSeconds * 1000,
        endAt: worker.startedAt + endSeconds * 1000,
      });
    }
    worker.segments.sort((a, b) => a.startAt - b.startAt);
    const cutoff = Date.now() - PRE_EVENT_MS - 5_000;
    const retained: Segment[] = [];
    for (const segment of worker.segments) {
      const pinned =
        worker.activeWindow !== null &&
        segment.endAt >= worker.activeWindow.startedAt &&
        segment.startAt <= worker.activeWindow.endedAt;
      if (segment.endAt < cutoff && !pinned) {
        rmSync(segment.filename, { force: true });
      } else {
        retained.push(segment);
      }
    }
    worker.segments = retained;
  }

  /** Runs independently of FFmpeg so a dead ingest still flushes events and reports offline. */
  private checkHealth(worker: Worker): void {
    if (worker.stopped) return;
    if (Date.now() - worker.lastAudioAt > OFFLINE_AFTER_MS && !worker.offlineNotified) {
      worker.offlineNotified = true;
      this.presence.offline(worker.deviceId, worker.sessionId);
    }
    void worker.pipeline.flush(Date.now() - FLUSH_GRACE_MS).catch(() => {
      console.error('Event finalization failed unexpectedly.');
    });
    this.ensureMotion(worker);
  }

  /** Motion decoding is a separate low-rate FFmpeg so toggling it never interrupts recording. */
  private ensureMotion(worker: Worker): void {
    const wanted = this.sessions.getDeviceSettings(worker.deviceId).motion;
    if (!wanted.enabled) {
      if (worker.motionProcess) worker.motionProcess.kill('SIGTERM');
      worker.motionDetector = null;
      return;
    }
    if (worker.motionProcess || Date.now() - worker.motionSpawnedAt < 5_000) return;
    if (Date.now() - worker.lastAudioAt > OFFLINE_AFTER_MS) return;
    worker.motionSpawnedAt = Date.now();
    worker.motionBuffer = Buffer.alloc(0);
    worker.motionDetector = null;
    const sourceUrl = `rtsp://${process.env.MEDIA_SERVER_HOST ?? 'mediamtx'}:8554/doggocam-${worker.deviceId}`;
    const child = spawn(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-rtsp_transport',
        'tcp',
        '-timeout',
        '5000000',
        '-i',
        sourceUrl,
        '-an',
        '-vf',
        `fps=2,scale=${MOTION_GRID_W}:${MOTION_GRID_H},format=gray`,
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    worker.motionProcess = child;
    child.stdout?.on('data', (chunk: Buffer) => this.consumeMotion(worker, chunk));
    child.once('error', () => {
      if (worker.motionProcess === child) worker.motionProcess = null;
    });
    child.once('close', () => {
      if (worker.motionProcess === child) worker.motionProcess = null;
    });
  }

  private consumeMotion(worker: Worker, chunk: Buffer): void {
    worker.motionBuffer = Buffer.concat([worker.motionBuffer, chunk]);
    while (worker.motionBuffer.byteLength >= MOTION_FRAME_BYTES) {
      const frame = worker.motionBuffer.subarray(0, MOTION_FRAME_BYTES);
      worker.motionBuffer = worker.motionBuffer.subarray(MOTION_FRAME_BYTES);
      const sensitivity = this.sessions.getDeviceSettings(worker.deviceId).motion.sensitivity;
      if (!worker.motionDetector || worker.motionDetector.sensitivity !== sensitivity) {
        worker.motionDetector = {
          sensitivity,
          detector: new MotionDetector({
            ...DEFAULT_MOTION_OPTIONS,
            areaThreshold: MOTION_AREA[sensitivity],
            width: MOTION_GRID_W,
          }),
        };
      }
      if (worker.motionDetector.detector.frame(new Uint8Array(frame))) {
        void worker.pipeline.ingestMotion(Date.now()).catch(() => {
          console.error('Motion event could not be recorded.');
        });
      }
    }
  }

  private recordEvent(worker: Worker, event: PipelineEvent): void {
    worker.activeWindow = {
      eventId: event.id,
      classification: event.classification,
      startedAt: event.occurredAt - PRE_EVENT_MS,
      endedAt: event.occurredAt + POST_EVENT_MS,
      activityStartedAt: event.occurredAt,
      lastActivityAt: event.occurredAt,
      score: event.score,
    };
    // Persist first: notification rate limits and delivery failures never affect the record.
    this.sessions.addEvent(
      {
        id: event.id,
        sessionId: worker.sessionId,
        classification: event.classification,
        occurredAt: new Date(event.occurredAt).toISOString(),
        durationMs: null,
        confidence: event.score || null,
      },
      event.classification === 'motion' ? 'frame-difference' : 'yamnet-onnx',
    );
  }

  private async finalizeEvent(worker: Worker, window: RecordingWindow): Promise<void> {
    this.sessions.setEventDuration(window.eventId, activityDurationMs(window));
    this.sessions.setEventClassification(window.eventId, window.classification, window.score || null);
    this.notifier.eventEnded(window.eventId);
    const segments = selectSegments(worker.segments, window);
    if (segments.length === 0) {
      worker.activeWindow = null;
      this.recordingFailed(worker, window, 'No media was buffered for this event.');
      return;
    }
    const concatFile = path.join(this.bufferDirectory, `${window.eventId}.txt`);
    const temporaryClip = path.join(this.recordingsDirectory, `${window.eventId}.tmp.mp4`);
    const finalSegments = [...segments].sort((a, b) => a.startAt - b.startAt);
    writeFileSync(
      concatFile,
      finalSegments.map((segment) => `file '${segment.filename.replace(/'/g, "'\\''")}'`).join('\n'),
      { mode: 0o600 },
    );
    mkdirSync(this.recordingsDirectory, { recursive: true });
    try {
      await this.runFfmpeg([
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatFile,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-max_muxing_queue_size',
        '1024',
        '-movflags',
        '+faststart',
        '-fs',
        String(recordingUploadLimit()),
        '-y',
        temporaryClip,
      ]);
      if (statSync(temporaryClip).size >= recordingUploadLimit()) {
        throw new Error('recording exceeded the configured size limit');
      }
      finalizeRecordingFile(this.recordingsDirectory, window.eventId, temporaryClip, 'mp4');
      this.sessions.setRecordingStatus(window.eventId, 'ready');
      const thumbnailPath = path.join(this.recordingsDirectory, `${window.eventId}.jpg`);
      await this.runFfmpeg([
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        '1',
        '-i',
        path.join(this.recordingsDirectory, `${window.eventId}.mp4`),
        '-frames:v',
        '1',
        '-vf',
        'scale=320:-1',
        '-y',
        thumbnailPath,
      ]).catch(() => {
        // A missing thumbnail does not invalidate the clip.
      });
    } catch (error) {
      rmSync(temporaryClip, { force: true });
      this.recordingFailed(
        worker,
        window,
        error instanceof Error && error.message.includes('size limit')
          ? 'The clip exceeded the configured size limit.'
          : 'The clip could not be assembled.',
      );
    } finally {
      rmSync(concatFile, { force: true });
      worker.activeWindow = null;
      this.updateSegmentsAfterRecording(worker, finalSegments);
    }
  }

  private recordingFailed(worker: Worker, window: RecordingWindow, reason: string): void {
    this.sessions.setRecordingStatus(window.eventId, 'failed', reason);
    console.error(`Recording failed for an event: ${reason}`);
    void this.notifications.sendMany(this.sessions.deviceRecipients(worker.deviceId), 'recordingFailure', {
      eventId: window.eventId,
      deviceId: worker.deviceId,
      sessionId: worker.sessionId,
      occurredAt: new Date(window.activityStartedAt).toISOString(),
      reason,
    });
  }

  private updateSegmentsAfterRecording(worker: Worker, segments: Segment[]): void {
    const remove = new Set(segments.map((segment) => segment.filename));
    worker.segments = worker.segments.filter((segment) => !remove.has(segment.filename));
    for (const segment of segments) rmSync(segment.filename, { force: true });
  }

  private runFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'ignore'] });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg failed'))));
    });
  }

  private scheduleRestart(worker: Worker): void {
    if (worker.stopped || worker.retryTimer) return;
    if (worker.pollTimer) clearInterval(worker.pollTimer);
    worker.pollTimer = null;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(worker.restarts, 5));
    worker.restarts += 1;
    worker.retryTimer = setTimeout(() => {
      worker.retryTimer = null;
      this.spawnWorker(worker);
    }, delay);
  }
}
