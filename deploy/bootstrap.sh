#!/usr/bin/env bash
# Prepares the DigitalOcean server. The pipeline runs it on every deploy, and it only changes what's missing.
set -euo pipefail
ENV_FILE=/etc/tradenest-sync.env

if ! command -v docker >/dev/null; then
  echo "==> Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi

if ! swapon --show | grep -q /swapfile; then
  echo "==> Adding swap, so a busy moment doesn't stop terminals"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if ! ufw status | grep -q "Status: active"; then
  echo "==> Firewall"
  ufw allow OpenSSH
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw --force enable
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "==> Creating secrets"
  IP=$(curl -fsS https://api.ipify.org)
  umask 077
  cat > "$ENV_FILE" <<EOF
SYNC_SECRET=$(openssl rand -hex 32)
SYNC_KEY=$(openssl rand -hex 32)
SYNC_HOST=$(echo "$IP" | tr . -).sslip.io
EOF
fi
# The container's user reads the file through Docker, so root keeps sole access on the server.
chmod 600 "$ENV_FILE"
# Compose reads this for the proxy's address.
grep '^SYNC_HOST=' "$ENV_FILE" > /opt/tradenest-sync/.env
