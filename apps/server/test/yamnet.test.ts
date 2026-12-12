import { describe, expect, it } from 'vitest';
import { classifyWithYamnet } from '../src/yamnet.js';

describe('YAMNet bark inference', () => {
  it('runs the pinned local ONNX model and applies the configured score threshold', async () => {
    const result = await classifyWithYamnet(new Float32Array(16_000));
    expect(Number.isFinite(result.score)).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(1);
    expect(result.isBark).toBe(result.score >= result.threshold);
  });
});
