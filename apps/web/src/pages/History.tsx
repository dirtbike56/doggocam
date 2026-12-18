import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import NotificationSettings from '../ui/NotificationSettings';
import { ActivityTimeline } from '../ui/ActivityTimeline';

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

export default function HistoryPage() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [shares, setShares] = useState<Record<string, Share[]>>({});
  const [shareEmails, setShareEmails] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const deviceResponse = await fetch('/api/devices', { credentials: 'include' });
      if (!deviceResponse.ok) throw new Error('Device sharing is unavailable.');
      const { devices: deviceData } = (await deviceResponse.json()) as { devices: Device[] };
      const shareLists = await Promise.all(
        deviceData.filter((device) => !device.shared).map(async (device) => {
          const response = await fetch(`/api/devices/${device.deviceId}/shares`, {
            credentials: 'include',
          });
          if (!response.ok) throw new Error('Device sharing permissions could not be loaded.');
          const { shares: deviceShares } = (await response.json()) as { shares: Share[] };
          return [device.deviceId, deviceShares] as const;
        }),
      );
      if (!active) return;
      setDevices(deviceData);
      setShares(Object.fromEntries(shareLists));
    })().catch((cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : 'History unavailable.');
    });
    return () => {
      active = false;
    };
  }, []);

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

  return (
    <main className="page">
      <p>
        <Link to="/">← Home</Link>
      </p>
      <h1>Monitoring history</h1>
      <details className="card">
        <summary>Notification settings</summary>
        <NotificationSettings />
      </details>
      <ActivityTimeline />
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

    </main>
  );
}
