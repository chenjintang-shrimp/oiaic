#!/usr/bin/env bash
# Idempotent setup for OIAIC Bun + SQLite service behind nginx on HK.
set -euo pipefail

if ! command -v bun >/dev/null 2>&1 && [ ! -x /root/.bun/bin/bun ]; then
  echo "== install bun"
  if ! command -v unzip >/dev/null 2>&1; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unzip
  fi
  curl -fsSL https://bun.sh/install | bash
fi
BUN_BIN="$(command -v bun || echo /root/.bun/bin/bun)"
"$BUN_BIN" --version

mkdir -p /srv/oiaic

cat > /etc/systemd/system/oiaic-site.service <<EOF
[Unit]
Description=OIAIC Live SQLite Website (Bun)
After=network.target

[Service]
Type=simple
WorkingDirectory=/srv/oiaic
Environment=HOST=127.0.0.1
Environment=PORT=4173
Environment=OIAIC_DB=/srv/oiaic/oiaic.db
ExecStart=${BUN_BIN} /srv/oiaic/server.ts
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable oiaic-site.service >/dev/null 2>&1
systemctl restart oiaic-site.service

if [ -f /tmp/oiaic.nginx.conf ]; then
  install -m 644 /tmp/oiaic.nginx.conf /etc/nginx/sites-available/oiaic
  ln -sf /etc/nginx/sites-available/oiaic /etc/nginx/sites-enabled/oiaic
  nginx -t
  systemctl reload nginx
  rm -f /tmp/oiaic.nginx.conf
fi

sleep 1
systemctl is-active oiaic-site.service
systemctl is-active nginx
rm -f /tmp/setup-app.sh
