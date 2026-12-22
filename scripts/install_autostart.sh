#!/usr/bin/env bash
# Install/remove the automatic start for the current Linux user.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AUTOSTART_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/autostart"
DESKTOP_FILE="$AUTOSTART_DIR/tabularium.desktop"

if [ "${1:-}" = "--remove" ]; then
  rm -f "$DESKTOP_FILE"
  echo ">> Tabularium automatic start disabled."
  exit 0
fi

mkdir -p "$AUTOSTART_DIR"
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Tabularium
Comment=Avvia Tabularium e apre la dashboard locale
Exec=$ROOT/scripts/autostart.sh
Terminal=false
StartupNotify=false
OnlyShowIn=KDE;
X-KDE-autostart-after=panel
EOF
chmod +x "$ROOT/scripts/autostart.sh"
echo ">> Tabularium automatic start installed: $DESKTOP_FILE"
