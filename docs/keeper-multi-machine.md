# 多账号保活：一个 Worker 管 N 台机器

免费机不是只能一台一台保活。这份文档记录**用一个 Worker 同时保活 6 个独立 free 账号**
的实测配置，包括平台上限、轮转策略、以及踩过的坑。

> 实测时间：2026-12-16 / 2026-12-17
> 环境：Cloudflare Workers 免费版 + 6 个 instabox free 账号（每账号 `maxMachines=1`）

---

## 一、先搞清平台规则（决定策略的就这三条）

| 项 | 免费机 | 说明 |
|---|---|---|
| 空闲暂停 | 30 分钟无活动自动挂起 | **无冷却、不扣额度** |
| 单轮上限 | 起步 **120 分钟**；持续在用每次 **+120** | 最高 **480 分钟**（8 小时） |
| 撞线冷却 | 第 1 次 5~20 分钟，第 2 次 60~75，第 3 次起 120~135 | 越撞越长 |

延伸出的关键数字：

- **连续运行极限 ≈ 460 分钟**。撞到 480 之后平台强制挂起，还要吃冷却，所以要自己提前轮转。
- 「在用」只认：`exec`、文件访问、端口请求、桌面操作、SSH 流量、CPU ≥ 0.25 vCPU。
  **`activity lease` 和 `wake` 都不算**——只续租不 exec，`maxRunMinutes` 永远停在 120。
- 所以 Worker 每轮要做两件事：**续租**（保证不被空闲挂起）+ **`exec true`**（把 run 上限往上顶）。

### 由此推出一条非直觉的结论

上游 `worker.js` 的兜底条件是「剩余 `INSTABOX_CYCLE_MARGIN_MIN` 分钟就主动轮转」，默认 20。
这在 `maxRun` 已经是 480 时没问题（460 分钟左右触发，正好卡在极限前）。

**但在 `maxRun` 还是 120 档时，「剩 20 分钟」= 才跑了 100 分钟**。这时候就 suspend→resume，
平台根本没机会把上限 +120，机器永远长不到 480 —— 钟点轮转也就形同虚设，实际变成每 100 分钟重启一次。

修法（本仓库 `worker/worker.js` 已含）：

```js
const dueByLimit = !!(
  acc.cycle &&
  acc.cycleMarginMin > 0 &&
  state === "running" &&
  view.remainingMinutes !== null &&
  view.remainingMinutes > 0 &&
  view.remainingMinutes <= acc.cycleMarginMin &&
  view.maxRunMinutes >= 480          // ← 只在顶档才按 margin 兜底
);
```

加了这一条之后的行为：

```
maxRun: 120 → 240 → 360 → 480        （靠每 5 分钟一次 exec 自己爬）
480 档且剩 20 分钟（≈ 已跑 460）→ 兜底轮转
钟点间隔最大 7.5 小时 = 450 分钟 < 460 → 正常情况下钟点先生效
```

---

## 二、一个 Worker 到底能带几台

先纠正一个常见误解：**不是一台 Worker 只能保活一台**。一个 cron 触发器就能遍历所有账号。

实测数据（6 个账号、6 台机器）：

| 指标 | 实测 | 免费版上限 |
|---|---|---|
| 单轮子请求 | **18**（每台 3 个：GET machines + PUT lease + POST exec） | 50 / 次 cron |
| 单轮墙钟 | **~22 秒** | 15 分钟 |
| 单轮 CPU | 远低于 10 ms（都是等网络，不是算） | 10 ms |

所以真正卡人的不是 Worker 数量，而是 **Cron Triggers 每账号只有 5 个**：

> Number of Cron Triggers per account — Workers Free: **5**
> — [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

如果你的账号上已经有别的定时 Worker（比如 `0 * * * *` 的邮件、`0 0 * * *` 的备份），
**拆成 6 个 Worker 就会被这条限制挡住**。而且拆开还有个副作用：6 个 Worker 会同时到 02:00
一起 suspend，反而比单 Worker 的顺序轮转更糟。

结论：**除非有隔离需求，否则一个 Worker 带全部。** 真要隔离可以做「入口 Worker + `fetch` 分发」，
共享同一个 cron，不额外占名额。

---

## 三、轮转：为什么「每轮只转一台」

`worker.js` 里有个预算：

```js
const budget = { cycles: 0 };
// …
if (budget && budget.cycles >= 1) {
  // 本轮已经转过一台，这台只续租，下一轮再转
  const lr = await lease(acc, m.id);
  results.push({ ...base, deferred: true, note: "本轮已轮转过一台，这台下一轮再轮转" });
  continue;
}
```

因为一次 cron 只有 50 个子请求，而一次 suspend→resume 要花掉十几个（suspend + 轮询状态 +
resume + 轮询状态 + 重新 lease）。所以：

- **N 台机器全部轮转完需要 N 轮 cron**（5 分钟一轮）
- 窗口必须 > N × 5 分钟，否则最后几台永远轮不上

6 台 → `INSTABOX_CYCLE_WINDOW_MIN = 40`（30 分钟 + 余量）。

---

## 四、部署（不需要 wrangler）

```bash
# 1. 账号 key 放本地文件（已被 .gitignore 排除）
cp worker/accounts.example.json worker/accounts.local.json
$EDITOR worker/accounts.local.json
#   [
#     { "name": "acct-1", "key": "ibk_xxx" },
#     { "name": "acct-2", "key": "ibk_yyy" },
#     { "name": "acct-3", "keyFile": "~/.ssh/hosts/some-machine/api-key.txt" }
#   ]

# 2. 环境变量
export CF_TOKEN="..."        # Workers Scripts:Edit + Workers KV Storage:Edit
export CF_ACCOUNT="..."      # 账户 ID
export KEEPER_TOKEN="..."    # 自己起一串随机值，Worker 的 ?token=

# 3. 部署
node tools/deploy-worker.mjs
```

脚本会：建 KV（可选）→ 上传 `worker/worker.js` → 写 cron `*/5 * * * *` → 开 workers.dev 子域。
**所有 key 走 `secret_text` 绑定，不落盘到任何产物。**

### 最小权限的 CF 令牌

别用全权令牌。建一张只给这些的：

| 权限 | 级别 | 用途 |
|---|---|---|
| Workers Scripts | Edit | 上传脚本、设 cron、开子域 |
| Workers KV Storage | Edit | `/log` 用的 KV |

资源范围限定到**这一个账号**，不要 `All accounts`。绝对不能给 `Account API Tokens`（那等于账号全权）。

---

## 五、验证

```bash
T=$KEEPER_TOKEN
U=https://<script>.<subdomain>.workers.dev

curl "$U/accounts?token=$T"   # 账号列表，key 打码；确认 cycleAt / margin / window 符合预期
curl "$U/status?token=$T"     # 每台实时状态：maxRunMinutes / remainingMinutes / coolingDown
curl "$U/log?token=$T"        # 最近 48 次（需 KV）
curl "$U/?token=$T"           # 立刻跑一轮（手动补跑用）
curl "$U/release?token=$T"    # 放掉租约
```

`/status` 里 `remainingMinutes` 应该缓慢下降、`maxRunMinutes` 阶梯上升（120→240→360→480）。
如果 `maxRunMinutes` 一直停在 120，说明 `exec` 没生效（检查 `INSTABOX_TOUCH` 是否被关掉）。

---

## 六、推荐配置一览

```toml
INSTABOX_MACHINE          = ""                       # 空 = 保活该 key 名下所有机器
INSTABOX_AUTO_RESUME      = "1"                      # 被挂起/停止后自动唤醒再续租
INSTABOX_TOUCH            = "1"                      # 每轮补一条 exec
INSTABOX_TOUCH_CMD        = "true"                   # 最轻的活动信号
INSTABOX_CYCLE_TZ         = "Asia/Shanghai"
INSTABOX_CYCLE_AT         = "02:00,06:00,12:30,18:30" # 间隔 4/6.5/6/7.5 小时，全部 < 8
INSTABOX_CYCLE_WINDOW_MIN = "40"                     # > 机器数 × 5 分钟
INSTABOX_CYCLE_MARGIN_MIN = "20"                     # 只在 maxRun>=480 时生效（本仓库补丁）
INSTABOX_LOG_MODE         = "hourly"                 # 免费 KV 每天 1000 次写，hourly 约 24 次
```

钟点怎么选：**相邻间隔必须全部小于 8 小时**，否则某一段会撞 480 上限。上面这套
（02:00 → 06:00 → 12:30 → 18:30 → 次日 02:00）对应 4 / 6.5 / 6 / 7.5 小时，最长的 7.5 小时
= 450 分钟，仍小于 460 的连续运行极限，留 10 分钟余量。

---

## 七、时段表自检：`INSTABOX_CYCLE_AT` 怎么配才不撞上限

免费机单轮最高 **480 分钟**。所以时间表里**任意相邻两点（含跨零点那一段）都必须 < 8 小时**，
否则那一段会在等到下一个钟点之前就被平台强制挂起 + 吃冷却 —— 定时轮转等于白配。

`worker.js` 现在会在解析时自检，结果放在 `/accounts` 和 `/status` 的 `cycleWarning` 字段里。
单独跑一遍看效果（不连真账号）：

```bash
node tools/cycle-check.mjs
```

四类问题会被指出：

| 配错方式 | 后果 | 提示内容 |
|---|---|---|
| `02:00,14:00`（间隔 12h） | 两段都超 480 分钟，两段都要被强制挂起 | `02:00 → 14:00 间隔 12 小时 0 分，达到/超过平台单轮上限 480 分钟…` |
| `02:00,25:00,06:00` | `25:00` 被静默丢弃，剩下两点间隔 20h | `这些时间点写法无效、已被忽略：25:00` |
| `03:00`（只 1 个点） | 相邻两次相隔 24h，退化成「撞线挂起 + 冷却」 | `只配了 1 个时间点…至少配 2 个、且相邻间隔 < 8 小时` |
| `02:00,02:00,06:00` | 重复项不增加轮转次数，还挤掉均匀间隔 | `时间点重复：02:00` |

另外：手写时间点如果**全部**解析失败（比如 `abc`），不会静默变成「不定时轮转」，
而是回落继承上一层的表（全局或默认），并同时给警告。

**合法示例**（间隔 4 / 6.5 / 6 / 7.5 小时，全部 < 8）：

```
INSTABOX_CYCLE_AT = "02:00,06:00,12:30,18:30"
INSTABOX_CYCLE_TZ = "Asia/Shanghai"
INSTABOX_CYCLE_WINDOW_MIN = "40"     # > 机器数 × 5 分钟
```

---

## 八、机器清单怎么管

`worker/accounts.example.json` 只放 **API key**（Worker 用），
`worker/machines.example.json` 是**人看**的清单模板（机器名、id、角色、哪个账号）。
两者都只提交 `*.example.json`，真实文件走 `.gitignore`。

一张清单大概长这样（脱敏）：

| 账号 | 机器名 | 角色 |
|---|---|---|
| acct#1 | `<机器名1>` | 面板 + 每日签到 |
| acct#2 | `<机器名2>` | 每日任务机（headless agent） |
| acct#3..6 | `<机器名3..6>` | 开发桌面 / Android / 备份 |

每台机器一个独立 free 账号（`maxMachines=1`）的好处：**互不挤占**。
同一账号下多台机器会争「同时只跑 1 台」的名额，一个醒了另一个就得睡。

---

## 九、踩过的坑

| 现象 | 原因 | 处理 |
|---|---|---|
| `maxRunMinutes` 一直 120，每 100 分钟重启一次 | 上游 margin 兜底在 120 档就触发 | 打本文第一节的补丁（`dueByLimit` 加 `maxRunMinutes >= 480`） |
| 只有前几台轮转，后面的不动 | `CYCLE_WINDOW_MIN` 太窄，N 台需要 N 轮 cron | 窗口设成 > N × 5 分钟 |
| 钟点配了但机器还是被强制挂起 | 时间点间隔 ≥ 8 小时，那段等不到轮转 | 看 `/accounts` 的 `cycleWarning`，改成间隔 < 8 小时 |
| 时间点写错但没报错 | 旧版本会静默丢弃非法项 | 现版本会在 `cycleWarning` 里列出被忽略的项 |
| 建了 6 个 Worker 报 cron 超限 | 免费版 5 个 cron trigger / 账号 | 合成一个 Worker；入口 Worker + fetch 分发也可以 |
| `/log` 一直是空的 | 没绑 `LOG` KV，或 `INSTABOX_LOG_MODE=off` | 绑 KV，模式设 `hourly` |
| 轮转成功但马上又转 | 同一个钟点窗口内重复触发 | 检查 `startedMs < slot.effectiveMs` 这个条件有没有被改坏 |
| 冷却时间越来越长 | 让机器自己撞到 480 | 兜底轮转要在 460 左右触发，不能等到撞线 |
