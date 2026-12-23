#!/usr/bin/env bash
# One-time: replace httpsrv.service (python SimpleHTTP) with nginx on the HK box.
set -euo pipefail

echo "== cert"
openssl x509 -in /srv/tls/cert.pem -noout -subject -issuer -enddate || true

if ! command -v nginx >/dev/null; then
  echo "== install nginx (no auto-start while python still holds :80/:443)"
  printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod +x /usr/sbin/policy-rc.d
  trap 'rm -f /usr/sbin/policy-rc.d' EXIT
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx
  rm -f /usr/sbin/policy-rc.d
fi
nginx -v

echo "== config"
install -m 644 /tmp/oiaic.nginx.conf /etc/nginx/sites-available/oiaic
ln -sf /etc/nginx/sites-available/oiaic /etc/nginx/sites-enabled/oiaic
rm -f /etc/nginx/sites-enabled/default
nginx -t

echo "== switch"
systemctl disable --now httpsrv.service
systemctl enable nginx >/dev/null 2>&1
systemctl restart nginx
sleep 1
systemctl is-active nginx
ss -ltnp | grep -E ':(80|443) ' || true
echo "== smoke"
curl -s -o /dev/null -w 'http  %{http_code}\n' http://127.0.0.1/
curl -sk -o /dev/null -w 'https %{http_code} %{http_version}\n' https://127.0.0.1/
rm -f /tmp/oiaic.nginx.conf /tmp/setup-nginx.sh
