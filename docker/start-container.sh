#!/bin/sh
set -eu

python3 /app/integration/moss_voice_bridge.py --host 0.0.0.0 --port 18083 &
bridge_pid=$!

cleanup() {
  kill "$bridge_pid" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

cd /app
npm run start -- --host 0.0.0.0 --port 3000
