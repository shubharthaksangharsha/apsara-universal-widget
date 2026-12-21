import QtQuick
import QtQuick.Layouts
import QtQuick.Controls
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons as Commons

Item {
  id: root

  // Required Omarchy shell overlay plugin interface
  property var shell: null
  property var manifest: null
  property bool opened: false

  property string widgetTheme: "omarchy"
  property var widgetThemes: [
    { id: "omarchy", label: "Omarchy OS", bg: "", border: "", text: "" },
    { id: "vegeta", label: "Vegeta Ego", bg: "#eb090d1a", border: "#a855f7", text: "#e6f1ff" },
    { id: "auz", label: "Auz Amber", bg: "#eb13110d", border: "#f59e0b", text: "#fef3c7" },
    { id: "swiss", label: "Signal Swiss", bg: "#eb140b0b", border: "#ef4444", text: "#fef2f2" },
    { id: "stripe", label: "Stripe Mesh", bg: "#eb0d1021", border: "#6366f1", text: "#e0e7ff" },
    { id: "linear", label: "Linear Dark", bg: "#eb0b0c10", border: "#38bdf8", text: "#f1f5f9" }
  ]
  readonly property var activeThemeObj: {
    for (var i = 0; i < widgetThemes.length; i++) {
      if (widgetThemes[i].id === widgetTheme) return widgetThemes[i]
    }
    return widgetThemes[0]
  }
  readonly property color surfaceBg: activeThemeObj.bg !== "" ? activeThemeObj.bg : Commons.Color.menu.background
  readonly property color surfaceBorder: activeThemeObj.border !== "" ? activeThemeObj.border : Commons.Color.menu.border
  readonly property color surfaceText: activeThemeObj.text !== "" ? activeThemeObj.text : Commons.Color.menu.text
  readonly property int panelRadius: Math.max(8, Commons.Style.cornerRadius)

  readonly property string ctlScriptPath: {
    var raw = Qt.resolvedUrl("apsara_ctl.py").toString()
    if (raw.startsWith("file://")) return raw.slice(7)
    return raw
  }

  // Runtime state synced with apsara_ctl.py daemon
  property bool backendOnline: true
  property bool voiceConnected: false
  property bool voiceConnecting: false
  property bool voiceListening: false
  property bool voiceSpeaking: false
  property bool micMuted: false
  property bool thinkingActive: false
  property real audioLevel: 0.0
  property string statusText: "Talk to Apsara"

  property string activeModel: "gemini-live-1"
  property string configuredModel: "gemini-live-1"
  property string configuredVoice: "Aoede"
  property string cuModel: "gemini-3.5-flash-lite"
  property string vadMode: "auto"
  property string thinkingLevel: "minimal"
  property bool includeThoughts: true
  property bool proactiveAudio: true
  property string speechSpeed: "1.0"
  property var speechSpeeds: ["0.75", "1.0", "1.25", "1.5", "1.75", "2.0"]
  readonly property bool supportsSpeechSpeed: {
    var m = String(root.configuredModel || "").toLowerCase()
    return m.indexOf("gemini-live-1") !== -1 || m.indexOf("gemini-live-duplex-1") !== -1 || m.indexOf("3.1-flash-live") !== -1
  }

  property bool wakewordEnabled: true
  property bool wakewordGreeting: true
  property bool wakewordRunning: false
  property bool wakewordPaused: false
  property string wakewordReason: ""
  property string wakewordSound: "play.wav"
  property real wakewordThreshold: 0.65
  property string wakewordMicLabel: ""
  property string wakewordSpeakerLabel: ""
  property string audioMicName: ""
  property string audioMicLabel: ""
  property string audioSpeakerName: ""
  property string audioSpeakerLabel: ""
  property string voiceMicLabel: ""
  property bool aecActive: false
  property bool audioDucking: true
  property int duckVolumePct: 20
  property int duckedCount: 0
  property var audioSources: []
  property var audioSinks: []
  property var usageSummary: ({ totalTokensToday: 0, totalRequestsToday: 0, dailyTokenBudget: 1000000, byModel: {}, keys: [] })
  property var wakewordSounds: [
    { id: "play.wav", label: "Steam: play.wav" },
    { id: "chime_play.wav", label: "Chime: chime_play.wav" }
  ]

  property var liveModels: [
    { id: "gemini-live-1", label: "Gemini Live 1" },
    { id: "gemini-live-duplex-1", label: "Gemini Live Duplex 1" },
    { id: "gemini-4-live", label: "Gemini 4 Live" },
    { id: "gemini-3.8-live-extended-thinking", label: "3.8 Live Thinking" },
    { id: "gemini-3.8-live", label: "3.8 Live" },
    { id: "gemini-3.1-flash-live-preview", label: "3.1 Live" }
  ]
  property var cuModels: [
    { id: "gemini-3.5-flash-lite", label: "3.5 Flash Lite" },
    { id: "gemini-4-helium", label: "4 Helium" },
    { id: "gemini-4-hydrogen", label: "4 Hydrogen" },
    { id: "gemini-4-neon", label: "4 Neon" },
    { id: "gemini-4-carbon", label: "4 Carbon" },
    { id: "gemini-3.8-flash", label: "3.8 Flash" },
    { id: "gemini-4-argon", label: "4 Argon" }
  ]
  property var availableVoices: ["Aoede", "Kore", "Puck", "Charon", "Fenrir", "Leda", "Orus", "Zephyr"]

  // Computer Use Automation State (Stateful Graph Engine + Jev 2)
  property string cuTaskId: ""
  property string cuThreadId: ""
  property string cuGoal: ""
  property string cuStatus: "idle" // idle | running | awaiting_approval | take_control | done | error | stopped | blocked | limit
  property string cuNode: "idle" // perceive | reason | safety_gate | take_control | act | done
  property int cuJevCount: 0
  property string cuTakeControlReason: ""
  property string cuMonitor: ""
  property string cuThought: ""
  property string cuSummary: ""
  property string cuPreviewDataUri: ""
  property var pendingGate: null // null or { gateId, action, intent, explanation }

  // UI toggles
  property bool minimized: false
  property bool showTextBar: false
  property bool showDrawer: false
  property bool showAutomationCard: false
  property bool showPreviewThumb: true
  property bool pttPressed: false

  // Streaming voice transcript state
  property string activityBadge: ""
  property string activityText: ""
  property bool showTranscriptCard: false
  property bool transcriptPinned: true
  property bool transcriptExpanded: false
  property bool transcriptHovered: false
  property bool streamActive: false
  property string openTurnRole: ""
  property bool _programmaticScroll: false
  property var _pendingCtl: []
  property bool _ctlReady: false

  signal transcriptUpdated()

  readonly property bool automationRunning: root.cuStatus === "running" || root.cuStatus === "awaiting_approval" || root.cuStatus === "take_control"
  readonly property bool daemonNeeded: root.opened || root.voiceConnected || root.voiceConnecting || root.automationRunning || root.thinkingActive

  onDaemonNeededChanged: {
    if (daemonNeeded) {
      ctlIdleTimer.stop()
    } else if (ctlProc.running) {
      ctlIdleTimer.restart()
    }
  }

  function flushPendingCtl() {
    root._ctlReady = true
    ctlFlushTimer.stop()
    if (root._pendingCtl.length > 0 && ctlProc.running) {
      var queued = root._pendingCtl
      root._pendingCtl = []
      for (var i = 0; i < queued.length; i++) {
        ctlProc.write(queued[i])
      }
    }
  }

  function open(payloadJson) {
    panelUnloadTimer.stop()
    root.opened = true
    root.minimized = false
    root.showDrawer = false
    root.showAutomationCard = false
    root.showTextBar = false
    var alreadyRunning = ctlProc.running
    sendCtl({ cmd: "set_ui_open", open: true })
    if (alreadyRunning) {
      sendCtl({ cmd: "refresh_state" })
    }
    if (root.showTranscriptCard && transcriptModel.count > 0) {
      activityHideTimer.restart()
    }
    if (payloadJson && String(payloadJson).trim() !== "") {
      try {
        var payload = JSON.parse(payloadJson)
        if (payload.tab === "settings" || payload.tab === "live") {
          root.showDrawer = true
        }
        if (payload.minimized !== undefined) {
          root.minimized = Boolean(payload.minimized)
        }
        if (payload.voice) {
          sendCtl({ cmd: "start_voice", wakeGreeting: Boolean(payload.wakeGreeting) })
        } else if (payload.stopVoice) {
          sendCtl({ cmd: "stop_voice" })
        }
        if (payload.goal || payload.text) {
          sendCtl({ cmd: "run_automation", goal: String(payload.goal || payload.text), model: root.cuModel })
        }
      } catch (e) {
        // Ignore non-JSON payload
      }
    }
  }

  function close() {
    root.opened = false
    root.minimized = false
    root.showDrawer = false
    root.showAutomationCard = false
    root.showTextBar = false
    activityHideTimer.stop()
    panelUnloadTimer.restart()
    if (ctlProc.running) {
      sendCtl({ cmd: "set_ui_open", open: false })
    }
  }

  function dismiss() {
    close()
  }

  function toggle() {
    if (root.opened) close()
    else open("")
  }

  function sendCtl(obj) {
    var line = JSON.stringify(obj) + "\n"
    if (!ctlProc.running) {
      root._ctlReady = false
      root._pendingCtl.push(line)
      ctlProc.running = true
      ctlFlushTimer.restart()
      return
    }
    if (!root._ctlReady) {
      root._pendingCtl.push(line)
      if (!ctlFlushTimer.running) ctlFlushTimer.restart()
      return
    }
    ctlProc.write(line)
  }

  function toggleVoice() {
    if (root.voiceConnected || root.voiceConnecting) {
      sendCtl({ cmd: "stop_voice" })
    } else {
      sendCtl({ cmd: "start_voice" })
    }
  }

  function upsertCuStep(stepObj) {
    if (!stepObj) return
    var seq = Number(stepObj.seq || (cuStepsModel.count + 1))
    var row = {
      seq: seq,
      action: String(stepObj.action || "step"),
      stepSource: String(stepObj.source || "vision"),
      intent: String(stepObj.intent || stepObj.action || ""),
      argsSummary: String(stepObj.argsSummary || ""),
      stepStatus: String(stepObj.status || "running"),
      errorText: String(stepObj.error || "")
    }
    for (var i = 0; i < cuStepsModel.count; i++) {
      if (cuStepsModel.get(i).seq === seq) {
        cuStepsModel.set(i, row)
        return
      }
    }
    cuStepsModel.append(row)
    if (cuStepsModel.count > 40) {
      cuStepsModel.remove(0)
    }
  }

  function applyAutomationSnapshot(auto) {
    if (!auto || typeof auto !== "object") return
    root.cuTaskId = String(auto.taskId || "")
    root.cuThreadId = String(auto.threadId || auto.taskId || "")
    root.cuGoal = String(auto.goal || "")
    root.cuStatus = String(auto.status || "idle")
    root.cuNode = String(auto.currentNode || root.cuStatus || "idle")
    root.cuJevCount = Number(auto.jevCount || 0)
    root.cuTakeControlReason = String(auto.takeControlReason || "")
    root.cuModel = String(auto.cuModel || root.cuModel)
    root.cuMonitor = String(auto.monitor || "")
    root.cuThought = String(auto.thought || "")
    root.cuSummary = String(auto.summary || auto.error || "")
    root.pendingGate = auto.pendingGate || null
    if (auto.previewBase64) {
      root.cuPreviewDataUri = "data:image/jpeg;base64," + auto.previewBase64
    }
    if (Array.isArray(auto.steps)) {
      cuStepsModel.clear()
      for (var i = 0; i < auto.steps.length; i++) {
        upsertCuStep(auto.steps[i])
      }
    }
    if (root.cuGoal !== "" && (root.cuStatus === "running" || root.cuStatus === "awaiting_approval" || root.cuStatus === "take_control")) {
      root.showAutomationCard = true
    }
  }

  function handleCuEvent(payload) {
    if (!payload || typeof payload !== "object") return
    var t = payload.type
    if (t === "automation_state") {
      applyAutomationSnapshot(payload.automation)
      return
    }
    if (t === "cu_started") {
      root.cuTaskId = String(payload.taskId || "")
      root.cuThreadId = String(payload.threadId || payload.taskId || "")
      root.cuGoal = String(payload.goal || "")
      root.cuStatus = "running"
      root.cuNode = String(payload.currentNode || "perceive")
      root.cuJevCount = Number(payload.jevCount || 0)
      root.cuTakeControlReason = ""
      root.cuMonitor = String(payload.monitor || "")
      root.cuThought = ""
      root.cuSummary = ""
      root.pendingGate = null
      cuStepsModel.clear()
      if (payload.cuModel) root.cuModel = String(payload.cuModel)
      if (payload.preview) root.cuPreviewDataUri = "data:image/jpeg;base64," + payload.preview
      root.showAutomationCard = true
    } else if (t === "cu_cu_model" && payload.cuModel) {
      root.cuModel = String(payload.cuModel)
    } else if (t === "cu_node") {
      root.cuNode = String(payload.node || root.cuNode)
      if (payload.jevCount !== undefined) root.cuJevCount = Number(payload.jevCount)
    } else if (t === "cu_thought") {
      root.cuThought = String(payload.text || "")
    } else if (t === "cu_step") {
      upsertCuStep(payload)
      if (payload.status === "running") {
        root.cuStatus = "running"
        root.cuNode = "act"
        root.pendingGate = null
      }
      root.showAutomationCard = true
    } else if (t === "cu_take_control") {
      var active = Boolean(payload.active)
      root.cuTakeControlReason = String(payload.reason || "")
      if (active) {
        root.cuStatus = "take_control"
        root.cuNode = "take_control"
        root.showAutomationCard = true
      } else {
        root.cuStatus = "running"
        root.cuNode = "perceive"
      }
    } else if (t === "cu_preview" && payload.preview) {
      root.cuPreviewDataUri = "data:image/jpeg;base64," + payload.preview
      if (payload.monitor) root.cuMonitor = String(payload.monitor)
    } else if (t === "cu_gate") {
      root.cuStatus = "awaiting_approval"
      root.cuNode = "safety_gate"
      root.pendingGate = {
        gateId: String(payload.gateId || ""),
        taskId: String(payload.taskId || ""),
        action: String(payload.action || "confirm"),
        intent: String(payload.intent || "Confirm action"),
        explanation: String(payload.explanation || "Approve this action?")
      }
      root.showAutomationCard = true
    } else if (t === "cu_done") {
      root.cuStatus = String(payload.status || "done")
      root.cuNode = root.cuStatus
      root.cuTakeControlReason = ""
      root.cuSummary = String(payload.summary || payload.error || root.cuStatus)
      root.pendingGate = null
      if (payload.cuModel) root.cuModel = String(payload.cuModel)
      if (payload.preview) root.cuPreviewDataUri = "data:image/jpeg;base64," + payload.preview
    }
  }

  function clearAutomationView() {
    if (root.automationRunning) return
    cuStepsModel.clear()
    root.cuGoal = ""
    root.cuThought = ""
    root.cuSummary = ""
    root.cuNode = "idle"
    root.cuJevCount = 0
    root.cuTakeControlReason = ""
    root.cuPreviewDataUri = ""
    root.pendingGate = null
    root.cuStatus = "idle"
    root.showAutomationCard = false
  }

  function pushTranscriptEvent(role, badge, text) {
    var clean = String(text || "").trim()
    if (!clean) return
    root.activityBadge = String(badge || "")
    root.activityText = clean
    root.showTranscriptCard = true

    var streamable = (role === "user" || role === "assistant" || role === "thought")
    if (streamable && transcriptModel.count > 0 && root.openTurnRole === role) {
      var idx = transcriptModel.count - 1
      var last = transcriptModel.get(idx)
      if (last && last.role === role) {
        transcriptModel.setProperty(idx, "entryText", clean)
        if (badge) transcriptModel.setProperty(idx, "badge", String(badge))
        transcriptModel.setProperty(idx, "streaming", role === "assistant" || role === "thought")
      } else {
        transcriptModel.append({ role: String(role), badge: String(badge || ""), entryText: clean, streaming: (role === "assistant" || role === "thought") })
      }
    } else {
      if (transcriptModel.count > 0) {
        transcriptModel.setProperty(transcriptModel.count - 1, "streaming", false)
      }
      transcriptModel.append({
        role: String(role || "assistant"),
        badge: String(badge || ""),
        entryText: clean,
        streaming: (role === "assistant" || role === "thought")
      })
      if (transcriptModel.count > 16) {
        transcriptModel.remove(0)
      }
      root.openTurnRole = streamable ? String(role) : ""
    }

    root.streamActive = (role === "assistant" || role === "thought")
    if (root.transcriptPinned) {
      Qt.callLater(root.scrollTranscriptToBottom)
    }
    if (root.opened) activityHideTimer.restart()
  }

  function finishStreamingTurn() {
    root.openTurnRole = ""
    root.streamActive = false
    if (transcriptModel.count > 0) {
      transcriptModel.setProperty(transcriptModel.count - 1, "streaming", false)
    }
    if (root.opened) activityHideTimer.restart()
  }

  function clearTranscript() {
    transcriptModel.clear()
    root.activityText = ""
    root.activityBadge = ""
    root.openTurnRole = ""
    root.streamActive = false
    root.showTranscriptCard = false
    root.transcriptExpanded = false
    root.transcriptPinned = true
  }

  function scrollTranscriptToBottom() {
    root.transcriptUpdated()
  }

  function handleCtlLine(line) {
    if (!line || line.trim() === "") return
    var msg
    try {
      msg = JSON.parse(line)
    } catch (e) {
      return
    }

    var ev = msg.event
    if (ev === "ready") {
      root.flushPendingCtl()
      return
    }
    if (ev === "snapshot") {
      root.flushPendingCtl()
      root.backendOnline = Boolean(msg.backendOnline)
      if (msg.live) {
        if (msg.live.config) {
          root.configuredModel = msg.live.config.model || root.configuredModel
          root.configuredVoice = msg.live.config.voice || root.configuredVoice
          root.cuModel = msg.live.config.cuModel || root.cuModel
          root.vadMode = msg.live.config.vadMode || root.vadMode
          if (msg.live.config.speechSpeed !== undefined) root.speechSpeed = String(msg.live.config.speechSpeed)
          root.thinkingLevel = msg.live.config.thinkingLevel || root.thinkingLevel
          if (msg.live.config.includeThoughts !== undefined) root.includeThoughts = Boolean(msg.live.config.includeThoughts)
          if (msg.live.config.proactiveAudio !== undefined) root.proactiveAudio = Boolean(msg.live.config.proactiveAudio)
          if (msg.live.config.audioDucking !== undefined) root.audioDucking = Boolean(msg.live.config.audioDucking)
          if (msg.live.config.duckVolumePct !== undefined) root.duckVolumePct = Number(msg.live.config.duckVolumePct)
        }
        if (msg.live.models) root.liveModels = msg.live.models
        if (msg.live.cuModels) root.cuModels = msg.live.cuModels
        if (msg.live.voices) root.availableVoices = msg.live.voices
      }
      if (msg.automation) {
        root.applyAutomationSnapshot(msg.automation)
      }
      if (msg.wakeword) {
        if (msg.wakeword.config) {
          if (msg.wakeword.config.enabled !== undefined) root.wakewordEnabled = Boolean(msg.wakeword.config.enabled)
          if (msg.wakeword.config.wakeGreeting !== undefined) root.wakewordGreeting = Boolean(msg.wakeword.config.wakeGreeting)
          if (msg.wakeword.config.sound) root.wakewordSound = msg.wakeword.config.sound
          if (msg.wakeword.config.threshold !== undefined) root.wakewordThreshold = Number(msg.wakeword.config.threshold)
        }
        if (msg.wakeword.sounds) root.wakewordSounds = msg.wakeword.sounds
        if (msg.wakeword.status) {
          root.wakewordRunning = Boolean(msg.wakeword.status.running)
          root.wakewordPaused = Boolean(msg.wakeword.status.paused)
          root.wakewordReason = String(msg.wakeword.status.reason || "")
          if (msg.wakeword.status.micLabel !== undefined) root.wakewordMicLabel = String(msg.wakeword.status.micLabel || "")
          if (msg.wakeword.status.speakerLabel !== undefined) root.wakewordSpeakerLabel = String(msg.wakeword.status.speakerLabel || "")
        }
      }
      if (msg.audio) {
        root.audioMicName = String(msg.audio.defaultSource || "")
        root.audioMicLabel = String(msg.audio.defaultSourceLabel || "")
        root.audioSpeakerName = String(msg.audio.defaultSink || "")
        root.audioSpeakerLabel = String(msg.audio.defaultSinkLabel || "")
        root.voiceMicLabel = String(msg.audio.voiceMicLabel || "")
        root.aecActive = Boolean(msg.audio.aecActive)
        if (msg.audio.duckingEnabled !== undefined) root.audioDucking = Boolean(msg.audio.duckingEnabled)
        if (msg.audio.duckVolumePct !== undefined) root.duckVolumePct = Number(msg.audio.duckVolumePct)
        if (msg.audio.duckedCount !== undefined) root.duckedCount = Number(msg.audio.duckedCount)
        if (msg.audio.sources) root.audioSources = msg.audio.sources
        if (msg.audio.sinks) root.audioSinks = msg.audio.sinks
      }
      if (msg.usage) {
        root.usageSummary = msg.usage
      }
    } else if (ev === "voice_state") {
      root.voiceConnected = Boolean(msg.connected)
      root.voiceConnecting = Boolean(msg.connecting)
      if (msg.listening !== undefined) root.voiceListening = Boolean(msg.listening)
      if (msg.speaking !== undefined) {
        root.voiceSpeaking = Boolean(msg.speaking)
        if (!msg.speaking && root.streamActive) {
          root.finishStreamingTurn()
        }
      }
      if (msg.statusText) root.statusText = msg.statusText
    } else if (ev === "audio_level") {
      root.audioLevel = Number(msg.level || 0)
      if (msg.speaking !== undefined) {
        root.voiceSpeaking = Boolean(msg.speaking)
        if (msg.speaking) {
          root.statusText = "Speaking..."
        } else if (root.voiceConnected) {
          root.statusText = "Listening..."
          if (root.streamActive) root.finishStreamingTurn()
        }
      }
    } else if (ev === "muted_state") {
      root.micMuted = Boolean(msg.muted)
    } else if (ev === "live_ready") {
      if (msg.model) root.activeModel = msg.model
      root.statusText = "Listening..."
    } else if (ev === "live_config" && msg.config) {
      root.configuredModel = msg.config.model || root.configuredModel
      root.configuredVoice = msg.config.voice || root.configuredVoice
      root.cuModel = msg.config.cuModel || root.cuModel
      root.vadMode = msg.config.vadMode || root.vadMode
      root.thinkingLevel = msg.config.thinkingLevel || root.thinkingLevel
      if (msg.config.speechSpeed !== undefined) root.speechSpeed = String(msg.config.speechSpeed)
      if (msg.config.includeThoughts !== undefined) root.includeThoughts = Boolean(msg.config.includeThoughts)
      if (msg.config.proactiveAudio !== undefined) root.proactiveAudio = Boolean(msg.config.proactiveAudio)
      if (msg.config.audioDucking !== undefined) root.audioDucking = Boolean(msg.config.audioDucking)
      if (msg.config.duckVolumePct !== undefined) root.duckVolumePct = Number(msg.config.duckVolumePct)
      if (msg.config.activeModel) root.activeModel = msg.config.activeModel
      if (msg.cuModels) root.cuModels = msg.cuModels
    } else if (ev === "interaction_status") {
      root.thinkingActive = (msg.status === "IN_PROGRESS" || msg.status === "THINKING" || msg.status === "PROCESSING")
      if (root.thinkingActive) {
        root.statusText = "Thinking..."
      } else if (msg.status === "IDLE" && root.voiceConnected && !root.voiceSpeaking) {
        root.statusText = "Listening..."
      }
    } else if (ev === "turn_complete" || ev === "interrupted") {
      root.finishStreamingTurn()
      if (ev === "interrupted") root.thinkingActive = false
    } else if (ev === "activity") {
      if ((msg.role || "") === "thought" && !root.includeThoughts) return
      root.pushTranscriptEvent(msg.role || "assistant", msg.badge || "", msg.text || "")
    } else if (ev === "cu_event" && msg.payload) {
      root.handleCuEvent(msg.payload)
    } else if (ev === "wakeword_config") {
      if (msg.config) {
        if (msg.config.enabled !== undefined) root.wakewordEnabled = Boolean(msg.config.enabled)
        if (msg.config.wakeGreeting !== undefined) root.wakewordGreeting = Boolean(msg.config.wakeGreeting)
        if (msg.config.sound) root.wakewordSound = msg.config.sound
        if (msg.config.threshold !== undefined) root.wakewordThreshold = Number(msg.config.threshold)
      }
      if (msg.sounds) root.wakewordSounds = msg.sounds
      if (msg.status) {
        root.wakewordRunning = Boolean(msg.status.running)
        root.wakewordPaused = Boolean(msg.status.paused)
        root.wakewordReason = String(msg.status.reason || "")
        if (msg.status.micLabel !== undefined) root.wakewordMicLabel = String(msg.status.micLabel || "")
        if (msg.status.speakerLabel !== undefined) root.wakewordSpeakerLabel = String(msg.status.speakerLabel || "")
      }
    } else if (ev === "audio_state" && msg.audio) {
      root.audioMicName = String(msg.audio.defaultSource || "")
      root.audioMicLabel = String(msg.audio.defaultSourceLabel || "")
      root.audioSpeakerName = String(msg.audio.defaultSink || "")
      root.audioSpeakerLabel = String(msg.audio.defaultSinkLabel || "")
      root.voiceMicLabel = String(msg.audio.voiceMicLabel || "")
      root.aecActive = Boolean(msg.audio.aecActive)
      if (msg.audio.duckingEnabled !== undefined) root.audioDucking = Boolean(msg.audio.duckingEnabled)
      if (msg.audio.duckVolumePct !== undefined) root.duckVolumePct = Number(msg.audio.duckVolumePct)
      if (msg.audio.duckedCount !== undefined) root.duckedCount = Number(msg.audio.duckedCount)
      if (msg.audio.sources) root.audioSources = msg.audio.sources
      if (msg.audio.sinks) root.audioSinks = msg.audio.sinks
    } else if (ev === "usage_state" && msg.usage) {
      root.usageSummary = msg.usage
    } else if (ev === "close_widget") {
      root.showTranscriptCard = false
      root.transcriptExpanded = false
      root.close()
    } else if (ev === "ui_command") {
      var act = String(msg.action || "")
      if (act === "minimize") {
        root.minimized = true
        root.showDrawer = false
        root.showTextBar = false
      } else if (act === "restore" || act === "normal_mode") {
        root.opened = true
        root.minimized = false
      } else if (act === "open_settings") {
        root.opened = true
        root.minimized = false
        root.showDrawer = true
      } else if (act === "close_settings") {
        root.showDrawer = false
      } else if (act === "toggle_settings") {
        root.opened = true
        root.minimized = false
        root.showDrawer = !root.showDrawer
      } else if (act === "show_automation" || act === "switch_to_agent_window") {
        root.opened = true
        root.minimized = false
        root.showAutomationCard = true
      } else if (act === "hide_automation" || act === "close_agent_window") {
        root.showAutomationCard = false
        root.minimized = false
      } else if (act === "show_preview") {
        root.showPreviewThumb = true
      } else if (act === "hide_preview") {
        root.showPreviewThumb = false
      } else if (act === "show_transcript") {
        root.opened = true
        root.minimized = false
        root.showTranscriptCard = true
      } else if (act === "hide_transcript") {
        root.showTranscriptCard = false
      } else if (act === "expand_transcript") {
        root.opened = true
        root.minimized = false
        root.showTranscriptCard = true
        root.transcriptExpanded = true
      } else if (act === "compact_transcript") {
        root.transcriptExpanded = false
      } else if (act === "clear_transcript") {
        root.clearTranscript()
      } else if (act === "show_text_bar") {
        root.opened = true
        root.minimized = false
        root.showTextBar = true
      } else if (act === "hide_text_bar") {
        root.showTextBar = false
      } else if (act === "mute_mic") {
        root.sendCtl({ cmd: "set_muted", muted: true })
      } else if (act === "unmute_mic") {
        root.sendCtl({ cmd: "set_muted", muted: false })
      } else if (act === "set_theme" && msg.theme) {
        root.widgetTheme = String(msg.theme)
      } else if (act === "close") {
        root.close()
      }
    } else if (ev === "error") {
      root.pushTranscriptEvent("error", "ERR", String(msg.message || "Error"))
    }
  }

  ListModel {
    id: cuStepsModel
  }

  ListModel {
    id: transcriptModel
  }

  Timer {
    id: activityHideTimer
    interval: 26000
    repeat: false
    onTriggered: {
      if (!root.opened) return
      if (root.transcriptExpanded || !root.transcriptPinned || root.transcriptHovered || root.voiceSpeaking || root.streamActive) {
        activityHideTimer.restart()
        return
      }
      root.showTranscriptCard = false
    }
  }

  Process {
    id: ctlProc
    command: ["python3", root.ctlScriptPath, "daemon"]
    running: false
    stdinEnabled: true
    stdout: SplitParser {
      onRead: (line) => root.handleCtlLine(line)
    }
    onExited: {
      root._ctlReady = false
      root._pendingCtl = []
      root.voiceConnected = false
      root.voiceConnecting = false
      root.voiceListening = false
      root.voiceSpeaking = false
    }
  }

  Timer {
    id: ctlFlushTimer
    interval: 350
    repeat: false
    onTriggered: root.flushPendingCtl()
  }

  Timer {
    id: ctlIdleTimer
    interval: 8000
    repeat: false
    onTriggered: {
      if (!root.daemonNeeded && ctlProc.running) {
        ctlProc.running = false
        root._ctlReady = false
      }
    }
  }

  Timer {
    id: panelUnloadTimer
    interval: 5000
    repeat: false
  }

  Process {
    id: backendStartProc
    command: ["apsara-widget", "backend-start"]
    onExited: {
      backendRefreshTimer.restart()
    }
  }

  Timer {
    id: backendRefreshTimer
    interval: 1200
    repeat: false
    onTriggered: {
      if (root.opened || ctlProc.running) root.sendCtl({ cmd: "refresh_state" })
    }
  }

  Loader {
    id: panelLoader
    active: root.opened || panelUnloadTimer.running
    sourceComponent: panelComponent
  }

  Component {
    id: panelComponent

    PanelWindow {
      id: panel
      visible: root.opened
      color: "transparent"
      WlrLayershell.namespace: "omarchy.apsara"
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.keyboardFocus: (!root.minimized && (root.showTextBar || root.showDrawer)) ? WlrKeyboardFocus.OnDemand : WlrKeyboardFocus.None
      exclusionMode: ExclusionMode.Ignore

      anchors {
        bottom: true
        right: true
      }
      margins {
        bottom: Commons.Style.space(18)
        right: Commons.Style.space(18)
      }

      implicitWidth: mainColumn.implicitWidth
      implicitHeight: mainColumn.implicitHeight

      Item {
        id: focusCatcher
        anchors.fill: parent
        focus: root.opened
        Keys.onEscapePressed: {
          if (root.showDrawer) root.showDrawer = false
          else if (root.showTextBar) root.showTextBar = false
          else root.dismiss()
        }
      }

      Column {
        id: mainColumn
        anchors.right: parent.right
        anchors.bottom: parent.bottom
        spacing: Commons.Style.space(8)

        // 1. Minimal Automation & Voice Settings Drawer
        Loader {
          id: drawerLoader
          active: !root.minimized && root.showDrawer
          visible: active
          anchors.right: parent.right
          sourceComponent: drawerComponent
        }

        Component {
          id: drawerComponent
          Rectangle {
            width: Commons.Style.space(410)
            height: Commons.Style.space(370)
            implicitWidth: Commons.Style.space(410)
            implicitHeight: Commons.Style.space(370)
            radius: root.panelRadius
            color: root.surfaceBg
            border.width: 1
            border.color: root.surfaceBorder

            ColumnLayout {
              anchors.fill: parent
              anchors.margins: Commons.Style.space(12)
              spacing: Commons.Style.space(8)

              RowLayout {
                Layout.fillWidth: true
                Text {
                  text: "Apsara Automation Settings"
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.body
                  font.bold: true
                  color: Commons.Color.accent
                  Layout.fillWidth: true
                }
                Rectangle {
                  width: 22
                  height: 22
                  radius: 11
                  color: Qt.rgba(1, 1, 1, 0.08)
                  Text {
                    anchors.centerIn: parent
                    text: "✕"
                    textFormat: Text.PlainText
                    font.pixelSize: 11
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.showDrawer = false
                  }
                }
              }

              Flickable {
                Layout.fillWidth: true
                Layout.fillHeight: true
                contentHeight: settingsCol.implicitHeight
                clip: true

                Column {
                  id: settingsCol
                  width: parent.width
                  spacing: Commons.Style.space(10)

                  Text {
                    text: "VOICE LIVE MODEL"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  GridLayout {
                    width: parent.width
                    columns: 2
                    columnSpacing: Commons.Style.space(6)
                    rowSpacing: Commons.Style.space(6)
                    Repeater {
                      model: root.liveModels
                      delegate: Rectangle {
                        Layout.fillWidth: true
                        height: Commons.Style.space(28)
                        radius: Math.max(4, root.panelRadius - 4)
                        color: root.configuredModel === modelData.id ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.05)
                        border.width: 1
                        border.color: root.configuredModel === modelData.id ? Commons.Color.accent : root.surfaceBorder
                        Text {
                          anchors.centerIn: parent
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.bodySmall
                          color: root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.configuredModel = modelData.id
                            root.sendCtl({ cmd: "set_live_config", config: { model: modelData.id } })
                          }
                        }
                      }
                    }
                  }

                  Text {
                    text: "LIVE REASONING"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  RowLayout {
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: [
                        { id: "minimal", label: "Minimal" },
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" }
                      ]
                      delegate: Rectangle {
                        Layout.fillWidth: true
                        height: Commons.Style.space(24)
                        radius: 12
                        color: root.thinkingLevel === modelData.id ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                        Text {
                          anchors.centerIn: parent
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.bodySmall
                          color: root.thinkingLevel === modelData.id ? Commons.Color.background : root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.thinkingLevel = modelData.id
                            root.sendCtl({ cmd: "set_live_config", config: { thinkingLevel: modelData.id } })
                          }
                        }
                      }
                    }
                  }

                  Text {
                    text: "WORKING MODEL (HYBRID DEFAULT: 3.5 LITE)"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Flow {
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: root.cuModels
                      delegate: Rectangle {
                        width: cuLbl.implicitWidth + Commons.Style.space(14)
                        height: Commons.Style.space(26)
                        radius: Math.max(4, root.panelRadius - 4)
                        color: root.cuModel === modelData.id ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                        Text {
                          id: cuLbl
                          anchors.centerIn: parent
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.bodySmall
                          color: root.cuModel === modelData.id ? Commons.Color.background : root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.cuModel = modelData.id
                            root.sendCtl({ cmd: "set_live_config", config: { cuModel: modelData.id }, reconnect: false })
                          }
                        }
                      }
                    }
                  }

                  Text {
                    text: "VOICE & VAD"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Flow {
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: root.availableVoices
                      delegate: Rectangle {
                        width: voiceTxt.implicitWidth + Commons.Style.space(12)
                        height: Commons.Style.space(24)
                        radius: 12
                        color: root.configuredVoice === modelData ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                        Text {
                          id: voiceTxt
                          anchors.centerIn: parent
                          text: modelData
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.bodySmall
                          color: root.configuredVoice === modelData ? Commons.Color.background : root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.configuredVoice = modelData
                            root.sendCtl({ cmd: "set_live_config", config: { voice: modelData } })
                          }
                        }
                      }
                    }
                  }

                  RowLayout {
                    width: parent.width
                    spacing: Commons.Style.space(8)
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(26)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: root.vadMode === "auto" ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                      Text {
                        anchors.centerIn: parent
                        text: "Auto VAD"
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: root.vadMode === "auto" ? Commons.Color.background : root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          root.vadMode = "auto"
                          root.sendCtl({ cmd: "set_live_config", config: { vadMode: "auto" } })
                        }
                      }
                    }
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(26)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: root.vadMode === "manual" ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                      Text {
                        anchors.centerIn: parent
                        text: "Manual PTT"
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: root.vadMode === "manual" ? Commons.Color.background : root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          root.vadMode = "manual"
                          root.sendCtl({ cmd: "set_live_config", config: { vadMode: "manual" } })
                        }
                      }
                    }
                  }

                  RowLayout {
                    visible: root.supportsSpeechSpeed
                    width: parent.width
                    Text {
                      Layout.fillWidth: true
                      text: "SPEAKING SPEED"
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      font.bold: true
                      color: Commons.Color.muted
                    }
                    Text {
                      text: root.speechSpeed + "x"
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      font.bold: true
                      color: Commons.Color.accent
                    }
                  }

                  // Horizontal playback speed dragger (0.75x - 2.0x)
                  Item {
                    id: speedDragger
                    visible: root.supportsSpeechSpeed
                    width: parent.width
                    height: 28
                    readonly property var stops: [0.75, 1.0, 1.25, 1.5, 1.75, 2.0]
                    readonly property int currentIdx: {
                      var n = Number(root.speechSpeed || "1.0")
                      var best = 1
                      var bestD = 99
                      for (var i = 0; i < stops.length; i++) {
                        var d = Math.abs(stops[i] - n)
                        if (d < bestD) { bestD = d; best = i }
                      }
                      return best
                    }
                    readonly property real normVal: currentIdx / (stops.length - 1)

                    Rectangle {
                      anchors.verticalCenter: parent.verticalCenter
                      width: parent.width
                      height: 6
                      radius: 3
                      color: Qt.rgba(1, 1, 1, 0.12)
                      Rectangle {
                        width: Math.max(8, parent.width * speedDragger.normVal)
                        height: parent.height
                        radius: 3
                        color: Commons.Color.accent
                      }
                    }

                    Rectangle {
                      id: speedKnob
                      width: 16
                      height: 16
                      radius: 8
                      anchors.verticalCenter: parent.verticalCenter
                      x: Math.max(0, Math.min(parent.width - width, (parent.width - width) * speedDragger.normVal))
                      color: Commons.Color.accent
                      border.width: 2
                      border.color: "#ffffff"
                    }

                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      function pickFromX(mx) {
                        var ratio = Math.max(0.0, Math.min(1.0, mx / Math.max(1, speedDragger.width)))
                        var idx = Math.round(ratio * (speedDragger.stops.length - 1))
                        var valStr = String(speedDragger.stops[idx])
                        if (valStr === "1") valStr = "1.0"
                        if (valStr === "2") valStr = "2.0"
                        if (root.speechSpeed !== valStr) {
                          root.speechSpeed = valStr
                        }
                      }
                      onPressed: (mouse) => pickFromX(mouse.x)
                      onPositionChanged: (mouse) => { if (pressed) pickFromX(mouse.x) }
                      onReleased: {
                        root.sendCtl({ cmd: "set_live_config", config: { speechSpeed: root.speechSpeed } })
                      }
                    }
                  }

                  Text {
                    text: "WAKE WORD (\"APSARA\")"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  RowLayout {
                    width: parent.width
                    spacing: Commons.Style.space(6)
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(26)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: {
                        if (!root.wakewordEnabled) return Qt.rgba(1, 1, 1, 0.06)
                        if (root.wakewordRunning && !root.wakewordPaused) return Commons.Color.accent
                        if (root.wakewordRunning || root.wakewordReason === "starting") return Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.32)
                        return Qt.rgba(245 / 255, 158 / 255, 11 / 255, 0.24)
                      }
                      border.width: root.wakewordEnabled && !root.wakewordRunning && root.wakewordReason !== "starting" ? 1 : 0
                      border.color: Qt.rgba(245 / 255, 158 / 255, 11 / 255, 0.7)
                      Text {
                        anchors.centerIn: parent
                        text: {
                          if (!root.wakewordEnabled) return "Wake: OFF"
                          if (root.wakewordRunning && !root.wakewordPaused) return "Wake: Listening"
                          if (root.wakewordRunning && root.wakewordPaused) {
                            if (root.wakewordReason === "voice_active") return "Wake: Paused (Voice)"
                            if (root.wakewordReason === "cooldown") return "Wake: Cooldown"
                            return "Wake: Paused"
                          }
                          if (root.wakewordReason === "starting") return "Wake: Starting..."
                          return "Wake: Inactive (Tap)"
                        }
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: (root.wakewordEnabled && root.wakewordRunning && !root.wakewordPaused) ? Commons.Color.background : root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          // If config says enabled yet the daemon isn't running, tapping starts the daemon instead of turning Wake OFF.
                          var nextVal = (root.wakewordEnabled && !root.wakewordRunning && root.wakewordReason !== "starting")
                            ? true
                            : !root.wakewordEnabled
                          root.wakewordEnabled = nextVal
                          root.wakewordReason = nextVal ? "starting" : "stopped"
                          if (!nextVal) {
                            root.wakewordRunning = false
                            root.wakewordPaused = false
                          }
                          root.sendCtl({ cmd: "set_wakeword", config: { enabled: nextVal } })
                        }
                      }
                    }
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(26)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: root.wakewordGreeting ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.06)
                      border.width: 1
                      border.color: root.wakewordGreeting ? Commons.Color.accent : root.surfaceBorder
                      Text {
                        anchors.centerIn: parent
                        text: root.wakewordGreeting ? "Greet: ON" : "Greet: OFF"
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          var nextVal = !root.wakewordGreeting
                          root.wakewordGreeting = nextVal
                          root.sendCtl({ cmd: "set_wakeword", config: { wakeGreeting: nextVal } })
                        }
                      }
                    }
                  }

                  RowLayout {
                    width: parent.width
                    spacing: Commons.Style.space(6)
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(24)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: Qt.rgba(1, 1, 1, 0.05)
                      border.width: 1
                      border.color: root.surfaceBorder
                      Text {
                        anchors.fill: parent
                        anchors.leftMargin: 8
                        anchors.rightMargin: 8
                        verticalAlignment: Text.AlignVCenter
                        elide: Text.ElideRight
                        text: "Sound: " + root.wakewordSound
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          var list = root.wakewordSounds || []
                          if (list.length === 0) return
                          var idx = 0
                          for (var i = 0; i < list.length; i++) {
                            if (list[i].id === root.wakewordSound) {
                              idx = (i + 1) % list.length
                              break
                            }
                          }
                          var nextSnd = list[idx].id
                          root.wakewordSound = nextSnd
                          root.sendCtl({ cmd: "set_wakeword", config: { sound: nextSnd } })
                          root.sendCtl({ cmd: "preview_wakeword_sound", sound: nextSnd })
                        }
                      }
                    }
                    Rectangle {
                      width: Commons.Style.space(66)
                      height: Commons.Style.space(24)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.16)
                      Text {
                        anchors.centerIn: parent
                        text: "Test 󰕾"
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: Commons.Color.accent
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: root.sendCtl({ cmd: "preview_wakeword_sound", sound: root.wakewordSound })
                      }
                    }
                  }

                  Text {
                    text: "AUDIO DEVICES (MIC & SPEAKER)"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Rectangle {
                    width: parent.width
                    implicitHeight: audioSummaryCol.implicitHeight + Commons.Style.space(12)
                    height: implicitHeight
                    radius: Math.max(4, root.panelRadius - 4)
                    color: Qt.rgba(1, 1, 1, 0.04)
                    border.width: 1
                    border.color: root.surfaceBorder
                    Column {
                      id: audioSummaryCol
                      anchors.fill: parent
                      anchors.margins: Commons.Style.space(6)
                      spacing: 3
                      Text {
                        width: parent.width
                        elide: Text.ElideRight
                        text: "Wake Mic: " + (root.wakewordMicLabel !== "" ? root.wakewordMicLabel : (root.audioMicLabel !== "" ? root.audioMicLabel : "Detecting..."))
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.wakewordRunning && !root.wakewordPaused ? Commons.Color.accent : root.surfaceText
                      }
                      Text {
                        width: parent.width
                        elide: Text.ElideRight
                        text: "Voice Mic: " + (root.voiceMicLabel !== "" ? root.voiceMicLabel : (root.audioMicLabel !== "" ? root.audioMicLabel : "Detecting...")) + (root.micMuted ? " (Muted)" : "")
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.voiceConnected ? Commons.Color.accent : Commons.Color.muted
                      }
                      Text {
                        width: parent.width
                        elide: Text.ElideRight
                        text: "Speaker: " + (root.audioSpeakerLabel !== "" ? root.audioSpeakerLabel : (root.wakewordSpeakerLabel !== "" ? root.wakewordSpeakerLabel : "Detecting..."))
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.surfaceText
                      }
                      Text {
                        width: parent.width
                        elide: Text.ElideRight
                        text: "Ducking: " + (root.audioDucking
                          ? (root.duckVolumePct + "% target" + (root.voiceConnected || root.voiceConnecting ? (" · " + root.duckedCount + " app" + (root.duckedCount === 1 ? "" : "s") + " ducked") : " (when Voice active)"))
                          : "OFF")
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: (root.audioDucking && root.duckedCount > 0) ? Commons.Color.accent : Commons.Color.muted
                      }
                    }
                  }

                  RowLayout {
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Rectangle {
                      Layout.fillWidth: true
                      height: Commons.Style.space(24)
                      radius: Math.max(4, root.panelRadius - 4)
                      color: root.audioDucking ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.05)
                      border.width: 1
                      border.color: root.audioDucking ? Commons.Color.accent : root.surfaceBorder
                      Text {
                        anchors.centerIn: parent
                        text: root.audioDucking ? ("Duck: ON (" + root.duckVolumePct + "%)") : "Duck: OFF"
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.surfaceText
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: {
                          var nextDuck = !root.audioDucking
                          root.audioDucking = nextDuck
                          root.sendCtl({ cmd: "set_live_config", reconnect: false, config: { audioDucking: nextDuck } })
                        }
                      }
                    }
                    Repeater {
                      model: [10, 20, 35, 50]
                      delegate: Rectangle {
                        width: Commons.Style.space(38)
                        height: Commons.Style.space(24)
                        radius: Math.max(4, root.panelRadius - 4)
                        color: (root.audioDucking && root.duckVolumePct === modelData) ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.05)
                        Text {
                          anchors.centerIn: parent
                          text: modelData + "%"
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.caption
                          color: (root.audioDucking && root.duckVolumePct === modelData) ? Commons.Color.background : root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.audioDucking = true
                            root.duckVolumePct = modelData
                            root.sendCtl({ cmd: "set_live_config", reconnect: false, config: { audioDucking: true, duckVolumePct: modelData } })
                          }
                        }
                      }
                    }
                  }

                  Text {
                    visible: root.audioSources.length > 0
                    text: "INPUT MIC"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: 10
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Flow {
                    visible: root.audioSources.length > 0
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: root.audioSources
                      delegate: Rectangle {
                        width: Math.min(parent.width, micLbl.implicitWidth + Commons.Style.space(12))
                        height: Commons.Style.space(22)
                        radius: Math.max(4, root.panelRadius - 5)
                        color: modelData.active ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.05)
                        border.width: 1
                        border.color: modelData.active ? Commons.Color.accent : root.surfaceBorder
                        Text {
                          id: micLbl
                          anchors.fill: parent
                          anchors.leftMargin: 6
                          anchors.rightMargin: 6
                          verticalAlignment: Text.AlignVCenter
                          elide: Text.ElideRight
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.caption
                          color: root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: root.sendCtl({ cmd: "set_audio_source", name: modelData.name })
                        }
                      }
                    }
                  }

                  Text {
                    visible: root.audioSinks.length > 0
                    text: "OUTPUT SPEAKER"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: 10
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Flow {
                    visible: root.audioSinks.length > 0
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: root.audioSinks
                      delegate: Rectangle {
                        width: Math.min(parent.width, spkLbl.implicitWidth + Commons.Style.space(12))
                        height: Commons.Style.space(22)
                        radius: Math.max(4, root.panelRadius - 5)
                        color: modelData.active ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.05)
                        border.width: 1
                        border.color: modelData.active ? Commons.Color.accent : root.surfaceBorder
                        Text {
                          id: spkLbl
                          anchors.fill: parent
                          anchors.leftMargin: 6
                          anchors.rightMargin: 6
                          verticalAlignment: Text.AlignVCenter
                          elide: Text.ElideRight
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.caption
                          color: root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: root.sendCtl({ cmd: "set_audio_sink", name: modelData.name })
                        }
                      }
                    }
                  }

                  Text {
                    text: "TOKEN USAGE & API KEYS"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: 10
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Rectangle {
                    width: parent.width
                    implicitHeight: usageCol.implicitHeight + Commons.Style.space(12)
                    radius: Math.max(6, root.panelRadius - 2)
                    color: Qt.rgba(1, 1, 1, 0.03)
                    border.width: 1
                    border.color: root.surfaceBorder

                    Column {
                      id: usageCol
                      anchors.left: parent.left
                      anchors.right: parent.right
                      anchors.top: parent.top
                      anchors.margins: Commons.Style.space(6)
                      spacing: Commons.Style.space(6)

                      RowLayout {
                        width: parent.width
                        Text {
                          Layout.fillWidth: true
                          text: "Today: " + (root.usageSummary.totalTokensToday || 0) + " tok · " + (root.usageSummary.totalRequestsToday || 0) + " req"
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.caption
                          font.bold: true
                          color: root.surfaceText
                        }
                        Rectangle {
                          width: autoSwLbl.implicitWidth + 10
                          height: 18
                          radius: 4
                          color: (root.usageSummary.autoSwitch !== false) ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.07)
                          border.width: 1
                          border.color: (root.usageSummary.autoSwitch !== false) ? Commons.Color.accent : root.surfaceBorder
                          Text {
                            id: autoSwLbl
                            anchors.centerIn: parent
                            text: "Auto-Switch: " + ((root.usageSummary.autoSwitch !== false) ? "ON" : "OFF")
                            textFormat: Text.PlainText
                            font.family: Commons.Style.font.family
                            font.pixelSize: 9
                            color: (root.usageSummary.autoSwitch !== false) ? Commons.Color.accent : Commons.Color.muted
                          }
                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.sendCtl({ cmd: "toggle_auto_switch_keys", payload: { enabled: !(root.usageSummary.autoSwitch !== false) } })
                          }
                        }
                        Rectangle {
                          width: resetLbl.implicitWidth + 10
                          height: 18
                          radius: 4
                          color: Qt.rgba(1, 1, 1, 0.07)
                          Text {
                            id: resetLbl
                            anchors.centerIn: parent
                            text: "Reset Stats"
                            textFormat: Text.PlainText
                            font.family: Commons.Style.font.family
                            font.pixelSize: 9
                            color: Commons.Color.muted
                          }
                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.sendCtl({ cmd: "reset_api_usage", payload: {} })
                          }
                        }
                      }

                      // Per-model breakdown (Live & CU/Other)
                      Text {
                        width: parent.width
                        visible: root.usageSummary.byModel && Object.keys(root.usageSummary.byModel).length > 0
                        wrapMode: Text.WordWrap
                        text: {
                          var bm = root.usageSummary.byModel || {}
                          var parts = []
                          for (var k in bm) {
                            parts.push(k.replace("gemini-", "") + ": " + (bm[k].totalTokens || 0) + "t/" + (bm[k].requests || 0) + "r")
                          }
                          return parts.join("  |  ")
                        }
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: 9
                        color: Commons.Color.muted
                      }

                      // Multi-key list with Green / Yellow / Red quota bar + per-model sub-table
                      Repeater {
                        model: root.usageSummary.keys || []
                        delegate: Rectangle {
                          width: parent.width
                          implicitHeight: keyCardCol.implicitHeight + 10
                          radius: 5
                          color: modelData.active ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.14) : Qt.rgba(1, 1, 1, 0.04)
                          border.width: 1
                          border.color: modelData.tier === "red" ? "#ef4444" : (modelData.tier === "yellow" ? "#facc15" : (modelData.active ? Commons.Color.accent : root.surfaceBorder))

                          Column {
                            id: keyCardCol
                            anchors.left: parent.left
                            anchors.right: parent.right
                            anchors.top: parent.top
                            anchors.margins: 5
                            spacing: 4

                            RowLayout {
                              width: parent.width
                              spacing: 4
                              Text {
                                Layout.fillWidth: true
                                elide: Text.ElideRight
                                text: (modelData.active ? "● " : "") + modelData.label + " (" + modelData.masked + ")"
                                textFormat: Text.PlainText
                                font.family: Commons.Style.font.family
                                font.pixelSize: 10
                                font.bold: modelData.active
                                color: modelData.tier === "red" ? "#fca5a5" : root.surfaceText
                              }
                              Text {
                                text: modelData.exhausted ? "EXHAUSTED" : (modelData.pct + "%")
                                textFormat: Text.PlainText
                                font.family: Commons.Style.font.family
                                font.pixelSize: 9
                                font.bold: true
                                color: modelData.tier === "red" ? "#ef4444" : (modelData.tier === "yellow" ? "#facc15" : "#34d399")
                              }
                              Text {
                                visible: (root.usageSummary.keys || []).length > 1
                                text: "✕"
                                textFormat: Text.PlainText
                                font.pixelSize: 9
                                color: Commons.Color.muted
                                MouseArea {
                                  anchors.fill: parent
                                  cursorShape: Qt.PointingHandCursor
                                  onClicked: root.sendCtl({ cmd: "remove_api_key", payload: { id: modelData.id } })
                                }
                              }
                            }

                            // Green (<65%), Yellow (65-89%), Red (>=90% / exhausted) quota bar with 65% & 90% ticks
                            Item {
                              width: parent.width
                              height: 8
                              Rectangle {
                                anchors.verticalCenter: parent.verticalCenter
                                width: parent.width
                                height: 5
                                radius: 2.5
                                color: Qt.rgba(1, 1, 1, 0.10)
                                Rectangle {
                                  width: Math.max(4, parent.width * Math.min(1.0, Math.max(0.0, (modelData.pct || 0) / 100.0)))
                                  height: parent.height
                                  radius: 2.5
                                  color: modelData.tier === "red" ? "#ef4444" : (modelData.tier === "yellow" ? "#facc15" : "#34d399")
                                }
                              }
                              // 65% yellow mark & 90% red mark
                              Rectangle {
                                x: parent.width * 0.65 - 1
                                width: 2
                                height: 8
                                radius: 1
                                color: "#facc15"
                                opacity: 0.55
                              }
                              Rectangle {
                                x: parent.width * 0.90 - 1
                                width: 2
                                height: 8
                                radius: 1
                                color: "#ef4444"
                                opacity: 0.65
                              }
                            }

                            // Agents-style per-model quota & reset countdown rows
                            Column {
                              width: parent.width
                              spacing: 3
                              readonly property var modelRows: modelData.models || []

                              Text {
                                visible: parent.modelRows.length === 0
                                text: "Ready · resets in " + (modelData.resetText || "24h") + " (" + ((modelData.usage && modelData.usage.totalTokens) || 0) + " tok)"
                                textFormat: Text.PlainText
                                font.family: Commons.Style.font.family
                                font.pixelSize: 9
                                color: Commons.Color.muted
                              }

                              Repeater {
                                model: parent.modelRows
                                delegate: RowLayout {
                                  width: parent.width
                                  spacing: 6
                                  Text {
                                    Layout.preferredWidth: 68
                                    elide: Text.ElideRight
                                    text: modelData.label
                                    font.family: Commons.Style.font.family
                                    font.pixelSize: 9
                                    color: modelData.kind === "Live" ? Commons.Color.accent : root.surfaceText
                                    textFormat: Text.PlainText
                                  }
                                  Rectangle {
                                    Layout.fillWidth: true
                                    height: 4
                                    radius: 2
                                    color: Qt.rgba(1, 1, 1, 0.10)
                                    Rectangle {
                                      width: Math.max(3, parent.width * Math.min(1.0, Math.max(0.0, (modelData.pct || 0) / 100.0)))
                                      height: parent.height
                                      radius: 2
                                      color: modelData.tier === "red" ? "#ef4444" : (modelData.tier === "yellow" ? "#facc15" : "#34d399")
                                    }
                                  }
                                  Text {
                                    Layout.preferredWidth: 82
                                    horizontalAlignment: Text.AlignRight
                                    elide: Text.ElideRight
                                    text: modelData.remainingReq + "/" + modelData.rpdLimit + " · " + modelData.resetText
                                    font.family: Commons.Style.font.family
                                    font.pixelSize: 8
                                    color: modelData.tier === "red" ? "#fca5a5" : Commons.Color.muted
                                    textFormat: Text.PlainText
                                  }
                                }
                              }
                            }
                          }

                          MouseArea {
                            anchors.fill: parent
                            anchors.rightMargin: 18
                            cursorShape: Qt.PointingHandCursor
                            onClicked: root.sendCtl({ cmd: "select_api_key", payload: { id: modelData.id } })
                          }
                        }
                      }

                      // Add new API key row
                      RowLayout {
                        width: parent.width
                        spacing: 4
                        TextField {
                          id: keyLabelInput
                          Layout.preferredWidth: 72
                          height: 24
                          placeholderText: "Label"
                          font.family: Commons.Style.font.family
                          font.pixelSize: 10
                          color: root.surfaceText
                          background: Rectangle {
                            radius: 4
                            color: Qt.rgba(1, 1, 1, 0.06)
                            border.width: 1
                            border.color: root.surfaceBorder
                          }
                        }
                        TextField {
                          id: keyValInput
                          Layout.fillWidth: true
                          height: 24
                          placeholderText: "AIza... (add Gemini API key)"
                          echoMode: TextInput.Password
                          font.family: Commons.Style.font.family
                          font.pixelSize: 10
                          color: root.surfaceText
                          background: Rectangle {
                            radius: 4
                            color: Qt.rgba(1, 1, 1, 0.06)
                            border.width: 1
                            border.color: root.surfaceBorder
                          }
                        }
                        Rectangle {
                          width: 36
                          height: 24
                          radius: 4
                          color: Commons.Color.accent
                          Text {
                            anchors.centerIn: parent
                            text: "Add"
                            textFormat: Text.PlainText
                            font.family: Commons.Style.font.family
                            font.pixelSize: 10
                            font.bold: true
                            color: Commons.Color.background
                          }
                          MouseArea {
                            anchors.fill: parent
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                              var k = String(keyValInput.text || "").trim()
                              if (k.length >= 12) {
                                root.sendCtl({ cmd: "add_api_key", payload: { label: String(keyLabelInput.text || "").trim(), key: k } })
                                keyValInput.text = ""
                                keyLabelInput.text = ""
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                  Text {
                    text: "THEME (OMARCHY & TEMPLATE)"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: 10
                    font.bold: true
                    color: Commons.Color.muted
                  }

                  Flow {
                    width: parent.width
                    spacing: Commons.Style.space(5)
                    Repeater {
                      model: root.widgetThemes
                      delegate: Rectangle {
                        width: themeLbl.implicitWidth + Commons.Style.space(12)
                        height: Commons.Style.space(22)
                        radius: Math.max(4, root.panelRadius - 5)
                        color: root.widgetTheme === modelData.id ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.05)
                        border.width: 1
                        border.color: root.widgetTheme === modelData.id ? Commons.Color.accent : root.surfaceBorder
                        Text {
                          id: themeLbl
                          anchors.centerIn: parent
                          text: modelData.label
                          textFormat: Text.PlainText
                          font.family: Commons.Style.font.family
                          font.pixelSize: Commons.Style.font.caption
                          color: root.widgetTheme === modelData.id ? Commons.Color.background : root.surfaceText
                        }
                        MouseArea {
                          anchors.fill: parent
                          cursorShape: Qt.PointingHandCursor
                          onClicked: {
                            root.widgetTheme = modelData.id
                            root.sendCtl({ cmd: "set_live_config", reconnect: false, config: { widgetTheme: modelData.id } })
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // 2. Desktop Automation Card (Goal + Live Preview + Gate + Step Log)
        Loader {
          id: automationLoader
          active: !root.minimized && root.showAutomationCard && (root.cuGoal !== "" || cuStepsModel.count > 0 || root.pendingGate !== null)
          visible: active
          anchors.right: parent.right
          sourceComponent: automationComponent
        }

        Component {
          id: automationComponent
          Rectangle {
            width: Commons.Style.space(420)
            implicitWidth: Commons.Style.space(420)
            height: Math.min(Commons.Style.space(380), Math.max(Commons.Style.space(100), autoCol.implicitHeight + Commons.Style.space(22)))
            implicitHeight: height
            radius: root.panelRadius
            color: root.surfaceBg
            border.width: 1
            border.color: root.pendingGate !== null ? "#fbbf24" : (root.automationRunning ? Commons.Color.accent : root.surfaceBorder)

            ColumnLayout {
              id: autoCol
              anchors.fill: parent
              anchors.margins: Commons.Style.space(10)
              spacing: Commons.Style.space(7)

              // Status + Controls header
              RowLayout {
                Layout.fillWidth: true
                spacing: Commons.Style.space(6)
                Rectangle {
                  height: 18
                  width: autoBadgeLbl.implicitWidth + 12
                  radius: 9
                  color: root.pendingGate !== null || root.cuStatus === "take_control"
                    ? Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.22)
                    : (root.cuStatus === "error" || root.cuStatus === "blocked")
                      ? Qt.rgba(248 / 255, 113 / 255, 113 / 255, 0.22)
                      : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.20)
                  Text {
                    id: autoBadgeLbl
                    anchors.centerIn: parent
                    text: root.cuStatus === "take_control"
                      ? "TAKE CONTROL"
                      : root.cuStatus === "running"
                        ? (root.cuNode !== "" && root.cuNode !== "idle" ? root.cuNode.toUpperCase() : "ACTING") + " (" + cuStepsModel.count + ")"
                        : root.cuStatus === "awaiting_approval"
                          ? "APPROVAL NEEDED"
                          : root.cuStatus.toUpperCase()
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: root.pendingGate !== null || root.cuStatus === "take_control" ? "#fbbf24" : (root.cuStatus === "error" || root.cuStatus === "blocked" ? "#fca5a5" : Commons.Color.accent)
                  }
                }
                Text {
                  text: root.cuModel.replace("gemini-", "") + (root.cuJevCount > 0 ? " · JEV:" + root.cuJevCount : "") + (root.cuMonitor !== "" ? " · " + root.cuMonitor : "")
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.caption
                  color: Commons.Color.muted
                  elide: Text.ElideRight
                  Layout.fillWidth: true
                }
                Rectangle {
                  visible: root.cuStatus === "running"
                  height: 20
                  width: tcChipLbl.implicitWidth + 12
                  radius: 10
                  color: Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.20)
                  border.width: 1
                  border.color: Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.55)
                  Text {
                    id: tcChipLbl
                    anchors.centerIn: parent
                    text: "Take Control"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: "#fde047"
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.sendCtl({ cmd: "take_control", reason: "User clicked Take Control" })
                  }
                }
                Rectangle {
                  visible: root.cuPreviewDataUri !== ""
                  height: 20
                  width: prevChipLbl.implicitWidth + 12
                  radius: 10
                  color: root.showPreviewThumb ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.07)
                  Text {
                    id: prevChipLbl
                    anchors.centerIn: parent
                    text: root.showPreviewThumb ? "Hide Preview" : "Preview"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.showPreviewThumb = !root.showPreviewThumb
                  }
                }
                Rectangle {
                  visible: root.automationRunning
                  height: 20
                  width: stopChipLbl.implicitWidth + 12
                  radius: 10
                  color: Qt.rgba(248 / 255, 113 / 255, 113 / 255, 0.24)
                  Text {
                    id: stopChipLbl
                    anchors.centerIn: parent
                    text: "Stop"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: "#fca5a5"
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.sendCtl({ cmd: "stop_automation" })
                  }
                }
                Rectangle {
                  visible: !root.automationRunning
                  height: 20
                  width: 20
                  radius: 10
                  color: Qt.rgba(1, 1, 1, 0.07)
                  Text {
                    anchors.centerIn: parent
                    text: "✕"
                    textFormat: Text.PlainText
                    font.pixelSize: 10
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      root.showAutomationCard = false
                      root.minimized = false
                    }
                  }
                }
              }

              // Goal summary
              Text {
                Layout.fillWidth: true
                text: root.cuGoal
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.bodySmall
                font.bold: true
                color: root.surfaceText
                wrapMode: Text.WordWrap
                maximumLineCount: 2
                elide: Text.ElideRight
              }

              // OpenMUSE-style Take Control / Hand Back Card
              Rectangle {
                visible: root.cuStatus === "take_control"
                Layout.fillWidth: true
                implicitHeight: tcCol.implicitHeight + 14
                radius: Math.max(6, root.panelRadius - 2)
                color: Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.14)
                border.width: 1
                border.color: "#fbbf24"
                ColumnLayout {
                  id: tcCol
                  anchors.fill: parent
                  anchors.margins: 7
                  spacing: 5
                  Text {
                    Layout.fillWidth: true
                    text: "Human Control Active — act on screen, then hand back"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    font.bold: true
                    color: "#fde047"
                    wrapMode: Text.WordWrap
                  }
                  Text {
                    Layout.fillWidth: true
                    visible: root.cuTakeControlReason !== ""
                    text: root.cuTakeControlReason
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                    wrapMode: Text.WordWrap
                  }
                  Rectangle {
                    Layout.fillWidth: true
                    height: 26
                    radius: 6
                    color: "#34d399"
                    Text {
                      anchors.centerIn: parent
                      text: "Hand Back to Gemini"
                      textFormat: Text.PlainText
                      font.bold: true
                      font.pixelSize: Commons.Style.font.bodySmall
                      color: "#052e16"
                    }
                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: root.sendCtl({ cmd: "hand_back_control", note: "Desktop user handed back control" })
                    }
                  }
                }
              }

              // Confirmation Gate Card
              Rectangle {
                visible: root.pendingGate !== null
                Layout.fillWidth: true
                implicitHeight: gateCol.implicitHeight + 14
                radius: Math.max(6, root.panelRadius - 2)
                color: Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.14)
                border.width: 1
                border.color: "#fbbf24"
                ColumnLayout {
                  id: gateCol
                  anchors.fill: parent
                  anchors.margins: 7
                  spacing: 5
                  Text {
                    Layout.fillWidth: true
                    text: root.pendingGate ? ("Approve? " + root.pendingGate.intent) : ""
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    font.bold: true
                    color: "#fde047"
                    wrapMode: Text.WordWrap
                  }
                  Text {
                    Layout.fillWidth: true
                    visible: root.pendingGate && root.pendingGate.explanation !== ""
                    text: root.pendingGate ? root.pendingGate.explanation : ""
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                    wrapMode: Text.WordWrap
                  }
                  RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Rectangle {
                      Layout.fillWidth: true
                      height: 26
                      radius: 6
                      color: Qt.rgba(248 / 255, 113 / 255, 113 / 255, 0.22)
                      border.width: 1
                      border.color: "#f87171"
                      Text {
                        anchors.centerIn: parent
                        text: "Deny"
                        textFormat: Text.PlainText
                        font.bold: true
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: "#fca5a5"
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: if (root.pendingGate) root.sendCtl({ cmd: "reply_gate", gateId: root.pendingGate.gateId, approved: false })
                      }
                    }
                    Rectangle {
                      Layout.fillWidth: true
                      height: 26
                      radius: 6
                      color: "#34d399"
                      Text {
                        anchors.centerIn: parent
                        text: "Approve"
                        textFormat: Text.PlainText
                        font.bold: true
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: "#052e16"
                      }
                      MouseArea {
                        anchors.fill: parent
                        cursorShape: Qt.PointingHandCursor
                        onClicked: if (root.pendingGate) root.sendCtl({ cmd: "reply_gate", gateId: root.pendingGate.gateId, approved: true })
                      }
                    }
                  }
                }
              }

              // Live Screenshot Preview Thumbnail
              Rectangle {
                visible: root.showPreviewThumb && root.cuPreviewDataUri !== ""
                Layout.fillWidth: true
                height: 124
                radius: Math.max(6, root.panelRadius - 2)
                color: Qt.rgba(0, 0, 0, 0.35)
                border.width: 1
                border.color: root.surfaceBorder
                clip: true
                Image {
                  anchors.fill: parent
                  anchors.margins: 2
                  source: root.cuPreviewDataUri
                  fillMode: Image.PreserveAspectFit
                  asynchronous: true
                  cache: false
                }
              }

              // Current model thought
              Text {
                visible: root.cuThought !== "" && root.automationRunning
                Layout.fillWidth: true
                text: root.cuThought
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.italic: true
                color: "#7dd3fc"
                elide: Text.ElideRight
              }

              // Scrollable step trace
              Flickable {
                visible: cuStepsModel.count > 0
                Layout.fillWidth: true
                Layout.fillHeight: true
                implicitHeight: Math.min(115, stepsCol.implicitHeight)
                contentWidth: width
                contentHeight: stepsCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds

                Column {
                  id: stepsCol
                  width: parent.width
                  spacing: 3
                  Repeater {
                    model: cuStepsModel
                    delegate: Row {
                      width: stepsCol.width
                      spacing: 5
                      Text {
                        text: stepStatus === "done" ? "✓" : ((stepStatus === "error" || stepStatus === "blocked" || stepStatus === "denied") ? "!" : "⋯")
                        textFormat: Text.PlainText
                        font.pixelSize: Commons.Style.font.caption
                        font.bold: true
                        color: stepStatus === "done" ? "#34d399" : ((stepStatus === "error" || stepStatus === "blocked" || stepStatus === "denied") ? "#f87171" : Commons.Color.accent)
                      }
                      Rectangle {
                        height: 15
                        width: srcBadgeLbl.implicitWidth + 6
                        radius: 4
                        anchors.verticalCenter: parent.verticalCenter
                        color: stepSource === "jev"
                          ? Qt.rgba(52 / 255, 211 / 255, 153 / 255, 0.22)
                          : stepSource === "os"
                            ? Qt.rgba(56 / 255, 189 / 255, 248 / 255, 0.22)
                            : stepSource === "human"
                              ? Qt.rgba(251 / 255, 191 / 255, 36 / 255, 0.22)
                              : Qt.rgba(148 / 255, 163 / 255, 184 / 255, 0.18)
                        Text {
                          id: srcBadgeLbl
                          anchors.centerIn: parent
                          text: stepSource === "jev" ? "JEV" : (stepSource === "os" ? "OS" : (stepSource === "human" ? "H" : "CU"))
                          textFormat: Text.PlainText
                          font.pixelSize: 9
                          font.bold: true
                          color: stepSource === "jev" ? "#6ee7b7" : (stepSource === "os" ? "#7dd3fc" : (stepSource === "human" ? "#fde047" : Commons.Color.muted))
                        }
                      }
                      Text {
                        width: Math.max(70, parent.width - 122)
                        text: "#" + seq + " " + intent
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.caption
                        color: root.surfaceText
                        elide: Text.ElideRight
                      }
                      Text {
                        width: 68
                        horizontalAlignment: Text.AlignRight
                        text: argsSummary
                        textFormat: Text.PlainText
                        font.pixelSize: 10
                        color: Commons.Color.muted
                        elide: Text.ElideRight
                      }
                    }
                  }
                }
              }

              // Outcome summary
              Text {
                visible: root.cuSummary !== "" && !root.automationRunning
                Layout.fillWidth: true
                text: root.cuSummary
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                color: (root.cuStatus === "error" || root.cuStatus === "blocked") ? "#fca5a5" : "#34d399"
                wrapMode: Text.WordWrap
                maximumLineCount: 3
                elide: Text.ElideRight
              }
            }
          }
        }

        // 3. Streaming Voice Transcript Card (compact, toggleable)
        Loader {
          id: transcriptLoader
          active: !root.minimized && root.showTranscriptCard && transcriptModel.count > 0
          visible: active
          anchors.right: parent.right
          sourceComponent: transcriptComponent
        }

        Component {
          id: transcriptComponent
          Rectangle {
            width: Commons.Style.space(420)
            implicitWidth: Commons.Style.space(420)
            readonly property real maxBodyH: root.transcriptExpanded ? Commons.Style.space(260) : Commons.Style.space(135)
            height: Math.min(maxBodyH, Math.max(Commons.Style.space(62), transcriptCol.implicitHeight + Commons.Style.space(40)))
            implicitHeight: height
            radius: root.panelRadius
            color: root.surfaceBg
            border.width: 1
            border.color: root.voiceSpeaking ? Commons.Color.accent : root.surfaceBorder

            HoverHandler {
              onHoveredChanged: root.transcriptHovered = hovered
            }

            ColumnLayout {
              anchors.fill: parent
              anchors.margins: Commons.Style.space(10)
              spacing: Commons.Style.space(6)

              RowLayout {
                Layout.fillWidth: true
                spacing: Commons.Style.space(6)
                Rectangle {
                  height: 18
                  width: hdrBadgeLbl.implicitWidth + 12
                  radius: 9
                  color: Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.20)
                  Text {
                    id: hdrBadgeLbl
                    anchors.centerIn: parent
                    text: root.activityBadge !== "" ? root.activityBadge : "VOICE"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.accent
                  }
                }
                Item { Layout.fillWidth: true }
                Rectangle {
                  height: 20
                  width: expChipLbl.implicitWidth + 12
                  radius: 10
                  color: Qt.rgba(1, 1, 1, 0.07)
                  Text {
                    id: expChipLbl
                    anchors.centerIn: parent
                    text: root.transcriptExpanded ? "Compact" : "Expand"
                    textFormat: Text.PlainText
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.transcriptExpanded = !root.transcriptExpanded
                  }
                }
                Rectangle {
                  height: 20
                  width: clrChipLbl.implicitWidth + 12
                  radius: 10
                  color: Qt.rgba(1, 1, 1, 0.06)
                  Text {
                    id: clrChipLbl
                    anchors.centerIn: parent
                    text: "Clear"
                    textFormat: Text.PlainText
                    font.pixelSize: Commons.Style.font.caption
                    color: Commons.Color.muted
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.clearTranscript()
                  }
                }
                Rectangle {
                  height: 20
                  width: 20
                  radius: 10
                  color: Qt.rgba(1, 1, 1, 0.06)
                  Text {
                    anchors.centerIn: parent
                    text: "✕"
                    textFormat: Text.PlainText
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.showTranscriptCard = false
                  }
                }
              }

              Flickable {
                id: transcriptFlick
                Layout.fillWidth: true
                Layout.fillHeight: true
                contentWidth: width
                contentHeight: transcriptCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds

                onContentYChanged: {
                  if (root._programmaticScroll) return
                  var dist = (contentHeight - height) - contentY
                  root.transcriptPinned = !(dist > 28 && contentHeight > height)
                }
                onContentHeightChanged: {
                  if (root.transcriptPinned) Qt.callLater(root.scrollTranscriptToBottom)
                }

                Column {
                  id: transcriptCol
                  width: transcriptFlick.width
                  spacing: Commons.Style.space(5)
                  Repeater {
                    model: transcriptModel
                    delegate: Row {
                      id: turnRow
                      required property string role
                      required property string badge
                      required property string entryText
                      required property bool streaming
                      width: transcriptCol.width
                      spacing: Commons.Style.space(6)
                      Rectangle {
                        visible: turnRow.badge !== ""
                        width: Math.max(24, turnBadgeLbl.implicitWidth + 10)
                        height: 16
                        radius: 8
                        color: turnRow.role === "user" ? Qt.rgba(1, 1, 1, 0.12) : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.18)
                        Text {
                          id: turnBadgeLbl
                          anchors.centerIn: parent
                          text: turnRow.badge
                          textFormat: Text.PlainText
                          font.pixelSize: 9
                          font.bold: true
                          color: turnRow.role === "user" ? Commons.Color.muted : Commons.Color.accent
                        }
                      }
                      Text {
                        width: Math.max(40, transcriptCol.width - (turnRow.badge !== "" ? (turnBadgeLbl.implicitWidth + 24) : 4))
                        text: turnRow.streaming ? (turnRow.entryText + " ▋") : turnRow.entryText
                        textFormat: Text.PlainText
                        font.family: Commons.Style.font.family
                        font.pixelSize: Commons.Style.font.bodySmall
                        color: turnRow.role === "user" ? Commons.Color.muted : root.surfaceText
                        wrapMode: Text.WordWrap
                      }
                    }
                  }
                }
              }

              Connections {
                target: root
                function onTranscriptUpdated() {
                  if (root.transcriptPinned) {
                    var maxY = Math.max(0, transcriptFlick.contentHeight - transcriptFlick.height)
                    root._programmaticScroll = true
                    transcriptFlick.contentY = maxY
                    root._programmaticScroll = false
                  }
                }
              }
            }
          }
        }

        // 4. Inline Automation Task / PTT Bar
        Loader {
          id: textBarLoader
          active: !root.minimized && (root.showTextBar || root.vadMode === "manual")
          visible: active
          anchors.right: parent.right
          sourceComponent: textBarComponent
        }

        Component {
          id: textBarComponent
          Rectangle {
            width: Commons.Style.space(420)
            height: Commons.Style.space(40)
            implicitWidth: Commons.Style.space(420)
            implicitHeight: Commons.Style.space(40)
            radius: 20
            color: root.surfaceBg
            border.width: 1
            border.color: root.surfaceBorder

            RowLayout {
              anchors.fill: parent
              anchors.leftMargin: Commons.Style.space(8)
              anchors.rightMargin: Commons.Style.space(6)
              spacing: Commons.Style.space(6)

              Rectangle {
                visible: root.vadMode === "manual" && root.voiceConnected
                width: Commons.Style.space(74)
                height: Commons.Style.space(28)
                radius: 14
                color: root.pttPressed ? Commons.Color.accent : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22)
                Text {
                  anchors.centerIn: parent
                  text: root.pttPressed ? "Live..." : "Hold PTT"
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.bodySmall
                  font.bold: true
                  color: root.pttPressed ? Commons.Color.background : Commons.Color.accent
                }
                MouseArea {
                  anchors.fill: parent
                  onPressed: { root.pttPressed = true; root.sendCtl({ cmd: "ptt_start" }) }
                  onReleased: { root.pttPressed = false; root.sendCtl({ cmd: "ptt_end" }) }
                }
              }

              TextField {
                id: autoInputField
                Layout.fillWidth: true
                placeholderText: "Message Apsara Live..."
                color: root.surfaceText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.bodySmall
                background: Item {}
                onAccepted: runAutoBtn.send()
              }

              Rectangle {
                id: runAutoBtn
                width: Commons.Style.space(58)
                height: Commons.Style.space(28)
                radius: 14
                color: Commons.Color.accent
                function send() {
                  var t = autoInputField.text.trim()
                  if (!t) return
                  autoInputField.text = ""
                  root.sendCtl({ cmd: "send_text", text: t })
                }
                Text {
                  anchors.centerIn: parent
                  text: "Send"
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.bodySmall
                  font.bold: true
                  color: Commons.Color.background
                }
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: runAutoBtn.send()
                }
              }
            }
          }
        }

        // 5. Minimized Corner Capsule (Orb + comfortable Mute button)
        Rectangle {
          id: miniOrb
          visible: root.minimized
          anchors.right: parent.right
          width: miniRow.implicitWidth + Commons.Style.space(14)
          height: Commons.Style.space(52)
          radius: height / 2
          color: root.surfaceBg
          border.width: 1
          border.color: (root.voiceConnected || root.automationRunning) ? Commons.Color.accent : root.surfaceBorder

          Row {
            id: miniRow
            anchors.centerIn: parent
            spacing: Commons.Style.space(8)

            Rectangle {
              visible: root.supportsSpeechSpeed
              width: miniSpdLbl.implicitWidth + 12
              height: 30
              radius: 15
              anchors.verticalCenter: parent.verticalCenter
              color: Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.16)
              border.width: 1
              border.color: Commons.Color.accent
              Text {
                id: miniSpdLbl
                anchors.centerIn: parent
                text: root.speechSpeed + "x"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: 10
                font.bold: true
                color: Commons.Color.accent
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                  var spds = root.speechSpeeds
                  var idx = spds.indexOf(root.speechSpeed)
                  var next = spds[(idx + 1) % spds.length]
                  root.speechSpeed = next
                  root.sendCtl({ cmd: "set_live_config", config: { speechSpeed: next } })
                }
              }
            }

            Rectangle {
              width: 30
              height: 30
              radius: 15
              anchors.verticalCenter: parent.verticalCenter
              color: root.micMuted ? "#ef4444" : Qt.rgba(1, 1, 1, 0.09)
              border.width: 1
              border.color: root.micMuted ? "#fca5a5" : root.surfaceBorder
              Text {
                anchors.centerIn: parent
                text: root.micMuted ? "󰍭" : "󰍬"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: 14
                color: root.micMuted ? "#ffffff" : root.surfaceText
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.sendCtl({ cmd: "set_muted", muted: !root.micMuted })
              }
            }

            ApsaraSiriCore {
              anchors.verticalCenter: parent.verticalCenter
              active: root.opened && root.minimized
              connected: root.voiceConnected
              listening: root.voiceListening
              speaking: root.voiceSpeaking
              thinking: root.thinkingActive || root.automationRunning
              muted: root.micMuted
              audioLevel: root.audioLevel
              coreSize: 38
              themeId: root.widgetTheme
              onClicked: root.minimized = false
            }

            Rectangle {
              width: 26
              height: 26
              radius: 13
              anchors.verticalCenter: parent.verticalCenter
              color: Qt.rgba(1, 1, 1, 0.08)
              border.width: 1
              border.color: root.surfaceBorder
              Text {
                anchors.centerIn: parent
                text: "✕"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: 11
                color: root.surfaceText
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: root.close()
              }
            }
          }
        }

        // 5b. Main Compact Floating Siri-Robot Automation Pill
        Rectangle {
          id: mainPill
          visible: !root.minimized
          anchors.right: parent.right
          width: pillRow.implicitWidth + Commons.Style.space(24)
          height: Commons.Style.space(72)
          radius: height / 2
          color: root.surfaceBg
          border.width: 1
          border.color: (root.voiceConnected || root.automationRunning) ? Commons.Color.accent : root.surfaceBorder

          Row {
            id: pillRow
            anchors.centerIn: parent
            spacing: Commons.Style.space(10)

            ApsaraSiriCore {
              anchors.verticalCenter: parent.verticalCenter
              active: root.opened && !root.minimized
              connected: root.voiceConnected
              listening: root.voiceListening
              speaking: root.voiceSpeaking
              thinking: root.thinkingActive || root.automationRunning
              muted: root.micMuted
              audioLevel: root.audioLevel
              coreSize: 52
              themeId: root.widgetTheme
              onClicked: root.toggleVoice()
            }

            Column {
              anchors.verticalCenter: parent.verticalCenter
              spacing: 2
              Text {
                text: !root.backendOnline
                  ? "Backend Offline"
                  : root.automationRunning
                    ? ("Acting" + (cuStepsModel.count > 0 ? " (" + cuStepsModel.count + ")" : "..."))
                    : root.statusText
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.body
                font.bold: true
                color: root.surfaceText
              }
              Row {
                spacing: 6
                Rectangle {
                  height: 16
                  width: modelChipLbl.implicitWidth + 10
                  radius: 8
                  color: Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.18)
                  Text {
                    id: modelChipLbl
                    anchors.centerIn: parent
                    text: (root.voiceConnected ? root.activeModel : root.configuredModel)
                            .replace("gemini-", "")
                            .replace("-flash-live-preview", "") +
                          " · " + root.cuModel.replace("gemini-", "")
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: Commons.Color.accent
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      if (transcriptModel.count > 0) {
                        root.showTranscriptCard = !root.showTranscriptCard
                      } else {
                        root.showAutomationCard = !root.showAutomationCard
                      }
                    }
                  }
                }
                Rectangle {
                  visible: !root.backendOnline
                  height: 16
                  width: startBkLbl.implicitWidth + 10
                  radius: 8
                  color: "#22d3ee"
                  Text {
                    id: startBkLbl
                    anchors.centerIn: parent
                    text: "Start"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    font.bold: true
                    color: "#082f49"
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      if (!backendStartProc.running) backendStartProc.running = true
                    }
                  }
                }
              }
            }

            // Automation-Only Quick Pill Buttons
            Repeater {
              model: [
                { id: "mute", glyph: root.micMuted ? "󰍭" : "󰍬", active: root.micMuted },
                { id: "auto", glyph: "󰚩", active: root.showAutomationCard || root.automationRunning },
                { id: "text", glyph: "󰍡", active: root.showTextBar },
                { id: "drawer", glyph: "󰙵", active: root.showDrawer },
                { id: "minimize", glyph: "󰖰", active: false },
                { id: "close", glyph: "󰅖", active: false }
              ]
              delegate: Rectangle {
                anchors.verticalCenter: parent.verticalCenter
                width: Commons.Style.space(32)
                height: Commons.Style.space(32)
                radius: 16
                color: modelData.active
                  ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22)
                  : (btnMouse.containsMouse ? Qt.rgba(1, 1, 1, 0.1) : "transparent")
                Text {
                  anchors.centerIn: parent
                  text: modelData.glyph
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.title
                  color: modelData.active ? Commons.Color.accent : root.surfaceText
                }
                MouseArea {
                  id: btnMouse
                  anchors.fill: parent
                  hoverEnabled: true
                  cursorShape: Qt.PointingHandCursor
                  onClicked: {
                    if (modelData.id === "mute") {
                      root.sendCtl({ cmd: "set_muted", muted: !root.micMuted })
                    } else if (modelData.id === "auto") {
                      root.showAutomationCard = !root.showAutomationCard
                    } else if (modelData.id === "text") {
                      root.showTextBar = !root.showTextBar
                    } else if (modelData.id === "drawer") {
                      root.showDrawer = !root.showDrawer
                    } else if (modelData.id === "minimize") {
                      root.minimized = true
                      root.showDrawer = false
                      root.showTextBar = false
                    } else if (modelData.id === "close") {
                      if (root.voiceConnected || root.voiceConnecting) root.sendCtl({ cmd: "stop_voice" })
                      root.dismiss()
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
