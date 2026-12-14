import { tag } from '@audio/neural-tag';
import { fileURLToPath } from 'node:url';
import type { Sensitivity } from './sessionStore.js';

export interface BarkScore {
  /** Raw model score for the strongest dog-bark class. Not a calibrated probability. */
  score: number;
  threshold: number;
  isBark: boolean;
  /** Raw score for the broader AudioSet "Dog" class, for diagnostics only. */
  dogScore: number;
}

export interface ClassifierSample {
  at: string;
  barkScore: number;
  dogScore: number;
  threshold: number;
  isBark: boolean;
  top: Array<{ name: string; score: number }>;
  durationMs: number;
}

export interface ClassifierStatus {
  engine: 'yamnet-onnx';
  /** The heuristic classifier is never used silently; unavailable inference means noise-only detection. */
  fallback: 'none';
  modelPath: string;
  modelLoaded: boolean;
  inferenceCount: number;
  errorCount: number;
  lastError: string | null;
  lastInferenceAt: string | null;
  baseThreshold: number;
  thresholds: Record<Sensitivity, number>;
  barkClasses: string[];
  recent: ClassifierSample[];
}

/** AudioSet class names (YAMNet indices 70, 73, 71) that count as barking. */
const BARK_CLASSES = ['bark', 'bow-wow', 'yip'];
const RECENT_LIMIT = 60;

const state = {
  modelLoaded: false,
  inferenceCount: 0,
  errorCount: 0,
  lastError: null as string | null,
  lastInferenceAt: null as string | null,
  recent: [] as ClassifierSample[],
};

function baseThreshold(): number {
  const value = Number(process.env.BARK_SCORE_THRESHOLD ?? 0.25);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('BARK_SCORE_THRESHOLD must be between 0 and 1');
  }
  return value;
}

/** Medium uses BARK_SCORE_THRESHOLD; high is more eager and low more conservative. */
export function barkThresholdFor(sensitivity: Sensitivity): number {
  const base = baseThreshold();
  if (sensitivity === 'high') return Math.max(0.05, Math.round(base * 0.6 * 1000) / 1000);
  if (sensitivity === 'low') return Math.min(0.95, Math.round(base * 2 * 1000) / 1000);
  return base;
}

function modelPath(): string {
  return (
    process.env.YAMNET_MODEL_PATH ||
    fileURLToPath(new URL('../../../models/yamnet.fp16.onnx', import.meta.url))
  );
}

export async function classifyWithYamnet(
  samples: Float32Array,
  threshold: number = baseThreshold(),
): Promise<BarkScore> {
  if (samples.length === 0) return { score: 0, dogScore: 0, threshold, isBark: false };
  const weights = modelPath();
  const started = Date.now();
  try {
    const tags = await tag(samples, 16_000, {
      top: Number.POSITIVE_INFINITY,
      sessionOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 },
      ...(weights ? { weights } : {}),
    });
    const scoreOf = (name: string): number =>
      tags.find((item) => item.name.toLowerCase() === name)?.score ?? 0;
    const score = Math.max(...BARK_CLASSES.map(scoreOf));
    const dogScore = scoreOf('dog');
    const top = [...tags]
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map((item) => ({ name: item.name, score: Math.round(item.score * 1000) / 1000 }));
    const result = { score, dogScore, threshold, isBark: score >= threshold };
    state.modelLoaded = true;
    state.inferenceCount += 1;
    state.lastInferenceAt = new Date().toISOString();
    state.recent.push({
      at: state.lastInferenceAt,
      barkScore: Math.round(score * 1000) / 1000,
      dogScore: Math.round(dogScore * 1000) / 1000,
      threshold,
      isBark: result.isBark,
      top,
      durationMs: Date.now() - started,
    });
    if (state.recent.length > RECENT_LIMIT) state.recent.shift();
    return result;
  } catch (error) {
    state.errorCount += 1;
    state.lastError = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    throw error;
  }
}

export function getClassifierStatus(): ClassifierStatus {
  return {
    engine: 'yamnet-onnx',
    fallback: 'none',
    modelPath: modelPath(),
    modelLoaded: state.modelLoaded,
    inferenceCount: state.inferenceCount,
    errorCount: state.errorCount,
    lastError: state.lastError,
    lastInferenceAt: state.lastInferenceAt,
    baseThreshold: baseThreshold(),
    thresholds: {
      low: barkThresholdFor('low'),
      medium: barkThresholdFor('medium'),
      high: barkThresholdFor('high'),
    },
    barkClasses: BARK_CLASSES,
    recent: [...state.recent],
  };
}
