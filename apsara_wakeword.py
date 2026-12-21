#!/usr/bin/env python3
"""
Apsara Wake-Word Daemon — Always-on local "Apsara" detector using ~/apsara-kws.

Captures 16 kHz mono PCM from PipeWire default microphone (`parecord`, falling back
to `sounddevice`), scores sliding 1.6s audio windows against the enrolled `Apsara`
phoneme templates (`PhonemeKWS`), plays the configured trigger confirmation sound
(default: `Steam: play.wav`), and opens the Apsara widget with Live voice active.

Automatically pauses mic capture whenever an Apsara Live voice session is already
active so there is no microphone contention or self-triggering.
"""

from __future__ import annotations

import os

# Lean-memory defaults (the systemd unit sets the same values); must be set before numpy/torch are imported.
for _k, _v in (
    ("OMP_NUM_THREADS", "1"),
    ("MKL_NUM_THREADS", "1"),
    ("OPENBLAS_NUM_THREADS", "1"),
    ("APSARA_CPU_THREADS", "1"),
    ("APSARA_ALLOW_CPU", "1"),
    ("MALLOC_ARENA_MAX", "2"),
    ("PYTORCH_CUDA_ALLOC_CONF", "max_split_size_mb:32"),
    ("PYTHONUNBUFFERED", "1"),
):
    os.environ.setdefault(_k, _v)

import argparse
import gc
import http.client
import json
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading
import time

import numpy as np
import torch

WIDGET_REPO_DIR = Path(__file__).resolve().parent
KWS_REPO_DIR = Path(
    os.environ.get("APSARA_KWS_DIR", str(Path.home() / "apsara-kws"))
).expanduser()

if str(KWS_REPO_DIR) not in sys.path:
    sys.path.insert(0, str(KWS_REPO_DIR))

from kws import (  # noqa: E402
    DEFAULT_VAD_THRESHOLD,
    GATE_MODES,
    MIN_RMS_FLOOR,
    SAMPLE_RATE,
    SNR_RATIO,
    _load_keywords,
    _play_wake_sound,
    _score_keywords,
    build_speech_gate,
    load_model,
    select_device,
)
from model import PhonemeKWS  # noqa: E402
from phonemes import ids_to_phonemes, parse_phoneme_string  # noqa: E402

STATE_DIR = Path.home() / ".config" / "apsara-widget"
CONFIG_PATH = STATE_DIR / "wakeword-config.json"
VOICE_ACTIVE_PATH = Path("/tmp/apsara-voice-active")
VOICE_WS_ACTIVE_PATH = Path("/tmp/apsara-voice-ws-active")
STATUS_PATH = Path("/tmp/apsara-wakeword-status.json")
LOCAL_KW_PATH = STATE_DIR / "apsara.kw"

DEFAULT_VARIANTS = [
    "AA P S AA R AH",
    "AA P S AH R AA",
    "AH P S AH R AA",
    "AH P S R AA",
]

DEFAULT_CONFIG = {
    "enabled": True,
    "keyword": "Apsara",
    "sound": "play.wav",
    "threshold": 0.65,
    "patience": 2,
    "cooldown": 2.0,
    "minRms": 0.004,
    "autoStartVoice": True,
    "wakeGreeting": True,
}

WAKE_GATE_MODES = ("vad_rms_fallback",) + tuple(GATE_MODES)

_STOP_REQUESTED = False


def _handle_sig(_signum, _frame) -> None:
    global _STOP_REQUESTED
    _STOP_REQUESTED = True


signal.signal(signal.SIGTERM, _handle_sig)
signal.signal(signal.SIGINT, _handle_sig)
signal.signal(signal.SIGPIPE, signal.SIG_DFL)


def resolve_checkpoint() -> Path:
    candidates = [
        KWS_REPO_DIR / "exports" / "apsara_kws_100h.pt",
        KWS_REPO_DIR / "checkpoints" / "best.pt",
    ]
    for path in candidates:
        if path.is_file():
            return path
    raise FileNotFoundError(
        f"No Apsara KWS checkpoint found in {KWS_REPO_DIR} (checked exports/apsara_kws_100h.pt, checkpoints/best.pt)"
    )


def ensure_keyword_file(model: PhonemeKWS, device: torch.device, force: bool = False) -> Path:
    if not force:
        for repo_kw in (KWS_REPO_DIR / "keywords" / "apsara.kw", KWS_REPO_DIR / "apsara.kw"):
            if repo_kw.is_file():
                return repo_kw
    if not force and LOCAL_KW_PATH.is_file():
        return LOCAL_KW_PATH

    LOCAL_KW_PATH.parent.mkdir(parents=True, exist_ok=True)
    variants = [parse_phoneme_string(v) for v in DEFAULT_VARIANTS]
    with torch.no_grad():
        kw_emb, kw_lens = model.encode_keyword(variants, device)
    torch.save(
        {
            "word": "Apsara",
            "phonemes": [ids_to_phonemes(v) for v in variants],
            "kw_emb": kw_emb.cpu(),
            "kw_lens": kw_lens.cpu(),
        },
        LOCAL_KW_PATH,
    )
    return LOCAL_KW_PATH


def resolve_sound_path(sound_name: str) -> Path | None:
    clean = Path(str(sound_name or "play.wav")).name
    for base in (WIDGET_REPO_DIR / "assets" / "sounds", KWS_REPO_DIR / "assets" / "sounds"):
        candidate = base / clean
        if candidate.is_file():
            return candidate
    for base in (WIDGET_REPO_DIR / "assets" / "sounds", KWS_REPO_DIR / "assets" / "sounds"):
        fallback = base / "play.wav"
        if fallback.is_file():
            return fallback
    return None


def _env_float(name: str, default, lo: float, hi: float) -> float:
    raw = os.environ.get(name)
    try:
        val = float(raw) if raw not in (None, "") else float(default)
    except Exception:
        val = float(default)
    return max(lo, min(hi, val))


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    try:
        if CONFIG_PATH.is_file():
            saved = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                cfg.update(saved)
    except Exception:
        pass
    cfg["enabled"] = bool(cfg.get("enabled", True))
    cfg["sound"] = Path(str(cfg.get("sound") or "play.wav")).name
    try:
        cfg["threshold"] = max(0.35, min(0.95, float(cfg.get("threshold", 0.65))))
    except Exception:
        cfg["threshold"] = 0.65
    try:
        cfg["patience"] = max(1, min(6, int(cfg.get("patience", 2))))
    except Exception:
        cfg["patience"] = 2
    try:
        cfg["cooldown"] = max(0.5, min(10.0, float(cfg.get("cooldown", 2.0))))
    except Exception:
        cfg["cooldown"] = 2.0
    try:
        cfg["minRms"] = max(0.0005, min(0.05, float(cfg.get("minRms", 0.004))))
    except Exception:
        cfg["minRms"] = 0.004
    cfg["autoStartVoice"] = bool(cfg.get("autoStartVoice", True))
    cfg["wakeGreeting"] = bool(cfg.get("wakeGreeting", True))
    # Front-end speech gate: Silero VAD + adaptive EMA RMS (vad_plus_rms) achieves 25/25 recall
    # and 0.0 FA/hr across 0.65 and 0.80 thresholds. Falls back cleanly to rms_only if Silero fails.
    mode = str(os.environ.get("APSARA_GATE_MODE", cfg.get("gateMode", "vad_plus_rms")))
    cfg["gateMode"] = mode if mode in WAKE_GATE_MODES else "vad_plus_rms"
    cfg["vadThreshold"] = _env_float("APSARA_VAD_THRESHOLD", cfg.get("vadThreshold", DEFAULT_VAD_THRESHOLD), 0.1, 0.95)
    cfg["minRmsFloor"] = _env_float("APSARA_MIN_RMS_FLOOR", cfg.get("minRmsFloor", MIN_RMS_FLOOR), 0.0005, 0.05)
    cfg["snrRatio"] = _env_float("APSARA_SNR_RATIO", cfg.get("snrRatio", SNR_RATIO), 1.0, 10.0)
    # APSARA_THRESHOLD / APSARA_PATIENCE let the unit pin the detection operating point.
    cfg["threshold"] = _env_float("APSARA_THRESHOLD", cfg["threshold"], 0.35, 0.95)
    cfg["patience"] = int(_env_float("APSARA_PATIENCE", cfg["patience"], 1, 6))
    return cfg


def write_status(**fields) -> None:
    try:
        payload = {"pid": os.getpid(), "updatedAt": time.time(), **fields}
        tmp = STATUS_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        tmp.replace(STATUS_PATH)
    except Exception:
        pass


def backend_live_active() -> bool:
    host = os.environ.get("APSARA_BACKEND_HOST", "127.0.0.1")
    port = int(os.environ.get("APSARA_BACKEND_PORT", "3000"))
    conn = None
    try:
        conn = http.client.HTTPConnection(host, port, timeout=0.6)
        conn.request("GET", "/health")
        resp = conn.getresponse()
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
        live = data.get("live") or {}
        return bool(live.get("connected") or (live.get("activeSessions", 0) > 0))
    except Exception:
        return False
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass


def is_voice_active(last_http_check: list[float], cached_http_state: list[bool]) -> bool:
    for flag_path in (VOICE_ACTIVE_PATH, VOICE_WS_ACTIVE_PATH):
        try:
            if not flag_path.is_file():
                continue
            raw = flag_path.read_text(encoding="utf-8", errors="replace").strip()
            pid_alive = True
            if raw:
                try:
                    info = json.loads(raw)
                    pid = info.get("pid")
                    if isinstance(pid, int) and pid > 0:
                        pid_alive = Path(f"/proc/{pid}").exists()
                except Exception:
                    pid_alive = True
            if pid_alive:
                return True
            try:
                flag_path.unlink(missing_ok=True)
            except Exception:
                pass
        except Exception:
            pass

    now = time.monotonic()
    if now - last_http_check[0] >= 0.75:
        last_http_check[0] = now
        cached_http_state[0] = backend_live_active()
    return cached_http_state[0]


class VoiceActiveMonitor:
    """Runs the is_voice_active() checks (flag files + blocking HTTP /health) in a daemon thread.

    The audio loop only reads the latest cached boolean, so a slow or hung backend
    (HTTP timeout up to 0.6 s) can never stall microphone processing.
    """

    def __init__(self, interval: float = 0.25) -> None:
        self._interval = interval
        self._state = False
        self._last_http_check = [0.0]
        self._cached_http_state = [False]
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="voice-active-monitor", daemon=True)

    def start(self) -> None:
        # One synchronous check so the initial state is correct; later checks run in the thread.
        try:
            self._state = is_voice_active(self._last_http_check, self._cached_http_state)
        except Exception:
            pass
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.is_set() and not _STOP_REQUESTED:
            try:
                self._state = is_voice_active(self._last_http_check, self._cached_http_state)
            except Exception:
                pass
            self._stop.wait(self._interval)

    @property
    def active(self) -> bool:
        return self._state


def trigger_widget_open(auto_start_voice: bool = True, wake_greeting: bool = True) -> None:
    payload = json.dumps({
        "voice": bool(auto_start_voice),
        "wakeGreeting": bool(wake_greeting and auto_start_voice),
    })
    env = os.environ.copy()
    env.setdefault("OMARCHY_PATH", "/usr/share/omarchy")
    extra_bins = [
        "/usr/share/omarchy/bin",
        str(Path.home() / ".local" / "bin"),
    ]
    current_path = env.get("PATH", "/usr/local/bin:/usr/bin:/bin")
    env["PATH"] = ":".join([*extra_bins, current_path])

    apsara_bin = shutil.which("apsara-widget", path=env["PATH"]) or str(Path.home() / ".local" / "bin" / "apsara-widget")
    if Path(apsara_bin).exists():
        cmd = [apsara_bin, "open", payload]
    elif shutil.which("omarchy-shell", path=env["PATH"]):
        cmd = ["omarchy-shell", "shell", "summon", "apsara.widget", payload]
    else:
        print("[apsara-wakeword] neither apsara-widget nor omarchy-shell found", file=sys.stderr, flush=True)
        return

    def _run_and_log() -> None:
        try:
            proc = subprocess.run(
                cmd,
                env=env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=12.0,
            )
            if proc.returncode != 0:
                err = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
                print(f"[apsara-wakeword] open failed ({proc.returncode}): {err}", file=sys.stderr, flush=True)
        except Exception as exc:
            print(f"[apsara-wakeword] failed to launch widget: {exc}", file=sys.stderr, flush=True)

    threading.Thread(target=_run_and_log, daemon=True).start()


def _pactl_json(args: list[str], timeout: float = 0.8):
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


def detect_audio_devices() -> dict[str, str]:
    info = _pactl_json(["info"]) or {}
    def_src = str(info.get("default_source_name") or "").strip()
    def_sink = str(info.get("default_sink_name") or "").strip()
    pinned_src = os.environ.get("APSARA_WAKEWORD_SOURCE", "").strip()
    target_src = pinned_src or def_src

    mic_label = target_src or "Default PipeWire Mic"
    spk_label = def_sink or "Default PipeWire Speaker"

    sources = _pactl_json(["list", "sources"]) or []
    for s in sources:
        if isinstance(s, dict) and s.get("name") == target_src:
            mic_label = str(s.get("description") or target_src)
            break

    sinks = _pactl_json(["list", "sinks"]) or []
    for s in sinks:
        if isinstance(s, dict) and s.get("name") == def_sink:
            spk_label = str(s.get("description") or def_sink)
            break

    return {
        "micName": target_src,
        "micLabel": mic_label,
        "speakerName": def_sink,
        "speakerLabel": spk_label,
    }


def start_parecord(hop_samples: int) -> subprocess.Popen | None:
    parecord = shutil.which("parecord")
    if not parecord:
        return None
    cmd = [
        parecord,
        "--format=s16le",
        f"--rate={SAMPLE_RATE}",
        "--channels=1",
        "--raw",
        "--latency-msec=40",
        "--stream-name=Apsara Wake Word",
    ]
    pinned_src = os.environ.get("APSARA_WAKEWORD_SOURCE", "").strip()
    if pinned_src:
        cmd.extend(["--device", pinned_src])
    return subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )


def score_wav_file(wav_path: Path, threshold: float = 0.65, cpu: bool = False) -> dict:
    import soundfile as sf
    import torchaudio

    device = select_device(force_cpu=cpu)
    ckpt = resolve_checkpoint()
    model = load_model(ckpt, device)
    kw_path = ensure_keyword_file(model, device)
    kws = _load_keywords([kw_path], device)

    wav, sr = sf.read(str(wav_path), dtype="float32")
    if wav.ndim > 1:
        wav = wav.mean(axis=1)
    if sr != SAMPLE_RATE:
        wav = torchaudio.functional.resample(torch.from_numpy(wav), sr, SAMPLE_RATE).numpy()

    win_samples = int(1.6 * SAMPLE_RATE)
    hop_samples = int(0.16 * SAMPLE_RATE)

    if len(wav) <= win_samples:
        chunk = torch.from_numpy(wav).unsqueeze(0).to(device)
        scores, phs = _score_keywords(model, chunk, kws, device)
        prob = scores[0][1] if scores else 0.0
        return {
            "keyword": "Apsara",
            "peakScore": round(prob, 4),
            "triggered": prob >= threshold,
            "threshold": threshold,
            "phonemes": phs,
            "checkpoint": str(ckpt),
            "keywordFile": str(kw_path),
        }

    peak = 0.0
    peak_phs: list[str] = []
    hits = 0
    for start in range(0, len(wav) - win_samples + 1, hop_samples):
        chunk = torch.from_numpy(wav[start : start + win_samples]).unsqueeze(0).to(device)
        scores, phs = _score_keywords(model, chunk, kws, device)
        prob = scores[0][1] if scores else 0.0
        if prob > peak:
            peak = prob
            peak_phs = phs
        if prob >= threshold:
            hits += 1

    return {
        "keyword": "Apsara",
        "peakScore": round(peak, 4),
        "triggered": peak >= threshold,
        "hits": hits,
        "threshold": threshold,
        "phonemes": peak_phs,
        "checkpoint": str(ckpt),
        "keywordFile": str(kw_path),
    }


class WakeDetector:
    """Streaming detector: SpeechGate (Silero VAD + adaptive RMS) -> GPU PhonemeKWS scoring -> patience.

    The VAD runs on 1 CPU thread (~0.2 ms / 32 ms chunk); the GPU model only runs on windows the gate lets
    through, so the GPU sits idle during silence/noise. All scoring happens under torch.inference_mode().
    """

    def __init__(self, model, kws, device, cfg: dict) -> None:
        self.model, self.kws, self.device = model, kws, device
        self.win = int(1.6 * SAMPLE_RATE)
        self.hop = int(0.16 * SAMPLE_RATE)
        self.ring = np.zeros(self.win, dtype=np.float32)
        self.hits = 0
        self.last_score = 0.0
        self.scored = 0
        self.apply_config(cfg, rebuild=True)

    def apply_config(self, cfg: dict, rebuild: bool = False) -> None:
        self.cfg = cfg
        if rebuild or cfg["gateMode"] != getattr(self, "_gate_mode", None):
            self._gate_mode = cfg["gateMode"]
            # SpeechGate degrades to rms_only (adaptive NoiseGate) by itself if Silero fails to load.
            base = "vad_only" if cfg["gateMode"] == "vad_rms_fallback" else cfg["gateMode"]
            self.gate = build_speech_gate(base, cfg["vadThreshold"], cfg["minRmsFloor"], cfg["snrRatio"])
        self.gate.noise_gate.min_rms_floor = cfg["minRmsFloor"]
        self.gate.noise_gate.snr_ratio = cfg["snrRatio"]
        if self.gate.vad is not None:
            self.gate.vad.threshold = cfg["vadThreshold"]
        self.score_min_rms = cfg["minRmsFloor"]
        self.hits = 0

    def reset(self) -> None:
        self.ring[:] = 0.0
        self.hits = 0
        self.last_score = 0.0
        self.gate.reset()

    @torch.inference_mode()
    def feed(self, samples: np.ndarray):
        """Feed one hop of 16 kHz float32 audio. Returns (prob | None if gated, fired)."""
        n = len(samples)
        self.ring[:-n] = self.ring[n:]
        self.ring[-n:] = samples
        hop_rms = float(np.sqrt(np.mean(samples * samples)))
        rms = float(np.sqrt(np.mean(self.ring * self.ring)))
        floor = self.cfg["minRmsFloor"]
        # Battery optimization: during dead silence, skip Silero ONNX inference until audio rises near floor
        if self.hits == 0 and hop_rms < (floor * 0.6) and rms < (floor * 0.75):
            if self.gate.uses_rms:
                self.gate.noise_gate.step(rms)
            self.gate.stats["windows"] += 1
            self.gate.stats["skipped"] += 1
            self.gate.stats["rms_skip"] += 1
            self.last_score = 0.0
            return None, False
        self.gate.push(samples)
        passed = self.gate.step(rms, self.win)
        if passed and rms < self.cfg["minRmsFloor"]:  # absolute floor, also when Silero is the primary gate
            passed = False
            self.gate.stats["skipped"] += 1
            self.gate.stats["rms_skip"] += 1
        if not passed:
            self.hits = 0
            self.last_score = 0.0
            return None, False
        chunk = torch.from_numpy(self.ring).unsqueeze(0).to(self.device)
        scores, _ = _score_keywords(self.model, chunk, self.kws, self.device, min_rms=self.score_min_rms)
        prob = scores[0][1] if scores else 0.0
        self.scored += 1
        self.last_score = prob
        self.hits = self.hits + 1 if prob >= self.cfg["threshold"] else 0
        return prob, self.hits >= self.cfg["patience"]


def _rss_mb() -> float:
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) / 1024.0
    except Exception:
        pass
    return 0.0


def stream_wav(wav_paths, cfg: dict, cpu: bool = False) -> dict:
    """Offline check through the exact daemon code path (WakeDetector + SpeechGate + GPU model)."""
    import soundfile as sf
    import torchaudio

    device = select_device(force_cpu=cpu)
    model = load_model(resolve_checkpoint(), device)
    kws = _load_keywords([ensure_keyword_file(model, device)], device)
    det = WakeDetector(model, kws, device, cfg)
    out = []
    for path in wav_paths:
        wav, sr = sf.read(str(path), dtype="float32")
        if wav.ndim > 1:
            wav = wav.mean(axis=1)
        if sr != SAMPLE_RATE:
            wav = torchaudio.functional.resample(torch.from_numpy(wav), sr, SAMPLE_RATE).numpy()
        wav = np.concatenate([wav, np.zeros(SAMPLE_RATE, dtype=np.float32)])  # 1 s trailing silence
        det.reset()
        det.gate.reset_stats()
        peak, triggers, t_last = 0.0, [], -1e9
        for i in range(0, len(wav) - det.hop + 1, det.hop):
            t = (i + det.hop) / SAMPLE_RATE
            prob, fired = det.feed(wav[i : i + det.hop])
            if prob is not None:
                peak = max(peak, prob)
            if fired and t - t_last >= cfg["cooldown"]:
                triggers.append(round(t, 2))
                t_last = t
                det.hits = 0
        st = dict(det.gate.stats)
        out.append({"file": Path(path).name, "triggers": triggers, "peak": round(peak, 4), "windows": st["windows"], "gated": st["skipped"]})
    return {"device": str(device), "gate": det.gate.mode, "threshold": cfg["threshold"], "patience": cfg["patience"], "results": out}


def run_daemon(cpu: bool = False) -> int:
    device = select_device(force_cpu=cpu)
    ckpt = resolve_checkpoint()
    model = load_model(ckpt, device)
    for prm in model.parameters():
        prm.requires_grad_(False)
    kw_path = ensure_keyword_file(model, device)
    kws = _load_keywords([kw_path], device)

    cfg = load_config()
    cfg_mtime = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.is_file() else 0.0
    det = WakeDetector(model, kws, device, cfg)
    hop_samples = det.hop
    hop_bytes = hop_samples * 2  # s16le mono
    last_trigger = 0.0
    holdoff_until = 0.0
    last_trigger_at: float | None = None
    last_trigger_score: float | None = None
    voice_monitor = VoiceActiveMonitor()
    voice_monitor.start()

    # Warm up CUDA/cuDNN kernels + Silero ONNX once, then release startup peak memory.
    t_warm = time.perf_counter()
    with torch.inference_mode():
        _score_keywords(model, torch.full((1, det.win), 0.05, device=device), kws, device)
    det.gate.push(np.zeros(det.hop, dtype=np.float32))
    det.reset()
    det.gate.reset_stats()
    if device.type == "cuda":
        torch.cuda.synchronize()
    gc.collect()
    if device.type == "cuda":
        torch.cuda.empty_cache()
    print(f"[apsara-wakeword] model warm-up: {(time.perf_counter() - t_warm) * 1000.0:.0f} ms", flush=True)

    rec_proc: subprocess.Popen | None = None
    last_status_write = 0.0
    audio_info = detect_audio_devices()
    last_audio_probe = time.monotonic()

    def refresh_audio_devices(force: bool = False) -> None:
        nonlocal audio_info, last_audio_probe
        now_t = time.monotonic()
        if force or (now_t - last_audio_probe >= 15.0):
            last_audio_probe = now_t
            audio_info = detect_audio_devices()

    def stop_rec() -> None:
        nonlocal rec_proc
        if rec_proc is not None:
            try:
                rec_proc.terminate()
                rec_proc.wait(timeout=0.5)
            except Exception:
                try:
                    rec_proc.kill()
                except Exception:
                    pass
            rec_proc = None

    def status(reason: str, paused: bool) -> None:
        refresh_audio_devices()
        st = det.gate.stats
        write_status(
            running=True,
            paused=paused,
            reason=reason,
            modelLoaded=True,
            device=str(device),
            keyword=det.cfg["keyword"],
            sound=det.cfg["sound"],
            threshold=det.cfg["threshold"],
            gate=det.gate.mode,
            gateWindows=st["windows"],
            gateSkipped=st["skipped"],
            noiseFloor=round(det.gate.noise_gate.noise_floor, 5),
            rssMb=round(_rss_mb(), 1),
            lastScore=round(det.last_score, 4),
            lastTriggerAt=last_trigger_at,
            lastTriggerScore=last_trigger_score,
            micName=audio_info["micName"],
            micLabel=audio_info["micLabel"],
            speakerName=audio_info["speakerName"],
            speakerLabel=audio_info["speakerLabel"],
        )

    if det.gate.vad is not None and det.gate.mode != "rms_only":
        gate_desc = f"silero {det.gate.vad.backend} vad_thr={cfg['vadThreshold']}, abs rms floor={cfg['minRmsFloor']}"
        if det.gate.uses_rms:
            gate_desc += f", adaptive rms snr={cfg['snrRatio']}"
        else:
            gate_desc += "; adaptive rms is the fallback if silero fails to load"
    else:
        gate_desc = f"adaptive rms floor={cfg['minRmsFloor']} snr={cfg['snrRatio']} (silero not in use)"
    print(
        f"[apsara-wakeword] loaded {ckpt.name} + {kw_path.name} on {device} | gate={det.gate.mode} "
        f"({gate_desc}) | mic={audio_info['micLabel']} | speaker={audio_info['speakerLabel']} | "
        f"enabled={cfg['enabled']} sound={cfg['sound']} threshold={cfg['threshold']} patience={cfg['patience']} "
        f"cooldown={cfg['cooldown']} | rss={_rss_mb():.0f} MB"
        + (f" cuda_alloc={torch.cuda.memory_allocated() / 2**20:.1f} MiB" if device.type == "cuda" else ""),
        flush=True,
    )
    status("disabled" if not cfg["enabled"] else "listening", not cfg["enabled"])

    try:
        while not _STOP_REQUESTED:
            try:
                new_mtime = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.is_file() else 0.0
            except Exception:
                new_mtime = cfg_mtime
            if new_mtime != cfg_mtime:
                cfg_mtime = new_mtime
                cfg = load_config()
                det.apply_config(cfg)
                print(
                    f"[apsara-wakeword] config reloaded: enabled={cfg['enabled']} sound={cfg['sound']} "
                    f"threshold={cfg['threshold']} patience={cfg['patience']} gate={det.gate.mode}",
                    flush=True,
                )

            voice_busy = voice_monitor.active
            now = time.monotonic()

            if not cfg["enabled"] or voice_busy or now < holdoff_until:
                if rec_proc is not None:
                    stop_rec()
                    det.reset()
                if now - last_status_write >= 0.8:
                    last_status_write = now
                    status("disabled" if not cfg["enabled"] else ("voice_active" if voice_busy else "cooldown"), True)
                time.sleep(0.2)
                continue

            if rec_proc is None or rec_proc.poll() is not None:
                stop_rec()
                refresh_audio_devices(force=True)
                rec_proc = start_parecord(hop_samples)
                if rec_proc is None or rec_proc.stdout is None:
                    status("parecord_missing", True)
                    time.sleep(2.0)
                    continue
                det.reset()

            raw = rec_proc.stdout.read(hop_bytes)
            if not raw or len(raw) < hop_bytes:
                stop_rec()
                time.sleep(0.25)
                continue

            samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            prob, fired = det.feed(samples)

            now = time.monotonic()
            if fired and (now - last_trigger) >= cfg["cooldown"]:
                last_trigger = now
                last_trigger_at = time.time()
                last_trigger_score = round(prob or 0.0, 4)
                det.reset()
                holdoff_until = now + max(3.5, cfg["cooldown"])

                sound_path = resolve_sound_path(cfg["sound"])
                if sound_path:
                    _play_wake_sound(sound_path)

                print(
                    f"[apsara-wakeword] TRIGGER 'Apsara' score={prob:.3f} sound={cfg['sound']} gate={det.gate.mode}",
                    flush=True,
                )
                status("triggered", True)
                stop_rec()
                trigger_widget_open(cfg["autoStartVoice"], cfg["wakeGreeting"])
                continue

            if now - last_status_write >= 2.5:
                last_status_write = now
                status("listening", False)
    finally:
        stop_rec()
        write_status(running=False, paused=True, reason="stopped", modelLoaded=False)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Apsara Wake-Word Daemon")
    parser.add_argument("--cpu", action="store_true", help="Force CPU inference (~685 MB RSS vs ~1.7 GB CUDA)")
    parser.add_argument("--gpu", action="store_true", help="Prefer CUDA GPU inference")
    parser.add_argument("--enroll", action="store_true", help="Re-enroll Apsara keyword template")
    parser.add_argument("--once-wav", type=Path, help="Score an audio file once and print JSON")
    parser.add_argument("--threshold", type=float, default=0.65)
    parser.add_argument("--stream-wav", type=Path, nargs="+", help="Replay WAV(s) hop-by-hop through the exact daemon path (gate + model)")
    parser.add_argument("--patience", type=int, default=None)
    parser.add_argument("--gate-mode", choices=WAKE_GATE_MODES, default=None)
    args = parser.parse_args()

    dev_pref = os.environ.get("APSARA_WAKEWORD_DEVICE", "cpu").strip().lower()
    use_cpu = bool(args.cpu or (not args.gpu and dev_pref == "cpu"))

    if args.stream_wav:
        cfg = load_config()
        if args.threshold != 0.65 or "--threshold" in sys.argv:
            cfg["threshold"] = args.threshold
        if args.patience is not None:
            cfg["patience"] = args.patience
        if args.gate_mode:
            cfg["gateMode"] = args.gate_mode
        print(json.dumps(stream_wav(args.stream_wav, cfg, cpu=use_cpu)))
        return 0

    if args.enroll:
        device = select_device(force_cpu=use_cpu)
        model = load_model(resolve_checkpoint(), device)
        kw_path = ensure_keyword_file(model, device, force=True)
        print(json.dumps({"ok": True, "keyword": "Apsara", "path": str(kw_path)}))
        return 0

    if args.once_wav:
        res = score_wav_file(args.once_wav, threshold=args.threshold, cpu=use_cpu)
        print(json.dumps(res))
        return 0

    return run_daemon(cpu=use_cpu)


if __name__ == "__main__":
    sys.exit(main())
