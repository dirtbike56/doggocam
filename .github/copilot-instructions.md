# DoggoCam contributor instructions

## Project shape

DoggoCam is a pnpm workspace containing:

- `apps/web`: React, Vite, and TypeScript client
- `apps/server`: Hono signaling server
- `packages/shared`: shared signaling types and room-code utilities
- `packages/detection`: browser-independent detection algorithms

The current implementation is a browser WebRTC monitor derived from the
upstream BabyMon project. The target architecture is server-side media
ingestion, analysis, recording, and event management. Keep the iPad lightweight:
it captures one continuous WebRTC stream, reports health, and handles talk-back;
do not add persistent browser recording or ML inference. Preserve the existing
room-code/WebRTC behavior while the server media path is introduced.

## Required checks

Run these commands from the repository root before handing off changes:

```text
pnpm typecheck
pnpm test
pnpm build
```

Use `pnpm dev` for local development. It starts the server and web app
together.

## Engineering conventions

- Keep TypeScript strict and avoid unnecessary type assertions.
- Validate signaling input at the server boundary.
- Do not log room codes, credentials, tokens, or media contents.
- Keep media peer-to-peer where possible; signaling must not persist media.
- Prefer a single server-ingested stream distributed to authenticated viewers;
  avoid redundant streams and transcoding unless required for compatibility.
- Keep server recording bounded: 15-second pre-event buffer, event duration,
  and 30-second post-event retention, with configurable persistent storage.
- Server-side processing must tolerate zero viewers, reconnects, and bounded
  CPU/memory/disk resources. Do not expose media services publicly.
- Authenticated cameras publish one continuous WHIP stream to internal
  MediaMTX; server FFmpeg ingestion handles audio analysis, rolling event
  recordings, thumbnails, and playback. Preserve direct room-code WebRTC as a
  compatibility path until the server path is validated.
- Bark inference belongs on the server and must use a genuinely trained local
  model. Keep heuristic bark detection labeled as a fallback, and do not call
  uncalibrated model scores probabilities.
- Authorize every session, event, recording, thumbnail, and device stream by
  owner or explicit device share. Sharing must not require shared credentials
  or granting administrator role.
- Keep media and TURN listeners private by default; document any required
  network bindings and firewall ports instead of silently publishing services.
- Store configuration in environment variables and update `.env.example` when
  adding a required variable.
- Add focused tests for new behavior and preserve existing upstream
  attribution and licensing.
- Do not claim iPadOS, background capture, recording, notifications, or
  production readiness without device or deployment evidence.
- A passing unit suite does not prove WHIP/MediaMTX/FFmpeg playback, target
  CPU/RAM/disk behavior, iPadOS compatibility, or unattended reliability.
  Record those separately in `DEPLOYMENT_READINESS.md`.
