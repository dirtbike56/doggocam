import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

interface Session {
  id: string;
  startedAt: string;
  endedAt: string | null;
  deviceId: string | null;
}

interface EventRecord {
  id: string;
  sessionId: string;
  classification: 'noise' | 'bark' | 'system';
  occurredAt: string;
  durationMs: number | null;
  confidence: number | null;
  hasRecording: boolean;
  hasThumbnail: boolean;
  recordingExtension: 'mp4' | 'webm' | null;
}

interface Device {
  deviceId: string;
  ownerUserId: string;
  ownerEmail: string;
  shared: boolean;
}

interface Share {
  userId: string;
  email: string;
}

interface NotificationPreferences {
  noise: boolean;
  bark: boolean;
  disconnect: boolean;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  noise: true,
  bark: true,
  disconnect: true,
};

export default function HistoryPage() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [shares, setShares] = useState<Record<string, Share[]>>({});
  const [shareEmails, setShareEmails] = useState<Record<string, string>>({});
  const [preferences, setPreferences] = useState(DEFAULT_PREFERENCES);
  const [filter, setFilter] = useState<'all' | 'noise' | 'bark'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const sessionResponse = await fetch('/api/sessions', { credentials: 'include' });
      if (!sessionResponse.ok) {
        throw new Error(sessionResponse.status === 401 ? 'Sign in to view history.' : 'History unavailable.');
      }
      const { sessions: sessionData } = (await sessionResponse.json()) as { sessions: Session[] };
      const [deviceResponse, preferencesResponse] = await Promise.all([
        fetch('/api/devices', { credentials: 'include' }),
        fetch('/api/notifications/preferences', { credentials: 'include' }),
      ]);
      if (!deviceResponse.ok || !preferencesResponse.ok) {
        throw new Error('Device sharing or notification preferences are unavailable.');
      }
      const { devices: deviceData } = (await deviceResponse.json()) as { devices: Device[] };
      const { preferences: notificationPreferences } = (await preferencesResponse.json()) as {
        preferences: NotificationPreferences;
      };
      const [eventLists, shareLists] = await Promise.all([
        Promise.all(
          sessionData.map(async (session) => {
            const response = await fetch(`/api/sessions/${session.id}/events`, {
              credentials: 'include',
            });
            if (!response.ok) throw new Error('Some session events could not be loaded.');
            return ((await response.json()) as { events: EventRecord[] }).events;
          }),
        ),
        Promise.all(
          deviceData.filter((device) => !device.shared).map(async (device) => {
            const response = await fetch(`/api/devices/${device.deviceId}/shares`, {
              credentials: 'include',
            });
            if (!response.ok) throw new Error('Device sharing permissions could not be loaded.');
            const { shares: deviceShares } = (await response.json()) as { shares: Share[] };
            return [device.deviceId, deviceShares] as const;
          }),
        ),
      ]);
      if (!active) return;
      setSessions(sessionData);
      setDevices(deviceData);
      setEvents(eventLists.flat().sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)));
      setShares(Object.fromEntries(shareLists));
      setPreferences(notificationPreferences);
    })().catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'History unavailable.');
    });
    return () => {
      active = false;
    };
  }, []);

  const visibleEvents = useMemo(() => {
    const earliest = fromDate ? Date.parse(`${fromDate}T00:00:00`) : Number.NEGATIVE_INFINITY;
    const latest = toDate ? Date.parse(`${toDate}T23:59:59.999`) : Number.POSITIVE_INFINITY;
    return events.filter((event) => {
      const occurredAt = Date.parse(event.occurredAt);
      return (
        (filter === 'all' || event.classification === filter) &&
        occurredAt >= earliest &&
        occurredAt <= latest
      );
    });
  }, [events, filter, fromDate, toDate]);

  async function addShare(deviceId: string) {
    const email = shareEmails[deviceId]?.trim();
    if (!email) return;
    const response = await fetch(`/api/devices/${deviceId}/shares`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!response.ok) {
      setError(response.status === 404 ? 'That account does not exist yet.' : 'Could not share this camera.');
      return;
    }
    const shareResponse = await fetch(`/api/devices/${deviceId}/shares`, { credentials: 'include' });
    if (!shareResponse.ok) {
      setError('Share was created, but the updated permission list could not be loaded.');
      return;
    }
    const { shares: updated } = (await shareResponse.json()) as { shares: Share[] };
    setShares((current) => ({ ...current, [deviceId]: updated }));
    setShareEmails((current) => ({ ...current, [deviceId]: '' }));
    setError(null);
  }

  async function removeShare(deviceId: string, userId: string) {
    const response = await fetch(`/api/devices/${deviceId}/shares/${userId}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (!response.ok) {
      setError('Could not revoke camera access.');
      return;
    }
    setShares((current) => ({
      ...current,
      [deviceId]: (current[deviceId] ?? []).filter((share) => share.userId !== userId),
    }));
    setError(null);
  }

  async function savePreferences(next: NotificationPreferences) {
    setPreferences(next);
    const response = await fetch('/api/notifications/preferences', {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    if (!response.ok) {
      setError('Notification preferences could not be saved.');
      return;
    }
    setError(null);
  }

  return (
    <main className="page">
      <p>
        <Link to="/">← Home</Link>
      </p>
      <h1>Monitoring history</h1>
      {error && <div className="card" role="alert">{error}</div>}

      <section className="card">
        <h2>Cameras</h2>
        {devices.length === 0 && <p className="muted">No account-linked cameras yet.</p>}
        {devices.map((device) => (
          <div key={device.deviceId} className="card">
            <strong>{device.shared ? `Shared by ${device.ownerEmail}` : 'Your camera'}</strong>
            <p className="muted">Device ID: {device.deviceId}</p>
            <Link to={`/watch?deviceId=${encodeURIComponent(device.deviceId)}`}>Watch live</Link>
            {!device.shared && (
              <>
                {(shares[device.deviceId] ?? []).map((share) => (
                  <p key={share.userId}>
                    {share.email}{' '}
                    <button onClick={() => void removeShare(device.deviceId, share.userId)}>
                      Revoke access
                    </button>
                  </p>
                ))}
                <label>
                  Share with an existing account{' '}
                  <input
                    type="email"
                    value={shareEmails[device.deviceId] ?? ''}
                    onChange={(event) =>
                      setShareEmails((current) => ({
                        ...current,
                        [device.deviceId]: event.target.value,
                      }))
                    }
                    placeholder="person@example.com"
                  />
                </label>{' '}
                <button onClick={() => void addShare(device.deviceId)}>Share camera</button>
              </>
            )}
          </div>
        ))}
      </section>

      <section className="card">
        <h2>Notifications</h2>
        {(['noise', 'bark', 'disconnect'] as const).map((kind) => (
          <label key={kind} style={{ display: 'block' }}>
            <input
              type="checkbox"
              checked={preferences[kind]}
              onChange={(event) =>
                void savePreferences({ ...preferences, [kind]: event.target.checked })
              }
            />{' '}
            {kind === 'disconnect' ? 'Camera offline' : kind === 'bark' ? 'Barking' : 'Other noise'}
          </label>
        ))}
        <p className="muted">Delivery uses the server-configured Home Assistant webhook.</p>
      </section>

      <section className="card">
        <h2>Events</h2>
        <label>
          Type{' '}
          <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
            <option value="all">All events</option>
            <option value="bark">Barks</option>
            <option value="noise">Other noise</option>
          </select>
        </label>{' '}
        <label>
          From <input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} />
        </label>{' '}
        <label>
          To <input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} />
        </label>
        <p className="muted">{sessions.length} monitoring sessions</p>
      </section>

      <section className="card">
        <h2>Monitoring sessions</h2>
        {sessions.map((session) => (
          <p key={session.id}>
            {new Date(session.startedAt).toLocaleString()}
            {' · '}
            {session.endedAt ? `ended ${new Date(session.endedAt).toLocaleString()}` : 'currently active'}
            {session.deviceId && (
              <>
                {' · '}
                <Link to={`/watch?deviceId=${encodeURIComponent(session.deviceId)}`}>Watch camera</Link>
              </>
            )}
          </p>
        ))}
        {sessions.length === 0 && <p className="muted">No monitoring sessions yet.</p>}
      </section>

      {visibleEvents.map((event) => (
        <article className="card" key={event.id}>
          <strong>{event.classification}</strong>
          <p className="muted">
            {new Date(event.occurredAt).toLocaleString()}
            {event.confidence === null ? '' : ` · ${Math.round(event.confidence * 100)}% model score`}
          </p>
          {event.hasRecording ? (
            <>
              <video
                controls
                preload="metadata"
                poster={event.hasThumbnail ? `/api/events/${event.id}/thumbnail` : undefined}
                src={`/api/events/${event.id}/recording`}
              />
              <p>
                <a
                  href={`/api/events/${event.id}/recording`}
                  download={`doggocam-${event.id}.${event.recordingExtension ?? 'mp4'}`}
                >
                  Download clip
                </a>
              </p>
            </>
          ) : (
            <p className="muted">No recording is available for this event.</p>
          )}
        </article>
      ))}
      {visibleEvents.length === 0 && <div className="card muted">No matching events yet.</div>}
    </main>
  );
}
