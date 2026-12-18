export const labels = { bark: 'Barking', noise: 'Noise', motion: 'Motion', system: 'System' };
export type Filter = 'all' | Exclude<keyof typeof labels, 'system'>;

export interface Session {
  id: string;
  startedAt: string;
  endedAt: string | null;
  deviceId: string | null;
}

export interface ActivityEvent {
  id: string;
  sessionId: string;
  classification: keyof typeof labels;
  occurredAt: string;
  durationMs: number | null;
  confidence: number | null;
  favorite: boolean;
  viewed: boolean;
  hasRecording: boolean;
  hasThumbnail: boolean;
  recordingExtension: 'mp4' | 'webm' | null;
  recordingStatus: 'ready' | 'recording' | 'processing' | 'failed' | 'expired' | 'unavailable' | 'none';
  markers: Record<Exclude<keyof typeof labels, 'system'>, number>;
}

export interface Activity {
  events: ActivityEvent[];
  sessions: Session[];
  unviewed: number;
}

export function activityQuery(filter: Filter, sessionId: string, to: string, cursor?: string) {
  const query = new URLSearchParams({ limit: '101' });
  if (filter !== 'all') query.set('type', filter);
  if (sessionId) query.set('sessionId', sessionId);
  if (cursor) query.set('before', cursor);
  else if (to) query.set('before', new Date(to + 'T24:00:00').toISOString());
  return '/api/activity?' + query;
}

export function orderedSessions(sessions: Session[], deviceId?: string) {
  const rank = (s: Session) => s.endedAt ? 2 : s.deviceId === deviceId ? 0 : 1;
  return [...sessions].sort((a, b) =>
    rank(a) - rank(b) || Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

// The API cursor is exclusive. Keep ties together across page boundaries.
export function pageEvents(events: ActivityEvent[]) {
  const extra = events[100];
  if (!extra) return events;
  const boundary = events.findIndex(event => event.occurredAt === extra.occurredAt);
  return events.slice(0, boundary || 100);
}

export function groupEvents(events: ActivityEvent[], sessions: Session[], from: string) {
  const start = from ? Date.parse(from + 'T00:00:00') : -Infinity;
  const groups = new Map<string, ActivityEvent[]>(sessions.map(s => [s.id, []]));
  // The API returns newest first and limits session metadata to the latest 200.
  for (const event of events) {
    if (Date.parse(event.occurredAt) < start) continue;
    if (!groups.has(event.sessionId)) groups.set(event.sessionId, []);
    groups.get(event.sessionId)!.push(event);
  }
  return [...groups].filter(([, events]) => events.length);
}

export async function requestActivity(url: string, options: RequestInit = {}) {
  const response = await fetch(url, { credentials: 'include', cache: 'no-store', ...options });
  if (response.status === 401) throw new Error('Sign in to view activity.');
  if (response.status === 403) throw new Error('Access to this activity was denied.');
  if (!response.ok) throw new Error('Activity request failed. Please try again.');
  return response;
}
