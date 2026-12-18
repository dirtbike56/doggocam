import { rtcConfig } from './rtcstats';
import { WhepError, type MediaSample, type PeerState, type Playback, type WhepPeer } from './whepViewer';

const ICE_CACHE_MS = 5 * 60_000;
const ICE_GATHER_MS = 1_000;

let iceCache: { servers: RTCIceServer[]; fetchedAt: number } | null = null;

async function loadIceServers(): Promise<RTCIceServer[]> {
  if (iceCache && Date.now() - iceCache.fetchedAt < ICE_CACHE_MS) return iceCache.servers;
  const response = await fetch('/api/media/ice', { credentials: 'include' });
  if (response.status === 401) throw new WhepError('unauthorized', 'Authentication required.');
  if (!response.ok) throw new WhepError('failed', 'ICE configuration unavailable.');
  const body = (await response.json()) as { iceServers: RTCIceServer[] };
  iceCache = { servers: body.iceServers, fetchedAt: Date.now() };
  return body.iceServers;
}

/** Waits for ICE gathering, but never long: the server side has a public host candidate. */
function waitForGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, ICE_GATHER_MS);
    function done() {
      window.clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }
    function onChange() {
      if (pc.iceGatheringState === 'complete') done();
    }
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

/** One WHEP receive session for a device, authenticated by the signed-in cookie. */
export function createWhepPeer(deviceId: string, onPeer: (peer: RTCPeerConnection | null) => void): WhepPeer {
  let pc: RTCPeerConnection | null = null;
  let sessionId: string | null = null;
  let closed = false;
  let trackCallback: (stream: MediaStream) => void = () => {};
  let stateCallback: (state: PeerState) => void = () => {};

  function releaseSession(): void {
    const id = sessionId;
    sessionId = null;
    if (!id) return;
    void fetch(`/api/media/whep/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
      keepalive: true,
    }).catch(() => {});
  }

  return {
    async negotiate() {
      const iceServers = await loadIceServers();
      if (closed) return;
      const peer = new RTCPeerConnection(rtcConfig(iceServers));
      pc = peer;
      onPeer(peer);
      const stream = new MediaStream();
      peer.addTransceiver('video', { direction: 'recvonly' });
      peer.addTransceiver('audio', { direction: 'recvonly' });
      peer.ontrack = (event) => {
        if (pc !== peer) return;
        stream.addTrack(event.track);
        if (stream.getTracks().length === 1) trackCallback(stream);
      };
      peer.onconnectionstatechange = () => {
        if (pc !== peer) return;
        const state = peer.connectionState;
        if (state === 'connected' || state === 'disconnected' || state === 'failed' || state === 'closed') {
          stateCallback(state);
        }
      };
      peer.oniceconnectionstatechange = () => {
        if (pc === peer && peer.iceConnectionState === 'failed') stateCallback('failed');
      };
      await peer.setLocalDescription(await peer.createOffer());
      await waitForGathering(peer);
      if (closed) return;
      const response = await fetch(`/api/media/whep?deviceId=${encodeURIComponent(deviceId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: peer.localDescription?.sdp ?? '',
        credentials: 'include',
      });
      if (response.status === 401) throw new WhepError('unauthorized', 'Authentication required.');
      // MediaMTX answers 404 while no camera is publishing.
      if (response.status === 404) throw new WhepError('offline', 'The camera is not publishing.');
      if (!response.ok) throw new WhepError('failed', `Media server answered HTTP ${response.status}.`);
      sessionId = response.headers.get('X-DoggoCam-WHEP-Session');
      if (!sessionId) throw new WhepError('failed', 'Missing media session ID.');
      const answer = await response.text();
      if (closed) {
        releaseSession();
        return;
      }
      await peer.setRemoteDescription({ type: 'answer', sdp: answer });
    },

    async stats(): Promise<MediaSample> {
      const report = await pc?.getStats();
      let framesDecoded: number | undefined;
      let audioBytes: number | undefined;
      let videoBytes = 0;
      report?.forEach((entry: Record<string, unknown>) => {
        if (entry.type === 'inbound-rtp' && (entry.kind ?? entry.mediaType) === 'audio') {
          if (typeof entry.bytesReceived === 'number') audioBytes = entry.bytesReceived;
        }
        if (entry.type === 'inbound-rtp' && (entry.kind === 'video' || entry.mediaType === 'video')) {
          videoBytes += Number(entry.bytesReceived ?? 0);
          if (typeof entry.framesDecoded === 'number') framesDecoded = entry.framesDecoded;
        }
      });
      return { framesDecoded, videoBytes, audioBytes };
    },

    onTrack(callback) {
      trackCallback = callback;
    },
    onState(callback) {
      stateCallback = callback;
    },
    close() {
      closed = true;
      const peer = pc;
      pc = null;
      onPeer(null);
      if (peer) {
        peer.ontrack = null;
        peer.onconnectionstatechange = null;
        peer.oniceconnectionstatechange = null;
        peer.close();
      }
      releaseSession();
    },
  };
}

export function videoPlayback(getVideo: () => HTMLVideoElement | null): Playback {
  // Audio can keep currentTime moving even when Safari stops presenting video.
  let frameTime = 0;
  let frameHandle: number | undefined;
  let attached: HTMLVideoElement | null = null;
  function observeFrame(video: HTMLVideoElement) {
    frameHandle = video.requestVideoFrameCallback((_, metadata) => {
      if (attached !== video) return;
      frameTime = metadata.mediaTime;
      observeFrame(video);
    });
  }

  return {
    attach(stream) {
      const video = getVideo();
      if (attached && frameHandle !== undefined) attached.cancelVideoFrameCallback(frameHandle);
      attached = null;
      frameHandle = undefined;
      frameTime = 0;
      if (!video) return;
      video.srcObject = stream;
      if (stream && typeof video.requestVideoFrameCallback === 'function') {
        attached = video;
        observeFrame(video);
      }
    },
    async play() {
      await getVideo()?.play();
    },
    position() {
      return attached ? frameTime : getVideo()?.currentTime ?? 0;
    },
    paused() {
      return getVideo()?.paused ?? true;
    },
  };
}
