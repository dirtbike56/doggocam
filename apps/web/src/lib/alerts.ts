type DetectionKind = 'noise' | 'motion';

// Keep local detection feedback silent even when the viewer unmutes live audio.
export function showDetectionAlert(
  kind: DetectionKind,
  setFlash: (kind: DetectionKind | null) => void,
  onAlert?: (kind: DetectionKind) => void,
): void {
  navigator.vibrate?.([200, 100, 200]);
  onAlert?.(kind);
  setFlash(kind);
  setTimeout(() => setFlash(null), 2000);
}
