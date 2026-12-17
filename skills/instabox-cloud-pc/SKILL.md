---
name: instabox-cloud-pc
description: instabox 云电脑的使用说明。介绍 instabox 提供哪些系统、有什么运行限制、适合做什么，并检查本机是否已有 instabox 主机（~/.ssh 下的配置与凭据）；没有就忽略，有就直接用脚本操作、选机、远程执行、传文件。
whenToUse: 用户提到 instabox、云电脑、云 Linux 桌面、远程沙盒、Android 模拟器，或需要一台常开的外部机器跑长任务、开浏览器、跑 adb 时
enabled: true
---

# instabox 云电脑

instabox 提供免费的 Firecracker 微虚拟机（4 vCPU / 8 GiB，16 GiB 根盘 + 20 GiB `/data`），
可以当成 AI 的**云电脑**：常开、可 SSH、有桌面、有 docker、有浏览器。

**先判断本机有没有**：这套说明是通用的，但主机是你自己的。

```
检查 ~/.ssh/config 里有没有 HostName 指向 ssh.instabox.sh（或 User 以 ibssh_ 开头）的段落，
以及 ~/.ssh/hosts/<别名>/ 下有没有 machine.json / api-key.txt / token.txt。
```

- **一条都没有** → 本机没接 instabox，忽略这份 skill，不要试图连接、不要猜凭据。
- **有** → 下面的命令可以用了，脚本会自己把主机列出来。

```bash
node scripts/instabox.mjs list      # 已发现的主机
node scripts/instabox.mjs status    # 实时状态（state / maxRun / 剩余 / 冷却）
```

> 脚本只读本机 `~/.ssh`，不写任何东西，也不含任何凭据。

---

## 一、有哪些系统（模板）

| 模板 | 系统 | 适合 |
| --- | --- | --- |
| `agent-browser` | Debian 13（trixie）x86_64，XFCE + X11 桌面（Xvnc `:1`）、chromium | 通用云 Linux、浏览器自动化、长任务、docker |
| `android` | Debian 宿主 + redroid Android 14 容器（`adb` 在 `127.0.0.1:5555`） | 跑 Android 应用、adb、scrcpy 镜像 |
| `omarchy` | Arch 系，Hyprland / Wayland 桌面 | Linux 桌面、开发环境 |

家目录在 `/data/home`，工作目录 `/data/workspace`，两块都在持久盘上（重启/挂起不丢）。
登录用户通常是 `user`（sudo 免密、在 docker 组）。

**怎么连**：网关 `ssh.instabox.sh:2222`，用户名就是 SSH token（`ibssh_...`），
没有私钥也没有证书。也可以用 mosh：`mosh.instabox.sh`。

---

## 二、运行规则（决定了方案怎么设计）

| 项 | 免费额度 |
| --- | --- |
| 空闲暂停 | **30 分钟无活动自动挂起**，内存与进程保留，唤醒 5~10 秒（冷唤醒实测 130 秒） |
| 单轮运行 | 起步 **120 分钟**，持续在用每次 **+120**，最高 **480 分钟**（≈ 460 分钟连续运行极限） |
| 撞线冷却 | 第 1 次 5~20 分钟，第 2 次 60~75，第 3 次起 **120~135** |
| 同时运行 | 每个免费工作区 **1 台** |
| 磁盘 / 快照 | 20 GiB 持久盘 / 5 个快照 |
| 月出站流量 | 100 GiB |
| 启动配额 | 3 次/分钟、50 次/小时、100 次/天（UTC） |
| 带宽 | 突发 512 MiB 后 50 Mbit/s |

**什么算"在用"**（决定 run 能否延长）：

| 算 | 不算 |
| --- | --- |
| `exec`、文件访问、端口请求、桌面操作、SSH 流量、CPU ≥ 0.25 vCPU | `activity lease`、`wake` |

所以想让它一直醒着，必须在**机器外面**（比如 Cloudflare Worker）每 5 分钟发一次 `exec`；
机器内部的 cron / systemd timer 会跟着一起冻结，靠不住。

---

## 三、用法

```bash
node scripts/instabox.mjs pick --os linux --need 90 --wake   # 挑最健康的一台并唤醒
node scripts/instabox.mjs exec <别名> -- 'uname -a; nproc; free -m'
node scripts/instabox.mjs push <别名> ./a.tgz /data/a.tgz
node scripts/instabox.mjs pull <别名> /data/out.txt ./
node scripts/instabox.mjs wake  <别名>
node scripts/instabox.mjs sleep <别名>
node scripts/instabox.mjs ssh   <别名>     # 打印可直接粘贴的 ssh 命令
# 任意子命令加 --json 得到机器可读输出
```

### 当作桌面用

有桌面的机器（XFCE / Hyprland）跑在 Xvnc `:1`，和 instabox 控制台的 Computer 页是同一个桌面。

- 截图：机器上通常有 `/data/workspace/bin/cloudpc shot`（打印路径）→ 拉回本机看图
- 控制：`cloudpc click X Y` / `type '...'` / `key Return` / `chrome <url>`
- 浏览器实时看：`ssh -f -N -L 6080:127.0.0.1:6080 <别名>`，浏览器打开 `http://127.0.0.1:6080/vnc.html`

### 当作 Android 用

```bash
adb devices
adb exec-out screencap -p > /tmp/a.png     # 截屏
adb shell input tap X Y                   # 点击
adb install -r app.apk
scrcpy                                   # 镜像到桌面窗口
```

---

## 四、常见故障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Permission denied (publickey)` | SSH token 被撤销或换过 | 用该机 `api-key.txt` 重签 token，写回 `~/.ssh/config` 的 `User` |
| `machine m_... is suspended` | 机器没开机 | `wake`（`/resume`；stopped 用 `/start`） |
| `Connection timed out` | 冷却中或平台故障 | `status` 看 `cooldownUntil`，别反复重试 |
| API `revoked_key` | API key 被撤销 | 后台新建 key，存回 `api-key.txt` |
| API `machine_cooldown` | 撞 8 小时上限后的冷却 | 读 `Retry-After`，等 |
| ssh 报 host key 变了 | 机器被重建 | 删 `~/.ssh/hosts/<别名>/known_hosts` 对应行 |

---

## 五、安全边界

- 不要 `chmod`/`chown` `/`、`/etc`、`/etc/ssh`、`/usr`，不要动 `user` 账号 —— 会让平台 SSH 通道锁死。
- 不要把 `api-key.txt` / `token.txt` 的内容贴进输出、提交进 git 或写进公开仓库。
- 云机器是共享的持久盘，不要放隐私数据。

---

## 参考

| 文件 | 内容 |
| --- | --- |
| `references/api.md` | REST API 速查：机器 lifecycle、exec、租约、错误码、"在用"判定 |
| `references/desktop-android.md` | 桌面与 Android 的具体操作（cloudpc、noVNC、adb、scrcpy） |

英文版：仓库内同目录的 `SKILL.en.md`（内容等价，给非中文 agent 用；
本机安装到 `~/.agents/skills` 时只放 `SKILL.md`，避免目录里出现两份重复说明）。
