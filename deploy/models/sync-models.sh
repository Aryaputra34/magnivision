#!/bin/sh
set -eu

SRC_DIR="${MV_MODELS_SRC:-/models}"
DEST_DIR="${MV_MODELS_DEST:-/target}"

mkdir -p "$DEST_DIR"

count=0
for src in "$SRC_DIR"/*; do
  [ -e "$src" ] || continue
  name="$(basename "$src")"
  # Never overwrite client custom models; only copy/refresh generic models from the release image.
  cp -f "$src" "$DEST_DIR/$name"
  if [ "$(id -u)" -eq 0 ]; then
    chown 1000:1000 "$DEST_DIR/$name"
  fi
  count=$((count + 1))
done

if [ "$(id -u)" -eq 0 ]; then
  chown 1000:1000 "$DEST_DIR"
fi

echo "Synced $count generic model files into $DEST_DIR"
