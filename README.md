# DoggoCam

DoggoCam is a self-hosted camera and monitoring application. The iPad/browser
camera captures audio/video; authenticated cameras publish one continuous
stream to the server for audio analysis, event recording, and viewing. Direct
room-code WebRTC remains as a compatibility path.

## Current architecture

```text
Camera capture
   ├── authenticated WHIP ──▶ private MediaMTX ──▶ FFmpeg RTSP ingest
   │                                               ├── RMS + local YAMNet
   │                                               └── rolling event MP4s
   └── room-code WebRTC compatibility ──▶ direct viewers / talk-back

Authenticated viewers ── WHEP ──▶ MediaMTX
Owners ── explicit device shares ──▶ viewer accounts
```

- Accounts use scrypt password hashes and HttpOnly sessions. The first
  administrator is provisioned with a one-time `SETUP_TOKEN`; viewer accounts
  can self-register.
- Camera owners can explicitly share devices with other accounts without
  granting administrator privileges.
- Server ingestion uses adaptive RMS noise detection and pretrained YAMNet
  bark classification. Bark scores are uncalibrated; the default threshold
  requires real-world calibration.
- Event recordings use a 15-second pre-event window, merge ongoing activity,
  and retain 30 seconds after the last activity. The server remuxes video and
  audio, generates thumbnails, and protects playback with ownership checks.
- Event history includes session chronology, type/date filtering, playback,
  thumbnails, and downloads. Notification preferences can route noise, bark,
  and offline alerts to a Home Assistant webhook.

## Important limitations

The server-side media path is implemented but has **not** been runtime-tested
with MediaMTX/FFmpeg or on the target deployment. The server-routed WHEP viewer
does not yet support talk-back; two-way talk is available on the legacy direct
WebRTC path. YAMNet has not been calibrated against representative dog and
household audio. iPadOS 15.8.8 compatibility, deployment resource usage,
network/TURN behavior, disk exhaustion, and long-duration reliability are
unverified. Do not treat this repository as production-ready without those
checks.

See [DEPLOYMENT_READINESS.md](./DEPLOYMENT_READINESS.md) for audited status,
[ARCHITECTURE.md](./ARCHITECTURE.md) for implementation details,
[ROADMAP.md](./ROADMAP.md) for remaining work, and
[TESTING.md](./TESTING.md) for local and deployment checks.

## Development

Requirements: Node.js 22.5+ and pnpm 10.

```text
pnpm install
pnpm dev
pnpm typecheck
pnpm test
pnpm build
```

`pnpm dev` starts the web app and signaling server. For account features,
configure `.env` and set `SETUP_TOKEN` only for first-admin provisioning.
Server-side media ingestion additionally requires MediaMTX and FFmpeg.

## Docker deployment

The Compose stack includes the app, MediaMTX, coturn, and Caddy. Review
[DEPLOYMENT.md](./DEPLOYMENT.md) before starting it: web, media, and TURN
listeners default to loopback, the recording directory must be mounted with correct
unprivileged-container ownership, and network/firewall configuration requires
operator review.

## Project layout

- `apps/web`: React/Vite camera, viewer, account, and history UI.
- `apps/server`: Hono signaling/API server, SQLite persistence, FFmpeg media
  ingestion, YAMNet inference, and notifications.
- `packages/shared`: signaling schemas and room-code utilities.
- `packages/detection`: browser-independent detection algorithms.
- `models`: pinned YAMNet ONNX weights and attribution.

## Attribution and license

DoggoCam builds on the upstream
[BabyMon](https://github.com/ramnique/babymon) project. The repository's MIT
license is retained; third-party model attribution and terms are in
[models/NOTICE.md](./models/NOTICE.md).
