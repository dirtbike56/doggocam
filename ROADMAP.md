# DoggoCam roadmap

## Status key

- `[x]` implemented and locally verified
- `[~]` implemented in part; integration or target validation remains
- `[ ]` not implemented

## Foundation and access

- `[x]` pnpm workspace, React/Vite client, Hono server, shared signaling types,
  room-code WebRTC, TURN credentials, and direct-viewer talk-back.
- `[x]` Account setup, login/logout, scrypt password hashes, opaque sessions,
  self-registration for viewer accounts, request throttling, and security
  headers.
- `[x]` Persistent SQLite session/event metadata, ownership checks, explicit
  owner-controlled device sharing, protected history and recording endpoints,
  and range-aware playback.
- `[~]` Active WHEP connection revocation is wired to MediaMTX DELETE and
  session references persist in SQLite across app restarts. Automated tests
  pass; behavior against the deployed MediaMTX/browser combination remains
  unverified.
- `[~]` Authenticated WHEP viewers can join a separate, access-checked
  signaling peer for talk-back. Shared/unauthorized join behavior is tested;
  browser-level negotiation, audio, and iPadOS behavior still need runtime
  validation. Direct room-code WebRTC remains unchanged.

## Server-side media and events

- `[~]` Authenticated WHIP publishing into internal MediaMTX and WHEP viewing
  are wired. FFmpeg RTSP ingestion, bounded-retry audio processing, segment
  selection, MP4 remuxing, and thumbnail generation are connected in code.
  Docker/MediaMTX/FFmpeg runtime integration has not been run here.
- `[~]` 15-second pre-event selection, merged activity, 30-second post-event
  retention, stream-copy video, AAC audio, and configurable clip-size bounds
  are implemented. Synthetic unit coverage exists; independently playable
  end-to-end media and keyframe-boundary behavior still require verification.
- `[x]` Adaptive RMS noise detection and local pretrained YAMNet bark inference
  are used by the server ingest pipeline. The optional heuristic fallback is
  identified as heuristic, not trained ML.
- `[~]` YAMNet's AudioSet score threshold is configurable through
  `BARK_SCORE_THRESHOLD`; the default 0.25 has not been calibrated against
  representative dog/household recordings or benchmarked on the target CPU.
- `[~]` Event history includes chronological/date/type filtering, protected
  MP4/WebM playback, byte ranges, download links, and event thumbnails when
  generated. End-to-end generated clips have not been runtime-tested.
- `[~]` Event and offline notifications support independent account recipients,
  separate noise/bark/disconnect preferences, per-kind cooldowns, and an
  optional Home Assistant webhook. Cooldowns persist in SQLite. Web Push and
  webhook delivery retries are not implemented.

## Deployment and acceptance

- `[~]` Debian 13-based Node image, FFmpeg, ONNX model, SQLite/recording
  persistence, restart policies, app health check, resource limits, and
  loopback-default media/TURN bindings are configured. Docker build and Compose
  runtime validation are unavailable in this environment.
- `[~]` Recording retention cleanup and filesystem capacity reporting exist;
  scheduled cleanup is configurable and opt-in (disabled by default).
  Per-camera quotas, disk-full recovery, and target-storage exhaustion tests
  remain.
- `[ ]` Physical iPadOS 15.8.8 testing: capture compatibility, interruptions,
  reconnection, background behavior, camera selection, and long-duration
  operation.
- `[ ]` Debian 13 unprivileged Proxmox LXC deployment, public-network/TURN
  configuration, multi-viewer streaming, resource benchmark, backup/restore,
  and extended unattended reliability testing.
- `[ ]` Security review and deployment acceptance based on a running target
  environment.

Do not mark the application production-ready until the remaining runtime and
device acceptance items have evidence. See [DEPLOYMENT_READINESS.md](./DEPLOYMENT_READINESS.md).
