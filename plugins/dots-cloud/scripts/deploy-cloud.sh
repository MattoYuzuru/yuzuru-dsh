#!/usr/bin/env bash
# Idempotent deployment helper for `dsh-dots-cloud` on a self-hosted Linux host
# (Docker Compose + systemd + encrypted vault credential).
#
# Safe defaults:
#  - The service is published on loopback (127.0.0.1:3840) unless `--bind-addr` is given.
#  - `--host` (or DSH_DOTS_SSH_HOST) is required; there is no built-in personal hostname.
#  - Secrets are never synced from the working tree (excluded) and never passed in argv.
#
# Usage:
#   ./scripts/deploy-cloud.sh --host <ssh-host> [--with-browser] [--with-telegram]
#                              [--bind-addr <loopback|private-ip>] [--allow-remote-bind]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SSH_HOST="${DSH_DOTS_SSH_HOST:-}"
REMOTE_DIR="/srv/dsh-dots"
WITH_BROWSER=0
WITH_TELEGRAM=0
BIND_ADDR="${DSH_DOTS_BIND_ADDR:-127.0.0.1}"
ALLOW_REMOTE_BIND=0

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

echo "[deploy] Target=${SSH_HOST} BIND_ADDR=${HOST_BIND_ADDR} COMPOSE_PROFILES='${COMPOSE_PROFILES_CSV}' STEEL=${STEEL_ENABLED} TELEGRAM_MODE=${TELEGRAM_MODE}"

echo "[deploy] 1. Running local syntax checks and tests first..."
bash -n "$REPO_DIR/scripts/deploy-cloud.sh" "$REPO_DIR"/deploy/*.sh
(cd "$REPO_DIR" && npm run check && npm test)

echo "[deploy] 2. Provisioning isolated directories on $SSH_HOST..."
ssh "${SSH_OPTS[@]}" -- "$SSH_HOST" bash -s <<'EOF'
set -euo pipefail
sudo install -d -m 0755 /srv/dsh-dots /srv/dsh-dots/config /srv/dsh-dots/deploy /srv/dsh-dots/src
sudo install -d -m 0700 /etc/dsh-dots
sudo install -d -o 10001 -g 10001 -m 0700 \
  /var/lib/dsh-dots \
  /var/lib/dsh-dots/db \
  /var/lib/dsh-dots/forensic \
  /var/lib/dsh-dots/archive \
  /var/lib/dsh-dots/soul \
  /var/lib/dsh-dots/backups \
  /var/lib/dsh-dots/telegram-mcp
sudo chown -R 10001:10001 /var/lib/dsh-dots/db /var/lib/dsh-dots/forensic /var/lib/dsh-dots/archive /var/lib/dsh-dots/soul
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
  --exclude 'auth.json' \
  --exclude 'telegram-mcp' \
  --exclude 'docker-compose.override.yml' \
  --exclude '.DS_Store' \
  "$REPO_DIR/" "${SSH_HOST}:${REMOTE_DIR}/"

echo "[deploy] 4. Installing systemd unit, compose.env, seal helper, firewall guard & backup cron..."
ssh "${SSH_OPTS[@]}" -- "$SSH_HOST" bash -s -- \
  "$COMPOSE_PROFILES_CSV" "$STEEL_ENABLED" "$TELEGRAM_MODE" "$SSH_HOST" "$HOST_BIND_ADDR" "$HEALTH_HOST" <<'EOF'
set -euo pipefail
COMPOSE_PROFILES_CSV="$1"
STEEL_ENABLED="$2"
TELEGRAM_MODE="$3"
SSH_HOST_LABEL="$4"
HOST_BIND_ADDR="$5"
HEALTH_HOST="$6"

# Ensure container UID 10001 can read /config/*.yaml cleanly regardless of rsync umask
sudo chmod 0755 /srv/dsh-dots/config
sudo chmod 0644 /srv/dsh-dots/config/*.yaml

sudo install -m 0700 /srv/dsh-dots/deploy/dsh-dots-seal-vault.sh /usr/local/sbin/dsh-dots-seal-vault
sudo chmod 0755 /srv/dsh-dots/deploy/firewall-guard.sh /srv/dsh-dots/deploy/backup-sqlite.sh /srv/dsh-dots/deploy/entrypoint.sh
sudo install -m 0644 /srv/dsh-dots/deploy/dsh-dots.service /etc/systemd/system/dsh-dots-cloud.service

# Atomically write deterministic /etc/dsh-dots/compose.env consumed by systemd EnvironmentFile
COMPOSE_ENV_TMP="/etc/dsh-dots/compose.env.tmp.$$"
sudo bash -c "umask 077 && cat > '$COMPOSE_ENV_TMP'" <<ENVEOF
COMPOSE_PROFILES=${COMPOSE_PROFILES_CSV}
DSH_DOTS_STEEL_ENABLED=${STEEL_ENABLED}
DSH_DOTS_TELEGRAM_MODE=${TELEGRAM_MODE}
DSH_DOTS_BIND_ADDR=${HOST_BIND_ADDR}
ENVEOF
sudo chmod 0600 "$COMPOSE_ENV_TMP"
sudo chown root:root "$COMPOSE_ENV_TMP"
sudo mv -f "$COMPOSE_ENV_TMP" /etc/dsh-dots/compose.env

# Install daily 03:45 online SQLite WAL backup cron
echo '45 3 * * * root /srv/dsh-dots/deploy/backup-sqlite.sh >> /var/log/dsh-dots-backup.log 2>&1' | sudo tee /etc/cron.d/dsh-dots-backup >/dev/null
sudo chmod 0644 /etc/cron.d/dsh-dots-backup

# Apply DOCKER-USER guard
sudo /srv/dsh-dots/deploy/firewall-guard.sh

# Build core image (and optional profile assets only when explicitly enabled)
cd /srv/dsh-dots
sudo docker compose build dsh-dots-cloud
if [[ ",${COMPOSE_PROFILES_CSV}," == *",browser,"* ]]; then
  sudo docker compose --profile browser pull steel-browser
fi
if [[ ",${COMPOSE_PROFILES_CSV}," == *",telegram,"* ]]; then
  if [[ ! -f /srv/dsh-dots/telegram-mcp/Dockerfile ]]; then
    echo "ERROR: --with-telegram requested but /srv/dsh-dots/telegram-mcp/Dockerfile not found" >&2
    exit 1
  fi
  sudo docker compose --profile telegram build telegram-mcp
fi

sudo systemctl daemon-reload
if [[ -f /etc/dsh-dots/vault.cred ]]; then
  sudo systemctl enable dsh-dots-cloud.service
  sudo systemctl restart dsh-dots-cloud.service

  echo "[deploy] Waiting for dsh-dots-cloud healthcheck on ${HEALTH_HOST}:3840/healthz..."
  HEALTH_OK=0
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if curl -fsS --max-time 2 "http://${HEALTH_HOST}:3840/healthz" >/dev/null 2>&1; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done
  if [[ "$HEALTH_OK" -ne 1 ]]; then
    echo "ERROR: dsh-dots-cloud failed healthcheck on ${HEALTH_HOST}:3840/healthz" >&2
    sudo docker logs --tail 40 dsh-dots-cloud >&2 || true
    exit 1
  fi
else
  echo "[deploy] WARNING: /etc/dsh-dots/vault.cred not present yet."
  echo "[deploy] Push sealed secrets via: node scripts/sync-vault-to-cloud.mjs --host ${SSH_HOST_LABEL} --generate-auth"
  echo "[deploy] Then start service via: ssh ${SSH_HOST_LABEL} 'sudo systemctl enable --now dsh-dots-cloud.service'"
fi

# Mandatory post-deploy zero-public-exposure audit gate!
sudo DSH_DOTS_BIND_ADDR="${HOST_BIND_ADDR}" /srv/dsh-dots/deploy/firewall-guard.sh --audit-ports
EOF

echo "[deploy] Done! Verify health from the host or your private link: ssh ${SSH_HOST} 'curl -fsS http://${HEALTH_HOST}:3840/healthz'"
