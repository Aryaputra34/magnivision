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

Run with `sudo` (required to read root-only `.env` secrets):

- `sudo mvctl status` — view dashboard URL, service status, version, and registry
- `sudo mvctl machine-id` — print the hardware `machineId` for license issuance
- `sudo mvctl backup` — dump PostgreSQL + `.env` to `${MV_DATA_DIR}/backups/`
- `sudo mvctl update vX.Y.Z` — back up DB, pull new images + generic models, migrate, and restart
- `sudo mvctl rollback` — revert to the previous version (`--with-db <backup-dir>` to also restore DB)
- `sudo mvctl doctor` — inspect disk, GPU, container status, and API health
- `sudo mvctl uninstall` — stop services & remove `mvctl` (keeps DB/data; pass `--purge-data`, `--remove-images`, or `--purge-all` for full cleanup)

## Uninstall

```bash
# Safe uninstall (stops containers, removes mvctl, keeps database & recordings)
sudo ./uninstall.sh

# Full cleanup (removes containers, Postgres/Redis volumes, data folder, .env, and images)
sudo ./uninstall.sh --purge-all
```
