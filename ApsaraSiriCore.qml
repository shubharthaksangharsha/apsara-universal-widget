import QtQuick
import qs.Commons as Commons

Item {
  id: root

  property bool active: false
  property bool connected: false
  property bool listening: false
  property bool speaking: false
  property bool thinking: false
  property bool muted: false
  property real audioLevel: 0.0
  property int coreSize: 54
  property string themeId: "omarchy"
  signal clicked()

  readonly property color themeCoreBg: {
    if (themeId === "auz") return "#13110d"
    if (themeId === "swiss") return "#140b0b"
    if (themeId === "stripe") return "#0d1021"
    if (themeId === "linear") return "#0b0c10"
    return "#060913"
  }
  readonly property color themePrimary: {
    if (themeId === "auz") return "#f59e0b"
    if (themeId === "swiss") return "#ef4444"
    if (themeId === "stripe") return "#6366f1"
    if (themeId === "linear") return "#38bdf8"
    if (themeId === "vegeta") return "#c084fc"
    return "#38bdf8"
  }
  readonly property color themeSecondary: {
    if (themeId === "auz") return "#fbbf24"
    if (themeId === "swiss") return "#fb7185"
    if (themeId === "stripe") return "#ec4899"
    if (themeId === "linear") return "#818cf8"
    if (themeId === "vegeta") return "#fbbf24"
    return "#a855f7"
  }

  readonly property string visualState: {
    if (speaking) return "speaking"
    if (thinking) return "thinking"
    if (listening && !muted) return "listening"
    if (muted) return "muted"
    if (connected) return "idle"
    return "disconnected"
  }

  // Theme-reactive Ultra Ego / Ki Charging palette
  readonly property color accent1: {
    if (visualState === "speaking") return themeId === "omarchy" ? "#c084fc" : themePrimary
    if (visualState === "listening") return themePrimary
    if (visualState === "thinking") return themeSecondary
    if (visualState === "muted") return "#7a8fb8"
    return themePrimary
  }

  readonly property color accent2: {
    if (visualState === "speaking") return themeSecondary
    if (visualState === "listening") return themeId === "omarchy" ? "#34d399" : themeSecondary
    if (visualState === "thinking") return themePrimary
    return themeSecondary
  }

  readonly property color accent3: {
    if (visualState === "speaking") return themePrimary
    if (visualState === "listening") return themeSecondary
    if (visualState === "thinking") return "#fde047"
    return themeSecondary
  }

  property real phaseTick: 0.0
  property real smoothedLevel: 0.0
  readonly property real voiceBubble: Math.min(1.0, root.smoothedLevel * (root.speaking ? 1.35 : (root.listening && !root.muted ? 1.85 : 0.0)))
  readonly property bool shouldAnimate: root.active && (root.speaking || root.listening || root.thinking || root.connected || root.smoothedLevel > 0.01)

  implicitWidth: coreSize + 10
  implicitHeight: coreSize + 10

  onShouldAnimateChanged: {
    if (!shouldAnimate) {
      root.smoothedLevel = 0.0
      waveCanvas.requestPaint()
      kiCanvas.requestPaint()
    }
  }
  onVisualStateChanged: {
    waveCanvas.requestPaint()
    kiCanvas.requestPaint()
  }
  onConnectedChanged: {
    waveCanvas.requestPaint()
    kiCanvas.requestPaint()
  }

  Timer {
    id: animTimer
    interval: 45
    repeat: true
    running: root.shouldAnimate
    onTriggered: {
      root.smoothedLevel += (Math.min(1.0, Math.max(0.0, root.audioLevel)) - root.smoothedLevel) * 0.34
      root.phaseTick += root.speaking ? 0.34 : (root.thinking ? 0.28 : (root.listening ? 0.22 : 0.12))
      waveCanvas.requestPaint()
      kiCanvas.requestPaint()
    }
  }

  // Soft outer glow halo (bubbles up with user voice input & Apsara speech)
  Rectangle {
    anchors.centerIn: parent
    width: root.coreSize + 8 + root.voiceBubble * 14
    height: root.coreSize + 8 + root.voiceBubble * 14
    radius: width / 2
    color: root.accent1
    opacity: root.speaking ? (0.30 + root.voiceBubble * 0.40) : (root.listening && !root.muted ? (0.20 + root.voiceBubble * 0.45) : 0.10)
    Behavior on opacity { NumberAnimation { duration: Commons.Style.duration(120); easing.type: Easing.OutCubic } }
  }

  // Spinning iridescent plasma ring
  Item {
    id: plasmaSpinner
    anchors.centerIn: parent
    width: root.coreSize + 4
    height: root.coreSize + 4

    RotationAnimation on rotation {
      from: 0
      to: 360
      duration: root.speaking ? 2200 : (root.thinking ? 1800 : 4800)
      loops: Animation.Infinite
      running: root.active && (root.connected || root.speaking || root.listening || root.thinking)
    }

    Rectangle {
      anchors.fill: parent
      radius: width / 2
      color: "transparent"
      border.width: 2.5
      border.color: root.accent1
      opacity: root.connected ? 0.85 : 0.35
    }

    Rectangle {
      width: 9
      height: 9
      radius: 4.5
      color: root.accent2
      anchors.horizontalCenter: parent.horizontalCenter
      anchors.top: parent.top
      anchors.topMargin: -3
      opacity: root.connected ? 0.95 : 0.0
    }
  }

  // Layered Siri ribbon wave ring around the core
  Canvas {
    id: waveCanvas
    anchors.centerIn: parent
    width: root.coreSize + 12
    height: root.coreSize + 12
    renderStrategy: Canvas.Cooperative

    readonly property int waveSteps: 32
    readonly property var stepAngles: {
      var arr = []
      for (var i = 0; i <= 32; i++) arr.push((i / 32) * Math.PI * 2)
      return arr
    }
    readonly property var stepCos: {
      var arr = []
      for (var i = 0; i <= 32; i++) arr.push(Math.cos((i / 32) * Math.PI * 2))
      return arr
    }
    readonly property var stepSin: {
      var arr = []
      for (var i = 0; i <= 32; i++) arr.push(Math.sin((i / 32) * Math.PI * 2))
      return arr
    }
    Component.onCompleted: requestPaint()

    onPaint: {
      var ctx = getContext("2d")
      var w = width
      var h = height
      ctx.clearRect(0, 0, w, h)

      var cx = w / 2
      var cy = h / 2
      var baseR = (root.coreSize * 0.44)
      var amp = root.speaking
        ? (0.38 + root.smoothedLevel * 0.65)
        : (root.listening ? (0.24 + root.smoothedLevel * 0.7) : (root.thinking ? 0.38 : 0.10))

      var colors = [String(root.accent1), String(root.accent2), String(root.accent3)]
      var freqs = [3.0, 4.0, 2.0]
      var speeds = [1.0, -0.8, 0.6]
      var phs = [0.0, 2.1, 4.0]
      var scales = [1.0, 0.82, 0.68]
      var steps = waveSteps
      var ang = stepAngles
      var cs = stepCos
      var sn = stepSin

      ctx.globalAlpha = root.connected ? 0.78 : 0.25
      ctx.lineWidth = 1.8
      for (var l = 0; l < 3; l++) {
        var freq = freqs[l]
        var phase = root.phaseTick * speeds[l] + phs[l]
        var phase2 = root.phaseTick * 0.45 * speeds[l]
        var ampScale = (w * 0.06) * scales[l] * amp
        ctx.beginPath()
        for (var i = 0; i <= steps; i++) {
          var th = ang[i]
          var harm = Math.sin(th * freq + phase) * Math.cos(th * 1.5 - phase2)
          var r = baseR + harm * ampScale
          var x = cx + cs[i] * r
          var y = cy + sn[i] * r
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.closePath()
        ctx.strokeStyle = colors[l]
        ctx.stroke()
      }
    }
  }

  // Dark Vegeta Void Orb housing the Ultra Ego / Ki Charging Energy Core
  Rectangle {
    id: glassLens
    anchors.centerIn: parent
    width: root.coreSize - 4
    height: root.coreSize - 4
    radius: width / 2
    color: root.themeCoreBg
    border.width: 1.5
    border.color: root.connected ? Qt.rgba(root.accent1.r, root.accent1.g, root.accent1.b, 0.45) : Qt.rgba(1, 1, 1, 0.14)
    clip: true

    scale: coreMouse.pressed ? 0.94 : ((coreMouse.containsMouse ? 1.05 : 1.0) + root.voiceBubble * 0.14)
    Behavior on scale { NumberAnimation { duration: Commons.Style.duration(100); easing.type: Easing.OutCubic } }

    // Rising Ki aura flames, voice-reactive bubbles & lightning bolts inside the orb
    Canvas {
      id: kiCanvas
      anchors.fill: parent
      renderStrategy: Canvas.Cooperative
      Component.onCompleted: requestPaint()

      onPaint: {
        var ctx = getContext("2d")
        var w = width
        var h = height
        ctx.clearRect(0, 0, w, h)

        var cx = w / 2
        var cy = h / 2
        var surge = root.speaking
          ? (0.55 + root.voiceBubble * 0.45)
          : (root.thinking ? 0.65 : (root.listening && !root.muted ? (0.28 + root.voiceBubble * 0.72) : 0.20))

        // Radial Ki glow
        var grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, w * 0.48)
        grad.addColorStop(0.0, "#ffffff")
        grad.addColorStop(0.28, String(root.accent1))
        grad.addColorStop(0.65, String(root.accent2))
        grad.addColorStop(1.0, "transparent")
        ctx.globalAlpha = root.connected ? (0.36 + surge * 0.42) : 0.20
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(cx, cy, w * 0.48, 0, Math.PI * 2)
        ctx.fill()

        // Rising Ki plasma bubbles (count & size bubble up with voice input!)
        var bubbleCount = (root.listening && !root.muted && root.voiceBubble > 0.08) || root.speaking ? 6 : 3
        ctx.globalAlpha = root.connected ? (0.50 + surge * 0.42) : 0.22
        for (var k = 0; k < bubbleCount; k++) {
          var ox = cx + Math.sin(root.phaseTick * (0.85 + k * 0.24) + k * 1.6) * (w * (0.14 + (k % 3) * 0.05))
          var rise = ((root.phaseTick * (0.32 + k * 0.09 + root.voiceBubble * 0.18) + k * 0.17) % 1.0)
          var oy = h * (0.90 - rise * 0.76)
          var r = (w * (0.055 + (k % 2) * 0.03)) * (1.0 - rise * 0.42) * (0.75 + surge * 0.65)
          ctx.fillStyle = (k % 3 === 1) ? String(root.accent2) : ((k % 3 === 2) ? String(root.accent3) : String(root.accent1))
          ctx.beginPath()
          ctx.arc(ox, oy, Math.max(1.2, r), 0, Math.PI * 2)
          ctx.fill()
        }

        // Vegeta Ki lightning arcs when charging/speaking/thinking
        if (root.connected && (root.speaking || root.thinking || (root.listening && root.voiceBubble > 0.12))) {
          ctx.strokeStyle = String(root.accent3)
          ctx.lineWidth = 1.2 + root.voiceBubble * 0.6
          ctx.globalAlpha = 0.45 + surge * 0.45
          for (var b = 0; b < 2; b++) {
            var a0 = root.phaseTick * (b === 0 ? 1.3 : -1.1) + b * 3.14
            var x1 = cx + Math.cos(a0) * (w * 0.16)
            var y1 = cy + Math.sin(a0) * (h * 0.16)
            var x2 = cx + Math.cos(a0 + 0.45) * (w * 0.30)
            var y2 = cy + Math.sin(a0 + 0.45) * (h * 0.30)
            var x3 = cx + Math.cos(a0 + 0.22) * (w * 0.42)
            var y3 = cy + Math.sin(a0 + 0.22) * (h * 0.42)
            ctx.beginPath()
            ctx.moveTo(x1, y1)
            ctx.lineTo(x2, y2)
            ctx.lineTo(x3, y3)
            ctx.stroke()
          }
        }
      }
    }

    // Inner charging Ki core nucleus
    Rectangle {
      anchors.centerIn: parent
      width: Math.max(10, (root.coreSize * 0.30) * (1.0 + (root.thinking ? 0.22 : root.voiceBubble * 0.55)))
      height: width
      radius: width / 2
      color: root.muted ? "#475569" : root.accent1
      border.width: 1.5
      border.color: root.connected ? "#ffffff" : Qt.rgba(1, 1, 1, 0.35)
      opacity: root.connected ? 0.95 : 0.65

      Rectangle {
        anchors.centerIn: parent
        width: parent.width * 0.48
        height: width
        radius: width / 2
        color: "#ffffff"
        opacity: root.connected ? 0.9 : 0.4
      }
    }
  }

  MouseArea {
    id: coreMouse
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: root.clicked()
  }
}
