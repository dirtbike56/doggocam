import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getStorageHealth } from '../src/storage.js';

describe('storage health', () => {
  it('reports a non-negative filesystem capacity', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'doggocam-storage-'));
    try {
      const health = getStorageHealth(directory);
      expect(health.totalBytes).toBeGreaterThan(0);
      expect(health.freeBytes).toBeGreaterThanOrEqual(0);
      expect(health.usedRatio).toBeGreaterThanOrEqual(0);
      expect(health.usedRatio).toBeLessThanOrEqual(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
