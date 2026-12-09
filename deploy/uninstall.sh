#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF_FILE="/etc/magnivision/install.conf"
if [ -f "$CONF_FILE" ]; then
  # shellcheck disable=SC1090
  . "$CONF_FILE"
fi

MV_INSTALL_DIR="${MV_INSTALL_DIR:-$SCRIPT_DIR}"
MV_COMPOSE_FILE="${MV_COMPOSE_FILE:-docker-compose.release.yml}"
PURGE_DATA=0
REMOVE_IMAGES=0
REMOVE_INSTALL_DIR=0
AUTO_YES="${MV_NON_INTERACTIVE:-0}"

usage() {
  cat <<'EOF'
Usage: sudo ./uninstall.sh [options]

Stops MagniVision containers and removes /usr/local/bin/mvctl & /etc/magnivision.
By default, Docker volumes (database/redis) and ${MV_DATA_DIR} are preserved.

Options:
  -d, --dir <path>        Install directory (default: from /etc/magnivision/install.conf or script dir)
  --purge-data            Also delete Docker volumes (Postgres/Redis/Caddy), ${MV_DATA_DIR}, and .env
  --remove-images         Also delete local magnivision-* Docker images
  --purge-all             Shorthand for --purge-data --remove-images
  --remove-install-dir    Also delete the install directory itself (requires --purge-data)
  -y, --yes               Skip confirmation prompts (or set MV_NON_INTERACTIVE=1)
  -h, --help              Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -d|--dir) MV_INSTALL_DIR="$2"; shift 2 ;;
    --purge-data) PURGE_DATA=1; shift ;;
    --remove-images) REMOVE_IMAGES=1; shift ;;
    --purge-all) PURGE_DATA=1; REMOVE_IMAGES=1; shift ;;
    --remove-install-dir) REMOVE_INSTALL_DIR=1; shift ;;
    -y|--yes|--non-interactive) AUTO_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

log() { printf '[uninstall] %s\n' "$*"; }
warn() { printf '[uninstall] WARNING: %s\n' "$*" >&2; }
die() { printf '[uninstall] ERROR: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  die "Please run as root (e.g. sudo ./uninstall.sh)."
fi

if [ "$REMOVE_INSTALL_DIR" = "1" ] && [ "$PURGE_DATA" != "1" ]; then
  die "--remove-install-dir requires --purge-data so data is not accidentally orphaned."
fi

is_unsafe_path() {
  local p="$1"
  [ -z "$p" ] && return 0
  case "$p" in
    /|/opt|/home|/root|/etc|/var|/usr|/tmp|/bin|/sbin|/lib|/srv) return 0 ;;
    *) return 1 ;;
  esac
}

get_env_val() {
  local key="$1" file="${2:-.env}"
  [ -f "$file" ] || return 0
  awk -v k="$key" '
    $0 ~ "^" k "=" {
      sub("^" k "=", "", $0)
      print $0
      exit
    }
  ' "$file"
}

[ -d "$MV_INSTALL_DIR" ] || die "Install directory not found: $MV_INSTALL_DIR"
INSTALL_ABS="$(cd "$MV_INSTALL_DIR" && pwd)"
cd "$INSTALL_ABS"

REGISTRY=""
DATA_DIR="./data"
if [ -f ".env" ]; then
  REGISTRY="$(get_env_val MV_REGISTRY .env)"
  d="$(get_env_val MV_DATA_DIR .env)"
  [ -n "$d" ] && DATA_DIR="$d"
fi

echo "============================================================"
echo " MagniVision Uninstall Plan"
echo "============================================================"
echo " Install Dir    : $INSTALL_ABS"
echo " Purge Data/DB  : $([ "$PURGE_DATA" = "1" ] && echo "YES (deletes Postgres, Redis, $DATA_DIR, .env)" || echo "NO (kept safe)")"
echo " Remove Images  : $([ "$REMOVE_IMAGES" = "1" ] && echo "YES" || echo "NO")"
echo " Remove Dir     : $([ "$REMOVE_INSTALL_DIR" = "1" ] && echo "YES ($INSTALL_ABS)" || echo "NO")"
echo "============================================================"

if [ "$AUTO_YES" != "1" ]; then
  read -r -p "Proceed with uninstall? [y/N]: " ans </dev/tty || true
  if [ "${ans,,}" != "y" ] && [ "${ans,,}" != "yes" ]; then
    log "Aborted."
    exit 0
  fi
fi

# 1. Stop and remove containers (+ volumes if --purge-data)
if [ -f "$MV_COMPOSE_FILE" ] && command -v docker >/dev/null 2>&1; then
  DOWN_ARGS=(-f "$MV_COMPOSE_FILE" --profile '*' down --remove-orphans)
  if [ "$PURGE_DATA" = "1" ]; then
    DOWN_ARGS+=(-v)
    log "Stopping services and removing Docker volumes..."
  else
    log "Stopping services (preserving Docker volumes)..."
  fi
  docker compose "${DOWN_ARGS[@]}" || warn "docker compose down returned non-zero; continuing cleanup."
else
  warn "Compose file or docker not found; skipping compose down."
fi

# 2. Remove local MagniVision Docker images if requested
if [ "$REMOVE_IMAGES" = "1" ] && command -v docker >/dev/null 2>&1; then
  log "Removing local MagniVision Docker images..."
  PATTERN="*/magnivision-*"
  [ -n "$REGISTRY" ] && PATTERN="${REGISTRY}/magnivision-*"
  IMG_IDS="$(docker images --format '{{.Repository}}:{{.Tag}}' "$PATTERN" 2>/dev/null || true)"
  if [ -n "$IMG_IDS" ]; then
    # shellcheck disable=SC2086
    docker rmi $IMG_IDS || warn "Some images could not be removed."
  else
    log "No matching MagniVision images found."
  fi
fi

# 3. Remove host data directory and .env if --purge-data
if [ "$PURGE_DATA" = "1" ]; then
  DATA_ABS="$DATA_DIR"
  case "$DATA_DIR" in
    /*) ;;
    *) DATA_ABS="${INSTALL_ABS}/${DATA_DIR#./}" ;;
  esac
  if is_unsafe_path "$DATA_ABS"; then
    warn "Refusing to delete unsafe data path: $DATA_ABS"
  elif [ -e "$DATA_ABS" ]; then
    log "Removing data directory: $DATA_ABS"
    rm -rf "$DATA_ABS"
  fi
  if [ -f "${INSTALL_ABS}/.env" ]; then
    log "Removing ${INSTALL_ABS}/.env"
    rm -f "${INSTALL_ABS}/.env"
  fi
fi

# 4. Remove global mvctl and install metadata
log "Removing /usr/local/bin/mvctl and /etc/magnivision"
rm -f /usr/local/bin/mvctl
rm -rf /etc/magnivision

# 5. Optionally remove install directory itself
if [ "$REMOVE_INSTALL_DIR" = "1" ]; then
  if is_unsafe_path "$INSTALL_ABS"; then
    warn "Refusing to delete unsafe install directory: $INSTALL_ABS"
  else
    log "Removing install directory: $INSTALL_ABS"
    cd /
    rm -rf "$INSTALL_ABS"
  fi
fi

log "MagniVision uninstall complete."
