# Changelog

## Unreleased

- Fixed the root `pnpm dev` command by selecting the web and server workspace
  packages by name instead of an unmatched path filter.
- Added persistent architecture, deployment, testing, security, roadmap, and
  progress documentation.
- Added SQLite session lifecycle persistence, administrator account/session
  authentication, protected session-history endpoints, and baseline security
  headers.
- Added the initial DoggoCam sign-in page and durable Compose database volume.
- Added protected event metadata and storage-health endpoints with separate
  database and recordings volumes.
- Added a tested rolling media-buffer primitive for future camera-side event
  recording.
- Added authenticated bounded WebM recording upload/read boundaries with
  atomic storage.
- Added configurable age-based recording cleanup with a seven-day default.
- Added an installable PWA manifest and production-only offline shell fallback.
- Added validated camera-originated event signaling and session persistence.
- Added camera-side adaptive general-noise event emission with throttling.
- Added authenticated WHIP/WHEP proxying to internal MediaMTX and an FFmpeg
  RTSP ingestion worker that analyzes audio and remuxes event clips server-side.
- Added local YAMNet ONNX bark inference, model attribution, thumbnails,
  range-aware MP4 playback, and zero-viewer event-window pipeline tests.
- Added persistent device ownership, viewer self-registration, explicit
  owner-controlled camera sharing/revocation, and recipient-aware notifications.
- Added History controls for sharing, notification preferences, chronological
  session history, event filtering, playback, and downloads.
- Added Debian 13 Compose deployment guidance, Home Assistant webhook setup,
  and a deployment-readiness report that records unverified runtime blockers.
