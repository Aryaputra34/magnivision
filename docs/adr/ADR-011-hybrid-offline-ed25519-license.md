# ADR-011: Hybrid Offline Ed25519 License, Non-Root Host Fingerprinting & Deterministic Soft-Downgrade Capping

* **Status**: Accepted
* **Date**: 2026-12-08
* **Deciders**: MagniVision Backend Engineering Team
* **Technical Domain**: License Package (`packages/license`), API Licensing & Enforcement (`apps/api/src/license`), Deployment (`deploy/docker-compose.yml`), Internal Issuer (`magnivision-license-issuer`)
* **Related Spec**: [`2026-11-25-camera-centric-platform-evolution-design.md`](../superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md) (§4 & §7)

---

## Context and Problem Statement

MagniVision distributes a single set of container images (`api`, `engine`, `web`) across multiple commercial clients, each purchasing different camera counts, AI use-case quotas, and optional features. On-premise client sites frequently operate on restricted LANs or air-gapped networks where an online license server cannot be a runtime dependency.

This introduced five architectural decisions:

1. **Signing format & key rotation:** Canonical JSON signing is fragile across independent issuer and verifier implementations, and a single hardcoded public key prevents safe key rotation or revocation.
2. **Non-root Linux host fingerprinting:** The API container runs as non-root `USER node` (uid 1000), while `/sys/class/dmi/id/product_uuid` on Linux is mode `0400 root:root`.
3. **Storage & anti clock-rollback:** Storing licenses only in Postgres risks overwriting a target server's machine-bound license during `pg_dump`/`pg_restore`, while offline date checks alone can be bypassed by setting the host clock backwards.
4. **Renewal downgrade & expiry behavior:** Rejecting a valid downgraded license during renewal can deadlock site admins, whereas allowing unlimited over-quota usage forever defeats licensing. Expiry must also preserve CCTV live view, recording, and historical data access.
5. **Development ergonomics vs production integrity:** Local development and CI suites must run without manual `.lic` provisioning, yet production Docker images must never allow `.env` flags to disable licensing.

---

## Decision

1. **Raw-Bytes Ed25519 Token (`mv1`) with Multi-Key `kid` Keyring (`packages/license`)**:
   * Built `@magnivision/license` with **zero runtime dependencies** using Node 22 `node:crypto` Ed25519.
   * Tokens use `mv1.<base64url(utf8(json))>.<base64url(sig)>`, signing the exact ASCII bytes of `mv1.<base64url(payload)>`. Issuer and verifier never re-serialize JSON for verification.
   * Payloads carry a `kid` (Key ID) resolved against a `kid -> publicKeyPem` map (`packages/license/src/prod-keys.json`, public keys only) to support seamless key rotation and compromise revocation.
   * Supported types: `standard` (strict `machineId` match) and `trial` (`machineId: "*"` allowed for PoC/sales with a hard verifier duration cap of `<= 35 days`).

2. **Root One-Shot Init Container for `machineId` (`machine-id-init`)**:
   * Reused the `magnivision-api` image (zero extra Docker images) as a one-shot `machine-id-init` service running with `user: "0:0"` (`profiles: ["engine", "host-id"]`) on every `docker compose up`.
   * Executes `node dist/cli.js write-machine-id` to hash read-only `/etc/machine-id` + `/sys/class/dmi/id/product_uuid` with SHA-256 and atomically write mode `0644` to a shared volume `/run/mv-machine/machine-id` mounted `:ro` into the non-root `api` container.
   * Non-Linux dev environments fall back to a persistent local dev fingerprint file.

3. **Hybrid Storage (File + Singleton DB `LicenseState`) & Anti Clock-Rollback**:
   * `${MV_DATA_DIR}/license/license.lic` is the source of truth for the installed token (written atomically via `PUT /api/v1/license` by `MANAGER` or `SUPERADMIN`, redacted in `AuditLog`, and immune to cross-server `pg_restore` overwrites).
   * Singleton Postgres table `LicenseState` (`id = 1`, `CHECK ("id" = 1)`, `GRANT SELECT, UPDATE ON "LicenseState" TO mv_api`) stores `lastSeenAt` and activation metadata.
   * `LicenseClockJob` advances `lastSeenAt` monotonically every 10 minutes and emits `system.license_expiring` at most once per 24h when `daysRemaining <= 30` or in `GRACE`. If host time moves `> 24h` behind `lastSeenAt`, status becomes `CLOCK_TAMPERED`.

4. **Read-Only Inactivity & Deterministic Soft-Downgrade Capping**:
   * When status is `UNLICENSED`, `EXPIRED`, `INVALID`, `MACHINE_MISMATCH`, or `CLOCK_TAMPERED`: MediaMTX live CCTV & recording continue, users retain read-only access to events/intervals/reports and CSV exports, `/internal/engine/cameras` returns `[]` (0% AI inference), and new camera/use-case activations return `403 LICENSE_INACTIVE`.
   * `GET /api/v1/usecases`, camera/use-case mutations, `webhooks` (`features: ["webhooks"]`), and PDF export jobs (`features: ["pdf_export"]`) enforce active license quotas and features (`effectiveMax = min(license.maxUseCasesPerCamera, siteSettings.maxUseCasesPerCamera)`).
   * Uploading a valid license with smaller quotas than currently enabled resources is **accepted** (preventing renewal deadlocks), surfaces `overQuota` warnings in `GET /api/v1/license`, blocks further activations, and applies a **deterministic cap** in `EngineCamerasService.snapshot()` (`createdAt ASC, id ASC` for cameras; `createdAt ASC, cameraId ASC, useCase ASC` for use cases) until an admin disables excess instances.

5. **Build-Time Production Locking (`MV_LICENSE_BUILD`)**:
   * `apps/api/Dockerfile` bakes `packages/license/src/build-mode.json` from `ARG MV_LICENSE_BUILD=dev|prod`.
   * Production builds (`prod`) lock `LICENSE_MODE='prod'` unconditionally (ignoring `.env`) and trust only `PROD_KEYRING`.
   * Dev builds (`dev`) synthesize an in-memory dev trial license when `LICENSE_FILE` is absent so developers and existing tests run uninterrupted, while still enforcing any explicit `LICENSE_FILE` present on disk.

---

## Consequences

### Positive
* Zero third-party cryptographic dependencies and zero online dependency for client deployments.
* Non-root API security posture is preserved while still reading `0400` Linux DMI UUIDs.
* Safe key rotation (`kid`), PoC trials, renewal downgrades, and uninterrupted live CCTV during expiry.
* Clean developer workflow with zero friction while keeping production builds strictly fail-closed.

### Trade-offs & Follow-ups
* Offline licensing enforces commercial compliance for honest operators; root access on an on-premise server can always bypass local checks, so commercial contracts and private custom model distribution remain essential layers.
* Production private keys must be generated and stored outside git (encrypted with `age` under two-person custody) as documented in [`docs/license-issuer-blueprint.md`](../license-issuer-blueprint.md), with future evolution into the internal `magnivision-admin` portal.
