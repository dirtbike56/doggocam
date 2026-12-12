import { describe, expect, it } from 'vitest';
import { classifyBark } from './barkClassifier.js';

describe('classifyBark', () => {
  it('classifies a loud bounded transient as bark-like', () => {
    const samples = Float32Array.from({ length: 1600 }, (_, index) =>
      Math.sin(index * 0.12) * 0.4,
    );
    const result = classifyBark(samples);
    expect(result.isBark).toBe(true);
    expect(result.confidence).toBeGreaterThanOrEqual(0.65);
  });

  it('does not classify silence as a bark', () => {
    const result = classifyBark(new Float32Array(1600));
    expect(result.isBark).toBe(false);
    expect(result.confidence).toBe(0);
  });
});
