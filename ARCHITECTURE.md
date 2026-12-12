# DoggoCam architecture

## Workspace

- `apps/web`: React/Vite camera, viewer, account, and event-history UI.
- `apps/server`: Hono control plane, WebSocket signaling, SQLite persistence,
  notification delivery, and FFmpeg media ingestion.
- `packages/shared`: validated signaling messages and room-code utilities.
- `packages/detection`: browser-independent adaptive noise and heuristic bark
  fallback algorithms.
- `models`: the pinned YAMNet ONNX model and its attribution notice.

## Media flow

Authenticated camera sessions publish one continuous audio/video WebRTC stream
to the private MediaMTX WHIP endpoint through `/api/media/whip`. MediaMTX
exposes RTSP only on the internal Compose network. After the WHIP response is
accepted, `MediaIngestManager` starts one FFmpeg process per camera. It copies
encoded audio/video into short Matroska segments, decodes mono 16 kHz audio for
analysis, retries interrupted RTSP connections with bounded backoff, and does
not depend on viewer connections.

The server runs adaptive RMS noise detection and local CPU YAMNet bark
classification on one-second audio frames. A detected noise/bark event opens
one merged recording window with 15 seconds of pre-event media, ongoing
activity, and 30 seconds after the last activity. FFmpeg remuxes the selected
segments to MP4, copies video, encodes synchronized audio as AAC, and generates
a JPEG thumbnail. Clips and SQLite event/session metadata are stored
separately. Authenticated WHEP viewers use `/api/media/whep`; recordings are
served through owner/share-authorized HTTP routes with byte-range support.

Room-code WebRTC remains as a compatibility path and continues to support
two-way talk. The server-routed WHEP viewer currently does **not** support
talk-back. Camera capture, camera/microphone selection, dimming, wake-lock,
and interruption recovery stay browser-side. The camera does not persist
recordings or run bark inference.

The FFmpeg segment muxer cuts on keyframes; exact segment duration therefore
depends on camera keyframe cadence. No transcoding is applied to video.
Audio is encoded to AAC for MP4/Safari playback. The maximum clip size is
configurable with `RECORDING_MAX_BYTES`; an over-limit clip is discarded rather
than served as a misleading partial recording.

## Accounts and ownership

The first administrator is provisioned with the one-time `SETUP_TOKEN`.
Further accounts can self-register as viewer-role users. Passwords use
Node.js scrypt; opaque session tokens are stored as SHA-256 digests and sent in
HttpOnly, SameSite cookies (Secure in production). Registration, setup, and
login share an IP-based rate limiter.

Monitoring sessions are associated with the authenticated camera owner and a
stable device UUID. A device owner can explicitly share with another existing
account by email; sharing does not change the recipient's role. Sessions,
events, recordings, thumbnails, and WHEP access check ownership or an active
device share. Administrators can inspect control-plane resources. Room-code
access remains a separate explicit compatibility credential.

## Persistence, notifications, and limits

SQLite metadata uses `DATABASE_PATH`; media and scratch segments use
`RECORDINGS_DIR` and `MEDIA_BUFFER_DIR`. Docker Compose mounts recordings at
`RECORDINGS_HOST_PATH`, independently of the SQLite volume. Recording cleanup
is available to administrators and can be scheduled with
`RECORDING_CLEANUP_INTERVAL_MS`; scheduling is disabled by default to avoid
deleting media without an explicit operator choice. Notification cooldowns are
stored in SQLite and survive process restarts. Authenticated WHEP sessions are
also associated with their account and device in SQLite; browser release or
owner share revocation asks MediaMTX to terminate the upstream session.
Storage health reports filesystem capacity, but no per-user quota or disk-full
load test is implemented.

Per-user preferences control noise, bark, and disconnect alerts. A single
optional `NOTIFICATION_WEBHOOK_URL` delivers Home Assistant-compatible JSON
webhooks, addressed by recipient ID. Cooldowns are persisted per
recipient/kind. Delivery is best-effort and errors are logged without event
details or media.

## Bark model

Production server ingestion uses pretrained YAMNet via ONNX Runtime. The model
is local and CPU-only, with one intra-op and one inter-op thread. The default
`BARK_SCORE_THRESHOLD=0.25` applies to uncalibrated AudioSet class scores; it
is an initial operating value, not a probability or a validated household
threshold. The heuristic bark algorithm remains only as an optional fallback.
See [models/NOTICE.md](./models/NOTICE.md) for source, license, model hash,
resource notes, and calibration caveats.

## Deployment and validation boundaries

Compose keeps MediaMTX control and RTSP listeners on the private network.
Caddy, MediaMTX ICE UDP, and coturn listeners default to loopback binding; an
operator must deliberately set interface addresses and firewall rules for
remote access. The container uses
the Debian 13-based Node 24 image to match the deployment target and support
the native ONNX Runtime module.

Unit tests exercise authorization, range playback, synthetic audio event
windows, notification cooldowns, and actual local YAMNet inference. This
environment has not run Docker/MediaMTX or FFmpeg media integration, so
playable end-to-end clips, network behavior, CPU/RAM benchmarks, target disk
behavior, iPadOS 15.8.8 operation, and long-duration reliability are not
verified. Do not claim production readiness without that evidence.
