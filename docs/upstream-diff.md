# 本仓库相对上游改了什么

上游：[pingmike2/instabox-keepalive](https://github.com/pingmike2/instabox-keepalive)
（本次比对基准 commit `dc38881`，2026-11-10）

`worker/worker.js`：上游 **1094 行** → 本仓库 **1207 行**，新增 119 行、改动 6 行。

**这份文档不是「怎么配置」**。配置看两处：

- `worker/wrangler.toml` —— 每个变量旁边都写了作用、默认值、以及配错了会怎样
- [`docs/keeper-multi-machine.md`](keeper-multi-machine.md) —— 完整策略、轮转窗口怎么算、踩坑表

这份文档回答的是另一个问题：**如果你把上游代码重新拉下来覆盖，会丢掉什么。**
下面五处改动，前三处是功能（不补就退化成上游行为），后两处是文档性注释。

---

## 一、真实 `exec` 续命（`touchRun`）—— 本仓库的核心改动

**上游为什么不够**：上游只续 `activity lease`，**一次 `exec` 都不发**（全文件没有 `/exec` 调用）。
而平台只把「真实 use」算进 run 延长，`activity lease` 和 `wake` 明确不算。所以在纯上游下：

```
maxRunMinutes 永远是 120
  → 兜底轮转「剩 20 分钟」= 跑到 100 分钟就 suspend→resume
  → 一天要转 14 次，且永远长不到 480
```

**本仓库补的**：每轮 cron 续完租，再发一条最轻的 `exec`：

```js
// worker/worker.js:659
async function touchRun(c, id) {
  const r = await call(c, "POST", `/v1/machines/${id}/exec`, { cmd: c.touchCmd });
  return r.ok ? { ok: true } : { ok: false, status: r.status, error: (r.text || "").slice(0, 120) };
}
```

配套三处接入：

| 位置 | 改动 |
| --- | --- |
| `worker/worker.js:547` | 账号级 `TOUCH` / `TOUCH_CMD` 覆盖（`INSTABOX_TOUCH_2=0` 可单账号关） |
| `worker/worker.js:900` 附近 | 续租成功后补 `touchRun`，结果记在 `extend` 字段；被挂起唤醒后续租同样补一条 |
| `worker/worker.js:1092` | `/accounts` 视图暴露 `touch` / `touchCmd`，方便排障 |

效果：`maxRun` 自己从 120 爬到 480，一天只在钟点转 4 次，而不是每 100 分钟转一次。

**回滚方式**：`INSTABOX_TOUCH=0`（不用改代码）。

---

## 二、兜底轮转只在 480 档生效

**上游的隐患**：`dueByLimit` 的条件是「剩余 ≤ `CYCLE_MARGIN_MIN`（默认 20）就轮转」。
但 `maxRun` 还是 120 档时，「剩 20 分钟」= **才跑了 100 分钟**。这时候就 suspend→resume，
平台根本没机会把上限 +120，机器永远长不到 480 —— 钟点轮转彻底失效。

**本仓库补的一行**（`worker/worker.js:867`）：

```diff
         view.remainingMinutes > 0 &&
-        view.remainingMinutes <= acc.cycleMarginMin
+        view.remainingMinutes <= acc.cycleMarginMin &&
+        // 本地补丁：兜底只对「已经涨到 480 档」的机器生效。
+        view.maxRunMinutes >= 480
       );
```

改完的行为：

```
maxRun: 120 → 240 → 360 → 480        （靠每 5 分钟一次 exec 自己爬）
480 档且剩 20 分钟（≈ 已跑 460）→ 兜底轮转
钟点间隔最大 7.5 小时（450 分钟）< 460 → 正常情况下钟点先生效
```

> ⚠️ 这条和第一条是**成对**的。只补 `touchRun` 不补这行 → 机器还没爬上去就被自己转掉；
> 只补这行不补 `touchRun` → 永远到不了 480，兜底永不触发，直接撞平台上限吃冷却。

---

## 三、`INSTABOX_CYCLE_AT` 时段自检

**上游行为**：配错完全静默。`25:00`、`abc` 直接 `continue` 丢掉；两点间隔 12 小时的
时间表照收不误 —— 用户以为配好了，实际每段都要被平台强制挂起。

**本仓库补的**（`worker/worker.js:139` 起）：

```js
const PLATFORM_MAX_RUN_MIN = 480;
function analyzeCycleAt(value) { … }   // 返回 { slots, warnings }
```

挑出四类问题，写进 `/accounts`、`/status` 的 `cycleWarning`：

| 问题 | 提示 |
| --- | --- |
| 非法写法（`25:00` / `abc`） | `这些时间点写法无效、已被忽略：25:00（要 0:00 ~ 23:59，形如 02:30）` |
| 相邻间隔 ≥ 480 分钟（含跨零点） | `02:00 → 14:00 间隔 12 小时 0 分，达到/超过平台单轮上限 480 分钟…` |
| 重复时间点 | `时间点重复：02:00。重复项不增加轮转次数…` |
| 只配 1 个点 | `只配了 1 个时间点（03:00）：相邻两次相隔 24 小时…` |

接入三处：

| 位置 | 改动 |
| --- | --- |
| `worker/worker.js:369` | 全局表改用 `analyzeCycleAt`，警告优先于原来那条笼统提示 |
| `worker/worker.js:513` | 账号级 `INSTABOX_CYCLE_AT_N` 同样自检；**且当手写表全部解析失败时不覆盖继承值**（否则会静默变成「不定时轮转」） |
| `tools/cycle-check.mjs` | 新增脚本，配之前先干跑一遍看会不会撞上限（已进回归） |

**不影响运行行为**：合法的表跑起来和上游完全一样，只是多一层报警。

---

## 四、文档性注释（不影响行为）

| 位置 | 改动 |
| --- | --- |
| `worker/worker.js:414`、`:547` | 说明「真实 use 才延长 run、lease 不算」以及为什么每轮要补 exec（全局与账号级各一处） |
| `worker/worker.js:652` 附近 | `touchRun` 上方那段平台规则的详细注释 |
| `worker/wrangler.toml` | 每个变量旁注明作用与坑；`CYCLE_MARGIN_MIN` 旁特别标注它只在 480 档生效 |

---

## 五、非 worker.js 的部分

本仓库在上游之外还加了这些（都跟 `worker.js` 的补丁无关，是配套）：

| 路径 | 说明 |
| --- | --- |
| `tools/deploy-worker.mjs` | 用 CF REST API 直接部署，不需要 wrangler；key 从 `worker/accounts.local.json` 读（gitignore） |
| `skills/instabox-cloud-pc/` | 给 agent 的技能：自动发现本机 `~/.ssh` 里的 instabox 主机并当云电脑用（中英两版） |
| `tools/run_tests.sh` | 在 3 组回归（shell / worker / skill），共 89 项 |
| `tools/cycle-check.mjs` | 时段表干跑校验 |
| `docs/keeper-multi-machine.md` | 多账号保活的完整策略与踩坑（上游没有） |
| `docs/baihu-panel.md`、`docs/panels.md`、`docs/UPSTREAM-README.md` | 面板实测记录与上游存档 |

---

## 怎么同步上游

```bash
git remote add upstream https://github.com/pingmike2/instabox-keepalive.git
git fetch upstream
git diff upstream/main -- worker/worker.js        # 应该只剩本文三处功能改动
```

合并时按这个顺序处理：

1. 先看 `analyzeCycleAt` 是否已存在于上游（若上游也加了自检，改用上游实现，删我们的）
2. `touchRun` 相关三段（函数本身 / 续租后调用 / `/accounts` 暴露）—— 多半要重打
3. `dueByLimit` 里那行 `view.maxRunMinutes >= 480` —— 一定要保住，否则前功尽弃
4. 跑 `sh tools/run_tests.sh`，89 项全过再提交
