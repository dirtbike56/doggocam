# DoggoCam security

## Current controls

- Room codes remain explicit credentials for the direct WebRTC compatibility
  path. Authenticated device viewing uses owner/share authorization.
- Login uses scrypt password hashes and opaque random session tokens stored as
  SHA-256 digests. Cookies are HttpOnly and SameSite=Strict, with Secure set in
  production. Initial administrator provisioning requires `SETUP_TOKEN`.
- New accounts are viewer-role only. Owners grant access to existing accounts
  without elevating privileges. Session/event/recording/thumbnail and WHEP
  requests check ownership or a device share.
- Signaling messages are schema-validated. Authentication/setup/registration
  requests have an in-process IP rate limiter. Security headers include CSP,
  frame protection, MIME sniffing protection, and camera/microphone policy.
- MediaMTX control/RTSP ports are private to the Compose network. Caddy, ICE,
  and TURN listeners default to loopback. Recordings are served only through
  protected routes and stored separately from SQLite metadata.
- Room codes, credentials, tokens, and media are not written to logs.
- WHEP resource URLs are stored with the viewer/device association in SQLite.
  Viewer release and owner share revocation proxy a DELETE to MediaMTX; failed
  upstream termination is reported rather than silently treated as success.

## Deployment requirements

- Serve the application and WebSocket endpoint over HTTPS/WSS.
- Keep `TURN_SECRET`, `SETUP_TOKEN`, proxy credentials, and webhook paths in a
  secret store or private environment file; remove `SETUP_TOKEN` after setup.
- Apply an external rate limit if using multiple app instances; the in-process
  limiter is not shared across replicas and trusts the configured reverse
  proxy's client IP header.
- Bind media/TURN UDP services only to the required interface and restrict
  them with host/LXC firewall rules. Do not expose MediaMTX HTTP or RTSP.
- Treat the recording volume as sensitive household data; restrict host
  permissions and include it in private backup/retention policies.
- Keep `NOTIFICATION_WEBHOOK_URL` on a trusted network. The server makes
  outbound requests to this configured URL; do not allow untrusted users to
  configure it.

## Remaining security work

- Public viewer self-registration has no email verification or recovery flow;
  protect the deployment with appropriate network access and monitoring.
- Verify MediaMTX WHEP DELETE behavior against the deployed version and confirm
  revocation ends an already-playing browser stream.
- Review webhook egress/SSRF policy, concurrent login and account controls,
  backups, filesystem exhaustion, reverse-proxy trust, and host-level UID
  mapping in the target deployment.
- No formal penetration test or deployed security review has been completed.
