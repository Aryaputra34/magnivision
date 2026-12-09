#!/usr/bin/env bash
set -euo pipefail

VERSION="${1:-}"
OUT_DIR="${2:-dist}"

if [ -z "$VERSION" ]; then
  echo "Usage: $0 <version> [output-dir]" >&2
  exit 2
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGE_PARENT="$(mktemp -d)"
trap 'rm -rf "$STAGE_PARENT"' EXIT

BUNDLE_NAME="magnivision-deploy-${VERSION}"
STAGE_DIR="${STAGE_PARENT}/${BUNDLE_NAME}"
mkdir -p "$STAGE_DIR/caddy/sites" "$STAGE_DIR/postgres/init"

cp "$REPO_ROOT/deploy/docker-compose.release.yml" "$STAGE_DIR/docker-compose.release.yml"
cp "$REPO_ROOT/deploy/.env.release.example" "$STAGE_DIR/.env.release.example"
cp "$REPO_ROOT/deploy/mediamtx.yml" "$STAGE_DIR/mediamtx.yml"
cp "$REPO_ROOT/deploy/README.release.md" "$STAGE_DIR/README.release.md"
cp "$REPO_ROOT/deploy/install.sh" "$STAGE_DIR/install.sh"
cp "$REPO_ROOT/deploy/uninstall.sh" "$STAGE_DIR/uninstall.sh"
cp "$REPO_ROOT/deploy/mvctl" "$STAGE_DIR/mvctl"
cp "$REPO_ROOT/deploy/caddy/Caddyfile" "$STAGE_DIR/caddy/Caddyfile"
cp "$REPO_ROOT/deploy/caddy/sites/"*.caddy "$STAGE_DIR/caddy/sites/"
cp "$REPO_ROOT/deploy/postgres/init/01-api-role.sh" "$STAGE_DIR/postgres/init/01-api-role.sh"
printf '%s\n' "$VERSION" > "$STAGE_DIR/VERSION"

chmod +x "$STAGE_DIR/install.sh" "$STAGE_DIR/uninstall.sh" "$STAGE_DIR/mvctl" "$STAGE_DIR/postgres/init/01-api-role.sh"

mkdir -p "$OUT_DIR"
OUT_ABS="$(cd "$OUT_DIR" && pwd)"
TAR_PATH="${OUT_ABS}/${BUNDLE_NAME}.tar.gz"

tar -C "$STAGE_PARENT" -czf "$TAR_PATH" "$BUNDLE_NAME"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$OUT_ABS" && sha256sum "${BUNDLE_NAME}.tar.gz" > "${BUNDLE_NAME}.tar.gz.sha256")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$OUT_ABS" && shasum -a 256 "${BUNDLE_NAME}.tar.gz" > "${BUNDLE_NAME}.tar.gz.sha256")
fi

echo "Created $TAR_PATH"
