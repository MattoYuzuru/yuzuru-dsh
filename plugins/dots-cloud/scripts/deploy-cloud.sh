#!/usr/bin/env bash
# Idempotent deployment helper for `dsh-dots-cloud` on a self-hosted Linux host
# (Docker Compose + systemd + encrypted vault credential).
#
# Safe defaults:
#  - The service is published on loopback (127.0.0.1:3840) unless `--bind-addr` is given.
#  - `--host` (or DSH_DOTS_SSH_HOST) is required; there is no built-in personal hostname.
#  - Secrets are never synced from the working tree (excluded) and never passed in argv.
#  - Portable knobs from .env.example (paths, subnets, firewall env, images, port) are
#    passed to the server and written to /etc/dsh-dots/compose.env (root 0600).
#
# Usage:
#   ./scripts/deploy-cloud.sh --host <ssh-host> [--with-browser] [--with-telegram]
#                              [--bind-addr <loopback|private-ip>] [--allow-remote-bind]
#   ./scripts/deploy-cloud.sh --host <ssh-host> --print-config   # validate + show resolved values
#
# Values may be supplied via exported environment variables or a local `.env`
# file in the package directory (DSH_DOTS_* and TZ only, parsed without executing shell).
# Optional environment overrides: DSH_DOTS_DATA_ROOT, DSH_DOTS_CONFIG_DIR,
# DSH_DOTS_TELEGRAM_DATA_DIR, DSH_DOTS_DOCKER_SUBNET, DSH_DOTS_BROWSER_SUBNET,
# DSH_DOTS_BRAIN_IP, DSH_DOTS_PROTECTED_SUBNETS, DSH_DOTS_PUBLIC_IF,
# DSH_DOTS_ALLOWED_BINDS, DSH_DOTS_NFT_TABLE/CHAIN/IFACES, DSH_DOTS_BROWSER_EGRESS_GUARD,
# DSH_DOTS_TELEGRAM_BUILD_CONTEXT/ENV_FILE, DSH_DOTS_VAULT_HOST_PATH, DSH_DOTS_HOST_PORT,
# DSH_DOTS_PROTECTED_PORTS, DSH_DOTS_NODE_ID, DSH_DOTS_TELEGRAM_BIND_ADDR,
# DSH_DOTS_TELEGRAM_HOST_PORT, DSH_DOTS_TELEGRAM_CHAT_ID, DSH_DOTS_TELEGRAM_ALLOWED_SENDERS,
# DSH_DOTS_BACKUP_RETENTION_DAYS, TZ, DSH_DOTS_NODE_IMAGE, DSH_DOTS_IMAGE,
# DSH_DOTS_STEEL_IMAGE, DSH_DOTS_TELEGRAM_IMAGE, DSH_DOTS_STEEL_ENABLED, DSH_DOTS_TELEGRAM_MODE.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

load_dotenv() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  local line key val raw cleaned quote ch i
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*# || "$line" =~ ^[[:space:]]*$ ]] && continue
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    raw="${BASH_REMATCH[2]}"
    case "$key" in
      DSH_DOTS_*|TZ) ;;
      *) continue ;;
    esac
    cleaned=""
    quote=""
    for ((i = 0; i < ${#raw}; i++)); do
      ch="${raw:i:1}"
      if [[ -n "$quote" ]]; then
        cleaned+="$ch"
        if [[ "$quote" == '"' && "$ch" == "\\" && $((i + 1)) -lt ${#raw} ]]; then
          i=$((i + 1))
          cleaned+="${raw:i:1}"
        elif [[ "$ch" == "$quote" ]]; then
          quote=""
        fi
      else
        if [[ "$ch" == '"' || "$ch" == "'" ]]; then
          quote="$ch"
          cleaned+="$ch"
        elif [[ "$ch" == '#' && ( $i -eq 0 || "${raw:i-1:1}" =~ [[:space:]] ) ]]; then
          break
        else
          cleaned+="$ch"
        fi
      fi
    done
    val="$cleaned"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ ${#val} -ge 2 && "${val:0:1}" == '"' && "${val: -1}" == '"' ]]; then
      val="${val:1:${#val}-2}"
    elif [[ ${#val} -ge 2 && "${val:0:1}" == "'" && "${val: -1}" == "'" ]]; then
      val="${val:1:${#val}-2}"
    fi
    if [[ -z "${!key+x}" ]]; then
      printf -v "$key" '%s' "$val"
      export "$key"
    fi
  done < "$file"
}

load_dotenv "$REPO_DIR/.env"

normalize_abs_path() {
  local p="$1"
  p="$(printf '%s' "$p" | tr -s '/')"
  while [[ "$p" == *"/./"* ]]; do p="${p//\/.\//\/}"; done
  if [[ "$p" == *"/." ]]; then p="${p%/.}"; fi
  while [[ "$p" == *"/./"* ]]; do p="${p//\/.\//\/}"; done
  [[ -z "$p" ]] && p="/"
  if [[ "$p" != "/" ]]; then
    p="${p%/}"
  fi
  printf '%s' "$p"
}

normalize_rel_path() {
  local p="$1"
  p="$(printf '%s' "$p" | tr -s '/')"
  while [[ "$p" == ./* ]]; do p="${p#./}"; done
  while [[ "$p" == *"/./"* ]]; do p="${p//\/.\//\/}"; done
  if [[ "$p" == *"/." ]]; then p="${p%/.}"; fi
  [[ "$p" == "." ]] && p=""
  printf '%s' "$p"
}

SSH_HOST="${DSH_DOTS_SSH_HOST:-}"
REMOTE_DIR="/srv/dsh-dots"
WITH_BROWSER=0
WITH_TELEGRAM=0
PRINT_CONFIG=0
BIND_ADDR="${DSH_DOTS_BIND_ADDR:-127.0.0.1}"
ALLOW_REMOTE_BIND=0
TELEGRAM_BIND_ADDR="${DSH_DOTS_TELEGRAM_BIND_ADDR:-127.0.0.1}"
TELEGRAM_HOST_PORT="${DSH_DOTS_TELEGRAM_HOST_PORT:-8765}"
VPN_BIND_ADDR="${DSH_DOTS_VPN_BIND_ADDR:-}"
TELEGRAM_VPN_BIND_ADDR="${DSH_DOTS_TELEGRAM_VPN_BIND_ADDR:-}"
NODE_ID="${DSH_DOTS_NODE_ID:-cloud}"
TELEGRAM_CHAT_ID="${DSH_DOTS_TELEGRAM_CHAT_ID:-me}"
TELEGRAM_ALLOWED_SENDERS="${DSH_DOTS_TELEGRAM_ALLOWED_SENDERS:-}"
BACKUP_RETENTION_DAYS="${DSH_DOTS_BACKUP_RETENTION_DAYS:-14}"

DATA_ROOT="${DSH_DOTS_DATA_ROOT:-/var/lib/dsh-dots}"
CONFIG_DIR="${DSH_DOTS_CONFIG_DIR:-${REMOTE_DIR}/config}"
TELEGRAM_DATA_DIR="${DSH_DOTS_TELEGRAM_DATA_DIR:-${DATA_ROOT}/telegram-mcp}"
DOCKER_SUBNET="${DSH_DOTS_DOCKER_SUBNET:-172.30.42.0/24}"
BROWSER_SUBNET="${DSH_DOTS_BROWSER_SUBNET:-172.30.43.0/24}"
BRAIN_IP="${DSH_DOTS_BRAIN_IP:-172.30.42.10}"
PROTECTED_SUBNETS="${DSH_DOTS_PROTECTED_SUBNETS:-${DOCKER_SUBNET},${BROWSER_SUBNET}}"
PUBLIC_IF="${DSH_DOTS_PUBLIC_IF:-}"
ALLOWED_BINDS="${DSH_DOTS_ALLOWED_BINDS:-127.0.0.1,::1,localhost}"
NFT_TABLE="${DSH_DOTS_NFT_TABLE:-}"
NFT_CHAIN="${DSH_DOTS_NFT_CHAIN:-}"
NFT_IFACES="${DSH_DOTS_NFT_IFACES:-}"
BROWSER_EGRESS_GUARD="${DSH_DOTS_BROWSER_EGRESS_GUARD:-true}"
TELEGRAM_BUILD_CONTEXT="${DSH_DOTS_TELEGRAM_BUILD_CONTEXT:-./telegram-mcp}"
TELEGRAM_ENV_FILE="${DSH_DOTS_TELEGRAM_ENV_FILE:-/run/dsh-dots-secrets/telegram_mcp.env}"
VAULT_HOST_PATH="${DSH_DOTS_VAULT_HOST_PATH:-/run/dsh-dots-secrets/dsh_dots_vault}"
HOST_PORT="${DSH_DOTS_HOST_PORT:-3840}"
VPN_HOST_PORT="${DSH_DOTS_VPN_HOST_PORT:-${HOST_PORT}}"
PROTECTED_PORTS="${DSH_DOTS_PROTECTED_PORTS:-${HOST_PORT},3841,8765}"
TZ_VAL="${TZ:-UTC}"
NODE_IMAGE="${DSH_DOTS_NODE_IMAGE:-node:24-slim}"
CORE_IMAGE="${DSH_DOTS_IMAGE:-local/dsh-dots-cloud:1.0.0}"
STEEL_IMAGE="${DSH_DOTS_STEEL_IMAGE:-ghcr.io/steel-dev/steel-browser:latest}"
TELEGRAM_IMAGE="${DSH_DOTS_TELEGRAM_IMAGE:-local/dsh-dots-telegram-mcp:1.0.0}"

DATA_ROOT="$(normalize_abs_path "$DATA_ROOT")"
CONFIG_DIR="$(normalize_abs_path "$CONFIG_DIR")"
TELEGRAM_DATA_DIR="$(normalize_abs_path "$TELEGRAM_DATA_DIR")"
TELEGRAM_ENV_FILE="$(normalize_abs_path "$TELEGRAM_ENV_FILE")"
VAULT_HOST_PATH="$(normalize_abs_path "$VAULT_HOST_PATH")"
if [[ "$TELEGRAM_BUILD_CONTEXT" == /* ]]; then
  TELEGRAM_BUILD_CONTEXT="$(normalize_abs_path "$TELEGRAM_BUILD_CONTEXT")"
else
  TELEGRAM_BUILD_CONTEXT="$(normalize_rel_path "$TELEGRAM_BUILD_CONTEXT")"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-browser)
      WITH_BROWSER=1
      shift
      ;;
    --with-telegram)
      WITH_TELEGRAM=1
      shift
      ;;
    --host)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Missing value for --host" >&2
        exit 2
      fi
      SSH_HOST="$2"
      shift 2
      ;;
    --bind-addr)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Missing value for --bind-addr" >&2
        exit 2
      fi
      BIND_ADDR="$2"
      shift 2
      ;;
    --allow-remote-bind)
      ALLOW_REMOTE_BIND=1
      shift
      ;;
    --print-config)
      PRINT_CONFIG=1
      shift
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$SSH_HOST" ]]; then
  echo "Missing SSH host: pass --host <ssh-host> or set DSH_DOTS_SSH_HOST" >&2
  exit 2
fi
if [[ "$SSH_HOST" == -* || ! "$SSH_HOST" =~ ^[A-Za-z0-9._@-]+$ ]]; then
  echo "Invalid SSH host: $SSH_HOST" >&2
  exit 2
fi
if [[ ! "$BIND_ADDR" =~ ^[A-Za-z0-9.:_-]+$ && ! "$BIND_ADDR" =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
  echo "Invalid bind address: $BIND_ADDR" >&2
  exit 2
fi

is_loopback_bind() {
  local addr="${1#[}"
  addr="${addr%]}"
  [[ "$addr" == "127.0.0.1" || "$addr" == "localhost" || "$addr" == "::1" ]]
}

if ! is_loopback_bind "$BIND_ADDR" && [[ "$ALLOW_REMOTE_BIND" -ne 1 ]]; then
  echo "Refusing non-loopback --bind-addr $BIND_ADDR without --allow-remote-bind" >&2
  echo "Prefer loopback plus an SSH tunnel or a private/VPN interface via docker-compose.override.yml." >&2
  exit 2
fi
if [[ ! "$TELEGRAM_BIND_ADDR" =~ ^[A-Za-z0-9.:_-]+$ && ! "$TELEGRAM_BIND_ADDR" =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_BIND_ADDR: $TELEGRAM_BIND_ADDR" >&2
  exit 2
fi
if ! is_loopback_bind "$TELEGRAM_BIND_ADDR" && [[ "$ALLOW_REMOTE_BIND" -ne 1 ]]; then
  echo "Refusing non-loopback DSH_DOTS_TELEGRAM_BIND_ADDR $TELEGRAM_BIND_ADDR without --allow-remote-bind" >&2
  exit 2
fi
if [[ -n "$VPN_BIND_ADDR" && ! "$VPN_BIND_ADDR" =~ ^[A-Za-z0-9.:_-]+$ && ! "$VPN_BIND_ADDR" =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
  echo "Invalid DSH_DOTS_VPN_BIND_ADDR: $VPN_BIND_ADDR" >&2
  exit 2
fi
if [[ -n "$TELEGRAM_VPN_BIND_ADDR" && ! "$TELEGRAM_VPN_BIND_ADDR" =~ ^[A-Za-z0-9.:_-]+$ && ! "$TELEGRAM_VPN_BIND_ADDR" =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_VPN_BIND_ADDR: $TELEGRAM_VPN_BIND_ADDR" >&2
  exit 2
fi

validate_abs_path() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^/[A-Za-z0-9._/@-]+$ ]]; then
    echo "Invalid $name (must be an absolute path without spaces/quotes): $value" >&2
    exit 2
  fi
  local IFS='/'
  local part
  for part in ${value#/}; do
    if [[ "$part" == ".." || "$part" == "." ]]; then
      echo "Invalid $name (must not contain '.' or '..' segments): $value" >&2
      exit 2
    fi
  done
}

validate_tmpfs_path() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^/run/dsh-dots-secrets/[A-Za-z0-9._-]+$ ]]; then
    echo "Invalid $name: must be a direct file under /run/dsh-dots-secrets/ (tmpfs credential mount): $value" >&2
    exit 2
  fi
  local base="${value#/run/dsh-dots-secrets/}"
  if [[ "$base" == "." || "$base" == ".." ]]; then
    echo "Invalid $name: must be a real credential filename under /run/dsh-dots-secrets/: $value" >&2
    exit 2
  fi
}

validate_cidr() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]]; then
    echo "Invalid $name CIDR: $value" >&2
    exit 2
  fi
}

validate_abs_path DSH_DOTS_DATA_ROOT "$DATA_ROOT"
validate_abs_path DSH_DOTS_CONFIG_DIR "$CONFIG_DIR"
validate_abs_path DSH_DOTS_TELEGRAM_DATA_DIR "$TELEGRAM_DATA_DIR"
validate_tmpfs_path DSH_DOTS_TELEGRAM_ENV_FILE "$TELEGRAM_ENV_FILE"
validate_tmpfs_path DSH_DOTS_VAULT_HOST_PATH "$VAULT_HOST_PATH"
if [[ "$TELEGRAM_ENV_FILE" == "$VAULT_HOST_PATH" ]]; then
  echo "Invalid credential paths: DSH_DOTS_TELEGRAM_ENV_FILE and DSH_DOTS_VAULT_HOST_PATH must differ" >&2
  exit 2
fi
if [[ ! "$TELEGRAM_BUILD_CONTEXT" =~ ^[A-Za-z0-9._/@-]+$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_BUILD_CONTEXT: $TELEGRAM_BUILD_CONTEXT" >&2
  exit 2
fi
IFS='/' read -r -a _context_parts <<< "$TELEGRAM_BUILD_CONTEXT"
for _part in "${_context_parts[@]}"; do
  if [[ "$_part" == ".." || "$_part" == "." ]]; then
    echo "Invalid DSH_DOTS_TELEGRAM_BUILD_CONTEXT (must not contain '.' or '..'): $TELEGRAM_BUILD_CONTEXT" >&2
    exit 2
  fi
done
if [[ "$CONFIG_DIR" == "$REMOTE_DIR" ]]; then
  echo "Invalid DSH_DOTS_CONFIG_DIR: must not equal the install directory $REMOTE_DIR" >&2
  exit 2
fi
if [[ "$DATA_ROOT" == "$REMOTE_DIR" || "$TELEGRAM_DATA_DIR" == "$REMOTE_DIR" ]]; then
  echo "Invalid data directory: must not equal the install directory $REMOTE_DIR" >&2
  exit 2
fi
validate_cidr DSH_DOTS_DOCKER_SUBNET "$DOCKER_SUBNET"
validate_cidr DSH_DOTS_BROWSER_SUBNET "$BROWSER_SUBNET"
IFS=',' read -r -a _protected_list <<< "$PROTECTED_SUBNETS"
for _cidr in "${_protected_list[@]}"; do
  [[ -z "$_cidr" ]] && continue
  validate_cidr DSH_DOTS_PROTECTED_SUBNETS "$_cidr"
done
if [[ ! "$BRAIN_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "Invalid DSH_DOTS_BRAIN_IP: $BRAIN_IP" >&2
  exit 2
fi
if [[ -n "$PUBLIC_IF" && ! "$PUBLIC_IF" =~ ^[A-Za-z0-9_.-]{1,15}$ ]]; then
  echo "Invalid DSH_DOTS_PUBLIC_IF: $PUBLIC_IF" >&2
  exit 2
fi
if [[ ! "$ALLOWED_BINDS" =~ ^[A-Za-z0-9.,:_-]+$ ]]; then
  echo "Invalid DSH_DOTS_ALLOWED_BINDS: $ALLOWED_BINDS" >&2
  exit 2
fi
if [[ -n "$NFT_TABLE" && ! "$NFT_TABLE" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "Invalid DSH_DOTS_NFT_TABLE: $NFT_TABLE" >&2
  exit 2
fi
if [[ -n "$NFT_CHAIN" && ! "$NFT_CHAIN" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "Invalid DSH_DOTS_NFT_CHAIN: $NFT_CHAIN" >&2
  exit 2
fi
if [[ -n "$NFT_IFACES" && ! "$NFT_IFACES" =~ ^[A-Za-z0-9_.,-]+$ ]]; then
  echo "Invalid DSH_DOTS_NFT_IFACES: $NFT_IFACES" >&2
  exit 2
fi
if [[ "$BROWSER_EGRESS_GUARD" != "true" && "$BROWSER_EGRESS_GUARD" != "false" ]]; then
  echo "DSH_DOTS_BROWSER_EGRESS_GUARD must be true or false" >&2
  exit 2
fi
if [[ ! "$HOST_PORT" =~ ^[0-9]{1,5}$ ]] || (( HOST_PORT < 1 || HOST_PORT > 65535 )); then
  echo "Invalid DSH_DOTS_HOST_PORT: $HOST_PORT" >&2
  exit 2
fi
if [[ ! "$TELEGRAM_HOST_PORT" =~ ^[0-9]{1,5}$ ]] || (( TELEGRAM_HOST_PORT < 1 || TELEGRAM_HOST_PORT > 65535 )); then
  echo "Invalid DSH_DOTS_TELEGRAM_HOST_PORT: $TELEGRAM_HOST_PORT" >&2
  exit 2
fi
if [[ ! "$VPN_HOST_PORT" =~ ^[0-9]{1,5}$ ]] || (( VPN_HOST_PORT < 1 || VPN_HOST_PORT > 65535 )); then
  echo "Invalid DSH_DOTS_VPN_HOST_PORT: $VPN_HOST_PORT" >&2
  exit 2
fi
if [[ ! "$NODE_ID" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "Invalid DSH_DOTS_NODE_ID: $NODE_ID" >&2
  exit 2
fi
if [[ ! "$TELEGRAM_CHAT_ID" =~ ^[A-Za-z0-9_@.-]{1,128}$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_CHAT_ID: $TELEGRAM_CHAT_ID" >&2
  exit 2
fi
if [[ -n "$TELEGRAM_ALLOWED_SENDERS" && ! "$TELEGRAM_ALLOWED_SENDERS" =~ ^[A-Za-z0-9_@.,-]+$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_ALLOWED_SENDERS: $TELEGRAM_ALLOWED_SENDERS" >&2
  exit 2
fi
if [[ ! "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "Invalid DSH_DOTS_BACKUP_RETENTION_DAYS: $BACKUP_RETENTION_DAYS" >&2
  exit 2
fi
if [[ ! "$PROTECTED_PORTS" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
  echo "Invalid DSH_DOTS_PROTECTED_PORTS: $PROTECTED_PORTS" >&2
  exit 2
fi
if [[ ! "$TZ_VAL" =~ ^[A-Za-z0-9_/+.-]+$ ]]; then
  echo "Invalid TZ: $TZ_VAL" >&2
  exit 2
fi
for _image in "$NODE_IMAGE" "$CORE_IMAGE" "$STEEL_IMAGE" "$TELEGRAM_IMAGE"; do
  if [[ ! "$_image" =~ ^[A-Za-z0-9._/:@-]+$ ]]; then
    echo "Invalid image reference: $_image" >&2
    exit 2
  fi
done

PROFILE_ITEMS=()
if [[ "$WITH_BROWSER" -eq 1 ]]; then
  PROFILE_ITEMS+=("browser")
fi
if [[ "$WITH_TELEGRAM" -eq 1 ]]; then
  PROFILE_ITEMS+=("telegram")
fi

COMPOSE_PROFILES_CSV="$(IFS=,; echo "${PROFILE_ITEMS[*]:-}")"
if [[ "$WITH_BROWSER" -eq 1 ]]; then
  STEEL_ENABLED="true"
else
  STEEL_ENABLED="${DSH_DOTS_STEEL_ENABLED:-false}"
fi
if [[ "$STEEL_ENABLED" != "true" && "$STEEL_ENABLED" != "false" ]]; then
  echo "DSH_DOTS_STEEL_ENABLED must be true or false" >&2
  exit 2
fi
if [[ "$WITH_TELEGRAM" -eq 1 ]]; then
  TELEGRAM_MODE="auto"
else
  TELEGRAM_MODE="${DSH_DOTS_TELEGRAM_MODE:-mac_bridge}"
fi
if [[ "$TELEGRAM_MODE" != "cloud_mcp" && "$TELEGRAM_MODE" != "mac_bridge" && "$TELEGRAM_MODE" != "auto" ]]; then
  echo "DSH_DOTS_TELEGRAM_MODE must be cloud_mcp, mac_bridge or auto" >&2
  exit 2
fi
HOST_BIND_ADDR="$BIND_ADDR"
if [[ "$BIND_ADDR" == "0.0.0.0" || "$BIND_ADDR" == "::" ]]; then
  HEALTH_HOST="127.0.0.1"
else
  HEALTH_HOST="$BIND_ADDR"
fi
if [[ "$HEALTH_HOST" == *:* && "$HEALTH_HOST" != \[* ]]; then
  HEALTH_HOST="[${HEALTH_HOST}]"
fi

RSYNC_PROTECTED_PATHS=()
add_rsync_protected_path() {
  local p="${1%/}"
  [[ "$p" == "${REMOTE_DIR}/"* ]] || return 0
  local rel="${p#"${REMOTE_DIR}"/}"
  [[ -z "$rel" || "$rel" == "." || "$rel" == ".." ]] && return 0
  local existing
  for existing in "${RSYNC_PROTECTED_PATHS[@]:-}"; do
    [[ "$existing" == "/${rel}" ]] && return 0
  done
  RSYNC_PROTECTED_PATHS+=("/${rel}")
}
if [[ "$CONFIG_DIR" != "${REMOTE_DIR}/config" ]]; then
  add_rsync_protected_path "$CONFIG_DIR"
fi
add_rsync_protected_path "$DATA_ROOT"
add_rsync_protected_path "$TELEGRAM_DATA_DIR"
if [[ "$TELEGRAM_BUILD_CONTEXT" == /* ]]; then
  add_rsync_protected_path "$TELEGRAM_BUILD_CONTEXT"
else
  CTX_REL="${TELEGRAM_BUILD_CONTEXT#./}"
  CTX_REL="${CTX_REL%/}"
  if [[ -n "$CTX_REL" && "$CTX_REL" != "." && "$CTX_REL" != ".." ]]; then
    RSYNC_PROTECTED_PATHS+=("/${CTX_REL}")
  fi
fi

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=yes)
EMPTY_ARG_SENTINEL='%EMPTY_ARG%'
encode_arg() {
  if [[ -z "$1" ]]; then
    printf '%s' "$EMPTY_ARG_SENTINEL"
  else
    printf '%s' "$1"
  fi
}
remote_arg() {
  printf '%q' "$(encode_arg "$1")"
}

if [[ "$PRINT_CONFIG" -eq 1 ]]; then
  printf 'DSH_DOTS_BIND_ADDR=%s\n' "$HOST_BIND_ADDR"
  printf 'DSH_DOTS_HOST_PORT=%s\n' "$HOST_PORT"
  printf 'DSH_DOTS_DATA_ROOT=%s\n' "$DATA_ROOT"
  printf 'DSH_DOTS_CONFIG_DIR=%s\n' "$CONFIG_DIR"
  printf 'DSH_DOTS_TELEGRAM_DATA_DIR=%s\n' "$TELEGRAM_DATA_DIR"
  printf 'DSH_DOTS_DOCKER_SUBNET=%s\n' "$DOCKER_SUBNET"
  printf 'DSH_DOTS_BROWSER_SUBNET=%s\n' "$BROWSER_SUBNET"
  printf 'DSH_DOTS_BRAIN_IP=%s\n' "$BRAIN_IP"
  printf 'DSH_DOTS_PROTECTED_SUBNETS=%s\n' "$PROTECTED_SUBNETS"
  printf 'DSH_DOTS_PUBLIC_IF=%s\n' "$PUBLIC_IF"
  printf 'DSH_DOTS_ALLOWED_BINDS=%s\n' "$ALLOWED_BINDS"
  printf 'DSH_DOTS_NFT_TABLE=%s\n' "$NFT_TABLE"
  printf 'DSH_DOTS_NFT_CHAIN=%s\n' "$NFT_CHAIN"
  printf 'DSH_DOTS_NFT_IFACES=%s\n' "$NFT_IFACES"
  printf 'DSH_DOTS_BROWSER_EGRESS_GUARD=%s\n' "$BROWSER_EGRESS_GUARD"
  printf 'DSH_DOTS_TELEGRAM_BUILD_CONTEXT=%s\n' "$TELEGRAM_BUILD_CONTEXT"
  printf 'DSH_DOTS_TELEGRAM_ENV_FILE=%s\n' "$TELEGRAM_ENV_FILE"
  printf 'DSH_DOTS_VAULT_HOST_PATH=%s\n' "$VAULT_HOST_PATH"
  printf 'DSH_DOTS_PROTECTED_PORTS=%s\n' "$PROTECTED_PORTS"
  printf 'DSH_DOTS_NODE_IMAGE=%s\n' "$NODE_IMAGE"
  printf 'DSH_DOTS_IMAGE=%s\n' "$CORE_IMAGE"
  printf 'DSH_DOTS_STEEL_IMAGE=%s\n' "$STEEL_IMAGE"
  printf 'DSH_DOTS_TELEGRAM_IMAGE=%s\n' "$TELEGRAM_IMAGE"
  printf 'DSH_DOTS_NODE_ID=%s\n' "$NODE_ID"
  printf 'DSH_DOTS_TELEGRAM_BIND_ADDR=%s\n' "$TELEGRAM_BIND_ADDR"
  printf 'DSH_DOTS_TELEGRAM_HOST_PORT=%s\n' "$TELEGRAM_HOST_PORT"
  printf 'DSH_DOTS_TELEGRAM_CHAT_ID=%s\n' "$TELEGRAM_CHAT_ID"
  printf 'DSH_DOTS_TELEGRAM_ALLOWED_SENDERS=%s\n' "$TELEGRAM_ALLOWED_SENDERS"
  printf 'DSH_DOTS_BACKUP_RETENTION_DAYS=%s\n' "$BACKUP_RETENTION_DAYS"
  printf 'DSH_DOTS_VPN_BIND_ADDR=%s\n' "$VPN_BIND_ADDR"
  printf 'DSH_DOTS_VPN_HOST_PORT=%s\n' "$VPN_HOST_PORT"
  printf 'DSH_DOTS_TELEGRAM_VPN_BIND_ADDR=%s\n' "$TELEGRAM_VPN_BIND_ADDR"
  printf 'TZ=%s\n' "$TZ_VAL"
  printf 'COMPOSE_PROFILES=%s\n' "$COMPOSE_PROFILES_CSV"
  printf 'DSH_DOTS_STEEL_ENABLED=%s\n' "$STEEL_ENABLED"
  printf 'DSH_DOTS_TELEGRAM_MODE=%s\n' "$TELEGRAM_MODE"
  printf 'RSYNC_PROTECTED_PATHS=%s\n' "${RSYNC_PROTECTED_PATHS[*]:-}"
  exit 0
fi

echo "[deploy] Target=${SSH_HOST} BIND_ADDR=${HOST_BIND_ADDR}:${HOST_PORT} DATA_ROOT=${DATA_ROOT} COMPOSE_PROFILES='${COMPOSE_PROFILES_CSV}' STEEL=${STEEL_ENABLED} TELEGRAM_MODE=${TELEGRAM_MODE}"

echo "[deploy] 1. Running local syntax checks and tests first..."
bash -n "$REPO_DIR/scripts/deploy-cloud.sh" "$REPO_DIR"/deploy/*.sh
(cd "$REPO_DIR" && npm run check && npm test)

echo "[deploy] 2. Provisioning isolated directories on $SSH_HOST..."
ssh "${SSH_OPTS[@]}" -- "$SSH_HOST" bash -s -- "$DATA_ROOT" "$TELEGRAM_DATA_DIR" "$CONFIG_DIR" <<'EOF'
set -euo pipefail
DATA_ROOT="$1"
TELEGRAM_DATA_DIR="$2"
CONFIG_DIR="$3"
sudo install -d -m 0755 /srv/dsh-dots /srv/dsh-dots/config /srv/dsh-dots/deploy /srv/dsh-dots/src
sudo install -d -m 0700 /etc/dsh-dots
sudo install -d -o 10001 -g 10001 -m 0700 \
  "$DATA_ROOT" \
  "$DATA_ROOT/db" \
  "$DATA_ROOT/forensic" \
  "$DATA_ROOT/archive" \
  "$DATA_ROOT/soul" \
  "$DATA_ROOT/backups" \
  "$TELEGRAM_DATA_DIR"
sudo install -d -m 0755 "$CONFIG_DIR"
sudo chown -R 10001:10001 "$DATA_ROOT/db" "$DATA_ROOT/forensic" "$DATA_ROOT/archive" "$DATA_ROOT/soul" "$DATA_ROOT/backups" "$TELEGRAM_DATA_DIR"
sudo chown -R "$(id -un):$(id -gn)" /srv/dsh-dots
# Re-assert container ownership after the app-tree chown so protected data dirs inside /srv stay writable.
sudo chown -R 10001:10001 "$DATA_ROOT" "$TELEGRAM_DATA_DIR"
EOF

echo "[deploy] 3. Syncing dsh-dots-cloud source & config to $SSH_HOST:$REMOTE_DIR..."
RSYNC_ARGS=(
  -az --delete
  -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"
  --exclude '.git'
  --exclude '.data'
  --exclude '.env'
  --exclude '.env.*'
  --exclude 'node_modules'
  --exclude 'test'
  --exclude '*.pem'
  --exclude '*.key'
  --exclude '*.sqlite'
  --exclude '*.sqlite-*'
  --exclude '*auth*.json'
  --exclude '.credentials*'
  --exclude 'telegram-mcp'
  --exclude 'docker-compose.override.yml'
  --exclude '.DS_Store'
)
# Protect user-managed directories inside the deploy tree from rsync --delete:
# custom config/data dirs and custom Telegram build contexts.
for _protected in "${RSYNC_PROTECTED_PATHS[@]}"; do
  RSYNC_ARGS+=(--exclude "$_protected")
done
rsync "${RSYNC_ARGS[@]}" "$REPO_DIR/" "${SSH_HOST}:${REMOTE_DIR}/"

echo "[deploy] 4. Installing systemd unit, compose.env, seal helper, firewall guard & backup cron..."
ssh "${SSH_OPTS[@]}" -- "$SSH_HOST" bash -s -- \
  "$(remote_arg "$COMPOSE_PROFILES_CSV")" "$(remote_arg "$STEEL_ENABLED")" "$(remote_arg "$TELEGRAM_MODE")" \
  "$(remote_arg "$SSH_HOST")" "$(remote_arg "$HOST_BIND_ADDR")" "$(remote_arg "$HEALTH_HOST")" \
  "$(remote_arg "$DATA_ROOT")" "$(remote_arg "$CONFIG_DIR")" "$(remote_arg "$TELEGRAM_DATA_DIR")" \
  "$(remote_arg "$DOCKER_SUBNET")" "$(remote_arg "$BROWSER_SUBNET")" "$(remote_arg "$BRAIN_IP")" \
  "$(remote_arg "$PROTECTED_SUBNETS")" "$(remote_arg "$PUBLIC_IF")" "$(remote_arg "$ALLOWED_BINDS")" \
  "$(remote_arg "$NFT_TABLE")" "$(remote_arg "$NFT_CHAIN")" "$(remote_arg "$NFT_IFACES")" \
  "$(remote_arg "$BROWSER_EGRESS_GUARD")" "$(remote_arg "$TELEGRAM_BUILD_CONTEXT")" \
  "$(remote_arg "$TELEGRAM_ENV_FILE")" "$(remote_arg "$VAULT_HOST_PATH")" "$(remote_arg "$TZ_VAL")" \
  "$(remote_arg "$HOST_PORT")" "$(remote_arg "$PROTECTED_PORTS")" "$(remote_arg "$NODE_IMAGE")" \
  "$(remote_arg "$CORE_IMAGE")" "$(remote_arg "$STEEL_IMAGE")" "$(remote_arg "$TELEGRAM_IMAGE")" \
  "$(remote_arg "$NODE_ID")" "$(remote_arg "$TELEGRAM_BIND_ADDR")" "$(remote_arg "$TELEGRAM_HOST_PORT")" \
  "$(remote_arg "$TELEGRAM_CHAT_ID")" "$(remote_arg "$TELEGRAM_ALLOWED_SENDERS")" \
  "$(remote_arg "$BACKUP_RETENTION_DAYS")" "$(remote_arg "$VPN_BIND_ADDR")" \
  "$(remote_arg "$VPN_HOST_PORT")" "$(remote_arg "$TELEGRAM_VPN_BIND_ADDR")" <<'EOF'
set -euo pipefail
dec() {
  if [[ "$1" == '%EMPTY_ARG%' ]]; then
    printf ''
  else
    printf '%s' "$1"
  fi
}
COMPOSE_PROFILES_CSV="$(dec "$1")"
STEEL_ENABLED="$(dec "$2")"
TELEGRAM_MODE="$(dec "$3")"
SSH_HOST_LABEL="$(dec "$4")"
HOST_BIND_ADDR="$(dec "$5")"
HEALTH_HOST="$(dec "$6")"
DATA_ROOT="$(dec "$7")"
CONFIG_DIR="$(dec "$8")"
TELEGRAM_DATA_DIR="$(dec "$9")"
DOCKER_SUBNET="$(dec "${10}")"
BROWSER_SUBNET="$(dec "${11}")"
BRAIN_IP="$(dec "${12}")"
PROTECTED_SUBNETS="$(dec "${13}")"
PUBLIC_IF="$(dec "${14}")"
ALLOWED_BINDS="$(dec "${15}")"
NFT_TABLE="$(dec "${16}")"
NFT_CHAIN="$(dec "${17}")"
NFT_IFACES="$(dec "${18}")"
BROWSER_EGRESS_GUARD="$(dec "${19}")"
TELEGRAM_BUILD_CONTEXT="$(dec "${20}")"
TELEGRAM_ENV_FILE="$(dec "${21}")"
VAULT_HOST_PATH="$(dec "${22}")"
TZ_VAL="$(dec "${23}")"
HOST_PORT="$(dec "${24}")"
PROTECTED_PORTS="$(dec "${25}")"
NODE_IMAGE="$(dec "${26}")"
CORE_IMAGE="$(dec "${27}")"
STEEL_IMAGE="$(dec "${28}")"
TELEGRAM_IMAGE="$(dec "${29}")"
NODE_ID="$(dec "${30}")"
TELEGRAM_BIND_ADDR="$(dec "${31}")"
TELEGRAM_HOST_PORT="$(dec "${32}")"
TELEGRAM_CHAT_ID="$(dec "${33}")"
TELEGRAM_ALLOWED_SENDERS="$(dec "${34}")"
BACKUP_RETENTION_DAYS="$(dec "${35}")"
VPN_BIND_ADDR="$(dec "${36}")"
VPN_HOST_PORT="$(dec "${37}")"
TELEGRAM_VPN_BIND_ADDR="$(dec "${38}")"

# Preserve existing files in a custom config directory; seed only missing default files.
sudo install -d -m 0755 "$CONFIG_DIR"
if [[ "$CONFIG_DIR" != "/srv/dsh-dots/config" ]]; then
  for f in /srv/dsh-dots/config/*.yaml; do
    base="$(basename "$f")"
    if [[ ! -e "$CONFIG_DIR/$base" ]]; then
      sudo cp -p "$f" "$CONFIG_DIR/$base"
    fi
  done
fi
sudo chmod 0755 "$CONFIG_DIR"
sudo chmod 0644 "$CONFIG_DIR"/*.yaml

sudo install -m 0700 /srv/dsh-dots/deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault
sudo chmod 0755 /srv/dsh-dots/deploy/firewall-guard.sh /srv/dsh-dots/deploy/backup-sqlite.sh /srv/dsh-dots/deploy/entrypoint.sh
# Render the unit with the configured tmpfs credential paths (validated direct children of /run/dsh-dots-secrets).
UNIT_TMP="/etc/systemd/system/dsh-dots-cloud.service.tmp.$$"
sudo bash -c "umask 077 && sed -e 's|/run/dsh-dots-secrets/telegram_mcp.env|${TELEGRAM_ENV_FILE}|g' -e 's|/run/dsh-dots-secrets/dsh_dots_vault|${VAULT_HOST_PATH}|g' /srv/dsh-dots/deploy/dsh-dots.service > '$UNIT_TMP'"
sudo chmod 0644 "$UNIT_TMP"
sudo chown root:root "$UNIT_TMP"
sudo mv -f "$UNIT_TMP" /etc/systemd/system/dsh-dots-cloud.service

# Atomically write deterministic /etc/dsh-dots/compose.env consumed by systemd EnvironmentFile
# and by `docker compose --env-file` in this helper.
COMPOSE_ENV_TMP="/etc/dsh-dots/compose.env.tmp.$$"
sudo bash -c "umask 077 && cat > '$COMPOSE_ENV_TMP'" <<ENVEOF
COMPOSE_PROFILES=${COMPOSE_PROFILES_CSV}
DSH_DOTS_STEEL_ENABLED=${STEEL_ENABLED}
DSH_DOTS_TELEGRAM_MODE=${TELEGRAM_MODE}
DSH_DOTS_BIND_ADDR=${HOST_BIND_ADDR}
DSH_DOTS_HOST_PORT=${HOST_PORT}
DSH_DOTS_DATA_ROOT=${DATA_ROOT}
DSH_DOTS_CONFIG_DIR=${CONFIG_DIR}
DSH_DOTS_TELEGRAM_DATA_DIR=${TELEGRAM_DATA_DIR}
DSH_DOTS_DOCKER_SUBNET=${DOCKER_SUBNET}
DSH_DOTS_BROWSER_SUBNET=${BROWSER_SUBNET}
DSH_DOTS_BRAIN_IP=${BRAIN_IP}
DSH_DOTS_PROTECTED_SUBNETS=${PROTECTED_SUBNETS}
DSH_DOTS_PUBLIC_IF=${PUBLIC_IF}
DSH_DOTS_ALLOWED_BINDS=${ALLOWED_BINDS}
DSH_DOTS_NFT_TABLE=${NFT_TABLE}
DSH_DOTS_NFT_CHAIN=${NFT_CHAIN}
DSH_DOTS_NFT_IFACES=${NFT_IFACES}
DSH_DOTS_BROWSER_EGRESS_GUARD=${BROWSER_EGRESS_GUARD}
DSH_DOTS_TELEGRAM_BUILD_CONTEXT=${TELEGRAM_BUILD_CONTEXT}
DSH_DOTS_TELEGRAM_ENV_FILE=${TELEGRAM_ENV_FILE}
DSH_DOTS_VAULT_HOST_PATH=${VAULT_HOST_PATH}
DSH_DOTS_PROTECTED_PORTS=${PROTECTED_PORTS}
DSH_DOTS_NODE_IMAGE=${NODE_IMAGE}
DSH_DOTS_IMAGE=${CORE_IMAGE}
DSH_DOTS_STEEL_IMAGE=${STEEL_IMAGE}
DSH_DOTS_TELEGRAM_IMAGE=${TELEGRAM_IMAGE}
DSH_DOTS_NODE_ID=${NODE_ID}
DSH_DOTS_TELEGRAM_BIND_ADDR=${TELEGRAM_BIND_ADDR}
DSH_DOTS_TELEGRAM_HOST_PORT=${TELEGRAM_HOST_PORT}
DSH_DOTS_TELEGRAM_CHAT_ID=${TELEGRAM_CHAT_ID}
DSH_DOTS_TELEGRAM_ALLOWED_SENDERS=${TELEGRAM_ALLOWED_SENDERS}
DSH_DOTS_BACKUP_RETENTION_DAYS=${BACKUP_RETENTION_DAYS}
DSH_DOTS_VPN_BIND_ADDR=${VPN_BIND_ADDR}
DSH_DOTS_VPN_HOST_PORT=${VPN_HOST_PORT}
DSH_DOTS_TELEGRAM_VPN_BIND_ADDR=${TELEGRAM_VPN_BIND_ADDR}
TZ=${TZ_VAL}
ENVEOF
sudo chmod 0600 "$COMPOSE_ENV_TMP"
sudo chown root:root "$COMPOSE_ENV_TMP"
sudo mv -f "$COMPOSE_ENV_TMP" /etc/dsh-dots/compose.env

# Install daily 03:45 online SQLite WAL backup cron wired to the configured data root.
BACKUP_ENV_TMP="/etc/dsh-dots/backup.env.tmp.$$"
sudo bash -c "umask 077 && cat > '$BACKUP_ENV_TMP'" <<BACKUPEOF
export DSH_DOTS_DB_PATH=${DATA_ROOT}/db/brain.sqlite
export DSH_DOTS_BACKUP_DIR=${DATA_ROOT}/backups
export DSH_DOTS_BACKUP_RETENTION_DAYS=${BACKUP_RETENTION_DAYS}
BACKUPEOF
sudo chmod 0600 "$BACKUP_ENV_TMP"
sudo chown root:root "$BACKUP_ENV_TMP"
sudo mv -f "$BACKUP_ENV_TMP" /etc/dsh-dots/backup.env
echo '45 3 * * * root . /etc/dsh-dots/backup.env && /srv/dsh-dots/deploy/backup-sqlite.sh >> /var/log/dsh-dots-backup.log 2>&1' | sudo tee /etc/cron.d/dsh-dots-backup >/dev/null
sudo chmod 0644 /etc/cron.d/dsh-dots-backup

# Apply DOCKER-USER guard + browser egress restrictions with the configured values.
sudo env \
  DSH_DOTS_PROTECTED_SUBNETS="$PROTECTED_SUBNETS" \
  DSH_DOTS_DOCKER_SUBNET="$DOCKER_SUBNET" \
  DSH_DOTS_BROWSER_SUBNET="$BROWSER_SUBNET" \
  DSH_DOTS_PUBLIC_IF="$PUBLIC_IF" \
  DSH_DOTS_NFT_TABLE="$NFT_TABLE" \
  DSH_DOTS_NFT_CHAIN="$NFT_CHAIN" \
  DSH_DOTS_NFT_IFACES="$NFT_IFACES" \
  DSH_DOTS_BRAIN_IP="$BRAIN_IP" \
  DSH_DOTS_BROWSER_EGRESS_GUARD="$BROWSER_EGRESS_GUARD" \
  /srv/dsh-dots/deploy/firewall-guard.sh

# Build core image (and optional profile assets only when explicitly enabled)
cd /srv/dsh-dots
sudo docker compose --env-file /etc/dsh-dots/compose.env build dsh-dots-cloud
if [[ ",${COMPOSE_PROFILES_CSV}," == *",browser,"* ]]; then
  sudo docker compose --env-file /etc/dsh-dots/compose.env --profile browser pull steel-browser
fi
if [[ ",${COMPOSE_PROFILES_CSV}," == *",telegram,"* ]]; then
  if [[ "$TELEGRAM_BUILD_CONTEXT" == /* ]]; then
    TG_DOCKERFILE="${TELEGRAM_BUILD_CONTEXT}/Dockerfile"
  else
    TG_DOCKERFILE="/srv/dsh-dots/${TELEGRAM_BUILD_CONTEXT#./}/Dockerfile"
  fi
  if [[ ! -f "$TG_DOCKERFILE" ]]; then
    echo "ERROR: --with-telegram requested but $TG_DOCKERFILE not found" >&2
    exit 1
  fi
  sudo docker compose --env-file /etc/dsh-dots/compose.env --profile telegram build telegram-mcp
fi

sudo systemctl daemon-reload
if [[ -f /etc/dsh-dots/vault.cred ]]; then
  sudo systemctl enable dsh-dots-cloud.service
  sudo systemctl restart dsh-dots-cloud.service

  echo "[deploy] Waiting for dsh-dots-cloud healthcheck on ${HEALTH_HOST}:${HOST_PORT}/healthz..."
  HEALTH_OK=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if curl -fsS --max-time 2 "http://${HEALTH_HOST}:${HOST_PORT}/healthz" >/dev/null 2>&1; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
  if [[ "$HEALTH_OK" -ne 1 ]]; then
    echo "ERROR: dsh-dots-cloud failed healthcheck on ${HEALTH_HOST}:${HOST_PORT}/healthz" >&2
    sudo docker logs --tail 40 dsh-dots-cloud >&2 || true
    exit 1
  fi
else
  echo "[deploy] WARNING: /etc/dsh-dots/vault.cred not present yet."
  echo "[deploy] Push sealed secrets via: node scripts/sync-vault-to-cloud.mjs --host ${SSH_HOST_LABEL} --generate-auth"
  echo "[deploy] Then start service via: ssh ${SSH_HOST_LABEL} 'sudo systemctl enable --now dsh-dots-cloud.service'"
fi

# Mandatory post-deploy zero-public-exposure audit gate!
sudo env \
  DSH_DOTS_ALLOWED_BINDS="$ALLOWED_BINDS" \
  DSH_DOTS_BIND_ADDR="$HOST_BIND_ADDR" \
  DSH_DOTS_PROTECTED_PORTS="$PROTECTED_PORTS" \
  /srv/dsh-dots/deploy/firewall-guard.sh --audit-ports
EOF

echo "[deploy] Done! Verify health from the host or your private link: ssh ${SSH_HOST} 'curl -fsS http://${HEALTH_HOST}:${HOST_PORT}/healthz'"
