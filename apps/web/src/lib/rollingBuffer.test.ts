import { describe, expect, it } from 'vitest';
import { RollingMediaBuffer } from './rollingBuffer';

function chunk(durationMs: number): { data: Blob; durationMs: number } {
  return { data: new Blob([String(durationMs)]), durationMs };
}

describe('RollingMediaBuffer', () => {
  it('keeps the configured pre-event window', () => {
    const buffer = new RollingMediaBuffer(3_000, 30_000);
    buffer.append(chunk(1_000));
    buffer.append(chunk(1_000));
    buffer.append(chunk(1_000));
    buffer.append(chunk(1_000));
    buffer.trigger();
    const result = buffer.finish();
    expect(result?.durationMs).toBe(3_000);
  });

  it('merges overlapping triggers and finalizes on the next post-event chunk', () => {
    const buffer = new RollingMediaBuffer(15_000, 30_000);
    const now = Date.now();
    buffer.append(chunk(1_000));
    buffer.trigger(now);
    buffer.trigger(now + 20_000);
    buffer.append(chunk(1_000));
    expect(buffer.finish()?.durationMs).toBe(2_000);
  });

  it('ignores invalid chunks', () => {
    const buffer = new RollingMediaBuffer();
    expect(buffer.append(chunk(0))).toBeNull();
    expect(buffer.finish()).toBeNull();
  });
});
