# DoggoCam testing

## Required workspace checks

Run from the repository root:

```text
pnpm typecheck
pnpm test
pnpm build
```

The current Vitest workspace has 87 tests: shared 4, detection 16, web 23,
server 44. The latest run used `pnpm test` from the workspace root.
Server coverage includes account
authentication, owner/share authorization (including authenticated signaling
joins and active WHEP termination), event persistence, media event-window
merging, recording storage and byte ranges, scheduled retention cleanup,
notification recipients and SQLite-persistent cooldowns, storage health, and
an actual local YAMNet ONNX inference on synthetic silence.

The media pipeline test injects deterministic classification to verify
viewer-independent event windows; it does not simulate encoded camera video,
RTSP/MediaMTX, FFmpeg remuxing, or prove that an MP4 is playable. The YAMNet
test verifies inference executes and returns a bounded score; it does not
validate bark accuracy.

## Manual/deployment checks still required

- Provision an administrator with a one-time `SETUP_TOKEN`; verify registration,
  login/logout, session expiry, rate limits, and authorized/unauthorized
  resource access through the deployed reverse proxy.
- With MediaMTX and FFmpeg running, publish synthetic audio/video through WHIP,
  disconnect every viewer, trigger noise and bark events, then verify the
  retained clip includes audio/video, is playable/downloadable, has a thumbnail,
  and is accessible only to the owner/shared users.
- Join and leave WHEP viewers during recording; verify recording continues and
  multiple viewers receive the same incoming stream without extra camera
  publications. Validate talk-back negotiation/audio, reconnects, and
  interrupted RTSP input.
- Test Home Assistant webhook delivery for each recipient preference, each
  event kind, cooldown behavior, offline transition, webhook failure, and
  restart behavior. Verify persisted cooldowns after a server restart and
  scheduled recording cleanup only when its opt-in interval is configured.
- On the target Debian 13 unprivileged Proxmox LXC, validate media/TURN firewall
  paths, reverse-proxy WebSocket upgrades, persistent-volume ownership,
  SQLite/recording restart recovery, cleanup, storage exhaustion, and CPU/RAM/
  disk usage under one and several cameras.
- Test Safari on iPadOS 15.8.8 for camera/microphone selection, dimming,
  wake-lock, interruptions, reconnect, browser lifecycle, and a long-running
  stream. Test bidirectional talk-back on the authenticated WHEP viewer as
  well as the existing legacy direct WebRTC path.

Do not treat skipped/unavailable runtime checks or unit-test success as
production acceptance.
