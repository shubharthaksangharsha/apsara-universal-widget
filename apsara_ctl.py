#!/usr/bin/env python3
"""
Apsara Assistant — Native Omarchy PipeWire + Wayland Vision + Gemini Live Bridge & CLI

Pure Python standard-library implementation (no third-party pip packages required).
Drives `ApsaraWidget.qml` via newline-delimited JSON over stdin/stdout AND exposes
`apsara-widget api <command>` headless JSON controls for automation.
"""

from __future__ import annotations

import base64
from collections import deque
import hashlib
import http.client
import json
import math
import os
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse

BACKEND_HOST = os.environ.get("APSARA_BACKEND_HOST", "127.0.0.1")
BACKEND_PORT = int(os.environ.get("APSARA_BACKEND_PORT", "3000"))

signal.signal(signal.SIGPIPE, signal.SIG_DFL)


# ==================== HTTP / REST Helpers ====================

def http_json(method: str, path: str, payload: dict | None = None, timeout: float = 8.0) -> dict:
    conn = http.client.HTTPConnection(BACKEND_HOST, BACKEND_PORT, timeout=timeout)
    try:
        headers = {"Accept": "application/json"}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload).encode("utf-8")
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"raw": raw}
        if isinstance(data, dict) and "statusCode" not in data:
            data.setdefault("httpStatus", resp.status)
        return data
    except Exception as exc:
        return {"success": False, "ok": False, "error": str(exc)}
    finally:
        try:
            conn.close()
        except Exception:
            pass


# ==================== Minimal RFC 6455 WebSocket Client ====================

class SimpleWebSocket:
    def __init__(self, host: str, port: int, path: str = "/"):
        self.sock = socket.create_connection((host, port), timeout=10)
        self.sock.settimeout(None)
        self._lock = threading.Lock()
        self.closed = False
        self._handshake(host, port, path)

    def _handshake(self, host: str, port: int, path: str) -> None:
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.sock.sendall(req)

        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("WebSocket handshake closed unexpectedly")
            buf += chunk
        header = buf.split(b"\r\n\r\n", 1)[0].decode("latin1")
        if "101 Switching Protocols" not in header:
            raise ConnectionError(f"WebSocket handshake rejected: {header.splitlines()[0]}")
        expected = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected not in header:
            raise ConnectionError("Invalid Sec-WebSocket-Accept header")

    def _recv_exact(self, n: int) -> bytes:
        chunks = bytearray()
        while len(chunks) < n:
            chunk = self.sock.recv(n - len(chunks))
            if not chunk:
                raise EOFError("WebSocket EOF")
            chunks.extend(chunk)
        return bytes(chunks)

    def recv_message(self) -> str | None:
        fragments: list[bytes] = []
        first_opcode = None
        while not self.closed:
            b1, b2 = self._recv_exact(2)
            fin = (b1 & 0x80) != 0
            opcode = b1 & 0x0F
            masked = (b2 & 0x80) != 0
            length = b2 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._recv_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._recv_exact(8))
            mask_key = self._recv_exact(4) if masked else b""
            payload = self._recv_exact(length)
            if masked:
                payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))

            if opcode == 0x8:  # Close
                self.close()
                return None
            if opcode == 0x9:  # Ping -> Pong
                self._send_frame(0xA, payload)
                continue
            if opcode == 0xA:  # Pong
                continue

            if first_opcode is None:
                first_opcode = opcode
            fragments.append(payload)
            if fin:
                data = b"".join(fragments)
                if first_opcode in (0x1, 0x0):
                    return data.decode("utf-8", errors="replace")
                fragments.clear()
                first_opcode = None
        return None

    def _send_frame(self, opcode: int, data: bytes) -> None:
        with self._lock:
            if self.closed:
                return
            header = bytearray([0x80 | opcode])
            n = len(data)
            if n < 126:
                header.append(0x80 | n)
            elif n < 65536:
                header.append(0x80 | 126)
                header.extend(struct.pack("!H", n))
            else:
                header.append(0x80 | 127)
                header.extend(struct.pack("!Q", n))
            mask = os.urandom(4)
            header.extend(mask)
            masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
            self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj: dict) -> None:
        self._send_frame(0x1, json.dumps(obj).encode("utf-8"))

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            with self._lock:
                self.sock.sendall(struct.pack("!BB4s", 0x88, 0x80, os.urandom(4)))
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


# ==================== Audio & Wayland Vision Daemon ====================

def pcm16_raw_rms(pcm_bytes: bytes) -> float:
    count = len(pcm_bytes) // 2
    if count == 0:
        return 0.0
    samples = struct.unpack(f"<{count}h", pcm_bytes[: count * 2])
    total = sum(s * s for s in samples)
    return math.sqrt(total / count) / 32768.0


def pcm16_rms_level(pcm_bytes: bytes) -> float:
    return round(min(1.0, pcm16_raw_rms(pcm_bytes) * 3.8), 3)


def pcm16_apply_gain(pcm_bytes: bytes, gain: float) -> bytes:
    if abs(gain - 1.0) < 0.05 or not pcm_bytes:
        return pcm_bytes
    count = len(pcm_bytes) // 2
    samples = struct.unpack(f"<{count}h", pcm_bytes[: count * 2])
    scaled = [max(-32767, min(32767, int(s * gain))) for s in samples]
    return struct.pack(f"<{count}h", *scaled)


def emit(obj: dict) -> None:
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        sys.exit(0)


class ApsaraDaemon:
    def __init__(self):
        self.running = True
        self.voice_active = False
        self.muted = False
        self.screen_sharing = False
        self.screen_resolution = "1920x1080"
        self.proactive_video = True
        self.ws: SimpleWebSocket | None = None
        self.rec_proc: subprocess.Popen | None = None
        self.play_proc: subprocess.Popen | None = None
        self.play_lock = threading.Lock()
        self.play_queue: deque[tuple[int, bytes]] = deque()
        self.play_event = threading.Event()
        self.play_gen = 0
        self.is_playing_audio = False
        self.direct_headphone_mode = False
        self.aec_module_id: str | None = None
        self.aec_source_name: str | None = None
        self.last_mic_emit = 0.0
        self.last_spk_emit = 0.0
        self.speaking_until = 0.0
        self.suppress_audio_until = 0.0

    def _default_sink_is_headphone(self) -> bool:
        try:
            sink = subprocess.check_output(
                ["pactl", "get-default-sink"], text=True, stderr=subprocess.DEVNULL, timeout=1.0
            ).strip().lower()
            return any(k in sink for k in ("bluez", "headphone", "headset", "earbud", "airpod"))
        except Exception:
            return False

    def _unload_stale_aec_modules(self) -> None:
        try:
            mods = subprocess.check_output(
                ["pactl", "list", "modules", "short"], text=True, stderr=subprocess.DEVNULL, timeout=1.0
            )
            for line in mods.splitlines():
                if "module-echo-cancel" in line and "apsara_aec" in line:
                    mid = line.split()[0]
                    subprocess.run(
                        ["pactl", "unload-module", mid],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=1.5,
                    )
        except Exception:
            pass

    def _ensure_aec_source(self) -> str | None:
        if not shutil.which("pactl"):
            return None
        self._unload_stale_aec_modules()
        # On headphones/Bluetooth, speaker bleed does not enter the laptop mic;
        # skipping WebRTC AEC avoids Bluetooth A2DP latency drift and voice gating.
        if self._default_sink_is_headphone():
            self.direct_headphone_mode = True
            self.aec_module_id = None
            self.aec_source_name = None
            return None
        self.direct_headphone_mode = False
        if self.aec_source_name and self.aec_module_id:
            return self.aec_source_name
        try:
            mod_out = subprocess.check_output(
                [
                    "pactl",
                    "load-module",
                    "module-echo-cancel",
                    "library.name=aec/libspa-aec-webrtc",
                    "source_name=apsara_aec_mic",
                    "sink_name=apsara_aec_spk",
                ],
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=2.0,
            ).strip()
            if mod_out.isdigit():
                self.aec_module_id = mod_out
                self.aec_source_name = "apsara_aec_mic"
                return self.aec_source_name
        except Exception:
            pass
        return None

    def _cleanup_aec(self) -> None:
        if self.aec_module_id and shutil.which("pactl"):
            try:
                subprocess.run(
                    ["pactl", "unload-module", self.aec_module_id],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                )
            except Exception:
                pass
        self.aec_module_id = None
        self.aec_source_name = None

    def _start_playback(self) -> subprocess.Popen | None:
        if shutil.which("paplay"):
            cmd = [
                "paplay",
                "--format=s16le",
                "--rate=24000",
                "--channels=1",
                "--raw",
                "--latency-msec=25",
                "--property=media.name=Apsara Voice",
            ]
            if self.aec_module_id:
                cmd.extend(["--device=apsara_aec_spk"])
            return subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        return None

    def _stop_playback(self) -> None:
        with self.play_lock:
            self.play_gen += 1
            self.play_queue.clear()
            self.is_playing_audio = False
            self.speaking_until = 0.0
            self.play_event.set()
            proc = self.play_proc
            self.play_proc = None
        if proc:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=0.15)
            except Exception:
                pass
        emit({"event": "audio_level", "speaking": False, "level": 0.0})

    def _write_playback_audio(self, pcm_bytes: bytes) -> None:
        if not self.voice_active or not pcm_bytes:
            return
        if time.monotonic() < self.suppress_audio_until:
            return
        # Slice incoming bursts into 30ms frames (1440 B @ 24kHz 16-bit mono) for <65ms barge-in cutoff
        frame_size = 1440
        with self.play_lock:
            if not self.voice_active:
                return
            gen = self.play_gen
            for i in range(0, len(pcm_bytes), frame_size):
                self.play_queue.append((gen, pcm_bytes[i : i + frame_size]))
            self.is_playing_audio = True
            self.speaking_until = max(self.speaking_until, time.monotonic() + 0.3)
            self.play_event.set()

    def _playback_worker(self) -> None:
        next_frame_ts = 0.0
        active_gen = -1
        was_speaking = False
        while self.voice_active:
            item = None
            with self.play_lock:
                if self.play_queue:
                    item = self.play_queue.popleft()
                else:
                    self.is_playing_audio = False
                    self.play_event.clear()

            if item is None:
                now = time.monotonic()
                if was_speaking and now > self.speaking_until + 0.12:
                    was_speaking = False
                    emit({"event": "audio_level", "speaking": False, "level": 0.0})
                    if self.voice_active:
                        emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})
                self.play_event.wait(timeout=0.04)
                continue

            gen, frame = item
            if gen != self.play_gen:
                continue

            if gen != active_gen:
                active_gen = gen
                next_frame_ts = time.monotonic()

            frame_sec = max(0.01, len(frame) / 48000.0)
            now = time.monotonic()
            ahead = next_frame_ts - now
            if ahead > 0.065:
                end_sleep = now + (ahead - 0.045)
                while self.voice_active and self.play_gen == gen and time.monotonic() < end_sleep:
                    time.sleep(0.012)
                if not self.voice_active or self.play_gen != gen:
                    continue

            proc = None
            with self.play_lock:
                if not self.voice_active or self.play_gen != gen:
                    continue
                if not self.play_proc or self.play_proc.poll() is not None:
                    self.play_proc = self._start_playback()
                proc = self.play_proc
            if not proc or not proc.stdin:
                continue

            # Write outside play_lock so _mic_loop and _stop_playback never stall behind PipeWire
            try:
                proc.stdin.write(frame)
                proc.stdin.flush()
            except Exception:
                with self.play_lock:
                    if self.play_proc is proc:
                        self.play_proc = None
                continue

            now = time.monotonic()
            if next_frame_ts < now - 0.15:
                next_frame_ts = now
            next_frame_ts += frame_sec
            was_speaking = True
            self.speaking_until = max(self.speaking_until, now + 0.22)
            lvl = pcm16_rms_level(frame)
            if now - self.last_spk_emit > 0.045:
                self.last_spk_emit = now
                emit({"event": "audio_level", "speaking": True, "level": lvl})

    def start_voice(self) -> None:
        if self.voice_active:
            return
        health = http_json("GET", "/health")
        if health.get("status") != "ok":
            emit({"event": "error", "message": "Backend offline on port 3000. Run apsara-widget backend-start"})
            return

        self.voice_active = True
        self.suppress_audio_until = 0.0
        emit({"event": "voice_state", "connected": False, "connecting": True, "statusText": "Connecting..."})

        try:
            self.ws = SimpleWebSocket(BACKEND_HOST, BACKEND_PORT, "/")
        except Exception as exc:
            self.voice_active = False
            emit({"event": "voice_state", "connected": False, "connecting": False, "statusText": "Backend Error"})
            emit({"event": "error", "message": f"WebSocket connect failed: {exc}"})
            return

        threading.Thread(target=self._playback_worker, daemon=True).start()
        threading.Thread(target=self._ws_read_loop, daemon=True).start()
        threading.Thread(target=self._mic_loop, daemon=True).start()
        threading.Thread(target=self._screen_loop, daemon=True).start()

    def stop_voice(self) -> None:
        self.voice_active = False
        self.screen_sharing = False
        if self.ws:
            self.ws.close()
            self.ws = None
        if self.rec_proc:
            try:
                self.rec_proc.terminate()
                self.rec_proc.wait(timeout=0.6)
            except Exception:
                try:
                    self.rec_proc.kill()
                except Exception:
                    pass
            self.rec_proc = None
        self._stop_playback()
        self._cleanup_aec()
        emit({
            "event": "voice_state",
            "connected": False,
            "connecting": False,
            "listening": False,
            "speaking": False,
            "statusText": "Talk to Apsara",
        })
        emit({"event": "audio_level", "speaking": False, "level": 0.0})

    def _ws_read_loop(self) -> None:
        try:
            while self.voice_active and self.ws:
                raw = self.ws.recv_message()
                if raw is None:
                    break
                msg = json.loads(raw)
                mtype = msg.get("type")

                if mtype == "status":
                    st = msg.get("status")
                    if st == "connected":
                        emit({"event": "voice_state", "connected": True, "connecting": False, "listening": True, "statusText": "Listening..."})
                    elif st in ("failover", "reconnecting"):
                        emit({"event": "activity", "role": "system", "badge": "LIVE", "text": msg.get("message", st)})
                    elif st == "disconnected":
                        break

                elif mtype == "live_ready":
                    cfg = msg.get("config") or {}
                    if "proactiveVideo" in cfg:
                        self.proactive_video = bool(cfg.get("proactiveVideo"))
                    emit({"event": "live_ready", "model": msg.get("model"), "config": cfg})

                elif mtype == "live_config":
                    cfg = msg.get("config") or {}
                    if "proactiveVideo" in cfg:
                        self.proactive_video = bool(cfg.get("proactiveVideo"))
                    emit({"event": "live_config", "config": cfg, "models": msg.get("models"), "voices": msg.get("voices")})

                elif mtype == "gemini_message":
                    data = msg.get("data") or {}
                    sc = data.get("serverContent") or {}
                    if sc.get("interrupted"):
                        self.suppress_audio_until = 0.0
                        self._stop_playback()
                        emit({"event": "interrupted"})
                        emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})
                    if sc.get("turnComplete"):
                        self.suppress_audio_until = 0.0
                        emit({"event": "turn_complete"})
                    b64 = data.get("data")
                    if b64:
                        try:
                            pcm = base64.b64decode(b64)
                            self._write_playback_audio(pcm)
                        except Exception:
                            pass

                elif mtype == "interrupted":
                    self.suppress_audio_until = 0.0
                    self._stop_playback()
                    emit({"event": "interrupted"})
                    emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})

                elif mtype == "turn_complete":
                    self.suppress_audio_until = 0.0
                    emit({"event": "turn_complete"})
                    with self.play_lock:
                        draining = bool(self.play_queue)
                    if not draining and time.monotonic() > self.speaking_until:
                        emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})

                elif mtype == "transcript":
                    if msg.get("role") == "user":
                        self.suppress_audio_until = 0.0
                    emit({"event": "activity", "role": msg.get("role", "assistant"), "badge": "YOU" if msg.get("role") == "user" else "APSARA", "text": msg.get("text", "")})

                elif mtype == "thought":
                    emit({"event": "activity", "role": "thought", "badge": "THINK", "text": msg.get("text", "")})

                elif mtype == "interaction_status":
                    emit({"event": "interaction_status", "status": msg.get("status")})

                elif mtype in ("agent_started", "agent_update"):
                    emit({"event": "agent_update", "agent": msg.get("agent")})

                elif mtype == "omarchy_theme":
                    emit({"event": "omarchy_theme", "theme": msg.get("theme")})

                elif mtype == "tool_call":
                    emit({"event": "activity", "role": "tool", "badge": "TOOL", "text": f"Running {msg.get('name')}"})

                elif mtype == "trigger_screen_share":
                    res = (msg.get("data") or {}).get("resolution")
                    if res:
                        self.screen_resolution = res
                    self.screen_sharing = True
                    emit({"event": "screen_share_state", "active": True})

                elif mtype == "trigger_stop_screen_share":
                    self.screen_sharing = False
                    emit({"event": "screen_share_state", "active": False})

                elif mtype == "error":
                    emit({"event": "error", "message": msg.get("error") or msg.get("message") or "Live error"})
        except Exception as exc:
            if self.voice_active:
                emit({"event": "error", "message": str(exc)})
        finally:
            if self.voice_active:
                self.stop_voice()

    def _mic_loop(self) -> None:
        if not shutil.which("parecord"):
            emit({"event": "error", "message": "parecord not found; install pipewire-pulse"})
            return

        source_name = self._ensure_aec_source()
        cmd = [
            "parecord",
            "--format=s16le",
            "--rate=16000",
            "--channels=1",
            "--raw",
            "--latency-msec=32",
        ]
        if source_name:
            cmd.extend(["--device", source_name])

        try:
            self.rec_proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            chunk_bytes = 1024  # 32ms @ 16kHz 16-bit mono for fast barge-in
            speech_streak = 0
            noise_floor = 0.0025
            agc_gain = 2.6
            low_echo_mode = self.direct_headphone_mode or bool(source_name)
            while self.voice_active and self.rec_proc and self.rec_proc.stdout:
                data = self.rec_proc.stdout.read(chunk_bytes)
                if not data:
                    break
                if self.muted:
                    speech_streak = 0
                    continue

                raw_rms = pcm16_raw_rms(data)
                now = time.monotonic()
                is_speaking_now = (now < self.speaking_until) or self.is_playing_audio

                if not is_speaking_now and raw_rms < max(0.025, noise_floor * 2.5):
                    noise_floor = noise_floor * 0.94 + raw_rms * 0.06

                # Smooth digital gain normalization so quiet -31 dB hardware mics transmit clear speech
                base_gain = 2.8 if noise_floor < 0.005 else 1.5
                if raw_rms > max(0.007, noise_floor * 2.4):
                    desired_gain = min(5.0, max(1.0, 0.14 / max(raw_rms, 0.007)))
                    agc_gain += (desired_gain - agc_gain) * 0.28
                else:
                    agc_gain += (base_gain - agc_gain) * 0.06
                boosted = pcm16_apply_gain(data, agc_gain)
                lvl = pcm16_rms_level(boosted)

                # Adaptive local barge-in threshold
                barge_rms = max(0.015, min(0.08, noise_floor * 4.0)) if low_echo_mode else max(0.11, noise_floor * 6.0)
                req_streak = 2 if low_echo_mode else 3
                if is_speaking_now and raw_rms >= barge_rms:
                    speech_streak += 1
                    if speech_streak >= req_streak:
                        speech_streak = 0
                        self.suppress_audio_until = now + 2.5
                        self._stop_playback()
                        emit({
                            "event": "voice_state",
                            "connected": True,
                            "listening": True,
                            "speaking": False,
                            "statusText": "Listening...",
                        })
                        if self.ws and not self.ws.closed:
                            self.ws.send_json({"type": "interrupt"})
                else:
                    speech_streak = 0

                if self.ws and not self.ws.closed:
                    b64 = base64.b64encode(boosted).decode("ascii")
                    self.ws.send_json({"type": "audio", "data": b64})
                if now > self.speaking_until and now - self.last_mic_emit > 0.06:
                    self.last_mic_emit = now
                    emit({"event": "audio_level", "speaking": False, "level": lvl})
        except Exception:
            pass

    def _screen_loop(self) -> None:
        """Stream active monitor continuously at 1 FPS so Gemini 4 Live Proactive Video evaluates screen changes natively."""
        if not shutil.which("grim"):
            return
        while self.voice_active:
            if self.screen_sharing and self.ws and not self.ws.closed:
                try:
                    cmd = ["grim", "-t", "jpeg", "-q", "72"]
                    try:
                        mon_raw = subprocess.check_output(["hyprctl", "monitors", "-j"], text=True, timeout=0.6)
                        mons = json.loads(mon_raw)
                        focused = next((m for m in mons if m.get("focused")), None)
                        if focused and focused.get("name"):
                            cmd.extend(["-o", focused["name"]])
                    except Exception:
                        pass
                    cmd.append("-")
                    img = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=2.0)
                    if img and self.ws and not self.ws.closed:
                        self.ws.send_json({
                            "type": "video",
                            "data": base64.b64encode(img).decode("ascii"),
                            "mimeType": "image/jpeg",
                        })
                except Exception:
                    pass
                time.sleep(1.0)
            else:
                time.sleep(0.35)

    def refresh_snapshot(self) -> None:
        health = http_json("GET", "/health")
        live = http_json("GET", "/api/live/config")
        agents = http_json("GET", "/api/agents")
        tools = http_json("GET", "/api/tools")
        emit({
            "event": "snapshot",
            "backendOnline": health.get("status") == "ok",
            "health": health,
            "live": live if live.get("success") else None,
            "agents": agents.get("agents", []) if agents.get("success") else [],
            "tools": tools.get("tools", []) if tools.get("success") else [],
        })

    def handle_command(self, msg: dict) -> None:
        cmd = msg.get("cmd")
        if cmd == "start_voice":
            self.start_voice()
        elif cmd == "stop_voice":
            self.stop_voice()
        elif cmd == "set_muted":
            self.muted = bool(msg.get("muted"))
            emit({"event": "muted_state", "muted": self.muted})
        elif cmd == "toggle_screen":
            self.screen_sharing = bool(msg.get("enabled", not self.screen_sharing))
            emit({"event": "screen_share_state", "active": self.screen_sharing})
        elif cmd == "send_text":
            text = str(msg.get("text") or "").strip()
            if not text:
                return
            emit({"event": "activity", "role": "user", "badge": "YOU", "text": text})
            if self.ws and not self.ws.closed:
                self.ws.send_json({"type": "text", "text": text})
            else:
                def _ask():
                    emit({"event": "interaction_status", "status": "THINKING"})
                    res = http_json("POST", "/api/ask", {
                        "model": msg.get("model") or "gemini-4-hydrogen",
                        "prompt": text,
                    }, timeout=60.0)
                    emit({"event": "interaction_status", "status": "IDLE"})
                    if res.get("success") and res.get("outputText"):
                        emit({"event": "activity", "role": "assistant", "badge": res.get("model", "G4"), "text": res["outputText"]})
                    else:
                        emit({"event": "error", "message": res.get("error", "Ask failed")})
                threading.Thread(target=_ask, daemon=True).start()
        elif cmd == "ptt_start":
            if self.ws and not self.ws.closed:
                self.ws.send_json({"type": "activity_start"})
        elif cmd == "ptt_end":
            if self.ws and not self.ws.closed:
                self.ws.send_json({"type": "activity_end"})
        elif cmd == "set_live_config":
            patch = msg.get("config") or {}
            res = http_json("POST", "/api/live/config", patch)
            if self.ws and not self.ws.closed:
                self.ws.send_json({"type": "set_live_config", "config": patch, "reconnect": msg.get("reconnect", True)})
            emit({"event": "live_config", "config": res.get("config")})
        elif cmd == "run_agent":
            def _launch():
                res = http_json("POST", "/api/agents", {
                    "model": msg.get("model") or "gemini-4-hydrogen",
                    "prompt": msg.get("prompt") or "",
                    "source": "omarchy-qml",
                })
                if res.get("success") and res.get("agent"):
                    emit({"event": "agent_update", "agent": res["agent"]})
                elif res.get("error"):
                    emit({"event": "error", "message": res["error"]})
            threading.Thread(target=_launch, daemon=True).start()
        elif cmd == "cancel_agent":
            tid = msg.get("taskId")
            if tid:
                res = http_json("POST", f"/api/agents/{urllib.parse.quote(str(tid))}/cancel", {})
                if res.get("success") and res.get("agent"):
                    emit({"event": "agent_update", "agent": res["agent"]})
        elif cmd == "update_tool":
            res = http_json("POST", "/api/tools/update", {"tools": msg.get("tools") or {}})
            if res.get("success"):
                emit({"event": "tools_updated", "tools": res.get("tools", [])})
        elif cmd == "refresh_state":
            threading.Thread(target=self.refresh_snapshot, daemon=True).start()

    def run(self) -> None:
        threading.Thread(target=self.refresh_snapshot, daemon=True).start()
        # Periodic light poll for background agent status updates even when voice isn't open
        def _poll():
            while self.running:
                time.sleep(3.0)
                if not self.voice_active:
                    agents = http_json("GET", "/api/agents", timeout=2.0)
                    if agents.get("success"):
                        emit({"event": "agents_snapshot", "agents": agents.get("agents", [])})
        threading.Thread(target=_poll, daemon=True).start()

        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                    self.handle_command(msg)
                except Exception as exc:
                    emit({"event": "error", "message": f"Bad daemon command: {exc}"})
        finally:
            self.running = False
            self.stop_voice()


# ==================== Headless JSON CLI (`api`) ====================

def run_api_cli(args: list[str]) -> int:
    sub = args[0] if args else "tools"
    rest = args[1:]

    if sub == "tools":
        tools_res = http_json("GET", "/api/tools")
        print(json.dumps({
            "ok": True,
            "service": "apsara.widget",
            "commands": [
                "api status",
                "api ask <prompt> [model]",
                "api agent start <prompt> [model]",
                "api agent list",
                "api agent get <taskId>",
                "api agent cancel <taskId>",
                "api live get",
                "api live set <jsonPatch>",
                "api omarchy theme",
                "api omarchy status",
            ],
            "backend": tools_res,
        }, indent=2))
        return 0

    if sub == "status":
        health = http_json("GET", "/health")
        print(json.dumps({"ok": health.get("status") == "ok", **health}, indent=2))
        return 0 if health.get("status") == "ok" else 1

    if sub == "ask":
        if not rest:
            print(json.dumps({"ok": False, "error": "Usage: api ask <prompt> [model]"}))
            return 1
        prompt = rest[0]
        model = rest[1] if len(rest) > 1 else "gemini-4-hydrogen"
        res = http_json("POST", "/api/ask", {"model": model, "prompt": prompt}, timeout=120.0)
        print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
        return 0 if res.get("success") else 1

    if sub == "agent":
        act = rest[0] if rest else "list"
        if act == "list":
            res = http_json("GET", "/api/agents")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0
        if act == "start":
            if len(rest) < 2:
                print(json.dumps({"ok": False, "error": "Usage: api agent start <prompt> [model]"}))
                return 1
            model = rest[2] if len(rest) > 2 else "gemini-4-hydrogen"
            res = http_json("POST", "/api/agents", {"model": model, "prompt": rest[1], "source": "cli"})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "get" and len(rest) > 1:
            res = http_json("GET", f"/api/agents/{urllib.parse.quote(rest[1])}")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "cancel" and len(rest) > 1:
            res = http_json("POST", f"/api/agents/{urllib.parse.quote(rest[1])}/cancel", {})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1

    if sub == "live":
        act = rest[0] if rest else "get"
        if act == "get":
            res = http_json("GET", "/api/live/config")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0
        if act == "set" and len(rest) > 1:
            patch = json.loads(rest[1])
            res = http_json("POST", "/api/live/config", patch)
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1

    if sub == "omarchy":
        act = rest[0] if rest else "status"
        res = http_json("GET", f"/api/omarchy/{urllib.parse.quote(act)}")
        print(json.dumps({"ok": bool(res.get("success", True)), **res}, indent=2))
        return 0

    print(json.dumps({"ok": False, "error": f"Unknown api subcommand: {sub}"}))
    return 1


def main() -> int:
    args = sys.argv[1:]
    if not args or args[0] == "daemon":
        ApsaraDaemon().run()
        return 0
    if args[0] == "api":
        return run_api_cli(args[1:])
    print(f"Unknown command: {args[0]}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
