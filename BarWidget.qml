import QtQuick
import QtQuick.Layouts
import Quickshell.Io
import qs.Commons
import qs.Commons as Commons
import qs.Ui
import "Model.js" as Model

BarWidget {
  id: root
  moduleName: "aditya27003.ram-saver"
  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  readonly property int intervalMs: Model.clampInt(setting("intervalMs", 5000), 2000, 15000, 5000)
  readonly property int pressureLimit: Model.clampInt(setting("pressureLimit", 10), 1, 100, 10)
  readonly property int lowPercent: Model.clampInt(setting("lowPercent", 10), 1, 50, 10)
  readonly property int minAppMiB: Model.clampInt(setting("minAppMiB", 20), 0, 1024, 20)
  readonly property int maxRows: Model.clampInt(setting("maxRows", 8), 1, 12, 8)
  readonly property string labelMode: String(setting("label", "Available"))

  // Writable so `omarchy agent look plugin --set` can show each case.
  property var mem: Model.parseMeminfo(meminfoFile.text())
  property var psi: Model.parsePressure(pressureFile.text())
  property string memoryLevel: Model.level(mem, psi, pressureLimit, lowPercent)
  property var scopes: []
  property int frozenApps: Model.frozenCount(scopes)
  property bool popupOpen: false

  property var rows: []
  property bool listHovered: false
  property bool listLoaded: false
  property bool listFailed: false
  property bool listAgain: false
  // Actions by scope path: running, finished but not yet measured, and measured.
  property var busy: ({})
  property var unmeasured: []
  property var notes: ({})
  property string confirmPath: ""
  property string cleanState: ""
  property bool cleanNeedsSetup: false
  property real cleanBeforeAvailable: 0
  property real cleanDelta: 0
  property bool cleanMeasurePending: false

  function close() { popupOpen = false }

  onPopupOpenChanged: {
    confirmPath = ""
    listHovered = false
    if (popupOpen) {
      refreshList()
      zramFile.reload()
    }
  }
  onScopesChanged: updateRows()
  onMinAppMiBChanged: updateRows()
  onMaxRowsChanged: updateRows()

  // Every bar surface has its own instance; each needs to know what is frozen,
  // including after a shell restart, hence one look at startup.
  Component.onCompleted: refreshList()

  // The order holds while the pointer is on the list, so a button never
  // becomes another app's button under it.
  function updateRows() {
    var keep = listHovered ? rows.map(function(r) { return r.path }) : null
    rows = Model.visibleScopes(scopes, minAppMiB * Model.MIB, maxRows, keep)
  }

  function refreshList() {
    if (listProcess.running) listAgain = true
    else listProcess.running = true
  }

  function withKey(map, key, value) {
    var next = Object.assign({}, map)
    if (value === undefined) delete next[key]
    else next[key] = value
    return next
  }

  // Runs the commands one after another, then measures the app again.
  function act(kind, scope, commands) {
    if (!scope || busy[scope.path] || commands.indexOf(null) !== -1) return
    busy = withKey(busy, scope.path, true)
    var runner = actionComponent.createObject(root, {
      kind: kind, path: scope.path, before: scope.memory, remaining: commands.slice(1), command: commands[0]
    })
    runner.running = true
  }

  function actionDone(kind, path, before, failed) {
    busy = withKey(busy, path, undefined)
    unmeasured = unmeasured.concat([{ kind: kind, path: path, before: before, failed: failed }])
    broadcast("refreshList")
  }

  function measure() {
    if (unmeasured.length === 0) return
    var next = notes
    unmeasured.forEach(function(done) {
      var scope = root.scopes.find(function(s) { return s.path === done.path })
      if (!scope) return
      var change = scope.memory - done.before
      // Only a trim is expected to move memory at once.
      if (done.failed || done.kind === "trim" || Math.abs(change) >= Model.MIB)
        next = root.withKey(next, done.path, { failed: done.failed, change: change })
    })
    unmeasured = []
    notes = next
    notesTimer.restart()
  }

  function trim(scope) { act("trim", scope, [Model.trimCommand(scope.path, scope.memory)]) }

  function setFrozen(scope, freeze) {
    act(freeze ? "freeze" : "thaw", scope, [Model.freezeCommand(scope.path, freeze)])
  }

  function quit(scope) {
    if (confirmPath !== scope.path) {
      confirmPath = scope.path
      confirmTimer.restart()
      return
    }
    confirmPath = ""
    // A frozen app can't act on the request to close until it is thawed.
    var commands = [Model.quitCommand(scope.path)]
    if (scope.frozen) commands.unshift(Model.freezeCommand(scope.path, false))
    act("quit", scope, commands)
  }

  function thawAll() {
    scopes.forEach(function(s) { if (s.frozen) root.setFrozen(s, false) })
  }

  function runCleanCommand(command) {
    if (cleanProcess.running) return
    cleanState = "running"
    cleanDelta = 0
    cleanMeasurePending = false
    cleanBeforeAvailable = mem ? mem.available : 0
    cleanProcess.stderrDone = false
    cleanProcess.exited = false
    cleanProcess.lastExitCode = 0
    cleanProcess.lastStderr = ""
    cleanProcess.command = command
    cleanTimer.stop()
    cleanProcess.running = true
  }

  function cleanRam() {
    runCleanCommand(Model.cleanRamCommand())
  }

  function setupCleanRam() {
    runCleanCommand(Model.setupCleanRamCommand())
  }

  function finishCleanRam() {
    if (!cleanProcess.exited || !cleanProcess.stderrDone) return
    var result = Model.cleanRamStatus(cleanProcess.lastExitCode, cleanProcess.lastStderr)
    if (result === "done") cleanNeedsSetup = false
    else if (result === "noAuth") cleanNeedsSetup = true
    cleanMeasurePending = result === "done"
    cleanState = result
    meminfoFile.reload()
    pressureFile.reload()
    cleanTimer.restart()
  }

  function sizeText(bytes, compact) {
    var parts = Model.bytesParts(bytes)
    return strings.t("size." + parts.unit + (compact ? "Short" : "")).arg(Commons.I18n.formatNumber(parts.value, parts.decimals))
  }

  function percentText(value, decimals) {
    return strings.t("percent").arg(Commons.I18n.formatNumber(value, decimals))
  }

  function noteText(note) {
    if (note.failed) return strings.t("result.failed")
    if (Math.abs(note.change) < Model.MIB) return strings.t("result.same")
    return strings.t(note.change < 0 ? "result.less" : "result.more").arg(sizeText(Math.abs(note.change)))
  }

  readonly property string availableText: mem
    ? strings.t("summary.available").arg(sizeText(mem.available)).arg(sizeText(mem.total)) : ""
  readonly property string pressureText: strings.t("summary.pressure")
    .arg(percentText(psi.some, 1)).arg(percentText(psi.full, 1))
  readonly property string swapText: mem ? strings.t("summary.swap").arg(sizeText(mem.swapUsed)) : ""
  readonly property string frozenText: strings.tn("apps.frozen", frozenApps).arg(Commons.I18n.formatNumber(frozenApps))

  readonly property string cleanStatusText: {
    if (cleanState === "running") return strings.t("clean.running")
    if (cleanState === "cancelled") return strings.t("clean.cancelled")
    if (cleanState === "noAuth") return strings.t("clean.noAuth")
    if (cleanState === "failed") return strings.t("clean.failed")
    if (cleanState === "done")
      return cleanDelta >= Model.MIB
        ? strings.t("clean.freed").arg(sizeText(cleanDelta))
        : strings.t("clean.done")
    return ""
  }

  readonly property string valueText: {
    if (!mem || labelMode === "Icon only") return ""
    if (labelMode === "Used percent") return percentText((1 - mem.available / mem.total) * 100, 0)
    return sizeText(mem.available, true)
  }

  Commons.Translations { id: strings; directory: Qt.resolvedUrl("i18n") }

  FileView {
    id: meminfoFile
    path: "/proc/meminfo"
    printErrors: false
    onLoaded: {
      if (!root.cleanMeasurePending) return
      root.cleanMeasurePending = false
      var after = Model.parseMeminfo(text())
      root.cleanDelta = after && root.cleanBeforeAvailable > 0
        ? Math.max(0, after.available - root.cleanBeforeAvailable) : 0
    }
  }
  FileView { id: pressureFile; path: "/proc/pressure/memory"; printErrors: false }
  // Loaded only once the card has been opened.
  FileView { id: zramFile; path: "/sys/block/zram0/mm_stat"; preload: false; printErrors: false }

  Timer {
    interval: root.intervalMs
    running: true
    repeat: true
    onTriggered: {
      meminfoFile.reload()
      pressureFile.reload()
      if (root.popupOpen) zramFile.reload()
    }
  }

  // Closed with nothing frozen, this is off and the widget starts no processes.
  Timer {
    interval: root.popupOpen ? 3000 : 30000
    running: root.popupOpen || root.frozenApps > 0
    repeat: true
    onTriggered: root.refreshList()
  }

  Timer { id: confirmTimer; interval: 3000; onTriggered: root.confirmPath = "" }
  Timer { id: notesTimer; interval: 5000; onTriggered: root.notes = ({}) }
  Timer { id: cleanTimer; interval: 5000; onTriggered: root.cleanState = "" }

  Process {
    id: cleanProcess
    property bool stderrDone: false
    property bool exited: false
    property int lastExitCode: 0
    property string lastStderr: ""
    command: Model.cleanRamCommand()
    stderr: StdioCollector {
      waitForEnd: true
      onStreamFinished: {
        cleanProcess.lastStderr = text
        cleanProcess.stderrDone = true
        root.finishCleanRam()
      }
    }
    onExited: function(exitCode) {
      cleanProcess.lastExitCode = exitCode
      cleanProcess.exited = true
      root.finishCleanRam()
    }
  }

  Process {
    id: listProcess
    command: Model.listCommand()
    stdout: StdioCollector {
      onStreamFinished: {
        root.scopes = Model.parseScopes(text)
        if (!root.listAgain) root.measure()
      }
    }
    onExited: function(exitCode) {
      root.listLoaded = true
      root.listFailed = exitCode !== 0
      if (root.listAgain) {
        root.listAgain = false
        root.refreshList()
      }
    }
  }

  // Made per action, so a slow quit never holds up the other rows.
  Component {
    id: actionComponent

    Process {
      id: runner
      property string kind
      property string path
      property real before
      property var remaining: []
      onExited: function(exitCode) {
        if (exitCode === 0 && remaining.length > 0) {
          command = remaining[0]
          remaining = remaining.slice(1)
          running = true
          return
        }
        root.actionDone(kind, path, before, exitCode !== 0)
        runner.destroy()
      }
    }
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    active: root.memoryLevel === "critical"
    foreground: root.memoryLevel === "warn" ? Util.alpha(Commons.Color.accent, 0.8)
      : root.bar ? root.bar.barForeground : Commons.Color.foreground
    text: ["󰍛", root.valueText, root.frozenApps > 0 ? "󰜗" : ""]
      .filter(function(part) { return part !== "" }).join(root.vertical ? "\n" : " ")
    tooltipText: [root.availableText, root.swapText, root.pressureText,
        root.frozenApps > 0 ? root.frozenText : "", strings.t("tooltip.hint")]
      .filter(function(line) { return line !== "" }).join("\n")
    onPressed: function(mouseButton) {
      if (mouseButton === Qt.LeftButton) root.popupOpen = !root.popupOpen
    }
  }

  component Label: Text {
    textFormat: Text.PlainText
    color: Commons.Color.popups.text
    font.family: Style.font.family
    font.pixelSize: Style.font.body
    elide: Text.ElideRight
  }

  component RowButton: Button {
    foreground: Commons.Color.popups.text
    horizontalPadding: Style.space(6)
    verticalPadding: Style.space(3)
    opacity: enabled ? 1 : 0.4
  }

  PopupCard {
    id: popup
    anchorItem: root
    bar: root.bar
    owner: root
    open: root.popupOpen
    contentWidth: popup.fittedContentWidth(Style.space(380))
    contentHeight: popup.fittedContentHeight(card.implicitHeight)

    // The rows take a few MiB, so they exist only while the card shows.
    Loader {
      id: card
      width: parent.width
      active: root.popupOpen || popup.visible
      sourceComponent: Component {
        ColumnLayout {
          spacing: Style.space(4)

          RowLayout {
            Layout.fillWidth: true
            spacing: Style.space(8)

            ColumnLayout {
              Layout.fillWidth: true
              spacing: Style.space(4)

              Label {
                Layout.fillWidth: true
                text: strings.t("title")
                font.pixelSize: Style.font.subtitle
                font.bold: true
              }
              Label { Layout.fillWidth: true; text: root.availableText }
              Label {
                readonly property real ratio: Model.parseZramRatio(zramFile.text())
                Layout.fillWidth: true
                opacity: 0.7
                text: root.mem && ratio > 0
                  ? strings.t("summary.swapRatio").arg(root.sizeText(root.mem.swapUsed)).arg(Commons.I18n.formatNumber(ratio, 1))
                  : root.swapText
              }
              Label { Layout.fillWidth: true; opacity: 0.7; text: root.pressureText }
            }

            ColumnLayout {
              Layout.alignment: Qt.AlignTop | Qt.AlignRight
              spacing: Style.space(4)

              RowButton {
                Layout.alignment: Qt.AlignRight
                bordered: true
                iconText: root.cleanNeedsSetup ? "󰌆" : "󰃢"
                text: strings.t(root.cleanNeedsSetup ? "action.setupCleanRam" : "action.cleanRam")
                tooltipText: strings.t(root.cleanNeedsSetup ? "action.setupCleanRamTip" : "action.cleanRamTip")
                enabled: root.cleanState !== "running"
                onClicked: root.cleanNeedsSetup ? root.setupCleanRam() : root.cleanRam()
              }

              Label {
                Layout.alignment: Qt.AlignRight
                visible: root.cleanStatusText !== ""
                horizontalAlignment: Text.AlignRight
                font.pixelSize: Style.font.bodySmall
                opacity: root.cleanState === "running" || root.cleanState === "cancelled" ? 0.7 : 1
                color: root.cleanState === "failed" || root.cleanState === "noAuth"
                  ? Commons.Color.urgent
                  : root.cleanState === "done" ? Commons.Color.accent : Commons.Color.popups.text
                text: root.cleanStatusText
              }
            }
          }

          Label {
            Layout.fillWidth: true
            Layout.topMargin: Style.space(6)
            visible: root.listFailed || root.rows.length === 0
            opacity: 0.7
            text: strings.t(root.listFailed ? "apps.error" : root.listLoaded ? "apps.empty" : "apps.loading")
          }

          ColumnLayout {
            Layout.fillWidth: true
            Layout.topMargin: Style.space(6)
            visible: root.rows.length > 0
            spacing: Style.space(2)

            HoverHandler { onHoveredChanged: root.listHovered = hovered }

            Repeater {
              // A count, not the array, so a refresh keeps the rows and their hover.
              model: root.rows.length

              RowLayout {
                id: appRow
                required property int index
                readonly property var scope: root.rows[index] || null
                readonly property string path: scope ? scope.path : ""
                readonly property var note: root.notes[path] || null
                readonly property bool frozen: scope ? scope.frozen : false
                readonly property bool ready: Model.isValidScopePath(path) && !root.busy[path]
                readonly property bool confirming: path !== "" && root.confirmPath === path

                Layout.fillWidth: true
                spacing: Style.space(4)

                Label {
                  Layout.fillWidth: true
                  text: appRow.scope ? appRow.scope.name : ""
                }
                Label {
                  visible: appRow.frozen
                  text: strings.t("badge.frozen")
                  color: Commons.Color.accent
                  font.pixelSize: Style.font.bodySmall
                }
                Label {
                  Layout.rightMargin: Style.space(4)
                  text: appRow.note ? root.noteText(appRow.note) : appRow.scope ? root.sizeText(appRow.scope.memory) : ""
                  color: appRow.note ? (appRow.note.failed ? Commons.Color.urgent : Commons.Color.accent) : Commons.Color.popups.text
                }
                RowButton {
                  iconText: "󰃢"
                  tooltipText: strings.t("action.trim")
                  enabled: appRow.ready
                  onClicked: root.trim(appRow.scope)
                }
                RowButton {
                  iconText: appRow.frozen ? "󱓣" : "󰜗"
                  tooltipText: strings.t(appRow.frozen ? "action.thaw" : "action.freeze")
                  enabled: appRow.ready
                  onClicked: root.setFrozen(appRow.scope, !appRow.frozen)
                }
                RowButton {
                  iconText: appRow.confirming ? "" : "󰅚"
                  text: appRow.confirming ? strings.t("action.confirm") : ""
                  foreground: appRow.confirming ? Commons.Color.urgent : Commons.Color.popups.text
                  tooltipText: appRow.confirming ? "" : strings.t("action.quit")
                  enabled: appRow.ready
                  onClicked: root.quit(appRow.scope)
                }
              }
            }
          }

          RowLayout {
            Layout.fillWidth: true
            Layout.topMargin: Style.space(6)
            visible: root.frozenApps > 0

            Label { Layout.fillWidth: true; opacity: 0.7; text: root.frozenText }
            RowButton {
              bordered: true
              text: strings.t("action.thawAll")
              onClicked: root.thawAll()
            }
          }
        }
      }
    }
  }
}
