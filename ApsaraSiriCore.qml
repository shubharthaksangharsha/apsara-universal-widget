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
  signal clicked()

  readonly property string visualState: {
    if (speaking) return "speaking"
    if (thinking) return "thinking"
    if (listening && !muted) return "listening"
    if (muted) return "muted"
    if (connected) return "idle"
    return "disconnected"
  }

  readonly property color accent1: {
    if (visualState === "speaking") return "#38bdf8"
    if (visualState === "listening") return "#22d3ee"
    if (visualState === "thinking") return "#facc15"
    if (visualState === "muted") return "#94a3b8"
    return Commons.Color.accent
  }

  readonly property color accent2: {
    if (visualState === "speaking") return "#ec4899"
    if (visualState === "listening") return "#34d399"
    if (visualState === "thinking") return "#a855f7"
    return "#a855f7"
  }

  readonly property color accent3: {
    if (visualState === "speaking") return "#a855f7"
    if (visualState === "listening") return "#6366f1"
    return "#38bdf8"
  }

  property real phaseTick: 0.0
  property real smoothedLevel: 0.0
  property bool eyeBlink: false
  property bool gesturePhase: false
  readonly property bool shouldAnimate: root.active && (root.speaking || root.listening || root.thinking || root.connected || root.smoothedLevel > 0.01)

  implicitWidth: coreSize + 10
  implicitHeight: coreSize + 10

  onShouldAnimateChanged: {
    if (!shouldAnimate) {
      root.smoothedLevel = 0.0
      waveCanvas.requestPaint()
    }
  }
  onVisualStateChanged: waveCanvas.requestPaint()
  onConnectedChanged: waveCanvas.requestPaint()

  Timer {
    id: animTimer
    interval: 45
    repeat: true
    running: root.shouldAnimate
    onTriggered: {
      root.smoothedLevel += (Math.min(1.0, Math.max(0.0, root.audioLevel)) - root.smoothedLevel) * 0.34
      root.phaseTick += root.speaking ? 0.32 : (root.listening ? 0.22 : 0.11)
      waveCanvas.requestPaint()
    }
  }

  Timer {
    interval: 4200
    repeat: true
    running: root.active && root.visible
    onTriggered: blinkTimer.restart()
  }

  Timer {
    id: blinkTimer
    interval: 140
    repeat: false
    onRunningChanged: root.eyeBlink = running
  }

  Timer {
    interval: 420
    repeat: true
    running: root.speaking
    onTriggered: root.gesturePhase = !root.gesturePhase
  }

  // Soft outer glow halo
  Rectangle {
    anchors.centerIn: parent
    width: root.coreSize + 8
    height: root.coreSize + 8
    radius: width / 2
    color: root.accent1
    opacity: root.speaking ? (0.28 + root.smoothedLevel * 0.26) : (root.listening ? 0.22 : 0.10)
    Behavior on opacity { NumberAnimation { duration: Commons.Style.duration(160); easing.type: Easing.OutCubic } }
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

  // Frosted dark lens housing the animated Pixel Robot
  Rectangle {
    id: glassLens
    anchors.centerIn: parent
    width: root.coreSize - 4
    height: root.coreSize - 4
    radius: width / 2
    color: "#0b101d"
    border.width: 1
    border.color: Qt.rgba(1, 1, 1, 0.16)
    clip: true

    scale: coreMouse.pressed ? 0.94 : (coreMouse.containsMouse ? 1.05 : 1.0)
    Behavior on scale { NumberAnimation { duration: Commons.Style.duration(140); easing.type: Easing.OutCubic } }

    // Pixel Robot figure centered in the lens
    Item {
      id: robot
      anchors.centerIn: parent
      anchors.verticalCenterOffset: root.speaking && root.gesturePhase ? -1.5 : 0
      width: 34
      height: 40
      opacity: root.connected ? 1.0 : 0.72
      Behavior on anchors.verticalCenterOffset { NumberAnimation { duration: 180 } }

      // Antenna
      Rectangle {
        width: 2
        height: 6
        radius: 1
        color: "#cbd5e1"
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.top: parent.top
      }
      Rectangle {
        width: 6
        height: 6
        radius: 3
        color: root.accent1
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.top: parent.top
        anchors.topMargin: -2
      }

      // Ears
      Rectangle {
        x: 2; y: 11; width: 3.5; height: 8; radius: 1.5
        color: "#64748b"
      }
      Rectangle {
        x: 28.5; y: 11; width: 3.5; height: 8; radius: 1.5
        color: "#64748b"
      }

      // Head
      Rectangle {
        id: head
        x: 5
        y: 6
        width: 24
        height: 18
        radius: 5
        color: "#e2e8f0"
        border.width: 1
        border.color: Qt.rgba(1, 1, 1, 0.5)
        rotation: root.thinking ? 7 : (root.listening && !root.muted ? -7 : 0)
        Behavior on rotation { NumberAnimation { duration: Commons.Style.duration(220); easing.type: Easing.OutCubic } }

        // Eyes
        Row {
          anchors.horizontalCenter: parent.horizontalCenter
          anchors.top: parent.top
          anchors.topMargin: 5
          spacing: 6
          Rectangle {
            width: 4
            height: root.eyeBlink ? 1.5 : (root.muted ? 2 : 5)
            radius: 1.5
            color: root.thinking ? "#facc15" : root.accent1
            Behavior on height { NumberAnimation { duration: 80 } }
          }
          Rectangle {
            width: 4
            height: root.eyeBlink ? 1.5 : (root.muted ? 2 : 5)
            radius: 1.5
            color: root.thinking ? "#facc15" : root.accent1
            Behavior on height { NumberAnimation { duration: 80 } }
          }
        }

        // 3-bar speaking mouth
        Row {
          anchors.horizontalCenter: parent.horizontalCenter
          anchors.bottom: parent.bottom
          anchors.bottomMargin: 3
          spacing: 2
          readonly property real lvl: root.speaking ? (0.4 + root.smoothedLevel * 0.9) : 0.2
          Rectangle {
            width: 2.5
            height: Math.max(2, 2 + parent.lvl * (root.gesturePhase ? 4.0 : 2.5))
            radius: 1
            color: root.speaking ? root.accent2 : "#0f172a"
            anchors.verticalCenter: parent.verticalCenter
          }
          Rectangle {
            width: 2.5
            height: Math.max(2, 2 + parent.lvl * (root.gesturePhase ? 2.5 : 4.5))
            radius: 1
            color: root.speaking ? root.accent2 : "#0f172a"
            anchors.verticalCenter: parent.verticalCenter
          }
          Rectangle {
            width: 2.5
            height: Math.max(2, 2 + parent.lvl * (root.gesturePhase ? 4.0 : 2.5))
            radius: 1
            color: root.speaking ? root.accent2 : "#0f172a"
            anchors.verticalCenter: parent.verticalCenter
          }
        }
      }

      // Body
      Rectangle {
        x: 8
        y: 25
        width: 18
        height: 12
        radius: 4
        color: "#475569"
        border.width: 1
        border.color: Qt.rgba(1, 1, 1, 0.25)

        Rectangle {
          anchors.centerIn: parent
          width: 6
          height: 6
          radius: 3
          color: root.accent2
        }
      }

      // Left arm (cups ear when listening!)
      Rectangle {
        x: 3
        y: 26
        width: 4
        height: 10
        radius: 2
        color: "#cbd5e1"
        transformOrigin: Item.Top
        rotation: root.listening && !root.muted && !root.speaking ? -115 : (root.speaking ? (root.gesturePhase ? 35 : 10) : 0)
        Behavior on rotation { NumberAnimation { duration: 180; easing.type: Easing.OutCubic } }
      }

      // Right arm (shh when muted, chin on thinking, gesture when speaking)
      Rectangle {
        x: 27
        y: 26
        width: 4
        height: 10
        radius: 2
        color: "#cbd5e1"
        transformOrigin: Item.Top
        rotation: root.muted ? -115 : (root.thinking ? -100 : (root.speaking ? (root.gesturePhase ? -35 : -10) : 0))
        Behavior on rotation { NumberAnimation { duration: 180; easing.type: Easing.OutCubic } }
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
