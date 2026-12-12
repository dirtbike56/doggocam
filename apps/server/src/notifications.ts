import type { NotificationPreferences, SessionStore } from './sessionStore.js';

export type NotificationKind = 'noise' | 'bark' | 'disconnect';

export class NotificationService {
  private readonly cooldownMs: number;

  constructor(
    private readonly sessions: SessionStore,
    private readonly webhookUrl = process.env.NOTIFICATION_WEBHOOK_URL,
    private readonly now: () => number = Date.now,
    private readonly deliver: typeof fetch = fetch,
  ) {
    this.cooldownMs = Number(process.env.NOTIFICATION_COOLDOWN_MS ?? 30_000);
    if (!Number.isSafeInteger(this.cooldownMs) || this.cooldownMs < 0) {
      throw new Error('NOTIFICATION_COOLDOWN_MS must be a non-negative safe integer');
    }
  }

  preferences(userId: string): NotificationPreferences {
    return this.sessions.getNotificationPreferences(userId);
  }

  async send(userId: string | null, kind: NotificationKind, payload: object): Promise<void> {
    if (!userId || !this.sessions.getNotificationPreferences(userId)[kind]) return;
    if (!this.webhookUrl) return;
    const now = this.now();
    if (!this.sessions.claimNotificationCooldown(userId, kind, now, this.cooldownMs)) return;
    try {
      const response = await this.deliver(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, recipientId: userId, ...payload }),
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) console.error(`Notification webhook returned HTTP ${response.status}.`);
    } catch {
      console.error('Notification webhook delivery failed.');
    }
  }

  async sendMany(userIds: string[], kind: NotificationKind, payload: object): Promise<void> {
    await Promise.all(userIds.map((userId) => this.send(userId, kind, payload)));
  }
}
