---
name: instabox-cloud-pc
description: 把 instabox 免费云机当 AI 的云电脑用：自动发现本机 ~/.ssh 下所有 instabox 主机，按需选择、唤醒、远程执行、传文件，并了解保活/冻结规则
whenToUse: 需要一台长时间在线、可 SSH、有桌面/浏览器/docker 的云 Linux 或 Android 机器时；用户提到 instabox、免费云机、云电脑、远程沙盒时
enabled: true
---

# instabox 云电脑

instabox 提供免费的 Firecracker 微虚拟机（4 vCPU / 8 GiB / 20 GiB），可当常驻云电脑用。
本 skill 让你**自己发现**本机已登记的主机，不需要别人告诉你清单。

## 一条命令拿到全部信息

脚本：`scripts/instabox.mjs`（零依赖，只要 node ≥ 18；Windows / Linux / macOS 通用）

```bash
node scripts/instabox.mjs list      # 本机发现的所有 instabox 主机（别名 / 机器名 / 系统 / API key 有无）
node scripts/instabox.mjs status    # 实时状态：running/suspended、maxRun、还剩几分钟、冷却
node scripts/instabox.mjs pick --os linux --need 90 --wake   # 挑一台最健康的并唤醒
node scripts/instabox.mjs exec instabox-debian-2 -- 'uname -a; nproc; free -m'
node scripts/instabox.mjs push instabox-debian-2 ./a.tgz /data/a.tgz
node scripts/instabox.mjs pull instabox-debian-2 /data/out.txt ./
node scripts/instabox.mjs wake instabox-debian-2
node scripts/instabox.mjs sleep instabox-debian-2
node scripts/instabox.mjs ssh instabox-debian-2        # 打印可直接粘贴的 ssh 命令
# 任何子命令加 --json 得到机器可读输出
```

## 装到各个 agent

skill 目录本身就是可移植的：`SKILL.md` + `scripts/` + `references/`，无外部依赖。

```bash
node scripts/install.mjs --list     # 看会装到哪些 agent 目录
node scripts/install.mjs            # 装（覆盖更新，幂等）
node scripts/install.mjs --only codex,zcode
```

会尝试这些位置（存在才装）：`~/.dsh/skills`、`~/.codex/skills`、`~/.zcode/skills`、
`~/.claude/skills`、`~/.agents/skills`。

DSH 还要求把本目录加进 profile 的 `customSkillDirs`（或打开 `includeDefaultRoots`），
改完要重启 DSH；Codex / ZCode / Claude Code 一般重开会话即可重新扫描。

## 它是怎么"发现"主机的

不读任何硬编码清单，只看本机 `~/.ssh`：

1. **`~/.ssh/config`**：`HostName` 含 `instabox`，或 `User` 以 `ibssh_` 开头，或
   `UserKnownHostsFile` 指向 instabox 目录的 Host 段。
2. **`~/.ssh/hosts/<别名>/`**：目录里同时有 `machine.json`、`api-key.txt`、`token.txt`
   中任意一个的，就当作一台机器。

两路结果按别名合并。所以你在 `~/.ssh/config` 里新加一台，脚本下次跑就能看见，不用改代码。

凭据约定（目录名 = ssh 别名 = Netcatty 主机名）：

| 文件 | 内容 |
| --- | --- |
| `token.txt` | SSH 登录名就是 token（`ibssh_...`），永不过期 |
| `api-key.txt` | instabox REST API key（`ibk_...`），用于查状态/唤醒/开关机 |
| `machine.json` | 机器 ID、模板、系统、保活模式 |
| `known_hosts` | 网关 `ssh.instabox.sh:2222` 的主机公钥 |

没有 `api-key.txt` 也能干活（只要有 `token.txt` 就能 ssh），只是查不了状态、唤不醒。

## 当作云电脑用的正确姿势

### 连接

- 网关固定 `ssh.instabox.sh:2222`，登录名是 `ibssh_...` token，**没有私钥、没有证书**。
- 机器「自己空闲睡着」时，SSH 连接**会自动唤醒**它（等 resume，最长 45 秒）。
- 被 `max-run` 强制暂停或手动挂起时不会，得先 `wake`（`POST /v1/machines/{id}/resume`）。

### 平台规则（决定什么时候会断）

| 项 | 免费机 |
| --- | --- |
| 空闲暂停 | 30 分钟无活动自动挂起（内存与进程保留，唤醒 5~10 秒；冷唤醒实测 130 秒） |
| 单轮上限 | 120 分钟起步，持续在用每次 +120，最高 480（≈ 460 分钟连续运行极限） |
| 撞线冷却 | 第 1 次 5~20 分钟，第 2 次 60~75，第 3 次起 120~135 |
| 同时运行 | 每个免费账号 1 台（`maxMachines=1`），多账号互不挤占 |

长任务要么分段，要么靠保活 Worker 顶着（见下）。

### 机器上通常有什么

Debian/Arch 系：XFCE 或 Hyprland 桌面、VNC（`:1` / 5901）、docker、node、python、go、chromium。
Android 系：redroid 容器 + `adb`（`127.0.0.1:5555`）。

浏览器要在桌面里看的话设 `DISPLAY=:1`；无头跑 Playwright/Puppeteer 也能直接跑，
默认会显示在虚拟屏幕上。

## 保活（想让它一直醒着时）

保活必须在**机器外面**做：机器里自己挂着的定时器会跟着一起冻结。

外部保活器 = **Cloudflare Worker**（cron 每 5 分钟）：
- 对每台 `PUT /v1/machines/{id}/activity-leases/keepalive`（续租，防止空闲暂停）
- 再补一条最轻的 `POST /v1/machines/{id}/exec {"cmd":"true"}`（只有真 exec 才把 run 上限 +120）
- 剩余 20 分钟且已到 480 档时，主动 `suspend → resume` 清零计时，避开惩罚冷却
- 到点（如 02:00/06:00/12:30/18:30）轮转，每轮只转一台，窗口要 > 机器数 × 5 分钟

一个 Worker 可以带很多账号（每账号一套 `INSTABOX_API_KEY` / `_2` / `_3`…）。
免费版每账号 5 个 cron trigger，够用。

部署与踩坑详见 <https://github.com/luvchippy/instabox-keepalive> 的
`docs/keeper-multi-machine.md`。

## 常见故障对照

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Permission denied (publickey)` | SSH token 被撤销/换过 | 用该机 `api-key.txt` 重签 token，写回 `~/.ssh/config` 的 `User` |
| `machine m_... is suspended` | 机器没开机 | `wake`（或 `POST /resume`；stopped 用 `/start`） |
| `Connection timed out` | 冷却中或平台故障 | `status` 看 `cooldownUntil`，别反复重试 |
| API `revoked_key` | API key 被撤销 | 后台新建 key，存回 `api-key.txt` |
| API `machine_cooldown` | 撞 8 小时上限后的冷却 | 读 `Retry-After`，等冷却结束 |
| ssh 报 host key 变了 | 机器重建 | 删 `~/.ssh/hosts/<别名>/known_hosts` 对应行 |
| 连上但很慢 | 冷唤醒（130 秒） | 耐心等，或先 `wake` 再连 |

## 参考

| 文件 | 内容 |
| --- | --- |
| `references/api.md` | instabox REST API 速查：机器 lifecycle、exec、租约、错误码、"在用"的判定 |
| `references/keeper-ops.md` | 本机保活运维手册：Worker 地址、账号与机器对应、手动命令、兜底关系 |
| `references/desktop-android.md` | 桌面与 Android 操作：cloudpc 截图/点击、noVNC 隧道、adb/scrcpy、客户端远程连接 |

保活 Worker 的源码与部署脚本在本仓库根目录：
`worker/worker.js`、`tools/deploy-worker.mjs`、`docs/keeper-multi-machine.md`。

## 不要做的事

- 不要手动 `suspend` 一台正在跑长任务的机器后又忘记 resume。
- 不要在多个账号上同时开「保活」和「定点唤醒」两套互相打架的调度。
- 不要把 `api-key.txt` / `token.txt` 的内容贴进聊天、提交进 git、或写进公开仓库。
