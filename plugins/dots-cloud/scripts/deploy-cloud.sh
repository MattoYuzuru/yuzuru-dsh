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
#
# Optional environment overrides: DSH_DOTS_DATA_ROOT, DSH_DOTS_CONFIG_DIR,
# DSH_DOTS_TELEGRAM_DATA_DIR, DSH_DOTS_DOCKER_SUBNET, DSH_DOTS_BROWSER_SUBNET,
# DSH_DOTS_BRAIN_IP, DSH_DOTS_PROTECTED_SUBNETS, DSH_DOTS_PUBLIC_IF,
# DSH_DOTS_ALLOWED_BINDS, DSH_DOTS_NFT_TABLE/CHAIN/IFACES, DSH_DOTS_BROWSER_EGRESS_GUARD,
# DSH_DOTS_TELEGRAM_BUILD_CONTEXT/ENV_FILE, DSH_DOTS_VAULT_HOST_PATH, DSH_DOTS_HOST_PORT,
# DSH_DOTS_PROTECTED_PORTS, TZ, DSH_DOTS_NODE_IMAGE, DSH_DOTS_IMAGE,
# DSH_DOTS_STEEL_IMAGE, DSH_DOTS_TELEGRAM_IMAGE.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SSH_HOST="${DSH_DOTS_SSH_HOST:-}"
REMOTE_DIR="/srv/dsh-dots"
WITH_BROWSER=0
WITH_TELEGRAM=0
BIND_ADDR="${DSH_DOTS_BIND_ADDR:-127.0.0.1}"
ALLOW_REMOTE_BIND=0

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
PROTECTED_PORTS="${DSH_DOTS_PROTECTED_PORTS:-${HOST_PORT},3841,8765}"
TZ_VAL="${TZ:-UTC}"
NODE_IMAGE="${DSH_DOTS_NODE_IMAGE:-node:24-slim}"
CORE_IMAGE="${DSH_DOTS_IMAGE:-local/dsh-dots-cloud:1.0.0}"
STEEL_IMAGE="${DSH_DOTS_STEEL_IMAGE:-ghcr.io/steel-dev/steel-browser:latest}"
TELEGRAM_IMAGE="${DSH_DOTS_TELEGRAM_IMAGE:-local/dsh-dots-telegram-mcp:1.0.0}"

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

validate_abs_path() {
  local name="$1" value="$2"
  if [[ ! "$value" =~ ^/[A-Za-z0-9._/@-]+$ ]]; then
    echo "Invalid $name (must be an absolute path without spaces/quotes): $value" >&2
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
validate_abs_path DSH_DOTS_TELEGRAM_ENV_FILE "$TELEGRAM_ENV_FILE"
validate_abs_path DSH_DOTS_VAULT_HOST_PATH "$VAULT_HOST_PATH"
if [[ ! "$TELEGRAM_BUILD_CONTEXT" =~ ^[A-Za-z0-9._/@-]+$ ]]; then
  echo "Invalid DSH_DOTS_TELEGRAM_BUILD_CONTEXT: $TELEGRAM_BUILD_CONTEXT" >&2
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
STEEL_ENABLED="$([[ "$WITH_BROWSER" -eq 1 ]] && echo "true" || echo "false")"
TELEGRAM_MODE="$([[ "$WITH_TELEGRAM" -eq 1 ]] && echo "auto" || echo "mac_bridge")"
HOST_BIND_ADDR="$BIND_ADDR"
if [[ "$BIND_ADDR" == "0.0.0.0" || "$BIND_ADDR" == "::" ]]; then
  HEALTH_HOST="127.0.0.1"
else
  HEALTH_HOST="$BIND_ADDR"
fi
if [[ "$HEALTH_HOST" == *:* && "$HEALTH_HOST" != \[* ]]; then
  HEALTH_HOST="[${HEALTH_HOST}]"
fi

SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=yes)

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
EOF

echo "[deploy] 3. Syncing dsh-dots-cloud source & config to $SSH_HOST:$REMOTE_DIR..."
rsync -az --delete \
  -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" \
  --exclude '.git' \
  --exclude '.data' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude 'node_modules' \
  --exclude 'test' \
  --exclude '*.pem' \
  --exclude '*.key' \
  --exclude '*.sqlite' \
  --exclude '*.sqlite-*' \
  --exclude '*auth*.json' \
  --exclude '.credentials*' \
  --exclude 'telegram-mcp' \
  --exclude 'docker-compose.override.yml' \
  --exclude '.DS_Store' \
  "$REPO_DIR/" "${SSH_HOST}:${REMOTE_DIR}/"

echo "[deploy] 4. Installing systemd unit, compose.env, seal helper, firewall guard & backup cron..."
ssh "${SSH_OPTS[@]}" -- "$SSH_HOST" bash -s -- \
  "$COMPOSE_PROFILES_CSV" "$STEEL_ENABLED" "$TELEGRAM_MODE" "$SSH_HOST" "$HOST_BIND_ADDR" "$HEALTH_HOST" \
  "$DATA_ROOT" "$CONFIG_DIR" "$TELEGRAM_DATA_DIR" "$DOCKER_SUBNET" "$BROWSER_SUBNET" "$BRAIN_IP" \
  "$PROTECTED_SUBNETS" "$PUBLIC_IF" "$ALLOWED_BINDS" "$NFT_TABLE" "$NFT_CHAIN" "$NFT_IFACES" \
  "$BROWSER_EGRESS_GUARD" "$TELEGRAM_BUILD_CONTEXT" "$TELEGRAM_ENV_FILE" "$VAULT_HOST_PATH" \
  "$TZ_VAL" "$HOST_PORT" "$PROTECTED_PORTS" "$NODE_IMAGE" "$CORE_IMAGE" "$STEEL_IMAGE" "$TELEGRAM_IMAGE" <<'EOF'
set -euo pipefail
COMPOSE_PROFILES_CSV="$1"
STEEL_ENABLED="$2"
TELEGRAM_MODE="$3"
SSH_HOST_LABEL="$4"
HOST_BIND_ADDR="$5"
HEALTH_HOST="$6"
DATA_ROOT="$7"
CONFIG_DIR="$8"
TELEGRAM_DATA_DIR="$9"
DOCKER_SUBNET="${10}"
BROWSER_SUBNET="${11}"
BRAIN_IP="${12}"
PROTECTED_SUBNETS="${13}"
PUBLIC_IF="${14}"
ALLOWED_BINDS="${15}"
NFT_TABLE="${16}"
NFT_CHAIN="${17}"
NFT_IFACES="${18}"
BROWSER_EGRESS_GUARD="${19}"
TELEGRAM_BUILD_CONTEXT="${20}"
TELEGRAM_ENV_FILE="${21}"
VAULT_HOST_PATH="${22}"
TZ_VAL="${23}"
HOST_PORT="${24}"
PROTECTED_PORTS="${25}"
NODE_IMAGE="${26}"
CORE_IMAGE="${27}"
STEEL_IMAGE="${28}"
TELEGRAM_IMAGE="${29}"

# Populate a custom config directory from the synced tree if it differs from the default.
sudo install -d -m 0755 "$CONFIG_DIR"
if [[ "$CONFIG_DIR" != "/srv/dsh-dots/config" ]]; then
  sudo cp -a /srv/dsh-dots/config/. "$CONFIG_DIR/"
fi
sudo chmod 0755 "$CONFIG_DIR"
sudo chmod 0644 "$CONFIG_DIR"/*.yaml

sudo install -m 0700 /srv/dsh-dots/deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault
sudo chmod 0755 /srv/dsh-dots/deploy/firewall-guard.sh /srv/dsh-dots/deploy/backup-sqlite.sh /srv/dsh-dots/deploy/entrypoint.sh
sudo install -m 0644 /srv/dsh-dots/deploy/dsh-dots.service /etc/systemd/system/dsh-dots-cloud.service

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
TZ=${TZ_VAL}
ENVEOF
sudo chmod 0600 "$COMPOSE_ENV_TMP"
sudo chown root:root "$COMPOSE_ENV_TMP"
sudo mv -f "$COMPOSE_ENV_TMP" /etc/dsh-dots/compose.env

# Install daily 03:45 online SQLite WAL backup cron
echo '45 3 * * * root /srv/dsh-dots/deploy/backup-sqlite.sh >> /var/log/dsh-dots-backup.log 2>&1' | sudo tee /etc/cron.d/dsh-dots-backup >/dev/null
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
