#!/usr/bin/env bash
# DOCKER-USER firewall guard + listening-port audit for dsh-dots-cloud.
#
# Docker bypasses UFW: explicitly drop unsolicited packets arriving from the public
# interface into the dedicated dsh-dots Docker subnets, and verify that protected ports
# are only bound to loopback or explicitly configured private addresses.
#
# Portability: every interface/subnet/address is configurable via environment variables.
# There are no personal hostnames, public IPs or VPN interface names in defaults.
#
# Usage:
#   firewall-guard.sh                 # apply iptables DOCKER-USER rules (root)
#   firewall-guard.sh --audit-ports   # only audit listening sockets
#   firewall-guard.sh --help

set -euo pipefail

PUBLIC_IF="${DSH_DOTS_PUBLIC_IF:-}"
DOTS_SUBNETS_CSV="${DSH_DOTS_PROTECTED_SUBNETS:-${DSH_DOTS_DOCKER_SUBNET:-172.30.42.0/24},${DSH_DOTS_BROWSER_SUBNET:-172.30.43.0/24}}"
BROWSER_SUBNET="${DSH_DOTS_BROWSER_SUBNET:-172.30.43.0/24}"
BROWSER_EGRESS_GUARD="${DSH_DOTS_BROWSER_EGRESS_GUARD:-true}"
DOTS_BRAIN_IP="${DSH_DOTS_BRAIN_IP:-172.30.42.10}"
NF_TABLE="${DSH_DOTS_NFT_TABLE:-}"
NF_CHAIN="${DSH_DOTS_NFT_CHAIN:-}"
NF_IFACES_CSV="${DSH_DOTS_NFT_IFACES:-}"
PROTECTED_PORTS="${DSH_DOTS_PROTECTED_PORTS:-3840,3841,8765}"
ALLOWED_BINDS_CSV="${DSH_DOTS_ALLOWED_BINDS:-127.0.0.1,::1,localhost}"
CONFIGURED_BIND="${DSH_DOTS_BIND_ADDR:-}"
IPTABLES_BIN="${DSH_DOTS_IPTABLES_BIN:-iptables}"
SS_BIN="${DSH_DOTS_SS_BIN:-ss}"
ALLOW_WILDCARD_LISTENER="${DSH_DOTS_ALLOW_WILDCARD_LISTENER:-false}"

MODE="apply"
case "${1:-}" in
  "") MODE="apply" ;;
  --audit-ports) MODE="audit" ;;
  --help|-h)
    echo "Usage: $0 [--audit-ports]"
    echo "Environment: DSH_DOTS_PUBLIC_IF, DSH_DOTS_PROTECTED_SUBNETS, DSH_DOTS_NFT_TABLE,"
    echo "  DSH_DOTS_NFT_CHAIN, DSH_DOTS_NFT_IFACES, DSH_DOTS_BRAIN_IP, DSH_DOTS_ALLOWED_BINDS,"
    echo "  DSH_DOTS_PROTECTED_PORTS, DSH_DOTS_BIND_ADDR"
    exit 0
    ;;
  *)
    echo "Unknown argument: $1" >&2
    exit 2
    ;;
esac

validate_iface() {
  local name="$1"
  if [[ ! "$name" =~ ^[A-Za-z0-9_.-]{1,15}$ ]]; then
    echo "ERROR: invalid network interface name: $name" >&2
    exit 2
  fi
}

validate_ipv4_cidr() {
  local cidr="$1"
  if [[ ! "$cidr" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ ]]; then
    echo "ERROR: invalid IPv4 CIDR: $cidr" >&2
    exit 2
  fi
  local ip="${cidr%/*}"
  local prefix="${cidr#*/}"
  local IFS=.
  local octets=($ip)
  unset IFS
  local o
  for o in "${octets[@]}"; do
    if (( o < 0 || o > 255 )); then
      echo "ERROR: invalid IPv4 CIDR: $cidr" >&2
      exit 2
    fi
  done
  if (( prefix < 0 || prefix > 32 )); then
    echo "ERROR: invalid IPv4 CIDR prefix: $cidr" >&2
    exit 2
  fi
}

validate_ip() {
  local ip="$1"
  if [[ ! "$ip" =~ ^[0-9a-fA-F:.]+$ ]]; then
    echo "ERROR: invalid IP address: $ip" >&2
    exit 2
  fi
}

audit_ports() {
  local compact_ports="${PROTECTED_PORTS// /}"
  if [[ ! "$compact_ports" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
    echo "ERROR: invalid DSH_DOTS_PROTECTED_PORTS: $PROTECTED_PORTS" >&2
    exit 2
  fi
  local port_re=":(${compact_ports//,/|})\$"
  echo "[firewall-guard] Auditing listening sockets for protected ports: ${compact_ports}"
  if ! command -v "$SS_BIN" >/dev/null 2>&1 && [[ ! -x "$SS_BIN" ]]; then
    echo "ERROR: socket audit tool not found: $SS_BIN" >&2
    exit 1
  fi
  local output
  if ! output="$("$SS_BIN" -H -ltn 2>/dev/null || "$SS_BIN" -ltn 2>/dev/null)"; then
    echo "ERROR: socket audit failed (ss returned non-zero)" >&2
    exit 1
  fi
  if [[ -n "$output" ]]; then
    printf '%s\n' "$output"
  fi
  local allowed_csv="${ALLOWED_BINDS_CSV},${CONFIGURED_BIND}"
  local denied=0
  local checked=0
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    local local_addr
    local_addr="$(printf '%s\n' "$line" | awk -v re="$port_re" '{for(i=1;i<=NF;i++) if($i ~ re){print $i; exit}}')"
    [[ -z "$local_addr" ]] && continue
    checked=$((checked + 1))
    local addr port
    port="${local_addr##*:}"
    if [[ "$local_addr" == \[*\]:* ]]; then
      addr="${local_addr#[}"
      addr="${addr%\]:*}"
    else
      addr="${local_addr%:*}"
    fi
    if [[ "$addr" == "*" || "$addr" == "0.0.0.0" || "$addr" == "::" || -z "$addr" ]]; then
      if [[ "$ALLOW_WILDCARD_LISTENER" != "true" ]]; then
        echo "ERROR: Wildcard listener detected on protected port ${port} (${local_addr})!" >&2
        denied=1
        continue
      fi
    fi
    local ok=0
    local IFS=,
    local candidate
    for candidate in $allowed_csv; do
      [[ -z "$candidate" ]] && continue
      if [[ "$candidate" == "$addr" ]]; then
        ok=1
        break
      fi
    done
    unset IFS
    if [[ "$ok" -ne 1 ]]; then
      echo "ERROR: Listener on protected port ${port} bound to non-allowed address ${addr}!" >&2
      denied=1
    fi
  done <<< "$output"
  if [[ "$denied" -ne 0 ]]; then
    exit 1
  fi
  echo "[firewall-guard] PASS: ${checked} protected listener(s) checked; no wildcard/public binds."
}

if [[ "$MODE" == "audit" ]]; then
  audit_ports
  exit 0
fi

if [[ -z "$PUBLIC_IF" ]]; then
  if command -v ip >/dev/null 2>&1; then
    PUBLIC_IF="$(ip -o route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}' | head -n 1 || true)"
  fi
fi
if [[ -z "$PUBLIC_IF" ]]; then
  echo "ERROR: cannot determine public interface; set DSH_DOTS_PUBLIC_IF explicitly" >&2
  exit 2
fi
validate_iface "$PUBLIC_IF"

if ! command -v "$IPTABLES_BIN" >/dev/null 2>&1 && [[ ! -x "$IPTABLES_BIN" ]]; then
  echo "ERROR: iptables binary not found: $IPTABLES_BIN" >&2
  exit 1
fi

ensure_rule() {
  if ! "$IPTABLES_BIN" -w -C "$@" 2>/dev/null; then
    "$IPTABLES_BIN" -w -I "$@"
  fi
}

IFS=',' read -r -a SUBNETS <<< "$DOTS_SUBNETS_CSV"
for subnet in "${SUBNETS[@]}"; do
  [[ -z "$subnet" ]] && continue
  validate_ipv4_cidr "$subnet"
  # Order matters because -I inserts at top: insert DROP first, then ESTABLISHED,RELATED above it.
  ensure_rule DOCKER-USER -i "$PUBLIC_IF" -d "$subnet" -j DROP
  ensure_rule DOCKER-USER -i "$PUBLIC_IF" -d "$subnet" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done

echo "[firewall-guard] Verified DOCKER-USER rules blocking unsolicited ${PUBLIC_IF} -> ${DOTS_SUBNETS_CSV}"

# Network-layer SSRF containment for the Steel sidecar: browser_egress containers may reach
# public internet destinations, but never loopback, RFC1918, CGNAT, link-local metadata,
# documentation/benchmarking or reserved/multicast destinations. DOCKER-USER rules stop
# forwarded private destinations; an INPUT rule stops host-local delivery (bridge gateway,
# host LAN/VPN or 0.0.0.0 services). Return traffic for connections initiated by the brain
# (brain -> Steel) is allowed via conntrack ESTABLISHED,RELATED above the DROP rules.
if [[ "$BROWSER_EGRESS_GUARD" == "true" ]]; then
  validate_ipv4_cidr "$BROWSER_SUBNET"
  for dest in \
    0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
    172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 \
    198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4; do
    ensure_rule DOCKER-USER -s "$BROWSER_SUBNET" -d "$dest" -j DROP
  done
  # Keep replies to brain-initiated requests working; insert after drops so it sits above them.
  ensure_rule DOCKER-USER -s "$BROWSER_SUBNET" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  # Containers must not reach host-local listeners (bridge gateway, host LAN/VPN, 0.0.0.0).
  ensure_rule INPUT -s "$BROWSER_SUBNET" -j DROP
  echo "[firewall-guard] Verified browser egress restriction: ${BROWSER_SUBNET} -> private/metadata/reserved DROP, host-local INPUT DROP"
fi

# Optional host-specific VPN forward-chain allowance (opt-in via three env variables).
if [[ -n "$NF_TABLE" && -n "$NF_CHAIN" && -n "$NF_IFACES_CSV" ]]; then
  if [[ ! "$NF_TABLE" =~ ^[A-Za-z0-9_.-]+$ || ! "$NF_CHAIN" =~ ^[A-Za-z0-9_.-]+$ ]]; then
    echo "ERROR: invalid DSH_DOTS_NFT_TABLE / DSH_DOTS_NFT_CHAIN" >&2
    exit 2
  fi
  validate_ip "$DOTS_BRAIN_IP"
  IFS=',' read -r -a NFT_IFACES <<< "$NF_IFACES_CSV"
  for iface in "${NFT_IFACES[@]}"; do
    [[ -z "$iface" ]] && continue
    validate_iface "$iface"
  done
  if command -v nft >/dev/null 2>&1 && nft list chain inet "$NF_TABLE" "$NF_CHAIN" >/dev/null 2>&1; then
    if ! nft list chain inet "$NF_TABLE" "$NF_CHAIN" | grep -Fq "ip daddr ${DOTS_BRAIN_IP} tcp dport 3840 accept"; then
      iface_set="{ "
      for iface in "${NFT_IFACES[@]}"; do
        [[ -z "$iface" ]] && continue
        iface_set+="\"${iface}\" "
      done
      iface_set="${iface_set% } }"
      nft insert rule inet "$NF_TABLE" "$NF_CHAIN" iifname "$iface_set" ip daddr "$DOTS_BRAIN_IP" tcp dport 3840 accept comment '"dsh-dots-cloud private access"'
      echo "[firewall-guard] Added opt-in forward allowance for ${NF_IFACES_CSV} -> ${DOTS_BRAIN_IP}:3840"
    else
      echo "[firewall-guard] Verified opt-in forward allowance for ${NF_IFACES_CSV} -> ${DOTS_BRAIN_IP}:3840"
    fi
  fi
fi
