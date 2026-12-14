import {
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_MAX_RECORDING_BYTES = 512 * 1024 * 1024;
type CleanupSchedule = (
  callback: () => void,
  intervalMs: number,
) => ReturnType<typeof setInterval>;

export function recordingUploadLimit(): number {
  const limit = Number(process.env.RECORDING_MAX_BYTES ?? DEFAULT_MAX_RECORDING_BYTES);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('RECORDING_MAX_BYTES must be a positive safe integer');
  }
  return limit;
}

function assertEventId(eventId: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(eventId)) throw new Error('invalid event id');
}

export function recordingPath(directory: string, eventId: string): string {
  assertEventId(eventId);
  return path.join(directory, `${eventId}.webm`);
}

export function finalizedRecordingPath(
  directory: string,
  eventId: string,
  extension: 'mp4' | 'webm' = 'mp4',
): string {
  assertEventId(eventId);
  return path.join(directory, `${eventId}.${extension}`);
}

export function finalizeRecordingFile(
  directory: string,
  eventId: string,
  temporaryPath: string,
  extension: 'mp4' | 'webm',
): void {
  mkdirSync(directory, { recursive: true });
  renameSync(temporaryPath, finalizedRecordingPath(directory, eventId, extension));
}

export function saveRecording(directory: string, eventId: string, data: Uint8Array): number {
  if (data.byteLength === 0 || data.byteLength > recordingUploadLimit()) {
    throw new Error('recording exceeds configured upload limit');
  }
  mkdirSync(directory, { recursive: true });
  const destination = recordingPath(directory, eventId);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600 });
  renameSync(temporary, destination);
  return data.byteLength;
}

export function readRecording(
  directory: string,
  eventId: string,
): { data: Buffer; size: number } | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(eventId)) return null;
  const filename = recordingPath(directory, eventId);
  try {
    const data = readFileSync(filename);
    return { data, size: statSync(filename).size };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function recordingInfo(directory: string, eventId: string): {
  path: string;
  size: number;
  mimeType: string;
} | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(eventId)) return null;
  for (const extension of ['mp4', 'webm'] as const) {
    const filename = finalizedRecordingPath(directory, eventId, extension);
    try {
      return {
        path: filename,
        size: statSync(filename).size,
        mimeType: extension === 'mp4' ? 'video/mp4' : 'video/webm',
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}

export function recordingStream(filename: string, start?: number, end?: number) {
  return createReadStream(filename, start === undefined ? undefined : { start, end });
}

export function thumbnailPath(directory: string, eventId: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(eventId)) return null;
  const filename = path.join(directory, `${eventId}.jpg`);
  try {
    return statSync(filename).isFile() ? filename : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function cleanupRecordings(
  directory: string,
  retentionDays = Number(process.env.RECORDING_RETENTION_DAYS ?? 7),
  now = Date.now(),
  protectedEventIds: ReadonlySet<string> = new Set(),
): number {
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    throw new Error('retention must be at least one day');
  }
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const filename of readdirSync(directory)) {
    if (!/\.(webm|mp4|jpg)$/.test(filename)) continue;
    // Favorites are kept permanently (clip and thumbnail).
    if (protectedEventIds.has(filename.replace(/\.[^.]+$/, ''))) continue;
    const fullPath = path.join(directory, filename);
    const stats = statSync(fullPath);
    if (stats.isFile() && stats.mtimeMs < cutoff) {
      unlinkSync(fullPath);
      removed++;
    }
  }
  return removed;
}

export function startRecordingCleanup(
  directory: string,
  intervalMs = Number(process.env.RECORDING_CLEANUP_INTERVAL_MS ?? 0),
  retentionDays = Number(process.env.RECORDING_RETENTION_DAYS ?? 7),
  schedule: CleanupSchedule = setInterval,
  protectedEventIds: () => ReadonlySet<string> = () => new Set(),
): () => void {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 0 ||
    (intervalMs > 0 && intervalMs < 60_000)
  ) {
    throw new Error('RECORDING_CLEANUP_INTERVAL_MS must be 0 or at least one minute');
  }
  if (intervalMs === 0) return () => {};
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    throw new Error('RECORDING_RETENTION_DAYS must be at least one day');
  }
  mkdirSync(directory, { recursive: true });
  const timer = schedule(() => {
    try {
      const removed = cleanupRecordings(directory, retentionDays, Date.now(), protectedEventIds());
      if (removed > 0) console.info(`Scheduled recording cleanup removed ${removed} files.`);
    } catch (error) {
      console.error('Scheduled recording cleanup failed.', error);
    }
  }, intervalMs);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
  return () => clearInterval(timer);
}
