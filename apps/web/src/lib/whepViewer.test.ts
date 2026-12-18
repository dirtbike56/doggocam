import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TUNING,
  WhepError,
  WhepViewerController,
  type MediaSample,
  type PeerState,
  type Playback,
  type ViewerStatus,
  type WhepPeer,
} from './whepViewer';

class FakePeer implements WhepPeer {
  static all: FakePeer[] = [];
  closed = false;
  frames = 0;
  bytes = 0;
  flowing = true;
  failNegotiation: WhepError | Error | null = null;
  private trackCallback: (stream: MediaStream) => void = () => {};
  private stateCallback: (state: PeerState) => void = () => {};

  constructor() {
    FakePeer.all.push(this);
  }

  async negotiate(): Promise<void> {
    if (this.failNegotiation) throw this.failNegotiation;
    this.trackCallback({} as MediaStream);
  }
  async stats(): Promise<MediaSample> {
    if (this.flowing && !this.closed) {
      this.frames += 15;
      this.bytes += 20_000;
    }
    return { framesDecoded: this.frames, videoBytes: this.bytes };
  }
  onTrack(callback: (stream: MediaStream) => void) {
    this.trackCallback = callback;
  }
  onState(callback: (state: PeerState) => void) {
    this.stateCallback = callback;
  }
  close() {
    this.closed = true;
  }
  emit(state: PeerState) {
    this.stateCallback(state);
  }
}

class FakePlayback implements Playback {
  attached = 0;
  playCalls = 0;
  /** A real <video> starts paused until play() succeeds. */
  isPaused = true;
  rejectWith: Error | null = null;
  current = 0;
  /** The video element only advances while the active peer is delivering frames. */
  private readonly isFlowing: () => boolean;
  constructor(isFlowing: () => boolean) {
    this.isFlowing = isFlowing;
  }
  attach(stream: MediaStream | null) {
    if (stream) this.attached += 1;
  }
  async play() {
    this.playCalls += 1;
    if (this.rejectWith) throw this.rejectWith;
    this.isPaused = false;
  }
  position() {
    if (this.isFlowing() && !this.isPaused) this.current += 0.5;
    return this.current;
  }
  paused() {
    return this.isPaused;
  }
}

function setup(options: { failFirst?: Array<WhepError | Error>; peersFlow?: boolean } = {}) {
  FakePeer.all = [];
  const failures = [...(options.failFirst ?? [])];
  const statuses: ViewerStatus[] = [];
  const playback = new FakePlayback(() => FakePeer.all.at(-1)?.flowing === true && !FakePeer.all.at(-1)!.closed);
  const controller = new WhepViewerController({
    createPeer: () => {
      const peer = new FakePeer();
      peer.failNegotiation = failures.shift() ?? null;
      peer.flowing = options.peersFlow ?? true;
      return peer;
    },
    playback,
    onStatus: (status) => statuses.push(status),
  });
  return { controller, playback, statuses, peers: () => FakePeer.all };
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('live status honesty', () => {
  it('stays "connecting" until frames are decoded and rendered, then reports live', async () => {
    const { controller, statuses } = setup();
    controller.start();
    await advance(0);
    expect(statuses).toEqual(['connecting']);
    await advance(1_500);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });

  it('never shows live when the peer is connected but no media arrives', async () => {
    // Signaling and ICE look fine on every attempt, but the stream carries no media.
    const { controller, statuses, peers } = setup({ peersFlow: false });
    controller.start();
    await advance(TUNING.stallRestartMs + 2_000);
    expect(statuses).not.toContain('live');
    // The stalled session is replaced automatically, not left showing "Connected".
    expect(peers().length).toBeGreaterThan(1);
    expect(peers()[0]!.closed).toBe(true);
    controller.stop();
  });
});

describe('returning from the background', () => {
  it('replaces a frozen session and is live again within 3 seconds', async () => {
    const { controller, statuses, peers } = setup();
    controller.start();
    await advance(2_000);
    expect(controller.currentStatus).toBe('live');

    controller.background();
    peers()[0]!.flowing = false; // iOS froze the receive pipeline while away
    await advance(30_000);

    const returnedAt = Date.now();
    void controller.foreground();
    // The replacement peer delivers frames once it exists.
    await advance(TUNING.probeMs + 50);
    expect(peers()).toHaveLength(2);
    expect(peers()[0]!.closed).toBe(true);
    expect(statuses.at(-1)).toBe('reconnecting');
    await advance(1_000);
    expect(controller.currentStatus).toBe('live');
    expect(Date.now() - returnedAt).toBeLessThanOrEqual(3_000);
    controller.stop();
  });

  it('keeps a healthy session when it is still flowing after the app switch', async () => {
    const { controller, playback, peers } = setup();
    controller.start();
    await advance(2_000);
    controller.background();
    playback.isPaused = true; // Safari paused the element
    await advance(10_000);
    void controller.foreground();
    await advance(TUNING.probeMs + 600);
    expect(peers()).toHaveLength(1);
    expect(playback.playCalls).toBeGreaterThan(1);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });

  it.each(['render', 'audio'])('replaces a stalled %s pipeline despite decoding video', async (kind) => {
    const { controller, playback, peers } = setup();
    controller.start();
    await advance(2_000);
    controller.background();
    const original = peers()[0]!;
    if (kind === 'render') vi.spyOn(playback, 'position').mockReturnValue(playback.current);
    else {
      const stats = original.stats.bind(original);
      original.stats = async () => ({ ...await stats(), audioBytes: 100 });
    }
    void controller.foreground();
    expect(controller.currentStatus).toBe('reconnecting');
    await advance(TUNING.probeMs + 10);
    expect(original.closed).toBe(true);
    expect(peers()).toHaveLength(2);
    controller.stop();
  });

  it('collapses duplicate visibility/pageshow/focus events into one recovery', async () => {
    const { controller, peers } = setup();
    controller.start();
    await advance(2_000);
    peers()[0]!.flowing = false;
    void controller.foreground();
    void controller.foreground();
    void controller.foreground();
    await advance(TUNING.probeMs + 100);
    expect(peers()).toHaveLength(2);
    controller.stop();
  });

  it('releases the server session on pagehide and rebuilds it on pageshow', async () => {
    const { controller, peers } = setup();
    controller.start();
    await advance(2_000);
    controller.suspend();
    expect(peers()[0]!.closed).toBe(true);
    await controller.foreground();
    await advance(1_500);
    expect(peers()).toHaveLength(2);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });
});

describe('failed and restored connections', () => {
  it('retries with bounded exponential backoff and recovers', async () => {
    const boom = new Error('network');
    const { controller, peers } = setup({ failFirst: [boom, boom, boom] });
    controller.start();
    await advance(0);
    expect(peers()).toHaveLength(1);
    await advance(1_000); // first backoff
    expect(peers()).toHaveLength(2);
    await advance(1_999);
    expect(peers()).toHaveLength(2);
    await advance(1);
    expect(peers()).toHaveLength(3); // second backoff: 2 s
    await advance(4_000);
    expect(peers()).toHaveLength(4); // third backoff: 4 s, then it connects
    await advance(1_500);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });

  it('gives up with an actionable status after the retry budget and allows a manual retry', async () => {
    FakePeer.all = [];
    const statuses: ViewerStatus[] = [];
    const controller = new WhepViewerController({
      createPeer: () => {
        const peer = new FakePeer();
        peer.failNegotiation = new Error('down');
        return peer;
      },
      playback: new FakePlayback(() => false),
      onStatus: (status) => statuses.push(status),
    });
    controller.start();
    await advance(5 * 60_000);
    expect(controller.currentStatus).toBe('failed');
    const attempts = FakePeer.all.length;
    expect(attempts).toBeLessThanOrEqual(TUNING.maxFailures + 2);
    await advance(60_000);
    expect(FakePeer.all.length).toBe(attempts); // no endless loop
    controller.retry();
    await advance(10);
    expect(FakePeer.all.length).toBe(attempts + 1);
    controller.stop();
  });

  it('reports an offline camera (not a failure) and keeps polling gently', async () => {
    const { controller, statuses, peers } = setup({ failFirst: [new WhepError('offline', 'no publisher')] });
    controller.start();
    await advance(0);
    expect(controller.currentStatus).toBe('camera-offline');
    await advance(TUNING.offlineRetryMs + 1_500);
    expect(peers()).toHaveLength(2);
    expect(controller.currentStatus).toBe('live');
    expect(statuses).toContain('camera-offline');
    controller.stop();
  });

  it('does not loop when the session is no longer authenticated', async () => {
    const { controller, peers } = setup({ failFirst: [new WhepError('unauthorized', 'login')] });
    controller.start();
    await advance(60_000);
    expect(controller.currentStatus).toBe('failed');
    expect(peers()).toHaveLength(1);
    controller.stop();
  });

  it('replaces the peer after ICE failure and after a lasting disconnect, but tolerates a blip', async () => {
    const { controller, peers } = setup();
    controller.start();
    await advance(2_000);
    peers()[0]!.emit('disconnected');
    await advance(1_000);
    peers()[0]!.emit('connected'); // self-healed inside the grace period
    await advance(TUNING.disconnectedGraceMs);
    expect(peers()).toHaveLength(1);

    peers()[0]!.emit('failed');
    await advance(1_800);
    expect(peers()).toHaveLength(2);
    expect(peers()[0]!.closed).toBe(true);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });

  it('restores quickly when the network returns', async () => {
    const { controller, peers } = setup();
    controller.start();
    await advance(2_000);
    controller.networkChanged(false);
    expect(controller.currentStatus).toBe('reconnecting');
    peers()[0]!.flowing = false;
    controller.networkChanged(true);
    await advance(TUNING.probeMs + 1_500);
    expect(peers().length).toBeGreaterThan(1);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });
});

describe('autoplay restrictions', () => {
  it('asks for a tap instead of claiming live, and resumes after the gesture', async () => {
    const { controller, playback } = setup();
    const blocked = new Error('blocked');
    blocked.name = 'NotAllowedError';
    playback.rejectWith = blocked;
    controller.start();
    await advance(3_000);
    expect(controller.currentStatus).toBe('needs-interaction');

    playback.rejectWith = null;
    await controller.resume();
    await advance(1_500);
    expect(controller.currentStatus).toBe('live');
    controller.stop();
  });
});
