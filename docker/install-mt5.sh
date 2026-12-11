#!/usr/bin/env bash
# Installs MetaTrader 5 into the Wine prefix while the image is built.
set -euo pipefail
TERMINAL="$WINEPREFIX/drive_c/Program Files/MetaTrader 5/terminal64.exe"

Xvfb :99 -screen 0 1024x768x16 -nolisten tcp &
XVFB=$!
trap 'kill $XVFB 2>/dev/null || true' EXIT
for _ in $(seq 1 20); do [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.5; done
[ -e /tmp/.X11-unix/X99 ] || { echo "The virtual screen didn't start"; exit 1; }

wineboot --init
wineserver -w
wine reg add 'HKCU\Software\Wine' /v Version /t REG_SZ /d win10 /f
curl -fsSL https://download.mql5.com/cdn/web/metaquotes.software.corp/mt5/mt5setup.exe -o /tmp/mt5setup.exe

# The installer downloads the terminal, then opens it, so it never exits on its own.
wine /tmp/mt5setup.exe /auto > /tmp/mt5setup.log 2>&1 &
for i in $(seq 1 120); do
  [ -f "$TERMINAL" ] && break
  [ $((i % 12)) -eq 0 ] && echo "Still installing ($((i * 5))s)"
  sleep 5
done
if [ ! -f "$TERMINAL" ]; then
  echo "MetaTrader 5 didn't install. What the installer printed:"
  tail -40 /tmp/mt5setup.log || true
  echo "Files it left:"
  find "$WINEPREFIX/drive_c" -iname '*metatrader*' -o -iname 'terminal64.exe' 2>/dev/null | head -20
  exit 1
fi
# Lets the first start finish writing its files before everything is closed.
sleep 45
wineserver -k || true
rm -f /tmp/mt5setup.exe
# Nothing from that first start belongs in the copies made for members.
rm -rf "$WINEPREFIX/drive_c/Program Files/MetaTrader 5/logs" "$WINEPREFIX/drive_c/Program Files/MetaTrader 5/config/accounts.dat"
echo "MetaTrader 5 installed"
