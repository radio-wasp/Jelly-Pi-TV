# JellyPi TV

A Docker-hosted **multi-server Jellyfin & IPTV hub** that outputs hardware-friendly video directly to a **Raspberry Pi 4 / 5 HDMI port** (including 480p and vintage black-and-white TVs), controlled from any phone/browser or an optional 10-foot TV UI.

---

## Features

- **Multi-Server Jellyfin Client**
  - Connect multiple Jellyfin servers (Username + Password or API Key).
  - Unified **Continue Watching**, **Movies**, **TV Shows** (with season/episode browser), and **cross-server Search**.
  - Reports playback progress, watched status, and Live TV stream close back to the originating Jellyfin server.
  - Authenticated server-side image proxy (never exposes Jellyfin tokens to browsers).
- **Unified Live TV / IPTV + EPG**
  - Auto-detects **Jellyfin Live TV** on whichever connected server(s) host it.
  - Supports direct **Xtream Codes** logins (`.ts` or `.m3u8` + automatic `xmltv.php` EPG) and **M3U / M3U8 playlists** (with optional XMLTV EPG).
  - Category/group filtering, channel search, and `CH+` / `CH-` zapping across all Live TV sources.
- **Raspberry Pi 4 / 5 HDMI Output (`mpv` + JSON IPC)**
  - Runs cleanly on **Raspberry Pi OS Lite** or **Console boot** (`multi-user.target`) with direct KMS/DRM HDMI output — no desktop environment required.
  - Optional **HDMI-CEC** (`cec-client`) TV remote bridge.
- **Live Video & Audio Sync Controls (Web GUI)**
  - Instant, zero-restart controls via `mpv` IPC (persisted across channel changes):
    - **Presets:** Auto/Reset, Crop to Fill (Pan-Scan), Stretch to Fit, Force `4:3`, Force `16:9`.
    - **Fine Controls:** Aspect Ratio override (`Auto`, `4:3`, `16:9`, `16:10`, `2.35:1`), Fill Mode, **Zoom** (`-0.50` to `+1.00`), **Pan-Scan / Crop** (`0%`–`100%`), independent **Horizontal (`X`) & Vertical (`Y`) Stretch/Squeeze**.
    - **Black & White (Monochrome) Mode:** Live toggle in the Web GUI or permanent `--bw` boot flag (ideal for vintage B&W CRTs).
    - **Audio Sync Delay:** Live `-1.50s` to `+1.50s` slider (`±50ms` steps) to dial out converter/channel lip-sync offset.

---

## Architecture

```text
┌──────────────────────────────────────────────────────────┐
│  Docker Container (Home Server / Dockge)  :8090          │
│  • Multi-Server Jellyfin API + Xtream/M3U + EPG          │
│  • Phone / Browser Remote UI (/)                         │
│  • 10-Foot TV UI (/tv)                                   │
│  • WebSocket Hub (/ws) & Pi Installer (/pi-setup.sh)     │
└───────────────────────────┬──────────────────────────────┘
                            │ WebSocket (LAN)
┌───────────────────────────▼──────────────────────────────┐
│  Raspberry Pi 4 / 5 (systemd: jellypi-agent.service)     │
│  • pi-agent.py <-> mpv (JSON IPC, KMS/DRM HDMI output)   │
│  • Optional HDMI-CEC listener (cec-client)               │
└──────────────────────────────────────────────────────────┘
```

---

## 1. Deploy the Docker Container (Dockge or Docker Compose)

```bash
cd /Volumes/Junkbox/composefiles/jellypi-tv
cp .env.example .env
docker compose up -d --build
```

### Environment Variables (`.env`)
| Variable | Default | Description |
|---|---|---|
| `PORT` | `8090` | Host port for the Web UI, TV UI, and Pi WebSocket hub |
| `TZ` | `America/New_York` | Timezone for EPG / Live TV guide timestamps |
| `PUBLIC_URL` | *(auto-detected)* | Optional LAN URL baked into `/pi-setup.sh` (e.g. `http://192.168.0.2:8090`) |

Configuration is persisted in `./data/config.json`.

### Web Interfaces
- **Phone / Browser Remote & Setup:** `http://<docker-host-ip>:8090/`
- **10-Foot TV UI:** `http://<docker-host-ip>:8090/tv`

Open the **Servers & Pi** tab to add your Jellyfin servers and/or Xtream Codes & M3U IPTV sources.

---

## 2. Set Up the Raspberry Pi 4 / 5

Recommended OS: **Raspberry Pi OS (64-bit, Bookworm or newer)** booting to **Console** (`multi-user.target`) for lowest overhead and best video performance.

*(If you're currently on Raspberry Pi OS Desktop 64-bit, you don't need to reflash — just run `sudo systemctl set-default multi-user.target && sudo reboot`.)*

Run the one-line installer once on the Raspberry Pi:
```bash
curl -sSL http://<docker-host-ip>:8090/pi-setup.sh | bash
```

This installs `mpv`, `cec-utils`, and Python `websockets`, downloads `/opt/jellypi/pi-agent.py`, grants `video`/`render`/`audio` permissions, and enables `jellypi-agent.service` so it automatically starts and reconnects on every boot.

---

## 3. Raspberry Pi Tuning (480p, B&W CRT, Pi 4 Stability)

### Lock HDMI Output to 480p (KMS/DRM)
Check supported modes on `HDMI-A-1`:
```bash
cat /sys/class/drm/card*-HDMI-A-1/modes
```
Edit `/boot/firmware/cmdline.txt` and append one of these to the **end of the existing single line** (separated by a space):
- **Standard 480p TV (`720×480`):** `video=HDMI-A-1:720x480@60D`
- **4:3 VGA 480p (`640×480`):** `video=HDMI-A-1:640x480@60D`
- **480i interlaced:** `video=HDMI-A-1:720x480@60iD`

Reboot (`sudo reboot`) and verify with `kmsprint`.

### `pi-agent.py` Service Flags
Edit `/etc/systemd/system/jellypi-agent.service` to customize `ExecStart` flags:

| Flag | Default | Description |
|---|---|---|
| `--display-mode` | `drm` / `desktop` | `drm` for console/headless HDMI; `desktop` for Wayland/X11 |
| `--vo` | `gpu` | `drm` (direct DRM plane, bypasses Pi 4 V3D OpenGL) or `gpu` (`--vo=gpu --gpu-context=drm`) |
| `--hwdec` | `no` | `no` (recommended for Pi 4 stability) or `auto-copy` (good on Pi 5) |
| `--bw` | off | Start in **Black & White (monochrome)** mode by default |
| `--audio-device` | `auto` | Explicit `mpv` audio output device if needed |
| `--enable-cec` | off | Enable HDMI-CEC TV remote listener |

Example `ExecStart` for a **Pi 4 feeding a 480p Black & White TV**:
```ini
ExecStart=/opt/jellypi/venv/bin/python /opt/jellypi/pi-agent.py --server http://192.168.0.2:8090 --name "raspberrypi" --display-mode drm --vo drm --bw --enable-cec
```

Apply service changes:
```bash
sudo systemctl daemon-reload
sudo systemctl restart jellypi-agent
```

### Prevent Wi-Fi Sleep During Streaming
```bash
sudo iw wlan0 set power_save off
```

---

## Updating & Troubleshooting

### Update the Pi Agent After Rebuilding Docker
```bash
sudo curl -fsSL http://<docker-host-ip>:8090/pi-agent.py -o /opt/jellypi/pi-agent.py
sudo systemctl restart jellypi-agent
```

### Useful Diagnostic Commands (on the Pi)
```bash
# Check agent status & live mpv warnings/errors
sudo systemctl status jellypi-agent
journalctl -u jellypi-agent -f

# Check power supply undervoltage (0x0 = healthy) and temperature
vcgencmd get_throttled
vcgencmd measure_temp
```
