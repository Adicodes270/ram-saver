# RAM Saver

See memory pressure early in the [Omarchy](https://omarchy.org/) bar, and act on
the apps using the most memory with one click. Every action is manual: RAM Saver
never trims, freezes, or quits anything by itself.

![RAM Saver](preview.png)

## What it shows

**In the bar:** available memory, colored by how tight things are.

| Level | When (default settings) | Look |
|---|---|---|
| OK | Neither of the below | Normal bar color |
| Warning | Some tasks stalled on memory 10% of the time, or less than 10% available | Dim accent color |
| Critical | All tasks stalled 10% of the time, or less than 5% available | Urgent color |

Levels come from the kernel's pressure figures (`/proc/pressure/memory`, 10-second
average) and available memory. They ignore "used" memory, which includes cache the
kernel can drop at any time. A snowflake means at least one app is frozen.

**In the card** (left click): available memory, swap used, the zram compression
ratio, memory pressure, and the largest apps with their actions.

## Actions

| Button | What it does |
|---|---|
| **Trim** | Asks the kernel to reclaim 40% of the app's memory. Idle pages move to swap (zram) and clean cache is dropped. No limit is left behind. The app may be briefly slower while it reads pages back. |
| **Freeze / Thaw** | Pauses or resumes the whole app. A frozen app uses no CPU. Freezing frees little at once, so trim the app as well if you need the memory now. |
| **Quit** | Click twice within 3 seconds. Asks the app to close with SIGTERM, so it can save. A frozen app is thawed first. |
| **Thaw all** | Resumes every frozen app. Shown only when something is frozen. |
| **Clean RAM** | Runs `sync` and drops Linux page, dentry, and inode caches (`/proc/sys/vm/drop_caches`). Uses passwordless `sudo -n` so it needs no prompt after a one-time **Set up** click. |

After an action, the row shows how much its memory changed for a few seconds.

### Good to know

- **"Not responding" dialogs:** Hyprland may offer to close a frozen app that has
  windows. Choose **Wait**, or thaw the app first.
- **Frozen means stopped:** calls, downloads, and music in that app stop too.
- **Quit can end in a forced kill:** if an app ignores SIGTERM, systemd kills it when
  its stop timeout runs out (90 seconds by default).
- **An app is everything in its systemd scope:** quitting a terminal also ends the
  shells and programs running in it. Several windows of the same terminal are listed
  under the same name.

### One-time permission for Clean RAM

`omarchy plugin add` does not run install scripts, so the first time you click
**Clean RAM** without permission configured, the button changes to **Set up**.
Clicking **Set up** asks for your password once via `pkexec`, validates and writes
`/etc/sudoers.d/ram-saver-drop-caches` (allowing only
`/usr/bin/tee /proc/sys/vm/drop_caches` for your user), and immediately drops
caches. Every future click runs with no prompt.

You can also create the same rule manually:

```bash
printf '%s ALL=(root) NOPASSWD: /usr/bin/tee /proc/sys/vm/drop_caches\n' "$(id -un)" \
  | sudo tee /etc/sudoers.d/ram-saver-drop-caches >/dev/null \
  && sudo chmod 0440 /etc/sudoers.d/ram-saver-drop-caches \
  && sudo visudo -cf /etc/sudoers.d/ram-saver-drop-caches
```

To revoke it later:

```bash
sudo rm -f /etc/sudoers.d/ram-saver-drop-caches
```

## What it doesn't do

- No automatic actions, network access, or telemetry.
- No permanent memory limits, background root daemons, or changes to zram or swappiness.
- Only **Clean RAM** requests root (for writing `3` to `/proc/sys/vm/drop_caches` on click).
- Per-app actions act only on `app-*.scope` units in your own `app.slice`, so they can't freeze
  the bar, Hyprland, portals, or the keyring.

## Requirements

- Omarchy with shell plugin support (`bar-widget`).
- systemd user sessions with cgroup v2, `sh`, and `coreutils`, all part of Omarchy.
- A kernel with pressure stall information and `memory.reclaim`, as in Omarchy's.

There is nothing else to install. The zram ratio is hidden on machines without zram.

## Install

```bash
omarchy plugin add https://github.com/Adicodes270/ram-saver.git --enable
```

To move it, for example to the left of the bar:

```bash
omarchy bar put aditya27003.ram-saver --section left
```

## Update and remove

```bash
omarchy plugin update aditya27003.ram-saver
omarchy plugin remove aditya27003.ram-saver
```

Thaw any frozen apps before removing it. If you forget, resume one with
`systemctl --user thaw <unit>`.

## Settings

Stored in the widget's entry in `~/.config/omarchy/shell.json`.

| Setting | Default | Range | Effect |
|---|---|---|---|
| `label` | `Available` | `Available`, `Used percent`, `Icon only` | What the bar shows |
| `intervalMs` | 5000 | 2000–15000 | How often the bar refreshes |
| `pressureLimit` | 10 | 1–100 | Pressure percentage that raises the level |
| `lowPercent` | 10 | 1–50 | Available memory percentage that warns; half of it is critical |
| `minAppMiB` | 20 | 0–1024 | Hides smaller apps, except frozen ones |
| `maxRows` | 8 | 1–12 | Apps listed; frozen ones are always added |

## Cost

The bar reads two `/proc` files per refresh and starts no processes for it. With the
card closed, the widget added about 0.5 MiB to the shell in testing. A short script
lists the apps:

- once when the widget loads, so an app frozen before a shell restart still shows
- every 3 seconds while the card is open, and after each action
- every 30 seconds while an app is frozen

## Security

App and process names are treated as untrusted. Control and text-direction characters
are removed, names are capped at 32 characters, and all text is drawn as plain text.
Scope paths must match a strict pattern before any action, and are passed to commands
as arguments, never written into a script.

## Development

`Model.js` holds the logic as pure functions; `BarWidget.qml` is the interface.
Strings live in `i18n/en.json`, so a translation is one more JSON file.

```bash
node --test tests/
omarchy plugin validate .
```

## License

[MIT](LICENSE)
