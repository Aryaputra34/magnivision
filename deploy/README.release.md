# MagniVision Site Deployment Guide

This bundle deploys MagniVision using pre-built container images (no source code required).

## Quick Start (Interactive)

```bash
sudo ./install.sh
```

## Non-Interactive Install (Automation / `magnivision-admin`)

```bash
sudo MV_NON_INTERACTIVE=1 \
  MV_REGISTRY="ghcr.io/magnet-busdev" \
  MV_VERSION="v1.0.0" \
  MV_REGISTRY_USER="robot" \
  MV_REGISTRY_PASS="<token>" \
  MV_SITE_ADDRESS="cctv.client.local" \
  MV_CADDY_MODE="internal-tls" \
  COMPOSE_PROFILES="engine,web" \
  MV_ADMIN_PASSWORD="<strong-password>" \
  ./install.sh
```

## Routine Operations (`mvctl`)

- `mvctl status` — view service status, version, and registry
- `mvctl machine-id` — print the hardware `machineId` for license issuance
- `mvctl backup` — dump PostgreSQL + `.env` to `${MV_DATA_DIR}/backups/`
- `mvctl update vX.Y.Z` — back up DB, pull new images + generic models, migrate, and restart
- `mvctl rollback` — revert to the previous version (`--with-db <backup-dir>` to also restore DB)
- `mvctl doctor` — inspect disk, GPU, container status, and API health
