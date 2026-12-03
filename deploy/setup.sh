#!/usr/bin/env bash
# FormChat beta server setup for Ubuntu 22.04/24.04 (e.g. AWS Lightsail).
# First install and later updates use the same command, run from the unpacked folder:
#   sudo bash deploy/setup.sh forms-beta.yourcompany.com
# It installs Node.js 24 + Caddy, copies the app to /opt/formchat, keeps data in
# /var/lib/formchat, runs it as a locked-down systemd service on 127.0.0.1:4000,
# serves it over HTTPS via Caddy, and schedules daily backups.
set -euo pipefail

DOMAIN="${1:-}"
if [[ -z "$DOMAIN" || "$DOMAIN" == *"/"* || "$DOMAIN" == http* ]]; then
  echo "Usage: sudo bash deploy/setup.sh <domain, e.g. forms-beta.yourcompany.com>" >&2; exit 1
fi
[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }
SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP=/opt/formchat DATA=/var/lib/formchat ENV=/etc/formchat.env

if [[ "$(swapon --show --noheadings | wc -l)" -eq 0 && "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 2000000 ]]; then
  echo "==> Adding 1 GB swap (small server)"
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Installing packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https rsync sqlite3 >/dev/null
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
echo "    node $(node -v), $(caddy version | cut -d' ' -f1)"

echo "==> Creating service user and folders"
id formchat >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin formchat
install -d -o formchat -g formchat -m 750 "$DATA"
install -d -m 755 "$APP"

echo "==> Copying app to $APP"
rsync -a --delete --exclude node_modules --exclude data --exclude '*.log' "$SRC"/ "$APP"/
(cd "$APP" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
chown -R root:root "$APP"

if [[ ! -f "$ENV" ]]; then
  echo "==> Writing $ENV"
  cat > "$ENV" <<EOF
PORT=4000
HOST=127.0.0.1
PUBLIC_BASE_URL=https://$DOMAIN
FORMCHAT_DATA_DIR=$DATA
NODE_ENV=production
EOF
  chmod 640 "$ENV"; chown root:formchat "$ENV"
else
  sed -i "s#^PUBLIC_BASE_URL=.*#PUBLIC_BASE_URL=https://$DOMAIN#" "$ENV"
fi

GKEY=/etc/formchat-google.json
if [[ -f "$GKEY" ]]; then
  if node -e "const j=JSON.parse(require('fs').readFileSync('$GKEY','utf8')); if(!j.client_email||!j.private_key) process.exit(1)" 2>/dev/null; then
    echo "==> Enabling Google Sheets sync ($(node -p "JSON.parse(require('fs').readFileSync('$GKEY','utf8')).client_email"))"
    chown root:formchat "$GKEY"; chmod 640 "$GKEY"
    grep -q '^GOOGLE_SERVICE_ACCOUNT_FILE=' "$ENV" || echo "GOOGLE_SERVICE_ACCOUNT_FILE=$GKEY" >> "$ENV"
  else
    echo "    WARNING: $GKEY is not a valid service account key file; Google Sheets sync stays off." >&2
  fi
fi

echo "==> Installing systemd service, Caddy site, admin command and daily backup"
install -m 644 "$APP/deploy/formchat.service" /etc/systemd/system/formchat.service
sed "s/{DOMAIN}/$DOMAIN/" "$APP/deploy/Caddyfile" > /etc/caddy/Caddyfile
cat > /usr/local/bin/formchat-admin <<'EOF'
#!/bin/sh
# FormChat admin commands, e.g.: sudo formchat-admin add-user --email a@b.com --name "Asha"
cd /opt/formchat && exec sudo -u formchat node --env-file=/etc/formchat.env --no-warnings scripts/admin.mjs "$@"
EOF
chmod 755 /usr/local/bin/formchat-admin
cat > /etc/cron.daily/formchat-backup <<'EOF'
#!/bin/sh
/usr/local/bin/formchat-admin backup --keep 14 >> /var/log/formchat-backup.log 2>&1
EOF
chmod 755 /etc/cron.daily/formchat-backup

systemctl daemon-reload
systemctl enable --now formchat >/dev/null
systemctl restart formchat
systemctl reload caddy || systemctl restart caddy

echo "==> Checking health"
for i in $(seq 1 20); do curl -fs http://127.0.0.1:4000/healthz >/dev/null && break; sleep 0.5; done
curl -fs http://127.0.0.1:4000/healthz >/dev/null && echo "    app is running" || { echo "    app did not start; see: journalctl -u formchat -n 50" >&2; exit 1; }

cat <<EOF

Done. FormChat should be live at https://$DOMAIN (HTTPS can take a minute on first run).
  Connector URL for Claude/ChatGPT:  https://$DOMAIN/mcp
  Add a tester:   sudo formchat-admin add-user --email tester@yourcompany.com --name "Tester"
  Logs:           journalctl -u formchat -f
  Update later:   upload the new folder and run this script again.
EOF
