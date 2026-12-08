#!/usr/bin/env bash
#
# One Metro for Tauri dev and the iOS dev client.
#
# Tauri's devUrl is http://localhost:8081. If a Metro is already answering
# there — the one a phone was pointed at, for example — reuse it instead of
# starting a second bundler that would fight for the port. Tauri only needs
# the URL to answer; the command exiting is fine.
set -euo pipefail

if curl -fsS --max-time 1 http://127.0.0.1:8081/status >/dev/null 2>&1; then
    echo "Metro is already running on 8081; reusing it."
    exit 0
fi

exec env EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND=1 yarn start --host lan
