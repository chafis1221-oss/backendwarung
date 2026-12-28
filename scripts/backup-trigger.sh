#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/mnt/storage/warung-catalog}"
DB_PATH="${DATABASE_PATH:-$PROJECT_DIR/data/catalog.db}"
IMAGES_DIR="${IMAGES_DIR:-$PROJECT_DIR/data/images}"

snapshot() {
  {
    for f in "$DB_PATH" "$DB_PATH-wal"; do
      [ -e "$f" ] && stat -c '%n:%Y:%s' "$f"
    done
    [ -d "$IMAGES_DIR" ] && stat -c '%n:%Y' "$IMAGES_DIR"
    [ -d "$IMAGES_DIR" ] && find "$IMAGES_DIR" -mindepth 1 -maxdepth 1 \
      -printf '%f:%T@:%s\n' | LC_ALL=C sort
  } | md5sum | cut -d' ' -f1
}

# Debounce: gabungkan perubahan yang datang beruntun.
sleep 2

for _ in 1 2 3 4 5; do
  before="$(snapshot)"
  "$PROJECT_DIR/scripts/backup.sh"
  after="$(snapshot)"
  if [ "$before" = "$after" ]; then
    exit 0
  fi
  echo "Data berubah saat backup berjalan, ulangi backup..."
  sleep 2
done
