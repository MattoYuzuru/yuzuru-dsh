#!/usr/bin/env bash
# Root helper installed at /usr/local/sbin/dsh-dots-seal-vault (0700 root:root).
# Receives a sealed Tier C1/C2 vault JSON (either age-encrypted when /etc/dsh-dots/age.key exists
# or direct SSH-protected stdin JSON) and pipes directly into `systemd-creds encrypt`
# with ZERO plaintext ever written to disk!

set -euo pipefail

CRED_DIR="/etc/dsh-dots"
CRED_OUT="${CRED_DIR}/vault.cred"
CRED_TMP="${CRED_DIR}/vault.cred.tmp.$$"
AGE_KEY="${CRED_DIR}/age.key"

umask 077
mkdir -p "$CRED_DIR"
chmod 0700 "$CRED_DIR"

cleanup() {
  rm -f "$CRED_TMP"
}
trap cleanup EXIT

if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [--age]" >&2
  exit 2
fi
if [[ "${1:-}" == "--age" ]]; then
  if [[ ! -r "$AGE_KEY" ]]; then
    echo "ERROR: $AGE_KEY not found for --age decryption" >&2
    exit 1
  fi
  age --decrypt -i "$AGE_KEY" | systemd-creds encrypt --name=dsh_dots_vault - "$CRED_TMP"
elif [[ $# -eq 0 ]]; then
  systemd-creds encrypt --name=dsh_dots_vault - "$CRED_TMP"
else
  echo "Unknown argument: $1" >&2
  exit 2
fi

chmod 0600 "$CRED_TMP"
chown root:root "$CRED_TMP"
mv -f "$CRED_TMP" "$CRED_OUT"

echo "Sealed vault written atomically to $CRED_OUT"
