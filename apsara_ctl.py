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

_http_tls = threading.local()


def _get_http_conn() -> http.client.HTTPConnection:
    conn = getattr(_http_tls, "conn", None)
    if conn is None:
        conn = http.client.HTTPConnection(BACKEND_HOST, BACKEND_PORT, timeout=8.0)
        _http_tls.conn = conn
    return conn


def _reset_http_conn() -> None:
    conn = getattr(_http_tls, "conn", None)
    _http_tls.conn = None
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def http_json(method: str, path: str, payload: dict | None = None, timeout: float = 8.0) -> dict:
    headers = {"Accept": "application/json", "Connection": "keep-alive"}
    body = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode("utf-8")

    last_exc: Exception | None = None
    for attempt in range(2):
        conn = _get_http_conn()
        conn.timeout = timeout
        if conn.sock is not None:
            try:
                conn.sock.settimeout(timeout)
            except Exception:
                pass
        try:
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
        except (http.client.HTTPException, OSError) as exc:
            last_exc = exc
            _reset_http_conn()
            if attempt == 0:
                continue
        except Exception as exc:
            last_exc = exc
            _reset_http_conn()
            break
    return {"success": False, "ok": False, "error": str(last_exc or "HTTP request failed")}


# ==================== Minimal RFC 6455 WebSocket Client ====================

def _xor_mask(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    if not n:
        return b""
    repeats, rem = divmod(n, 4)
    full_mask = mask * repeats + mask[:rem]
    return (int.from_bytes(data, "little") ^ int.from_bytes(full_mask, "little")).to_bytes(n, "little")


class SimpleWebSocket:
    def __init__(self, host: str, port: int, path: str = "/", timeout: float = 6.0):
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(5.0)
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        self._lock = threading.Lock()
        self.closed = False
        self._handshake(host, port, path)
        # Keep finite socket timeout so recv/send wake up cleanly on close without risking stalls
        self.sock.settimeout(5.0)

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
            if self.closed:
                raise EOFError("WebSocket closed")
            try:
                chunk = self.sock.recv(n - len(chunks))
            except TimeoutError:
                continue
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
                payload = _xor_mask(payload, mask_key)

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
            masked = _xor_mask(data, mask)
            self.sock.sendall(bytes(header) + masked)

    def send_json(self, obj: dict) -> None:
        self._send_frame(0x1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        acquired = self._lock.acquire(timeout=0.08)
        try:
            if acquired:
                try:
                    self.sock.settimeout(0.15)
                    self.sock.sendall(struct.pack("!BB4s", 0x88, 0x80, os.urandom(4)))
                except Exception:
                    pass
        finally:
            if acquired:
                self._lock.release()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


# ==================== Audio & Wayland Vision Daemon ====================

VOICE_ACTIVE_FLAG = "/tmp/apsara-voice-active"
DUCK_STATE_PATH = "/tmp/apsara-duck-state.json"


def pcm16_rms_level(pcm_bytes: bytes) -> float:
    """Normalized visual RMS level (0..1) for the widget speaking/listening ring."""
    count = len(pcm_bytes) // 2
    if count == 0:
        return 0.0
    samples = memoryview(pcm_bytes)[: count * 2].cast("h")
    rms = math.sqrt(sum(s * s for s in samples) / count) / 32768.0
    return round(min(1.0, rms * 3.8), 3)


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
        self.ui_open = False
        self.muted = False
        self.screen_sharing = False
        self.screen_resolution = "1920x1080"
        self.proactive_video = True
        self.ws: SimpleWebSocket | None = None
        self.rec_proc: subprocess.Popen | None = None
        self.play_proc: subprocess.Popen | None = None
        self.state_lock = threading.Lock()
        self.aec_lock = threading.Lock()
        self.duck_lock = threading.Lock()
        self.play_lock = threading.Lock()
        self.play_queue: deque[tuple[int, bytes]] = deque(maxlen=400)
        self.play_event = threading.Event()
        self.poll_wake = threading.Event()
        self.play_gen = 0
        self.is_playing_audio = False
        self.aec_module_id: str | None = None
        self.aec_source_name: str | None = None
        self.duck_enabled: bool = True
        self.duck_pct: int = 20
        self._ducked_streams: dict[int, list[int]] = {}
        self.last_mic_emit = 0.0
        self.last_spk_emit = 0.0
        self.speaking_until = 0.0
        self.session_seq = 0
        self.mic_gen = 0
        self.use_speaker_gate = False
        self.bye_turn_done = threading.Event()
        self.aec_ready = threading.Event()
        self.pending_wake_greeting = False
        self.interaction_in_progress = False
        self._cu_sig: tuple = ()
        self._wake_sig: tuple = ()
        self._audio_sig: tuple = ()
        self.active_voice_source: str = ""
        self.active_voice_sink: str = ""
        self._mon_cache_ts = 0.0
        self._mon_cache_name: str | None = None
        self._mon_cache_scale: str | None = None
        if os.path.exists(DUCK_STATE_PATH) and not os.path.exists(VOICE_ACTIVE_FLAG):
            self._spawn(self._restore_orphaned_duck)

    @staticmethod
    def _cu_signature(cu: dict | None) -> tuple:
        if not isinstance(cu, dict):
            return ()
        steps = cu.get("steps") or []
        last = steps[-1] if steps else {}
        gate = cu.get("pendingGate") or {}
        return (
            cu.get("taskId") or "",
            cu.get("status") or "idle",
            cu.get("currentNode") or "idle",
            bool(cu.get("takeControl")),
            int(cu.get("jevCount") or 0),
            len(steps),
            last.get("status") if isinstance(last, dict) else "",
            gate.get("gateId") if isinstance(gate, dict) else "",
            bool(cu.get("previewBase64")),
        )

    def _spawn(self, target, *args) -> None:
        threading.Thread(target=target, args=args, daemon=True).start()

    def _set_voice_active_flag(self, active: bool) -> None:
        try:
            if active:
                tmp = VOICE_ACTIVE_FLAG + ".tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump({"pid": os.getpid(), "startedAt": time.time()}, fh)
                os.replace(tmp, VOICE_ACTIVE_FLAG)
            elif os.path.exists(VOICE_ACTIVE_FLAG):
                os.unlink(VOICE_ACTIVE_FLAG)
        except Exception:
            pass

    def _default_pulse_node(self, kind: str) -> str:
        try:
            return subprocess.check_output(
                ["pactl", f"get-default-{kind}"], text=True, stderr=subprocess.DEVNULL, timeout=1.0
            ).strip()
        except Exception:
            return ""

    def _pactl_json(self, args: list[str], timeout: float = 1.0):
        if not shutil.which("pactl"):
            return None
        try:
            out = subprocess.check_output(
                ["pactl", "--format=json", *args],
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
            )
            return json.loads(out)
        except Exception:
            return None

    def _query_audio_state(self) -> dict:
        info = self._pactl_json(["info"]) or {}
        def_src = str(info.get("default_source_name") or "").strip()
        def_sink = str(info.get("default_sink_name") or "").strip()
        if "apsara_aec" in def_src and self.active_voice_source:
            def_src = self.active_voice_source
        if "apsara_aec" in def_sink and self.active_voice_sink:
            def_sink = self.active_voice_sink

        raw_sources = self._pactl_json(["list", "sources"]) or []
        raw_sinks = self._pactl_json(["list", "sinks"]) or []

        def _node_available(node: dict, active_name: str) -> bool:
            if node.get("name") == active_name:
                return True
            ports = node.get("ports") or []
            if not ports:
                return True
            return any(str(p.get("availability") or "") != "not available" for p in ports if isinstance(p, dict))

        def _friendly_source_label(name: str, desc: str) -> str | None:
            nl = name.lower()
            dl = desc.lower()
            if "logitech" in nl or "logitech" in dl:
                return "Logitech Camera"
            if "mic1" in nl or "digital microphone" in dl:
                return "Laptop Mic"
            if name == def_src:
                return desc
            return None

        def _friendly_sink_label(name: str, desc: str) -> str | None:
            nl = name.lower()
            dl = desc.lower()
            if nl.startswith("bluez_output") or dl == "w3":
                return "W3 Speaker" if "w3" in dl else f"{desc} (BT)"
            if "speaker__sink" in nl or dl.endswith(" speaker"):
                return "Laptop Speaker"
            if "hdmi-stereo" in nl or "ga106" in dl:
                return "Monitor Speaker (HDMI)"
            if name == def_sink:
                return desc
            return None

        sources: list[dict] = []
        src_labels: dict[str, str] = {}
        for s in raw_sources:
            if not isinstance(s, dict):
                continue
            name = str(s.get("name") or "")
            if not name:
                continue
            desc = str(s.get("description") or name)
            friendly = _friendly_source_label(name, desc)
            src_labels[name] = friendly or desc
            if name.endswith(".monitor") or "apsara_aec" in name or not _node_available(s, def_src) or not friendly:
                continue
            sources.append({
                "name": name,
                "label": friendly,
                "active": name == def_src,
            })

        sinks: list[dict] = []
        sink_labels: dict[str, str] = {}
        for s in raw_sinks:
            if not isinstance(s, dict):
                continue
            name = str(s.get("name") or "")
            if not name:
                continue
            desc = str(s.get("description") or name)
            friendly = _friendly_sink_label(name, desc)
            sink_labels[name] = friendly or desc
            if "apsara_aec" in name or not _node_available(s, def_sink) or not friendly:
                continue
            sinks.append({
                "name": name,
                "label": friendly,
                "active": name == def_sink,
            })

        def_src_label = src_labels.get(def_src) or (sources[0]["label"] if sources else (def_src or "Default Mic"))
        def_sink_label = sink_labels.get(def_sink) or (sinks[0]["label"] if sinks else (def_sink or "Default Speaker"))

        active_src = self.active_voice_source or def_src
        if active_src == "ngrok_remote_mic":
            voice_mic_label = "Phone Remote Mic (ngrok)"
        elif self.aec_module_id and self.voice_active:
            voice_mic_label = f"{src_labels.get(active_src) or def_src_label} (WebRTC AEC)"
        elif self.use_speaker_gate and self.voice_active:
            voice_mic_label = f"{src_labels.get(active_src) or def_src_label} (BT Gate)"
        else:
            voice_mic_label = src_labels.get(active_src) or def_src_label

        return {
            "defaultSource": def_src,
            "defaultSourceLabel": def_src_label,
            "defaultSink": def_sink,
            "defaultSinkLabel": def_sink_label,
            "voiceMicLabel": voice_mic_label,
            "aecActive": bool(self.aec_module_id and self.voice_active),
            "duckingEnabled": self.duck_enabled,
            "duckVolumePct": self.duck_pct,
            "duckedCount": len(self._ducked_streams),
            "sources": sources,
            "sinks": sinks,
        }

    @staticmethod
    def _audio_signature(aud: dict | None) -> tuple:
        if not isinstance(aud, dict):
            return ()
        return (
            aud.get("defaultSource") or "",
            aud.get("defaultSink") or "",
            aud.get("voiceMicLabel") or "",
            bool(aud.get("aecActive")),
            bool(aud.get("duckingEnabled")),
            int(aud.get("duckVolumePct") or 20),
            int(aud.get("duckedCount") or 0),
            tuple((s.get("name"), bool(s.get("active"))) for s in (aud.get("sources") or [])),
            tuple((s.get("name"), bool(s.get("active"))) for s in (aud.get("sinks") or [])),
        )

    def _is_own_or_internal_sink_input(self, si: dict) -> bool:
        if self.aec_module_id and str(si.get("owner_module") or "") == str(self.aec_module_id):
            return True
        props = si.get("properties") or {}
        proc = self.play_proc
        if proc and str(props.get("application.process.id") or "") == str(proc.pid):
            return True
        media_name = str(props.get("media.name") or "").lower()
        app_name = str(props.get("application.name") or "").lower()
        node_name = str(props.get("node.name") or "").lower()
        if any(tok in s for s in (media_name, app_name, node_name) for tok in ("apsara", "echo-cancel")):
            return True
        if app_name in ("paplay", "pw-play", "aplay") and any(
            w in media_name for w in ("toast.wav", "play.wav", "chime_play.wav")
        ):
            return True
        return False

    def _save_duck_state_locked(self) -> None:
        try:
            if self._ducked_streams:
                tmp = DUCK_STATE_PATH + ".tmp"
                with open(tmp, "w", encoding="utf-8") as fh:
                    json.dump({str(k): v for k, v in self._ducked_streams.items()}, fh)
                os.replace(tmp, DUCK_STATE_PATH)
            elif os.path.exists(DUCK_STATE_PATH):
                os.unlink(DUCK_STATE_PATH)
        except Exception:
            pass

    def _restore_orphaned_duck(self) -> None:
        try:
            with open(DUCK_STATE_PATH, "r", encoding="utf-8") as fh:
                saved = json.load(fh)
        except Exception:
            saved = None
        if isinstance(saved, dict) and shutil.which("pactl"):
            for k, vols in saved.items():
                if not str(k).isdigit() or not isinstance(vols, list) or not vols:
                    continue
                try:
                    subprocess.run(
                        ["pactl", "set-sink-input-volume", str(k), *[str(int(v)) for v in vols]],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=1.0,
                    )
                except Exception:
                    pass
        try:
            if os.path.exists(DUCK_STATE_PATH):
                os.unlink(DUCK_STATE_PATH)
        except Exception:
            pass

    def _apply_ducking(self) -> None:
        if not self.duck_enabled or not self.voice_active or not shutil.which("pactl"):
            return
        with self.duck_lock:
            if not self.duck_enabled or not self.voice_active:
                return
            sink_inputs = self._pactl_json(["list", "sink-inputs"]) or []
            target_cap = max(3277, min(58982, int(round(65536 * (self.duck_pct / 100.0)))))
            live_ids: set[int] = set()
            changed = False

            for si in sink_inputs:
                if not isinstance(si, dict):
                    continue
                idx = si.get("index")
                if not isinstance(idx, int):
                    continue
                live_ids.add(idx)
                if self._is_own_or_internal_sink_input(si):
                    continue
                vol_map = si.get("volume") or {}
                if not isinstance(vol_map, dict) or not vol_map:
                    continue
                cur_vols = [
                    int(v["value"])
                    for v in vol_map.values()
                    if isinstance(v, dict) and isinstance(v.get("value"), (int, float))
                ]
                if not cur_vols:
                    continue

                orig_vols = self._ducked_streams.get(idx)
                if orig_vols is None:
                    if max(cur_vols) <= target_cap:
                        continue
                    orig_vols = list(cur_vols)
                    self._ducked_streams[idx] = orig_vols
                    changed = True

                desired = [min(v, target_cap) for v in orig_vols]
                if cur_vols != desired:
                    try:
                        subprocess.run(
                            ["pactl", "set-sink-input-volume", str(idx), *[str(v) for v in desired]],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=1.0,
                        )
                    except Exception:
                        pass

            stale = [k for k in self._ducked_streams if k not in live_ids]
            for k in stale:
                self._ducked_streams.pop(k, None)
                changed = True

            if changed or self._ducked_streams:
                self._save_duck_state_locked()

    def _restore_ducked_streams(self) -> None:
        with self.duck_lock:
            items = list(self._ducked_streams.items())
            self._ducked_streams.clear()
            self._save_duck_state_locked()
        if not items or not shutil.which("pactl"):
            return
        for idx, orig_vols in items:
            if not orig_vols:
                continue
            try:
                subprocess.run(
                    ["pactl", "set-sink-input-volume", str(idx), *[str(int(v)) for v in orig_vols]],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=1.0,
                )
            except Exception:
                pass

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
        def_src = self._default_pulse_node("source")
        def_sink = self._default_pulse_node("sink")
        if def_src and "apsara_aec" not in def_src:
            self.active_voice_source = def_src
        if def_sink and "apsara_aec" not in def_sink:
            self.active_voice_sink = def_sink
        # Remote phone/browser virtual mic already applies hardware WebRTC AEC/NS on the sender device.
        # Bluetooth (bluez_) links add 150-250ms A2DP/HSP latency and destroy/recreate sinks on profile switch,
        # so skip module-echo-cancel and use clean half-duplex speaker-gating instead.
        is_bt = ("bluez_" in def_sink) or ("bluez_" in def_src)
        self.use_speaker_gate = is_bt
        if def_src == "ngrok_remote_mic" or is_bt:
            self.aec_module_id = None
            self.aec_source_name = None
            return None
        if self.aec_source_name and self.aec_module_id:
            return self.aec_source_name
        try:
            cmd = [
                "pactl",
                "load-module",
                "module-echo-cancel",
                "aec_method=webrtc",
                "source_name=apsara_aec_mic",
                "sink_name=apsara_aec_spk",
                'aec_args="webrtc.gain_control=1 webrtc.noise_suppression=1 webrtc.high_pass_filter=1 webrtc.extended_filter=1 analog_gain_control=0 digital_gain_control=1"',
            ]
            if def_src and "apsara_aec" not in def_src and not def_src.endswith(".monitor"):
                cmd.append(f"source_master={def_src}")
            if def_sink and "apsara_aec" not in def_sink:
                cmd.append(f"sink_master={def_sink}")
            mod_out = subprocess.check_output(
                cmd,
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=2.5,
            ).strip()
            if mod_out.isdigit():
                self.aec_module_id = mod_out
                self.aec_source_name = "apsara_aec_mic"
                try:
                    subprocess.run(["pactl", "set-sink-mute", "apsara_aec_spk", "0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                    subprocess.run(["pactl", "set-sink-volume", "apsara_aec_spk", "65536"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                    if def_sink and "apsara_aec" not in def_sink:
                        subprocess.run(["pactl", "set-sink-mute", def_sink, "0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                    # Clear any persisted module-stream-restore ducking on echo-cancel-playback
                    for si in (self._pactl_json(["list", "sink-inputs"]) or []):
                        if not isinstance(si, dict):
                            continue
                        idx = si.get("index")
                        if not isinstance(idx, int):
                            continue
                        nname = str((si.get("properties") or {}).get("node.name") or "").lower()
                        if str(si.get("owner_module") or "") == str(self.aec_module_id) or "echo-cancel" in nname:
                            subprocess.run(["pactl", "set-sink-input-mute", str(idx), "0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                            subprocess.run(["pactl", "set-sink-input-volume", str(idx), "65536"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                except Exception:
                    pass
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

    def _ensure_paplay_full_volume(self, pid: int) -> None:
        if not shutil.which("pactl"):
            return
        time.sleep(0.08)
        if not self.voice_active:
            return
        for si in (self._pactl_json(["list", "sink-inputs"]) or []):
            if not isinstance(si, dict):
                continue
            props = si.get("properties") or {}
            if str(props.get("application.process.id") or "") == str(pid):
                idx = si.get("index")
                if isinstance(idx, int):
                    subprocess.run(["pactl", "set-sink-input-mute", str(idx), "0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                    subprocess.run(["pactl", "set-sink-input-volume", str(idx), "65536"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                break

    def _start_playback(self) -> subprocess.Popen | None:
        if shutil.which("paplay"):
            cmd = [
                "paplay",
                "--format=s16le",
                "--rate=24000",
                "--channels=1",
                "--raw",
                "--latency-msec=75",
                "--volume=65536",
                "--property=media.name=Apsara Voice",
            ]
            if self.aec_module_id:
                cmd.extend(["--device=apsara_aec_spk"])
            elif self.active_voice_sink and "apsara_aec" not in self.active_voice_sink:
                cmd.extend([f"--device={self.active_voice_sink}"])
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self._spawn(self._ensure_paplay_full_volume, proc.pid)
            return proc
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

    def _playback_worker(self, seq: int) -> None:
        self.aec_ready.wait(timeout=0.65)
        next_frame_ts = 0.0
        active_gen = -1
        was_speaking = False
        while self.voice_active and self.session_seq == seq:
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
                    if self.voice_active and self.session_seq == seq:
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
            if ahead > 0.14:
                end_sleep = now + (ahead - 0.10)
                while self.voice_active and self.session_seq == seq and self.play_gen == gen and time.monotonic() < end_sleep:
                    time.sleep(0.012)
                if not self.voice_active or self.session_seq != seq or self.play_gen != gen:
                    continue

            proc = None
            with self.play_lock:
                if not self.voice_active or self.session_seq != seq or self.play_gen != gen:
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
            lvl = pcm16_rms_level(frame)
            if lvl >= 0.015:
                was_speaking = True
                self.speaking_until = max(self.speaking_until, now + 0.25)
                if now - self.last_spk_emit > 0.045:
                    self.last_spk_emit = now
                    emit({"event": "audio_level", "speaking": True, "level": lvl})
            elif was_speaking and now > self.speaking_until + 0.12:
                was_speaking = False
                emit({"event": "audio_level", "speaking": False, "level": 0.0})
                if self.voice_active and self.session_seq == seq:
                    emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})

    def start_voice(self, wake_greeting: bool = False) -> None:
        with self.state_lock:
            if self.voice_active:
                return
            self.voice_active = True
            self.session_seq += 1
            seq = self.session_seq
            self.bye_turn_done.clear()
            self.aec_ready.clear()
            self.pending_wake_greeting = bool(wake_greeting)
        self._set_voice_active_flag(True)
        emit({"event": "voice_state", "connected": False, "connecting": True, "statusText": "Connecting..."})
        self._spawn(self._connect_voice_worker, seq)

    def _connect_voice_worker(self, seq: int) -> None:
        health = http_json("GET", "/health", timeout=3.0)
        if self.session_seq != seq or not self.voice_active:
            return
        if health.get("status") != "ok":
            with self.state_lock:
                if self.session_seq != seq:
                    return
                self.voice_active = False
            self._set_voice_active_flag(False)
            emit({"event": "voice_state", "connected": False, "connecting": False, "statusText": "Talk to Apsara"})
            emit({"event": "error", "message": "Backend offline on port 3000. Run apsara-widget backend-start"})
            return

        try:
            ws = SimpleWebSocket(BACKEND_HOST, BACKEND_PORT, "/", timeout=5.0)
        except Exception as exc:
            with self.state_lock:
                if self.session_seq != seq:
                    return
                self.voice_active = False
            self._set_voice_active_flag(False)
            emit({"event": "voice_state", "connected": False, "connecting": False, "statusText": "Backend Error"})
            emit({"event": "error", "message": f"WebSocket connect failed: {exc}"})
            return

        with self.state_lock:
            if self.session_seq != seq or not self.voice_active:
                ws.close()
                return
            self.ws = ws

        self._spawn(self._playback_worker, seq)
        self._spawn(self._ws_read_loop, seq, ws)
        self._spawn(self._mic_loop, seq, ws)
        self._spawn(self._screen_loop, seq, ws)
        if self.duck_enabled:
            self._apply_ducking()
            if self.ui_open:
                aud = self._query_audio_state()
                self._audio_sig = self._audio_signature(aud)
                emit({"event": "audio_state", "audio": aud})
        self.poll_wake.set()

    def stop_voice(self, sync: bool = False) -> None:
        with self.state_lock:
            was_active = self.voice_active or self.ws is not None or self.rec_proc is not None or self.play_proc is not None
            self.voice_active = False
            self.session_seq += 1
            self.screen_sharing = False
            self.pending_wake_greeting = False
            self.interaction_in_progress = False
            ws = self.ws
            self.ws = None
            rec = self.rec_proc
            self.rec_proc = None

        self._set_voice_active_flag(False)
        self.active_voice_source = ""
        self.active_voice_sink = ""
        self.use_speaker_gate = False
        self.mic_gen += 1
        if was_active:
            emit({
                "event": "voice_state",
                "connected": False,
                "connecting": False,
                "listening": False,
                "speaking": False,
                "statusText": "Talk to Apsara",
            })
            emit({"event": "audio_level", "speaking": False, "level": 0.0})
        self.poll_wake.set()

        def _teardown() -> None:
            if ws:
                ws.close()
            if rec:
                try:
                    rec.terminate()
                    rec.wait(timeout=0.5)
                except Exception:
                    try:
                        rec.kill()
                    except Exception:
                        pass
            self._stop_playback()
            with self.aec_lock:
                self._cleanup_aec()
            self._restore_ducked_streams()
            if self.ui_open:
                aud = self._query_audio_state()
                self._audio_sig = self._audio_signature(aud)
                emit({"event": "audio_state", "audio": aud})

        if sync:
            _teardown()
        elif was_active:
            self._spawn(_teardown)

    def _ws_read_loop(self, seq: int, ws: SimpleWebSocket) -> None:
        try:
            while self.voice_active and self.session_seq == seq and not ws.closed:
                raw = ws.recv_message()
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
                    if self.pending_wake_greeting and self.ws and not self.ws.closed:
                        self.pending_wake_greeting = False
                        self.ws.send_json({
                            "type": "text",
                            "isWakeGreeting": True,
                            "text": "[Wake-word activated: the user just called 'Apsara'. Immediately greet them in 2 to 5 casual spoken words like 'Yes boss, what's up?' — keep it crisp and warm.]",
                        })

                elif mtype == "live_config":
                    cfg = msg.get("config") or {}
                    if "proactiveVideo" in cfg:
                        self.proactive_video = bool(cfg.get("proactiveVideo"))
                    if "audioDucking" in cfg:
                        self.duck_enabled = bool(cfg.get("audioDucking"))
                    if "duckVolumePct" in cfg:
                        try:
                            self.duck_pct = max(5, min(90, int(cfg.get("duckVolumePct"))))
                        except Exception:
                            pass
                    if self.voice_active:
                        if self.duck_enabled:
                            self._spawn(self._apply_ducking)
                        else:
                            self._spawn(self._restore_ducked_streams)
                    emit({
                        "event": "live_config",
                        "config": cfg,
                        "models": msg.get("models"),
                        "cuModels": msg.get("cuModels"),
                        "voices": msg.get("voices"),
                    })

                elif mtype == "gemini_message":
                    data = msg.get("data") or {}
                    sc = data.get("serverContent") or {}
                    if sc.get("interrupted"):
                        self._stop_playback()
                        emit({"event": "interrupted"})
                        emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})
                    if sc.get("turnComplete"):
                        self.bye_turn_done.set()
                        emit({"event": "turn_complete"})
                    b64 = data.get("data")
                    if b64:
                        try:
                            pcm = base64.b64decode(b64)
                            self._write_playback_audio(pcm)
                        except Exception:
                            pass

                elif mtype == "interrupted":
                    self._stop_playback()
                    emit({"event": "interrupted"})
                    emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": "Listening..."})

                elif mtype == "turn_complete":
                    self.bye_turn_done.set()
                    emit({"event": "turn_complete"})
                    with self.play_lock:
                        draining = bool(self.play_queue)
                    if not draining and time.monotonic() > self.speaking_until:
                        status_txt = "Thinking..." if getattr(self, "interaction_in_progress", False) else "Listening..."
                        emit({"event": "voice_state", "connected": True, "listening": True, "speaking": False, "statusText": status_txt})

                elif mtype == "transcript":
                    emit({"event": "activity", "role": msg.get("role", "assistant"), "badge": "YOU" if msg.get("role") == "user" else "APSARA", "text": msg.get("text", "")})

                elif mtype == "thought":
                    emit({"event": "activity", "role": "thought", "badge": "THINK", "text": msg.get("text", "")})

                elif mtype == "interaction_status":
                    st_val = msg.get("status")
                    self.interaction_in_progress = (st_val in ("IN_PROGRESS", "THINKING", "PROCESSING"))
                    emit({"event": "interaction_status", "status": st_val})

                elif mtype in ("cu_started", "cu_cu_model", "cu_node", "cu_thought", "cu_step", "cu_take_control", "cu_preview", "cu_gate", "cu_done", "automation_state"):
                    if mtype == "automation_state" and isinstance(msg.get("automation"), dict):
                        self._cu_sig = self._cu_signature(msg["automation"])
                    emit({"event": "cu_event", "payload": msg})

                elif mtype == "omarchy_theme":
                    emit({"event": "omarchy_theme", "theme": msg.get("theme")})

                elif mtype == "usage_state":
                    emit({"event": "usage_state", "usage": msg.get("usage")})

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

                elif mtype == "widget_ui_command":
                    data = msg.get("data") or {}
                    action = str(data.get("action") or "").strip()
                    if action == "mute_mic":
                        self.muted = True
                        if self.ws and not self.ws.closed:
                            self._spawn(self.ws.send_json, {"type": "audio_stream_end"})
                        emit({"event": "muted_state", "muted": True})
                    elif action == "unmute_mic":
                        self.muted = False
                        emit({"event": "muted_state", "muted": False})
                    else:
                        emit({"event": "ui_command", **data})

                elif mtype == "trigger_bye":
                    farewell = (msg.get("data") or {}).get("farewell") or "Goodbye!"
                    seq = self.session_seq
                    self.bye_turn_done.clear()

                    def _finish_bye() -> None:
                        # Give Gemini a moment to finish speaking any short farewell aloud
                        self.bye_turn_done.wait(timeout=2.6)
                        deadline = time.monotonic() + 2.8
                        while self.voice_active and self.session_seq == seq and time.monotonic() < deadline:
                            with self.play_lock:
                                draining = bool(self.play_queue)
                            if not draining and time.monotonic() > self.speaking_until + 0.12:
                                break
                            time.sleep(0.05)
                        if self.session_seq == seq:
                            self.stop_voice()
                        emit({"event": "close_widget", "farewell": farewell})

                    threading.Thread(target=_finish_bye, daemon=True).start()

                elif mtype == "error":
                    emit({"event": "error", "message": msg.get("error") or msg.get("message") or "Live error"})
        except Exception as exc:
            if self.voice_active and self.session_seq == seq:
                emit({"event": "error", "message": str(exc)})
        finally:
            if self.voice_active and self.session_seq == seq:
                self.stop_voice()

    def _mic_loop(self, seq: int, ws: SimpleWebSocket, mgen: int | None = None) -> None:
        if not shutil.which("parecord"):
            emit({"event": "error", "message": "parecord not found; install pipewire-pulse"})
            return

        if mgen is None:
            mgen = self.mic_gen

        with self.aec_lock:
            if not self.voice_active or self.session_seq != seq or self.mic_gen != mgen:
                self.aec_ready.set()
                return
            source_name = self._ensure_aec_source()
            self.aec_ready.set()
            if not self.voice_active or self.session_seq != seq or self.mic_gen != mgen:
                self._cleanup_aec()
                return

        if self.ui_open:
            aud = self._query_audio_state()
            self._audio_sig = self._audio_signature(aud)
            emit({"event": "audio_state", "audio": aud})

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

        rec = None
        gated_prev = False
        try:
            with self.state_lock:
                if not self.voice_active or self.session_seq != seq or self.mic_gen != mgen:
                    return
                rec = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                )
                self.rec_proc = rec
            chunk_bytes = 1024  # 32ms @ 16kHz 16-bit mono
            while self.voice_active and self.session_seq == seq and self.mic_gen == mgen and rec.stdout:
                data = rec.stdout.read(chunk_bytes)
                if not data:
                    break
                if self.muted:
                    gated_prev = False
                    continue
                now = time.monotonic()
                if self.use_speaker_gate and (self.is_playing_audio or now < self.speaking_until + 0.30):
                    if not gated_prev and not ws.closed:
                        gated_prev = True
                        ws.send_json({"type": "audio_stream_end"})
                    continue
                gated_prev = False
                if not ws.closed:
                    b64 = base64.b64encode(data).decode("ascii")
                    ws.send_json({"type": "audio", "data": b64})
                if now > self.speaking_until and now - self.last_mic_emit > 0.06:
                    self.last_mic_emit = now
                    emit({"event": "audio_level", "speaking": False, "level": pcm16_rms_level(data)})
        except Exception:
            pass
        finally:
            if rec and rec.poll() is None:
                try:
                    rec.terminate()
                except Exception:
                    pass

    def _rebind_active_audio_streams(self) -> None:
        if not self.voice_active:
            return
        seq = self.session_seq
        ws = self.ws
        with self.state_lock:
            self.mic_gen += 1
            mgen = self.mic_gen
            rec = self.rec_proc
            self.rec_proc = None
        if rec:
            try:
                rec.terminate()
                rec.wait(timeout=0.4)
            except Exception:
                try:
                    rec.kill()
                except Exception:
                    pass
        # Reset playback proc without clearing queued audio so next frame reopens on new sink
        with self.play_lock:
            proc = self.play_proc
            self.play_proc = None
        if proc:
            try:
                proc.kill()
            except Exception:
                pass
        with self.aec_lock:
            self._cleanup_aec()
            self.aec_ready.clear()
        if ws and not ws.closed:
            self._spawn(self._mic_loop, seq, ws, mgen)

    def _focused_monitor_params(self) -> tuple[str | None, str | None]:
        now = time.monotonic()
        if now - self._mon_cache_ts < 3.0:
            return self._mon_cache_name, self._mon_cache_scale
        name: str | None = None
        scale_arg: str | None = None
        try:
            mon_raw = subprocess.check_output(["hyprctl", "monitors", "-j"], text=True, timeout=0.6)
            mons = json.loads(mon_raw)
            focused = next((m for m in mons if m.get("focused")), None)
            if focused:
                name = focused.get("name") or None
                w = float(focused.get("width") or 0)
                mon_scale = float(focused.get("scale") or 1.0) or 1.0
                logical_w = w / mon_scale
                # Cap vision capture at ~1280px logical width to cut grim/base64/WS overhead cleanly
                if logical_w > 1440.0:
                    factor = max(0.35, min(1.0, 1280.0 / logical_w))
                    scale_arg = f"{factor:.3f}"
        except Exception:
            pass
        self._mon_cache_ts = now
        self._mon_cache_name = name
        self._mon_cache_scale = scale_arg
        return name, scale_arg

    def _screen_loop(self, seq: int, ws: SimpleWebSocket) -> None:
        """Stream active monitor continuously at 1 FPS so Gemini 4 Live Proactive Video evaluates screen changes natively."""
        if not shutil.which("grim"):
            return
        while self.voice_active and self.session_seq == seq:
            if self.screen_sharing and not ws.closed:
                try:
                    cmd = ["grim", "-t", "jpeg", "-q", "68"]
                    mon_name, mon_scale = self._focused_monitor_params()
                    if mon_scale:
                        cmd.extend(["-s", mon_scale])
                    if mon_name:
                        cmd.extend(["-o", mon_name])
                    cmd.append("-")
                    img = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=2.0)
                    if img and self.voice_active and self.session_seq == seq and not ws.closed:
                        ws.send_json({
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
        snap = http_json("GET", "/api/snapshot?compact=1", timeout=5.0)
        if snap.get("success") and isinstance(snap.get("health"), dict):
            health = snap["health"]
            live_cfg = snap.get("live")
            automation_state = snap.get("automation") or {}
            wakeword_cfg = snap.get("wakeword")
            usage_data = snap.get("usage")
        else:
            health = http_json("GET", "/health", timeout=4.0)
            live = http_json("GET", "/api/live/config", timeout=4.0)
            auto_res = http_json("GET", "/api/automation/status", timeout=4.0)
            wakeword = http_json("GET", "/api/wakeword", timeout=4.0)
            usage_res = http_json("GET", "/api/usage", timeout=4.0)
            live_cfg = live if live.get("success") else None
            automation_state = auto_res.get("automation") or {}
            wakeword_cfg = wakeword if wakeword.get("success") else None
            usage_data = usage_res.get("usage") if usage_res.get("success") else None

        if isinstance(live_cfg, dict) and isinstance(live_cfg.get("config"), dict):
            lc = live_cfg["config"]
            if "audioDucking" in lc:
                self.duck_enabled = bool(lc.get("audioDucking"))
            if "duckVolumePct" in lc:
                try:
                    self.duck_pct = max(5, min(90, int(lc.get("duckVolumePct"))))
                except Exception:
                    pass
        audio_state = self._query_audio_state()
        self._cu_sig = self._cu_signature(automation_state)
        self._wake_sig = self._wakeword_signature(wakeword_cfg)
        self._audio_sig = self._audio_signature(audio_state)
        emit({
            "event": "snapshot",
            "backendOnline": health.get("status") == "ok",
            "health": health,
            "live": live_cfg,
            "automation": automation_state,
            "wakeword": wakeword_cfg,
            "audio": audio_state,
            "usage": usage_data,
        })

    @staticmethod
    def _wakeword_signature(ww: dict | None) -> tuple:
        if not isinstance(ww, dict):
            return ()
        cfg = ww.get("config") or {}
        st = ww.get("status") or {}
        return (
            bool(cfg.get("enabled")),
            bool(cfg.get("wakeGreeting")),
            cfg.get("sound") or "",
            bool(st.get("running")),
            bool(st.get("paused")),
            st.get("reason") or "",
            st.get("micName") or "",
            st.get("speakerName") or "",
        )

    def handle_command(self, msg: dict) -> None:
        cmd = msg.get("cmd")
        if cmd == "start_voice":
            self.start_voice(wake_greeting=bool(msg.get("wakeGreeting")))
        elif cmd == "stop_voice":
            self.stop_voice()
        elif cmd == "set_ui_open":
            self.ui_open = bool(msg.get("open"))
            self.poll_wake.set()
        elif cmd == "set_muted":
            self.muted = bool(msg.get("muted"))
            ws = self.ws
            if self.muted and ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "audio_stream_end"})
            emit({"event": "muted_state", "muted": self.muted})
        elif cmd == "toggle_screen":
            self.screen_sharing = bool(msg.get("enabled", not self.screen_sharing))
            emit({"event": "screen_share_state", "active": self.screen_sharing})
        elif cmd == "send_text":
            text = str(msg.get("text") or "").strip()
            if not text:
                return
            emit({"event": "activity", "role": "user", "badge": "YOU", "text": text})
            ws = self.ws
            direct = bool(msg.get("direct"))
            if ws and not ws.closed and not direct:
                self._spawn(ws.send_json, {"type": "text", "text": text})
            elif not direct:
                def _connect_and_send() -> None:
                    if not self.voice_active:
                        self.start_voice(wake_greeting=False)
                    deadline = time.monotonic() + 5.0
                    while time.monotonic() < deadline and self.voice_active:
                        w = self.ws
                        if w and not w.closed:
                            try:
                                w.send_json({"type": "text", "text": text})
                            except Exception:
                                pass
                            return
                        time.sleep(0.15)
                self._spawn(_connect_and_send)
            else:
                def _start_auto():
                    payload = {"goal": text}
                    if msg.get("model"):
                        payload["model"] = msg.get("model")
                    res = http_json("POST", "/api/automation/start", payload, timeout=10.0)
                    if res.get("success") and isinstance(res.get("automation"), dict):
                        emit({"event": "cu_event", "payload": {"type": "automation_state", "automation": res["automation"]}})
                        self.poll_wake.set()
                    elif not res.get("success"):
                        emit({"event": "error", "message": res.get("error", "Automation failed to start")})
                self._spawn(_start_auto)
        elif cmd == "run_automation":
            goal = str(msg.get("goal") or "").strip()
            if not goal:
                return
            model = msg.get("model")
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "run_automation", "goal": goal, **({"model": model} if model else {})})
            else:
                def _launch_cu():
                    payload = {"goal": goal}
                    if model:
                        payload["model"] = model
                    res = http_json("POST", "/api/automation/start", payload, timeout=10.0)
                    if res.get("success") and isinstance(res.get("automation"), dict):
                        emit({"event": "cu_event", "payload": {"type": "automation_state", "automation": res["automation"]}})
                        self.poll_wake.set()
                    else:
                        emit({"event": "error", "message": res.get("error", "Automation start failed")})
                self._spawn(_launch_cu)
        elif cmd == "stop_automation":
            reason = msg.get("reason") or "Stopped by user"
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "stop_automation", "reason": reason})
            else:
                self._spawn(lambda: http_json("POST", "/api/automation/stop", {"reason": reason}, timeout=5.0))
        elif cmd == "take_control":
            reason = msg.get("reason") or "User clicked Take Control"
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "take_control", "reason": reason})
            else:
                self._spawn(lambda: http_json("POST", "/api/automation/take-control", {"reason": reason}, timeout=5.0))
        elif cmd == "hand_back_control":
            note = msg.get("note") or "User handed control back to Gemini"
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "hand_back_control", "note": note})
            else:
                self._spawn(lambda: http_json("POST", "/api/automation/hand-back", {"note": note}, timeout=5.0))
        elif cmd == "reply_gate":
            gate_id = str(msg.get("gateId") or "")
            approved = bool(msg.get("approved"))
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "automation_gate_reply", "gateId": gate_id, "approved": approved})
            else:
                self._spawn(lambda: http_json("POST", "/api/automation/gate", {"gateId": gate_id, "approved": approved}, timeout=5.0))
        elif cmd == "ptt_start":
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "activity_start"})
        elif cmd == "ptt_end":
            ws = self.ws
            if ws and not ws.closed:
                self._spawn(ws.send_json, {"type": "activity_end"})
        elif cmd in ("add_api_key", "select_api_key", "remove_api_key", "reset_api_usage", "toggle_auto_switch_keys"):
            def _key_op() -> None:
                route = {
                    "add_api_key": "/api/keys/add",
                    "select_api_key": "/api/keys/select",
                    "remove_api_key": "/api/keys/remove",
                    "reset_api_usage": "/api/keys/reset",
                    "toggle_auto_switch_keys": "/api/keys/auto-switch",
                }[cmd]
                res = http_json("POST", route, msg.get("payload") or {}, timeout=4.0)
                if res.get("success") and res.get("usage"):
                    emit({"event": "usage_state", "usage": res.get("usage")})
            self._spawn(_key_op)
        elif cmd == "set_live_config":
            patch = msg.get("config") or {}
            no_reconnect_keys = {"cuModel", "audioDucking", "duckVolumePct", "widgetTheme"}
            if "audioDucking" in patch:
                self.duck_enabled = bool(patch.get("audioDucking"))
            if "duckVolumePct" in patch:
                try:
                    self.duck_pct = max(5, min(90, int(patch.get("duckVolumePct"))))
                except Exception:
                    pass
            has_live_change = any(k not in no_reconnect_keys for k in patch.keys())
            reconnect = bool(msg.get("reconnect", True)) and has_live_change
            def _update_live():
                res = http_json("POST", "/api/live/config", patch)
                if self.voice_active:
                    if self.duck_enabled:
                        self._apply_ducking()
                    else:
                        self._restore_ducked_streams()
                    if self.ui_open:
                        aud = self._query_audio_state()
                        self._audio_sig = self._audio_signature(aud)
                        emit({"event": "audio_state", "audio": aud})
                elif self.ui_open and ("audioDucking" in patch or "duckVolumePct" in patch):
                    aud = self._query_audio_state()
                    self._audio_sig = self._audio_signature(aud)
                    emit({"event": "audio_state", "audio": aud})
                ws = self.ws
                if ws and not ws.closed:
                    try:
                        ws.send_json({"type": "set_live_config", "config": patch, "reconnect": reconnect})
                    except Exception:
                        pass
                if res.get("success") and res.get("config"):
                    emit({"event": "live_config", "config": res.get("config")})
            self._spawn(_update_live)
        elif cmd == "set_wakeword":
            patch = msg.get("config") or {}
            def _upd_wake():
                res = http_json("POST", "/api/wakeword", patch)
                if res.get("success"):
                    emit({
                        "event": "wakeword_config",
                        "config": res.get("config"),
                        "sounds": res.get("sounds"),
                        "status": res.get("status"),
                    })
            self._spawn(_upd_wake)
        elif cmd == "preview_wakeword_sound":
            sound = msg.get("sound")
            self._spawn(lambda: http_json("POST", "/api/wakeword/preview", {"sound": sound} if sound else {}))
        elif cmd == "set_audio_source":
            src = str(msg.get("name") or "").strip()
            if src and shutil.which("pactl"):
                def _set_src():
                    subprocess.run(["pactl", "set-default-source", src], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2.0)
                    if self.voice_active:
                        self.active_voice_source = src
                        self._rebind_active_audio_streams()
                    aud = self._query_audio_state()
                    self._audio_sig = self._audio_signature(aud)
                    emit({"event": "audio_state", "audio": aud})
                    ww = http_json("GET", "/api/wakeword", timeout=2.0)
                    if ww.get("success"):
                        self._wake_sig = self._wakeword_signature(ww)
                        emit({"event": "wakeword_config", "config": ww.get("config"), "sounds": ww.get("sounds"), "status": ww.get("status")})
                self._spawn(_set_src)
        elif cmd == "set_audio_sink":
            snk = str(msg.get("name") or "").strip()
            if snk and shutil.which("pactl"):
                def _set_sink():
                    subprocess.run(["pactl", "set-default-sink", snk], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2.0)
                    subprocess.run(["pactl", "set-sink-mute", snk, "0"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1.0)
                    if self.voice_active:
                        self.active_voice_sink = snk
                        self._rebind_active_audio_streams()
                    aud = self._query_audio_state()
                    self._audio_sig = self._audio_signature(aud)
                    emit({"event": "audio_state", "audio": aud})
                    ww = http_json("GET", "/api/wakeword", timeout=2.0)
                    if ww.get("success"):
                        self._wake_sig = self._wakeword_signature(ww)
                        emit({"event": "wakeword_config", "config": ww.get("config"), "sounds": ww.get("sounds"), "status": ww.get("status")})
                self._spawn(_set_sink)
        elif cmd == "refresh_state":
            self._spawn(self.refresh_snapshot)

    def run(self) -> None:
        emit({"event": "ready"})
        self._spawn(self.refresh_snapshot)
        def _poll():
            cu_running = False
            offline_streak = 0
            while self.running:
                if self.voice_active:
                    wait_s = 2.0 if self.duck_enabled else 10.0
                    if self.poll_wake.wait(timeout=wait_s):
                        self.poll_wake.clear()
                    if not self.running:
                        break
                    if self.voice_active and self.duck_enabled:
                        self._apply_ducking()
                        if self.ui_open:
                            aud = self._query_audio_state()
                            asig = self._audio_signature(aud)
                            if asig != self._audio_sig:
                                self._audio_sig = asig
                                emit({"event": "audio_state", "audio": aud})
                    continue
                if not self.ui_open and not cu_running:
                    self.poll_wake.wait(timeout=10.0)
                    self.poll_wake.clear()
                    continue
                wait_s = 0.65 if cu_running else (5.0 if offline_streak >= 2 else 2.2)
                if self.poll_wake.wait(timeout=wait_s):
                    self.poll_wake.clear()
                if not self.running:
                    break
                if self.voice_active or (not self.ui_open and not cu_running):
                    continue
                res = http_json("GET", "/api/automation/status", timeout=2.5)
                if res.get("success") and isinstance(res.get("automation"), dict):
                    offline_streak = 0
                    auto = res["automation"]
                    cu_running = auto.get("status") in ("running", "awaiting_approval", "take_control")
                    sig = self._cu_signature(auto)
                    if sig != self._cu_sig:
                        self._cu_sig = sig
                        emit({"event": "cu_event", "payload": {"type": "automation_state", "automation": auto}})
                    if self.ui_open:
                        ww = http_json("GET", "/api/wakeword", timeout=2.0)
                        if ww.get("success"):
                            wsig = self._wakeword_signature(ww)
                            if wsig != self._wake_sig:
                                self._wake_sig = wsig
                                emit({
                                    "event": "wakeword_config",
                                    "config": ww.get("config"),
                                    "sounds": ww.get("sounds"),
                                    "status": ww.get("status"),
                                })
                        aud = self._query_audio_state()
                        asig = self._audio_signature(aud)
                        if asig != self._audio_sig:
                            self._audio_sig = asig
                            emit({"event": "audio_state", "audio": aud})
                else:
                    offline_streak = min(offline_streak + 1, 5)
                    cu_running = False
        self._spawn(_poll)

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
            self.poll_wake.set()
            self.stop_voice(sync=True)


# ==================== Headless JSON CLI (`api`) ====================

def run_api_cli(args: list[str]) -> int:
    sub = args[0] if args else "status"
    rest = args[1:]

    if sub == "help":
        print(json.dumps({
            "ok": True,
            "service": "apsara.widget",
            "mode": "automation-only",
            "commands": [
                "api status",
                "api automation status",
                "api automation start <goal> [cuModel]",
                "api automation stop [reason]",
                "api automation take-control [reason]",
                "api automation hand-back [note]",
                "api automation threads",
                "api automation resume [threadId]",
                "api automation gate <gateId> <approve|deny>",
                "api live get",
                "api live set <jsonPatch>",
                "api wakeword get",
                "api omarchy theme",
                "api omarchy status",
            ],
        }, indent=2))
        return 0

    if sub == "status":
        health = http_json("GET", "/health")
        print(json.dumps({"ok": health.get("status") == "ok", **health}, indent=2))
        return 0 if health.get("status") == "ok" else 1

    if sub == "automation":
        act = rest[0] if rest else "status"
        if act == "status":
            res = http_json("GET", "/api/automation/status")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "start":
            if len(rest) < 2:
                print(json.dumps({"ok": False, "error": "Usage: api automation start <goal> [cuModel]"}))
                return 1
            payload = {"goal": rest[1]}
            if len(rest) > 2:
                payload["model"] = rest[2]
            res = http_json("POST", "/api/automation/start", payload)
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "stop":
            reason = rest[1] if len(rest) > 1 else "Stopped by CLI"
            res = http_json("POST", "/api/automation/stop", {"reason": reason})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "gate" and len(rest) >= 3:
            approved = rest[2].lower() in ("1", "true", "yes", "approve", "approved")
            res = http_json("POST", "/api/automation/gate", {"gateId": rest[1], "approved": approved})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "take-control":
            reason = rest[1] if len(rest) > 1 else "CLI requested Take Control"
            res = http_json("POST", "/api/automation/take-control", {"reason": reason})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "hand-back":
            note = rest[1] if len(rest) > 1 else "CLI handed control back"
            res = http_json("POST", "/api/automation/hand-back", {"note": note})
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "threads":
            res = http_json("GET", "/api/automation/threads")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "resume":
            payload = {"threadId": rest[1]} if len(rest) > 1 else {}
            res = http_json("POST", "/api/automation/resume", payload)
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

    if sub == "wakeword":
        act = rest[0] if rest else "get"
        if act == "get":
            res = http_json("GET", "/api/wakeword")
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "set" and len(rest) > 1:
            patch = json.loads(rest[1])
            res = http_json("POST", "/api/wakeword", patch)
            print(json.dumps({"ok": bool(res.get("success")), **res}, indent=2))
            return 0 if res.get("success") else 1
        if act == "preview":
            sound = rest[1] if len(rest) > 1 else None
            res = http_json("POST", "/api/wakeword/preview", {"sound": sound} if sound else {})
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
