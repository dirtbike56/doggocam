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

## Deployment troubleshooting log (LXC 140, 2026-12-14)

### Current symptom
iPad (192.168.0.143, iPadOS 15.8.8) shows a white page, even for `/healthz`;
no iPad request ever appears in Caddy's access log. Not yet resolved.

### Evidence collected
- Host `doggocam`, `/opt/doggocam`, 4 containers up, app healthy, no restarts.
  `curl` from the server over HTTPS/HTTP2 returns 200; cert has the IP SAN, is
  issued by the existing Caddy local CA (CA files untouched, 12 h leaf renewals
  work); TLS 1.2 and 1.3 both negotiate, with or without SNI.
- A metadata-only capture for 192.168.0.143 (`/root/diag/ipad.pcap`) saw **zero**
  packets from the iPad (not even ARP) while it was idle and not pingable, so no
  IP-conflict evidence exists either way.
- The previously shipped bundle passes an esbuild `--target=safari15` check and
  uses no APIs newer than Safari 15; a JS-syntax cause is therefore unlikely.
- Candidate client-side cause: `sw.js` answered *every* failed GET (including
  `/healthz`) with the cached app-shell HTML, which renders as a blank page when
  the network or JS is unavailable. This masks network failures as "white".
- Synthetic WebRTC (aiortc) publisher -> MediaMTX WHIP using only the
  `192.168.0.179:8189/udp` candidate: ICE completed; two concurrent WHEP viewers
  each received video + audio; MediaMTX advertises `192.168.0.179` correctly.
  This is a synthetic test only, **not** physical-device verification.

### Root causes confirmed (server side, found with a synthetic end-to-end run)
1. `mediaIngest.ts` passed `-rw_timeout` to FFmpeg's RTSP demuxer; Debian 13's
   FFmpeg 7 rejects it ("Option not found"), so server ingestion/recording never
   started and the worker retried forever. Fixed: `-timeout`.
2. The tsup bundle inlined `onnxruntime-node`, so YAMNet failed on every frame
   ("listSupportedBackends is not a function"); every audio frame was dropped
   silently. Unit tests passed because they run from source. Fixed by keeping
   `onnxruntime-node` external (the `external` option alone is overridden by
   `noExternal: [/.*/]`; the regex now excludes it). The error message is now
   logged (message only).

### Changes implemented
- `docker/diag/` + Caddyfile: framework-free diagnostics page at
  `http://192.168.0.179/diag/` and `https://192.168.0.179/diag/` (plain HTTP
  separates TCP/TLS problems from app problems; reports results to the Caddy
  log). Plain HTTP listener otherwise redirects (302) to HTTPS.
- `apps/web/public/boot.js`: visible startup error overlay (no more silent white
  page); `sw.js` v2: only navigations fall back to the shell.
- Vite `build.target` safari15; FFmpeg `-timeout`; tsup external onnxruntime-node.
- App image rebuilt and redeployed (`docker compose up -d --no-deps app`);
  volumes, Caddy CA and recordings untouched.

### Tests performed
| Item | Status |
| --- | --- |
| `pnpm typecheck` + `pnpm test` (87 tests: 4+16+23+44) | automatically tested, pass |
| Synthetic (aiortc) WHIP publish via the real authenticated app route, H.264+Opus | tested, synthetic only |
| WHIP/WHEP over only `192.168.0.179:8189/udp`; 2 concurrent WHEP viewers | tested, synthetic only |
| Server FFmpeg RTSP ingestion with **zero viewers**, rolling segments | tested, synthetic only |
| Real YAMNet inference inside the production bundle | tested (loads, scores; no bark audio tested) |
| Loud-noise event -> `noise` event, pre+post clip (~54 s), thumbnail, authenticated download, MP4 decodes (h264+aac) | tested, synthetic only |
| iPad/iPhone WHIP/WHEP, camera, 2-way audio, notifications, retention | **not physically verified** |

A throwaway second app instance with its own temp DB/recording dir was used for
the synthetic runs and removed; production DB and recordings were not touched.

### Packet capture / network findings
- `/root/diag/ipad.pcap` (headers only): the iPad is on the network (mDNS from
  192.168.0.143) but sent no TCP/UDP to ports 80/443 during the capture window.
- All 80 ARP replies for 192.168.0.179 came from `bc:24:11:38:a6:dd` only: no
  duplicate-IP evidence.

### Remaining blockers / exact next action
- iPad cause of the white page is **still unconfirmed** (no device interaction
  was possible). On the iPad open `http://192.168.0.179/diag/` (plain http), then
  `https://192.168.0.179/diag/`, then `https://192.168.0.179/`; the results
  are also logged by Caddy (`docker compose logs caddy | grep diag/r`).
- After that: physical WHIP/WHEP test, talk-back, notification/webhook test,
  extended unattended run, retention test, remote-access plan.
- Note: `/auth/register` is open; anyone on the LAN can create a viewer account.

### Update 2026-12-14 04:00 UTC: first iPad traffic observed
- Build cache pruned (`docker builder prune -f`): root disk 76% -> 41%; images,
  volumes, containers and recordings untouched.
- Capture replaced with a bounded, IP-independent one: `/root/diag/diag.pcap0-3`
  (5 MB x 4 rotating, headers only, 4 h limit), filtered to the LAN, to this server's
  ports 80/443/8189, DHCP and ARP. It does not depend on the iPad keeping 192.168.0.143.
- iPad (192.168.0.143, MAC 62:e3:b4:1f:e0:63, private address) was reachable again
  and, at 03:58:45-48, opened several TCP connections to 192.168.0.179:443.
  Each sent a ClientHello (517 B), received the server flight (~1.4 KB, includes
  the cert chain), ACKed it, then closed with FIN after 0.4-2 s **without sending
  any further TLS data**. Caddy logged no request. No traffic to port 80.
  => TCP works; the failure is in the TLS handshake on the client side
  (most likely the iPad not accepting the certificate chain), not in routing/IP conflict.
- Server side verified: leaf (SAN IP 192.168.0.179, valid to 12:21 UTC, renews automatically) chains
  correctly to the current root (`openssl verify` OK). Root: "Caddy Local Authority -
  2026 ECC Root", SHA-256 9B:94:6A:C2:23:25:EF:14:B9:16:92:28:61:1B:8A:84:6D:B6:F5:AA:EE:10:40:6B:A9:DA:7B:37:0B:90:78:CF.
- Not yet established: whether the root installed on the iPad matches that
  fingerprint, whether it is enabled under Certificate Trust Settings, and whether the iPad clock is correct.
