#!/bin/sh
# Generate the self-signed certificate used by deploy/nginx.
#
# Browsers and the desktop client will warn about it until a trusted
# certificate is installed instead. When a DNS name exists, re-run this script
# with that name as the second argument and switch the SAN below to DNS-only,
# then turn HSTS on in deploy/nginx/servermonitor.conf.
#
# Usage: gen-cert.sh [output-dir] [ip]
set -eu

out=${1:-$(dirname "$0")}
ip=${2:-202.119.189.234}
host=$(hostname 2>/dev/null || echo lab-host)

mkdir -p "$out"
openssl req -x509 -nodes -newkey rsa:2048 -days 825 \
  -keyout "$out/server.key" \
  -out "$out/server.crt" \
  -subj "/CN=$ip/O=ServerMonitor" \
  -addext "subjectAltName=IP:$ip,IP:127.0.0.1,DNS:$host,DNS:localhost" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth"
chmod 600 "$out/server.key"
chmod 644 "$out/server.crt"
echo "wrote $out/server.crt and $out/server.key (valid 825 days)"
