#!/usr/bin/env bash
# Safe online SQLite WAL backup script (scheduled daily after the Dreamer run).
# Never `cp` a live WAL database — uses `sqlite3 .backup` + `zstd` + rolling retention.

set -euo pipefail

DATA_ROOT="${DSH_DOTS_DATA_ROOT:-/var/lib/dsh-dots}"
DB_PATH="${DSH_DOTS_DB_PATH:-${DATA_ROOT}/db/brain.sqlite}"
BACKUP_DIR="${DSH_DOTS_BACKUP_DIR:-${DATA_ROOT}/backups}"
RETENTION_DAYS="${DSH_DOTS_BACKUP_RETENTION_DAYS:-14}"
STAMP="$(date +%F)"
FINAL_OUT="${BACKUP_DIR}/brain-${STAMP}.sqlite.zst"

if [[ ! "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "ERROR: DSH_DOTS_BACKUP_RETENTION_DAYS must be a non-negative integer" >&2
  exit 2
fi
if [[ ! -f "$DB_PATH" ]]; then
  echo "[backup-sqlite] Database not found at $DB_PATH; skipping." >&2
  exit 0
fi
for bin in sqlite3 zstd; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ERROR: required backup tool not found: $bin" >&2
    exit 1
  fi
done

umask 077
mkdir -p -m 0700 "$BACKUP_DIR"

# Private temporary directory avoids predictable /tmp snapshot names and symlink races.
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dsh-dots-backup-${STAMP}-XXXXXX")"
chmod 0700 "$TMP_DIR"
TMP_SNAP="${TMP_DIR}/brain-snap.sqlite"

cleanup() {
  rm -rf -- "$TMP_DIR"
  rm -f -- "${FINAL_OUT}.tmp.$$"
}
trap cleanup EXIT

sqlite3 "$DB_PATH" ".timeout 5000" ".backup '${TMP_SNAP}'"

# Verify the snapshot before compressing and publishing it.
INTEGRITY="$(sqlite3 "$TMP_SNAP" "PRAGMA integrity_check;")"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "ERROR: SQLite backup integrity check failed: $INTEGRITY" >&2
  exit 1
fi

# Preserve container UID 10001 ownership if SQLite opened/created WAL sidecars while container was stopped
for sidecar in "${DB_PATH}-wal" "${DB_PATH}-shm"; do
  if [[ -f "$sidecar" ]]; then
    chown 10001:10001 "$sidecar" 2>/dev/null || true
  fi
done

TMP_OUT="${FINAL_OUT}.tmp.$$"
zstd -9 --force --quiet "$TMP_SNAP" -o "$TMP_OUT"
chmod 0600 "$TMP_OUT"
mv -f "$TMP_OUT" "$FINAL_OUT"

find "$BACKUP_DIR" -maxdepth 1 -type f -name 'brain-*.sqlite.zst' -mtime +"$RETENTION_DAYS" -delete

echo "[backup-sqlite] Created safe WAL snapshot: $FINAL_OUT"
