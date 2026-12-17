# 本机保活运维手册（脱敏）

> 真实值只在本机 `~/.ssh/hosts/<别名>/api-key.txt` 与 Cloudflare 后台。
> 本文所有机器 ID / 账号 / Worker 域名都是占位符。

## 架构

```
Cloudflare Worker: <script>.<subdomain>.workers.dev   （cron */5）
   │  对每个账号：GET 机器 → PUT activity-lease → POST exec true
   │  到钟点（02:00/06:00/12:30/18:30 Asia/Shanghai）：suspend → resume
   ▼
instabox API ──▶ 各免费机
```

旧版单机 Worker（写死 3 个 `KEY_*` 变量）的 cron 已置空，脚本保留不跑，
避免两个 Worker 双份 exec 抢同一个呼吸点。

## 账号与机器（占位）

| # | 账号 | 机器名 | 机器 ID | 呼吸钟点 |
| --- | --- | --- | --- | --- |
| 1 | `<账号1>` | ka-test（debian-1） | `m_<ID1>` | 02:00/06:00/12:30/18:30 |
| 2 | `<账号2>` | debian2 | `m_<ID2>` | 同上 |
| 3 | `<账号3>` | 4（debian-4） | `m_<ID3>` | 同上 |
| 4 | `<账号4>` | android1 | `m_<ID4>` | 同上 |
| 5 | `<账号5>` | jolly-prairie-7651（android-2） | `m_<ID5>` | 同上 |
| 6 | `<账号6>` | 3（arch-1） | `m_<ID6>` | 同上 |

每台一个**独立 free 账号**（`maxMachines=1`），互不挤占「同时只跑 1 台」的名额。

## 手动命令

```bash
T=$(cat <本地克隆>/keeper-token.txt)
U=https://<script>.<subdomain>.workers.dev

curl "$U/status?token=$T"    # 六台实时状态（maxRun / 剩余 / 冷却）
curl "$U/accounts?token=$T"  # 账号与轮转配置（key 打码）
curl "$U/log?token=$T"       # 最近 48 次保活记录（需绑 KV）
curl "$U/?token=$T"          # 立刻跑一轮
curl "$U/release?token=$T"   # 放掉租约
```

⚠️ `workers.dev` 在国内出口常连不上，需从机器侧 curl：

```bash
ssh <某台机器> 'curl -sS "https://<script>.<subdomain>.workers.dev/status?token=..."'
```

## 兜底与冗余

- 某台 Debian 上可能还跑着一个本机 `systemd --user` timer，每 5 分钟对另一台做 `exec true`
  并顺带触发它的每日任务。这类 timer 的**呼吸要清空**（`BREATHE_SLOTS=`），
  否则会和 Worker 抢 suspend 时机；保留它的 `exec`（多一条续命没有坏处）与每日任务触发。
- 目标机器自己的 `dsh-daily.timer` 作为「那一刻恰好醒着」的兜底。

## 配置要点（与 `docs/keeper-multi-machine.md` 一致）

```
INSTABOX_MACHINE          = ""                        # 空 = 该 key 名下全部
INSTABOX_AUTO_RESUME      = "1"
INSTABOX_TOUCH            = "1"                       # 每轮补 exec，run 上限才会涨
INSTABOX_CYCLE_AT         = "02:00,06:00,12:30,18:30" # 间隔 4/6.5/6/7.5h，全 < 8h
INSTABOX_CYCLE_WINDOW_MIN = "40"                      # > 机器数 × 5 分钟
INSTABOX_CYCLE_MARGIN_MIN = "20"                      # 仅在 maxRun>=480 时生效（本仓库补丁）
INSTABOX_LOG_MODE         = "hourly"                  # 免费 KV 每天 1000 写，够
```

## 已删除的机器

`instabox-debian-3`（awa，`m_<已删ID>`）于 2026-12-16 确认不再使用：
本机的 ssh 段落、凭据目录、机器清单条目均已移除，Worker 里也没有它的 key。
