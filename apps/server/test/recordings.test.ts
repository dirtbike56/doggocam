import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readRecording, saveRecording } from '../src/recordings.js';

describe('recording storage', () => {
  it('writes atomically and reads recordings by event id', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-recording-'));
    try {
      const payload = new Uint8Array([1, 2, 3]);
      expect(saveRecording(directory, 'event-1', payload)).toBe(3);
      expect(readRecording(directory, 'event-1')?.data).toEqual(Buffer.from(payload));
      expect(readRecording(directory, '../outside')).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
