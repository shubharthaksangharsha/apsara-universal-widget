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

import argparse
import http.client
import json
import os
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

from kws import SAMPLE_RATE, _load_keywords, _play_wake_sound, _score_keywords, load_model, select_device  # noqa: E402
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
    repo_kw = KWS_REPO_DIR / "apsara.kw"
    if not force and repo_kw.is_file():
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


def run_daemon(cpu: bool = False) -> int:
    device = select_device(force_cpu=cpu)
    ckpt = resolve_checkpoint()
    model = load_model(ckpt, device)
    kw_path = ensure_keyword_file(model, device)
    kws = _load_keywords([kw_path], device)

    win_samples = int(1.6 * SAMPLE_RATE)
    hop_samples = int(0.16 * SAMPLE_RATE)
    hop_bytes = hop_samples * 2  # s16le mono

    cfg = load_config()
    cfg_mtime = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.is_file() else 0.0
    ring = np.zeros(win_samples, dtype=np.float32)  # numpy ring buffer (no per-hop python list churn)
    hits = 0
    last_trigger = 0.0
    holdoff_until = 0.0
    last_trigger_at: float | None = None
    last_trigger_score: float | None = None
    last_score = 0.0
    voice_monitor = VoiceActiveMonitor()
    voice_monitor.start()

    # Warm up CUDA/cuDNN kernels now so the first real speech window is not slow (cold call ~0.4-0.8 s).
    t_warm = time.perf_counter()
    with torch.inference_mode():
        _score_keywords(model, torch.full((1, win_samples), 0.05, device=device), kws, device)
    if device.type == "cuda":
        torch.cuda.synchronize()
    print(f"[apsara-wakeword] model warm-up: {(time.perf_counter() - t_warm) * 1000.0:.0f} ms", flush=True)

    rec_proc: subprocess.Popen | None = None
    last_status_write = 0.0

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

    print(
        f"[apsara-wakeword] loaded {ckpt.name} + {kw_path.name} on {device} "
        f"(enabled={cfg['enabled']}, sound={cfg['sound']}, threshold={cfg['threshold']})",
        flush=True,
    )
    write_status(
        running=True,
        paused=not cfg["enabled"],
        reason="disabled" if not cfg["enabled"] else "listening",
        modelLoaded=True,
        device=str(device),
        keyword=cfg["keyword"],
        sound=cfg["sound"],
        threshold=cfg["threshold"],
        lastScore=0.0,
        lastTriggerAt=None,
        lastTriggerScore=None,
    )

    try:
        while not _STOP_REQUESTED:
            try:
                new_mtime = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.is_file() else 0.0
            except Exception:
                new_mtime = cfg_mtime
            if new_mtime != cfg_mtime:
                cfg_mtime = new_mtime
                cfg = load_config()
                hits = 0
                print(
                    f"[apsara-wakeword] config reloaded: enabled={cfg['enabled']} sound={cfg['sound']} threshold={cfg['threshold']}",
                    flush=True,
                )

            voice_busy = voice_monitor.active
            now = time.monotonic()

            if not cfg["enabled"] or voice_busy or now < holdoff_until:
                if rec_proc is not None:
                    stop_rec()
                    ring[:] = 0.0
                    hits = 0
                reason = "disabled" if not cfg["enabled"] else ("voice_active" if voice_busy else "cooldown")
                if now - last_status_write >= 0.8:
                    last_status_write = now
                    write_status(
                        running=True,
                        paused=True,
                        reason=reason,
                        modelLoaded=True,
                        device=str(device),
                        keyword=cfg["keyword"],
                        sound=cfg["sound"],
                        threshold=cfg["threshold"],
                        lastScore=round(last_score, 4),
                        lastTriggerAt=last_trigger_at,
                        lastTriggerScore=last_trigger_score,
                    )
                time.sleep(0.2)
                continue

            if rec_proc is None or rec_proc.poll() is not None:
                stop_rec()
                rec_proc = start_parecord(hop_samples)
                if rec_proc is None or rec_proc.stdout is None:
                    write_status(
                        running=True,
                        paused=True,
                        reason="parecord_missing",
                        modelLoaded=True,
                        device=str(device),
                        keyword=cfg["keyword"],
                        sound=cfg["sound"],
                        threshold=cfg["threshold"],
                    )
                    time.sleep(2.0)
                    continue
                ring[:] = 0.0
                hits = 0

            raw = rec_proc.stdout.read(hop_bytes)
            if not raw or len(raw) < hop_bytes:
                stop_rec()
                time.sleep(0.25)
                continue

            samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
            ring[:-hop_samples] = ring[hop_samples:]
            ring[-hop_samples:] = samples

            buf = ring
            rms = float(np.sqrt(np.mean(buf * buf)))
            if rms < cfg["minRms"]:
                hits = 0
                last_score = 0.0
            else:
                wav_chunk = torch.from_numpy(buf).unsqueeze(0).to(device)
                scores, _ = _score_keywords(model, wav_chunk, kws, device)
                prob = scores[0][1] if scores else 0.0
                last_score = prob

                if prob >= cfg["threshold"]:
                    hits += 1
                else:
                    hits = 0

                now = time.monotonic()
                if hits >= cfg["patience"] and (now - last_trigger) >= cfg["cooldown"]:
                    last_trigger = now
                    last_trigger_at = time.time()
                    last_trigger_score = round(prob, 4)
                    hits = 0
                    ring[:] = 0.0
                    holdoff_until = now + max(2.2, cfg["cooldown"])

                    sound_path = resolve_sound_path(cfg["sound"])
                    if sound_path:
                        _play_wake_sound(sound_path)

                    print(
                        f"[apsara-wakeword] TRIGGER 'Apsara' score={prob:.3f} sound={cfg['sound']}",
                        flush=True,
                    )
                    write_status(
                        running=True,
                        paused=True,
                        reason="triggered",
                        modelLoaded=True,
                        device=str(device),
                        keyword=cfg["keyword"],
                        sound=cfg["sound"],
                        threshold=cfg["threshold"],
                        lastScore=round(prob, 4),
                        lastTriggerAt=last_trigger_at,
                        lastTriggerScore=last_trigger_score,
                    )
                    stop_rec()
                    trigger_widget_open(cfg["autoStartVoice"], cfg["wakeGreeting"])
                    continue

            now = time.monotonic()
            if now - last_status_write >= 1.0:
                last_status_write = now
                write_status(
                    running=True,
                    paused=False,
                    reason="listening",
                    modelLoaded=True,
                    device=str(device),
                    keyword=cfg["keyword"],
                    sound=cfg["sound"],
                    threshold=cfg["threshold"],
                    lastScore=round(last_score, 4),
                    lastTriggerAt=last_trigger_at,
                    lastTriggerScore=last_trigger_score,
                )
    finally:
        stop_rec()
        write_status(running=False, paused=True, reason="stopped", modelLoaded=False)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Apsara Wake-Word Daemon")
    parser.add_argument("--cpu", action="store_true", help="Force CPU inference")
    parser.add_argument("--enroll", action="store_true", help="Re-enroll Apsara keyword template")
    parser.add_argument("--once-wav", type=Path, help="Score an audio file once and print JSON")
    parser.add_argument("--threshold", type=float, default=0.65)
    args = parser.parse_args()

    if args.enroll:
        device = select_device(force_cpu=args.cpu)
        model = load_model(resolve_checkpoint(), device)
        kw_path = ensure_keyword_file(model, device, force=True)
        print(json.dumps({"ok": True, "keyword": "Apsara", "path": str(kw_path)}))
        return 0

    if args.once_wav:
        res = score_wav_file(args.once_wav, threshold=args.threshold, cpu=args.cpu)
        print(json.dumps(res))
        return 0

    return run_daemon(cpu=args.cpu)


if __name__ == "__main__":
    sys.exit(main())
