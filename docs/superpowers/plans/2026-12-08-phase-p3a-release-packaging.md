# Implementation Plan — Phase P3A: Multi-Client Packaging & Online Installer

- **Specs:**
  - `docs/superpowers/specs/2026-11-25-camera-centric-platform-evolution-design.md` (§6 & §7)
  - `docs/superpowers/specs/2026-12-08-rbac-grouping-schedule-bookmarks-admin-portal-design.md` (§6.3)
  - `docs/adr/ADR-011-hybrid-offline-ed25519-license.md`
- **Date:** 2026-12-08
- **Branch:** `feat/p3a-release-packaging`
- **Scope (`deploy/`, `tools/`, `.github/workflows/`):**
  - Generic models data-only OCI image (`deploy/models/Dockerfile`) bundling the generic models (~227 MB) from `services/engine/models/manifest.json`.
  - Image-based release compose (`deploy/docker-compose.release.yml`, zero `build:` blocks) + `deploy/.env.release.example`.
  - Interactive & non-interactive online installer (`deploy/install.sh`) ready for direct invocation by `magnivision-admin` (Phase P4).
  - Site operations CLI (`deploy/mvctl`) with `update <vX.Y.Z>` (automatic `pg_dump` backup), `rollback`, `backup`, `status`, `logs`, `machine-id`, `restart`, and `doctor`.
  - Deploy tarball builder (`tools/package_deploy_bundle.sh`) producing `magnivision-deploy-vX.Y.Z.tar.gz` without source code.
  - CI release workflow (`.github/workflows/release.yml`) publishing `api` (`MV_LICENSE_BUILD=prod`), `engine`, `web` (via `FE_REPO_TOKEN`), `models`, and the deploy tarball to configurable `MV_REGISTRY`.
- **Out of Scope:**
  - Phase P3B air-gapped USB offline bundle (`tools/build_offline_bundle.sh`).
  - Phase P4 `magnivision-admin` portal & `mv-telemetry` systemd daemon binary.

---

## Confirmed Design Decisions

| # | Area | Final Decision |
|---|---|---|
| 1 | **Registry flexibility (`MV_REGISTRY`)** | All release images use `${MV_REGISTRY}/magnivision-<name>:${MV_VERSION}`, supporting GHCR or self-hosted Zot/Harbor/`registry:2`. |
| 2 | **Production license lock** | `magnivision-api` release image is built with `--build-arg MV_LICENSE_BUILD=prod` (ignores `.env` `MV_LICENSE_MODE`). |
| 3 | **Generic models distribution** | **Option 1A:** Data-only OCI image `${MV_REGISTRY}/magnivision-models:${MV_VERSION}` built from `services/engine/models/manifest.json` (~227 MB). Synced into `${MV_DATA_DIR}/models` during `install.sh` and `mvctl update` without removing client-specific custom models. |
| 4 | **Frontend (`magnivision-web`) CI build** | **Option 2A:** `.github/workflows/release.yml` in `zoo-vision` checks out the frontend repo using `secrets.FE_REPO_TOKEN` (and optional `fe_ref` on `workflow_dispatch`) so one tag `vX.Y.Z` releases all 4 images + deploy tarball atomically. |
| 5 | **Phase P4 `magnivision-admin` readiness** | **Option 3A:** `install.sh` supports `--non-interactive` / `MV_NON_INTERACTIVE=1` via env/flags, and passes through `TELEMETRY_URL`, `TELEMETRY_TOKEN`, and `MV_SITE_ID` into `.env` as no-op placeholders for P4 (`mv-telemetry` binary is not installed in P3A). |

---

## Task Breakdown

### Task 1 — Generic Models Data-Only OCI Image (`deploy/models/`)
- Create `deploy/models/Dockerfile`:
  - Build stage (`python:3.12-alpine` or `python:3.12-slim`): copies `services/engine/models/manifest.json` and `tools/fetch_models.py`, runs `python3 fetch_models.py --manifest manifest.json --dest /models`, and copies `manifest.json` to `/models/manifest.json`.
  - Final stage (`alpine:3.21`): copies `/models` to `/models` and provides a safe default entrypoint script (`sync-models.sh`) that copies/updates files from `/models/` into `/target/` (`cp -f` per file, preserving any extra custom `.onnx`/`.pt` files in `/target/`) and ensures `1000:1000` ownership when running as root.
- Keep `services/engine/models/manifest.json` as the single source of truth for generic model checksums.

### Task 2 — Release Compose & Environment Template (`deploy/`)
- Create `deploy/docker-compose.release.yml`:
  - Mirrors `deploy/docker-compose.yml` services (`postgres`, `redis`, `api-migrate`, `machine-id-init`, `api`, `gotenberg`, `caddy`, `web`, `mediamtx`, `magnivision-engine`, `demo-seed`, `demo-feed`), **removing all `build:` directives**.
  - Images use `${MV_REGISTRY:?set MV_REGISTRY in .env}/magnivision-api:${MV_VERSION:?set MV_VERSION in .env}`, `magnivision-web`, `magnivision-engine`, and `magnivision-models` (profile `models-sync` for `models-init`).
  - Sets `LICENSE_MODE=prod` (or omits dev default) on `api` and keeps `COMPOSE_PROFILES` (`engine,web` default).
- Create `deploy/.env.release.example`:
  - Clean site-operator template with `MV_REGISTRY`, `MV_VERSION`, `COMPOSE_PROFILES=engine,web`, secret placeholders, ports, Caddy settings, and P4 passthru placeholders (`MV_SITE_ID`, `TELEMETRY_URL`, `TELEMETRY_TOKEN`).

### Task 3 — Online Installer (`deploy/install.sh`)
- Write `deploy/install.sh` (`set -euo pipefail`) supporting interactive prompts and `--non-interactive` / `MV_NON_INTERACTIVE=1`:
  - **CLI flags & env vars:**
    - `--non-interactive` (`MV_NON_INTERACTIVE=1`)
    - `--registry <url>` (`MV_REGISTRY`)
    - `--version <tag>` (`MV_VERSION`)
    - `--registry-user <u>` (`MV_REGISTRY_USER`) & `--registry-pass <p>` (`MV_REGISTRY_PASS` / `MV_REGISTRY_TOKEN`)
    - `--site-address <host>` (`MV_SITE_ADDRESS`)
    - `--caddy-mode <mode>` (`MV_CADDY_MODE`: `internal-tls` | `custom-tls` | `dev`)
    - `--profiles <list>` (`COMPOSE_PROFILES`, default `engine,web`)
    - `--data-dir <path>` (`MV_DATA_DIR`, default `./data`)
    - `--install-dir <path>` (`MV_INSTALL_DIR`, default directory containing `install.sh`)
    - `--license-file <path>` (`MV_LICENSE_FILE`, optional)
    - `--admin-user`, `--admin-name`, `--admin-password` (`MV_ADMIN_USER`, `MV_ADMIN_NAME`, `MV_ADMIN_PASSWORD`)
    - `--skip-gpu-check` (`MV_SKIP_GPU_CHECK=1`), `--skip-admin` (`MV_SKIP_ADMIN=1`)
  - **Execution flow:**
    1. Verify root/sudo, `docker`, `docker compose` (v2), `openssl`, and (when `engine` profile is active and `MV_SKIP_GPU_CHECK != 1`) NVIDIA driver (`nvidia-smi`) + Docker NVIDIA runtime.
    2. Create `${MV_DATA_DIR}/{license,models,recordings,snapshots,evidence,exports,logs,certs,backups}` and `chown -R 1000:1000 "${MV_DATA_DIR}"`.
    3. Create `.env` from `.env.release.example` if missing, auto-generating `POSTGRES_PASSWORD`, `MV_API_DB_PASSWORD`, `REDIS_PASSWORD`, `CAMERA_URL_KEY`, `ENGINE_TOKEN`, `MEDIAMTX_PASSWORD` (never overwriting existing secrets on re-install), and applying provided `MV_*` / `TELEMETRY_*` overrides.
    4. `docker login "${MV_REGISTRY}"` via `--password-stdin` if credentials are provided.
    5. Pull stack images (`docker compose -f docker-compose.release.yml pull`) and run `models-init` (`docker compose -f docker-compose.release.yml --profile models-sync run --rm models-init`) to populate generic models.
    6. If `MV_LICENSE_FILE` is set, copy it atomically to `${MV_DATA_DIR}/license/license.lic` (`0644`, `1000:1000`).
    7. Start stack (`docker compose -f docker-compose.release.yml up -d`), wait for `api` healthcheck.
    8. Create initial `SUPERADMIN` via `docker compose ... exec -T -e MV_ADMIN_PASSWORD=... api node dist/cli.js create-superadmin ...` if `MV_ADMIN_PASSWORD` is provided (or prompt interactively; skip if admin already exists or `--skip-admin`).
    9. Install `mvctl` to `/usr/local/bin/mvctl` and write `/etc/magnivision/install.conf` (`MV_INSTALL_DIR=...`, `MV_COMPOSE_FILE=docker-compose.release.yml`).
    10. Print dashboard URL (`https://${MV_SITE_ADDRESS}`) and `machineId` (`node dist/cli.js machine-id`).

### Task 4 — Site Operations CLI (`deploy/mvctl`)
- Write `deploy/mvctl` (`set -euo pipefail`):
  - Resolves install dir from `-d <dir>`, `MV_INSTALL_DIR`, `/etc/magnivision/install.conf`, or current directory.
  - Subcommands:
    - `status`: show `MV_VERSION`, `MV_REGISTRY`, `docker compose ps`, and `/api/health`.
    - `logs [service...]`: tail/follow container logs.
    - `machine-id`: print host `machineId` from `api`.
    - `backup [label]`: create `${MV_DATA_DIR}/backups/<timestamp>[-label]/` containing `db.dump` (`pg_dump -U mv_owner -Fc magnivision`), `.env.bak`, and `version.txt`.
    - `update <vX.Y.Z> [--yes]`:
      1. Validate target tag format (`v*`) and verify `.env` exists.
      2. Run automatic `backup pre-update-<old>-to-<new>` (`pg_dump` + `.env` + `version.txt`).
      3. Update `MV_VERSION=<vX.Y.Z>` in `.env`.
      4. Pull new images + sync generic models (`models-init`).
      5. `docker compose -f docker-compose.release.yml up -d` (runs `api-migrate` automatically) and poll `api` healthcheck.
    - `rollback [vX.Y.Z] [--with-db <backup-dir>] [--yes]`:
      1. Determine target version from explicit arg or most recent `pre-update-*` backup `version.txt`.
      2. Optionally restore `db.dump` (`pg_restore --clean --if-exists --no-owner -U mv_owner -d magnivision`) when `--with-db` is specified.
      3. Update `MV_VERSION` in `.env`, sync models, and run `docker compose -f docker-compose.release.yml up -d`.
    - `restart [service...]`: restart services.
    - `doctor`: check Docker daemon, compose file, `.env` required vars, disk usage, GPU (`nvidia-smi`), and container health.

### Task 5 — Deploy Bundle Script & CI Release Workflow
- Create `tools/package_deploy_bundle.sh`:
  - Packages `magnivision-deploy-<version>.tar.gz` (+ `.sha256`) containing only deployment artifacts (`docker-compose.release.yml`, `.env.release.example`, `caddy/`, `postgres/init/`, `mediamtx.yml`, `install.sh`, `mvctl`, `README.release.md`, `VERSION`) — zero source code, zero `.env`, zero `data/`.
- Create `deploy/README.release.md`:
  - Concise site deployment & `mvctl` operations guide included inside the tarball.
- Create `.github/workflows/release.yml`:
  - Triggers on tag `v*` and `workflow_dispatch` (`version`, `registry`, `fe_ref`).
  - Resolves `MV_REGISTRY` from input / `vars.MV_REGISTRY` / fallback `ghcr.io/${{ github.repository_owner }}`.
  - Logs into `MV_REGISTRY` using `secrets.REGISTRY_USERNAME` & `secrets.REGISTRY_PASSWORD` (fallback `github.actor` & `secrets.GITHUB_TOKEN` for GHCR).
  - Builds & pushes:
    - `magnivision-api:${VERSION}` (`apps/api/Dockerfile`, `MV_LICENSE_BUILD=prod`)
    - `magnivision-engine:${VERSION}` (`services/engine/Dockerfile`)
    - `magnivision-models:${VERSION}` (`deploy/models/Dockerfile`)
    - `magnivision-web:${VERSION}` (checks out `${{ vars.FE_REPO || 'Aryaputra34/magnivision-fe' }}` using `secrets.FE_REPO_TOKEN`)
  - Builds `magnivision-deploy-${VERSION}.tar.gz` + `.sha256` and publishes a GitHub Release on tag pushes (or uploads workflow artifacts on `workflow_dispatch`).

### Task 6 — Verification
- Syntax-check all shell scripts (`bash -n deploy/install.sh deploy/mvctl tools/package_deploy_bundle.sh deploy/models/sync-models.sh`).
- Validate `docker compose -f deploy/docker-compose.release.yml --env-file deploy/.env.release.example config` (with dummy `MV_REGISTRY` & `MV_VERSION`).
- Run `tools/package_deploy_bundle.sh v0.0.0-test` into a temp directory and inspect tarball contents (confirming no `.env`, `data/`, or source code).
- Run `pytest tools/tests/test_repo_hygiene.py` to ensure no repo hygiene regressions.
- Clean up any temporary test artifacts before committing.
