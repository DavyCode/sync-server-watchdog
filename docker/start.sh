#!/usr/bin/env bash
# Starts the virtual screen, then the sync server. If either stops, the container stops and Docker restarts it.
set -euo pipefail
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1024x768x16 -nolisten tcp &
sleep 2
exec node /app/server.mjs
