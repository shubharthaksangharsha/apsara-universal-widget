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

  property string activityBadge: ""
  property string activityText: ""
  property string selectedAgentModel: "gemini-4-hydrogen"

  readonly property int runningAgentCount: {
    var c = 0
    for (var i = 0; i < agentsList.length; i++) {
      var st = agentsList[i].status
      if (st === "in_progress" || st === "queued") c++
    }
    return c
  }

  function open(payloadJson) {
    root.opened = true
    sendCtl({ cmd: "refresh_state" })
    if (payloadJson && String(payloadJson).trim() !== "") {
      try {
        var payload = JSON.parse(payloadJson)
        if (payload.tab) {
          root.drawerTab = payload.tab
          root.showDrawer = true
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
  }

  function dismiss() {
    close()
  }

  function toggle() {
    if (root.opened) close()
    else open("")
  }

  function sendCtl(obj) {
    if (!ctlProc.running) ctlProc.running = true
    ctlProc.write(JSON.stringify(obj) + "\n")
  }

  function toggleVoice() {
    if (root.voiceConnected || root.voiceConnecting) {
      sendCtl({ cmd: "stop_voice" })
    } else {
      sendCtl({ cmd: "start_voice" })
    }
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
    if (ev === "snapshot") {
      root.backendOnline = Boolean(msg.backendOnline)
      if (msg.live) {
        if (msg.live.config) {
          root.configuredModel = msg.live.config.model || root.configuredModel
          root.configuredVoice = msg.live.config.voice || root.configuredVoice
          root.vadMode = msg.live.config.vadMode || root.vadMode
          root.thinkingLevel = msg.live.config.thinkingLevel || root.thinkingLevel
        }
        if (msg.live.models) root.liveModels = msg.live.models
        if (msg.live.voices) root.availableVoices = msg.live.voices
      }
      if (msg.agents) root.agentsList = msg.agents
      if (msg.tools) root.toolsList = msg.tools
    } else if (ev === "voice_state") {
      root.voiceConnected = Boolean(msg.connected)
      root.voiceConnecting = Boolean(msg.connecting)
      if (msg.listening !== undefined) root.voiceListening = Boolean(msg.listening)
      if (msg.speaking !== undefined) root.voiceSpeaking = Boolean(msg.speaking)
      if (msg.statusText) root.statusText = msg.statusText
    } else if (ev === "audio_level") {
      root.audioLevel = Number(msg.level || 0)
      if (msg.speaking !== undefined) {
        root.voiceSpeaking = Boolean(msg.speaking)
        if (msg.speaking) root.statusText = "Speaking..."
      }
    } else if (ev === "muted_state") {
      root.micMuted = Boolean(msg.muted)
    } else if (ev === "screen_share_state") {
      root.screenSharing = Boolean(msg.active)
    } else if (ev === "live_ready") {
      if (msg.model) root.activeModel = msg.model
      root.statusText = "Listening..."
    } else if (ev === "live_config" && msg.config) {
      root.configuredModel = msg.config.model || root.configuredModel
      root.configuredVoice = msg.config.voice || root.configuredVoice
      root.vadMode = msg.config.vadMode || root.vadMode
      root.thinkingLevel = msg.config.thinkingLevel || root.thinkingLevel
      if (msg.config.activeModel) root.activeModel = msg.config.activeModel
    } else if (ev === "interaction_status") {
      root.thinkingActive = (msg.status === "THINKING" || msg.status === "PROCESSING")
    } else if (ev === "activity") {
      root.activityBadge = String(msg.badge || "")
      root.activityText = String(msg.text || "")
      activityHideTimer.restart()
    } else if (ev === "agents_snapshot" && msg.agents) {
      root.agentsList = msg.agents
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
      if (updated.status === "completed" || updated.status === "failed") {
        root.activityBadge = String(updated.status).toUpperCase()
        root.activityText = (updated.modelLabel || updated.model) + ": " + String(updated.prompt || "")
        activityHideTimer.restart()
      }
    } else if (ev === "tools_updated" && msg.tools) {
      root.toolsList = msg.tools
    } else if (ev === "error") {
      root.activityBadge = "ERR"
      root.activityText = String(msg.message || "Error")
      activityHideTimer.restart()
    }
  }

  Timer {
    id: activityHideTimer
    interval: 12000
    repeat: false
    onTriggered: {
      root.activityText = ""
      root.activityBadge = ""
    }
  }

  Process {
    id: ctlProc
    command: ["python3", root.ctlScriptPath, "daemon"]
    running: true
    stdinEnabled: true
    stdout: SplitParser {
      onRead: (line) => root.handleCtlLine(line)
    }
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
    onTriggered: root.sendCtl({ cmd: "refresh_state" })
  }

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

      // 1. Expandable Upward Drawer (Live Settings / Gemini 4 Agents / Tools)
      Rectangle {
        visible: root.showDrawer
        anchors.right: parent.right
        width: Commons.Style.space(410)
        height: Commons.Style.space(340)
        radius: root.panelRadius
        color: root.surfaceBg
        border.width: 1
        border.color: root.surfaceBorder

        opacity: visible ? 1 : 0
        Behavior on opacity {
          NumberAnimation {
            duration: Commons.Style.duration(160)
            easing.type: Easing.BezierSpline
            easing.bezierCurve: Commons.Style.easeOut
          }
        }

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
                  root.sendCtl({ cmd: "run_agent", model: root.selectedAgentModel, prompt: p })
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

      // 2. Transcript / Activity Pill above widget (wraps cleanly across full sentence)
      TextMetrics {
        id: transcriptMetrics
        font.family: Commons.Style.font.family
        font.pixelSize: Commons.Style.font.bodySmall
        text: root.activityText
      }

      Rectangle {
        visible: root.activityText !== ""
        anchors.right: parent.right
        readonly property real contentW: Math.min(transcriptMetrics.width + 4, Commons.Style.space(340))
        readonly property real badgeW: root.activityBadge !== "" ? (badgeTxt.implicitWidth + 18) : 0
        width: Math.max(Commons.Style.space(160), badgeW + contentW + Commons.Style.space(26))
        height: Math.max(Commons.Style.space(34), activityBodyTxt.implicitHeight + Commons.Style.space(16))
        radius: Commons.Style.space(16)
        color: root.surfaceBg
        border.width: 1
        border.color: root.surfaceBorder

        Row {
          id: badgeRow
          anchors.centerIn: parent
          spacing: Commons.Style.space(8)
          Rectangle {
            visible: root.activityBadge !== ""
            width: badgeTxt.implicitWidth + 10
            height: 18
            radius: 9
            color: Qt.rgba(Commons.Color.accent.r, Commons.Color.accent.g, Commons.Color.accent.b, 0.22)
            anchors.top: parent.top
            anchors.topMargin: 1
            Text {
              id: badgeTxt
              anchors.centerIn: parent
              text: root.activityBadge
              textFormat: Text.PlainText
              font.family: Commons.Style.font.family
              font.pixelSize: Commons.Style.font.caption
              font.bold: true
              color: Commons.Color.accent
            }
          }
          Text {
            id: activityBodyTxt
            width: Math.min(transcriptMetrics.width + 4, Commons.Style.space(340))
            text: root.activityText
            textFormat: Text.PlainText
            font.family: Commons.Style.font.family
            font.pixelSize: Commons.Style.font.bodySmall
            color: root.surfaceText
            wrapMode: Text.WordWrap
            maximumLineCount: 4
            elide: Text.ElideLeft
          }
        }
        MouseArea {
          anchors.fill: parent
          onClicked: root.activityText = ""
        }
      }

      // 3. Inline Text / Manual PTT Bar
      Rectangle {
        visible: root.showTextBar || root.vadMode === "manual"
        anchors.right: parent.right
        width: Commons.Style.space(420)
        height: Commons.Style.space(40)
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
                        (root.runningAgentCount > 0 ? " · " + root.runningAgentCount + " agt" : "")
                  textFormat: Text.PlainText
                  font.family: Commons.Style.font.family
                  font.pixelSize: Commons.Style.font.caption
                  font.bold: true
                  color: Commons.Color.accent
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
                  onClicked: backendStartProc.running = true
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
                    if (root.voiceConnected) root.sendCtl({ cmd: "stop_voice" })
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
