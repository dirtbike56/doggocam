import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import {
  activityQuery, groupEvents, labels, orderedSessions, pageEvents, requestActivity,
  type Activity, type ActivityEvent, type Filter,
} from '../lib/activity';
import './activity.css';

function useActivity<T = Activity>(url: string) {
  const [result, setResult] = useState<{ url: string; data: T }>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      if (document.hidden) return;
      try {
        const response = await requestActivity(url, { signal });
        const data: T = await response.json();
        if (signal.aborted) return;
        setResult({ url, data });
        setError('');
      } catch (cause) {
        if (signal.aborted) return;
        setResult(undefined);
        setError(cause instanceof Error ? cause.message : 'Activity unavailable.');
      }
      timer = window.setTimeout(load, 15_000);
    }
    const visible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', visible);
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [url, revision]);
  return { data: result?.url === url ? result.data : undefined, error, refresh };
}

export function ActivityButton({ deviceId, open, onOpen }: {
  deviceId: string;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { data, error } = useActivity(open ? '' : '/api/activity?limit=1');
  const count = data?.unviewed ?? (error ? '!' : '…');
  return <>
    <button className="primary" aria-haspopup="dialog"
      aria-label={data ? 'Activity, ' + count + ' unviewed events' : 'Activity'}
      onClick={() => {
        onOpen(true);
        dialog.current?.showModal();
      }}>
      Activity ({count})
    </button>
    {createPortal(
      <dialog className="activityDialog" ref={dialog} aria-label="Activity"
        onClose={() => onOpen(false)}>
        <div className="activityBar">
          <button className="primary" onClick={() => { dialog.current?.close(); onOpen(false); }}>← Back to live</button>
        </div>
        {open && <ActivityTimeline deviceId={deviceId} />}
      </dialog>, document.body)}
  </>;
}

const filters = { all: 'All', bark: 'Barking', noise: 'Noise', motion: 'Motion' };
const recordingLabels = {
  ready: 'Recording available', recording: 'Recording now', processing: 'Processing clip',
  failed: 'Recording failed', expired: 'Recording expired', unavailable: 'Recording unavailable',
  none: 'No recording',
};
const local = (date: string) => new Date(date).toLocaleString();

export function ActivityTimeline({ deviceId }: { deviceId?: string }) {
  const [filter, setFilter] = useState<Filter>('all');
  const [session, setSession] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [playing, setPlaying] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const { data, error, refresh } = useActivity(activityQuery(filter, session, to, pages.at(-1)));
  const sessions = orderedSessions(data?.sessions ?? [], deviceId);
  const events = pageEvents(data?.events ?? []);
  const groups = groupEvents(events, sessions, from);
  const last = events.at(-1);
  function changePage(next: string[]) {
    setPages(next);
    setPlaying('');
    heading.current?.focus();
  }

  return <section className="activity card" aria-label="Event timeline">
    <h2 ref={heading} tabIndex={-1}>Activity {data && <small>· {data.unviewed} unviewed across cameras</small>}</h2>
    <div className="row" role="group" aria-label="Event type">
      {(Object.keys(filters) as Filter[]).map(type =>
        <button key={type} aria-pressed={filter === type}
          onClick={() => { setFilter(type); setPages([]); setPlaying(''); }}>{filters[type]}</button>)}
    </div>
    <label>Session
      <select value={session} onChange={e => { setSession(e.target.value); setPages([]); setPlaying(''); }}>
        <option value="">All sessions</option>
        {sessions.map(s => <option key={s.id} value={s.id}>
          {s.endedAt ? '' : 'Live · '}{local(s.startedAt)} {s.deviceId?.slice(-6)}
        </option>)}
      </select>
    </label>
    <div className="row">
      <label>From <input type="date" value={from} onChange={e => { setFrom(e.target.value); setPages([]); }} /></label>
      <label>To <input type="date" value={to} onChange={e => { setTo(e.target.value); setPages([]); }} /></label>
    </div>
    {error ? <div role="alert">{error} <button onClick={refresh}>Retry</button></div>
      : !data ? <p role="status">Loading activity…</p>
      : !groups.length && <p role="status">No matching events yet.</p>}
    {pages.length > 0 && <button onClick={() => changePage(pages.slice(0, -1))}>Newer events</button>}
    {groups.map(([id, items]) => {
      const s = sessions.find(item => item.id === id);
      return <section key={id}>
        <h3>{s ? <>{s.endedAt ? 'Session' : '● Active session'} · {local(s.startedAt)}</> : 'Session ' + id}</h3>
        {s?.deviceId && <p className="muted">Camera {s.deviceId.slice(-6)}{' '}
          {!deviceId && <Link to={'/watch?deviceId=' + encodeURIComponent(s.deviceId)}>Watch live</Link>}
        </p>}
        {items.map(event => <EventRow key={event.id} event={event} refresh={refresh}
          playing={playing === event.id} toggle={() => setPlaying(playing === event.id ? '' : event.id)} />)}
      </section>;
    })}
    {data && data.events.length > 100 && last && (!from || Date.parse(last.occurredAt) >= Date.parse(from + 'T00:00:00')) &&
      <button onClick={() => changePage([...pages, last.occurredAt])}>Older events</button>}
  </section>;
}

function EventRow({ event, playing, toggle, refresh }: {
  event: ActivityEvent;
  playing: boolean;
  toggle: () => void;
  refresh: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const base = '/api/events/' + encodeURIComponent(event.id);
  const poster = event.hasThumbnail ? base + '/thumbnail' : undefined;
  const detection = event.classification !== 'system';
  async function save(action: 'viewed' | 'favorite') {
    setBusy(true);
    setError('');
    try {
      await requestActivity(base + '/' + action, action === 'viewed' ? { method: 'POST' } : {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: !event.favorite }),
      });
      refresh();
    } catch {
      setError('Could not update event. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  return <article>
    <div className="row">
      {poster ? <img src={poster} loading="lazy" alt="" /> : <span className="noThumb">No preview</span>}
      <div>
        <strong>{labels[event.classification]}</strong>
        {detection && <span className={event.viewed ? 'muted' : 'newEvent'}> · {event.viewed ? 'Viewed' : 'Unviewed'}</span>}
        <div><time dateTime={event.occurredAt}>{local(event.occurredAt)}</time></div>
        <small>{event.durationMs === null ? 'Duration unknown' : event.durationMs / 1000 + ' s'}
          {' · '}{recordingLabels[event.recordingStatus]}</small>
        {event.confidence !== null && <div className="muted">{Math.round(event.confidence * 100)}% model score</div>}
      </div>
    </div>
    {Object.values(event.markers).some(count => count > 0) && (
      <small>Markers · {Object.entries(event.markers)
        .filter(([, count]) => count > 0)
        .map(([type, count]) => labels[type as keyof typeof labels] + ' × ' + count)
        .join(' · ')}</small>
    )}
    {playing && event.hasRecording && <video controls playsInline autoPlay poster={poster}
      src={base + '/recording'} onPlaying={() => { if (!event.viewed && !busy) void save('viewed'); }}
      onError={() => setError('Playback unavailable. Try downloading the clip.')} />}
    <div className="row">
      {event.hasRecording && <>
        <button className="primary" onClick={toggle}>{playing ? 'Close clip' : 'Play'}</button>
        <button disabled={busy} aria-pressed={event.favorite} onClick={() => void save('favorite')}>
          {event.favorite ? '★ Favorite' : '☆ Favorite'}
        </button>
        <a href={base + '/recording'} download={'doggocam-' + event.id + '.' + event.recordingExtension}>Download</a>
      </>}
      {detection && !event.viewed && <button disabled={busy} onClick={() => void save('viewed')}>Mark viewed</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </article>;
}

export function NotificationEvent() {
  const [params] = useSearchParams();
  const id = params.get('event');
  const [playing, setPlaying] = useState(false);
  const { data, error, refresh } = useActivity<{ event: ActivityEvent }>(
    id ? '/api/events/' + encodeURIComponent(id) : '',
  );
  return (
    <main className="page">
      <Link to="/history">All activity</Link>
      {!id ? <ActivityTimeline /> : (
        <section className="activity card">
          <h1>DoggoCam event</h1>
          {error ? (
            <div role="alert">{error} <Link to="/login">Sign in</Link> <button onClick={refresh}>Retry</button></div>
          ) : data ? (
            <EventRow event={data.event} playing={playing} toggle={() => setPlaying(!playing)} refresh={refresh} />
          ) : <p role="status">Loading event…</p>}
        </section>
      )}
    </main>
  );
}
