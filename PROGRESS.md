# DoggoCam progress

## Audit findings and fixes

- The earlier count of 36 was the server package's test count, not the
  workspace total. The prior 71/73 reports used inconsistent snapshots and
  aggregation; no tests were removed or excluded in the current workspace.
- The end-to-end media audit found the previous WHIP/WHEP proxy was not
  connected to a production ingestion worker. Authenticated WHIP now starts an
  FFmpeg RTSP worker and server audio pipeline; WHEP, recording, and protected
  byte-range playback routes are connected.
- `barkClassifier.ts` is heuristic signal processing, not trained inference.
  The server path now uses local pretrained YAMNet ONNX inference; the heuristic
  stays an optional fallback. See [models/NOTICE.md](./models/NOTICE.md).
- Device sharing now uses explicit owner grants to viewer accounts. New
  viewer accounts can self-register; share/revoke APIs and the History UI use
  ownership checks without elevating the recipient's role.
- Fixed a recipient query that omitted device shares, repaired syntax/type
  errors in the incomplete media and recording changes, bounded FFmpeg's CSV
  segment list, made recording-size limits configurable, and switched the
  container from Alpine to Debian 13-based Node 24 for native ONNX compatibility.
- Authenticated camera QR links now point to the server-routed device viewer.
  Shared users can now join an authenticated signaling room for a separate
  audio-only talk-back peer; direct room-code P2P remains unchanged. Device
  access is checked before the signaling room is joined.
- WHEP session resources are tracked in SQLite and terminated through MediaMTX
  when a viewer releases the session or an owner revokes a share. Authorization
  and restart-persistence regression tests cover this path.
- Added date/type event filtering, recording thumbnails/downloads, notification
  preference controls, and a Home Assistant webhook setup guide.

## Current verification

The latest complete workspace suite passed **87 tests**:

- `packages/shared`: 4
- `packages/detection`: 16
- `apps/web`: 23
- `apps/server`: 44 (includes local ONNX inference, share/WHEP authorization,
  scheduled retention cleanup, durable notification cooldowns, and recording
  byte-range coverage)

`pnpm typecheck`, `pnpm test`, and `pnpm build` passed for the initial
integration-testing release. The rebuilt server previously started locally
and returned HTTP 200 from `/healthz`.
See
[TESTING.md](./TESTING.md) and [DEPLOYMENT_READINESS.md](./DEPLOYMENT_READINESS.md)
for exact automated and runtime verification boundaries.

## Remaining work / evidence gaps

- Docker/Compose and MediaMTX are unavailable in this environment. The image,
  internal RTSP session, WHIP/WHEP, synthetic encoded audio/video, generated
  MP4/thumbnail, and playback path have not been runtime-tested together.
- iPadOS 15.8.8 browser behavior, camera interruption/recovery, TURN/network
  paths, zero-viewer recording, multiple WHEP viewers, and bidirectional audio
  on the server-routed stream are unverified. Talk-back signaling and viewer
  authorization have regression tests, but browser/WebRTC runtime behavior
  still needs device testing.
- Automatic recording cleanup is opt-in via
  `RECORDING_CLEANUP_INTERVAL_MS` and defaults to disabled; no target LXC
  CPU/RAM/disk benchmark, media-service health probe, quota, or disk-full
  acceptance test has been completed.
- Notification cooldowns now persist in SQLite across server restarts, but
  webhook delivery is still best-effort without retry.
- YAMNet inference is real and local, but its Bark score is not calibrated for
  dog-monitoring conditions. Do not equate its score with a probability or
  claim validated bark accuracy.
Production readiness remains unclaimed until these independent runtime,
device, security, and reliability validations pass.
