#!/bin/sh
set -eu

# Entrypoint supporting both:
#  1. Unprivileged UID 10001 execution with systemd tmpfs-staged vault (`/run/secrets/dsh_dots_vault`)
#  2. Optional root-to-10001 drop-priv mode opening root-only LoadCredentialEncrypted secret onto FD 3
#     so UID 10001 reads the vault once from FD 3 and never retains filesystem read permission.

VAULT_PATH="${DSH_DOTS_VAULT_FILE:-/run/secrets/dsh_dots_vault}"
DATA_DIR="${DSH_DOTS_DATA_DIR:-/data}"

if [ "$(id -u)" -eq 0 ] && command -v setpriv >/dev/null 2>&1; then
  if [ -r "$VAULT_PATH" ]; then
    exec 3<"$VAULT_PATH"
    export DSH_DOTS_VAULT_FD=3
    unset DSH_DOTS_VAULT_FILE
  fi
  exec setpriv --reuid=10001 --regid=10001 --clear-groups -- "$@"
fi

# Ensure writable data subdirectories exist under the mounted rw volume (safe under read_only rootfs)
if [ -d "$DATA_DIR" ] && [ -w "$DATA_DIR" ]; then
  mkdir -p "$DATA_DIR/db" "$DATA_DIR/forensic" 2>/dev/null || true
fi

exec "$@"
