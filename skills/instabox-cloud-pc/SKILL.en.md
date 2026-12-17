---
name: instabox-cloud-pc
description: How to use instabox cloud machines. Explains what systems instabox offers, what runtime limits apply, and what they are good for, then checks whether this computer already has instabox hosts configured under ~/.ssh; if none exists, stop; if some exist, operate them with the bundled script (pick, exec, push, pull, wake, sleep).
whenToUse: The user mentions instabox, cloud PC, cloud Linux desktop, remote sandbox, or Android emulator, or needs an always-on external machine for long jobs, a browser, or adb
enabled: true
---

# instabox cloud PC

instabox offers free Firecracker microVMs (4 vCPU / 8 GiB, 16 GiB root disk + 20 GiB `/data`)
that can serve as an AI's **cloud PC**: always-on, SSH-able, with a desktop, docker, and a browser.

**First, check whether this machine has any.** This document is generic; the hosts are yours.

```
Look in ~/.ssh/config for a Host block whose HostName points at ssh.instabox.sh
(or whose User starts with ibssh_), and in ~/.ssh/hosts/<alias>/ for
machine.json / api-key.txt / token.txt.
```

- **None found** → this machine has no instabox access. Ignore this skill; do not try to
  connect and do not guess credentials.
- **Some found** → the commands below work; the script enumerates the hosts for you.

```bash
node scripts/instabox.mjs list      # discovered hosts
node scripts/instabox.mjs status    # live state (state / maxRun / time left / cooldown)
```

> The script only reads the local `~/.ssh`; it writes nothing and embeds no credentials.

---

## 1. Available systems (templates)

| Template | System | Good for |
| --- | --- | --- |
| `agent-browser` | Debian 13 (trixie) x86_64, XFCE + X11 desktop (Xvnc `:1`), chromium | general cloud Linux, browser automation, long jobs, docker |
| `android` | Debian host + redroid Android 14 container (`adb` on `127.0.0.1:5555`) | Android apps, adb, scrcpy mirroring |
| `omarchy` | Arch-based, Hyprland / Wayland desktop | Linux desktop, development |

Home is `/data/home`, working directory is `/data/workspace`; both live on the persistent
disk and survive restarts and suspends. The login user is usually `user`
(passwordless sudo, member of the docker group).

**How to connect**: gateway `ssh.instabox.sh:2222`. The username *is* the SSH token
(`ibssh_...`); there is no private key and no certificate. mosh works too (`mosh.instabox.sh`).

---

## 2. Runtime rules (these drive the design)

| Item | Free tier |
| --- | --- |
| Idle suspend | **30 minutes with no activity**, memory and processes preserved; wake takes 5–10 s (cold wake measured at 130 s) |
| Single run | starts at **120 minutes**, **+120** per continued use, capped at **480 minutes** (≈ 460 min practical ceiling) |
| Cap cooldown | 1st time 5–20 min, 2nd 60–75 min, 3rd and later **120–135 min** |
| Concurrent runs | **1 machine** per free workspace |
| Disk / snapshots | 20 GiB persistent disk / 5 snapshots |
| Monthly egress | 100 GiB |
| Start quota | 3/min, 50/hour, 100/day (UTC) |
| Bandwidth | 512 MiB burst, then 50 Mbit/s |

**What counts as "in use"** (this decides whether the run gets extended):

| Counts | Does not count |
| --- | --- |
| `exec`, file access, port requests, desktop input, SSH traffic, CPU ≥ 0.25 vCPU | `activity lease`, `wake` |

So keeping a machine awake must happen **outside** the machine (a Cloudflare Worker, say)
sending `exec` every 5 minutes. Timers inside the guest freeze along with it and cannot help.

---

## 3. Usage

```bash
node scripts/instabox.mjs pick --os linux --need 90 --wake   # pick the healthiest and wake it
node scripts/instabox.mjs exec <alias> -- 'uname -a; nproc; free -m'
node scripts/instabox.mjs push <alias> ./a.tgz /data/a.tgz
node scripts/instabox.mjs pull <alias> /data/out.txt ./
node scripts/instabox.mjs wake  <alias>
node scripts/instabox.mjs sleep <alias>
node scripts/instabox.mjs ssh   <alias>     # print a ready-to-paste ssh command
# add --json to any subcommand for machine-readable output
```

### As a desktop

Machines with a desktop (XFCE / Hyprland) run it on Xvnc `:1` — the same desktop the
instabox dashboard's Computer tab shows.

- Screenshot: `/data/workspace/bin/cloudpc shot` (prints a path) → pull it back and look at it
- Control: `cloudpc click X Y` / `type '...'` / `key Return` / `chrome <url>`
- Live view in a browser: `ssh -f -N -L 6080:127.0.0.1:6080 <alias>`, then open
  `http://127.0.0.1:6080/vnc.html`

### As Android

```bash
adb devices
adb exec-out screencap -p > /tmp/a.png     # screenshot
adb shell input tap X Y                   # tap
adb install -r app.apk
scrcpy                                   # mirror into a desktop window
```

---

## 4. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Permission denied (publickey)` | SSH token revoked or rotated | Re-issue from that host's `api-key.txt`, write the new token into `~/.ssh/config` `User` |
| `machine m_... is suspended` | Machine is not running | `wake` (`/resume`; use `/start` when stopped) |
| `Connection timed out` | Cooling down or platform issue | Check `cooldownUntil` via `status`; do not retry in a loop |
| API `revoked_key` | API key revoked | Create a new key in the dashboard, save to `api-key.txt` |
| API `machine_cooldown` | Cooling down after hitting the 8-hour cap | Read `Retry-After` and wait |
| ssh reports changed host key | Machine was rebuilt | Delete the matching line in `~/.ssh/hosts/<alias>/known_hosts` |

---

## 5. Safety boundaries

- Do not `chmod`/`chown` `/`, `/etc`, `/etc/ssh`, `/usr`, and do not touch the `user`
  account — that locks you out of the platform's SSH channel.
- Never paste `api-key.txt` / `token.txt` contents into output, git, or a public repo.
- Cloud machines have a persistent disk shared with future sessions; do not store private data.

---

## References

| File | Contents |
| --- | --- |
| `references/api.md` | REST API cheat sheet: machine lifecycle, exec, leases, error codes, "in use" rules |
| `references/desktop-android.md` | Desktop and Android specifics (cloudpc, noVNC, adb, scrcpy) |
