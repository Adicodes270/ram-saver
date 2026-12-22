import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import vm from "node:vm"

const root = new URL("../", import.meta.url)
const read = (name) => readFileSync(new URL(name, root), "utf8")
const M = vm.createContext({})
vm.runInContext(read("Model.js").replace(/^\.pragma library$/m, ""), M)
// Values from the vm have another realm's prototypes; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v))

const MIB = 1024 * 1024
const FOOT = "app-graphical.slice/app-Hyprland-foot-ae4d101f.scope"
const CLAUDE = "app-graphical.slice/app-Hyprland-gtk\\x2dlaunch-34ab1abd.scope"
const BAD_PATHS = [
  "", null, undefined, 7, {}, "foot.scope", "app-foot.service", "app-foot-1.slice", "/app-foot-1.scope",
  "../app-foot-1.scope", "app-x.slice/../app-foot-1.scope", "app-..-1.scope", "app-a.slice/app-b.slice/app-c.scope",
  "session.slice/app-foot-1.scope", "app-$(reboot)-1.scope", "app-`id`.scope", "app-a;id.scope", "app-a b.scope",
  "app-*.scope", "app-a'\".scope", "app-foot-1.scope\n", "app-foot-1.scope\nx", `app-${"a".repeat(201)}.scope`
]

test("parseMeminfo reads bytes and rejects unusable input", () => {
  const text = "MemTotal:        8000000 kB\nMemFree: 1 kB\nMemAvailable:    2000000 kB\nSwapTotal:       100 kB\nSwapFree:         40 kB\n"
  assert.deepEqual(plain(M.parseMeminfo(text)), { total: 8000000 * 1024, available: 2000000 * 1024, swapTotal: 102400, swapUsed: 61440 })
  assert.equal(M.parseMeminfo("MemTotal: 10 kB\nMemAvailable: 5 kB").swapUsed, 0)
  assert.equal(M.parseMeminfo(""), null)
  assert.equal(M.parseMeminfo("MemTotal: 10 kB"), null)
})

test("parsePressure reads avg10 only", () => {
  const text = "some avg10=1.70 avg60=2.69 avg300=2.05 total=19\nfull avg10=0.68 avg60=2.37 avg300=1.80 total=18\n"
  assert.deepEqual(plain(M.parsePressure(text)), { some: 1.7, full: 0.68 })
  assert.deepEqual(plain(M.parsePressure("")), { some: 0, full: 0 })
})

test("parseZramRatio", () => {
  assert.equal(M.parseZramRatio("400 100 120 0 0 0\n"), 4)
  assert.equal(M.parseZramRatio("0 0 0"), 0)
  assert.equal(M.parseZramRatio(""), 0)
})

test("level follows pressure and available memory", () => {
  const at = (percent, some = 0, full = 0) => M.level({ total: 100, available: percent }, { some, full }, 10, 10)
  assert.equal(at(50), "ok")
  assert.equal(at(10), "ok")
  assert.equal(at(9.9), "warn")
  assert.equal(at(5), "warn")
  assert.equal(at(4.9), "critical")
  assert.equal(at(50, 9.99), "ok")
  assert.equal(at(50, 10), "warn")
  assert.equal(at(50, 12, 10), "critical")
  assert.equal(M.level(null, null, 10, 10), "ok")
})

test("bytesParts picks the unit and never shows 1024 MiB", () => {
  assert.deepEqual(plain(M.bytesParts(412 * MIB)), { value: 412, decimals: 0, unit: "mib" })
  assert.deepEqual(plain(M.bytesParts(1536 * MIB)), { value: 1.5, decimals: 1, unit: "gib" })
  assert.equal(M.bytesParts(1023.6 * MIB).unit, "gib")
  assert.equal(M.bytesParts(-5).value, 0)
})

test("clampInt", () => {
  assert.equal(M.clampInt(1, 2000, 15000, 5000), 2000)
  assert.equal(M.clampInt("9000", 2000, 15000, 5000), 9000)
  for (const bad of ["x", null, undefined, "", NaN, Infinity]) assert.equal(M.clampInt(bad, 2000, 15000, 5000), 5000)
})

test("isValidScopePath accepts app scopes only", () => {
  for (const ok of ["app-discord-6092.scope", FOOT, CLAUDE]) assert.equal(M.isValidScopePath(ok), true, ok)
  for (const bad of BAD_PATHS) assert.equal(M.isValidScopePath(bad), false, String(bad))
})

test("displayName", () => {
  assert.equal(M.displayName("app-discord-6092.scope", "Discord"), "discord")
  assert.equal(M.displayName("app-org.chromium.Chromium-1820.scope", "brave"), "Chromium")
  assert.equal(M.displayName("app-docker\\x2ddesktop-2666.scope", "x"), "docker-desktop")
  assert.equal(M.displayName(FOOT, "foot"), "foot")
  assert.equal(M.displayName(CLAUDE, "claude-desktop"), "claude-desktop")
  assert.equal(M.displayName(CLAUDE, ""), "gtk-launch")
  assert.equal(M.displayName("app-caf\\xc3\\xa9-1.scope", ""), "café")
  assert.equal(M.displayName("app-\\xff-1.scope", "proc"), "proc")
})

test("names can't carry markup, control or bidi characters", () => {
  assert.equal(M.cleanComm("<img src=x>"), "img src=x")
  assert.equal(M.cleanComm("a\u0000\u001b[31mb\u0085\u202Ec\u2066d\u200Be\uFEFF"), "a[31mbcde")
  assert.equal(M.cleanComm("a\uD800b"), "ab")
  assert.equal(M.cleanComm("x".repeat(100)).length, 32)
  assert.equal(M.cleanComm("😀".repeat(40)), "😀".repeat(32))
  assert.equal(M.cleanComm(null), "")
  assert.equal(M.displayName("app-\\x3cimg\\x20src\\x3dx\\x3e-1.scope", ""), "img src=x")
  assert.equal(M.displayName("app-a\\xe2\\x80\\xaeb-1.scope", ""), "ab")
})

test("every Text in the widget is plain text", () => {
  for (const file of readdirSync(root).filter((f) => f.endsWith(".qml"))) {
    const qml = read(file)
    const texts = qml.match(/^\s*(?:component \w+: )?Text \{/gm) || []
    const plainTexts = qml.match(/textFormat: Text\.PlainText/g) || []
    assert.ok(texts.length > 0)
    assert.equal(plainTexts.length, texts.length, file)
  }
})

test("parseScopes keeps valid lines and drops the rest", () => {
  const scopes = plain(M.parseScopes([
    `${FOOT}\t1000\t0\tfoot`, `${CLAUDE}\t2000\t1\t<b>x\ty`, "../app-x-1.scope\t5\t0\tx",
    "app-a-1.scope\t-5\t0\tx", "app-a-1.scope\t5\tmaybe\tx", "app-a-1.scope\t5", "junk", ""
  ].join("\n")))
  assert.deepEqual(scopes, [
    { path: FOOT, memory: 1000, frozen: false, name: "foot" },
    { path: CLAUDE, memory: 2000, frozen: true, name: "bx y" }
  ])
  assert.equal(M.frozenCount(scopes), 1)
  assert.deepEqual(plain(M.parseScopes("")), [])
})

test("visibleScopes sorts, limits, always lists frozen, and can hold order", () => {
  const s = (path, memory, frozen = false) => ({ path, memory, frozen })
  const all = [s("a", 10), s("b", 300), s("c", 1, true), s("d", 200), s("e", 100)]
  const paths = (...args) => plain(M.visibleScopes(all, ...args)).map((x) => x.path)
  assert.deepEqual(paths(50, 2), ["b", "d", "c"])
  assert.deepEqual(paths(50, 8), ["b", "d", "e", "c"])
  assert.deepEqual(paths(50, 8, ["e", "gone", "b"]), ["e", "b", "d", "c"])
})

test("commands keep values out of the script and reject bad paths", () => {
  const trim = plain(M.trimCommand(CLAUDE, 1000))
  assert.deepEqual(trim.slice(3), ["sh", CLAUDE, "400"])
  assert.equal(trim[2], plain(M.trimCommand("app-other-1.scope", 99999))[2])
  assert.ok(!trim[2].includes("gtk"))
  assert.deepEqual(plain(M.freezeCommand(FOOT, true)), ["systemctl", "--user", "freeze", "app-Hyprland-foot-ae4d101f.scope"])
  assert.deepEqual(plain(M.freezeCommand(FOOT, false)), ["systemctl", "--user", "thaw", "app-Hyprland-foot-ae4d101f.scope"])
  assert.deepEqual(plain(M.quitCommand(CLAUDE)), ["systemctl", "--user", "stop", "app-Hyprland-gtk\\x2dlaunch-34ab1abd.scope"])
  assert.equal(M.listCommand().length, 3)
  for (const bad of BAD_PATHS) {
    assert.equal(M.trimCommand(bad, 1000), null)
    assert.equal(M.freezeCommand(bad, true), null)
    assert.equal(M.quitCommand(bad), null)
  }
  for (const bad of [0, 1, -5, NaN, Infinity, "1; id"]) assert.equal(M.trimCommand(FOOT, bad), null)
  assert.deepEqual(plain(M.thawAllCommands([
    { path: FOOT, frozen: true }, { path: CLAUDE, frozen: false }, { path: "../x", frozen: true }
  ])), [["systemctl", "--user", "thaw", "app-Hyprland-foot-ae4d101f.scope"]])
})

test("cleanRamCommand, setupCleanRamCommand, and cleanRamStatus", () => {
  const cmd = plain(M.cleanRamCommand())
  assert.equal(cmd.length, 3)
  assert.equal(cmd[0], "sh")
  assert.equal(cmd[1], "-c")
  assert.ok(cmd[2].includes("sync"))
  assert.ok(cmd[2].includes("sudo -n /usr/bin/tee /proc/sys/vm/drop_caches"))
  assert.ok(!cmd[2].includes("/usr/local/bin/"))
  const setup = plain(M.setupCleanRamCommand())
  assert.equal(setup.length, 4)
  assert.equal(setup[0], "pkexec")
  assert.equal(setup[1], "/bin/sh")
  assert.equal(setup[2], "-c")
  assert.ok(setup[3].includes("PKEXEC_UID"))
  assert.ok(setup[3].includes("visudo -cf"))
  assert.ok(setup[3].includes("/etc/sudoers.d/ram-saver-drop-caches"))
  assert.ok(setup[3].includes("NOPASSWD: /usr/bin/tee /proc/sys/vm/drop_caches"))
  assert.equal(M.cleanRamStatus(0, ""), "done")
  assert.equal(M.cleanRamStatus(126, "Error executing command as another user: Request dismissed\n"), "cancelled")
  assert.equal(M.cleanRamStatus(126, ""), "noAuth")
  assert.equal(M.cleanRamStatus(1, "sudo: a password is required\n"), "noAuth")
  assert.equal(M.cleanRamStatus(1, "sudo: sorry, you are not allowed to preserve the environment"), "noAuth")
  assert.equal(M.cleanRamStatus(1, "tee: /proc/sys/vm/drop_caches: Permission denied"), "failed")
  assert.equal(M.cleanRamStatus(127, ""), "failed")
})

test("the scripts are valid shell", () => {
  execFileSync("sh", ["-n", "-c", M.listCommand()[2]])
  execFileSync("sh", ["-n", "-c", M.trimCommand(FOOT, 1000)[2]])
  execFileSync("sh", ["-n", "-c", M.cleanRamCommand()[2]])
  execFileSync("sh", ["-n", "-c", M.setupCleanRamCommand()[3]])
})
