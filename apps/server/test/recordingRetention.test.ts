import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupRecordings, startRecordingCleanup } from '../src/recordings.js';

describe('recording retention', () => {
  it('removes only expired webm files', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-retention-'));
    try {
      const oldFile = path.join(directory, 'old.webm');
      const freshFile = path.join(directory, 'fresh.webm');
      const otherFile = path.join(directory, 'notes.txt');
      writeFileSync(oldFile, 'old');
      writeFileSync(freshFile, 'fresh');
      writeFileSync(otherFile, 'keep');
      const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(oldFile, oldTime, oldTime);
      expect(cleanupRecordings(directory, 7)).toBe(1);
      expect(existsSync(oldFile)).toBe(false);
      expect(existsSync(freshFile)).toBe(true);
      expect(existsSync(otherFile)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('never expires favorited events (clip and thumbnail)', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-favorites-'));
    try {
      const oldTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      for (const name of ['saved.mp4', 'saved.jpg', 'dropped.mp4']) {
        writeFileSync(path.join(directory, name), 'x');
        utimesSync(path.join(directory, name), oldTime, oldTime);
      }
      expect(cleanupRecordings(directory, 7, Date.now(), new Set(['saved']))).toBe(1);
      expect(existsSync(path.join(directory, 'saved.mp4'))).toBe(true);
      expect(existsSync(path.join(directory, 'saved.jpg'))).toBe(true);
      expect(existsSync(path.join(directory, 'dropped.mp4'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs configured cleanup on its interval and can be stopped', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-scheduled-retention-'));
    let runCleanup: (() => void) | undefined;
    let requestedInterval = 0;
    let stop = () => {};
    try {
      const expiredFile = path.join(directory, 'expired.mp4');
      const freshFile = path.join(directory, 'fresh.mp4');
      writeFileSync(expiredFile, 'old');
      writeFileSync(freshFile, 'fresh');
      const oldTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      utimesSync(expiredFile, oldTime, oldTime);
      const stopDisabled = startRecordingCleanup(directory, 0, 1);
      expect(existsSync(expiredFile)).toBe(true);
      stopDisabled();

      stop = startRecordingCleanup(directory, 60_000, 1, (callback, interval) => {
        runCleanup = callback;
        requestedInterval = interval;
        return setInterval(() => {}, interval);
      });

      expect(requestedInterval).toBe(60_000);
      runCleanup?.();
      expect(existsSync(expiredFile)).toBe(false);
      expect(existsSync(freshFile)).toBe(true);
    } finally {
      stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
