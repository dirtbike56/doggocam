import { afterEach, expect, it, vi } from 'vitest';
import { showDetectionAlert } from './alerts';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(['noise', 'motion'] as const)('shows %s alerts without starting audio', (kind) => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { vibrate: vi.fn() });
  vi.stubGlobal('AudioContext', vi.fn());
  vi.stubGlobal('Audio', vi.fn());
  const flash = vi.fn();
  const notify = vi.fn();

  showDetectionAlert(kind, flash, notify);
  expect(notify).toHaveBeenCalledWith(kind);
  expect(flash).toHaveBeenCalledWith(kind);
  vi.advanceTimersByTime(2000);
  expect(flash).toHaveBeenLastCalledWith(null);
  expect(AudioContext).not.toHaveBeenCalled();
  expect(Audio).not.toHaveBeenCalled();
});
