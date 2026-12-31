#!/usr/bin/env bash
# Start Metro so devices on the LAN (e.g. the iPad) can reach it, advertising this Mac's
# current LAN IP.
#
# Why the IP and not the Bonjour name: Metro hands the packager hostname back to clients as the
# address to fetch bundles from, and it is read once, at startup, into the process environment.
# A `.local` name survives DHCP changes, but not every iOS/dev-client fetch path resolves mDNS,
# which presents as "the app cannot load the bundle" even while Metro is healthy. Resolve the
# current address at startup instead; restart Metro after a DHCP change. Set
# METRO_USE_BONJOUR=1 to opt back into advertising `<host>.local`.
set -e
cd "$(dirname "$0")/.."

LAN_IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
if [ -z "$LAN_IP" ]; then
  for iface in en0 en1 en2; do
    LAN_IP=$(ipconfig getifaddr "$iface" 2>/dev/null) && break
  done
fi
LAN_HOST="$LAN_IP"
if [ "${METRO_USE_BONJOUR:-0}" = "1" ]; then
  BONJOUR_NAME="$(scutil --get LocalHostName 2>/dev/null || true)"
  if [ -n "$BONJOUR_NAME" ]; then
    LAN_HOST="${BONJOUR_NAME}.local"
  fi
fi

if [ -z "$LAN_HOST" ]; then
  echo "Could not determine a LAN IP (or Bonjour name) to advertise."
  exit 1
fi

echo "Metro bundler will advertise: $LAN_HOST"
echo "Devices should connect to: http://${LAN_HOST}:8081"
if [ -n "$LAN_IP" ] && [ "$LAN_IP" != "$LAN_HOST" ]; then
  echo "  (this machine's LAN IP is currently ${LAN_IP}; METRO_USE_BONJOUR=1 opted into the name)"
fi
export REACT_NATIVE_PACKAGER_HOSTNAME="$LAN_HOST"
export APP_ENV=development
# Ensure session-protocol-only filtering in app (avoids duplicate bubbles when expoConfig.extra is missing in dev)
export EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND=1
exec npx expo start --port 8081 --lan
