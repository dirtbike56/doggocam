export interface MediaChunk {
  data: Blob;
  durationMs: number;
}

export interface CompletedRecording {
  chunks: Blob[];
  durationMs: number;
}

/**
 * Keeps a bounded pre-event window and closes an event after activity stops.
 * The buffer is transport-agnostic so camera-side detection can trigger it
 * without coupling recording to a viewer connection.
 */
export class RollingMediaBuffer {
  private readonly chunks: MediaChunk[] = [];
  private eventChunks: MediaChunk[] | null = null;
  private eventEndsAt = 0;
  private readonly preEventMs: number;
  private readonly postEventMs: number;

  constructor(preEventMs = 15_000, postEventMs = 30_000) {
    this.preEventMs = preEventMs;
    this.postEventMs = postEventMs;
  }

  append(chunk: MediaChunk): CompletedRecording | null {
    if (chunk.durationMs <= 0) return null;
    this.chunks.push(chunk);
    this.trim(this.chunks, this.preEventMs);
    if (!this.eventChunks) return null;
    this.eventChunks.push(chunk);
    if (Date.now() >= this.eventEndsAt) return this.finish();
    return null;
  }

  trigger(now = Date.now()): void {
    if (!this.eventChunks) this.eventChunks = [...this.chunks];
    this.eventEndsAt = Math.max(this.eventEndsAt, now + this.postEventMs);
  }

  finish(): CompletedRecording | null {
    if (!this.eventChunks) return null;
    const chunks = this.eventChunks;
    this.eventChunks = null;
    this.eventEndsAt = 0;
    return {
      chunks: chunks.map((chunk) => chunk.data),
      durationMs: chunks.reduce((total, chunk) => total + chunk.durationMs, 0),
    };
  }

  clear(): void {
    this.chunks.length = 0;
    this.eventChunks = null;
    this.eventEndsAt = 0;
  }

  private trim(chunks: MediaChunk[], maxDurationMs: number): void {
    let duration = chunks.reduce((total, chunk) => total + chunk.durationMs, 0);
    while (chunks.length > 1 && duration - chunks[0]!.durationMs >= maxDurationMs) {
      duration -= chunks.shift()!.durationMs;
    }
  }
}
