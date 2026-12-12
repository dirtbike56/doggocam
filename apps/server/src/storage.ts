import { mkdirSync, statfsSync } from 'node:fs';

export interface StorageHealth {
  path: string;
  freeBytes: number;
  totalBytes: number;
  usedBytes: number;
  usedRatio: number;
}

export function recordingsPathFromEnv(): string {
  const directory = process.env.RECORDINGS_DIR ?? './data/recordings';
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function getStorageHealth(directory = recordingsPathFromEnv()): StorageHealth {
  const stats = statfsSync(directory);
  const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    path: directory,
    freeBytes,
    totalBytes,
    usedBytes,
    usedRatio: totalBytes === 0 ? 0 : usedBytes / totalBytes,
  };
}
