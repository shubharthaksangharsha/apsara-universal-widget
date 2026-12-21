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

  readonly property color surfaceBg: Commons.Color.menu.background
  readonly property color surfaceBorder: Commons.Color.menu.border
  readonly property color surfaceText: Commons.Color.menu.text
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
  property bool screenSharing: false
  property bool thinkingActive: false
  property real audioLevel: 0.0
  property string statusText: "Talk to Apsara"

  property string activeModel: "gemini-4-live"
  property string configuredModel: "gemini-4-live"
  property string configuredVoice: "Aoede"
  property string vadMode: "auto"
  property string thinkingLevel: "medium"
  property string agentThinkingLevel: "high"
  property bool includeThoughts: true
  property bool proactiveAudio: true
  property bool proactiveVideo: true
  property bool wakewordEnabled: true
  property bool wakewordGreeting: true
  property string wakewordSound: "play.wav"
  property real wakewordThreshold: 0.65
  property var wakewordSounds: [
    { id: "play.wav", label: "Steam: play.wav" },
    { id: "chime_play.wav", label: "Chime: chime_play.wav" }
  ]

  property var liveModels: [
    { id: "gemini-4-live", label: "Gemini 4 Live" },
    { id: "gemini-3.1-flash-live-preview", label: "Gemini 3.1 Live" }
  ]
  property var availableVoices: ["Aoede", "Kore", "Puck", "Charon", "Fenrir", "Leda", "Orus", "Zephyr"]
  property var agentsList: []
  property var toolsList: []

  // UI drawer toggles
  property bool showTextBar: false
  property bool showDrawer: false
  property string drawerTab: "live" // "live" | "agents" | "tools"
  property bool pttPressed: false

  // OpenGrokBot-style streaming transcript state
  property string activityBadge: ""
  property string activityText: ""
  property bool showTranscriptCard: false
  property bool transcriptPinned: true
  property bool transcriptExpanded: false
  property bool transcriptHovered: false
  property bool streamActive: false
  property string openTurnRole: ""
  property bool _programmaticScroll: false
  property var _agentThoughtLen: ({})
  property var _agentTerminalShown: ({})
  property string selectedAgentModel: "gemini-4-hydrogen"
  property var _pendingCtl: []
  property bool _ctlReady: false

  signal transcriptUpdated()

  readonly property int runningAgentCount: {
    var c = 0
    for (var i = 0; i < agentsList.length; i++) {
      var st = agentsList[i].status
      if (st === "in_progress" || st === "queued") c++
    }
    return c
  }

  readonly property bool daemonNeeded: root.opened || root.voiceConnected || root.voiceConnecting || root.runningAgentCount > 0 || root.thinkingActive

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

  function pruneAgentCaches(list) {
    if (!Array.isArray(list)) return
    var keep = {}
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id) keep[list[i].id] = true
    }
    for (var tk in root._agentThoughtLen) {
      if (!keep[tk]) delete root._agentThoughtLen[tk]
    }
    for (var dk in root._agentTerminalShown) {
      if (!keep[dk]) delete root._agentTerminalShown[dk]
    }
  }

  function open(payloadJson) {
    panelUnloadTimer.stop()
    root.opened = true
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
        if (payload.tab) {
          root.drawerTab = payload.tab
          root.showDrawer = true
        }
        if (payload.voice) {
          sendCtl({ cmd: "start_voice", wakeGreeting: Boolean(payload.wakeGreeting) })
        } else if (payload.stopVoice) {
          sendCtl({ cmd: "stop_voice" })
        }
        if (payload.text) {
          sendCtl({ cmd: "send_text", text: payload.text })
        }
      } catch (e) {
        // Ignore non-JSON payload
      }
    }
  }

  function close() {
    root.opened = false
    root.showDrawer = false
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
      if (transcriptModel.count > 18) {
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
          root.vadMode = msg.live.config.vadMode || root.vadMode
          root.thinkingLevel = msg.live.config.thinkingLevel || root.thinkingLevel
          root.agentThinkingLevel = msg.live.config.agentThinkingLevel || root.agentThinkingLevel
          if (msg.live.config.includeThoughts !== undefined) root.includeThoughts = Boolean(msg.live.config.includeThoughts)
          if (msg.live.config.proactiveAudio !== undefined) root.proactiveAudio = Boolean(msg.live.config.proactiveAudio)
          if (msg.live.config.proactiveVideo !== undefined) root.proactiveVideo = Boolean(msg.live.config.proactiveVideo)
        }
        if (msg.live.models) root.liveModels = msg.live.models
        if (msg.live.voices) root.availableVoices = msg.live.voices
      }
      if (msg.agents) {
        root.agentsList = msg.agents
        root.pruneAgentCaches(msg.agents)
      }
      if (msg.tools) root.toolsList = msg.tools
      if (msg.wakeword) {
        if (msg.wakeword.config) {
          if (msg.wakeword.config.enabled !== undefined) root.wakewordEnabled = Boolean(msg.wakeword.config.enabled)
          if (msg.wakeword.config.wakeGreeting !== undefined) root.wakewordGreeting = Boolean(msg.wakeword.config.wakeGreeting)
          if (msg.wakeword.config.sound) root.wakewordSound = msg.wakeword.config.sound
          if (msg.wakeword.config.threshold !== undefined) root.wakewordThreshold = Number(msg.wakeword.config.threshold)
        }
        if (msg.wakeword.sounds) root.wakewordSounds = msg.wakeword.sounds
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
    } else if (ev === "screen_share_state") {
      root.screenSharing = Boolean(msg.active)
    } else if (ev === "live_ready") {
      if (msg.model) root.activeModel = msg.model
      if (msg.config) {
        if (msg.config.proactiveAudio !== undefined) root.proactiveAudio = Boolean(msg.config.proactiveAudio)
        if (msg.config.proactiveVideo !== undefined) root.proactiveVideo = Boolean(msg.config.proactiveVideo)
      }
      root.statusText = "Listening..."
    } else if (ev === "live_config" && msg.config) {
      root.configuredModel = msg.config.model || root.configuredModel
      root.configuredVoice = msg.config.voice || root.configuredVoice
      root.vadMode = msg.config.vadMode || root.vadMode
      root.thinkingLevel = msg.config.thinkingLevel || root.thinkingLevel
      root.agentThinkingLevel = msg.config.agentThinkingLevel || root.agentThinkingLevel
      if (msg.config.includeThoughts !== undefined) root.includeThoughts = Boolean(msg.config.includeThoughts)
      if (msg.config.proactiveAudio !== undefined) root.proactiveAudio = Boolean(msg.config.proactiveAudio)
      if (msg.config.proactiveVideo !== undefined) root.proactiveVideo = Boolean(msg.config.proactiveVideo)
      if (msg.config.activeModel) root.activeModel = msg.config.activeModel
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
    } else if (ev === "agents_snapshot" && msg.agents) {
      root.agentsList = msg.agents
      root.pruneAgentCaches(msg.agents)
      for (var k = 0; k < msg.agents.length; k++) {
        var ag = msg.agents[k]
        if (ag && (ag.status === "in_progress" || ag.status === "completed") && root.includeThoughts && ag.thoughtSummary) {
          var prevL = root._agentThoughtLen[ag.id] || 0
          if (ag.thoughtSummary.length > prevL) {
            root._agentThoughtLen[ag.id] = ag.thoughtSummary.length
            root.pushTranscriptEvent("thought", "THINK", "[" + (ag.modelLabel || ag.model) + "] " + ag.thoughtSummary)
          }
        }
      }
    } else if (ev === "agent_update" && msg.agent) {
      var updated = msg.agent
      var copy = root.agentsList.slice()
      var foundIdx = -1
      for (var i = 0; i < copy.length; i++) {
        if (copy[i].id === updated.id) {
          foundIdx = i
          break
        }
      }
      if (foundIdx >= 0) copy[foundIdx] = updated
      else copy.unshift(updated)
      root.agentsList = copy.slice(0, 30)
      if (root.includeThoughts && updated.thoughtSummary) {
        var prevLen = root._agentThoughtLen[updated.id] || 0
        if (updated.thoughtSummary.length > prevLen) {
          root._agentThoughtLen[updated.id] = updated.thoughtSummary.length
          root.pushTranscriptEvent("thought", "THINK", "[" + (updated.modelLabel || updated.model) + "] " + updated.thoughtSummary)
        }
      }
      if ((updated.status === "completed" || updated.status === "failed") && !root._agentTerminalShown[updated.id]) {
        root._agentTerminalShown[updated.id] = true
        root.pushTranscriptEvent("agent", String(updated.status).toUpperCase(), (updated.modelLabel || updated.model) + ": " + String(updated.prompt || ""))
      }
    } else if (ev === "tools_updated" && msg.tools) {
      root.toolsList = msg.tools
    } else if (ev === "wakeword_config") {
      if (msg.config) {
        if (msg.config.enabled !== undefined) root.wakewordEnabled = Boolean(msg.config.enabled)
        if (msg.config.wakeGreeting !== undefined) root.wakewordGreeting = Boolean(msg.config.wakeGreeting)
        if (msg.config.sound) root.wakewordSound = msg.config.sound
        if (msg.config.threshold !== undefined) root.wakewordThreshold = Number(msg.config.threshold)
      }
      if (msg.sounds) root.wakewordSounds = msg.sounds
    } else if (ev === "close_widget") {
      root.showTranscriptCard = false
      root.transcriptExpanded = false
      root.close()
    } else if (ev === "error") {
      root.pushTranscriptEvent("error", "ERR", String(msg.message || "Error"))
    }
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
      WlrLayershell.keyboardFocus: root.showTextBar || root.showDrawer ? WlrKeyboardFocus.OnDemand : WlrKeyboardFocus.None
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

        // 1. Expandable Upward Drawer (Lazy-loaded only when open)
        Loader {
          id: drawerLoader
          active: root.showDrawer
          visible: active
          anchors.right: parent.right
          sourceComponent: drawerComponent
        }

        Component {
          id: drawerComponent
          Rectangle {
            width: Commons.Style.space(410)
            height: Commons.Style.space(390)
            implicitWidth: Commons.Style.space(410)
            implicitHeight: Commons.Style.space(390)
            radius: root.panelRadius
            color: root.surfaceBg
            border.width: 1
            border.color: root.surfaceBorder

        ColumnLayout {
          anchors.fill: parent
          anchors.margins: Commons.Style.space(12)
          spacing: Commons.Style.space(10)

          // Drawer Tabs
          RowLayout {
            Layout.fillWidth: true
            spacing: Commons.Style.space(6)
            Repeater {
              model: [
                { key: "live", label: "Gemini Live" },
                { key: "agents", label: "Gemini 4 Agents (" + root.agentsList.length + ")" },
                { key: "tools", label: "Tools (" + root.toolsList.length + ")" }
              ]
              delegate: Rectangle {
                Layout.fillWidth: true
                height: Commons.Style.space(28)
                radius: Math.max(4, root.panelRadius - 4)
                color: root.drawerTab === modelData.key ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                Text {
                  anchors.centerIn: parent
                  text: modelData.label
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.bodySmall
                  font.bold: true
                  color: root.drawerTab === modelData.key ? Commons.Color.background : root.surfaceText
                }
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.drawerTab = modelData.key
                }
              }
            }
          }

          // Tab 1: Gemini Live Settings
          Flickable {
            visible: root.drawerTab === "live"
            Layout.fillWidth: true
            Layout.fillHeight: true
            contentHeight: liveCol.implicitHeight
            clip: true

            Column {
              id: liveCol
              width: parent.width
              spacing: Commons.Style.space(10)

              Text {
                text: "LIVE MODEL"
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
                    height: Commons.Style.space(30)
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
                text: "VOICE & TURN DETECTION (VAD)"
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
                    width: voiceTxt.implicitWidth + Commons.Style.space(14)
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
                  height: Commons.Style.space(28)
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
                    onClicked: {
                      root.vadMode = "auto"
                      root.sendCtl({ cmd: "set_live_config", config: { vadMode: "auto" } })
                    }
                  }
                }
                Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(28)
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
                    onClicked: {
                      root.vadMode = "manual"
                      root.sendCtl({ cmd: "set_live_config", config: { vadMode: "manual" } })
                    }
                  }
                }
              }

              Text {
                text: "LIVE THINKING (GEMINI 4 LIVE)"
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
                    { key: "off", label: "Off" },
                    { key: "minimal", label: "Min" },
                    { key: "low", label: "Low" },
                    { key: "medium", label: "Med" },
                    { key: "high", label: "High" }
                  ]
                  delegate: Rectangle {
                    Layout.fillWidth: true
                    height: Commons.Style.space(26)
                    radius: Math.max(4, root.panelRadius - 4)
                    color: root.thinkingLevel === modelData.key ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                    Text {
                      anchors.centerIn: parent
                      text: modelData.label
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      color: root.thinkingLevel === modelData.key ? Commons.Color.background : root.surfaceText
                    }
                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: {
                        root.thinkingLevel = modelData.key
                        root.sendCtl({ cmd: "set_live_config", config: { thinkingLevel: modelData.key } })
                      }
                    }
                  }
                }
                Rectangle {
                  width: Commons.Style.space(76)
                  height: Commons.Style.space(26)
                  radius: Math.max(4, root.panelRadius - 4)
                  color: root.includeThoughts ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.06)
                  border.width: 1
                  border.color: root.includeThoughts ? Commons.Color.accent : root.surfaceBorder
                  Text {
                    anchors.centerIn: parent
                    text: root.includeThoughts ? "Thoughts" : "NoThk"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      var nextVal = !root.includeThoughts
                      root.includeThoughts = nextVal
                      root.sendCtl({ cmd: "set_live_config", config: { includeThoughts: nextVal } })
                    }
                  }
                }
              }

              Text {
                text: "PROACTIVE VISION & AUDIO"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: Commons.Color.muted
              }

              RowLayout {
                width: parent.width
                spacing: Commons.Style.space(8)
                Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(28)
                  radius: Math.max(4, root.panelRadius - 4)
                  color: root.proactiveVideo ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                  Text {
                    anchors.centerIn: parent
                    text: root.proactiveVideo ? "Proactive Video: ON" : "Proactive Video: OFF"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    color: root.proactiveVideo ? Commons.Color.background : root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      var nextVal = !root.proactiveVideo
                      root.proactiveVideo = nextVal
                      if (nextVal) root.proactiveAudio = true
                      root.sendCtl({
                        cmd: "set_live_config",
                        config: {
                          proactiveVideo: nextVal,
                          proactiveAudio: nextVal ? true : root.proactiveAudio
                        }
                      })
                    }
                  }
                }
                Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(28)
                  radius: Math.max(4, root.panelRadius - 4)
                  color: root.proactiveAudio ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22) : Qt.rgba(1, 1, 1, 0.06)
                  border.width: 1
                  border.color: root.proactiveAudio ? Commons.Color.accent : root.surfaceBorder
                  Text {
                    anchors.centerIn: parent
                    text: root.proactiveAudio ? "Proactive Audio: ON" : "Proactive Audio: OFF"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      var nextVal = !root.proactiveAudio
                      root.proactiveAudio = nextVal
                      if (!nextVal) root.proactiveVideo = false
                      root.sendCtl({
                        cmd: "set_live_config",
                        config: {
                          proactiveAudio: nextVal,
                          proactiveVideo: nextVal ? root.proactiveVideo : false
                        }
                      })
                    }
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
                spacing: Commons.Style.space(8)
                Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(28)
                  radius: Math.max(4, root.panelRadius - 4)
                  color: root.wakewordEnabled ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                  Text {
                    anchors.centerIn: parent
                    text: root.wakewordEnabled ? "Wake Word: ON" : "Wake Word: OFF"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    color: root.wakewordEnabled ? Commons.Color.background : root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      var nextVal = !root.wakewordEnabled
                      root.wakewordEnabled = nextVal
                      root.sendCtl({ cmd: "set_wakeword", config: { enabled: nextVal } })
                    }
                  }
                }
                Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(28)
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
                Rectangle {
                  width: Commons.Style.space(88)
                  height: Commons.Style.space(28)
                  radius: Math.max(4, root.panelRadius - 4)
                  color: Qt.rgba(1, 1, 1, 0.08)
                  border.width: 1
                  border.color: root.surfaceBorder
                  Text {
                    anchors.centerIn: parent
                    text: "Preview 󰕾"
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    color: root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: root.sendCtl({ cmd: "preview_wakeword_sound", sound: root.wakewordSound })
                  }
                }
              }

              Text {
                text: "SENSITIVITY"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: Commons.Color.muted
              }

              RowLayout {
                width: parent.width
                spacing: Commons.Style.space(6)
                Repeater {
                  model: [
                    { label: "Sensitive (0.55)", value: 0.55 },
                    { label: "Balanced (0.65)", value: 0.65 },
                    { label: "Strict (0.75)", value: 0.75 }
                  ]
                  delegate: Rectangle {
                    Layout.fillWidth: true
                    height: Commons.Style.space(24)
                    radius: Math.max(4, root.panelRadius - 5)
                    readonly property bool selected: Math.abs(root.wakewordThreshold - modelData.value) < 0.04
                    color: selected ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                    Text {
                      anchors.centerIn: parent
                      text: modelData.label
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      color: parent.selected ? Commons.Color.background : root.surfaceText
                    }
                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: {
                        root.wakewordThreshold = modelData.value
                        root.sendCtl({ cmd: "set_wakeword", config: { threshold: modelData.value } })
                      }
                    }
                  }
                }
              }

              Text {
                text: "WAKE TRIGGER SOUND"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: Commons.Color.muted
              }

              Flow {
                width: parent.width
                spacing: Commons.Style.space(6)
                Repeater {
                  model: root.wakewordSounds
                  delegate: Rectangle {
                    width: sndLbl.implicitWidth + Commons.Style.space(14)
                    height: Commons.Style.space(24)
                    radius: Math.max(4, root.panelRadius - 5)
                    color: root.wakewordSound === modelData.id ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                    border.width: root.wakewordSound === modelData.id ? 0 : 1
                    border.color: Qt.rgba(1, 1, 1, 0.08)
                    Text {
                      id: sndLbl
                      anchors.centerIn: parent
                      text: modelData.label
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      color: root.wakewordSound === modelData.id ? Commons.Color.background : root.surfaceText
                    }
                    MouseArea {
                      anchors.fill: parent
                      cursorShape: Qt.PointingHandCursor
                      onClicked: {
                        root.wakewordSound = modelData.id
                        root.sendCtl({ cmd: "set_wakeword", config: { sound: modelData.id } })
                        root.sendCtl({ cmd: "preview_wakeword_sound", sound: modelData.id })
                      }
                    }
                  }
                }
              }
            }
          }

          // Tab 2: Gemini 4 Background Agents
          ColumnLayout {
            visible: root.drawerTab === "agents"
            Layout.fillWidth: true
            Layout.fillHeight: true
            spacing: Commons.Style.space(8)

            Flow {
              Layout.fillWidth: true
              spacing: Commons.Style.space(4)
              Repeater {
                model: [
                  { id: "gemini-4-hydrogen", label: "4 Hydrogen" },
                  { id: "gemini-4-neon", label: "4 Neon" },
                  { id: "gemini-4-carbon", label: "4 Carbon" },
                  { id: "deep-research-preview-04-2026", label: "Deep Research" },
                  { id: "antigravity-preview-09-2026", label: "Antigravity" }
                ]
                delegate: Rectangle {
                  width: amLbl.implicitWidth + Commons.Style.space(12)
                  height: Commons.Style.space(22)
                  radius: 11
                  color: root.selectedAgentModel === modelData.id ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.07)
                  Text {
                    id: amLbl
                    anchors.centerIn: parent
                    text: modelData.label
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.selectedAgentModel === modelData.id ? Commons.Color.background : root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    onClicked: root.selectedAgentModel = modelData.id
                  }
                }
              }
            }

            RowLayout {
              Layout.fillWidth: true
              spacing: Commons.Style.space(5)
              Text {
                text: "Think:"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: Commons.Color.muted
              }
              Repeater {
                model: ["low", "medium", "high", "xhigh"]
                delegate: Rectangle {
                  Layout.fillWidth: true
                  height: Commons.Style.space(22)
                  radius: 10
                  readonly property bool isCapped: modelData === "xhigh" && (root.selectedAgentModel === "gemini-4-carbon" || root.selectedAgentModel === "gemini-4-argon")
                  color: root.agentThinkingLevel === modelData ? Commons.Color.accent : Qt.rgba(1, 1, 1, 0.06)
                  opacity: isCapped ? 0.45 : 1.0
                  Text {
                    anchors.centerIn: parent
                    text: modelData.toUpperCase()
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: root.agentThinkingLevel === modelData ? Commons.Color.background : root.surfaceText
                  }
                  MouseArea {
                    anchors.fill: parent
                    cursorShape: Qt.PointingHandCursor
                    onClicked: {
                      root.agentThinkingLevel = modelData
                      root.sendCtl({ cmd: "set_live_config", config: { agentThinkingLevel: modelData }, reconnect: false })
                    }
                  }
                }
              }
            }

            RowLayout {
              Layout.fillWidth: true
              spacing: Commons.Style.space(6)
              TextField {
                id: agentPromptField
                Layout.fillWidth: true
                placeholderText: "Launch Gemini 4 background agent..."
                color: root.surfaceText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.bodySmall
                background: Rectangle {
                  color: Qt.rgba(1, 1, 1, 0.06)
                  radius: 6
                  border.width: 1
                  border.color: root.surfaceBorder
                }
                onAccepted: runAgentBtn.trigger()
              }
              Rectangle {
                id: runAgentBtn
                width: Commons.Style.space(52)
                height: Commons.Style.space(30)
                radius: 6
                color: Commons.Color.accent
                function trigger() {
                  var p = agentPromptField.text.trim()
                  if (!p) return
                  agentPromptField.text = ""
                  root.sendCtl({
                    cmd: "run_agent",
                    model: root.selectedAgentModel,
                    prompt: p,
                    thinkingLevel: root.agentThinkingLevel
                  })
                }
                Text {
                  anchors.centerIn: parent
                  text: "Run"
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.bodySmall
                  font.bold: true
                  color: Commons.Color.background
                }
                MouseArea {
                  anchors.fill: parent
                  cursorShape: Qt.PointingHandCursor
                  onClicked: runAgentBtn.trigger()
                }
              }
            }

            ListView {
              Layout.fillWidth: true
              Layout.fillHeight: true
              clip: true
              spacing: Commons.Style.space(6)
              model: root.agentsList
              delegate: Rectangle {
                width: ListView.view.width
                height: agentCardCol.implicitHeight + Commons.Style.space(12)
                radius: 8
                color: Qt.rgba(1, 1, 1, 0.05)
                border.width: 1
                border.color: root.surfaceBorder
                Column {
                  id: agentCardCol
                  anchors.fill: parent
                  anchors.margins: Commons.Style.space(6)
                  spacing: 3
                  RowLayout {
                    width: parent.width
                    Text {
                      text: String(modelData.modelLabel || modelData.model || "")
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      font.bold: true
                      color: Commons.Color.accent
                    }
                    Text {
                      text: "[" + String(modelData.status || "") + "]"
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      color: Commons.Color.muted
                      Layout.fillWidth: true
                    }
                    Text {
                      visible: modelData.status === "in_progress" || modelData.status === "queued"
                      text: "Stop"
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: Commons.Style.font.caption
                      font.bold: true
                      color: Commons.Color.urgent
                      MouseArea {
                        anchors.fill: parent
                        onClicked: root.sendCtl({ cmd: "cancel_agent", taskId: modelData.id })
                      }
                    }
                  }
                  Text {
                    width: parent.width
                    text: String(modelData.prompt || "")
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    color: root.surfaceText
                    elide: Text.ElideRight
                  }
                  Text {
                    visible: Boolean(modelData.outputText)
                    width: parent.width
                    text: String(modelData.outputText || "").slice(0, 160)
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.caption
                    color: Commons.Color.muted
                    wrapMode: Text.WordWrap
                    maximumLineCount: 3
                    elide: Text.ElideRight
                  }
                }
              }
            }
          }

          // Tab 3: Tools Toggles
          ListView {
            visible: root.drawerTab === "tools"
            Layout.fillWidth: true
            Layout.fillHeight: true
            clip: true
            spacing: Commons.Style.space(5)
            model: root.toolsList
            delegate: Rectangle {
              width: ListView.view.width
              height: Commons.Style.space(34)
              radius: 7
              color: modelData.enabled ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.14) : Qt.rgba(1, 1, 1, 0.04)
              border.width: 1
              border.color: modelData.enabled ? Commons.Color.accent : root.surfaceBorder
              RowLayout {
                anchors.fill: parent
                anchors.margins: Commons.Style.space(8)
                Text {
                  text: (modelData.enabled ? "✓ " : "○ ") + String(modelData.name || modelData.id)
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.bodySmall
                  font.bold: modelData.enabled
                  color: root.surfaceText
                  Layout.fillWidth: true
                }
                Text {
                  text: modelData.async ? "ASYNC" : "SYNC"
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.caption
                  color: Commons.Color.muted
                }
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                  var patch = {}
                  patch[modelData.id] = !modelData.enabled
                  root.sendCtl({ cmd: "update_tool", tools: patch })
                }
              }
            }
          }
        }
          }
      }

      // 2. OpenGrokBot-style Auto-Scrolling Transcript Card (Lazy-loaded only when shown)
      Loader {
        id: transcriptLoader
        active: root.showTranscriptCard && transcriptModel.count > 0
        visible: active
        anchors.right: parent.right
        sourceComponent: transcriptComponent
      }

      Component {
        id: transcriptComponent
        Rectangle {
          id: transcriptCard
          width: Commons.Style.space(420)
          implicitWidth: Commons.Style.space(420)
          readonly property real maxBodyH: root.transcriptExpanded ? Commons.Style.space(310) : Commons.Style.space(165)
          height: Math.min(maxBodyH, Math.max(Commons.Style.space(66), transcriptCol.implicitHeight + Commons.Style.space(42)))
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

          // Header strip with active speaker badge + Automatic Chips (Auto / Expand / Close)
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
                text: root.activityBadge !== "" ? root.activityBadge : "TRANSCRIPT"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: Commons.Color.accent
              }
            }

            Rectangle {
              visible: root.voiceSpeaking || root.streamActive
              width: 7
              height: 7
              radius: 4
              color: Commons.Color.accent
              SequentialAnimation on opacity {
                running: root.voiceSpeaking || root.streamActive
                loops: Animation.Infinite
                NumberAnimation { from: 1.0; to: 0.3; duration: 480 }
                NumberAnimation { from: 0.3; to: 1.0; duration: 480 }
              }
            }

            Rectangle {
              visible: root.thinkingActive
              height: 18
              width: thkTagLbl.implicitWidth + 10
              radius: 9
              color: Qt.rgba(250 / 255, 204 / 255, 21 / 255, 0.20)
              Text {
                id: thkTagLbl
                anchors.centerIn: parent
                text: "THINKING"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: 9
                font.bold: true
                color: "#fde047"
              }
            }

            Rectangle {
              visible: root.screenSharing && root.proactiveVideo
              height: 18
              width: proTagLbl.implicitWidth + 10
              radius: 9
              color: Qt.rgba(34 / 255, 211 / 255, 238 / 255, 0.18)
              Text {
                id: proTagLbl
                anchors.centerIn: parent
                text: "PROACTIVE VISION"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: 9
                font.bold: true
                color: "#22d3ee"
              }
            }

            Item { Layout.fillWidth: true }

            // Automatic auto-scroll / jump-to-live chip
            Rectangle {
              height: 20
              width: autoChipLbl.implicitWidth + 14
              radius: 10
              color: root.transcriptPinned
                ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22)
                : Qt.rgba(56 / 255, 189 / 255, 248 / 255, 0.28)
              border.width: 1
              border.color: root.transcriptPinned ? Commons.Color.accent : "#38bdf8"
              Text {
                id: autoChipLbl
                anchors.centerIn: parent
                text: root.transcriptPinned ? "Auto" : "↓ Live"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                font.bold: true
                color: root.transcriptPinned ? Commons.Color.accent : "#7dd3fc"
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                  if (!root.transcriptPinned) {
                    root.transcriptPinned = true
                    root.scrollTranscriptToBottom()
                  } else {
                    root.transcriptPinned = false
                  }
                }
              }
            }

            // Expand / Compact chip
            Rectangle {
              height: 20
              width: expChipLbl.implicitWidth + 14
              radius: 10
              color: root.transcriptExpanded ? Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.20) : Qt.rgba(1, 1, 1, 0.07)
              Text {
                id: expChipLbl
                anchors.centerIn: parent
                text: root.transcriptExpanded ? "Compact" : "Expand"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                color: root.surfaceText
              }
              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: {
                  root.transcriptExpanded = !root.transcriptExpanded
                  if (root.transcriptPinned) Qt.callLater(root.scrollTranscriptToBottom)
                }
              }
            }

            // Clear chip
            Rectangle {
              visible: transcriptModel.count > 0
              height: 20
              width: clrChipLbl.implicitWidth + 12
              radius: 10
              color: clrChipHover.containsMouse ? Qt.rgba(1, 1, 1, 0.14) : Qt.rgba(1, 1, 1, 0.06)
              Text {
                id: clrChipLbl
                anchors.centerIn: parent
                text: "Clear"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                color: Commons.Color.muted
              }
              MouseArea {
                id: clrChipHover
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.clearTranscript()
              }
            }

            // Dismiss chip
            Rectangle {
              height: 20
              width: 20
              radius: 10
              color: closeChipHover.containsMouse ? Qt.rgba(1, 1, 1, 0.14) : Qt.rgba(1, 1, 1, 0.06)
              Text {
                anchors.centerIn: parent
                text: "✕"
                textFormat: Text.PlainText
                font.family: Commons.Style.font.family
                font.pixelSize: Commons.Style.font.caption
                color: root.surfaceText
              }
              MouseArea {
                id: closeChipHover
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.showTranscriptCard = false
              }
            }
          }

          // Scrollable conversation history
          Flickable {
            id: transcriptFlick
            Layout.fillWidth: true
            Layout.fillHeight: true
            contentWidth: width
            contentHeight: transcriptCol.implicitHeight
            clip: true
            boundsBehavior: Flickable.StopAtBounds

            ScrollBar.vertical: ScrollBar {
              policy: transcriptFlick.contentHeight > transcriptFlick.height ? ScrollBar.AsNeeded : ScrollBar.AlwaysOff
            }

            onContentYChanged: {
              if (root._programmaticScroll) return
              var dist = (contentHeight - height) - contentY
              if (dist > 28 && contentHeight > height) {
                root.transcriptPinned = false
              } else if (dist <= 12) {
                root.transcriptPinned = true
              }
            }
            onContentHeightChanged: {
              if (root.transcriptPinned) {
                Qt.callLater(root.scrollTranscriptToBottom)
              }
            }
            onHeightChanged: {
              if (root.transcriptPinned) {
                Qt.callLater(root.scrollTranscriptToBottom)
              }
            }

            Column {
              id: transcriptCol
              width: transcriptFlick.width
              spacing: Commons.Style.space(6)

              Repeater {
                model: transcriptModel
                delegate: Row {
                  id: turnRow
                  required property string role
                  required property string badge
                  required property string entryText
                  required property bool streaming
                  width: transcriptCol.width
                  spacing: Commons.Style.space(8)

                  Rectangle {
                    visible: turnRow.badge !== ""
                    width: turnBadgeLbl.implicitWidth + 10
                    height: 17
                    radius: 8
                    anchors.top: parent.top
                    anchors.topMargin: 2
                    color: turnRow.role === "user"
                      ? Qt.rgba(148 / 255, 163 / 255, 184 / 255, 0.22)
                      : turnRow.role === "thought"
                        ? Qt.rgba(250 / 255, 204 / 255, 21 / 255, 0.22)
                        : turnRow.role === "error"
                          ? Qt.rgba(239 / 255, 68 / 255, 68 / 255, 0.25)
                          : Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.18)
                    Text {
                      id: turnBadgeLbl
                      anchors.centerIn: parent
                      text: turnRow.badge
                      textFormat: Text.PlainText
                      font.family: Commons.Style.font.family
                      font.pixelSize: 9
                      font.bold: true
                      color: turnRow.role === "user"
                        ? Commons.Color.muted
                        : turnRow.role === "thought"
                          ? "#fde047"
                          : (turnRow.role === "error" ? "#fca5a5" : Commons.Color.accent)
                    }
                  }

                  Text {
                    width: Math.max(40, transcriptCol.width - (turnRow.badge !== "" ? (turnBadgeLbl.implicitWidth + 24) : 4))
                    text: turnRow.streaming ? (turnRow.entryText + " ▋") : turnRow.entryText
                    textFormat: Text.PlainText
                    font.family: Commons.Style.font.family
                    font.pixelSize: Commons.Style.font.bodySmall
                    font.italic: turnRow.role === "thought"
                    color: turnRow.role === "user"
                      ? Commons.Color.muted
                      : turnRow.role === "thought"
                        ? "#fef08a"
                        : root.surfaceText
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

      // 3. Inline Text / Manual PTT Bar (Lazy-loaded)
      Loader {
        id: textBarLoader
        active: root.showTextBar || root.vadMode === "manual"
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
            id: chatInputField
            Layout.fillWidth: true
            placeholderText: root.voiceConnected ? "Message Live session..." : "Ask Gemini 4 directly..."
            color: root.surfaceText
            font.family: Commons.Style.font.family
            font.pixelSize: Commons.Style.font.bodySmall
            background: Item {}
            onAccepted: sendChatBtn.send()
          }

          Rectangle {
            id: sendChatBtn
            width: Commons.Style.space(52)
            height: Commons.Style.space(28)
            radius: 14
            color: Commons.Color.accent
            function send() {
              var t = chatInputField.text.trim()
              if (!t) return
              chatInputField.text = ""
              root.sendCtl({ cmd: "send_text", model: root.selectedAgentModel, text: t })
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
              onClicked: sendChatBtn.send()
            }
          }
        }
        }
      }

      // 4. Main Compact Floating Siri-Robot Pill
      Rectangle {
        id: mainPill
        anchors.right: parent.right
        width: pillRow.implicitWidth + Commons.Style.space(24)
        height: Commons.Style.space(72)
        radius: height / 2
        color: root.surfaceBg
        border.width: 1
        border.color: root.voiceConnected ? Commons.Color.accent : root.surfaceBorder

        Row {
          id: pillRow
          anchors.centerIn: parent
          spacing: Commons.Style.space(10)

          ApsaraSiriCore {
            anchors.verticalCenter: parent.verticalCenter
            active: root.opened
            connected: root.voiceConnected
            listening: root.voiceListening
            speaking: root.voiceSpeaking
            thinking: root.thinkingActive || root.runningAgentCount > 0
            muted: root.micMuted
            audioLevel: root.audioLevel
            coreSize: 52
            onClicked: root.toggleVoice()
          }

          Column {
            anchors.verticalCenter: parent.verticalCenter
            spacing: 2
            Text {
              text: root.backendOnline ? root.statusText : "Backend Offline"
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
                        (root.screenSharing && root.proactiveVideo ? " · Vision" : "") +
                        (root.runningAgentCount > 0 ? " · " + root.runningAgentCount + " agt" : "")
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
                      if (root.showTranscriptCard && root.transcriptPinned) Qt.callLater(root.scrollTranscriptToBottom)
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

          // Quick Pill Action Icon Buttons
          Repeater {
            model: [
              { id: "mute", glyph: root.micMuted ? "󰍭" : "󰍬", active: root.micMuted },
              { id: "screen", glyph: "󰍹", active: root.screenSharing },
              { id: "text", glyph: "󰍡", active: root.showTextBar },
              { id: "drawer", glyph: "󰙵", active: root.showDrawer },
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
                  } else if (modelData.id === "screen") {
                    root.sendCtl({ cmd: "toggle_screen", enabled: !root.screenSharing })
                  } else if (modelData.id === "text") {
                    root.showTextBar = !root.showTextBar
                  } else if (modelData.id === "drawer") {
                    root.showDrawer = !root.showDrawer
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
