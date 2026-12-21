import React, { useEffect, useId, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import './ApsaraWidget.css';
import './themes.css';
import SiriRobotCore from './SiriRobotCore';

const BACKEND_WS_URL =
  window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
    ? 'ws://localhost:3000'
    : 'wss://apsara-devshubh.devshubh.me';
const BACKEND_HTTP_URL = BACKEND_WS_URL.replace(/^ws/i, 'http');

const THEMES = [
  { name: 'Omarchy OS', class: 'omarchy' },
  { name: 'dark', class: 'dark' },
  { name: 'light', class: 'light' },
  { name: 'nightly', class: 'nightly' },
  { name: 'dracula', class: 'dracula' },
  { name: 'nord', class: 'nord' },
];

const DEFAULT_CU_MODELS = [
  { id: 'gemini-3.5-flash-lite', label: '3.5 Flash Lite' },
  { id: 'gemini-4-helium', label: '4 Helium' },
  { id: 'gemini-4-hydrogen', label: '4 Hydrogen' },
  { id: 'gemini-4-neon', label: '4 Neon' },
  { id: 'gemini-4-carbon', label: '4 Carbon' },
  { id: 'gemini-3.8-flash', label: '3.8 Flash' },
  { id: 'gemini-4-argon', label: '4 Argon' },
];

const DEFAULT_LIVE_MODELS = [
  { id: 'gemini-live-1', label: 'Gemini Live 1' },
  { id: 'gemini-live-duplex-1', label: 'Gemini Live Duplex 1' },
  { id: 'gemini-4-live', label: 'Gemini 4 Live' },
  { id: 'gemini-3.8-live-extended-thinking', label: '3.8 Live Thinking' },
  { id: 'gemini-3.8-live', label: '3.8 Live' },
  { id: 'gemini-3.1-flash-live-preview', label: '3.1 Live' },
];

const ApsaraWidget = () => {
  const settingsPanelId = useId();
  const autoGoalInputId = useId();
  const cuSelectId = useId();
  const voiceSelectId = useId();

  const [isConnected, setIsConnected] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [statusText, setStatusText] = useState('Talk to Apsara');
  const [currentTheme, setCurrentTheme] = useState(() => localStorage.getItem('apsara-theme') || 'omarchy');
  const [omarchyTheme, setOmarchyTheme] = useState(null);

  const [liveConfig, setLiveConfig] = useState({
    model: 'gemini-live-1',
    cuModel: 'gemini-3.5-flash-lite',
    activeModel: null,
    voice: 'Aoede',
    thinkingLevel: 'minimal',
    vadMode: 'auto',
  });
  const [liveModels, setLiveModels] = useState(DEFAULT_LIVE_MODELS);
  const [cuModels, setCuModels] = useState(DEFAULT_CU_MODELS);
  const [availableVoices, setAvailableVoices] = useState(['Aoede', 'Kore', 'Puck', 'Charon', 'Fenrir', 'Leda', 'Orus', 'Zephyr']);

  // Automation state (Stateful Graph Engine + Jev 2)
  const [automation, setAutomation] = useState({
    taskId: '',
    threadId: '',
    goal: '',
    status: 'idle',
    currentNode: 'idle',
    cuModel: 'gemini-3.5-flash-lite',
    monitor: '',
    jevCount: 0,
    takeControl: false,
    takeControlReason: '',
    thought: '',
    summary: '',
    error: null,
    steps: [],
    pendingGate: null,
    previewBase64: null,
  });
  const [showAutomationPanel, setShowAutomationPanel] = useState(false);
  const [showPreviewCard, setShowPreviewCard] = useState(true);
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);
  const [showCommandBar, setShowCommandBar] = useState(false);
  const [commandText, setCommandText] = useState('');
  const [isPttActive, setIsPttActive] = useState(false);
  const [transcriptTurns, setTranscriptTurns] = useState([]);
  const [showTranscript, setShowTranscript] = useState(false);

  const wsRef = useRef(null);
  const audioContextRef = useRef(null);
  const microphoneRef = useRef(null);
  const processorRef = useRef(null);
  const analyserRef = useRef(null);
  const playbackAnalyserRef = useRef(null);
  const playbackContextRef = useRef(null);
  const audioQueueRef = useRef([]);
  const nextPlayTimeRef = useRef(0);
  const scheduledSourcesRef = useRef([]);
  const animationFrameRef = useRef(null);
  const isMutedRef = useRef(false);
  const isListeningRef = useRef(false);
  const isPlayingRef = useRef(false);
  const playEpochRef = useRef(0);
  const processingAudioRef = useRef(false);
  const suppressAudioUntilRef = useRef(0);
  const lastLevelEmitRef = useRef(0);
  const settingsBtnRef = useRef(null);

  useEffect(() => {
    localStorage.setItem('apsara-theme', currentTheme);
  }, [currentTheme]);

  useEffect(() => {
    const bootstrap = async () => {
      const [snapRes, themeRes] = await Promise.allSettled([
        fetch(`${BACKEND_HTTP_URL}/api/snapshot`),
        fetch(`${BACKEND_HTTP_URL}/api/omarchy/theme`),
      ]);
      if (snapRes.status === 'fulfilled' && snapRes.value.ok) {
        const data = await snapRes.value.json();
        if (data.live?.config) setLiveConfig((prev) => ({ ...prev, ...data.live.config }));
        if (Array.isArray(data.live?.models)) setLiveModels(data.live.models);
        if (Array.isArray(data.live?.cuModels)) setCuModels(data.live.cuModels);
        if (Array.isArray(data.live?.voices)) setAvailableVoices(data.live.voices);
        if (data.automation) setAutomation((prev) => ({ ...prev, ...data.automation }));
      }
      if (themeRes.status === 'fulfilled' && themeRes.value.ok) {
        const t = await themeRes.value.json();
        if (t.success && t.theme) setOmarchyTheme(t.theme);
      }
    };
    bootstrap().catch(() => {});
  }, []);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setShowSettingsDrawer(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!showSettingsDrawer) return undefined;
    const onOutside = (e) => {
      const panel = document.getElementById(settingsPanelId);
      const btn = settingsBtnRef.current;
      if ((!panel || !panel.contains(e.target)) && (!btn || !btn.contains(e.target))) {
        setShowSettingsDrawer(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [showSettingsDrawer, settingsPanelId]);

  const appendTranscript = (role, badge, text) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    setShowTranscript(true);
    setTranscriptTurns((prev) => {
      const copy = prev.slice(-15);
      const last = copy[copy.length - 1];
      if (last && last.role === role && !last.final) {
        copy[copy.length - 1] = { ...last, text: clean };
        return copy;
      }
      return [...copy, { id: `${Date.now()}-${Math.random()}`, role, badge, text: clean, final: false }];
    });
  };

  const applyCuEvent = (msg) => {
    if (msg.type === 'automation_state' && msg.automation) {
      setAutomation((prev) => ({ ...prev, ...msg.automation }));
      if (['running', 'awaiting_approval', 'take_control'].includes(msg.automation.status)) {
        setShowAutomationPanel(true);
      }
      return;
    }
    if (msg.type === 'cu_started') {
      setShowAutomationPanel(true);
      setAutomation((prev) => ({
        ...prev,
        taskId: msg.taskId || '',
        threadId: msg.threadId || msg.taskId || '',
        goal: msg.goal || '',
        status: 'running',
        currentNode: msg.currentNode || 'perceive',
        jevCount: Number(msg.jevCount || 0),
        takeControl: false,
        takeControlReason: '',
        cuModel: msg.cuModel || prev.cuModel,
        monitor: msg.monitor || '',
        thought: '',
        summary: '',
        error: null,
        steps: Array.isArray(msg.steps) ? msg.steps : [],
        pendingGate: null,
        previewBase64: msg.preview || prev.previewBase64,
      }));
    } else if (msg.type === 'cu_cu_model' && msg.cuModel) {
      setAutomation((prev) => ({ ...prev, cuModel: msg.cuModel }));
    } else if (msg.type === 'cu_node') {
      setAutomation((prev) => ({
        ...prev,
        currentNode: msg.node || prev.currentNode,
        jevCount: msg.jevCount !== undefined ? Number(msg.jevCount) : prev.jevCount,
      }));
    } else if (msg.type === 'cu_thought') {
      setAutomation((prev) => ({ ...prev, thought: msg.text || prev.thought }));
    } else if (msg.type === 'cu_step') {
      setShowAutomationPanel(true);
      setAutomation((prev) => {
        const steps = [...prev.steps];
        const idx = steps.findIndex((s) => s.seq === msg.seq);
        const item = {
          seq: msg.seq,
          action: msg.action,
          source: msg.source || 'vision',
          intent: msg.intent || msg.action,
          argsSummary: msg.argsSummary || '',
          status: msg.status || 'running',
          error: msg.error || null,
        };
        if (idx >= 0) steps[idx] = item;
        else steps.push(item);
        return {
          ...prev,
          status: msg.status === 'running' ? 'running' : prev.status,
          currentNode: msg.status === 'running' ? 'act' : prev.currentNode,
          pendingGate: msg.status === 'running' ? null : prev.pendingGate,
          steps: steps.slice(-40),
        };
      });
    } else if (msg.type === 'cu_take_control') {
      const active = Boolean(msg.active);
      if (active) setShowAutomationPanel(true);
      setAutomation((prev) => ({
        ...prev,
        takeControl: active,
        takeControlReason: msg.reason || '',
        status: active ? 'take_control' : 'running',
        currentNode: active ? 'take_control' : 'perceive',
      }));
    } else if (msg.type === 'cu_preview' && msg.preview) {
      setAutomation((prev) => ({
        ...prev,
        previewBase64: msg.preview,
        monitor: msg.monitor || prev.monitor,
      }));
    } else if (msg.type === 'cu_gate') {
      setShowAutomationPanel(true);
      setAutomation((prev) => ({
        ...prev,
        status: 'awaiting_approval',
        currentNode: 'safety_gate',
        pendingGate: {
          gateId: msg.gateId,
          taskId: msg.taskId,
          action: msg.action,
          intent: msg.intent,
          explanation: msg.explanation,
        },
      }));
    } else if (msg.type === 'cu_done') {
      setAutomation((prev) => ({
        ...prev,
        status: msg.status || 'done',
        currentNode: msg.status || 'done',
        takeControl: false,
        takeControlReason: '',
        summary: msg.summary || msg.error || msg.status,
        error: msg.error || null,
        pendingGate: null,
        cuModel: msg.cuModel || prev.cuModel,
        previewBase64: msg.preview || prev.previewBase64,
      }));
    }
  };

  const handleBackendMessage = (message) => {
    if (
      [
        'automation_state',
        'cu_started',
        'cu_cu_model',
        'cu_node',
        'cu_thought',
        'cu_step',
        'cu_take_control',
        'cu_preview',
        'cu_gate',
        'cu_done',
      ].includes(message.type)
    ) {
      applyCuEvent(message);
      return;
    }

    switch (message.type) {
      case 'status':
        if (message.status === 'connected') setStatusText('Listening...');
        else if (message.status === 'failover' || message.status === 'reconnecting') {
          setStatusText(message.message || 'Switching model...');
        } else if (message.status === 'disconnected') {
          setIsPlaying(false);
        }
        break;
      case 'live_ready':
        if (message.config) setLiveConfig((prev) => ({ ...prev, ...message.config }));
        setStatusText('Listening...');
        break;
      case 'live_config':
        if (message.config) setLiveConfig((prev) => ({ ...prev, ...message.config }));
        if (Array.isArray(message.models)) setLiveModels(message.models);
        if (Array.isArray(message.cuModels)) setCuModels(message.cuModels);
        if (Array.isArray(message.voices)) setAvailableVoices(message.voices);
        break;
      case 'omarchy_theme':
        if (message.theme) setOmarchyTheme(message.theme);
        break;
      case 'transcript':
        if (message.role === 'user') suppressAudioUntilRef.current = 0;
        appendTranscript(message.role || 'assistant', message.role === 'user' ? 'YOU' : 'APSARA', message.text);
        break;
      case 'gemini_message':
        if (message.data?.data && performance.now() >= suppressAudioUntilRef.current) {
          addAudioToQueue(message.data.data);
        }
        if (message.data?.serverContent?.interrupted) {
          suppressAudioUntilRef.current = 0;
          stopAudioPlayback();
          setStatusText('Listening...');
        }
        if (message.data?.serverContent?.turnComplete) {
          suppressAudioUntilRef.current = 0;
          setIsPlaying(false);
        }
        break;
      case 'turn_complete':
        suppressAudioUntilRef.current = 0;
        setIsPlaying(false);
        isPlayingRef.current = false;
        setTranscriptTurns((prev) => prev.map((t) => ({ ...t, final: true })));
        break;
      case 'interrupted':
        suppressAudioUntilRef.current = 0;
        stopAudioPlayback();
        setStatusText('Listening...');
        break;
      case 'trigger_bye':
        stopVoice();
        break;
      case 'error':
        setStatusText(`Error: ${message.error || message.message}`);
        break;
      default:
        break;
    }
  };

  const initPlaybackContext = async () => {
    if (!playbackContextRef.current || playbackContextRef.current.state === 'closed') {
      playbackContextRef.current = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: 24000,
        latencyHint: 'interactive',
      });
      nextPlayTimeRef.current = 0;
      const analyser = playbackContextRef.current.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0;
      playbackAnalyserRef.current = analyser;
      analyser.connect(playbackContextRef.current.destination);
    }
    if (playbackContextRef.current.state === 'suspended') {
      await playbackContextRef.current.resume();
    }
    return playbackContextRef.current;
  };

  const addAudioToQueue = (base64Audio) => {
    audioQueueRef.current.push(base64Audio);
    if (!processingAudioRef.current) processAudioQueue();
  };

  const processAudioQueue = async () => {
    const myEpoch = playEpochRef.current;
    if (audioQueueRef.current.length === 0) {
      processingAudioRef.current = false;
      setIsPlaying(false);
      isPlayingRef.current = false;
      if (isListeningRef.current) setStatusText('Listening...');
      return;
    }
    processingAudioRef.current = true;
    setIsPlaying(true);
    isPlayingRef.current = true;
    setStatusText('Speaking...');

    await initPlaybackContext();
    if (myEpoch !== playEpochRef.current) {
      processingAudioRef.current = false;
      return;
    }

    const base64Audio = audioQueueRef.current.shift();
    if (base64Audio) {
      try {
        const binaryString = atob(base64Audio);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
        const audioBuffer = playbackContextRef.current.createBuffer(1, bytes.length / 2, 24000);
        const channelData = audioBuffer.getChannelData(0);
        const dataView = new DataView(bytes.buffer);
        for (let i = 0; i < channelData.length; i++) {
          channelData[i] = dataView.getInt16(i * 2, true) / 32768.0;
        }
        const source = playbackContextRef.current.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(playbackAnalyserRef.current || playbackContextRef.current.destination);
        const now = playbackContextRef.current.currentTime;
        if (nextPlayTimeRef.current <= now) nextPlayTimeRef.current = now + 0.01;
        const startAt = nextPlayTimeRef.current;
        source.start(startAt);
        const endTime = startAt + audioBuffer.duration;
        nextPlayTimeRef.current = endTime;
        scheduledSourcesRef.current = [
          ...scheduledSourcesRef.current.filter((item) => item.endTime > now),
          { source, endTime },
        ];
      } catch (err) {
        console.error('Audio decode error:', err);
      }
    }
    setTimeout(() => {
      if (myEpoch === playEpochRef.current) processAudioQueue();
    }, 5);
  };

  const stopAudioPlayback = () => {
    playEpochRef.current += 1;
    processingAudioRef.current = false;
    audioQueueRef.current = [];
    isPlayingRef.current = false;
    setIsPlaying(false);
    setAudioLevel(0);
    scheduledSourcesRef.current.forEach((item) => {
      try {
        item.source.stop();
      } catch {}
    });
    scheduledSourcesRef.current = [];
    if (playbackContextRef.current) {
      nextPlayTimeRef.current = playbackContextRef.current.currentTime;
    }
  };

  const startVisualization = () => {
    const draw = () => {
      if (!isListeningRef.current) {
        setAudioLevel(0);
        return;
      }
      animationFrameRef.current = requestAnimationFrame(draw);
      const isSpeaking = isPlayingRef.current;
      if (isMutedRef.current && !isSpeaking) {
        setAudioLevel(0);
        return;
      }
      const activeAnalyser = isSpeaking ? playbackAnalyserRef.current : analyserRef.current;
      if (!activeAnalyser) return;
      const arr = new Uint8Array(activeAnalyser.frequencyBinCount);
      activeAnalyser.getByteFrequencyData(arr);
      const avg = arr.reduce((acc, v) => acc + v, 0) / Math.max(1, arr.length * 255);
      const now = performance.now();
      if (now - lastLevelEmitRef.current > 45) {
        lastLevelEmitRef.current = now;
        setAudioLevel(Number(Math.min(1, avg * 2.6).toFixed(2)));
      }
    };
    draw();
  };

  const startMicrophone = async () => {
    const audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    audioContextRef.current = audioContext;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const microphone = audioContext.createMediaStreamSource(stream);
    microphoneRef.current = microphone;
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyserRef.current = analyser;
    microphone.connect(analyser);

    const processor = audioContext.createScriptProcessor(1024, 1, 1);
    processorRef.current = processor;
    const silentGain = audioContext.createGain();
    silentGain.gain.value = 0;
    microphone.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);

    processor.onaudioprocess = (e) => {
      if (isMutedRef.current) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const input = e.inputBuffer.getChannelData(0);
      const buf = new ArrayBuffer(input.length * 2);
      const view = new DataView(buf);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
      ws.send(JSON.stringify({ type: 'audio', data: btoa(String.fromCharCode(...new Uint8Array(buf))) }));
    };

    setIsListening(true);
    isListeningRef.current = true;
    startVisualization();
  };

  const stopMicrophone = () => {
    isListeningRef.current = false;
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (microphoneRef.current) {
      microphoneRef.current.disconnect();
      microphoneRef.current.mediaStream?.getTracks().forEach((t) => t.stop());
      microphoneRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    setIsListening(false);
  };

  const startVoice = async () => {
    try {
      setStatusText('Connecting...');
      await initPlaybackContext();
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(BACKEND_WS_URL);
        ws.onopen = () => {
          wsRef.current = ws;
          setIsConnected(true);
          resolve();
        };
        ws.onmessage = (event) => handleBackendMessage(JSON.parse(event.data));
        ws.onerror = (err) => reject(err);
        ws.onclose = () => {
          setIsConnected(false);
          setIsListening(false);
          setIsMicMuted(false);
          isMutedRef.current = false;
          setStatusText('Talk to Apsara');
          stopMicrophone();
          stopAudioPlayback();
        };
      });
      await startMicrophone();
      setStatusText('Listening...');
    } catch (err) {
      setStatusText('Connection error');
      console.error('Voice start error:', err);
    }
  };

  const stopVoice = () => {
    stopMicrophone();
    stopAudioPlayback();
    wsRef.current?.close();
    wsRef.current = null;
    if (playbackContextRef.current && playbackContextRef.current.state !== 'closed') {
      playbackContextRef.current.close().catch(() => {});
      playbackContextRef.current = null;
    }
    setIsConnected(false);
    setIsMicMuted(false);
    isMutedRef.current = false;
    setStatusText('Talk to Apsara');
  };

  const toggleMute = (e) => {
    e.stopPropagation();
    if (!isConnected) return;
    const next = !isMicMuted;
    setIsMicMuted(next);
    isMutedRef.current = next;
  };

  const handleUpdateConfig = async (patch, reconnect = true) => {
    setLiveConfig((prev) => ({ ...prev, ...patch }));
    fetch(`${BACKEND_HTTP_URL}/api/live/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => {});
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'set_live_config', config: patch, reconnect }));
    }
  };

  const handleRunCommand = async (e) => {
    e.preventDefault();
    const goal = commandText.trim();
    if (!goal) return;
    setCommandText('');

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'text', text: goal }));
      appendTranscript('user', 'YOU', goal);
      return;
    }

    setShowAutomationPanel(true);
    try {
      const res = await fetch(`${BACKEND_HTTP_URL}/api/automation/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal, model: liveConfig.cuModel }),
      });
      const data = await res.json();
      if (data.success && data.automation) {
        setAutomation((prev) => ({ ...prev, ...data.automation }));
      }
    } catch (err) {
      setAutomation((prev) => ({ ...prev, status: 'error', error: err.message }));
    }
  };

  const handleStopTask = async () => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'stop_automation' }));
    } else {
      await fetch(`${BACKEND_HTTP_URL}/api/automation/stop`, { method: 'POST' }).catch(() => {});
    }
  };

  const handleReplyGate = async (gateId, approved) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'automation_gate_reply', gateId, approved }));
    } else {
      await fetch(`${BACKEND_HTTP_URL}/api/automation/gate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gateId, approved }),
      }).catch(() => {});
    }
  };

  const handleTakeControl = async () => {
    const reason = 'Web UI requested Take Control';
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'take_control', reason }));
    } else {
      await fetch(`${BACKEND_HTTP_URL}/api/automation/take-control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      }).catch(() => {});
    }
  };

  const handleHandBack = async () => {
    const note = 'Web UI handed control back to Gemini';
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'hand_back_control', note }));
    } else {
      await fetch(`${BACKEND_HTTP_URL}/api/automation/hand-back`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note }),
      }).catch(() => {});
    }
  };

  const isRunning = ['running', 'awaiting_approval', 'take_control'].includes(automation.status);
  const modelLabel = (liveConfig.activeModel || liveConfig.model || 'gemini-4-live')
    .replace('gemini-', '')
    .replace('-flash-live-preview', '');
  const omarchyStyleVars = currentTheme === 'omarchy' && omarchyTheme?.cssVars ? omarchyTheme.cssVars : undefined;

  useEffect(() => {
    return () => stopVoice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={`apsara-widget theme-${currentTheme}`} style={omarchyStyleVars}>
      {/* Live Automation Trace Card (Goal + Preview + Gate + Step Log) */}
      {showAutomationPanel && (automation.goal || automation.steps.length > 0 || automation.pendingGate) && (
        <section className="automation-panel" aria-label="Desktop automation progress" onClick={(e) => e.stopPropagation()}>
          <div className="automation-header">
            <span className={`automation-badge status-${automation.status}`}>
              {automation.status === 'take_control'
                ? 'TAKE CONTROL'
                : automation.status === 'running'
                  ? `${String(automation.currentNode || 'ACTING').toUpperCase()} (${automation.steps.length})`
                  : automation.status === 'awaiting_approval'
                    ? 'APPROVAL NEEDED'
                    : automation.status.toUpperCase()}
            </span>
            <span className="automation-meta">
              {String(automation.cuModel || 'gemini-3.5-flash-lite').replace('gemini-', '')}
              {automation.jevCount > 0 ? ` • JEV:${automation.jevCount}` : ''}
              {automation.monitor ? ` • ${automation.monitor}` : ''}
            </span>
            {automation.previewBase64 && (
              <button
                type="button"
                className="activity-chip"
                onClick={() => setShowPreviewCard((v) => !v)}
                aria-expanded={showPreviewCard}
              >
                {showPreviewCard ? 'Hide Preview' : 'Preview'}
              </button>
            )}
            {automation.status === 'running' && (
              <button type="button" className="cu-take-control-btn" onClick={handleTakeControl}>
                Take Control
              </button>
            )}
            {isRunning ? (
              <button type="button" className="agent-cancel-btn" onClick={handleStopTask}>
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="activity-chip close"
                aria-label="Hide automation panel"
                onClick={() => setShowAutomationPanel(false)}
              >
                ✕
              </button>
            )}
          </div>

          {automation.goal && <div className="automation-goal">{automation.goal}</div>}

          {automation.status === 'take_control' && (
            <div className="cu-take-control-card" role="status">
              <div className="cu-gate-title">Human Control Active — act on screen, then hand back</div>
              {automation.takeControlReason && (
                <div className="cu-gate-desc">{automation.takeControlReason}</div>
              )}
              <button type="button" className="cu-gate-approve" onClick={handleHandBack}>
                Hand Back to Gemini
              </button>
            </div>
          )}

          {automation.pendingGate && (
            <div className="cu-gate-card" role="alert">
              <div className="cu-gate-title">Approve action: {automation.pendingGate.intent}</div>
              {automation.pendingGate.explanation && (
                <div className="cu-gate-desc">{automation.pendingGate.explanation}</div>
              )}
              <div className="cu-gate-actions">
                <button
                  type="button"
                  className="cu-gate-deny"
                  onClick={() => handleReplyGate(automation.pendingGate.gateId, false)}
                >
                  Deny
                </button>
                <button
                  type="button"
                  className="cu-gate-approve"
                  onClick={() => handleReplyGate(automation.pendingGate.gateId, true)}
                >
                  Approve
                </button>
              </div>
            </div>
          )}

          {showPreviewCard && automation.previewBase64 && (
            <img
              className="cu-preview-img"
              src={`data:image/jpeg;base64,${automation.previewBase64}`}
              alt="What Gemini sees on desktop"
            />
          )}

          {automation.steps.length > 0 && (
            <ul className="cu-step-list">
              {automation.steps.slice(-8).map((step) => {
                const src = step.source || 'vision';
                const tag = src === 'jev' ? 'JEV' : src === 'os' ? 'OS' : src === 'human' ? 'H' : 'CU';
                return (
                  <li key={step.seq} className={`cu-step-row status-${step.status}`}>
                    <span className="cu-step-icon" aria-hidden="true">
                      {step.status === 'done' ? '✓' : step.status === 'error' ? '!' : '…'}
                    </span>
                    <span className={`cu-step-source source-${src}`}>{tag}</span>
                    <span className="cu-step-intent">
                      #{step.seq} {step.intent}
                    </span>
                    {step.argsSummary && <code className="cu-step-args">{step.argsSummary}</code>}
                  </li>
                );
              })}
            </ul>
          )}

          {automation.summary && !isRunning && (
            <div className={`cu-outcome status-${automation.status}`}>{automation.summary}</div>
          )}
        </section>
      )}

      {/* Compact Voice Transcript Card */}
      {showTranscript && transcriptTurns.length > 0 && (
        <div className="activity-card" role="region" aria-live="polite" aria-label="Voice transcript">
          <div className="activity-card-header">
            <span className="activity-badge">VOICE</span>
            <div className="activity-header-spacer" />
            <button type="button" className="activity-chip close" aria-label="Hide transcript" onClick={() => setShowTranscript(false)}>
              ✕
            </button>
          </div>
          <div className="activity-scroll">
            {transcriptTurns.map((t) => (
              <div key={t.id} className={`activity-turn role-${t.role}`}>
                {t.badge && <span className="activity-turn-badge">{t.badge}</span>}
                <span className="activity-turn-text">{t.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Inline Automation Command / Push-to-Talk Bar */}
      {(showCommandBar || liveConfig.vadMode === 'manual') && (
        <form className="quick-text-bar" onSubmit={handleRunCommand}>
          {liveConfig.vadMode === 'manual' && isConnected && (
            <button
              type="button"
              className={`ptt-hold-button ${isPttActive ? 'active' : ''}`}
              aria-pressed={isPttActive}
              onPointerDown={() => {
                setIsPttActive(true);
                wsRef.current?.send(JSON.stringify({ type: 'activity_start' }));
              }}
              onPointerUp={() => {
                setIsPttActive(false);
                wsRef.current?.send(JSON.stringify({ type: 'activity_end' }));
              }}
            >
              {isPttActive ? 'Speaking...' : 'Hold PTT'}
            </button>
          )}
          <label htmlFor={autoGoalInputId} className="visually-hidden">
            Desktop automation instruction
          </label>
          <input
            id={autoGoalInputId}
            type="text"
            className="quick-text-input"
            value={commandText}
            onChange={(e) => setCommandText(e.target.value)}
            placeholder={isConnected ? 'Tell Live voice what to do...' : 'Tell Apsara what to automate on screen...'}
          />
          <button type="submit" className="quick-text-send" disabled={!commandText.trim()}>
            {isConnected ? 'Send' : 'Run'}
          </button>
        </form>
      )}

      {/* Main Floating Siri-Robot Automation Pill */}
      <div className="widget-panel">
        <div className="visualizer-container">
          <SiriRobotCore
            isConnected={isConnected}
            isListening={isListening}
            isSpeaking={isPlaying}
            isThinking={isRunning}
            isMuted={isMicMuted}
            audioLevel={audioLevel}
            size={54}
            onClick={() => (isConnected ? stopVoice() : startVoice())}
            title={isConnected ? 'Stop Apsara Voice' : 'Start Apsara Voice Automation'}
          />
        </div>

        <div className="widget-content">
          <span className="widget-text">
            {isRunning ? `Acting (${automation.steps.length})` : statusText}
          </span>
          <span className="widget-model-chip">
            {modelLabel} • {String(automation.cuModel || liveConfig.cuModel).replace('gemini-', '')}
          </span>
        </div>

        <button
          type="button"
          className={`mute-button ${isMicMuted ? 'muted' : ''}`}
          aria-pressed={isMicMuted}
          aria-label={isMicMuted ? 'Unmute microphone' : 'Mute microphone'}
          onClick={toggleMute}
        >
          {isMicMuted ? '🔇' : '🎙️'}
        </button>

        <button
          type="button"
          className={`text-toggle-button ${showAutomationPanel ? 'active' : ''}`}
          aria-expanded={showAutomationPanel}
          aria-label="Toggle automation log"
          onClick={() => setShowAutomationPanel((v) => !v)}
        >
          ⚡
        </button>

        <button
          type="button"
          className={`text-toggle-button ${showCommandBar ? 'active' : ''}`}
          aria-expanded={showCommandBar}
          aria-label="Toggle command input"
          onClick={() => setShowCommandBar((v) => !v)}
        >
          💬
        </button>

        <button
          ref={settingsBtnRef}
          type="button"
          className={`live-agents-button ${showSettingsDrawer ? 'active' : ''}`}
          aria-expanded={showSettingsDrawer}
          aria-controls={settingsPanelId}
          aria-label="Automation settings"
          onClick={() => setShowSettingsDrawer((v) => !v)}
        >
          ⚙
        </button>

        <button
          type="button"
          className="end-button"
          onClick={() => (isConnected ? stopVoice() : startVoice())}
        >
          {isConnected ? 'End' : 'Start'}
        </button>
      </div>

      {/* Minimal Settings Popover */}
      {showSettingsDrawer &&
        ReactDOM.createPortal(
          <div className={`apsara-widget theme-${currentTheme}`} style={omarchyStyleVars}>
            <div id={settingsPanelId} className="live-agents-panel" role="dialog" aria-label="Apsara automation settings">
              <div className="live-settings-body">
                <div className="setting-group">
                  <span className="setting-label">Voice Live Model</span>
                  <div className="chip-grid">
                    {liveModels.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        aria-pressed={liveConfig.model === m.id}
                        className={`choice-chip ${liveConfig.model === m.id ? 'active' : ''}`}
                        onClick={() => handleUpdateConfig({ model: m.id }, true)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="setting-group">
                  <span className="setting-label">Live Reasoning (Speak While Acting)</span>
                  <div className="chip-grid">
                    {['minimal', 'low', 'medium', 'high'].map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        aria-pressed={liveConfig.thinkingLevel === lvl}
                        className={`choice-chip ${liveConfig.thinkingLevel === lvl ? 'active' : ''}`}
                        onClick={() => handleUpdateConfig({ thinkingLevel: lvl }, true)}
                      >
                        {lvl.charAt(0).toUpperCase() + lvl.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="setting-row-2col">
                  <div className="setting-group">
                    <label className="setting-label" htmlFor={cuSelectId}>
                      Working Model (Hybrid)
                    </label>
                    <select
                      id={cuSelectId}
                      className="setting-select"
                      value={liveConfig.cuModel || 'gemini-3.5-flash-lite'}
                      onChange={(e) => handleUpdateConfig({ cuModel: e.target.value }, false)}
                    >
                      {cuModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="setting-group">
                    <label className="setting-label" htmlFor={voiceSelectId}>
                      Voice
                    </label>
                    <select
                      id={voiceSelectId}
                      className="setting-select"
                      value={liveConfig.voice || 'Aoede'}
                      onChange={(e) => handleUpdateConfig({ voice: e.target.value }, true)}
                    >
                      {availableVoices.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="setting-group">
                  <span className="setting-label">Theme</span>
                  <div className="chip-grid">
                    {THEMES.map((t) => (
                      <button
                        key={t.class}
                        type="button"
                        aria-pressed={currentTheme === t.class}
                        className={`choice-chip ${currentTheme === t.class ? 'active' : ''}`}
                        onClick={() => setCurrentTheme(t.class)}
                      >
                        {t.name}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

export default ApsaraWidget;
