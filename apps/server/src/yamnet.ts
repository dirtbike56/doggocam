import { tag } from '@audio/neural-tag';
import { fileURLToPath } from 'node:url';

export interface BarkScore {
  score: number;
  threshold: number;
  isBark: boolean;
}

function configuredThreshold(): number {
  const value = Number(process.env.BARK_SCORE_THRESHOLD ?? 0.25);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('BARK_SCORE_THRESHOLD must be between 0 and 1');
  }
  return value;
}

export async function classifyWithYamnet(samples: Float32Array): Promise<BarkScore> {
  if (samples.length === 0) return { score: 0, threshold: configuredThreshold(), isBark: false };
  const weights =
    process.env.YAMNET_MODEL_PATH || fileURLToPath(new URL('../../../models/yamnet.fp16.onnx', import.meta.url));
  const tags = await tag(samples, 16_000, {
    top: Number.POSITIVE_INFINITY,
    sessionOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 },
    ...(weights ? { weights } : {}),
  });
  const score = tags.find((item) => item.name.toLowerCase() === 'bark')?.score ?? 0;
  const threshold = configuredThreshold();
  return { score, threshold, isBark: score >= threshold };
}
