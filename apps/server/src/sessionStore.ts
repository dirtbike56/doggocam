import { mkdirSync } from 'node:fs';
import path from 'node:path';

const sqlite = process.getBuiltinModule('node:sqlite');
if (!sqlite) throw new Error('Node.js with the built-in node:sqlite module is required');
const { DatabaseSync } = sqlite;

export interface MonitoringSession {
  id: string;
  startedAt: string;
  endedAt: string | null;
  ownerUserId: string | null;
  deviceId: string | null;
}

export interface SharedDevice {
  deviceId: string;
  ownerUserId: string;
  ownerEmail: string;
  shared: boolean;
}

export interface SessionViewer {
  sessionId: string;
  viewerId: string;
  peerId: string;
  connectedAt: string;
  disconnectedAt: string | null;
}

export interface User {
  id: string;
  email: string;
  role: 'admin' | 'viewer';
}

export interface AuthSession {
  userId: string;
  expiresAt: string;
}

export type DetectionKind = 'noise' | 'bark' | 'motion';
export type EventClassification = DetectionKind | 'system';
export type RecordingStatus = 'pending' | 'ready' | 'failed';

export interface MonitoringEvent {
  id: string;
  sessionId: string;
  classification: EventClassification;
  occurredAt: string;
  durationMs: number | null;
  confidence: number | null;
}

export interface StoredEvent extends MonitoringEvent {
  deviceId: string | null;
  recordingStatus: RecordingStatus;
  recordingError: string | null;
  favorite: boolean;
  engine: string | null;
  viewed: boolean;
  markers: Record<DetectionKind, number>;
}

export interface EventMarker {
  occurredAt: string;
  classification: DetectionKind;
  score: number | null;
}

export const NOTIFICATION_KINDS = [
  'bark',
  'noise',
  'motion',
  'disconnect',
  'reconnect',
  'recordingFailure',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationPreferences {
  noise: boolean;
  bark: boolean;
  motion: boolean;
  disconnect: boolean;
  reconnect: boolean;
  recordingFailure: boolean;
  /** Minimum seconds between notifications of the same category. */
  cooldownsSec: Record<NotificationKind, number>;
  /** Suppresses bark/noise/motion alerts; camera-health alerts always deliver. */
  quietHours: { enabled: boolean; start: string; end: string };
  /** IANA zone used to render times in notification text and quiet hours. */
  timezone: string;
}

export type NotificationPreferencesPatch = Partial<
  Omit<NotificationPreferences, 'cooldownsSec' | 'quietHours'>
> & {
  cooldownsSec?: Partial<NotificationPreferences['cooldownsSec']>;
  quietHours?: Partial<NotificationPreferences['quietHours']>;
};

export type Sensitivity = 'low' | 'medium' | 'high';

export interface DeviceSettings {
  noise: { enabled: boolean; sensitivity: Sensitivity };
  bark: { enabled: boolean; sensitivity: Sensitivity };
  motion: { enabled: boolean; sensitivity: Sensitivity };
}

export interface NotificationDelivery {
  id: string;
  userId: string;
  kind: string;
  eventId: string | null;
  title: string;
  status: 'pending' | 'sent' | 'failed' | 'suppressed';
  reason: string | null;
  attempts: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export function defaultNotificationPreferences(): NotificationPreferences {
  const envMs = Number(process.env.NOTIFICATION_COOLDOWN_MS ?? 30_000);
  const seconds = Number.isFinite(envMs) && envMs >= 0 ? Math.round(envMs / 1000) : 30;
  return {
    noise: true,
    bark: true,
    motion: true,
    disconnect: true,
    reconnect: true,
    recordingFailure: true,
    cooldownsSec: {
      bark: seconds,
      noise: seconds,
      motion: seconds,
      disconnect: seconds,
      reconnect: seconds,
      recordingFailure: seconds,
    },
    quietHours: { enabled: false, start: '22:00', end: '07:00' },
    timezone: process.env.NOTIFICATION_TIMEZONE ?? 'UTC',
  };
}

export function defaultDeviceSettings(): DeviceSettings {
  return {
    noise: { enabled: true, sensitivity: 'medium' },
    bark: { enabled: true, sensitivity: 'medium' },
    // Server-side motion decoding costs CPU on the small LXC, so it is opt-in.
    motion: { enabled: false, sensitivity: 'medium' },
  };
}

export interface WHEPSession {
  id: string;
  userId: string;
  deviceId: string;
  resourceUrl: string;
}

export class SessionStore {
  private readonly db: InstanceType<typeof DatabaseSync>;

  constructor(filename: string) {
    if (filename !== ':memory:') {
      mkdirSync(path.dirname(filename), { recursive: true });
    }
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS monitoring_sessions (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        owner_user_id TEXT,
        device_id TEXT
      );
      CREATE TABLE IF NOT EXISTS session_viewers (
        session_id TEXT NOT NULL REFERENCES monitoring_sessions(id),
        viewer_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        connected_at TEXT NOT NULL,
        disconnected_at TEXT,
        PRIMARY KEY (session_id, peer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_viewers_session
        ON session_viewers(session_id, connected_at);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'viewer'))
      );
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry
        ON auth_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS monitoring_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES monitoring_sessions(id),
        classification TEXT NOT NULL CHECK (classification IN ('noise', 'bark', 'system')),
        occurred_at TEXT NOT NULL,
        duration_ms INTEGER,
        confidence REAL
      );
      CREATE INDEX IF NOT EXISTS idx_monitoring_events_session
        ON monitoring_events(session_id, occurred_at);
      CREATE TABLE IF NOT EXISTS notification_preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        noise INTEGER NOT NULL DEFAULT 1,
        bark INTEGER NOT NULL DEFAULT 1,
        disconnect INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS notification_cooldowns (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('noise', 'bark', 'disconnect')),
        last_sent_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS device_shares (
        device_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (device_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_device_shares_user
        ON device_shares(user_id);
      CREATE TABLE IF NOT EXISTS whep_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
        resource_url TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_whep_sessions_device_user
        ON whep_sessions(device_id, user_id);
    `);
    const columns = this.db.prepare('PRAGMA table_info(monitoring_sessions)').all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'owner_user_id')) {
      this.db.exec('ALTER TABLE monitoring_sessions ADD COLUMN owner_user_id TEXT');
    }
    if (!columns.some((column) => column.name === 'device_id')) {
      this.db.exec('ALTER TABLE monitoring_sessions ADD COLUMN device_id TEXT');
    }
    this.db.exec(`
      INSERT OR IGNORE INTO devices (device_id, owner_user_id, created_at)
      SELECT s.device_id, s.owner_user_id, MIN(s.started_at)
      FROM monitoring_sessions s
      WHERE s.device_id IS NOT NULL AND s.owner_user_id IS NOT NULL
      GROUP BY s.device_id;
      DELETE FROM device_shares
      WHERE NOT EXISTS (
        SELECT 1 FROM devices
        WHERE devices.device_id = device_shares.device_id
          AND devices.owner_user_id = device_shares.owner_user_id
      );
    `);
    this.migrateRevision1();
  }

  /**
   * Revision 1: motion events, event markers/views/favorites, recording
   * status, per-device detection settings and notification delivery log.
   * SQLite cannot alter a CHECK constraint, so the events and cooldown tables
   * are rebuilt in a single transaction when they still have the old shape.
   */
  private migrateRevision1(): void {
    const tableSql = (name: string): string =>
      String(
        (
          this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as
            | { sql: string }
            | undefined
        )?.sql ?? '',
      );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!tableSql('monitoring_events').includes("'motion'")) {
        this.db.exec(`
          CREATE TABLE monitoring_events_v1 (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES monitoring_sessions(id),
            classification TEXT NOT NULL CHECK (classification IN ('noise', 'bark', 'motion', 'system')),
            occurred_at TEXT NOT NULL,
            duration_ms INTEGER,
            confidence REAL,
            recording_status TEXT NOT NULL DEFAULT 'pending'
              CHECK (recording_status IN ('pending', 'ready', 'failed')),
            recording_error TEXT,
            favorite INTEGER NOT NULL DEFAULT 0,
            engine TEXT
          );
          INSERT INTO monitoring_events_v1
            (id, session_id, classification, occurred_at, duration_ms, confidence, recording_status)
            SELECT id, session_id, classification, occurred_at, duration_ms, confidence, 'ready'
            FROM monitoring_events;
          DROP TABLE monitoring_events;
          ALTER TABLE monitoring_events_v1 RENAME TO monitoring_events;
          CREATE INDEX IF NOT EXISTS idx_monitoring_events_session
            ON monitoring_events(session_id, occurred_at);
        `);
      }
      if (tableSql('notification_cooldowns').includes('CHECK')) {
        // Cooldown timestamps are ephemeral; the new table accepts every category.
        this.db.exec(`
          DROP TABLE notification_cooldowns;
          CREATE TABLE notification_cooldowns (
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            last_sent_at INTEGER NOT NULL,
            PRIMARY KEY (user_id, kind)
          );
        `);
      }
      const preferenceColumns = this.db
        .prepare('PRAGMA table_info(notification_preferences)')
        .all() as Array<{ name: string }>;
      if (!preferenceColumns.some((column) => column.name === 'extra_json')) {
        this.db.exec('ALTER TABLE notification_preferences ADD COLUMN extra_json TEXT');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_monitoring_events_time
          ON monitoring_events(occurred_at);
        CREATE TABLE IF NOT EXISTS event_markers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL REFERENCES monitoring_events(id) ON DELETE CASCADE,
          occurred_at TEXT NOT NULL,
          classification TEXT NOT NULL CHECK (classification IN ('noise', 'bark', 'motion')),
          score REAL
        );
        CREATE INDEX IF NOT EXISTS idx_event_markers_event
          ON event_markers(event_id, occurred_at);
        CREATE TABLE IF NOT EXISTS event_views (
          event_id TEXT NOT NULL REFERENCES monitoring_events(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          viewed_at TEXT NOT NULL,
          PRIMARY KEY (event_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS device_settings (
          device_id TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
          settings_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notification_deliveries (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          event_id TEXT,
          title TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'suppressed')),
          reason TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_notification_deliveries_user
          ON notification_deliveries(user_id, created_at);
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  countUsers(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as {
      count: number;
    };
    return row.count;
  }

  createUser(id: string, email: string, passwordHash: string, role: User['role']): void {
    this.db
      .prepare(
        `INSERT INTO users (id, email, password_hash, role)
         VALUES (?, ?, ?, ?)`,
      )
      .run(id, email, passwordHash, role);
  }

  findUserByEmail(email: string): (User & { passwordHash: string }) | null {
    const row = this.db
      .prepare(
        `SELECT id, email, password_hash AS passwordHash, role
         FROM users WHERE email = ?`,
      )
      .get(email) as
      | { id: string; email: string; passwordHash: string; role: User['role'] }
      | undefined;
    return row ?? null;
  }

  findUserById(id: string): User | null {
    const row = this.db
      .prepare('SELECT id, email, role FROM users WHERE id = ?')
      .get(id) as User | undefined;
    return row ?? null;
  }

  getNotificationPreferences(userId: string): NotificationPreferences {
    const defaults = defaultNotificationPreferences();
    const row = this.db
      .prepare(
        'SELECT noise, bark, disconnect, extra_json AS extra FROM notification_preferences WHERE user_id = ?',
      )
      .get(userId) as
      | { noise: number; bark: number; disconnect: number; extra: string | null }
      | undefined;
    if (!row) return defaults;
    let extra: Partial<NotificationPreferences> = {};
    try {
      extra = row.extra ? (JSON.parse(row.extra) as Partial<NotificationPreferences>) : {};
    } catch {
      extra = {};
    }
    return {
      noise: row.noise === 1,
      bark: row.bark === 1,
      disconnect: row.disconnect === 1,
      motion: extra.motion ?? defaults.motion,
      reconnect: extra.reconnect ?? defaults.reconnect,
      recordingFailure: extra.recordingFailure ?? defaults.recordingFailure,
      cooldownsSec: { ...defaults.cooldownsSec, ...extra.cooldownsSec },
      quietHours: { ...defaults.quietHours, ...extra.quietHours },
      timezone: extra.timezone ?? defaults.timezone,
    };
  }

  /** Applies a partial update on top of the stored (or default) preferences. */
  setNotificationPreferences(
    userId: string,
    patch: NotificationPreferencesPatch,
  ): NotificationPreferences {
    const current = this.getNotificationPreferences(userId);
    const preferences: NotificationPreferences = {
      ...current,
      ...patch,
      cooldownsSec: { ...current.cooldownsSec, ...patch.cooldownsSec },
      quietHours: { ...current.quietHours, ...patch.quietHours },
    };
    const extra = JSON.stringify({
      motion: preferences.motion,
      reconnect: preferences.reconnect,
      recordingFailure: preferences.recordingFailure,
      cooldownsSec: preferences.cooldownsSec,
      quietHours: preferences.quietHours,
      timezone: preferences.timezone,
    });
    this.db
      .prepare(
        `INSERT INTO notification_preferences (user_id, noise, bark, disconnect, extra_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           noise = excluded.noise,
           bark = excluded.bark,
           disconnect = excluded.disconnect,
           extra_json = excluded.extra_json`,
      )
      .run(
        userId,
        preferences.noise ? 1 : 0,
        preferences.bark ? 1 : 0,
        preferences.disconnect ? 1 : 0,
        extra,
      );
    return preferences;
  }

  claimNotificationCooldown(
    userId: string,
    kind: NotificationKind,
    now: number,
    cooldownMs: number,
  ): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO notification_cooldowns (user_id, kind, last_sent_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET
           last_sent_at = excluded.last_sent_at
         WHERE notification_cooldowns.last_sent_at <= excluded.last_sent_at - ?`,
      )
      .run(userId, kind, now, cooldownMs);
    return Number(result.changes) > 0;
  }

  getDeviceSettings(deviceId: string): DeviceSettings {
    const defaults = defaultDeviceSettings();
    const row = this.db
      .prepare('SELECT settings_json AS json FROM device_settings WHERE device_id = ?')
      .get(deviceId) as { json: string } | undefined;
    if (!row) return defaults;
    try {
      const stored = JSON.parse(row.json) as Partial<DeviceSettings>;
      return {
        noise: { ...defaults.noise, ...stored.noise },
        bark: { ...defaults.bark, ...stored.bark },
        motion: { ...defaults.motion, ...stored.motion },
      };
    } catch {
      return defaults;
    }
  }

  setDeviceSettings(deviceId: string, settings: DeviceSettings): void {
    this.db
      .prepare(
        `INSERT INTO device_settings (device_id, settings_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           settings_json = excluded.settings_json,
           updated_at = excluded.updated_at`,
      )
      .run(deviceId, JSON.stringify(settings), new Date().toISOString());
  }

  createDelivery(delivery: {
    id: string;
    userId: string;
    kind: string;
    eventId: string | null;
    title: string;
    status: NotificationDelivery['status'];
    reason?: string | null;
    at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO notification_deliveries
         (id, user_id, kind, event_id, title, status, reason, attempts, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        delivery.id,
        delivery.userId,
        delivery.kind,
        delivery.eventId,
        delivery.title,
        delivery.status,
        delivery.reason ?? null,
        delivery.at,
        delivery.at,
      );
    // Keep the log bounded per user.
    this.db
      .prepare(
        `DELETE FROM notification_deliveries
         WHERE user_id = ? AND id NOT IN (
           SELECT id FROM notification_deliveries WHERE user_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 200
         )`,
      )
      .run(delivery.userId, delivery.userId);
  }

  updateDelivery(
    id: string,
    update: { status: NotificationDelivery['status']; attempts: number; error?: string | null },
    at = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `UPDATE notification_deliveries
         SET status = ?, attempts = ?, error = ?, updated_at = ? WHERE id = ?`,
      )
      .run(update.status, update.attempts, update.error ?? null, at, id);
  }

  hasActiveDelivery(userId: string, kind: string, eventId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM notification_deliveries
           WHERE user_id = ? AND kind = ? AND event_id = ? AND status IN ('pending', 'sent')`,
        )
        .get(userId, kind, eventId) !== undefined
    );
  }

  listDeliveries(userId: string, limit = 50): NotificationDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT id, user_id AS userId, kind, event_id AS eventId, title, status, reason,
                attempts, error, created_at AS createdAt, updated_at AS updatedAt
         FROM notification_deliveries WHERE user_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(userId, Math.min(Math.max(1, limit), 200));
    return rows as unknown as NotificationDelivery[];
  }

  createWHEPSession(
    id: string,
    userId: string,
    deviceId: string,
    resourceUrl: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO whep_sessions (id, user_id, device_id, resource_url, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, userId, deviceId, resourceUrl, new Date().toISOString());
  }

  getWHEPSession(id: string): WHEPSession | null {
    const row = this.db
      .prepare(
        `SELECT id, user_id AS userId, device_id AS deviceId, resource_url AS resourceUrl
         FROM whep_sessions WHERE id = ?`,
      )
      .get(id) as WHEPSession | undefined;
    return row ?? null;
  }

  listWHEPSessionsForUser(deviceId: string, userId: string): WHEPSession[] {
    const rows = this.db
      .prepare(
        `SELECT id, user_id AS userId, device_id AS deviceId, resource_url AS resourceUrl
         FROM whep_sessions WHERE device_id = ? AND user_id = ?`,
      )
      .all(deviceId, userId) as Array<{
      id: string;
      userId: string;
      deviceId: string;
      resourceUrl: string;
    }>;
    return rows;
  }

  deleteWHEPSession(id: string): void {
    this.db.prepare('DELETE FROM whep_sessions WHERE id = ?').run(id);
  }

  createAuthSession(tokenHash: string, userId: string, expiresAt: string): void {
    this.db
      .prepare(
        `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
         VALUES (?, ?, ?)`,
      )
      .run(tokenHash, userId, expiresAt);
  }

  findAuthSession(tokenHash: string, now = new Date().toISOString()): AuthSession | null {
    const row = this.db
      .prepare(
        `SELECT user_id AS userId, expires_at AS expiresAt
         FROM auth_sessions
         WHERE token_hash = ? AND expires_at > ?`,
      )
      .get(tokenHash, now) as { userId: string; expiresAt: string } | undefined;
    return row ?? null;
  }

  deleteAuthSession(tokenHash: string): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
  }

  deleteExpiredAuthSessions(now = new Date().toISOString()): void {
    this.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
  }

  addEvent(event: MonitoringEvent, engine: string | null = null): void {
    this.db
      .prepare(
        `INSERT INTO monitoring_events
         (id, session_id, classification, occurred_at, duration_ms, confidence, engine, recording_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.sessionId,
        event.classification,
        event.occurredAt,
        event.durationMs,
        event.confidence,
        engine,
        // Browser-camera 'system' events never produce a server clip.
        event.classification === 'system' ? 'ready' : 'pending',
      );
  }

  setEventDuration(eventId: string, durationMs: number): void {
    this.db.prepare('UPDATE monitoring_events SET duration_ms = ? WHERE id = ?').run(
      Math.max(0, Math.trunc(durationMs)),
      eventId,
    );
  }

  setEventClassification(
    eventId: string,
    classification: DetectionKind,
    confidence: number | null,
  ): void {
    this.db
      .prepare('UPDATE monitoring_events SET classification = ?, confidence = ? WHERE id = ?')
      .run(classification, confidence, eventId);
  }

  setRecordingStatus(eventId: string, status: RecordingStatus, error: string | null = null): void {
    this.db
      .prepare('UPDATE monitoring_events SET recording_status = ?, recording_error = ? WHERE id = ?')
      .run(status, error, eventId);
  }

  addMarker(eventId: string, occurredAt: string, classification: DetectionKind, score: number | null): void {
    const count = this.db
      .prepare('SELECT COUNT(*) AS c FROM event_markers WHERE event_id = ?')
      .get(eventId) as { c: number };
    if (count.c >= 500) return;
    this.db
      .prepare(
        'INSERT INTO event_markers (event_id, occurred_at, classification, score) VALUES (?, ?, ?, ?)',
      )
      .run(eventId, occurredAt, classification, score);
  }

  listMarkers(eventId: string): EventMarker[] {
    return this.db
      .prepare(
        `SELECT occurred_at AS occurredAt, classification, score
         FROM event_markers WHERE event_id = ? ORDER BY occurred_at, id`,
      )
      .all(eventId) as unknown as EventMarker[];
  }

  private static readonly EVENT_COLUMNS = `
    e.id, e.session_id AS sessionId, e.classification, e.occurred_at AS occurredAt,
    e.duration_ms AS durationMs, e.confidence, e.recording_status AS recordingStatus,
    e.recording_error AS recordingError, e.favorite, e.engine, s.device_id AS deviceId,
    EXISTS (SELECT 1 FROM event_views v WHERE v.event_id = e.id AND v.user_id = ?) AS viewed,
    (SELECT COUNT(*) FROM event_markers m WHERE m.event_id = e.id AND m.classification = 'bark') AS barkMarkers,
    (SELECT COUNT(*) FROM event_markers m WHERE m.event_id = e.id AND m.classification = 'noise') AS noiseMarkers,
    (SELECT COUNT(*) FROM event_markers m WHERE m.event_id = e.id AND m.classification = 'motion') AS motionMarkers`;

  private toStoredEvent(row: Record<string, unknown>): StoredEvent {
    return {
      id: String(row.id),
      sessionId: String(row.sessionId),
      classification: row.classification as EventClassification,
      occurredAt: String(row.occurredAt),
      durationMs: row.durationMs === null ? null : Number(row.durationMs),
      confidence: row.confidence === null ? null : Number(row.confidence),
      recordingStatus: row.recordingStatus as RecordingStatus,
      recordingError: row.recordingError === null ? null : String(row.recordingError),
      favorite: Number(row.favorite) === 1,
      engine: row.engine === null ? null : String(row.engine),
      deviceId: row.deviceId === null ? null : String(row.deviceId),
      viewed: Number(row.viewed) === 1,
      markers: {
        bark: Number(row.barkMarkers),
        noise: Number(row.noiseMarkers),
        motion: Number(row.motionMarkers),
      },
    };
  }

  getEvent(eventId: string, viewerId = ''): StoredEvent | null {
    const row = this.db
      .prepare(
        `SELECT ${SessionStore.EVENT_COLUMNS}
         FROM monitoring_events e JOIN monitoring_sessions s ON s.id = e.session_id
         WHERE e.id = ?`,
      )
      .get(viewerId, eventId);
    return row ? this.toStoredEvent(row) : null;
  }

  listEvents(sessionId: string, viewerId = ''): StoredEvent[] {
    return this.db
      .prepare(
        `SELECT ${SessionStore.EVENT_COLUMNS}
         FROM monitoring_events e JOIN monitoring_sessions s ON s.id = e.session_id
         WHERE e.session_id = ?
         ORDER BY e.occurred_at`,
      )
      .all(viewerId, sessionId)
      .map((row) => this.toStoredEvent(row));
  }

  /**
   * Newest-first activity feed across every device the user may access
   * (`all` lifts the device restriction for administrators). `viewed` is
   * always evaluated for `userId`.
   */
  queryActivity(
    userId: string,
    options: {
      all?: boolean;
      sessionId?: string;
      deviceId?: string;
      type?: EventClassification;
      favoritesOnly?: boolean;
      before?: string;
      limit?: number;
    } = {},
  ): StoredEvent[] {
    const where: string[] = [];
    const args: Array<string | number> = [userId];
    if (!options.all) {
      where.push(`(s.owner_user_id = ? OR s.device_id IN (
        SELECT device_id FROM device_shares WHERE user_id = ?))`);
      args.push(userId, userId);
    }
    if (options.sessionId) {
      where.push('e.session_id = ?');
      args.push(options.sessionId);
    }
    if (options.deviceId) {
      where.push('s.device_id = ?');
      args.push(options.deviceId);
    }
    if (options.type) {
      where.push('e.classification = ?');
      args.push(options.type);
    }
    if (options.favoritesOnly) where.push('e.favorite = 1');
    if (options.before) {
      where.push('e.occurred_at < ?');
      args.push(options.before);
    }
    args.push(Math.min(Math.max(1, options.limit ?? 100), 500));
    return this.db
      .prepare(
        `SELECT ${SessionStore.EVENT_COLUMNS}
         FROM monitoring_events e JOIN monitoring_sessions s ON s.id = e.session_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY e.occurred_at DESC, e.id DESC LIMIT ?`,
      )
      .all(...args)
      .map((row) => this.toStoredEvent(row));
  }

  countUnviewed(userId: string, all = false): number {
    const accessible = all
      ? ''
      : `AND (s.owner_user_id = ? OR s.device_id IN (SELECT device_id FROM device_shares WHERE user_id = ?))`;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM monitoring_events e
         JOIN monitoring_sessions s ON s.id = e.session_id
         WHERE e.classification != 'system'
           AND NOT EXISTS (SELECT 1 FROM event_views v WHERE v.event_id = e.id AND v.user_id = ?)
           ${accessible}`,
      )
      .get(userId, ...(all ? [] : [userId, userId])) as { c: number };
    return row.c;
  }

  markEventViewed(eventId: string, userId: string, at = new Date().toISOString()): void {
    this.db
      .prepare('INSERT OR IGNORE INTO event_views (event_id, user_id, viewed_at) VALUES (?, ?, ?)')
      .run(eventId, userId, at);
  }

  markAllViewed(userId: string, all = false, at = new Date().toISOString()): number {
    const events = this.queryActivity(userId, { all, limit: 500 }).filter(
      (event) => !event.viewed && event.classification !== 'system',
    );
    for (const event of events) this.markEventViewed(event.id, userId, at);
    return events.length;
  }

  setEventFavorite(eventId: string, favorite: boolean): void {
    this.db
      .prepare('UPDATE monitoring_events SET favorite = ? WHERE id = ?')
      .run(favorite ? 1 : 0, eventId);
  }

  favoriteEventIds(): Set<string> {
    const rows = this.db
      .prepare('SELECT id FROM monitoring_events WHERE favorite = 1')
      .all() as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  sessionEventCounts(): Map<string, Record<EventClassification, number>> {
    const rows = this.db
      .prepare(
        'SELECT session_id AS sessionId, classification, COUNT(*) AS c FROM monitoring_events GROUP BY session_id, classification',
      )
      .all() as Array<{ sessionId: string; classification: EventClassification; c: number }>;
    const out = new Map<string, Record<EventClassification, number>>();
    for (const row of rows) {
      const counts = out.get(row.sessionId) ?? { noise: 0, bark: 0, motion: 0, system: 0 };
      counts[row.classification] = row.c;
      out.set(row.sessionId, counts);
    }
    return out;
  }

  startSession(
    id: string,
    ownerUserId: string | null,
    startedAt = new Date().toISOString(),
    deviceId: string | null = ownerUserId,
  ): void {
    if (deviceId && ownerUserId && !this.claimDevice(deviceId, ownerUserId)) {
      throw new Error('device belongs to another user');
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO monitoring_sessions
         (id, started_at, ended_at, owner_user_id, device_id)
         VALUES (?, ?, NULL, ?, ?)`,
      )
      .run(id, startedAt, ownerUserId, deviceId);
  }

  claimDevice(deviceId: string, ownerUserId: string): boolean {
    const existing = this.db
      .prepare('SELECT owner_user_id AS ownerUserId FROM devices WHERE device_id = ?')
      .get(deviceId) as { ownerUserId: string } | undefined;
    if (existing) return existing.ownerUserId === ownerUserId;
    this.db
      .prepare('INSERT INTO devices (device_id, owner_user_id, created_at) VALUES (?, ?, ?)')
      .run(deviceId, ownerUserId, new Date().toISOString());
    return true;
  }

  endSession(id: string, endedAt = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE monitoring_sessions
         SET ended_at = COALESCE(ended_at, ?)
         WHERE id = ?`,
      )
      .run(endedAt, id);
    this.db
      .prepare(
        `UPDATE session_viewers
         SET disconnected_at = COALESCE(disconnected_at, ?)
         WHERE session_id = ?`,
      )
      .run(endedAt, id);
  }

  viewerConnected(
    sessionId: string,
    viewerId: string,
    peerId: string,
    connectedAt = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_viewers
         (session_id, viewer_id, peer_id, connected_at, disconnected_at)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .run(sessionId, viewerId, peerId, connectedAt);
  }

  viewerDisconnected(
    sessionId: string,
    peerId: string,
    disconnectedAt = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `UPDATE session_viewers
         SET disconnected_at = COALESCE(disconnected_at, ?)
         WHERE session_id = ? AND peer_id = ?`,
      )
      .run(disconnectedAt, sessionId, peerId);
  }

  listSessions(ownerUserId?: string): MonitoringSession[] {
    const where = ownerUserId === undefined
      ? ''
      : `WHERE owner_user_id = ? OR device_id IN (
           SELECT device_id FROM device_shares WHERE user_id = ?
         )`;
    const rows = this.db
      .prepare(
        `SELECT id, started_at AS startedAt, ended_at AS endedAt,
                owner_user_id AS ownerUserId, device_id AS deviceId
         FROM monitoring_sessions ${where}
         ORDER BY started_at DESC`,
      )
      .all(...(ownerUserId === undefined ? [] : [ownerUserId, ownerUserId])) as Array<{
      id: string;
      startedAt: string;
      endedAt: string | null;
      ownerUserId: string | null;
      deviceId: string | null;
    }>;
    return rows;
  }

  sessionOwnedBy(sessionId: string, userId: string): boolean {
    const row = this.db
      .prepare('SELECT owner_user_id AS ownerUserId FROM monitoring_sessions WHERE id = ?')
      .get(sessionId) as { ownerUserId: string | null } | undefined;
    return row?.ownerUserId === userId;
  }

  sessionAccessibleBy(sessionId: string, userId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM monitoring_sessions s
         WHERE s.id = ? AND (
           s.owner_user_id = ? OR EXISTS (
             SELECT 1 FROM device_shares d
             WHERE d.device_id = s.device_id AND d.user_id = ?
           )
         )`,
      )
      .get(sessionId, userId, userId);
    return row !== undefined;
  }

  deviceOwner(deviceId: string): { ownerUserId: string } | null {
    const row = this.db
      .prepare(
        'SELECT owner_user_id AS ownerUserId FROM devices WHERE device_id = ?',
      )
      .get(deviceId) as { ownerUserId: string } | undefined;
    return row ?? null;
  }

  canAccessDevice(deviceId: string, userId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM devices d
         WHERE d.device_id = ? AND (
           d.owner_user_id = ? OR ? IN (SELECT id FROM users WHERE role = 'admin') OR EXISTS (
             SELECT 1 FROM device_shares d
             WHERE d.device_id = ? AND d.user_id = ?
           )
         ) LIMIT 1`,
      )
      .get(deviceId, userId, userId, deviceId, userId);
    return row !== undefined;
  }

  deviceOwnedBy(deviceId: string, userId: string): boolean {
    return this.deviceOwner(deviceId)?.ownerUserId === userId;
  }

  activeSessionForDevice(deviceId: string, ownerUserId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM monitoring_sessions
         WHERE device_id = ? AND owner_user_id = ? AND ended_at IS NULL
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(deviceId, ownerUserId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  createDeviceShare(deviceId: string, ownerUserId: string, email: string): string {
    const owner = this.deviceOwner(deviceId);
    if (owner?.ownerUserId !== ownerUserId) throw new Error('device not owned by user');
    const target = this.findUserByEmail(email);
    if (!target) throw new Error('user not found');
    if (target.id === ownerUserId) throw new Error('cannot share with owner');
    this.db
      .prepare(
        `INSERT INTO device_shares (device_id, owner_user_id, user_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id, user_id) DO NOTHING`,
      )
      .run(deviceId, ownerUserId, target.id, new Date().toISOString());
    return target.id;
  }

  removeDeviceShare(deviceId: string, ownerUserId: string, userId: string): void {
    const owner = this.deviceOwner(deviceId);
    if (owner?.ownerUserId !== ownerUserId) throw new Error('device not owned by user');
    this.db
      .prepare('DELETE FROM device_shares WHERE device_id = ? AND owner_user_id = ? AND user_id = ?')
      .run(deviceId, ownerUserId, userId);
  }

  listDeviceShares(deviceId: string, ownerUserId: string): Array<{ userId: string; email: string }> {
    const owner = this.deviceOwner(deviceId);
    if (owner?.ownerUserId !== ownerUserId) throw new Error('device not owned by user');
    return this.db
      .prepare(
        `SELECT d.user_id AS userId, u.email FROM device_shares d
         JOIN users u ON u.id = d.user_id WHERE d.device_id = ? ORDER BY u.email`,
      )
      .all(deviceId) as Array<{ userId: string; email: string }>;
  }

  listDevices(userId: string): SharedDevice[] {
    return this.db
      .prepare(
        `SELECT d.device_id AS deviceId, d.owner_user_id AS ownerUserId,
                u.email AS ownerEmail, CASE WHEN d.owner_user_id = ? THEN 0 ELSE 1 END AS shared
         FROM devices d
         JOIN users u ON u.id = d.owner_user_id
         WHERE d.device_id IS NOT NULL AND (
           d.owner_user_id = ? OR EXISTS (
             SELECT 1 FROM device_shares s WHERE s.device_id = d.device_id AND s.user_id = ?
           )
         )
         ORDER BY d.created_at DESC`,
      )
      .all(userId, userId, userId)
      .map((row) => ({
        deviceId: String(row.deviceId),
        ownerUserId: String(row.ownerUserId),
        ownerEmail: String(row.ownerEmail),
        shared: Number(row.shared) === 1,
      }));
  }

  deviceRecipients(deviceId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT owner_user_id AS userId FROM devices WHERE device_id = ?
         UNION SELECT user_id AS userId FROM device_shares WHERE device_id = ?`,
      )
      .all(deviceId, deviceId) as Array<{ userId: string }>;
    return rows.map((row) => row.userId);
  }

  eventOwner(eventId: string): { sessionId: string; ownerUserId: string | null } | null {
    const row = this.db
      .prepare(
        `SELECT e.session_id AS sessionId, s.owner_user_id AS ownerUserId
         FROM monitoring_events e
         JOIN monitoring_sessions s ON s.id = e.session_id
         WHERE e.id = ?`,
      )
      .get(eventId) as { sessionId: string; ownerUserId: string | null } | undefined;
    return row ?? null;
  }

  eventAccessibleBy(eventId: string, userId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM monitoring_events e
         JOIN monitoring_sessions s ON s.id = e.session_id
         WHERE e.id = ? AND (
           s.owner_user_id = ? OR EXISTS (
             SELECT 1 FROM device_shares d
             WHERE d.device_id = s.device_id AND d.user_id = ?
           )
         )`,
      )
      .get(eventId, userId, userId);
    return row !== undefined;
  }

  listViewers(sessionId: string): SessionViewer[] {
    const rows = this.db
      .prepare(
        `SELECT session_id AS sessionId, viewer_id AS viewerId,
                peer_id AS peerId, connected_at AS connectedAt,
                disconnected_at AS disconnectedAt
         FROM session_viewers
         WHERE session_id = ?
         ORDER BY connected_at`,
      )
      .all(sessionId);
    return rows.map((row) => ({
      sessionId: String(row.sessionId),
      viewerId: String(row.viewerId),
      peerId: String(row.peerId),
      connectedAt: String(row.connectedAt),
      disconnectedAt: row.disconnectedAt === null ? null : String(row.disconnectedAt),
    }));
  }

  close(): void {
    this.db.close();
  }
}

export function sessionStoreFromEnv(): SessionStore {
  return new SessionStore(process.env.DATABASE_PATH ?? './data/doggocam.sqlite');
}
