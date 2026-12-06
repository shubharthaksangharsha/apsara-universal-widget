import QtQuick
import qs.Ui

BarWidget {
  id: root
  moduleName: "apsara.widget"

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  BarIconButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: "󰚩"
    tooltipText: "Apsara Assistant — Gemini Live & Gemini 4 Agents (Super+Ctrl+A)"
    onPressed: function(b) {
      if (!root.bar) return
      if (b === Qt.LeftButton || b === Qt.RightButton) {
        root.bar.run("omarchy-shell shell toggle apsara.widget '{}'")
      }
    }
  }
}
