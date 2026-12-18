import { useEffect, useState, type FormEvent } from 'react';

const categories = {
  bark: 'Barking',
  noise: 'General noise',
  motion: 'Motion',
  disconnect: 'Camera disconnected',
  reconnect: 'Camera reconnected',
  recordingFailure: 'Recording failure',
};
type Kind = keyof typeof categories;
const kinds = Object.keys(categories) as Kind[];
type Preferences = Record<Kind, boolean> & {
  cooldownsSec: Record<Kind, number>;
  quietHours: { enabled: boolean; start: string; end: string };
  timezone: string;
};

const endpoint = '/api/notifications/preferences';

export default function NotificationSettings() {
  const [settings, setSettings] = useState<{ preferences: Preferences; webhookConfigured: boolean }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setMessage('');
    void fetch(endpoint, { credentials: 'include', signal })
      .then(response => {
        if (!response.ok) throw new Error();
        return response.json();
      })
      .then(result => { if (!signal.aborted) setSettings(result); })
      .catch(() => { if (!signal.aborted) setMessage('Could not load notification settings.'); });
    return () => controller.abort();
  }, [attempt]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      ...Object.fromEntries(kinds.map(kind => [kind, form.has(kind)])),
      cooldownsSec: Object.fromEntries(kinds.map(kind => [kind, Number(form.get(kind + 'Seconds'))])),
      timezone: form.get('timezone'),
      quietHours: { enabled: form.has('quiet'), start: form.get('start'), end: form.get('end') },
    };
    setBusy(true);
    setMessage('Saving…');
    try {
      const response = await fetch(endpoint, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      setMessage('Notification settings saved.');
    } catch {
      setMessage('Settings were not saved. Check your time zone and sign-in, then retry.');
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setMessage('Sending test…');
    try {
      const response = await fetch('/api/notifications/test', { method: 'POST', credentials: 'include' });
      if (response.status === 429) {
        setMessage('Too many tests. Wait a minute before retrying.');
        return;
      }
      if (!response.ok) throw new Error();
      const { outcome } = await response.json();
      if (outcome.status === 'sent') setMessage('Home Assistant accepted the test. Check your phone.');
      else if (outcome.status === 'failed') setMessage('Webhook attempt failed. The server will retry.');
      else setMessage('Test suppressed. Check the server webhook configuration.');
    } catch {
      setMessage('Could not request a test notification.');
    } finally {
      setBusy(false);
    }
  }

  if (!settings) return message
    ? <p role="alert">{message} <button onClick={() => setAttempt(n => n + 1)}>Retry</button></p>
    : <p role="status">Loading settings…</p>;

  const { preferences, webhookConfigured } = settings;
  const quiet = preferences.quietHours;
  return (
    <form onSubmit={save} onChange={() => setMessage('Unsaved changes.')}>
      <p>Choose phone alerts and the minimum seconds between them. Zero disables the cooldown. Recording continues regardless.</p>
      <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        {kinds.map(kind => (
          <div className="row spread" style={{ marginBottom: 10 }} key={kind}>
            <label><input type="checkbox" name={kind} defaultChecked={preferences[kind]} /> {categories[kind]}</label>
            <label>
              <input type="number" inputMode="numeric" min="0" max="86400" required
                aria-label={categories[kind] + ' cooldown in seconds'} name={kind + 'Seconds'}
                style={{ width: '6em' }} defaultValue={preferences.cooldownsSec[kind]} /> s
            </label>
          </div>
        ))}
        <p><label><input type="checkbox" name="quiet" defaultChecked={quiet.enabled} /> Quiet hours for barking, noise and motion</label></p>
        <div className="row">
          <label>From <input type="time" required name="start" defaultValue={quiet.start} /></label>
          <label>To <input type="time" required name="end" defaultValue={quiet.end} /></label>
          <label>Time zone <input required name="timezone" defaultValue={preferences.timezone}
            placeholder={Intl.DateTimeFormat().resolvedOptions().timeZone} /></label>
        </div>
        <p className="muted">Use an IANA time zone such as Europe/London. Tests bypass quiet hours and cooldowns.</p>
        {!webhookConfigured && <p>Home Assistant webhook is not configured on the server.</p>}
        <div className="row">
          <button className="primary" type="submit">Save settings</button>
          <button type="button" disabled={!webhookConfigured} onClick={() => void test()}>Send test notification</button>
        </div>
      </fieldset>
      <p role="status">{message}</p>
    </form>
  );
}
