#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/mnt/storage/warung-catalog}"
DB_PATH="${DATABASE_PATH:-$PROJECT_DIR/data/catalog.db}"
IMAGES_DIR="${IMAGES_DIR:-$PROJECT_DIR/data/images}"
KEEP="${KEEP:-7}"
BACKUP_ROOTS="${BACKUP_ROOTS:-/mnt/storage/warung-catalog-backup /root/warung-catalog-backup}"

if [ ! -f "$DB_PATH" ]; then
  echo "Database tidak ditemukan: $DB_PATH" >&2
  exit 1
fi

TS="$(date -u +%Y%m%d_%H%M%S)"

prune_old() {
  local root="$1"
  local -a backups=()
  local entry base
  for entry in "$root"/*; do
    [ -d "$entry" ] || continue
    base="$(basename "$entry")"
    [[ "$base" =~ ^[0-9]{8}_[0-9]{6}(-[0-9]+)?$ ]] || continue
    backups+=("$base")
  done
  if [ "${#backups[@]}" -le "$KEEP" ]; then
    return 0
  fi
  local -a sorted=()
  while IFS= read -r base; do
    sorted+=("$base")
  done < <(printf '%s\n' "${backups[@]}" | sort -r)
  local i
  for ((i = KEEP; i < ${#sorted[@]}; i++)); do
    rm -rf -- "$root/${sorted[$i]}"
    echo "Backup lama dihapus: $root/${sorted[$i]}"
  done
}

backup_one() {
  local root="$1"
  mkdir -p "$root"

  # Bersihkan sisa staging yang gagal dijalankan lebih dari 1 jam lalu.
  find "$root" -mindepth 1 -maxdepth 1 -type d -name '.staging-*' -mmin +60 \
    -exec rm -rf -- {} + 2>/dev/null || true

  local staging="$root/.staging-$TS-$$"
  rm -rf -- "$staging"
  mkdir -p "$staging"

  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$DB_PATH" ".backup '$staging/catalog.db'"
  else
    cp "$DB_PATH" "$staging/catalog.db"
    [ -f "$DB_PATH-wal" ] && cp "$DB_PATH-wal" "$staging/catalog.db-wal"
    [ -f "$DB_PATH-shm" ] && cp "$DB_PATH-shm" "$staging/catalog.db-shm"
  fi

  if [ -d "$IMAGES_DIR" ]; then
    cp -a "$IMAGES_DIR" "$staging/images"
  fi

  local dest="$root/$TS"
  local n=1
  while [ -e "$dest" ]; do
    dest="$root/${TS}-$n"
    n=$((n + 1))
  done
  mv -- "$staging" "$dest"

  if [ "$KEEP" -gt 0 ]; then
    prune_old "$root"
  fi

  echo "Backup selesai: $dest"
}

failed=0
for root in $BACKUP_ROOTS; do
  if ( set -euo pipefail; backup_one "$root" ); then
    :
  else
    echo "Backup gagal: $root" >&2
    failed=1
  fi
done

exit "$failed"
