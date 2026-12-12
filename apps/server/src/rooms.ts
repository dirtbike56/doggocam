import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { MAX_VIEWERS } from '@babymon/shared';

export interface PeerSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Room {
  /** sha256 of the room code — the raw code is never stored server-side. */
  codeHash: Buffer;
  sessionId: string;
  ownerUserId: string | null;
  deviceId: string | null;
  camera: PeerSocket;
  viewers: Map<string, PeerSocket>;
  viewerModes: Map<string, 'direct' | 'talkback'>;
}

function hashCode(code: string): Buffer {
  return createHash('sha256').update(code).digest();
}

export type JoinResult =
  | { ok: true; peerId: string; room: Room }
  | { ok: false; reason: 'bad-code' | 'full' };

/**
 * Ephemeral room registry. Rooms exist only while a camera socket holds them;
 * nothing survives a restart. Keyed by sha256(code) so lookups never touch
 * raw codes, and membership checks compare digests in constant time.
 */
export class RoomRegistry {
  private rooms = new Map<string, Room>();

  /**
   * Camera claims a room. If the code is already hosted, the previous camera
   * is replaced (phone rebooted / page refreshed) and existing viewers are
   * kept so the new camera can re-offer to them.
   */
  host(
    code: string,
    camera: PeerSocket,
    ownerUserId: string | null = null,
    deviceId: string | null = null,
  ): { room: Room; replacedCamera: PeerSocket | null } {
    const codeHash = hashCode(code);
    const key = codeHash.toString('hex');
    const existing = this.rooms.get(key);
    if (existing) {
      if (existing.ownerUserId !== ownerUserId || existing.deviceId !== deviceId) {
        throw new Error('room is already claimed by another camera');
      }
      const replaced = existing.camera;
      existing.camera = camera;
      return { room: existing, replacedCamera: replaced };
    }

    const room: Room = {
      codeHash,
      sessionId: randomUUID(),
      ownerUserId,
      deviceId,
      camera,
      viewers: new Map(),
      viewerModes: new Map(),
    };
    this.rooms.set(key, room);
    return { room, replacedCamera: null };
  }

  isClaimedBy(code: string, ownerUserId: string | null, deviceId: string | null): boolean {
    const room = this.rooms.get(hashCode(code).toString('hex'));
    return !room || (room.ownerUserId === ownerUserId && room.deviceId === deviceId);
  }

  join(code: string, viewer: PeerSocket): JoinResult {
    const codeHash = hashCode(code);
    const room = this.rooms.get(codeHash.toString('hex'));
    if (!room || !timingSafeEqual(room.codeHash, codeHash)) {
      return { ok: false, reason: 'bad-code' };
    }
    return this.addViewer(room, viewer, 'direct');
  }

  joinDevice(deviceId: string, viewer: PeerSocket): JoinResult {
    const room = [...this.rooms.values()].find((candidate) => candidate.deviceId === deviceId);
    if (!room) return { ok: false, reason: 'bad-code' };
    return this.addViewer(room, viewer, 'talkback');
  }

  private addViewer(room: Room, viewer: PeerSocket, mode: 'direct' | 'talkback'): JoinResult {
    if (room.viewers.size >= MAX_VIEWERS) return { ok: false, reason: 'full' };
    const peerId = randomUUID();
    room.viewers.set(peerId, viewer);
    room.viewerModes.set(peerId, mode);
    return { ok: true, peerId, room };
  }

  /** Re-key a room under a fresh code. Caller kicks the viewers. */
  regenerate(room: Room, newCode: string): void {
    this.rooms.delete(room.codeHash.toString('hex'));
    room.codeHash = hashCode(newCode);
    room.viewers.clear();
    room.viewerModes.clear();
    this.rooms.set(room.codeHash.toString('hex'), room);
  }

  /** Remove a room entirely (camera gone). */
  close(room: Room): void {
    this.rooms.delete(room.codeHash.toString('hex'));
  }

  removeViewer(room: Room, peerId: string): void {
    room.viewers.delete(peerId);
    room.viewerModes.delete(peerId);
  }

  get size(): number {
    return this.rooms.size;
  }
}
