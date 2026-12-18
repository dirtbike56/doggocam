import { randomUUID } from 'node:crypto';
import type {
  NotificationKind,
  NotificationPreferences,
  NotificationPreferencesPatch,
  SessionStore,
} from './sessionStore.js';

export type { NotificationKind } from './sessionStore.js';

export interface NotificationPayload {
  eventId?: string;
  deviceId?: string;
  sessionId?: string;
  occurredAt?: string;
  score?: number | null;
  test?: boolean;
  [key: string]: unknown;
}

export interface SendOutcome {
  status: 'sent' | 'failed' | 'suppressed';
  reason?: string;
  deliveryId?: string;
}

export interface NotificationOptions {
  schedule?: (callback: () => void, delayMs: number) => void;
  /** Delays before each bounded retry; the number of entries is the retry count. */
  retryDelaysMs?: number[];
  publicBaseUrl?: string;
  petName?: string;
  webhookToken?: string;
}

const ALERT_KINDS = new Set<NotificationKind>(['bark', 'noise', 'motion']);
const WIRE_KIND: Record<NotificationKind, string> = {
  bark: 'bark',
  noise: 'noise',
  motion: 'motion',
  disconnect: 'disconnect',
  reconnect: 'reconnect',
  recordingFailure: 'recording_failure',
};

function formatLocalTime(at: Date, timezone: string): string {
  for (const zone of [timezone, 'UTC']) {
    try {
      return new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: zone,
      }).format(at);
    } catch {
      // Invalid zone: fall through to UTC.
    }
  }
  return at.toISOString();
}

function minutesOfDay(at: Date, timezone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: timezone,
    }).formatToParts(at);
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0);
    return hour * 60 + minute;
  } catch {
    return at.getUTCHours() * 60 + at.getUTCMinutes();
  }
}

function parseClock(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function inQuietHours(preferences: NotificationPreferences, at: Date): boolean {
  const { enabled, start, end } = preferences.quietHours;
  const from = parseClock(start);
  const to = parseClock(end);
  if (!enabled || from === null || to === null || from === to) return false;
  const now = minutesOfDay(at, preferences.timezone);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

export class NotificationService {
  private readonly schedule: NonNullable<NotificationOptions['schedule']>;
  private readonly retryDelaysMs: number[];
  private readonly publicBaseUrl: string | null;
  private readonly petName: string;
  private readonly webhookToken: string | null;

  constructor(
    private readonly sessions: SessionStore,
    private readonly webhookUrl = process.env.NOTIFICATION_WEBHOOK_URL,
    private readonly now: () => number = Date.now,
    private readonly deliver: typeof fetch = fetch,
    options: NotificationOptions = {},
  ) {
    const cooldown = Number(process.env.NOTIFICATION_COOLDOWN_MS ?? 30_000);
    if (!Number.isSafeInteger(cooldown) || cooldown < 0) {
      throw new Error('NOTIFICATION_COOLDOWN_MS must be a non-negative safe integer');
    }
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
      });
    this.retryDelaysMs = options.retryDelaysMs ?? [2_000, 10_000, 30_000];
    const base =
      options.publicBaseUrl ??
      process.env.PUBLIC_BASE_URL ??
      (process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}` : '');
    this.publicBaseUrl = base ? base.replace(/\/+$/, '') : null;
    this.petName = options.petName ?? process.env.PET_NAME ?? 'your dog';
    this.webhookToken = options.webhookToken ?? process.env.NOTIFICATION_WEBHOOK_TOKEN ?? null;
  }

  get webhookConfigured(): boolean {
    return Boolean(this.webhookUrl);
  }

  preferences(userId: string): NotificationPreferences {
    return this.sessions.getNotificationPreferences(userId);
  }

  updatePreferences(userId: string, patch: NotificationPreferencesPatch): NotificationPreferences {
    return this.sessions.setNotificationPreferences(userId, patch);
  }

  describe(
    kind: NotificationKind,
    occurredAt: Date,
    timezone: string,
    test = false,
  ): { title: string; message: string } {
    const time = formatLocalTime(occurredAt, timezone);
    const pet = this.petName;
    if (test) {
      return {
        title: 'DoggoCam test notification',
        message: `Sent at ${time}. If you can read this, background alerts will reach you.`,
      };
    }
    switch (kind) {
      case 'bark':
        return {
          title: `${pet === 'your dog' ? 'Your dog' : pet} is barking`,
          message: `Barking detected at ${time}.`,
        };
      case 'noise':
        return { title: 'Noise detected', message: `Activity detected near ${pet} at ${time}.` };
      case 'motion':
        return { title: 'Motion detected', message: `Movement detected near ${pet} at ${time}.` };
      case 'disconnect':
        return {
          title: 'Camera disconnected',
          message: `The camera watching ${pet} went offline at ${time}.`,
        };
      case 'reconnect':
        return {
          title: 'Camera reconnected',
          message: `The camera watching ${pet} is back online as of ${time}.`,
        };
      case 'recordingFailure':
        return {
          title: 'Recording failed',
          message: `The clip for the ${time} event could not be saved.`,
        };
    }
  }

  private linkFor(kind: NotificationKind, payload: NotificationPayload): string | null {
    if (!this.publicBaseUrl) return null;
    if (payload.eventId) {
      return `${this.publicBaseUrl}/activity?event=${encodeURIComponent(payload.eventId)}`;
    }
    if (payload.deviceId) {
      return `${this.publicBaseUrl}/watch?deviceId=${encodeURIComponent(payload.deviceId)}`;
    }
    return kind === 'disconnect' || kind === 'reconnect' ? `${this.publicBaseUrl}/activity` : null;
  }

  async send(
    userId: string | null,
    kind: NotificationKind,
    payload: NotificationPayload = {},
  ): Promise<SendOutcome> {
    if (!userId) return { status: 'suppressed', reason: 'no-recipient' };
    const preferences = this.sessions.getNotificationPreferences(userId);
    if (!preferences[kind] && !payload.test) return { status: 'suppressed', reason: 'disabled' };
    if (payload.eventId && this.sessions.hasActiveDelivery(userId, WIRE_KIND[kind], payload.eventId)) {
      return { status: 'suppressed', reason: 'duplicate' };
    }
    const nowMs = this.now();
    const occurredAt = payload.occurredAt ? new Date(payload.occurredAt) : new Date(nowMs);
    const when = Number.isNaN(occurredAt.getTime()) ? new Date(nowMs) : occurredAt;
    const { title, message } = this.describe(kind, when, preferences.timezone, payload.test === true);
    const id = randomUUID();
    const record = (status: 'pending' | 'suppressed', reason?: string): void => {
      this.sessions.createDelivery({
        id,
        userId,
        kind: WIRE_KIND[kind],
        eventId: payload.eventId ?? null,
        title,
        status,
        reason,
        at: new Date(nowMs).toISOString(),
      });
    };

    if (!this.webhookUrl) {
      record('suppressed', 'webhook-not-configured');
      return { status: 'suppressed', reason: 'webhook-not-configured', deliveryId: id };
    }
    if (!payload.test) {
      if (ALERT_KINDS.has(kind) && inQuietHours(preferences, new Date(nowMs))) {
        record('suppressed', 'quiet-hours');
        return { status: 'suppressed', reason: 'quiet-hours', deliveryId: id };
      }
      const cooldownMs = Math.max(0, preferences.cooldownsSec[kind]) * 1000;
      if (!this.sessions.claimNotificationCooldown(userId, kind, nowMs, cooldownMs)) {
        record('suppressed', 'cooldown');
        return { status: 'suppressed', reason: 'cooldown', deliveryId: id };
      }
    }

    record('pending');
    const body = JSON.stringify({
      ...payload,
      kind: WIRE_KIND[kind],
      recipientId: userId,
      title,
      message,
      occurredAt: when.toISOString(),
      localTime: formatLocalTime(when, preferences.timezone),
      url: this.linkFor(kind, payload),
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.webhookToken) headers.Authorization = `Bearer ${this.webhookToken}`;
    const ok = await this.attempt(id, body, headers, 1);
    return { status: ok ? 'sent' : 'failed', deliveryId: id };
  }

  /** One delivery attempt; failures schedule the next bounded retry. */
  private async attempt(
    id: string,
    body: string,
    headers: Record<string, string>,
    attempt: number,
  ): Promise<boolean> {
    let error: string | null = null;
    try {
      const response = await this.deliver(this.webhookUrl as string, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        this.sessions.updateDelivery(
          id,
          { status: 'sent', attempts: attempt },
          new Date(this.now()).toISOString(),
        );
        return true;
      }
      error = `HTTP ${response.status}`;
    } catch (cause) {
      // Never log the URL or payload: the webhook id is a credential.
      error = cause instanceof Error ? cause.name : 'delivery error';
    }
    const retryDelay = this.retryDelaysMs[attempt - 1];
    const finalFailure = retryDelay === undefined;
    this.sessions.updateDelivery(
      id,
      { status: finalFailure ? 'failed' : 'pending', attempts: attempt, error },
      new Date(this.now()).toISOString(),
    );
    console.error(
      `Notification webhook attempt ${attempt} failed (${error})${finalFailure ? '; giving up.' : '; will retry.'}`,
    );
    if (!finalFailure) {
      this.schedule(() => void this.attempt(id, body, headers, attempt + 1), retryDelay);
    }
    return false;
  }

  async sendMany(
    userIds: string[],
    kind: NotificationKind,
    payload: NotificationPayload = {},
  ): Promise<SendOutcome[]> {
    return Promise.all(userIds.map((userId) => this.send(userId, kind, payload)));
  }
}
