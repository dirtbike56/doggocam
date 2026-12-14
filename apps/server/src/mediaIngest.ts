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
import { MediaPipeline, type PipelineEvent, type RecordingWindow } from './mediaPipeline.js';
import { finalizeRecordingFile, recordingUploadLimit } from './recordings.js';
import { classifyWithYamnet } from './yamnet.js';
import type { NotificationService } from './notifications.js';
import type { SessionStore } from './sessionStore.js';

interface Segment {
  filename: string;
  startAt: number;
  endAt: number;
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
}

const PRE_EVENT_MS = 15_000;
const POST_EVENT_MS = 30_000;
const AUDIO_FRAME_SAMPLES = 16_000;
const AUDIO_FRAME_BYTES = AUDIO_FRAME_SAMPLES * 4;
export class MediaIngestManager {
  private readonly workers = new Map<string, Worker>();
  private readonly ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
  private readonly bufferDirectory =
    process.env.MEDIA_BUFFER_DIR ?? path.join(process.env.RECORDINGS_DIR ?? './data/recordings', '.buffer');

  constructor(
    private readonly sessions: SessionStore,
    private readonly notifications: NotificationService,
    private readonly recordingsDirectory: string,
  ) {
    mkdirSync(this.bufferDirectory, { recursive: true });
  }

  get activeCount(): number {
    return this.workers.size;
  }

  start(deviceId: string, ownerUserId: string, sessionId: string): void {
    if (this.workers.has(deviceId)) return;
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
      pipeline: null as unknown as MediaPipeline,
    };
    worker.pipeline = new MediaPipeline({
      preEventMs: PRE_EVENT_MS,
      postEventMs: POST_EVENT_MS,
      classifyBark: async (samples) => {
        const result = await classifyWithYamnet(samples);
        return { isBark: result.isBark, score: result.score };
      },
      onEvent: (event) => this.recordEvent(worker, event),
      onActivity: (window) => {
        worker.activeWindow = { ...window };
      },
      onRecording: (window) => this.finalizeEvent(worker, window),
    });
    this.workers.set(deviceId, worker);
    this.spawnWorker(worker);
  }

  stop(deviceId: string): void {
    const worker = this.workers.get(deviceId);
    if (!worker) return;
    worker.stopped = true;
    if (worker.retryTimer) clearTimeout(worker.retryTimer);
    if (worker.pollTimer) clearInterval(worker.pollTimer);
    worker.process?.kill('SIGTERM');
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
    worker.offlineNotified = false;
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
          await worker.pipeline.flush(Date.now());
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
    if (Date.now() - worker.lastAudioAt > 30_000 && !worker.offlineNotified) {
      worker.offlineNotified = true;
      void this.notifications.sendMany(
        this.sessions.deviceRecipients(worker.deviceId),
        'disconnect',
        { deviceId: worker.deviceId, sessionId: worker.sessionId, occurredAt: new Date().toISOString() },
      );
    }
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

  private recordEvent(worker: Worker, event: PipelineEvent): void {
    worker.activeWindow = {
      eventId: event.id,
      classification: event.classification,
      startedAt: event.occurredAt - PRE_EVENT_MS,
      endedAt: event.occurredAt + POST_EVENT_MS,
    };
    this.sessions.addEvent({
      id: event.id,
      sessionId: worker.sessionId,
      classification: event.classification,
      occurredAt: new Date(event.occurredAt).toISOString(),
      durationMs: null,
      confidence: event.score,
    });
    const kind = event.classification;
    const payload = {
      eventId: event.id,
      deviceId: worker.deviceId,
      sessionId: worker.sessionId,
      occurredAt: new Date(event.occurredAt).toISOString(),
      score: event.score,
    };
    void this.notifications.sendMany(this.sessions.deviceRecipients(worker.deviceId), kind, payload);
  }

  private async finalizeEvent(worker: Worker, window: RecordingWindow): Promise<void> {
    const segments = worker.segments.filter(
      (segment) => segment.endAt > window.startedAt && segment.startAt < window.endedAt,
    );
    if (segments.length === 0) {
      worker.activeWindow = null;
      console.error('Recording window had no completed media segments.');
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
      this.sessions.setEventDuration(window.eventId, window.endedAt - window.startedAt);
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
      ]);
    } catch {
      rmSync(temporaryClip, { force: true });
      console.error('Recording remux failed; event metadata was retained without a clip.');
    } finally {
      rmSync(concatFile, { force: true });
      worker.activeWindow = null;
      this.updateSegmentsAfterRecording(worker, finalSegments);
    }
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
