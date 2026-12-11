# Blueprint — Internal Repository `magnivision-license-issuer`

This document specifies the standalone, restricted-access private repository (`github.com/MAGNET-BUSDEV/magnivision-license-issuer`) used by Operations/Management to generate and track offline Ed25519 licenses for MagniVision sites.

> **Roadmap note (Phase 4):** This repository is designed to evolve into the internal **`magnivision-admin`** web portal (combining this License Manager with Fleet Health Monitoring via `mv-telemetry`) — see [`docs/superpowers/specs/2026-12-08-rbac-grouping-schedule-bookmarks-admin-portal-design.md`](./superpowers/specs/2026-12-08-rbac-grouping-schedule-bookmarks-admin-portal-design.md) (§6).

> **Security rule:** Production Ed25519 private keys are **never** committed to any git repository (neither `magnivision` nor `magnivision-license-issuer`). Store private keys encrypted with [`age`](https://github.com/FiloSottile/age) outside git (e.g. `~/.magnivision-keys/prod-2026-01.key.age`) with two-person passphrase custody.

---

## 1. Repository Layout

```text
magnivision-license-issuer/
├── .gitignore              # ignores *.key, *.pem, *.age, *.lic (local outputs)
├── package.json            # zero runtime dependencies (Node >= 22, node:crypto)
├── bin/
│   └── mv-license.mjs      # CLI: keygen | issue | verify | inspect
├── keys/
│   └── public/
│       └── mv-prod-2026-01.pub.pem   # PUBLIC keys only (mirrored to packages/license/src/prod-keys.json)
├── issued/
│   └── ledger.jsonl        # append-only metadata log of every issued license (no private keys / raw sigs)
├── sites.yaml              # operational tracker: customer, site, machineId, deployed version, expiry
└── test/
    └── vectors.test.mjs    # verifies interoperability with @magnivision/license mv1 format
```

### `.gitignore`
```gitignore
*.key
*.pem
!keys/public/*.pub.pem
*.age
*.lic
out/
```

---

## 2. Token Format Contract (`mv1`)

> **License format v2** (`schemaVersion: 2`, bound to a site and to per-component host IDs instead of one
> `machineId`) is specified in [`license-v2.md`](./license-v2.md). The token envelope and signing below are
> the same for both versions; v1 stays valid.

Must stay 100% compatible with `packages/license/src/codec.js`:
- Payload JSON object with:
  - `schemaVersion`: `1`
  - `kid`: string (e.g. `"mv-prod-2026-01"`)
  - `type`: `"standard"` | `"trial"`
  - `licenseId`: unique ID (e.g. `"lic_2026_tsi_001"`)
  - `customer`: string
  - `machineId`: 64-char hex SHA-256 (or `"*"` **only** when `type === "trial"` and `expiresAt - issuedAt <= 35 days`)
  - `issuedAt` / `expiresAt`: ISO-8601 UTC strings
  - `graceDays`: integer `0..90` (default `14`)
  - `maxCameras`: integer `>= 0`
  - `maxUseCasesPerCamera`: integer `>= 1`
  - `useCases`: `{ "<useCaseId>": <quotaInt> }`
  - `features`: string[] (e.g. `["webhooks", "pdf_export"]`)
- Signing algorithm:
  1. `payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')`
  2. `signingInput = "mv1." + payloadB64`
  3. `sigB64 = crypto.sign(null, Buffer.from(signingInput, 'ascii'), privateKeyPem).toString('base64url')`
  4. Token = `${signingInput}.${sigB64}`

---

## 3. CLI Commands (`bin/mv-license.mjs`)

### A. `keygen` — Generate a new Ed25519 Keypair (One-Time / Key Rotation)
```bash
node bin/mv-license.mjs keygen --kid mv-prod-2026-01 --pub-out keys/public/mv-prod-2026-01.pub.pem \
  | age -p -o ~/.magnivision-keys/mv-prod-2026-01.key.age
```
- Writes the public key PEM to `keys/public/<kid>.pub.pem`.
- Prints the PKCS8 private key PEM **only to stdout** so it can be piped directly into `age -p` without touching disk unencrypted.
- After generating, add `<kid>: <publicKeyPem>` into `zoo-vision/packages/license/src/prod-keys.json` (public key only) before cutting the release Docker build (`--build-arg MV_LICENSE_BUILD=prod`).

### B. `issue` — Issue a Signed `.lic` File & Append to Ledger
```bash
age -d ~/.magnivision-keys/mv-prod-2026-01.key.age | node bin/mv-license.mjs issue \
  --kid mv-prod-2026-01 \
  --type standard \
  --license-id lic_2026_tsi_001 \
  --customer "Taman Safari Indonesia" \
  --machine-id e3b0c44298fc1c149afbf4c8996fb924... \
  --expires 2027-12-08T23:59:59Z \
  --grace-days 14 \
  --max-cameras 16 \
  --max-usecases-per-camera 4 \
  --usecase vehicle_gate=4 \
  --usecase cashier_presence=4 \
  --feature webhooks \
  --feature pdf_export \
  --out out/lic_2026_tsi_001.lic
```
- Reads the decrypted private key PEM from `stdin` (never passed as a CLI flag so it never appears in shell history or `ps`).
- Validates payload constraints (including `trial` wildcard `<= 35 days` cap).
- Writes the `mv1...` token to `--out` (`out/` is git-ignored).
- Appends a JSON metadata line to `issued/ledger.jsonl` (without the signature/token) for audit & renewal tracking.

### C. `issue` — Sales PoC Trial License (30 Days)
```bash
age -d ~/.magnivision-keys/mv-prod-2026-01.key.age | node bin/mv-license.mjs issue \
  --kid mv-prod-2026-01 \
  --type trial \
  --license-id trial_2026_prospect_01 \
  --customer "Prospect PoC" \
  --machine-id "*" \
  --days 30 \
  --grace-days 0 \
  --max-cameras 4 \
  --max-usecases-per-camera 4 \
  --usecase vehicle_gate=4 \
  --usecase cashier_presence=4 \
  --feature webhooks \
  --feature pdf_export \
  --out out/trial_2026_prospect_01.lic
```

### D. `inspect` & `verify`
```bash
node bin/mv-license.mjs inspect out/lic_2026_tsi_001.lic
node bin/mv-license.mjs verify out/lic_2026_tsi_001.lic --pub-dir keys/public
```

---

## 4. `sites.yaml` Template

```yaml
sites:
  - id: tsi-bogor-01
    customer: Taman Safari Indonesia
    environment: production
    registryAccount: client-tsi
    deployedVersion: v1.0.0
    machineId: e3b0c44298fc1c149afbf4c8996fb924...
    activeLicenseId: lic_2026_tsi_001
    expiresAt: "2027-12-08T23:59:59Z"
    notes: "RTX 4070, Ubuntu 24.04 LTS, online site"
```

---

## 5. Key Custody & Rotation SOP

1. **Two-person custody:** Encrypt each production private key with `age -p` using a high-entropy passphrase stored in the company's password manager vault accessible to **two designated owners** (eliminates bus-factor = 1 while preventing unauthorized issuance).
2. **Annual / planned rotation:**
   - Generate `mv-prod-2027-01`, add its public key alongside `mv-prod-2026-01` in `packages/license/src/prod-keys.json`.
   - Ship next release; existing `2026` licenses continue verifying seamlessly while new licenses are signed with `2027`.
3. **Emergency compromise revocation:**
   - Remove the compromised `kid` from `packages/license/src/prod-keys.json`, issue replacement `.lic` files signed with a fresh `kid`, and deploy a patch release.
