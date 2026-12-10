#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Defaults (overridable by environment or CLI flags)
MV_NON_INTERACTIVE="${MV_NON_INTERACTIVE:-0}"
MV_INSTALL_DIR="${MV_INSTALL_DIR:-$SCRIPT_DIR}"
MV_REGISTRY="${MV_REGISTRY:-}"
MV_VERSION="${MV_VERSION:-}"
MV_REGISTRY_USER="${MV_REGISTRY_USER:-}"
MV_REGISTRY_PASS="${MV_REGISTRY_PASS:-${MV_REGISTRY_TOKEN:-}}"
MV_SITE_ADDRESS="${MV_SITE_ADDRESS:-}"
MV_CADDY_MODE="${MV_CADDY_MODE:-}"
COMPOSE_PROFILES="${COMPOSE_PROFILES:-}"
MV_DATA_DIR="${MV_DATA_DIR:-}"
MV_LICENSE_FILE="${MV_LICENSE_FILE:-}"
MV_ADMIN_USER="${MV_ADMIN_USER:-admin}"
MV_ADMIN_NAME="${MV_ADMIN_NAME:-Administrator}"
MV_ADMIN_PASSWORD="${MV_ADMIN_PASSWORD:-}"
DEMO_PASSWORD="${DEMO_PASSWORD:-}"
MV_SKIP_GPU_CHECK="${MV_SKIP_GPU_CHECK:-0}"
MV_SKIP_ADMIN="${MV_SKIP_ADMIN:-0}"
MV_HTTP_PORT="${MV_HTTP_PORT:-}"
MV_HTTPS_PORT="${MV_HTTPS_PORT:-}"
MV_WEBRTC_UDP_PORT="${MV_WEBRTC_UDP_PORT:-}"
MV_WEB_PORT="${MV_WEB_PORT:-}"
MV_API_PORT="${MV_API_PORT:-}"
MV_REDIS_PORT="${MV_REDIS_PORT:-}"
MV_SITE_ID="${MV_SITE_ID:-${SITE_ID:-}}"
TELEMETRY_URL="${TELEMETRY_URL:-}"
TELEMETRY_TOKEN="${TELEMETRY_TOKEN:-}"

usage() {
  cat <<'EOF'
Usage: sudo ./install.sh [options]

Options:
  --non-interactive         Run without prompts (uses env vars or defaults)
  --registry <url>          Container registry (MV_REGISTRY, e.g. ghcr.io/org or registry.example.com/mv)
  --version <tag>           Release tag (MV_VERSION, e.g. v1.0.0)
  --registry-user <user>    Registry username for docker login (MV_REGISTRY_USER)
  --registry-pass <pass>    Registry password/token for docker login (MV_REGISTRY_PASS)
  --site-address <host>     Hostname or IP for dashboard URL & TLS (MV_SITE_ADDRESS)
  --caddy-mode <mode>       internal-tls | custom-tls | dev (MV_CADDY_MODE)
  --http-port <port>        Public HTTP port for Caddy (MV_HTTP_PORT, default 80)
  --https-port <port>       Public HTTPS port for Caddy (MV_HTTPS_PORT, default 443)
  --webrtc-udp-port <port>  MediaMTX WebRTC ICE UDP port (MV_WEBRTC_UDP_PORT, default 8189)
  --profiles <list>         Compose profiles (COMPOSE_PROFILES, e.g. engine,web)
  --data-dir <path>         Host data directory (MV_DATA_DIR, default ./data)
  --install-dir <path>      Target directory containing docker-compose.release.yml
  --license-file <path>     Optional path to .lic file to install (MV_LICENSE_FILE)
  --admin-user <user>       Initial SUPERADMIN username (default: admin)
  --admin-name <name>       Initial SUPERADMIN display name (default: Administrator)
  --admin-password <pass>   Initial SUPERADMIN password (MV_ADMIN_PASSWORD)
  --demo-password <pass>    Password for demo users when 'demo' profile is enabled (min 10 chars)
  --skip-gpu-check          Skip NVIDIA driver & runtime check
  --skip-admin              Skip initial SUPERADMIN creation
  -h, --help                Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --non-interactive) MV_NON_INTERACTIVE=1; shift ;;
    --registry) MV_REGISTRY="$2"; shift 2 ;;
    --version) MV_VERSION="$2"; shift 2 ;;
    --registry-user) MV_REGISTRY_USER="$2"; shift 2 ;;
    --registry-pass) MV_REGISTRY_PASS="$2"; shift 2 ;;
    --site-address) MV_SITE_ADDRESS="$2"; shift 2 ;;
    --caddy-mode) MV_CADDY_MODE="$2"; shift 2 ;;
    --http-port) MV_HTTP_PORT="$2"; shift 2 ;;
    --https-port) MV_HTTPS_PORT="$2"; shift 2 ;;
    --webrtc-udp-port) MV_WEBRTC_UDP_PORT="$2"; shift 2 ;;
    --profiles) COMPOSE_PROFILES="$2"; shift 2 ;;
    --data-dir) MV_DATA_DIR="$2"; shift 2 ;;
    --install-dir) MV_INSTALL_DIR="$2"; shift 2 ;;
    --license-file) MV_LICENSE_FILE="$2"; shift 2 ;;
    --admin-user) MV_ADMIN_USER="$2"; shift 2 ;;
    --admin-name) MV_ADMIN_NAME="$2"; shift 2 ;;
    --admin-password) MV_ADMIN_PASSWORD="$2"; shift 2 ;;
    --demo-password) DEMO_PASSWORD="$2"; shift 2 ;;
    --skip-gpu-check) MV_SKIP_GPU_CHECK=1; shift ;;
    --skip-admin) MV_SKIP_ADMIN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

log() { printf '[install] %s\n' "$*"; }
warn() { printf '[install] WARNING: %s\n' "$*" >&2; }
die() { printf '[install] ERROR: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  die "Please run as root (e.g. sudo ./install.sh)."
fi

for cmd in docker openssl awk; do
  command -v "$cmd" >/dev/null 2>&1 || die "Missing required command: $cmd"
done

if ! docker compose version >/dev/null 2>&1; then
  die "Docker Compose v2 plugin is required ('docker compose version' failed)."
fi

cd "$MV_INSTALL_DIR"
[ -f docker-compose.release.yml ] || die "docker-compose.release.yml not found in $MV_INSTALL_DIR"
[ -f .env.release.example ] || die ".env.release.example not found in $MV_INSTALL_DIR"

# Safe .env read/write helpers (handles '/', '+', '=' in base64 secrets without sed escaping issues)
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

set_env_val() {
  local key="$1" val="$2" file="${3:-.env}"
  local tmp
  tmp="$(mktemp)"
  MV_K="$key" MV_V="$val" awk '
    BEGIN { k = ENVIRON["MV_K"]; v = ENVIRON["MV_V"]; found = 0 }
    $0 ~ "^" k "=" {
      print k "=" v
      found = 1
      next
    }
    { print }
    END {
      if (!found) print k "=" v
    }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
  chmod 600 "$file"
}

ensure_secret() {
  local key="$1" mode="$2"
  local cur
  cur="$(get_env_val "$key")"
  if [ -z "$cur" ] || [ "$cur" = "change-me" ]; then
    local generated
    if [ "$mode" = "base64_32" ]; then
      generated="$(openssl rand -base64 32 | tr -d '\n')"
    elif [ "$mode" = "hex_32" ]; then
      generated="$(openssl rand -hex 32 | tr -d '\n')"
    else
      generated="$(openssl rand -hex 24 | tr -d '\n')"
    fi
    set_env_val "$key" "$generated"
  fi
}

prompt_with_default() {
  local label="$1" default="$2" reply=""
  if [ "$MV_NON_INTERACTIVE" = "1" ]; then
    printf '%s' "$default"
    return 0
  fi
  read -r -p "$label [$default]: " reply </dev/tty || true
  printf '%s' "${reply:-$default}"
}

# 1. Initialize .env from .env.release.example if absent
if [ ! -f .env ]; then
  log "Creating .env from .env.release.example"
  cp .env.release.example .env
  chmod 600 .env
fi

# Resolve defaults from VERSION file or existing .env
DEFAULT_VERSION=""
[ -f VERSION ] && DEFAULT_VERSION="$(tr -d '[:space:]' < VERSION)"
[ -z "$DEFAULT_VERSION" ] && DEFAULT_VERSION="$(get_env_val MV_VERSION)"
[ -z "$DEFAULT_VERSION" ] && DEFAULT_VERSION="v1.0.0"

DEFAULT_REGISTRY="$(get_env_val MV_REGISTRY)"
[ -z "$DEFAULT_REGISTRY" ] && DEFAULT_REGISTRY="ghcr.io/magnet-busdev"

DEFAULT_SITE_ADDRESS="$(get_env_val MV_SITE_ADDRESS)"
[ -z "$DEFAULT_SITE_ADDRESS" ] && DEFAULT_SITE_ADDRESS="localhost"

DEFAULT_CADDY_MODE="$(get_env_val MV_CADDY_MODE)"
[ -z "$DEFAULT_CADDY_MODE" ] && DEFAULT_CADDY_MODE="internal-tls"

DEFAULT_HTTP_PORT="$(get_env_val MV_HTTP_PORT)"
[ -z "$DEFAULT_HTTP_PORT" ] && DEFAULT_HTTP_PORT="80"

DEFAULT_HTTPS_PORT="$(get_env_val MV_HTTPS_PORT)"
[ -z "$DEFAULT_HTTPS_PORT" ] && DEFAULT_HTTPS_PORT="443"

DEFAULT_WEBRTC_UDP_PORT="$(get_env_val MV_WEBRTC_UDP_PORT)"
[ -z "$DEFAULT_WEBRTC_UDP_PORT" ] && DEFAULT_WEBRTC_UDP_PORT="8189"

DEFAULT_API_PORT="$(get_env_val MV_API_PORT)"
[ -z "$DEFAULT_API_PORT" ] && DEFAULT_API_PORT="3001"

DEFAULT_WEB_PORT="$(get_env_val MV_WEB_PORT)"
[ -z "$DEFAULT_WEB_PORT" ] && DEFAULT_WEB_PORT="3000"

DEFAULT_REDIS_PORT="$(get_env_val MV_REDIS_PORT)"
[ -z "$DEFAULT_REDIS_PORT" ] && DEFAULT_REDIS_PORT="6379"

DEFAULT_PROFILES="$(get_env_val COMPOSE_PROFILES)"
[ -z "$DEFAULT_PROFILES" ] && DEFAULT_PROFILES="engine,web"

DEFAULT_DATA_DIR="$(get_env_val MV_DATA_DIR)"
[ -z "$DEFAULT_DATA_DIR" ] && DEFAULT_DATA_DIR="./data"

[ -z "$MV_REGISTRY" ] && MV_REGISTRY="$(prompt_with_default "Container registry (MV_REGISTRY)" "$DEFAULT_REGISTRY")"
[ -z "$MV_VERSION" ] && MV_VERSION="$(prompt_with_default "Release version (MV_VERSION)" "$DEFAULT_VERSION")"
[ -z "$MV_SITE_ADDRESS" ] && MV_SITE_ADDRESS="$(prompt_with_default "Site hostname or IP (MV_SITE_ADDRESS)" "$DEFAULT_SITE_ADDRESS")"
if [ "$MV_SITE_ADDRESS" = "0.0.0.0" ]; then
  warn "MV_SITE_ADDRESS=0.0.0.0 is invalid for browser/WebRTC/TLS; use the server LAN IP or domain instead (MV_BIND_ADDR already binds 0.0.0.0)."
fi
[ -z "$MV_CADDY_MODE" ] && MV_CADDY_MODE="$(prompt_with_default "TLS mode (internal-tls|custom-tls|dev)" "$DEFAULT_CADDY_MODE")"
[ -z "$MV_HTTP_PORT" ] && MV_HTTP_PORT="$(prompt_with_default "Public HTTP port (MV_HTTP_PORT)" "$DEFAULT_HTTP_PORT")"
[ -z "$MV_HTTPS_PORT" ] && MV_HTTPS_PORT="$(prompt_with_default "Public HTTPS port (MV_HTTPS_PORT)" "$DEFAULT_HTTPS_PORT")"
if [ "$MV_NON_INTERACTIVE" != "1" ] && [ -z "$MV_API_PORT" ] && [ -z "$MV_WEB_PORT" ] && [ -z "$MV_REDIS_PORT" ]; then
  read -r -p "Customize internal ports (API:$DEFAULT_API_PORT / Web:$DEFAULT_WEB_PORT / Redis:$DEFAULT_REDIS_PORT)? [y/N]: " custom_ports </dev/tty || true
  if [ "${custom_ports,,}" = "y" ] || [ "${custom_ports,,}" = "yes" ]; then
    MV_API_PORT="$(prompt_with_default "API loopback port (MV_API_PORT)" "$DEFAULT_API_PORT")"
    MV_WEB_PORT="$(prompt_with_default "Web container port (MV_WEB_PORT)" "$DEFAULT_WEB_PORT")"
    MV_REDIS_PORT="$(prompt_with_default "Redis loopback port (MV_REDIS_PORT)" "$DEFAULT_REDIS_PORT")"
  fi
fi
[ -z "$COMPOSE_PROFILES" ] && COMPOSE_PROFILES="$(prompt_with_default "Compose profiles" "$DEFAULT_PROFILES")"
if printf ',%s,' "$COMPOSE_PROFILES" | grep -q ',engine,'; then
  [ -z "$MV_WEBRTC_UDP_PORT" ] && MV_WEBRTC_UDP_PORT="$(prompt_with_default "WebRTC ICE UDP port (MV_WEBRTC_UDP_PORT)" "$DEFAULT_WEBRTC_UDP_PORT")"
fi
if printf ',%s,' "$COMPOSE_PROFILES" | grep -q ',demo,'; then
  [ -z "$DEMO_PASSWORD" ] && DEMO_PASSWORD="$(get_env_val DEMO_PASSWORD)"
  if [ "$MV_NON_INTERACTIVE" != "1" ]; then
    while [ "${#DEMO_PASSWORD}" -lt 10 ]; do
      [ -n "$DEMO_PASSWORD" ] && warn "DEMO_PASSWORD must be at least 10 characters."
      read -r -s -p "Password for demo users (DEMO_PASSWORD, min 10 chars): " DEMO_PASSWORD </dev/tty || true
      echo ""
    done
  elif [ "${#DEMO_PASSWORD}" -lt 10 ]; then
    die "COMPOSE_PROFILES includes 'demo' but DEMO_PASSWORD is missing or shorter than 10 characters."
  fi
fi
[ -z "$MV_DATA_DIR" ] && MV_DATA_DIR="$(prompt_with_default "Data directory (MV_DATA_DIR)" "$DEFAULT_DATA_DIR")"

set_env_val "MV_REGISTRY" "$MV_REGISTRY"
set_env_val "MV_VERSION" "$MV_VERSION"
set_env_val "MV_SITE_ADDRESS" "$MV_SITE_ADDRESS"
set_env_val "MV_CADDY_MODE" "$MV_CADDY_MODE"
set_env_val "COMPOSE_PROFILES" "$COMPOSE_PROFILES"
set_env_val "MV_DATA_DIR" "$MV_DATA_DIR"
[ "$MV_CADDY_MODE" = "dev" ] && set_env_val "MV_COOKIE_SECURE" "false"
if printf ',%s,' "$COMPOSE_PROFILES" | grep -q ',demo,'; then
  set_env_val "MV_DEMO" "on"
  set_env_val "DEMO_PASSWORD" "$DEMO_PASSWORD"
fi

# Optional custom host/internal port overrides passed via environment
[ -n "$MV_HTTP_PORT" ] && set_env_val "MV_HTTP_PORT" "$MV_HTTP_PORT"
[ -n "$MV_HTTPS_PORT" ] && set_env_val "MV_HTTPS_PORT" "$MV_HTTPS_PORT"
[ -n "$MV_WEBRTC_UDP_PORT" ] && set_env_val "MV_WEBRTC_UDP_PORT" "$MV_WEBRTC_UDP_PORT"
[ -n "$MV_WEB_PORT" ] && set_env_val "MV_WEB_PORT" "$MV_WEB_PORT"
[ -n "$MV_API_PORT" ] && set_env_val "MV_API_PORT" "$MV_API_PORT"
[ -n "$MV_REDIS_PORT" ] && set_env_val "MV_REDIS_PORT" "$MV_REDIS_PORT"

# Phase P4 passthru placeholders
[ -n "$MV_SITE_ID" ] && set_env_val "MV_SITE_ID" "$MV_SITE_ID"
[ -n "$TELEMETRY_URL" ] && set_env_val "TELEMETRY_URL" "$TELEMETRY_URL"
[ -n "$TELEMETRY_TOKEN" ] && set_env_val "TELEMETRY_TOKEN" "$TELEMETRY_TOKEN"

# Generate missing secrets (preserving existing secrets on re-run)
ensure_secret "POSTGRES_PASSWORD" "hex_24"
ensure_secret "MV_API_DB_PASSWORD" "hex_24"
ensure_secret "REDIS_PASSWORD" "hex_24"
ensure_secret "CAMERA_URL_KEY" "base64_32"
ensure_secret "ENGINE_TOKEN" "hex_32"
ensure_secret "MEDIAMTX_PASSWORD" "hex_24"

# 2. GPU prerequisite check when engine profile is enabled
if printf ',%s,' "$COMPOSE_PROFILES" | grep -q ',engine,' && [ "$MV_SKIP_GPU_CHECK" != "1" ]; then
  if ! command -v nvidia-smi >/dev/null 2>&1 || ! nvidia-smi >/dev/null 2>&1; then
    die "NVIDIA GPU driver not detected (nvidia-smi failed). Install NVIDIA drivers & nvidia-container-toolkit, or re-run with --skip-gpu-check."
  fi
  if ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q 'nvidia'; then
    warn "Docker 'nvidia' runtime not detected in 'docker info'. Ensure nvidia-container-toolkit is configured."
  fi
fi

# 3. Prepare host data directories with uid 1000 ownership
log "Preparing data directories in $MV_DATA_DIR"
mkdir -p "$MV_DATA_DIR"/{license,models,recordings,snapshots,evidence,exports,logs,certs,backups}
chown -R 1000:1000 "$MV_DATA_DIR"

# 4. Registry login (if credentials provided, or prompt interactively if needed)
REGISTRY_HOST="${MV_REGISTRY%%/*}"
if [ -n "$MV_REGISTRY_USER" ] && [ -n "$MV_REGISTRY_PASS" ]; then
  log "Logging into registry $REGISTRY_HOST"
  printf '%s\n' "$MV_REGISTRY_PASS" | docker login "$REGISTRY_HOST" -u "$MV_REGISTRY_USER" --password-stdin
elif [ "$MV_NON_INTERACTIVE" != "1" ] && [ -t 0 ]; then
  read -r -p "Run 'docker login $REGISTRY_HOST' now? [Y/n]: " do_login </dev/tty || true
  if [ -z "$do_login" ] || [ "${do_login,,}" = "y" ] || [ "${do_login,,}" = "yes" ]; then
    docker login "$REGISTRY_HOST" </dev/tty
  fi
fi

# 5. Pull release images & sync generic models (~227 MB)
log "Pulling MagniVision $MV_VERSION images from $MV_REGISTRY"
docker compose -f docker-compose.release.yml pull
docker compose -f docker-compose.release.yml --profile models-sync pull models-init

log "Syncing generic AI models into $MV_DATA_DIR/models"
docker compose -f docker-compose.release.yml --profile models-sync run --rm models-init

# 6. Install license file if provided
if [ -n "$MV_LICENSE_FILE" ]; then
  [ -f "$MV_LICENSE_FILE" ] || die "License file not found: $MV_LICENSE_FILE"
  cp "$MV_LICENSE_FILE" "$MV_DATA_DIR/license/license.lic"
  chmod 644 "$MV_DATA_DIR/license/license.lic"
  chown 1000:1000 "$MV_DATA_DIR/license/license.lic"
  log "Installed license file to $MV_DATA_DIR/license/license.lic"
fi

# 7. Start stack & wait for API health
log "Starting MagniVision services"
docker compose -f docker-compose.release.yml up -d

log "Waiting for API healthcheck..."
API_PORT="$(get_env_val MV_API_PORT)"
API_PORT="${API_PORT:-3001}"
healthy=0
for _ in $(seq 1 60); do
  if docker compose -f docker-compose.release.yml exec -T api node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 2
done
[ "$healthy" = "1" ] || die "API did not become healthy within 120s. Check 'docker compose -f docker-compose.release.yml logs api'."

# 8. Optional initial SUPERADMIN creation
if [ "$MV_SKIP_ADMIN" != "1" ]; then
  if [ "$MV_NON_INTERACTIVE" != "1" ] && [ -z "$MV_ADMIN_PASSWORD" ]; then
    read -r -p "Create initial SUPERADMIN user '$MV_ADMIN_USER'? [Y/n]: " create_adm </dev/tty || true
    if [ -z "$create_adm" ] || [ "${create_adm,,}" = "y" ] || [ "${create_adm,,}" = "yes" ]; then
      read -r -s -p "Password for $MV_ADMIN_USER (min 10 chars): " MV_ADMIN_PASSWORD </dev/tty || true
      echo ""
    fi
  fi

  if [ -n "$MV_ADMIN_PASSWORD" ]; then
    log "Creating SUPERADMIN '$MV_ADMIN_USER' (if not already present)"
    set +e
    admin_out="$(docker compose -f docker-compose.release.yml exec -T \
      -e MV_ADMIN_PASSWORD="$MV_ADMIN_PASSWORD" \
      api node dist/cli.js create-superadmin --username "$MV_ADMIN_USER" --name "$MV_ADMIN_NAME" 2>&1)"
    admin_rc=$?
    set -e
    if [ "$admin_rc" -eq 0 ]; then
      log "Created SUPERADMIN id: $admin_out"
    elif printf '%s' "$admin_out" | grep -qi 'already exists'; then
      log "SUPERADMIN '$MV_ADMIN_USER' already exists; skipping."
    else
      warn "Could not create SUPERADMIN: $admin_out"
    fi
  fi
fi

# 9. Install mvctl globally
if [ -f "$MV_INSTALL_DIR/mvctl" ]; then
  install -m 0755 "$MV_INSTALL_DIR/mvctl" /usr/local/bin/mvctl
  mkdir -p /etc/magnivision
  cat > /etc/magnivision/install.conf <<EOF
MV_INSTALL_DIR=$MV_INSTALL_DIR
MV_COMPOSE_FILE=docker-compose.release.yml
EOF
  chmod 644 /etc/magnivision/install.conf
  log "Installed mvctl to /usr/local/bin/mvctl"
fi

# 10. Print summary & machineId
MACHINE_ID="$(docker compose -f docker-compose.release.yml exec -T api node dist/cli.js machine-id 2>/dev/null | tr -d '[:space:]' || true)"
EFF_HTTP_PORT="$(get_env_val MV_HTTP_PORT)"
EFF_HTTPS_PORT="$(get_env_val MV_HTTPS_PORT)"
EFF_HTTP_PORT="${EFF_HTTP_PORT:-80}"
EFF_HTTPS_PORT="${EFF_HTTPS_PORT:-443}"
if [ "$MV_CADDY_MODE" = "dev" ]; then
  DASHBOARD_URL="http://${MV_SITE_ADDRESS}"
  [ "$EFF_HTTP_PORT" != "80" ] && DASHBOARD_URL="${DASHBOARD_URL}:${EFF_HTTP_PORT}"
else
  DASHBOARD_URL="https://${MV_SITE_ADDRESS}"
  [ "$EFF_HTTPS_PORT" != "443" ] && DASHBOARD_URL="${DASHBOARD_URL}:${EFF_HTTPS_PORT}"
fi

echo ""
echo "============================================================"
echo " MagniVision $MV_VERSION installed successfully"
echo "============================================================"
echo " Dashboard URL : ${DASHBOARD_URL}"
if printf ',%s,' "$COMPOSE_PROFILES" | grep -q ',engine,'; then
  EFF_WEBRTC_PORT="$(get_env_val MV_WEBRTC_UDP_PORT)"
  echo " WebRTC UDP    : ${EFF_WEBRTC_PORT:-8189}/udp (open on LAN firewall)"
fi
echo " Install Dir   : ${MV_INSTALL_DIR}"
echo " Data Dir      : ${MV_DATA_DIR}"
echo " Machine ID    : ${MACHINE_ID:-unavailable (check api logs)}"
echo " CLI           : sudo mvctl status | sudo mvctl update <vX.Y.Z> | sudo mvctl doctor"
echo "============================================================"
