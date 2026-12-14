import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { createNodeWebSocket } from '@hono/node-ws';
import { Hono } from 'hono';
import { AccountAlreadyExistsError, AuthService } from './auth.js';
import { RateLimiter } from './ratelimit.js';
import { RoomRegistry } from './rooms.js';
import { SignalingHub } from './signaling.js';
import { sessionStoreFromEnv } from './sessionStore.js';
import { getStorageHealth } from './storage.js';
import { cleanupRecordings, recordingUploadLimit, saveRecording } from './recordings.js';
import { mintIceServers, turnConfigFromEnv } from './turn.js';
import { NotificationService, type NotificationKind } from './notifications.js';
import {
  NOTIFICATION_KINDS,
  type DeviceSettings,
  type EventClassification,
  type NotificationPreferencesPatch,
  type Sensitivity,
  type StoredEvent,
} from './sessionStore.js';
import { getClassifierStatus } from './yamnet.js';
import { MediaIngestManager } from './mediaIngest.js';
import { WHEPSessionRegistry } from './whepSessions.js';
import {
  recordingInfo,
  recordingStream,
  thumbnailPath,
} from './recordings.js';

type Bindings = { incoming: IncomingMessage };

export function buildApp() {
  const rooms = new RoomRegistry();
  const limiter = new RateLimiter();
  const authLimiter = new RateLimiter(10, 0.1);
  const testLimiter = new RateLimiter(3, 0.05);
  const sessions = sessionStoreFromEnv();
  const auth = new AuthService(sessions);
  const recordingsDirectory = process.env.RECORDINGS_DIR ?? './data/recordings';
  const mediaIngestUrl = process.env.MEDIA_INGEST_URL;
  const notifications = new NotificationService(sessions);
  const mediaIngest = new MediaIngestManager(sessions, notifications, recordingsDirectory);
  const whepSessions = new WHEPSessionRegistry(sessions);
  const turnConfig = turnConfigFromEnv();
  const hub = new SignalingHub(rooms, limiter, turnConfig, sessions, Date.now, notifications, {
    hosted: (deviceId, sessionId) => {
      if (mediaIngest.hasWorker(deviceId)) mediaIngest.setSession(deviceId, sessionId);
      else mediaIngest.presence.online(deviceId, sessionId);
    },
    closed: (deviceId, sessionId) => {
      // With a live media worker, "audio stopped" is the authoritative offline signal.
      if (!mediaIngest.hasWorker(deviceId)) mediaIngest.presence.offline(deviceId, sessionId, false);
    },
  });

  function serializeEvent(event: StoredEvent) {
    const recording = recordingInfo(recordingsDirectory, event.id);
    const ageMs = Date.now() - Date.parse(event.occurredAt);
    let recordingStatus: 'ready' | 'recording' | 'processing' | 'failed' | 'expired' | 'unavailable' | 'none';
    if (event.classification === 'system') recordingStatus = 'none';
    else if (recording) recordingStatus = 'ready';
    else if (event.recordingStatus === 'failed') recordingStatus = 'failed';
    else if (event.recordingStatus === 'ready') recordingStatus = 'expired';
    else if (mediaIngest.isEventActive(event.id)) recordingStatus = 'recording';
    else if (ageMs < 10 * 60_000) recordingStatus = 'processing';
    else recordingStatus = 'unavailable';
    return {
      id: event.id,
      sessionId: event.sessionId,
      deviceId: event.deviceId,
      classification: event.classification,
      occurredAt: event.occurredAt,
      durationMs: event.durationMs,
      confidence: event.confidence,
      engine: event.engine,
      favorite: event.favorite,
      viewed: event.viewed,
      markers: event.markers,
      recordingStatus,
      recordingError: event.recordingError,
      hasRecording: recording !== null,
      hasThumbnail: thumbnailPath(recordingsDirectory, event.id) !== null,
      recordingExtension: recording?.mimeType === 'video/mp4' ? 'mp4' : recording ? 'webm' : null,
    };
  }

  const app = new Hono<{ Bindings: Bindings }>();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; " +
        "img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
    );
  });

  app.get('/healthz', (c) =>
    c.json({ ok: true, rooms: rooms.size, mediaWorkers: mediaIngest.activeCount }),
  );

  app.get('/api/devices', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ devices: sessions.listDevices(user.id) });
  });

  app.get('/api/media/ice', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ iceServers: mintIceServers(turnConfig) });
  });

  app.get('/api/devices/:id/shares', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const deviceId = c.req.param('id');
    if (!isDeviceId(deviceId)) return c.json({ error: 'invalid device id' }, 400);
    try {
      return c.json({ shares: sessions.listDeviceShares(deviceId, user.id) });
    } catch {
      return c.json({ error: 'device not found' }, 404);
    }
  });

  app.post('/api/devices/:id/shares', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    if (
      !body ||
      typeof body !== 'object' ||
      !('email' in body) ||
      typeof body.email !== 'string' ||
      body.email.length > 320
    ) {
      return c.json({ error: 'invalid share request' }, 400);
    }
    const deviceId = c.req.param('id');
    if (!isDeviceId(deviceId)) return c.json({ error: 'invalid device id' }, 400);
    try {
      const userId = sessions.createDeviceShare(deviceId, user.id, body.email);
      return c.json({ ok: true, userId }, 201);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : 'share could not be created' },
        400,
      );
    }
  });

  app.delete('/api/devices/:id/shares/:userId', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const deviceId = c.req.param('id');
    const targetUserId = c.req.param('userId');
    if (!isDeviceId(deviceId) || !isDeviceId(targetUserId)) {
      return c.json({ error: 'invalid device or user id' }, 400);
    }
    try {
      sessions.removeDeviceShare(deviceId, user.id, targetUserId);
      const terminated = await whepSessions.terminateDeviceUser(
        deviceId,
        targetUserId,
        mediaAuthHeaders(),
      );
      if (terminated.failed > 0) {
        console.error(`${terminated.failed} active WHEP session(s) could not be revoked.`);
        return c.json(
          { error: 'share revoked, but active media sessions could not all be terminated' },
          502,
        );
      }
      return c.json({ ok: true, terminatedMediaSessions: terminated.terminated });
    } catch {
      return c.json({ error: 'device not found' }, 404);
    }
  });

  app.get('/api/notifications/preferences', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({
      preferences: notifications.preferences(user.id),
      webhookConfigured: notifications.webhookConfigured,
    });
  });

  app.patch('/api/notifications/preferences', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    const patch = parseNotificationPatch(body);
    if (!patch) return c.json({ error: 'invalid preferences' }, 400);
    return c.json({ preferences: notifications.updatePreferences(user.id, patch) });
  });

  app.post('/api/notifications/test', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (!testLimiter.allow(user.id)) return c.json({ error: 'too many attempts' }, 429);
    const outcome = await notifications.send(user.id, 'bark', { test: true });
    return c.json({ outcome });
  });

  app.get('/api/notifications/deliveries', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ deliveries: sessions.listDeliveries(user.id, 30) });
  });

  app.get('/api/diagnostics/classifier', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({
      classifier: getClassifierStatus(),
      motion: { engine: 'frame-difference', note: 'Heuristic pixel comparison, not machine learning.' },
      noise: { engine: 'adaptive-threshold', note: 'Statistical level detector, not machine learning.' },
      activeMediaWorkers: mediaIngest.activeCount,
    });
  });

  app.get('/api/devices/:id/settings', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const deviceId = c.req.param('id');
    if (!isDeviceId(deviceId) || (user.role !== 'admin' && !sessions.canAccessDevice(deviceId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return c.json({ settings: sessions.getDeviceSettings(deviceId) });
  });

  app.patch('/api/devices/:id/settings', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const deviceId = c.req.param('id');
    // Detection settings change what is recorded, so only the owner (or an admin) may edit them.
    if (!isDeviceId(deviceId) || (user.role !== 'admin' && !sessions.deviceOwnedBy(deviceId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    const current = sessions.getDeviceSettings(deviceId);
    const next = parseDeviceSettingsPatch(body, current);
    if (!next) return c.json({ error: 'invalid settings' }, 400);
    sessions.setDeviceSettings(deviceId, next);
    return c.json({ settings: next });
  });

  app.get('/api/activity', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const all = user.role === 'admin';
    const type = c.req.query('type');
    if (type !== undefined && !['bark', 'noise', 'motion', 'system'].includes(type)) {
      return c.json({ error: 'invalid type' }, 400);
    }
    const sessionId = c.req.query('sessionId');
    const deviceId = c.req.query('deviceId');
    const before = c.req.query('before');
    if (before !== undefined && Number.isNaN(Date.parse(before))) {
      return c.json({ error: 'invalid before' }, 400);
    }
    const limit = Number(c.req.query('limit') ?? 100);
    const counts = sessions.sessionEventCounts();
    const sessionList = sessions
      .listSessions(all ? undefined : user.id)
      .slice(0, 200)
      .map((session) => ({
        ...session,
        counts: counts.get(session.id) ?? { noise: 0, bark: 0, motion: 0, system: 0 },
      }));
    const events = sessions
      .queryActivity(user.id, {
        all,
        sessionId: sessionId || undefined,
        deviceId: deviceId || undefined,
        type: type as EventClassification | undefined,
        favoritesOnly: c.req.query('favorites') === '1',
        before: before || undefined,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      .map(serializeEvent);
    return c.json({
      sessions: sessionList,
      events,
      unviewed: sessions.countUnviewed(user.id, all),
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/activity/viewed-all', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ marked: sessions.markAllViewed(user.id, user.role === 'admin') });
  });

  app.get('/api/events/:id', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const eventId = c.req.param('id');
    if (!sessions.eventOwner(eventId) || (user.role !== 'admin' && !sessions.eventAccessibleBy(eventId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const event = sessions.getEvent(eventId, user.id);
    if (!event) return c.json({ error: 'event not found' }, 404);
    return c.json({ event: serializeEvent(event), markers: sessions.listMarkers(eventId) });
  });

  app.post('/api/events/:id/viewed', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const eventId = c.req.param('id');
    if (!sessions.eventOwner(eventId) || (user.role !== 'admin' && !sessions.eventAccessibleBy(eventId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    sessions.markEventViewed(eventId, user.id);
    return c.body(null, 204);
  });

  app.put('/api/events/:id/favorite', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const eventId = c.req.param('id');
    if (!sessions.eventOwner(eventId) || (user.role !== 'admin' && !sessions.eventAccessibleBy(eventId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    const favorite = (body as { favorite?: unknown } | null)?.favorite;
    if (typeof favorite !== 'boolean') return c.json({ error: 'invalid favorite' }, 400);
    sessions.setEventFavorite(eventId, favorite);
    return c.json({ favorite });
  });

  app.post('/api/media/whip', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (!mediaIngestUrl) return c.json({ error: 'media ingestion unavailable' }, 503);
    if (c.req.header('content-type') !== 'application/sdp') {
      return c.json({ error: 'invalid media offer' }, 415);
    }
    const deviceId = c.req.header('x-doggocam-device');
    if (!isDeviceId(deviceId)) return c.json({ error: 'invalid device id' }, 400);
    const sessionId = deviceId ? sessions.activeSessionForDevice(deviceId, user.id) : null;
    if (!deviceId || !sessionId) return c.json({ error: 'camera session not found' }, 404);
    const headers = new Headers({ 'Content-Type': 'application/sdp' });
    const username = process.env.MEDIA_INGEST_USERNAME;
    const password = process.env.MEDIA_INGEST_PASSWORD;
    if (username && password) {
      headers.set(
        'Authorization',
        `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
      );
    }
    try {
      const target = new URL(mediaIngestUrl);
      target.pathname = `/doggocam-${deviceId}/whip`;
      const response = await fetch(target, {
        method: 'POST',
        headers,
        body: await c.req.arrayBuffer(),
      });
      const body = await response.arrayBuffer();
      if (response.ok) mediaIngest.start(deviceId, user.id, sessionId);
      return new Response(body, {
        status: response.status,
        headers: {
          'Content-Type': response.headers.get('content-type') ?? 'application/sdp',
          ...(response.headers.get('location')
            ? { Location: response.headers.get('location') ?? '' }
            : {}),
        },
      });
    } catch {
      return c.json({ error: 'media ingestion unavailable' }, 502);
    }
  });

  app.post('/api/media/whep', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (!mediaIngestUrl) return c.json({ error: 'media ingestion unavailable' }, 503);
    if (c.req.header('content-type') !== 'application/sdp') {
      return c.json({ error: 'invalid media offer' }, 415);
    }
    const deviceId = c.req.query('deviceId');
    if (
      !isDeviceId(deviceId) ||
      (user.role !== 'admin' && !sessions.canAccessDevice(deviceId, user.id))
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    try {
      const target = new URL(mediaIngestUrl);
      target.pathname = `/doggocam-${deviceId}/whep`;
      const headers = mediaAuthHeaders('application/sdp');
      const response = await fetch(target, {
        method: 'POST',
        headers,
        body: await c.req.arrayBuffer(),
      });
      const responseHeaders = new Headers({
        'Content-Type': response.headers.get('content-type') ?? 'application/sdp',
      });
      if (response.ok) {
        const location = response.headers.get('location');
        if (!location) return c.json({ error: 'media session location unavailable' }, 502);
        const sessionId = whepSessions.register(user.id, deviceId, target, location);
        responseHeaders.set('X-DoggoCam-WHEP-Session', sessionId);
      }
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      });
    } catch {
      return c.json({ error: 'media ingestion unavailable' }, 502);
    }
  });

  app.delete('/api/media/whep/:sessionId', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const sessionId = c.req.param('sessionId');
    if (!isDeviceId(sessionId)) return c.json({ error: 'invalid session id' }, 400);
    const result = await whepSessions.terminateSession(
      sessionId,
      user.id,
      mediaAuthHeaders(),
    );
    if (!result.found) return c.json({ error: 'media session not found' }, 404);
    if (!result.terminated) {
      console.error('An active WHEP session could not be terminated.');
      return c.json({ error: 'media session could not be terminated' }, 502);
    }
    return c.body(null, 204);
  });

  app.post('/auth/setup', async (c) => {
    if (!authLimiter.allow(requestIp(c.req.header('x-forwarded-for')))) {
      return c.json({ error: 'too many attempts' }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    if (!isCredentials(body)) return c.json({ error: 'invalid credentials' }, 400);
    try {
      auth.setupAdmin(body.email, body.password, c.req.header('x-setup-token'));
      return c.json({ ok: true }, 201);
    } catch {
      return c.json({ error: 'setup unavailable' }, 409);
    }
  });

  app.post('/auth/login', async (c) => {
    if (!authLimiter.allow(requestIp(c.req.header('x-forwarded-for')))) {
      return c.json({ error: 'too many attempts' }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    if (!isCredentials(body)) return c.json({ error: 'invalid credentials' }, 400);
    const token = auth.authenticate(body.email, body.password);
    if (!token) return c.json({ error: 'invalid credentials' }, 401);
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    c.header(
      'Set-Cookie',
      `doggocam_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}`,
    );
    return c.json({ ok: true });
  });

  app.post('/auth/register', async (c) => {
    if (!authLimiter.allow(requestIp(c.req.header('x-forwarded-for')))) {
      return c.json({ error: 'too many attempts' }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON' }, 400);
    }
    if (!isCredentials(body)) return c.json({ error: 'invalid credentials' }, 400);
    try {
      auth.registerUser(body.email.trim().toLowerCase(), body.password);
      return c.json({ ok: true }, 201);
    } catch (error) {
      if (error instanceof AccountAlreadyExistsError) {
        return c.json({ error: 'account already exists' }, 409);
      }
      throw error;
    }
  });

  app.get('/auth/me', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    return user ? c.json({ user }) : c.json({ error: 'unauthorized' }, 401);
  });

  app.post('/auth/logout', (c) => {
    const token = readSessionCookie(c.req.header('cookie'));
    if (token) auth.revoke(token);
    c.header('Set-Cookie', 'doggocam_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return c.json({ ok: true });
  });

  app.get('/api/sessions', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    return c.json({ sessions: sessions.listSessions(user.role === 'admin' ? undefined : user.id) });
  });

  app.get('/api/sessions/:id/viewers', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (user.role !== 'admin' && !sessions.sessionAccessibleBy(c.req.param('id'), user.id)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return c.json({ viewers: sessions.listViewers(c.req.param('id')) });
  });

  app.get('/api/sessions/:id/events', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (user.role !== 'admin' && !sessions.sessionAccessibleBy(c.req.param('id'), user.id)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const events = sessions.listEvents(c.req.param('id'), user.id).map(serializeEvent);
    return c.json({ events });
  });

  app.get('/api/storage', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (user.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
    return c.json({ storage: getStorageHealth() });
  });

  app.post('/api/storage/cleanup', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (user.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
    try {
      return c.json({ removed: cleanupRecordings(recordingsDirectory, undefined, undefined, sessions.favoriteEventIds()) });
    } catch {
      return c.json({ error: 'cleanup failed' }, 500);
    }
  });

  app.put('/api/events/:id/recording', async (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const length = Number(c.req.header('content-length') ?? 0);
    if (!Number.isSafeInteger(length) || length <= 0 || length > recordingUploadLimit()) {
      return c.json({ error: 'invalid recording size' }, 413);
    }
    const eventId = c.req.param('id');
    const owner = sessions.eventOwner(eventId);
    if (!owner || (user.role !== 'admin' && owner.ownerUserId !== user.id)) {
      return c.json({ error: 'event not found' }, 404);
    }
    try {
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const size = saveRecording(recordingsDirectory, eventId, bytes);
      return c.json({ ok: true, size }, 201);
    } catch {
      return c.json({ error: 'recording could not be stored' }, 400);
    }
  });

  app.get('/api/events/:id/recording', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const owner = sessions.eventOwner(c.req.param('id'));
    if (!owner || (user.role !== 'admin' && !sessions.eventAccessibleBy(c.req.param('id'), user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const recording = recordingInfo(recordingsDirectory, c.req.param('id'));
    if (!recording) return c.json({ error: 'recording not found' }, 404);
    const range = parseByteRange(c.req.header('range'), recording.size);
    if (range === false) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${recording.size}` },
      });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? recording.size - 1;
    const headers = new Headers({
      'Content-Type': recording.mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Content-Disposition': 'inline',
    });
    if (range) headers.set('Content-Range', `bytes ${start}-${end}/${recording.size}`);
    return new Response(
      toWebStream(recordingStream(recording.path, range ? start : undefined, range ? end : undefined)),
      { status: range ? 206 : 200, headers },
    );
  });

  app.get('/api/events/:id/thumbnail', (c) => {
    const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    const eventId = c.req.param('id');
    const owner = sessions.eventOwner(eventId);
    if (!owner || (user.role !== 'admin' && !sessions.eventAccessibleBy(eventId, user.id))) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const filename = thumbnailPath(recordingsDirectory, eventId);
    if (!filename) return c.json({ error: 'thumbnail not found' }, 404);
    return new Response(toWebStream(recordingStream(filename)), {
      headers: { 'Content-Type': 'image/jpeg' },
    });
  });

  app.get(
    '/ws',
    upgradeWebSocket((c) => {
      // Deployed behind the self-hoster's reverse proxy, so trust XFF.
      const ip =
        c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
        c.env.incoming.socket.remoteAddress ??
        'unknown';
      let conn: ReturnType<SignalingHub['connect']> | null = null;
      return {
        onOpen(_evt, ws) {
          const user = auth.resolve(readSessionCookie(c.req.header('cookie')));
          conn = hub.connect(
            {
              send: (data) => ws.send(data),
              close: () => ws.close(),
            },
            ip,
            user?.id ?? null,
          );
        },
        onMessage(evt) {
          if (conn && typeof evt.data === 'string') hub.message(conn, evt.data);
        },
        onClose() {
          if (conn) hub.close(conn);
        },
      };
    }),
  );

  // In production the built web app is served from PUBLIC_DIR.
  const publicDir = process.env.PUBLIC_DIR;
  if (publicDir) {
    const root = path.relative(process.cwd(), publicDir) || '.';
    app.use('*', serveStatic({ root }));
    app.get('*', serveStatic({ root, path: 'index.html' })); // SPA fallback
  }

  hub.startHeartbeat();
  return { app, injectWebSocket, hub, sessions, auth, mediaIngest };
}

function isCredentials(value: unknown): value is { email: string; password: string } {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { email?: unknown; password?: unknown };
  return (
    typeof candidate.email === 'string' &&
    candidate.email.length >= 3 &&
    candidate.email.length <= 320 &&
    typeof candidate.password === 'string' &&
    candidate.password.length >= 12 &&
    candidate.password.length <= 1024
  );
}

function readSessionCookie(header: string | undefined): string | undefined {
  const value = header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('doggocam_session='))
    ?.slice('doggocam_session='.length);
  return value || undefined;
}

function requestIp(forwardedFor: string | undefined): string {
  return forwardedFor?.split(',')[0]?.trim() || 'unknown';
}

const SENSITIVITIES: Sensitivity[] = ['low', 'medium', 'high'];

function isClock(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function isTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Strictly validates a partial preferences update; unknown keys are rejected. */
function parseNotificationPatch(value: unknown): NotificationPreferencesPatch | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const patch: NotificationPreferencesPatch = {};
  for (const [key, entry] of Object.entries(input)) {
    if ((NOTIFICATION_KINDS as readonly string[]).includes(key)) {
      if (typeof entry !== 'boolean') return null;
      (patch as Record<string, boolean>)[key] = entry;
    } else if (key === 'cooldownsSec') {
      if (!entry || typeof entry !== 'object') return null;
      const cooldowns: Partial<Record<NotificationKind, number>> = {};
      for (const [kind, seconds] of Object.entries(entry as Record<string, unknown>)) {
        if (
          !(NOTIFICATION_KINDS as readonly string[]).includes(kind) ||
          typeof seconds !== 'number' ||
          !Number.isInteger(seconds) ||
          seconds < 0 ||
          seconds > 86_400
        ) {
          return null;
        }
        cooldowns[kind as NotificationKind] = seconds;
      }
      patch.cooldownsSec = cooldowns;
    } else if (key === 'quietHours') {
      if (!entry || typeof entry !== 'object') return null;
      const quiet = entry as Record<string, unknown>;
      const next: NonNullable<NotificationPreferencesPatch['quietHours']> = {};
      for (const [field, fieldValue] of Object.entries(quiet)) {
        if (field === 'enabled' && typeof fieldValue === 'boolean') next.enabled = fieldValue;
        else if ((field === 'start' || field === 'end') && isClock(fieldValue)) next[field] = fieldValue;
        else return null;
      }
      patch.quietHours = next;
    } else if (key === 'timezone') {
      if (!isTimezone(entry)) return null;
      patch.timezone = entry;
    } else {
      return null;
    }
  }
  return patch;
}

function parseDeviceSettingsPatch(value: unknown, current: DeviceSettings): DeviceSettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const next: DeviceSettings = {
    noise: { ...current.noise },
    bark: { ...current.bark },
    motion: { ...current.motion },
  };
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key !== 'noise' && key !== 'bark' && key !== 'motion') return null;
    if (!entry || typeof entry !== 'object') return null;
    for (const [field, fieldValue] of Object.entries(entry as Record<string, unknown>)) {
      if (field === 'enabled' && typeof fieldValue === 'boolean') next[key].enabled = fieldValue;
      else if (field === 'sensitivity' && SENSITIVITIES.includes(fieldValue as Sensitivity)) {
        next[key].sensitivity = fieldValue as Sensitivity;
      } else return null;
    }
  }
  return next;
}

function isDeviceId(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function mediaAuthHeaders(contentType?: string): Headers {
  const headers = new Headers();
  if (contentType) headers.set('Content-Type', contentType);
  const username = process.env.MEDIA_INGEST_USERNAME;
  const password = process.env.MEDIA_INGEST_PASSWORD;
  if (username && password) {
    headers.set(
      'Authorization',
      `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    );
  }
  return headers;
}

function parseByteRange(
  value: string | undefined,
  size: number,
): { start: number; end: number } | null | false {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return false;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return false;
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  ) {
    return false;
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function toWebStream(source: ReturnType<typeof recordingStream>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next();
        if (result.done) {
          controller.close();
        } else {
          controller.enqueue(result.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      source.destroy();
    },
  });
}
