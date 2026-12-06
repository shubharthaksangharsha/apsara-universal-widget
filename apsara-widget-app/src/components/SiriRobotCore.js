import React, { useEffect, useRef } from 'react';
import './SiriRobotCore.css';

/**
 * SiriRobotCore
 *
 * Blends Apple Siri's layered iridescent plasma rings & sine-ribbon waveform
 * with Shubharthak's animated Pixel Robot (`mysecondwebsite/robot-sprites`).
 *
 * Supports interactive states:
 *   idle | listening | speaking | thinking | muted | wave | goodbye | disconnected
 */
const PALETTES = {
  speaking: [
    { color: 'rgba(56, 189, 248, 0.78)', amp: 1.0, freq: 2.4, speed: 0.085, phase: 0 },
    { color: 'rgba(236, 72, 153, 0.72)', amp: 0.85, freq: 3.1, speed: -0.065, phase: 2.1 },
    { color: 'rgba(167, 139, 250, 0.72)', amp: 0.75, freq: 1.9, speed: 0.055, phase: 4.2 },
  ],
  listening: [
    { color: 'rgba(34, 211, 238, 0.78)', amp: 0.9, freq: 2.2, speed: 0.065, phase: 0 },
    { color: 'rgba(52, 211, 153, 0.72)', amp: 0.78, freq: 2.8, speed: -0.05, phase: 1.8 },
    { color: 'rgba(99, 102, 241, 0.65)', amp: 0.68, freq: 1.7, speed: 0.045, phase: 3.6 },
  ],
  thinking: [
    { color: 'rgba(250, 204, 21, 0.75)', amp: 0.8, freq: 2.6, speed: 0.09, phase: 0.4 },
    { color: 'rgba(168, 85, 247, 0.75)', amp: 0.7, freq: 3.2, speed: -0.08, phase: 2.4 },
    { color: 'rgba(56, 189, 248, 0.65)', amp: 0.6, freq: 2.0, speed: 0.06, phase: 4.1 },
  ],
  idle: [
    { color: 'rgba(56, 189, 248, 0.36)', amp: 0.35, freq: 1.8, speed: 0.025, phase: 0 },
    { color: 'rgba(168, 85, 247, 0.32)', amp: 0.28, freq: 2.3, speed: -0.02, phase: 2.0 },
  ],
};

function deriveRobotPose({ pose, isSpeaking, isListening, isThinking, isMuted, isConnected }) {
  if (pose && pose !== 'auto') return pose;
  if (!isConnected) return 'idle';
  if (isMuted && !isSpeaking) return 'shh';
  if (isThinking) return 'thinking';
  if (isSpeaking) return 'speaking';
  if (isListening) return 'listen';
  return 'idle';
}

export default function SiriRobotCore({
  isConnected = false,
  isListening = false,
  isSpeaking = false,
  isThinking = false,
  isMuted = false,
  pose = 'auto',
  audioLevel = 0,
  size = 54,
  onClick,
  title = 'Toggle Apsara Voice',
}) {
  const canvasRef = useRef(null);
  const levelRef = useRef(audioLevel);
  const stateRef = useRef('idle');

  const derivedPose = deriveRobotPose({
    pose,
    isSpeaking,
    isListening,
    isThinking,
    isMuted,
    isConnected,
  });

  const visualState = isSpeaking
    ? 'speaking'
    : isThinking
      ? 'thinking'
      : isListening && !isMuted
        ? 'listening'
        : isMuted
          ? 'muted'
          : isConnected
            ? 'idle'
            : 'disconnected';

  levelRef.current = Math.max(0, Math.min(1, Number(audioLevel) || 0));
  stateRef.current = visualState;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = size * dpr;
    canvas.width = px;
    canvas.height = px;

    let rafId = null;
    let tick = 0;
    let smoothedLevel = 0;

    const draw = () => {
      const target = levelRef.current;
      smoothedLevel += (target - smoothedLevel) * 0.28;

      const currentMode = stateRef.current;
      const waves = PALETTES[currentMode] || PALETTES.idle;

      ctx.clearRect(0, 0, px, px);

      const cx = px / 2;
      const cy = px / 2;
      const baseR = px * 0.41;

      const activityBoost =
        currentMode === 'speaking'
          ? 0.38 + smoothedLevel * 0.62
          : currentMode === 'listening'
            ? 0.24 + smoothedLevel * 0.72
            : currentMode === 'thinking'
              ? 0.42
              : 0.12;

      ctx.save();
      ctx.globalCompositeOperation = 'screen';

      for (const w of waves) {
        ctx.beginPath();
        const steps = 48;
        for (let i = 0; i <= steps; i++) {
          const theta = (i / steps) * Math.PI * 2;
          const harmonic =
            Math.sin(theta * w.freq + tick * w.speed * 14 + w.phase) *
            Math.cos(theta * 1.5 - tick * w.speed * 6);
          const displacement = harmonic * px * 0.055 * w.amp * activityBoost;
          const r = baseR + displacement;
          const x = cx + Math.cos(theta) * r;
          const y = cy + Math.sin(theta) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.strokeStyle = w.color;
        ctx.lineWidth = Math.max(1.5, px * 0.032);
        ctx.stroke();
      }

      ctx.restore();

      if (!reducedMotion) {
        tick += 0.12;
        rafId = window.requestAnimationFrame(draw);
      }
    };

    draw();

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [size]);

  const mouthScale = isSpeaking
    ? (0.45 + Math.min(1, levelRef.current * 1.25) * 0.85).toFixed(2)
    : '0.35';

  return (
    <button
      type="button"
      className={`siri-robot-core state-${visualState}`}
      style={{ '--sr-size': `${size}px`, '--mouth-level': mouthScale }}
      onClick={onClick}
      aria-label={title}
      title={title}
      data-pose={derivedPose}
      data-connected={isConnected ? 'true' : 'false'}
    >
      {/* Layered Siri plasma outer halo */}
      <span className="siri-plasma-ring" aria-hidden="true" />
      <span className="siri-plasma-glow" aria-hidden="true" />

      {/* Organic multi-ribbon Siri wave ring */}
      <canvas ref={canvasRef} className="siri-wave-canvas" aria-hidden="true" />

      {/* Dark frosted lens containing the animated Pixel Robot */}
      <span className="siri-glass-lens" aria-hidden="true">
        <span className={`sr-robot pose-${derivedPose}`}>
          <span className="sr-antenna">
            <span className="sr-antenna-tip" />
          </span>

          <span className="sr-ear sr-ear-left" />
          <span className="sr-ear sr-ear-right" />

          <span className="sr-head">
            <span className="sr-eyes">
              <span className="sr-eye sr-eye-left" />
              <span className="sr-eye sr-eye-right" />
            </span>
            <span className="sr-mouth">
              <span className="sr-mouth-bar sr-bar-1" />
              <span className="sr-mouth-bar sr-bar-2" />
              <span className="sr-mouth-bar sr-bar-3" />
            </span>
          </span>

          <span className="sr-body">
            <span className="sr-body-core" />
          </span>

          <span className="sr-arm sr-arm-left" />
          <span className="sr-arm sr-arm-right" />
        </span>
      </span>
    </button>
  );
}
