# DoggoCam deployment

## Local development

1. Install Node.js 22.5+ and pnpm 10 (`node:sqlite` is required).
2. Run `pnpm install`.
3. Copy `.env.example` to `.env`; set a high-entropy `TURN_SECRET`.
4. Run `pnpm dev`.

The web app runs on port 5173 and proxies signaling/health to port 8080.
Server-side ingestion is active only for authenticated cameras and a running
MediaMTX service.

## Debian 13 in an unprivileged Proxmox LXC

This is a deployment procedure, not evidence that the target has been tested.
Keep Proxmox/network administration and external firewall changes with the
operator.

1. Create a Debian 13 unprivileged LXC with 2 CPU cores, 1024 MiB RAM, and
   512 MiB swap. Enable Docker-compatible nesting and keyctl features in the
   Proxmox LXC configuration. Install Docker Engine and the Docker Compose v2
   plugin inside the container using Docker's official Debian instructions.
2. Attach a dedicated recording-storage filesystem to the Proxmox host, then
   bind-mount it into the LXC (for example at `/srv/doggocam-recordings`).
   Ensure the bind mount is persistent across LXC restarts. For an unprivileged
   container, set host ownership using the container's actual UID/GID mapping;
   the container's `node` user (UID/GID 1000) must be able to create and remove
   files. Do not assume host UID 1000 maps directly.
3. Check out DoggoCam inside the LXC and create `.env` from `.env.example`.
   Set `PUBLIC_HOST`, a random `TURN_SECRET`, `RECORDINGS_HOST_PATH` to the
   mounted path, and a one-time `SETUP_TOKEN`. Set `WEB_BIND_ADDRESS`,
   `MEDIA_BIND_ADDRESS`, and `TURN_BIND_ADDRESS` to loopback initially. Set
   any Home Assistant webhook URL and bark threshold deliberately. Never commit
   `.env`. Leave the
   container path overrides commented unless they point inside the mounted
   `/data` and `/recordings` volumes.
4. Build and start the stack:

   ```text
   docker compose build
   docker compose up -d
   docker compose ps
   docker compose logs --tail=100 app mediamtx coturn caddy
   ```

5. Confirm the app health check is healthy, then create the initial
   administrator from the LXC shell. The setup token stays inside the app
   container; neither password nor token is included in command arguments:

   ```sh
   read -r -p "Administrator email: " ADMIN_EMAIL
   read -r -s -p "Administrator password (at least 12 characters): " ADMIN_PASSWORD
   printf '\n'
   printf '%s\n%s\n' "$ADMIN_EMAIL" "$ADMIN_PASSWORD" | docker compose exec -T app node -e '
   let input = "";
   process.stdin.setEncoding("utf8");
   process.stdin.on("data", chunk => input += chunk);
   process.stdin.on("end", async () => {
     const [email, password] = input.split("\n");
     try {
       const response = await fetch("http://127.0.0.1:8080/auth/setup", {
         method: "POST",
         headers: { "Content-Type": "application/json", "X-Setup-Token": process.env.SETUP_TOKEN || "" },
         body: JSON.stringify({ email, password })
       });
       console.log(`Administrator setup: HTTP ${response.status}`);
       if (!response.ok) process.exitCode = 1;
     } catch {
       console.error("Administrator setup request failed.");
       process.exitCode = 1;
     }
   });'
   unset ADMIN_EMAIL ADMIN_PASSWORD
   ```

   Check for HTTP 201. Remove `SETUP_TOKEN` from `.env` and recreate the app
   with `docker compose up -d --force-recreate app`. Create viewer accounts and
   share devices from the authenticated History page.
6. Configure HTTPS and DNS through Caddy. MediaMTX WHIP/WHEP HTTP and RTSP
   remain internal to Compose. The Compose defaults bind Caddy, MediaMTX ICE
   UDP 8189, and coturn listeners to loopback, so other devices will not work
   until the operator explicitly chooses reachable interface addresses and
   firewall rules. Do not use `0.0.0.0` as a shortcut. Caddy's public
   certificate issuance also requires a reachable, correctly configured
   hostname and applicable challenge ports.
7. Test local and remote camera publishing, WHEP playback, forced TURN relay,
   reverse-proxy WebSocket upgrades, restart recovery, storage exhaustion, and
   recording retention before relying on the service.

### Compose resource and port notes

- Initial container limits: app 512 MiB/1 CPU, MediaMTX 192 MiB/0.5 CPU,
  coturn 64 MiB/0.25 CPU, and Caddy 64 MiB/0.25 CPU. These sum to 2 CPU and
  832 MiB; retain the remaining memory for Docker and the LXC OS. Benchmark
  rather than treating these limits as measured requirements.
- `app_data` persists SQLite metadata. `RECORDINGS_HOST_PATH` is a separate
  bind-mounted media volume. Buffer segments are scratch files under
  `MEDIA_BUFFER_DIR` within the recording volume.
- Caddy binds TCP 80/443 and UDP 443 for HTTP/3 to `WEB_BIND_ADDRESS` (loopback
  by default). coturn uses UDP/TCP 3478 and relay ports UDP 49160–49200.
  MediaMTX uses UDP 8189 for WebRTC ICE.
  Expose only the ports and interfaces required by the chosen network topology;
  HTTPS, TURN, and media transport require separate firewall review.
- Compose restart policies are `unless-stopped`. The app has an HTTP health
  check. MediaMTX does not yet have a validated container health probe.
- Node 24 on Debian 13 is used for built-in `node:sqlite` and native ONNX
  Runtime compatibility. FFmpeg is installed in the production image.

## Persistence, backup, and cleanup

- SQLite is stored at `DATABASE_PATH` (Compose default `/data/doggocam.sqlite`)
  on `app_data`. Stop the app or use a consistent SQLite backup method so WAL
  data is included.
- Recordings and thumbnails are stored on `RECORDINGS_HOST_PATH`. Protect and
  back up this data separately; it can contain sensitive household media.
- `RECORDING_RETENTION_DAYS` configures the retention policy used by the
  authenticated cleanup endpoint and optional scheduled cleanup.
  `RECORDING_CLEANUP_INTERVAL_MS` accepts `0` (the default, disabled) or an
  interval of at least one minute. Choose a retention duration deliberately
  before enabling automatic deletion.
- Monitor free space on the recording filesystem. No per-user quota or
  disk-full recovery benchmark is implemented yet.

## Home Assistant notifications

See [NOTIFICATIONS.md](./NOTIFICATIONS.md) for the webhook payload and example
automation. Store the webhook URL only in `.env`; it can contain a bearer-like
secret path.

## Production-readiness gate

Physical iPadOS 15.8.8 testing, a running MediaMTX/FFmpeg synthetic-media
exercise, authenticated playback, remote ICE/TURN, resource measurements,
disk exhaustion, backup/restore, and extended reliability are still required.
See [DEPLOYMENT_READINESS.md](./DEPLOYMENT_READINESS.md). Do not describe the
application as production-ready before those checks have evidence.
