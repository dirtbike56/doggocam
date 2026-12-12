# Home Assistant notifications

DoggoCam can POST event webhooks to a Home Assistant webhook trigger. Set
`NOTIFICATION_WEBHOOK_URL` in the server's private `.env`, for example:

```text
NOTIFICATION_WEBHOOK_URL=http://homeassistant.local:8123/api/webhook/<long-random-id>
```

Treat the webhook ID as a secret, keep the endpoint on a trusted network, and
do not expose it in browser code or source control. The app sends JSON such as:

```json
{
  "kind": "bark",
  "recipientId": "user-uuid",
  "eventId": "event-uuid",
  "deviceId": "device-uuid",
  "sessionId": "session-uuid",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "score": 0.81
}
```

`kind` is `noise`, `bark`, or `disconnect`. Disconnect alerts include device,
session, and timestamp fields when available; they do not include media or
credentials. `recipientId` is the account UUID. The webhook is global, so a
Home Assistant automation should route each event to the intended household
notification service. User preferences and a per-recipient/per-kind cooldown
are enforced before delivery. Cooldown timestamps are stored in SQLite and
survive server restarts. Delivery is best-effort; failed webhook calls are
logged without including the URL or payload, and are not retried.

Example automation:

```yaml
alias: DoggoCam event notification
triggers:
  - trigger: webhook
    webhook_id: your-long-random-id
    allowed_methods:
      - POST
    local_only: true
conditions: []
actions:
  - action: notify.mobile_app_phone
    data:
      title: >-
        DoggoCam {{ trigger.json.kind | capitalize }}
      message: >-
        {% if trigger.json.kind == 'disconnect' %}
          A camera went offline.
        {% elif trigger.json.kind == 'bark' %}
          Bark detected.
        {% else %}
          Noise detected.
        {% endif %}
mode: queued
```

Replace the webhook ID and notification service with your own. Test the
automation with each `kind`, disabled preferences, duplicate events, an
unavailable Home Assistant endpoint, and a camera disconnect/reconnect. This
integration is an HTTP webhook, not browser push delivery; delivery retries
are not implemented.
