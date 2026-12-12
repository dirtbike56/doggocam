export interface BarkClassifierOptions {
  confidenceThreshold: number;
  minRms: number;
  minZeroCrossingRate: number;
  maxZeroCrossingRate: number;
}

export const DEFAULT_BARK_OPTIONS: BarkClassifierOptions = {
  confidenceThreshold: 0.65,
  minRms: 0.08,
  minZeroCrossingRate: 0.02,
  maxZeroCrossingRate: 0.25,
};

export interface BarkClassification {
  isBark: boolean;
  confidence: number;
  rms: number;
  zeroCrossingRate: number;
}

/**
 * Small, deterministic audio feature classifier for server-side inference.
 * It is intentionally not presented as a trained model: deployments can
 * replace this implementation with a locally hosted model without changing
 * the ingestion contract.
 */
export function classifyBark(
  samples: Float32Array,
  options: BarkClassifierOptions = DEFAULT_BARK_OPTIONS,
): BarkClassification {
  if (samples.length === 0) {
    return { isBark: false, confidence: 0, rms: 0, zeroCrossingRate: 0 };
  }
  let energy = 0;
  let crossings = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0;
    energy += sample * sample;
    if (index > 0 && (samples[index - 1] ?? 0) * sample < 0) crossings += 1;
  }
  const rms = Math.sqrt(energy / samples.length);
  const zeroCrossingRate = crossings / Math.max(1, samples.length - 1);
  const energyScore = Math.min(1, rms / Math.max(options.minRms, 0.0001));
  const crossingScore =
    zeroCrossingRate >= options.minZeroCrossingRate &&
    zeroCrossingRate <= options.maxZeroCrossingRate
      ? 1
      : 0;
  const confidence = Math.min(1, 0.7 * Math.min(1, energyScore) + 0.3 * crossingScore);
  return {
    isBark: confidence >= options.confidenceThreshold,
    confidence,
    rms,
    zeroCrossingRate,
  };
}
