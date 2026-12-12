import { randomUUID } from 'node:crypto';
import type { SessionStore } from './sessionStore.js';

export interface TerminationResult {
  terminated: number;
  failed: number;
}

export class WHEPSessionRegistry {
  constructor(
    private readonly sessions: SessionStore,
    private readonly deliver: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  register(userId: string, deviceId: string, baseUrl: URL, location: string): string {
    const resourceUrl = new URL(location, baseUrl);
    const sessionPath = `${baseUrl.pathname.replace(/\/$/, '')}/`;
    if (
      !['http:', 'https:'].includes(baseUrl.protocol) ||
      resourceUrl.origin !== baseUrl.origin ||
      !resourceUrl.pathname.startsWith(sessionPath) ||
      baseUrl.username !== '' ||
      baseUrl.password !== '' ||
      resourceUrl.username !== '' ||
      resourceUrl.password !== ''
    ) {
      throw new Error('Media server returned an invalid WHEP session location');
    }

    const id = randomUUID();
    this.sessions.createWHEPSession(id, userId, deviceId, resourceUrl.toString());
    return id;
  }

  async terminateSession(
    id: string,
    userId: string,
    headers: HeadersInit = {},
  ): Promise<{ found: boolean; terminated: boolean }> {
    const session = this.sessions.getWHEPSession(id);
    if (!session || session.userId !== userId) return { found: false, terminated: false };
    const terminated = await this.terminate(session.resourceUrl, headers);
    if (terminated) this.sessions.deleteWHEPSession(id);
    return { found: true, terminated };
  }

  async terminateDeviceUser(
    deviceId: string,
    userId: string,
    headers: HeadersInit = {},
  ): Promise<TerminationResult> {
    const matches = this.sessions.listWHEPSessionsForUser(deviceId, userId);
    const result: TerminationResult = { terminated: 0, failed: 0 };
    for (const session of matches) {
      if (await this.terminate(session.resourceUrl, headers)) {
        this.sessions.deleteWHEPSession(session.id);
        result.terminated++;
      } else {
        result.failed++;
      }
    }
    return result;
  }

  private async terminate(resourceUrl: string, headers: HeadersInit): Promise<boolean> {
    try {
      const response = await this.deliver(resourceUrl, {
        method: 'DELETE',
        headers,
      });
      return response.ok || response.status === 404 || response.status === 410;
    } catch {
      return false;
    }
  }
}
