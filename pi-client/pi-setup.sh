#!/usr/bin/env bash
set -euo pipefail

SERVER_URL="${JELLYPI_SERVER_URL:-__JELLYPI_SERVER_URL__}"
INSTALL_DIR="/opt/jellypi"
PI_USER="${SUDO_USER:-$USER}"
PI_NAME="${JELLYPI_NAME:-$(hostname)}"

echo "=========================================="
echo "  JellyPi TV - Raspberry Pi 4/5 Setup"
echo "=========================================="
echo "Docker Hub URL : ${SERVER_URL}"
echo "Pi Player Name : ${PI_NAME}"
echo "Install User   : ${PI_USER}"
echo ""

if [ "$EUID" -ne 0 ]; then
  SUDO="sudo"
else
  SUDO=""
fi

echo "[1/5] Installing mpv, cec-utils, and Python dependencies..."
$SUDO apt-get update -qq
$SUDO apt-get install -y -qq mpv cec-utils python3 python3-venv curl

echo "[2/5] Creating ${INSTALL_DIR} and downloading pi-agent.py..."
$SUDO mkdir -p "${INSTALL_DIR}"
$SUDO curl -fsSL "${SERVER_URL}/pi-agent.py" -o "${INSTALL_DIR}/pi-agent.py"
$SUDO chmod +x "${INSTALL_DIR}/pi-agent.py"

echo "[3/5] Setting up Python virtual environment..."
if [ ! -d "${INSTALL_DIR}/venv" ]; then
  $SUDO python3 -m venv "${INSTALL_DIR}/venv"
fi
$SUDO "${INSTALL_DIR}/venv/bin/pip" install --quiet --upgrade websockets
$SUDO chown -R "${PI_USER}:${PI_USER}" "${INSTALL_DIR}"

# Ensure user has direct HDMI KMS/DRM & audio permissions for console/DRM playback
$SUDO usermod -aG video,render,audio "${PI_USER}" || true

# Detect graphical desktop vs console/Lite boot
DEFAULT_TARGET="$(systemctl get-default 2>/dev/null || echo 'multi-user.target')"
if [ -n "${JELLYPI_DISPLAY_MODE:-}" ]; then
  DISPLAY_MODE="${JELLYPI_DISPLAY_MODE}"
elif [ "${DEFAULT_TARGET}" = "graphical.target" ] && (command -v chromium >/dev/null 2>&1 || command -v chromium-browser >/dev/null 2>&1); then
  DISPLAY_MODE="desktop"
else
  DISPLAY_MODE="drm"
fi
echo "[4/5] Boot target: ${DEFAULT_TARGET} -> Display mode: ${DISPLAY_MODE}"

PI_UID="$(id -u "${PI_USER}")"

$SUDO tee /etc/systemd/system/jellypi-agent.service >/dev/null <<EOF
[Unit]
Description=JellyPi TV Raspberry Pi Player Agent
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=${PI_USER}
SupplementaryGroups=video render audio
Environment=XDG_RUNTIME_DIR=/run/user/${PI_UID}
ExecStart=${INSTALL_DIR}/venv/bin/python ${INSTALL_DIR}/pi-agent.py --server ${SERVER_URL} --name "${PI_NAME}" --display-mode ${DISPLAY_MODE} --enable-cec
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

$SUDO systemctl daemon-reload
$SUDO systemctl enable --now jellypi-agent.service

# Optional Chromium Kiosk autostart (only when booting into graphical desktop)
CHROMIUM_BIN=""
if command -v chromium >/dev/null 2>&1; then
  CHROMIUM_BIN="$(command -v chromium)"
elif command -v chromium-browser >/dev/null 2>&1; then
  CHROMIUM_BIN="$(command -v chromium-browser)"
fi

if [ "${DISPLAY_MODE}" = "desktop" ] && [ -n "${CHROMIUM_BIN}" ]; then
  echo "[5/5] Configuring 10-Foot TV UI Chromium Kiosk autostart..."
  AUTOSTART_DIR="/home/${PI_USER}/.config/autostart"
  $SUDO mkdir -p "${AUTOSTART_DIR}"
  $SUDO tee "${AUTOSTART_DIR}/jellypi-kiosk.desktop" >/dev/null <<EOF
[Desktop Entry]
Type=Application
Name=JellyPi TV Kiosk
Exec=${CHROMIUM_BIN} --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required ${SERVER_URL}/tv
X-GNOME-Autostart-enabled=true
EOF
  $SUDO chown -R "${PI_USER}:${PI_USER}" "/home/${PI_USER}/.config/autostart"
else
  echo "[5/5] Console/DRM mode active (direct HDMI output via mpv)."
  echo "      Browse & control playback from any phone/browser at: ${SERVER_URL}"
fi

echo ""
echo "=========================================="
echo "  Setup Complete!"
echo "=========================================="
echo "Agent status : sudo systemctl status jellypi-agent"
echo "Agent logs   : journalctl -u jellypi-agent -f"
echo "Remote UI    : ${SERVER_URL}"
echo "10-Foot TV   : ${SERVER_URL}/tv"
