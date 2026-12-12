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

export interface MonitoringEvent {
  id: string;
  sessionId: string;
  classification: 'noise' | 'bark' | 'system';
  occurredAt: string;
  durationMs: number | null;
  confidence: number | null;
}

export interface NotificationPreferences {
  noise: boolean;
  bark: boolean;
  disconnect: boolean;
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
    const row = this.db
      .prepare('SELECT noise, bark, disconnect FROM notification_preferences WHERE user_id = ?')
      .get(userId) as { noise: number; bark: number; disconnect: number } | undefined;
    return row
      ? { noise: row.noise === 1, bark: row.bark === 1, disconnect: row.disconnect === 1 }
      : { noise: true, bark: true, disconnect: true };
  }

  setNotificationPreferences(userId: string, preferences: NotificationPreferences): void {
    this.db
      .prepare(
        `INSERT INTO notification_preferences (user_id, noise, bark, disconnect)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           noise = excluded.noise,
           bark = excluded.bark,
           disconnect = excluded.disconnect`,
      )
      .run(
        userId,
        preferences.noise ? 1 : 0,
        preferences.bark ? 1 : 0,
        preferences.disconnect ? 1 : 0,
      );
  }

  claimNotificationCooldown(
    userId: string,
    kind: 'noise' | 'bark' | 'disconnect',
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

  addEvent(event: MonitoringEvent): void {
    this.db
      .prepare(
        `INSERT INTO monitoring_events
         (id, session_id, classification, occurred_at, duration_ms, confidence)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.id,
        event.sessionId,
        event.classification,
        event.occurredAt,
        event.durationMs,
        event.confidence,
      );
  }

  setEventDuration(eventId: string, durationMs: number): void {
    this.db.prepare('UPDATE monitoring_events SET duration_ms = ? WHERE id = ?').run(
      Math.max(0, Math.trunc(durationMs)),
      eventId,
    );
  }

  listEvents(sessionId: string): MonitoringEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id AS sessionId, classification, occurred_at AS occurredAt,
                duration_ms AS durationMs, confidence
         FROM monitoring_events
         WHERE session_id = ?
         ORDER BY occurred_at`,
      )
      .all(sessionId);
    return rows.map((row) => ({
      id: String(row.id),
      sessionId: String(row.sessionId),
      classification: row.classification as MonitoringEvent['classification'],
      occurredAt: String(row.occurredAt),
      durationMs: row.durationMs === null ? null : Number(row.durationMs),
      confidence: row.confidence === null ? null : Number(row.confidence),
    }));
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
