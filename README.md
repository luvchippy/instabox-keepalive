# instabox-keepalive —— 用 Cloudflare Worker 保活 instabox 云机

把 instabox 免费机（4 vCPU / 8 GiB / 20 GiB）**长期保持可用**，一台 Worker 同时管多台、
多个账号。跑在 Cloudflare 的定时触发器上，不占 VPS、不碰 GitHub Actions。

**保活规则（核心）**：

- **人们不常用的时段**（默认 `02:00 / 06:00 / 12:30 / 18:30`，Asia/Shanghai）让它
  `suspend → resume` 睡一下再醒 —— 把「连续运行计时」清零，避开平台的 8 小时上限和惩罚冷却。
- **其余时间**每 5 分钟发一条最轻的 `exec true`：只有真实 exec 才算「在用」，
  平台才会把单轮上限从 120 分钟一路延到 480 分钟。
- 同时续 `activity lease`，防止 30 分钟空闲自动挂起。

配一份 [agent skill](skills/instabox-cloud-pc/SKILL.md)：agent 读到它会**自己在本机
`~/.ssh` 里找 instabox 的连接配置**（没有就忽略），有就直接当云电脑用 —— 选机、唤醒、
远程执行、传文件。

> fork 自 [pingmike2/instabox-keepalive](https://github.com/pingmike2/instabox-keepalive)。
> 上游解决「单机一直醒着」，本仓库做了三件事：多账号/多机、按不常用时段轮转、给 agent 用的技能。
> 上游原文存档在 [`docs/UPSTREAM-README.md`](docs/UPSTREAM-README.md)。

---

## 它能做什么

| 你想… | 用哪个 |
| --- | --- |
| 让机器**一直醒着**，随时 SSH 进去干活 | `worker/worker.js`（多账号保活 Worker）+ [docs/keeper-multi-machine.md](docs/keeper-multi-machine.md) |
| 让 **AI agent 自动发现并使用**这些机器当云电脑 | [`skills/instabox-cloud-pc/`](skills/instabox-cloud-pc/SKILL.md) |
| 让机器**睡着**，每天定点醒几分钟跑脚本 | `machine/` + 外部定时器，见[后文](#另一种用法让机器睡着定点跑脚本) |
| 想知道**这份代码跟上游差在哪** | [docs/upstream-diff.md](docs/upstream-diff.md)（三处改动，同步上游时按它重打补丁） |

---

## 平台规则（决定策略的就这三条）

原文见 [`docs/POLICY.md`](docs/POLICY.md)。

| 规则 | 免费机 | 直接影响 |
|---|---|---|
| 空闲暂停 | 固定 30 分钟，**无冷却、不扣额度** | 不活动就睡；内存与进程保留，唤醒 5~10 秒（冷唤醒实测 130 秒） |
| 单轮上限 | 120 分钟起步，持续在用每次 +120，**最高 480** | ≈460 分钟是连续运行极限，到顶会被强制挂起 |
| 撞线冷却 | 第 1 次 5~20 分钟，第 2 次 60~75，第 3 次起 **120~135 分钟** | 越撞越长，必须自己提前轮转 |

**只有这些算「在用」**：`exec`、文件访问、端口请求、桌面操作、SSH 流量、CPU ≥ 0.25 vCPU。
`activity lease` 和 `wake` **不算** —— 只续租不 exec，上限永远停在 120 分钟。

---

## 架构

```
Cloudflare Worker（cron */5，一个触发器管 N 个账号）
   │
   ├── 每轮对每台：PUT activity-leases（续租，防空闲挂起）
   │              POST exec {"cmd":"true"}（真活动，把单轮上限往 480 顶）
   │
   └── 到钟点（02:00/06:00/12:30/18:30）或已到 460 分钟：
          suspend → resume（清零连续运行计时，避开惩罚冷却）
                │
                ▼
        instabox API ──▶ 你的免费机
```

一个 Worker 能带几台：实测 6 个账号一轮 **18 个子请求**（每台 3 个）、**22 秒**墙钟，
免费版上限是 50 子请求 / 15 分钟，余量充足。真正的约束是**每账号 5 个 cron 触发器**，
所以别拆成 6 个 Worker（拆了就超限，而且 6 台会同时暂停，比顺序轮转更糟）。

---

## 快速开始

```bash
# 1. 账号 key 放本地文件（已 gitignore，不会提交）
cp worker/accounts.example.json worker/accounts.local.json
$EDITOR worker/accounts.local.json      # [{"name":"acct-1","key":"ibk_..."}]

# 2. 环境变量
export CF_TOKEN="..."        # Cloudflare 令牌，只要 Workers Scripts:Edit + Workers KV Storage:Edit
export CF_ACCOUNT="..."      # 账户 ID
export KEEPER_TOKEN="..."    # 自己起一串随机值，Worker 的 ?token=

# 3. 部署（走 Cloudflare REST API，不需要 wrangler）
node tools/deploy-worker.mjs
```

部署完的运维命令：

```bash
U=https://<script>.<subdomain>.workers.dev
curl "$U/status?token=$T"    # 每台：state / maxRun / 剩余分钟 / 冷却
curl "$U/accounts?token=$T"  # 账号与轮转配置（key 打码，含配置自检警告）
curl "$U/log?token=$T"       # 最近 48 次保活记录（需绑 KV）
curl "$U/?token=$T"          # 立刻跑一轮
curl "$U/release?token=$T"   # 放掉租约
```

⚠️ `workers.dev` 在部分网络下连不上，从机器侧 curl：
`ssh <某台机器> 'curl -sS "https://<script>.<subdomain>.workers.dev/status?token=..."'`

完整配置、轮转窗口计算、踩坑记录 → [docs/keeper-multi-machine.md](docs/keeper-multi-machine.md)。

---

## 另一种用法：让机器睡着、定点跑脚本

如果不是要「一直醒着」，而是「每天跑几分钟签到/日报」，那不必保活 —— 让机器自然睡，
外部定时器每天敲门一次即可（机器内部的 cron 会跟着一起冻结，靠不住）。

```bash
curl -fsSL https://raw.githubusercontent.com/luvchippy/instabox-keepalive/main/machine/install.sh | bash
```

装完 `/data/checkin/` 下有 `checkin.py`（纯标准库签到引擎）、`config.json`、`run.sh`
（自带「一天只跑一次」日期戳）和 `logs/`。调度方式三选一：

| 方案 | 依赖 | 适合 | 见 |
| --- | --- | --- | --- |
| cron-job.org | 无，纯网页 | 零运维 | [docs/cron-job.org.md](docs/cron-job.org.md) |
| Cloudflare Worker | 一个 CF 账号 + 1 个 cron 名额 | 已有 CF、想要 `/status` | [docs/cloudflare-worker.md](docs/cloudflare-worker.md) |
| 自家 VPS / NAS crontab | 一台常开机器 | 已有服务器 | `curl` 一行即可 |

> 冷唤醒实测 **130 秒**，超过 cron-job.org 的 30 秒超时 —— 要拆成 `resume` + `exec`
> 两条 job，或者用 Worker 版（内部等满 240 秒并重试 409）。

关于青龙 / 白虎面板：能装，但它们的定时任务会跟虚拟机一起冻结，只能当手动控制台用，
详见 [docs/panels.md](docs/panels.md) 与 [docs/baihu-panel.md](docs/baihu-panel.md)。

---

## 目录

```
worker/worker.js        多账号保活 Worker（一个 cron 带 N 台）
worker/wrangler.toml    配置与全部可调参数（注释里写了每个值的作用）
worker/accounts.example.json   账号 key 模板（真文件 accounts.local.json 已 gitignore）
worker/machines.example.json   机器清单模板（给人看的）
tools/deploy-worker.mjs 用 CF REST API 直接部署（替代 wrangler）
tools/run_tests.sh      本地回归：keepalive.sh / worker.js / skill 三组
tools/mock_api.py       本地假 API（回归用，不碰真账号）
tools/cycle-check.mjs   单跑时段校验，看不同 CYCLE_AT 会报什么
skills/instabox-cloud-pc/  给 agent 的技能（中英两版 + instabox.mjs + API 速查）
machine/                机器侧签到脚本（睡着-定点醒那种用法）
docker/                 容器化部署示例
docs/                   平台政策、部署步骤、面板实测、多机保活详解、相对上游的差异清单
```

---

## 保活模式速查

```bash
CF_TOKEN=xxx CF_ACCOUNT=xxx KEEPER_TOKEN=xxx node tools/deploy-worker.mjs
```

关键变量：`INSTABOX_CYCLE_AT`（轮转钟点，间隔必须 < 8 小时）、`INSTABOX_CYCLE_WINDOW_MIN`
（> 机器数 × 5 分钟）、`INSTABOX_CYCLE_MARGIN_MIN`（到 460 分钟兜底）、`INSTABOX_TOUCH`（每轮补 exec）。
配错了 `/accounts` 的 `cycleWarning` 会直接告诉你哪一段有问题。

详见 [docs/keeper-multi-machine.md](docs/keeper-multi-machine.md)。

---

## Agent 技能

`skills/instabox-cloud-pc/` 是一份可以直接给任何 agent（DSH / Codex / Claude Code / …）用的技能：

- 讲清 instabox 有哪些系统模板、平台限制、桌面与 Android 怎么操作
- 自带 `scripts/instabox.mjs`：从本机 `~/.ssh` 自动发现 instabox 主机，
  然后 `list / status / pick / exec / push / pull / wake / sleep / ssh`
- **不含任何凭据**，换台电脑把目录拷到对应 skills 目录即可用；
  本机没有 instabox 配置时脚本会安静退出

放到 `~/.agents/skills/`（或对应 agent 的技能目录）就能被扫描到。
中英两版：`SKILL.md`（中文）与 `SKILL.en.md`（英文），内容等价；装到本机时只需 `SKILL.md`
（脚本和 references/ 两版共用）。

## License

MIT，继承上游。
