# License format v2 (host fingerprint v2)

`packages/license` accepts two payload versions inside the same `mv1.<payload>.<sig>` token. v1
(`schemaVersion: 1`, one combined `machineId`) keeps working unchanged; v2 (`schemaVersion: 2`) binds a
license to a **site** and to **separately hashed host components**, so an OS reinstall or a GPU swap does
not break it. The MagniVision Portal issues v2 licenses with exactly these bytes.

## Host IDs v2

Each component is hashed on its own:

```text
sha256_hex("mv-host-v2\n" + kind + "\n" + value + "\n")      value = trim(lowercase(raw))
```

| kind | raw value | absent when |
|---|---|---|
| `machine-id` | host `/etc/machine-id` | file missing or empty |
| `product-uuid` | DMI `/sys/class/dmi/id/product_uuid` | empty, all `0` or all `f` (dashes ignored), `03000200-0400-0500-0006-000700080009`, one repeated character, or text like `Not Settable`, `Not Specified`, `Default string`, `To Be Filled By O.E.M.`, `None` |
| `gpu` | `GPU UUID:` line of every `/proc/driver/nvidia/gpus/*/information` (e.g. `GPU-8f3c…`) | no NVIDIA driver; hashes unique, sorted ascending, at most 16 |

The host IDs object (`host-ids.json`, printed by `mvctl host-ids` / `node dist/cli.js host-ids`):

```json
{ "v": 2, "machineId": "<hex64>", "productUuid": "<hex64>", "gpus": ["<hex64>"] }
```

Absent keys are omitted (`gpus` when empty); at least one component is present.

The root `machine-id-init` container writes it next to the v1 `machine-id` file
(`--host-ids-out /run/mv-machine/host-ids.json`, GPU files mounted from `/proc/driver` at
`/host/proc-driver`). The API reads `HOST_IDS_FILE` (default `/run/mv-machine/host-ids.json`); a missing
or malformed file logs a warning and v2 licenses then fail with `MACHINE_MISMATCH`.

## Payload v2

Same fields and rules as v1, except `machineId` is replaced by `siteId` and `host`. The validator rebuilds
the object in this key order, and `JSON.stringify` of it is what is base64url-encoded and signed:

```text
schemaVersion, kid, type, licenseId, customer, siteId, host, issuedAt, expiresAt,
graceDays, maxCameras, maxUseCasesPerCamera, useCases, features
host: minMatch, machineId, productUuid, gpus      (absent ones omitted; gpus sorted and unique)
```

- `siteId`: `^[a-z0-9][a-z0-9-]{1,62}$` (the portal site code, `MV_SITE_ID`).
- `host`: at least one component; every hash `^[0-9a-f]{64}$`; `gpus` 1–16 entries; `minMatch` an
  integer from 1 to the number of component kinds present (all GPUs together count as one kind).
- No wildcard: bootstrap licenses stay v1 (`machineId: "*"`, trial, at most 35 days).

## Evaluation

`evaluateLicense({ raw, keyring, machineId, hostIds, siteId, ... })`:

- matched kinds = (machineId equal) + (productUuid equal) + (any GPU in common);
  `matched < minMatch` → status `MACHINE_MISMATCH`, reason `host_mismatch`;
- `siteId` given and different from the payload → status `INVALID`, reason `site_mismatch`
  (the API passes its `MV_SITE_ID`; when that variable is unset or empty the check is skipped. `install.sh`
  does not write `MV_SITE_ID` yet, so release installs skip it until the site activation flow sets it);
- everything else (signature, expiry, grace, clock rollback) as in v1. v1 payloads ignore `hostIds` and
  `siteId`.

With `minMatch: 2` and three components: an OS reinstall (new machine-id) or a GPU swap stays `ACTIVE`;
copying the license to another server fails. A host without an NVIDIA GPU is licensed with
`machineId` + `productUuid` and `minMatch: 2` (both must match) or `minMatch: 1`.

## Golden vector

`packages/license/test/license-v2.test.js` signs the payload below with the DEV key (`mv-dev-local`) and
asserts the full token; Ed25519 is deterministic, so an issuer producing the same bytes gets the same token.

| raw value | kind | hash |
|---|---|---|
| `0123456789abcdef0123456789abcdef` | `machine-id` | `3d6a36951ed7cc93d32de7813470147abf4586f734cadbae891fd322938e864b` |
| `4c4c4544-0042-3510-8051-b2c04f565432` | `product-uuid` | `aa63819dd6569d48ef320df6a6c85688404e7faa05194aa1560b8f1cf37362b8` |
| `GPU-8f3c1a2b-0000-1111-2222-333344445555` | `gpu` | `300e0a6b81c4a52d72ee252215330444cfc946bfd3cac9b361239ef091839854` |

Payload: `licenseId: "lic_golden_0001"`, `customer: "Golden Test Customer"`, `siteId: "taman-safari"`,
`host.minMatch: 2` with the three hashes above, `issuedAt: "2026-12-15T03:12:41.000Z"`,
`expiresAt: "2027-12-15T03:12:41.000Z"`, `graceDays: 14`, `maxCameras: 8`, `maxUseCasesPerCamera: 2`,
`useCases: {"vehicle_gate":4,"cashier_presence":2}`, `features: []`. The expected token is the
`GOLDEN_TOKEN` constant in the test.
