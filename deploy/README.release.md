# MagniVision Site Deployment & Operations Guide

This release bundle deploys MagniVision using pre-built container images (no source code required on the client server).

---

## 1. Server Prerequisites

- **OS:** Ubuntu 22.04 / 24.04 LTS (Linux x86_64)
- **Container Runtime:** Docker Engine + Docker Compose v2 (`docker compose version`)
- **GPU (for `engine` profile):** NVIDIA Driver (`nvidia-smi`) + `nvidia-container-toolkit` configured for Docker
- **Registry Pull Credentials:** read-only pull credentials for `${MV_REGISTRY}` (e.g. GitHub PAT with `read:packages` for GHCR, or a pull-only robot account for self-hosted Zot/Harbor)
- **LAN Firewall Ports:**
  - TCP `MV_HTTP_PORT` (default `80`) & `MV_HTTPS_PORT` (default `443`) — Dashboard & API via Caddy
  - **UDP `MV_WEBRTC_UDP_PORT` (default `8189`)** — Live CCTV WebRTC media from MediaMTX (required for live video in browser)

---

## 2. Extract Bundle

```bash
sudo mkdir -p /opt/magnivision
sudo tar -xzf magnivision-deploy-vX.Y.Z.tar.gz -C /opt/magnivision --strip-components=1
cd /opt/magnivision
```

---

## 3. Installation

### Option A — Interactive Mode (Recommended for Manual Setup)

```bash
sudo ./install.sh
```

The installer walks through each setting with sensible defaults (press **Enter** to accept defaults):

| Prompt | Notes |
|---|---|
| **Container registry (`MV_REGISTRY`)** | Default `ghcr.io/magnet-busdev`, or self-hosted registry (e.g. `registry.magnet.co.id/magnivision`) |
| **Release version (`MV_VERSION`)** | Auto-detected from `VERSION` file in the bundle |
| **Site hostname or IP (`MV_SITE_ADDRESS`)** | Use the server's **LAN IP or domain** (e.g. `192.168.1.50` or `cctv.client.local`). **Do not use `0.0.0.0`** — browsers need a reachable address for TLS and WebRTC live video |
| **TLS mode (`MV_CADDY_MODE`)** | `internal-tls` (Caddy internal CA HTTPS, default), `custom-tls` (put `cert.pem` & `key.pem` in `${MV_DATA_DIR}/certs/`), or `dev` (plain HTTP for testing) |
| **Public HTTP / HTTPS ports** | `MV_HTTP_PORT` (default `80`) and `MV_HTTPS_PORT` (default `443`) |
| **Internal ports (optional)** | Press `y` only if loopback/internal ports `3001` (API), `3000` (Web), or `6379` (Redis) conflict on this host |
| **Compose profiles** | `engine,web` for GPU servers; `web,host-id` for non-GPU testing servers |
| **WebRTC ICE UDP port** | Prompted when `engine` profile is active (`MV_WEBRTC_UDP_PORT`, default `8189`) |
| **Data directory (`MV_DATA_DIR`)** | Default `./data` (recordings, snapshots, generic & custom models, license, backups) |
| **`docker login`** | Prompts username & token silently (not stored in bash history) |
| **Initial `SUPERADMIN` password** | Hidden prompt (minimum 10 characters); skipped automatically if user already exists |

### Option B — Non-Interactive Mode (Automation / `magnivision-admin`)

```bash
sudo MV_NON_INTERACTIVE=1 \
  MV_REGISTRY="ghcr.io/magnet-busdev" \
  MV_VERSION="v1.0.0" \
  MV_REGISTRY_USER="robot" \
  MV_REGISTRY_PASS="<pull-only-token>" \
  MV_SITE_ADDRESS="192.168.1.50" \
  MV_CADDY_MODE="internal-tls" \
  MV_HTTP_PORT="80" \
  MV_HTTPS_PORT="443" \
  MV_WEBRTC_UDP_PORT="8189" \
  COMPOSE_PROFILES="engine,web" \
  MV_ADMIN_PASSWORD="<strong-password-min-10-chars>" \
  ./install.sh
```

Additional flags: `--non-interactive`, `--http-port`, `--https-port`, `--webrtc-udp-port`, `--license-file <path>`, `--skip-gpu-check`, `--skip-admin`, `--help`.

---

## 4. License Activation & Admin Password Reset

1. Retrieve this server's hardware fingerprint:
   ```bash
   sudo mvctl host-ids     # v2 licenses: {"v":2,"machineId":…,"productUuid":…,"gpus":[…]}
   sudo mvctl machine-id   # v1 licenses: one SHA-256 machineId
   ```
2. Send the host IDs (or, for a v1 license, the `machineId`) and the site id to MAGNET Operations to
   issue a signed `.lic` file. A v2 license survives an OS reinstall or a GPU swap as long as enough
   components still match (see `docs/license-v2.md`).
3. Open the dashboard, log in as `MANAGER` or `SUPERADMIN`, go to **Settings → License**, and upload/paste the `.lic` token.
   *(Generic AI models ~227 MB are already synced into `${MV_DATA_DIR}/models` during installation; client-specific custom models can be placed in `${MV_DATA_DIR}/models` with ownership `1000:1000` and are never deleted by updates.)*

To reset a user password from the server:
```bash
sudo docker compose -f /opt/magnivision/docker-compose.release.yml exec \
  -e MV_ADMIN_PASSWORD='<new-password>' \
  api node dist/cli.js reset-password --username admin
```

---

## 5. Routine Operations (`mvctl`)

Run all commands with `sudo` (required to read root-only `0600` `.env` secrets):

| Command | Description |
|---|---|
| `sudo mvctl status` | Show dashboard URL, active version, registry, profiles, and container status |
| `sudo mvctl doctor` | Inspect disk usage, NVIDIA GPU status, container states, and API `/api/health` |
| `sudo mvctl logs [service]` | Follow container logs (`--tail=100`), e.g. `sudo mvctl logs api` |
| `sudo mvctl machine-id` | Print this server's SHA-256 hardware `machineId` (v1 licenses) |
| `sudo mvctl host-ids` | Print this server's v2 host IDs JSON (v2 licenses) |
| `sudo mvctl backup [label]` | Save PostgreSQL `pg_dump`, `.env.bak`, and `version.txt` under `${MV_DATA_DIR}/backups/` |
| `sudo mvctl update <vX.Y.Z>` | Auto-backup DB → pull images & generic models → migrate → restart → verify health |
| `sudo mvctl rollback [vX.Y.Z]` | Revert to the previous version (add `--with-db <backup-dir>` to also restore `db.dump`) |
| `sudo mvctl restart [service]` | Restart all or specific services |
| `sudo mvctl uninstall [opts]` | Run `uninstall.sh` with the options below |

---

## 6. Uninstall

`uninstall.sh` (or `sudo mvctl uninstall`) is safe by default and preserves your database and recordings unless explicitly asked to purge them.

| Command | Containers & `mvctl` | Postgres/Redis Volumes, `data/`, `.env` | Docker Images | Install Dir |
|---|---|---|---|---|
| `sudo ./uninstall.sh` | Removed | **Kept** | **Kept** | **Kept** |
| `sudo ./uninstall.sh --purge-data` | Removed | **Deleted** | **Kept** | **Kept** |
| `sudo ./uninstall.sh --remove-images` | Removed | **Kept** | **Deleted** | **Kept** |
| `sudo ./uninstall.sh --purge-all` | Removed | **Deleted** | **Deleted** | **Kept** |
| `sudo ./uninstall.sh --purge-all --remove-install-dir` | Removed | **Deleted** | **Deleted** | **Deleted** |

Add `--yes` (or `MV_NON_INTERACTIVE=1`) to skip the confirmation prompt.
