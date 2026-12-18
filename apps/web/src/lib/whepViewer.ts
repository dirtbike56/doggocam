/**
 * Framework-free recovery controller for the server-routed (WHEP) live view.
 *
 * "Connected" is never inferred from signaling or peer state alone. The view is
 * only `live` while inbound video frames are actually being decoded AND the
 * <video> element's playback position is advancing. Everything else —
 * returning from another app, a frozen picture, ICE failure, a network change,
 * a blocked autoplay — funnels into one bounded, de-duplicated restart path.
 */

export type ViewerStatus =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'camera-offline'
  | 'needs-interaction'
  | 'failed';

export type PeerState = 'connected' | 'disconnected' | 'failed' | 'closed';

export interface MediaSample {
  /** Cumulative decoded video frames (inbound-rtp), when the browser reports it. */
  framesDecoded?: number;
  videoBytes: number;
  audioBytes?: number;
}

export class WhepError extends Error {
  readonly kind: 'offline' | 'unauthorized' | 'failed';

  constructor(kind: WhepError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export interface WhepPeer {
  /** Creates the receive-only offer, exchanges it with the server and applies the answer. */
  negotiate(): Promise<void>;
  stats(): Promise<MediaSample>;
  onTrack(callback: (stream: MediaStream) => void): void;
  onState(callback: (state: PeerState) => void): void;
  /** Tears the peer down and releases the server-side media session. */
  close(): void;
}

export interface Playback {
  attach(stream: MediaStream | null): void;
  play(): Promise<void>;
  /** Playback position in seconds; advances only while frames are rendered. */
  position(): number;
  paused(): boolean;
}

export interface WhepViewerOptions {
  createPeer: () => WhepPeer;
  playback: Playback;
  onStatus: (status: ViewerStatus, detail?: string) => void;
  onStream?: (stream: MediaStream | null) => void;
}

export const TUNING = {
  /** Window after foregrounding in which frames must advance, or the session is replaced. */
  probeMs: 1_200,
  watchdogMs: 500,
  /** Decoded frames older than this no longer count as "flowing". */
  flowFreshMs: 2_500,
  renderFreshMs: 2_500,
  /** Sustained media stall before a new session is built. */
  stallRestartMs: 6_000,
  /** Frames decode but the element does not advance: nudge, re-attach, then restart. */
  renderReattachMs: 4_000,
  renderRestartMs: 8_000,
  connectTimeoutMs: 12_000,
  disconnectedGraceMs: 3_000,
  baseBackoffMs: 1_000,
  maxBackoffMs: 15_000,
  offlineRetryMs: 8_000,
  maxFailures: 8,
} as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class WhepViewerController {
  private status: ViewerStatus = 'connecting';
  private emitted: ViewerStatus | null = null;
  private generation = 0;
  private peer: WhepPeer | null = null;
  private stream: MediaStream | null = null;
  private stopped = true;
  private hidden = false;
  private negotiating = false;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private foregroundInFlight = false;
  private startedAt = 0;
  private lastFrames = -1;
  private lastBytes = -1;
  private lastFlowAt = 0;
  private lastPosition = -1;
  private lastAdvanceAt = 0;
  private autoplayBlocked = false;
  private reattached = false;

  private readonly options: WhepViewerOptions;

  constructor(options: WhepViewerOptions) {
    this.options = options;
  }

  get currentStatus(): ViewerStatus {
    return this.status;
  }

  start(): void {
    this.stopped = false;
    this.failures = 0;
    void this.connect('start');
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.clearTimers();
    this.disposePeer();
    this.options.playback.attach(null);
    this.options.onStream?.(null);
  }

  /** The page left the foreground (tab switch, app switch, lock). */
  background(): void {
    this.hidden = true;
    this.stopWatchdog();
  }

  /** The page is being unloaded or frozen: free the server session right away. */
  suspend(): void {
    if (this.stopped) return;
    this.hidden = true;
    this.generation += 1;
    this.negotiating = false;
    this.clearTimers();
    this.disposePeer();
    this.options.playback.attach(null);
    this.options.onStream?.(null);
    if (this.status === 'live') this.setStatus('reconnecting');
  }

  /**
   * visibilitychange(visible), pageshow, focus. Checks real media health and
   * replaces the session when it is not flowing — normally well inside 3 s.
   */
  async foreground(): Promise<void> {
    if (this.stopped) return;
    this.hidden = false;
    if (this.status === 'failed') return;
    if (!this.peer) {
      this.failures = 0;
      await this.connect('foreground');
      return;
    }
    if (this.foregroundInFlight || this.negotiating) return;
    this.foregroundInFlight = true;
    this.stopWatchdog();
    if (this.status === 'live') this.setStatus('reconnecting');
    const position = this.options.playback.position();
    const generation = this.generation;
    try {
      void this.tryPlay();
      const before = await this.sample();
      await sleep(TUNING.probeMs);
      if (generation !== this.generation || this.stopped) return;
      const after = await this.sample();
      if (generation !== this.generation || this.stopped || this.hidden) return;
      if (this.autoplayBlocked) {
        this.startWatchdog();
        return;
      }
      const rendering = !this.options.playback.paused() &&
        this.options.playback.position() > position;
      if (before && after && this.progressed(before, after) && rendering) {
        this.markFlow();
        this.failures = 0;
        this.setStatus('live');
        this.startWatchdog();
        return;
      }
      this.restart('foreground-stalled');
    } finally {
      if (generation === this.generation) this.foregroundInFlight = false;
    }
  }

  networkChanged(online: boolean): void {
    if (this.stopped) return;
    if (!online) {
      if (this.status === 'live') this.setStatus('reconnecting', 'offline');
      return;
    }
    this.failures = 0;
    if (this.status === 'live') {
      void this.foreground();
    } else if (!this.negotiating) {
      this.restart('network-online');
    }
  }

  /** User gesture (tap): satisfies the browser autoplay policy. */
  async resume(): Promise<void> {
    if (await this.tryPlay()) {
      if (this.foregroundInFlight) return;
      void this.foreground();
    }
  }

  /** Manual retry after `failed`. */
  retry(): void {
    if (this.stopped) return;
    this.failures = 0;
    this.restart('manual-retry', true);
  }

  // ---- internals -----------------------------------------------------------

  private setStatus(status: ViewerStatus, detail?: string): void {
    this.status = status;
    if (this.emitted === status && detail === undefined) return;
    this.emitted = status;
    this.options.onStatus(status, detail);
  }

  private async connect(reason: string): Promise<void> {
    if (this.stopped || this.negotiating) return;
    this.clearRetry();
    this.disposePeer();
    this.negotiating = true;
    const generation = ++this.generation;
    this.startedAt = Date.now();
    this.resetProgress();
    this.reattached = false;
    this.autoplayBlocked = false;
    this.setStatus(this.failures === 0 && reason === 'start' ? 'connecting' : 'reconnecting');
    const peer = this.options.createPeer();
    this.peer = peer;
    peer.onTrack((stream) => {
      if (generation !== this.generation) return;
      this.stream = stream;
      this.options.playback.attach(stream);
      this.options.onStream?.(stream);
      void this.tryPlay();
    });
    peer.onState((state) => this.onPeerState(generation, state));
    try {
      await peer.negotiate();
    } catch (error) {
      if (generation !== this.generation) return;
      this.negotiating = false;
      this.onConnectFailure(error);
      return;
    }
    if (generation !== this.generation) return;
    this.negotiating = false;
    this.startedAt = Date.now();
    if (!this.hidden) {
      this.startWatchdog();
      void this.tick(); // immediate baseline sample
    }
  }

  private onConnectFailure(error: unknown): void {
    this.disposePeer();
    const kind = error instanceof WhepError ? error.kind : 'failed';
    if (kind === 'unauthorized') {
      this.setStatus('failed', 'Sign in again to watch.');
      return;
    }
    if (kind === 'offline') {
      this.setStatus('camera-offline');
      this.scheduleRetry(TUNING.offlineRetryMs);
      return;
    }
    this.failures += 1;
    if (this.failures > TUNING.maxFailures) {
      this.setStatus('failed', 'The live stream could not be restored.');
      return;
    }
    this.setStatus('reconnecting');
    this.scheduleRetry(this.backoff());
  }

  private backoff(): number {
    return Math.min(TUNING.maxBackoffMs, TUNING.baseBackoffMs * 2 ** Math.max(0, this.failures - 1));
  }

  private scheduleRetry(delayMs: number): void {
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect('retry');
    }, delayMs);
  }

  /** Single entry for replacing the session; coalesces overlapping triggers. */
  private restart(reason: string, force = false): void {
    if (this.stopped) return;
    if (this.negotiating && !force) return;
    this.stopWatchdog();
    this.negotiating = false;
    if (this.status === 'live' || this.status === 'needs-interaction') this.setStatus('reconnecting');
    this.failures += 1;
    if (this.failures > TUNING.maxFailures) {
      this.disposePeer();
      this.setStatus('failed', 'The live stream could not be restored.');
      return;
    }
    // The first replacement is immediate; repeats back off.
    const delay = this.failures <= 1 || force ? 0 : this.backoff();
    this.disposePeer();
    if (delay === 0) void this.connect(reason);
    else this.scheduleRetry(delay);
  }

  private onPeerState(generation: number, state: PeerState): void {
    if (generation !== this.generation || this.stopped) return;
    if (state === 'connected') {
      this.clearDisconnectTimer();
      return;
    }
    if (state === 'disconnected') {
      if (this.disconnectTimer) return;
      this.disconnectTimer = setTimeout(() => {
        this.disconnectTimer = null;
        if (generation === this.generation) this.restart('ice-disconnected');
      }, TUNING.disconnectedGraceMs);
      return;
    }
    // failed / closed
    this.restart(`peer-${state}`);
  }

  private async sample(): Promise<MediaSample | null> {
    try {
      return (await this.peer?.stats()) ?? null;
    } catch {
      return null;
    }
  }

  private progressed(before: MediaSample, after: MediaSample): boolean {
    // Only require audio progress for a previously active audio receiver.
    if (before.audioBytes && (after.audioBytes ?? 0) <= before.audioBytes) return false;
    if (before.framesDecoded !== undefined && after.framesDecoded !== undefined) {
      return after.framesDecoded > before.framesDecoded;
    }
    return after.videoBytes > before.videoBytes;
  }

  private resetProgress(): void {
    this.lastFrames = -1;
    this.lastBytes = -1;
    this.lastFlowAt = 0;
    this.lastPosition = -1;
    this.lastAdvanceAt = 0;
  }

  private markFlow(): void {
    const now = Date.now();
    this.lastFlowAt = now;
    this.lastAdvanceAt = now;
  }

  private async tryPlay(): Promise<boolean> {
    const generation = this.generation;
    try {
      await this.options.playback.play();
      if (generation !== this.generation) return false;
      if (this.autoplayBlocked) {
        this.autoplayBlocked = false;
      }
      return true;
    } catch (error) {
      if (generation !== this.generation) return false;
      if (error instanceof Error && error.name === 'NotAllowedError') {
        this.autoplayBlocked = true;
        this.setStatus('needs-interaction', 'Tap Resume to start playback.');
      }
      return false;
    }
  }

  private startWatchdog(): void {
    if (this.watchdog || this.stopped) return;
    this.watchdog = setInterval(() => void this.tick(), TUNING.watchdogMs);
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.hidden || !this.peer || this.negotiating || this.autoplayBlocked) return;
    const generation = this.generation;
    const sample = await this.sample();
    if (generation !== this.generation || this.stopped) return;
    const now = Date.now();

    if (sample) {
      // The first sample of a session is only a baseline; flow means *growth* after it.
      const known = this.lastFrames >= 0 || this.lastBytes >= 0;
      const advanced =
        sample.framesDecoded !== undefined
          ? sample.framesDecoded > this.lastFrames
          : sample.videoBytes > this.lastBytes;
      if (known && advanced) this.lastFlowAt = now;
      if (sample.framesDecoded !== undefined) this.lastFrames = sample.framesDecoded;
      this.lastBytes = sample.videoBytes;
    }

    const position = this.options.playback.position();
    if (position > this.lastPosition + 0.05) {
      if (this.lastPosition >= 0) this.lastAdvanceAt = now;
      this.lastPosition = position;
    }

    const flowing = now - this.lastFlowAt <= TUNING.flowFreshMs;
    const rendering =
      now - this.lastAdvanceAt <= TUNING.renderFreshMs && !this.options.playback.paused();

    if (flowing && rendering) {
      this.reattached = false;
      this.failures = 0;
      this.autoplayBlocked = false;
      this.setStatus('live');
      return;
    }

    if (flowing && !rendering) {
      // Decoded frames that never reach the screen: nudge, re-attach, then replace.
      const stuckFor = now - Math.max(this.lastAdvanceAt, this.startedAt);
      if (this.autoplayBlocked) return;
      if (this.status === 'live') this.setStatus('reconnecting');
      void this.tryPlay();
      if (stuckFor > TUNING.renderRestartMs) this.restart('render-stalled');
      else if (stuckFor > TUNING.renderReattachMs && this.stream && !this.reattached) {
        this.reattached = true;
        this.options.playback.attach(null);
        this.options.playback.attach(this.stream);
        this.lastPosition = -1;
        void this.tryPlay();
      }
      return;
    }

    // No fresh media.
    const stalledFor = now - Math.max(this.lastFlowAt, this.startedAt);
    if (this.status === 'live') this.setStatus('reconnecting');
    if (this.status === 'connecting' && stalledFor > TUNING.connectTimeoutMs) {
      this.restart('connect-timeout');
    } else if (stalledFor > TUNING.stallRestartMs) {
      this.restart('media-stalled');
    }
  }

  private disposePeer(): void {
    this.clearDisconnectTimer();
    this.generation += 1;
    this.foregroundInFlight = false;
    const peer = this.peer;
    this.peer = null;
    this.stream = null;
    peer?.close();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  private clearTimers(): void {
    this.clearRetry();
    this.clearDisconnectTimer();
    this.stopWatchdog();
  }
}
