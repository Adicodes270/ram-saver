.pragma library

// Pure functions only, so tests/model.test.mjs can run them without the shell.

var MIB = 1024 * 1024
var GIB = 1024 * MIB
var MAX_NAME = 32
var MAX_LINES = 500
var TRIM_FRACTION = 0.4

var SCOPE_PATH = /^(app-[A-Za-z0-9_.@:\\-]{1,200}\.slice\/)?app-[A-Za-z0-9_.@:\\-]{1,200}\.scope$/

// Launchers whose name says nothing about the app they started.
var GENERIC = ["gtk-launch", "xdg-open", "xdg-terminal-exec", "gio", "uwsm", "uwsm-app", "env", "sh", "bash", "run"]

var ENTER_APP_SLICE = 'u=$(id -u); cd "/sys/fs/cgroup/user.slice/user-$u.slice/user@$u.service/app.slice" || exit 1\n'

var LIST_SCRIPT = ENTER_APP_SLICE
  + 'for d in app-*.scope app-*.slice/app-*.scope; do\n'
  + '  { IFS= read -r mem < "$d/memory.current" && IFS= read -r frozen < "$d/cgroup.freeze"; } 2>/dev/null || continue\n'
  + '  pid=; comm=\n'
  + '  { IFS= read -r pid < "$d/cgroup.procs" && IFS= read -r comm < "/proc/$pid/comm"; } 2>/dev/null\n'
  + '  printf "%s\\t%s\\t%s\\t%s\\n" "$d" "$mem" "$frozen" "$comm"\n'
  + 'done\n'
  + 'exit 0'

// The kernel answers EAGAIN when it reclaims less than asked; that still helped.
var TRIM_SCRIPT = ENTER_APP_SLICE + '{ printf "%s" "$2" > "$1/memory.reclaim"; } 2>/dev/null\nexit 0'

var CLEAN_RAM_SCRIPT = 'if ! command -v sudo >/dev/null 2>&1; then\n'
  + '  exit 126\n'
  + 'fi\n'
  + 'sync\n'
  + 'printf "3\\n" | sudo -n /usr/bin/tee /proc/sys/vm/drop_caches >/dev/null'

// Runs as root via pkexec once to allow only `/usr/bin/tee /proc/sys/vm/drop_caches`
// without a password, then drops caches immediately.
var SETUP_DROP_CACHES_SCRIPT = 'set -eu\n'
  + 'case "${PKEXEC_UID:-}" in\n'
  + '  ""|*[!0-9]*) echo "Invalid caller UID" >&2; exit 1 ;;\n'
  + 'esac\n'
  + 'user=$(id -un -- "$PKEXEC_UID")\n'
  + 'case "$user" in\n'
  + '  ""|root|*[!a-zA-Z0-9._-]*) echo "Invalid user" >&2; exit 1 ;;\n'
  + 'esac\n'
  + 'tmp=$(mktemp /etc/sudoers.d/.ram-saver-drop-caches.XXXXXX)\n'
  + 'trap \'rm -f "$tmp"\' EXIT INT TERM\n'
  + 'printf "%s ALL=(root) NOPASSWD: /usr/bin/tee /proc/sys/vm/drop_caches\\n" "$user" > "$tmp"\n'
  + 'chmod 0440 "$tmp"\n'
  + 'visudo -cf "$tmp" >/dev/null\n'
  + 'mv -f "$tmp" /etc/sudoers.d/ram-saver-drop-caches\n'
  + 'trap - EXIT INT TERM\n'
  + 'sync\n'
  + 'printf "3\\n" > /proc/sys/vm/drop_caches'

function clampInt(value, min, max, fallback) {
  var n = Math.round(Number(value))
  if (value === null || value === "" || !isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

// Bytes, or null when the file is missing the lines everything depends on.
function parseMeminfo(text) {
  var found = {}
  var lines = String(text || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var m = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+) kB$/.exec(lines[i])
    if (m) found[m[1]] = Number(m[2]) * 1024
  }
  if (!(found.MemTotal > 0) || found.MemAvailable === undefined) return null
  return {
    total: found.MemTotal,
    available: Math.min(found.MemAvailable, found.MemTotal),
    swapTotal: found.SwapTotal || 0,
    swapUsed: Math.max(0, (found.SwapTotal || 0) - (found.SwapFree || 0))
  }
}

function parsePressure(text) {
  function avg10(kind) {
    var m = new RegExp("^" + kind + " avg10=(\\d+(?:\\.\\d+)?)", "m").exec(String(text || ""))
    return m ? Number(m[1]) : 0
  }
  return { some: avg10("some"), full: avg10("full") }
}

// Original over compressed size from zram's mm_stat, or 0 when unknown.
function parseZramRatio(text) {
  var m = /^\s*(\d+)\s+(\d+)\s/.exec(String(text || ""))
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : 0
}

function level(mem, psi, pressureLimit, lowPercent) {
  if (!mem || !psi) return "ok"
  var availablePercent = mem.available / mem.total * 100
  if (psi.full >= pressureLimit || availablePercent < lowPercent / 2) return "critical"
  if (psi.some >= pressureLimit || availablePercent < lowPercent) return "warn"
  return "ok"
}

function bytesParts(bytes) {
  var n = Math.max(0, Number(bytes) || 0)
  // From 1023.5 MiB up, rounding would read "1024 MiB".
  if (n >= 1023.5 * MIB) return { value: n / GIB, decimals: 1, unit: "gib" }
  return { value: n / MIB, decimals: 0, unit: "mib" }
}

function isValidScopePath(path) {
  return typeof path === "string" && path.indexOf("..") === -1 && SCOPE_PATH.test(path)
}

// Drops control, zero-width, bidi and unpaired surrogate characters, and the
// angle brackets that markup needs, then caps the length.
function cleanComm(value) {
  var out = ""
  var count = 0
  var text = String(value === undefined || value === null ? "" : value)
  for (var i = 0; i < text.length && count < MAX_NAME; i++) {
    var code = text.codePointAt(i)
    var ch = String.fromCodePoint(code)
    if (code > 0xffff) i++
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xad || code === 0x61c || code === 0x180e
        || (code >= 0x200b && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e)
        || (code >= 0x2060 && code <= 0x206f) || (code >= 0xd800 && code <= 0xdfff)
        || (code >= 0xfff0 && code <= 0xfffb) || code === 0xfeff || (code >= 0xe0000 && code <= 0xe0fff)
        || ch === "<" || ch === ">") continue
    out += ch
    count++
  }
  return out.trim()
}

// systemd writes unusual bytes as \xNN; several in a row may be one UTF-8 character.
function unescapeUnit(value) {
  return value.replace(/(?:\\x[0-9a-fA-F]{2})+/g, function(run) {
    try {
      return decodeURIComponent(run.replace(/\\x/g, "%"))
    } catch (e) {
      return ""
    }
  })
}

// app[-<launcher>]-<application id>-<random>.scope, with any "-" inside a part escaped.
function displayName(path, comm) {
  var unit = String(path || "").split("/").pop()
  var parts = unit.replace(/^app-/, "").replace(/\.scope$/, "").split("-")
  var id = unescapeUnit(parts.length > 1 ? parts[parts.length - 2] : parts[0])
  var process = cleanComm(comm)
  if (GENERIC.indexOf(id) !== -1 && process) return process
  // org.chromium.Chromium reads as Chromium.
  if (/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){2,}$/.test(id)) id = id.split(".").pop()
  return cleanComm(id) || process || cleanComm(unit)
}

function parseScopes(text) {
  var scopes = []
  var lines = String(text || "").split("\n")
  for (var i = 0; i < lines.length && scopes.length < MAX_LINES; i++) {
    var f = lines[i].split("\t")
    if (f.length < 4 || !isValidScopePath(f[0]) || !/^\d{1,15}$/.test(f[1]) || !/^[01]$/.test(f[2])) continue
    scopes.push({
      path: f[0],
      memory: Number(f[1]),
      frozen: f[2] === "1",
      name: displayName(f[0], f.slice(3).join(" "))
    })
  }
  return scopes
}

function frozenCount(scopes) {
  return scopes.filter(function(s) { return s.frozen }).length
}

// The largest apps first. Frozen ones are always listed, however small. Paths
// in `keep` hold their order, so rows don't move under the pointer.
function visibleScopes(scopes, minBytes, maxRows, keep) {
  var sorted = scopes.slice().sort(function(a, b) { return b.memory - a.memory })
  var large = sorted.filter(function(s) { return s.memory >= minBytes }).slice(0, maxRows)
  var rows = sorted.filter(function(s) { return s.frozen || large.indexOf(s) !== -1 })
  if (!keep || !keep.length) return rows
  function rank(s) {
    var at = keep.indexOf(s.path)
    return at === -1 ? keep.length + rows.indexOf(s) : at
  }
  return rows.slice().sort(function(a, b) { return rank(a) - rank(b) })
}

function unitName(path) {
  return isValidScopePath(path) ? path.split("/").pop() : null
}

function systemctl(verb, path) {
  var unit = unitName(path)
  return unit ? ["systemctl", "--user", verb, unit] : null
}

function listCommand() {
  return ["sh", "-c", LIST_SCRIPT]
}

function trimCommand(path, memory) {
  var bytes = Math.floor(Number(memory) * TRIM_FRACTION)
  if (!isValidScopePath(path) || !isFinite(bytes) || bytes <= 0) return null
  return ["sh", "-c", TRIM_SCRIPT, "sh", path, String(bytes)]
}

function freezeCommand(path, freeze) {
  return systemctl(freeze ? "freeze" : "thaw", path)
}

function quitCommand(path) {
  return systemctl("stop", path)
}

function thawAllCommands(scopes) {
  return scopes.filter(function(s) { return s.frozen })
    .map(function(s) { return freezeCommand(s.path, false) })
    .filter(function(c) { return c !== null })
}

function cleanRamCommand() {
  return ["sh", "-c", CLEAN_RAM_SCRIPT]
}

function setupCleanRamCommand() {
  return ["pkexec", "/bin/sh", "-c", SETUP_DROP_CACHES_SCRIPT]
}

// Distinguishes missing passwordless sudo from dismissed polkit prompts and
// unexpected failures so the card can offer one-time setup when needed.
function cleanRamStatus(exitCode, stderr) {
  if (exitCode === 0) return "done"
  var err = String(stderr || "")
  if (exitCode === 126 && /dismiss|cancel/i.test(err)) return "cancelled"
  if (exitCode === 126 || /sudo:.*(password|terminal|tty|not allowed)|a password is required/i.test(err)) return "noAuth"
  return "failed"
}
