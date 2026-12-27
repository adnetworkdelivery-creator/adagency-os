#!/usr/bin/env bash
# One-command install on a fresh Ubuntu 22.04/24.04 server (x64 or ARM, e.g. Oracle Cloud Always Free).
#   sudo bash scripts/install.sh                     # free domain: <your-ip>.sslip.io, HTTPS from Let's Encrypt
#   sudo bash scripts/install.sh ads.example.com     # your own domain (its DNS A record must point here first)
# Safe to re-run: keeps an existing .env, rebuilds and restarts the stack.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null; then
  echo "Installing Docker (official script)..."
  curl -fsSL https://get.docker.com | sh
fi

IP=$(curl -fsS -4 https://api.ipify.org)
DOMAIN=${1:-${IP//./-}.sslip.io}   # sslip.io resolves a-b-c-d.sslip.io to a.b.c.d: a free hostname with no sign-up

if [ ! -f .env ]; then
  umask 077
  cat > .env <<EOF
DOMAIN=$DOMAIN
PUBLIC_URL=https://$DOMAIN
POSTGRES_ADMIN_PASSWORD=$(openssl rand -hex 24)
APP_DB_PASSWORD=$(openssl rand -hex 24)
# Encrypts stored Meta tokens. Keep a copy somewhere safe; losing it disconnects every Meta account.
TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
# Optional, see .env.example and docs/META_SETUP.md:
# ANTHROPIC_API_KEY=
# META_APP_ID=
# META_APP_SECRET=
# SMTP_USER=
# SMTP_PASS=
EOF
  echo "Created .env for $DOMAIN (back it up: it holds the database passwords and the token key)."
fi
DOMAIN=$(grep '^DOMAIN=' .env | cut -d= -f2)

# Some cloud images (Oracle's Ubuntu) reject incoming web traffic in iptables even when the cloud firewall allows it.
if iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  for port in 80 443; do iptables -C INPUT -p tcp --dport $port -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport $port -j ACCEPT; done
  command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null || true
fi

docker compose up -d --build

echo "Waiting for https://$DOMAIN (the first certificate can take a minute)..."
for _ in $(seq 60); do
  if curl -fsS "https://$DOMAIN/api/health" >/dev/null 2>&1; then
    (crontab -l 2>/dev/null | grep -v 'scripts/backup.sh'; echo "15 2 * * * cd $PWD && scripts/backup.sh >> backups/backup.log 2>&1") | crontab -
    echo "Live: https://$DOMAIN — open it and create the first account (it owns the first workspace). Nightly backups to $PWD/backups."
    exit 0
  fi
  sleep 5
done
echo "Not reachable over HTTPS yet. Check that ports 80 and 443 are open in your cloud firewall, then: docker compose logs caddy"
exit 1
