# MagniVision Third-Party Integration Guide (OpenAPI & Webhooks)

This guide explains how external systems (ERP, POS, BI, alerting platforms) consume MagniVision's REST API and receive real-time webhook notifications.

---

## 1. Interactive OpenAPI Documentation

MagniVision publishes a dedicated Integration OpenAPI specification containing only stable integration endpoints (`cameras`, `camera-status`, `usecases`, `events`, `intervals`, `reports/*`, and `webhooks/*`):

- **Interactive Swagger UI:** `GET /api/integration-docs`
- **OpenAPI JSON:** `GET /api/integration-docs-json`
- **Static repository copy:** [`apps/api/openapi-integration.json`](../apps/api/openapi-integration.json)

Access is controlled by `SWAGGER` (`ZOO_SWAGGER` in `deploy/.env`):

| `SWAGGER` mode | `/api/integration-docs*` | `/api/docs*` (Full API) |
|---|---|---|
| `off` | `404` | `404` |
| `superadmin` | `MANAGER` or `SUPERADMIN` session / API token | `SUPERADMIN` only |
| `public` | Public (development only) | Public (development only) |

---

## 2. Authentication (API Tokens)

Create an API token as `SUPERADMIN` via `POST /api/v1/api-tokens` and send it as a Bearer header:

```http
Authorization: Bearer zv_...
```

- **`USER` token (recommended for read-only consumers):** can read cameras, live camera status, use-case catalog, events, intervals, reports, and download event snapshots (`/media/snapshots/...`). Cannot mutate resources or manage webhooks.
- **`MANAGER` / `SUPERADMIN` token:** can additionally create, update, rotate secrets, test, and inspect webhook endpoints (`/api/v1/webhooks/*`) and open `/api/integration-docs`.

### Fetching Event Snapshots

Webhook payloads and `GET /api/v1/events` return a relative `snapshotUrl` (e.g. `/media/snapshots/cam_gate_01/2026-12-03/evt_....jpg`). Prepend your MagniVision base URL and attach your Bearer token:

```bash
curl -H "Authorization: Bearer zv_your_token" \
  https://magnivision.local/media/snapshots/cam_gate_01/2026-12-03/evt_01.jpg \
  -o snapshot.jpg
```

---

## 3. Managing Webhooks

All webhook endpoints live under `/api/v1/webhooks` and require role `MANAGER` or `SUPERADMIN`.

| Method & Path | Description |
|---|---|
| `GET /api/v1/webhooks` | List configured webhook endpoints (never returns secrets) |
| `GET /api/v1/webhooks/:id` | Get a single endpoint |
| `POST /api/v1/webhooks` | Create an endpoint; returns signing `secret` **once** (auto-generated `whsec_...` if omitted) |
| `PATCH /api/v1/webhooks/:id` | Update URL, filters, enabled flag, timeout, or replace secret |
| `DELETE /api/v1/webhooks/:id` | Delete an endpoint and its delivery history (`204`) |
| `POST /api/v1/webhooks/:id/rotate-secret` | Generate and activate a new signing `secret` (returned **once**) |
| `POST /api/v1/webhooks/:id/test` | Fire one synchronous `webhook.test` delivery and return `{ delivered, deliveryId, httpStatus, latencyMs, error }` |
| `GET /api/v1/webhooks/:id/deliveries` | Cursor-paginated delivery log (`limit`, `cursor`, optional `status=DELIVERED\|FAILED`; 7-day retention) |

### Filtering Rules

Empty arrays match everything. Non-empty filters are combined with logical `AND`:

- `cameraIds`: list of camera slugs (e.g. `["cam_gate_01"]`).
- `useCases`: validated against the catalog (`GET /api/v1/usecases`), e.g. `["vehicle_gate", "system"]`.
- `eventTypes`: **qualified `<useCase>.<type>` strings** validated against the catalog, e.g. `["vehicle_gate.vehicle_crossing", "cashier_presence.cashier_unattended"]`.
- `minSeverity`: `info` | `warning` | `critical` (`info < warning < critical`).

### Network / SSRF Policy

- Only `http://` and `https://` URLs without embedded credentials are allowed.
- Cloud metadata, link-local, and unspecified IP ranges (`169.254.0.0/16`, `100.64.0.0/10`, `fe80::/10`, `0.0.0.0/8`, `::`) and HTTP redirects (`3xx`) are always blocked.
- Private LAN receivers (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`) are blocked by default; for on-premise ERP/POS receivers on the internal LAN, set `ZOO_WEBHOOK_ALLOW_PRIVATE_LAN=true` in `deploy/.env`.

---

## 4. Webhook Payload & Headers

Every delivery is an HTTP `POST` with:

### Headers

| Header | Description |
|---|---|
| `Content-Type` | `application/json` |
| `X-Webhook-Id` | Stable UUID for this delivery (identical across retries — use for idempotency) |
| `X-Event-Id` | Event identifier (`evt_...` or `evt_test_...`) |
| `X-Webhook-Timestamp` | Unix timestamp in milliseconds when the attempt was signed |
| `X-Signature-256` | `sha256=<hex(HMAC-SHA256(secret, "${timestamp}.${rawBody}"))>` |

### Body JSON (`payloadVersion: 1`)

```json
{
  "payloadVersion": 1,
  "id": "evt_0123456789abcdef0123456789abcdef",
  "time": "2026-12-03T09:15:00.123Z",
  "cameraId": "cam_gate_01",
  "useCase": "vehicle_gate",
  "type": "vehicle_crossing",
  "severity": "info",
  "data": {
    "direction": "ENTRY",
    "vehicleType": "car",
    "plate": "B 1234 ABC"
  },
  "snapshotUrl": "/media/snapshots/cam_gate_01/2026-12-03/evt_0123456789abcdef0123456789abcdef.jpg"
}
```

### Retry Policy

Any non-`2xx` response, network failure, or timeout (default `5000 ms`, configurable `1000..30000 ms`) triggers up to **5 asynchronous retries** via BullMQ with backoff **`2s`, `10s`, `30s`, `2m`, `10m`** (6 total attempts). Receivers should return `2xx` promptly and deduplicate using `X-Webhook-Id` or `X-Event-Id`.

---

## 5. Verifying `X-Signature-256`

Always verify the signature against the **exact raw request body** (before JSON parsing) using a constant-time comparison, and optionally reject timestamps older than a replay window (e.g. 5 minutes).

### Node.js / TypeScript

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyMagniVisionWebhook(
  secret: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  rawBody: string,
  maxAgeMs = 5 * 60_000,
): boolean {
  if (!timestampHeader || !signatureHeader) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxAgeMs) {
    return false;
  }

  const expected =
    'sha256=' +
    createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### Python

```python
import hashlib
import hmac
import time


def verify_magnivision_webhook(
    secret: str,
    timestamp_header: str | None,
    signature_header: str | None,
    raw_body: bytes,
    max_age_ms: int = 5 * 60 * 1000,
) -> bool:
    if not timestamp_header or not signature_header:
        return False
    try:
        ts = int(timestamp_header)
    except ValueError:
        return False

    now_ms = int(time.time() * 1000)
    if abs(now_ms - ts) > max_age_ms:
        return False

    signed_payload = f"{ts}.".encode("utf-8") + raw_body
    digest = hmac.new(secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()
    expected = f"sha256={digest}"
    return hmac.compare_digest(expected, signature_header)
```
