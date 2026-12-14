import type { DetectionKind, SessionStore } from './sessionStore.js';
import type { NotificationService } from './notifications.js';

interface EventState {
  deviceId: string;
  sessionId: string;
  occurredAt: string;
  seen: Map<DetectionKind, number | null>;
  sent: Set<DetectionKind>;
  windowEndsAt: number;
  cancel: (() => void) | null;
}

export interface EventNotifierOptions {
  /** How long a noise/motion alert waits to see whether the event turns out to be barking. */
  classifyWindowMs?: number;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

/**
 * Decides when server-detected events produce notifications. Barking is
 * announced immediately; general noise and motion wait one short window so a
 * bark that starts as a loud sound does not also raise a duplicate noise
 * alert. Each category is sent at most once per event (episode).
 */
export class EventNotifier {
  private readonly events = new Map<string, EventState>();
  private readonly classifyWindowMs: number;
  private readonly now: () => number;
  private readonly schedule: NonNullable<EventNotifierOptions['schedule']>;

  constructor(
    private readonly notifications: NotificationService,
    private readonly sessions: SessionStore,
    options: EventNotifierOptions = {},
  ) {
    const configured = Number(process.env.NOISE_CLASSIFY_WINDOW_MS ?? 8_000);
    this.classifyWindowMs = options.classifyWindowMs ?? (Number.isFinite(configured) ? configured : 8_000);
    this.now = options.now ?? Date.now;
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
        return () => clearTimeout(timer);
      });
  }

  detection(
    event: { eventId: string; deviceId: string; sessionId: string; occurredAt: string },
    kind: DetectionKind,
    score: number | null,
  ): void {
    let state = this.events.get(event.eventId);
    if (!state) {
      state = {
        deviceId: event.deviceId,
        sessionId: event.sessionId,
        occurredAt: event.occurredAt,
        seen: new Map(),
        sent: new Set(),
        windowEndsAt: this.now() + this.classifyWindowMs,
        cancel: null,
      };
      this.events.set(event.eventId, state);
    }
    if (!state.seen.has(kind) || (score !== null && score > (state.seen.get(kind) ?? 0))) {
      state.seen.set(kind, score);
    }
    if (kind === 'bark') {
      this.dispatch(event.eventId, state, 'bark');
      return;
    }
    if (this.now() >= state.windowEndsAt) {
      this.settle(event.eventId, state);
    } else if (!state.cancel) {
      const eventId = event.eventId;
      state.cancel = this.schedule(() => {
        state.cancel = null;
        this.settle(eventId, state);
      }, Math.max(0, state.windowEndsAt - this.now()));
    }
  }

  /** Called when the event's recording window closes. */
  eventEnded(eventId: string): void {
    const state = this.events.get(eventId);
    if (!state) return;
    state.cancel?.();
    this.settle(eventId, state);
    this.events.delete(eventId);
  }

  private settle(eventId: string, state: EventState): void {
    for (const kind of state.seen.keys()) {
      if (kind === 'bark') continue;
      // A barking event is announced as barking only.
      if (kind === 'noise' && state.seen.has('bark')) continue;
      this.dispatch(eventId, state, kind);
    }
  }

  private dispatch(eventId: string, state: EventState, kind: DetectionKind): void {
    if (state.sent.has(kind)) return;
    state.sent.add(kind);
    void this.notifications.sendMany(this.sessions.deviceRecipients(state.deviceId), kind, {
      eventId,
      deviceId: state.deviceId,
      sessionId: state.sessionId,
      occurredAt: state.occurredAt,
      score: state.seen.get(kind) ?? null,
      classification: kind,
    });
  }
}

export interface CameraPresenceOptions {
  /** Grace period before a signaling-level drop is reported (page reloads are not outages). */
  debounceMs?: number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

interface PresenceState {
  cancel: (() => void) | null;
  notified: boolean;
  sessionId: string | null;
}

/**
 * Camera offline/online notifications, shared by the media ingest (audio
 * stopped arriving) and the signaling hub (camera socket closed/re-hosted).
 * A reconnect is only announced after an outage was announced, and an outage
 * that ends inside the grace period is never announced at all.
 */
export class CameraPresence {
  private readonly cameras = new Map<string, PresenceState>();
  private readonly debounceMs: number;
  private readonly schedule: NonNullable<CameraPresenceOptions['schedule']>;

  constructor(
    private readonly notifications: NotificationService,
    private readonly sessions: SessionStore,
    options: CameraPresenceOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? 30_000;
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
        return () => clearTimeout(timer);
      });
  }

  offline(deviceId: string, sessionId: string | null, immediate = true): void {
    const state = this.cameras.get(deviceId) ?? { cancel: null, notified: false, sessionId };
    this.cameras.set(deviceId, state);
    state.sessionId = sessionId;
    if (state.notified || state.cancel) return;
    if (immediate) {
      this.announce(deviceId, state, 'disconnect');
      return;
    }
    state.cancel = this.schedule(() => {
      state.cancel = null;
      this.announce(deviceId, state, 'disconnect');
    }, this.debounceMs);
  }

  online(deviceId: string, sessionId: string | null): void {
    const state = this.cameras.get(deviceId);
    if (!state) return;
    state.cancel?.();
    state.cancel = null;
    state.sessionId = sessionId ?? state.sessionId;
    if (state.notified) this.announce(deviceId, state, 'reconnect');
    this.cameras.delete(deviceId);
  }

  private announce(deviceId: string, state: PresenceState, kind: 'disconnect' | 'reconnect'): void {
    state.notified = kind === 'disconnect';
    void this.notifications.sendMany(this.sessions.deviceRecipients(deviceId), kind, {
      deviceId,
      sessionId: state.sessionId ?? undefined,
      occurredAt: new Date().toISOString(),
    });
  }
}
