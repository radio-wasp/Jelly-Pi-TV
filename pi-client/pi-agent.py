#!/usr/bin/env python3
"""
JellyPi TV - Raspberry Pi HDMI Player Agent
Connects to the JellyPi TV Docker hub over WebSocket, plays Jellyfin & IPTV streams
natively via hardware-accelerated mpv, and optionally bridges HDMI-CEC TV remote keys.
"""

import argparse
import asyncio
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import uuid

try:
    import websockets
except ImportError:
    print("Missing dependency: websockets. Run pi-setup.sh or: pip install websockets", file=sys.stderr)
    sys.exit(1)

IPC_SOCKET = "/tmp/jellypi-mpv.sock"


class MpvController:
    def __init__(self, display_mode="desktop", audio_device="auto", hwdec="no", vo="gpu", default_bw=False):
        self.display_mode = display_mode
        self.audio_device = audio_device
        self.hwdec = hwdec
        self.vo = vo
        self.default_bw = bool(default_bw)
        self.proc = None
        self.is_live_tv = False
        self.last_volume = 100
        self.last_muted = False
        self.video_cfg = self._default_video_cfg()

    def _default_video_cfg(self):
        return {
            "aspect": "-1",       # "-1" (auto), "4:3", "16:9", "16:10", "2.35:1"
            "keepaspect": True,   # False = stretch to fill screen
            "panscan": 0.0,       # 0.0 .. 1.0 (crop to fill without stretching)
            "zoom": 0.0,          # -0.5 .. 1.0 (log2 zoom)
            "scaleX": 1.0,        # 0.5 .. 1.5 (horizontal stretch/squeeze)
            "scaleY": 1.0,        # 0.5 .. 1.5 (vertical stretch/squeeze)
            "bw": self.default_bw,
            "audioDelay": 0.0,    # -2.0 .. 2.0 seconds (A/V sync offset)
        }

    def is_running(self):
        return self.proc is not None and self.proc.poll() is None

    def _cleanup_socket(self):
        try:
            if os.path.exists(IPC_SOCKET):
                os.unlink(IPC_SOCKET)
        except OSError:
            pass

    def stop(self):
        if self.is_running():
            self._ipc_command(["quit"])
            try:
                self.proc.wait(timeout=2.5)
            except subprocess.TimeoutExpired:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=1.5)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
        self.proc = None
        self._cleanup_socket()

    def play(self, url, title="JellyPi TV", start_position=0, is_live_tv=False, external_subtitles=None):
        self.stop()
        self.is_live_tv = bool(is_live_tv)
        self._cleanup_socket()

        cmd = [
            "mpv",
            f"--input-ipc-server={IPC_SOCKET}",
            "--fs",
            f"--hwdec={self.hwdec}",
            "--vd-lavc-threads=4",
            "--vd-lavc-fast",
            "--msg-level=all=warn",
            "--osd-level=1",
            "--osd-duration=2500",
            "--keep-open=no",
            "--force-window=immediate",
            "--framedrop=vo",
            "--video-sync=audio",
            "--cache=yes",
            f"--demuxer-max-bytes={'16MiB' if is_live_tv else '32MiB'}",
            "--demuxer-max-back-bytes=8MiB",
            f"--demuxer-readahead-secs={'4' if is_live_tv else '10'}",
            f"--volume={int(self.last_volume)}",
            f"--audio-delay={self.video_cfg['audioDelay']:.2f}",
            f"--video-aspect-override={self.video_cfg['aspect']}",
            f"--keepaspect={'yes' if self.video_cfg['keepaspect'] else 'no'}",
            f"--panscan={self.video_cfg['panscan']:.2f}",
            f"--video-zoom={self.video_cfg['zoom']:.2f}",
            f"--video-scale-x={self.video_cfg['scaleX']:.2f}",
            f"--video-scale-y={self.video_cfg['scaleY']:.2f}",
            f"--force-media-title={title}",
            "--title=JellyPi TV Player",
        ]

        if self.last_muted:
            cmd.append("--mute=yes")

        if self.video_cfg.get("bw"):
            cmd.append("--vf-add=@bw:lavfi=[hue=s=0]")

        if self.display_mode == "drm":
            if self.vo == "drm":
                cmd.append("--vo=drm")
            else:
                cmd.extend(["--vo=gpu", "--gpu-context=drm"])
        else:
            cmd.append("--ontop")

        if self.audio_device and self.audio_device != "auto":
            cmd.append(f"--audio-device={self.audio_device}")

        if start_position and not is_live_tv and float(start_position) > 2:
            cmd.append(f"--start={float(start_position):.1f}")

        if is_live_tv:
            cmd.extend([
                "--network-timeout=20",
                "--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=5",
            ])

        for sub in (external_subtitles or []):
            sub_url = sub.get("url")
            if sub_url:
                cmd.append(f"--sub-file={sub_url}")

        cmd.append(url)

        env = os.environ.copy()
        if self.display_mode == "drm":
            env.pop("DISPLAY", None)
            env.pop("WAYLAND_DISPLAY", None)
        else:
            env.setdefault("DISPLAY", ":0")
            uid = os.getuid()
            xdg_dir = f"/run/user/{uid}"
            if os.path.isdir(xdg_dir):
                env.setdefault("XDG_RUNTIME_DIR", xdg_dir)

        print(f"[mpv] Starting playback: {title} (live={is_live_tv}, hwdec={self.hwdec})", flush=True)
        # Never use stderr=PIPE without draining it (64KB pipe buffer fills up and freezes mpv!)
        self.proc = subprocess.Popen(
            cmd,
            env=env,
            stdout=sys.stdout,
            stderr=sys.stderr,
        )

    def _ipc_command(self, command_list, timeout=0.6):
        if not os.path.exists(IPC_SOCKET):
            return None
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect(IPC_SOCKET)
            payload = json.dumps({"command": command_list}) + "\n"
            sock.sendall(payload.encode("utf-8"))
            data = b""
            while b"\n" not in data:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                data += chunk
            line = data.split(b"\n", 1)[0].decode("utf-8", errors="ignore").strip()
            if not line:
                return None
            return json.loads(line)
        except OSError:
            return None
        finally:
            sock.close()

    def get_property(self, prop):
        res = self._ipc_command(["get_property", prop])
        if res and res.get("error") == "success":
            return res.get("data")
        return None

    def set_property(self, prop, value):
        self._ipc_command(["set_property", prop, value])

    def toggle_pause(self):
        self._ipc_command(["cycle", "pause"])

    def seek(self, seconds):
        self._ipc_command(["seek", float(seconds), "absolute"])

    def seek_relative(self, delta):
        self._ipc_command(["seek", float(delta), "relative"])

    def set_volume(self, volume):
        v = max(0, min(150, int(volume)))
        self.last_volume = v
        if self.is_running():
            self.set_property("volume", v)

    def toggle_mute(self):
        if self.is_running():
            self._ipc_command(["cycle", "mute"])
            m = self.get_property("mute")
            if isinstance(m, bool):
                self.last_muted = m
        else:
            self.last_muted = not self.last_muted

    def set_audio_track(self, track_id):
        if self.is_running():
            self.set_property("aid", track_id)

    def set_subtitle_track(self, track_id):
        if self.is_running():
            if track_id in (None, "", "no", 0, "0"):
                self.set_property("sid", "no")
            else:
                self.set_property("sid", track_id)

    def set_video(self, params):
        if params.get("reset"):
            self.video_cfg = self._default_video_cfg()
        else:
            if "aspect" in params and params["aspect"] is not None:
                self.video_cfg["aspect"] = str(params["aspect"])
            if "keepaspect" in params and isinstance(params["keepaspect"], bool):
                self.video_cfg["keepaspect"] = params["keepaspect"]
            if "panscan" in params and params["panscan"] is not None:
                self.video_cfg["panscan"] = max(0.0, min(1.0, float(params["panscan"])))
            if "zoom" in params and params["zoom"] is not None:
                self.video_cfg["zoom"] = max(-0.5, min(1.0, float(params["zoom"])))
            if "scaleX" in params and params["scaleX"] is not None:
                self.video_cfg["scaleX"] = max(0.5, min(1.5, float(params["scaleX"])))
            if "scaleY" in params and params["scaleY"] is not None:
                self.video_cfg["scaleY"] = max(0.5, min(1.5, float(params["scaleY"])))
            if "bw" in params and isinstance(params["bw"], bool):
                self.video_cfg["bw"] = params["bw"]
            if "audioDelay" in params and params["audioDelay"] is not None:
                self.video_cfg["audioDelay"] = max(-2.0, min(2.0, float(params["audioDelay"])))

        if self.is_running():
            self.set_property("video-aspect-override", self.video_cfg["aspect"])
            self.set_property("keepaspect", self.video_cfg["keepaspect"])
            self.set_property("panscan", round(self.video_cfg["panscan"], 2))
            self.set_property("video-zoom", round(self.video_cfg["zoom"], 2))
            self.set_property("video-scale-x", round(self.video_cfg["scaleX"], 2))
            self.set_property("video-scale-y", round(self.video_cfg["scaleY"], 2))
            self.set_property("audio-delay", round(self.video_cfg["audioDelay"], 2))
            if self.video_cfg.get("bw"):
                self._ipc_command(["vf", "remove", "@bw"])
                self._ipc_command(["vf", "add", "@bw:lavfi=[hue=s=0]"])
            else:
                self._ipc_command(["vf", "remove", "@bw"])

    def poll_status(self):
        if not self.is_running():
            return {
                "type": "status",
                "status": "idle",
                "position": 0,
                "duration": 0,
                "paused": False,
                "volume": self.last_volume,
                "muted": self.last_muted,
                "audioTracks": [],
                "subtitleTracks": [],
                "activeAudio": None,
                "activeSubtitle": None,
                "video": dict(self.video_cfg),
            }

        if not os.path.exists(IPC_SOCKET):
            return {
                "type": "status",
                "status": "loading",
                "volume": self.last_volume,
                "muted": self.last_muted,
            }

        paused = bool(self.get_property("pause") or False)
        pos = self.get_property("time-pos")
        dur = self.get_property("duration")
        vol = self.get_property("volume")
        muted = self.get_property("mute")
        tracks = self.get_property("track-list") or []

        if isinstance(vol, (int, float)):
            self.last_volume = int(round(vol))
        if isinstance(muted, bool):
            self.last_muted = muted

        audio_tracks = []
        sub_tracks = []
        active_audio = None
        active_sub = None

        for t in tracks:
            t_type = t.get("type")
            t_id = t.get("id")
            label = t.get("title") or t.get("lang") or f"Track {t_id}"
            if t.get("lang") and t.get("title") and t.get("lang") not in t.get("title"):
                label = f"{t.get('title')} ({t.get('lang')})"
            if t_type == "audio":
                audio_tracks.append({"id": t_id, "label": label, "selected": bool(t.get("selected"))})
                if t.get("selected"):
                    active_audio = t_id
            elif t_type == "sub":
                sub_tracks.append({"id": t_id, "label": label, "selected": bool(t.get("selected"))})
                if t.get("selected"):
                    active_sub = t_id

        status = "paused" if paused else ("playing" if pos is not None else "loading")
        return {
            "type": "status",
            "status": status,
            "position": float(pos) if isinstance(pos, (int, float)) else 0.0,
            "duration": float(dur) if isinstance(dur, (int, float)) else 0.0,
            "paused": paused,
            "volume": self.last_volume,
            "muted": self.last_muted,
            "audioTracks": audio_tracks,
            "subtitleTracks": sub_tracks,
            "activeAudio": active_audio,
            "activeSubtitle": active_sub,
            "video": dict(self.video_cfg),
        }


def run_cec_power(mode):
    if not shutil.which("cec-client"):
        return
    cmd_str = "on 0" if mode == "on" else "standby 0"
    try:
        subprocess.run(
            ["cec-client", "-s", "-d", "1"],
            input=(cmd_str + "\n").encode("utf-8"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    except Exception as exc:
        print(f"[CEC] Power command failed: {exc}", flush=True)


CEC_KEY_MAP = {
    "up": "up",
    "down": "down",
    "left": "left",
    "right": "right",
    "select": "enter",
    "exit": "back",
    "return": "back",
    "root menu": "home",
    "play": "play",
    "pause": "pause",
    "stop": "stop",
    "rewind": "rewind",
    "fast forward": "fast_forward",
    "channel up": "channel_up",
    "channel down": "channel_down",
}


async def cec_listener(mpv: MpvController, send_fn):
    if not shutil.which("cec-client"):
        print("[CEC] cec-client not installed; HDMI-CEC disabled.", flush=True)
        return

    pattern = re.compile(r"key pressed:\s+([a-zA-Z0-9 _-]+?)(?:\s*\(|$)", re.IGNORECASE)
    print("[CEC] Starting HDMI-CEC remote listener...", flush=True)

    while True:
        try:
            proc = await asyncio.create_subprocess_exec(
                "cec-client", "-d", "8",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                line = line_bytes.decode("utf-8", errors="ignore").strip()
                m = pattern.search(line)
                if not m:
                    continue
                raw_key = m.group(1).strip().lower()
                action = CEC_KEY_MAP.get(raw_key)
                if not action:
                    continue

                if mpv.is_running():
                    if action in ("play", "pause", "enter"):
                        mpv.toggle_pause()
                    elif action in ("stop", "back"):
                        mpv.stop()
                    elif action == "fast_forward" or action == "right":
                        mpv.seek_relative(15)
                    elif action == "rewind" or action == "left":
                        mpv.seek_relative(-15)
                    elif action in ("channel_up", "channel_down"):
                        await send_fn({"type": "cec_nav", "action": action})
                else:
                    await send_fn({"type": "cec_nav", "action": action})
        except Exception as exc:
            print(f"[CEC] Listener error: {exc}", flush=True)
        await asyncio.sleep(5)


def get_device_id():
    id_file = os.path.expanduser("~/.jellypi-device-id")
    if os.path.exists(id_file):
        try:
            return open(id_file, "r", encoding="utf-8").read().strip()
        except OSError:
            pass
    dev_id = f"pi-{socket.gethostname()}-{uuid.uuid4().hex[:6]}"
    try:
        with open(id_file, "w", encoding="utf-8") as f:
            f.write(dev_id)
    except OSError:
        pass
    return dev_id


async def agent_loop(args):
    mpv = MpvController(
        display_mode=args.display_mode,
        audio_device=args.audio_device,
        hwdec=args.hwdec,
        vo=args.vo,
        default_bw=args.bw,
    )
    device_id = args.device_id or get_device_id()
    device_name = args.name or socket.gethostname()

    ws_url = args.server.rstrip("/")
    if ws_url.startswith("http://"):
        ws_url = "ws://" + ws_url[len("http://"):]
    elif ws_url.startswith("https://"):
        ws_url = "wss://" + ws_url[len("https://"):]
    if not ws_url.endswith("/ws"):
        ws_url += "/ws"

    current_ws = {"conn": None}

    async def safe_send(payload):
        conn = current_ws["conn"]
        if conn is not None:
            try:
                await conn.send(json.dumps(payload))
            except Exception:
                pass

    if args.enable_cec:
        asyncio.create_task(cec_listener(mpv, safe_send))

    backoff = 1
    while True:
        try:
            print(f"[Agent] Connecting to {ws_url} as '{device_name}' ({device_id})...", flush=True)
            async with websockets.connect(ws_url, ping_interval=20, ping_timeout=20) as ws:
                current_ws["conn"] = ws
                backoff = 1
                await ws.send(json.dumps({
                    "type": "register",
                    "role": "pi",
                    "deviceId": device_id,
                    "name": device_name,
                }))
                print("[Agent] Connected to JellyPi TV Docker hub.", flush=True)

                async def status_reporter():
                    last_state = None
                    while True:
                        st = mpv.poll_status()
                        # Send every 1s when active, or whenever state changes
                        if st["status"] != "idle" or st != last_state:
                            await safe_send(st)
                            last_state = st
                        await asyncio.sleep(1.0)

                reporter_task = asyncio.create_task(status_reporter())
                try:
                    async for raw in ws:
                        try:
                            msg = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if msg.get("type") != "command":
                            continue

                        cmd = msg.get("command")
                        if cmd == "play":
                            mpv.play(
                                url=msg.get("url", ""),
                                title=msg.get("title", "JellyPi TV"),
                                start_position=msg.get("startPosition", 0),
                                is_live_tv=msg.get("isLiveTv", False),
                                external_subtitles=msg.get("externalSubtitles", []),
                            )
                        elif cmd == "stop":
                            mpv.stop()
                        elif cmd == "toggle_pause":
                            mpv.toggle_pause()
                        elif cmd == "seek":
                            mpv.seek(msg.get("position", 0))
                        elif cmd == "seek_relative":
                            mpv.seek_relative(msg.get("delta", 0))
                        elif cmd == "set_volume":
                            mpv.set_volume(msg.get("volume", 100))
                        elif cmd == "toggle_mute":
                            mpv.toggle_mute()
                        elif cmd == "set_audio_track":
                            mpv.set_audio_track(msg.get("trackId"))
                        elif cmd == "set_subtitle_track":
                            mpv.set_subtitle_track(msg.get("trackId"))
                        elif cmd == "set_video":
                            mpv.set_video(msg)
                            await safe_send(mpv.poll_status())
                        elif cmd == "cec_power":
                            run_cec_power(msg.get("mode", "on"))
                finally:
                    reporter_task.cancel()
                    current_ws["conn"] = None
        except Exception as exc:
            print(f"[Agent] Disconnected ({exc}). Reconnecting in {backoff}s...", flush=True)
            current_ws["conn"] = None
            await asyncio.sleep(backoff)
            backoff = min(5, backoff + 1)


def main():
    parser = argparse.ArgumentParser(description="JellyPi TV Raspberry Pi Player Agent")
    parser.add_argument("--server", required=True, help="JellyPi Docker server URL, e.g. http://192.168.1.50:8090")
    parser.add_argument("--name", default=None, help="Friendly name for this Raspberry Pi")
    parser.add_argument("--device-id", default=None, help="Stable device ID")
    parser.add_argument("--display-mode", choices=["desktop", "drm"], default="desktop",
                        help="'desktop' for Raspberry Pi OS Desktop (Wayland/X11), 'drm' for Lite/headless HDMI")
    parser.add_argument("--audio-device", default="auto", help="mpv audio device (default: auto)")
    parser.add_argument("--hwdec", default="no", help="mpv hwdec mode (default: no for Pi 4 stability; try 'auto-copy' on Pi 5)")
    parser.add_argument("--vo", choices=["gpu", "drm"], default="gpu", help="mpv video output in DRM mode (gpu or drm)")
    parser.add_argument("--bw", action="store_true", help="Default to Black & White (monochrome) output")
    parser.add_argument("--enable-cec", action="store_true", help="Enable HDMI-CEC TV remote bridge")
    args = parser.parse_args()

    def handle_exit(signum, frame):
        sys.exit(0)

    signal.signal(signal.SIGTERM, handle_exit)
    signal.signal(signal.SIGINT, handle_exit)

    asyncio.run(agent_loop(args))


if __name__ == "__main__":
    main()
