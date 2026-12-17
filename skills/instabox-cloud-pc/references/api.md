# instabox REST API 速查（保活/开关机用得到的部分）

Base：`https://api.instabox.sh`
认证：`X-API-Key: ibk_...`（也接受 `Authorization: Bearer ibk_...`）
每个 free 账号的 key 只能看到该账号名下的机器（`maxMachines=1`，所以一般就一台）。

## 机器

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/machines` | 该 key 名下所有机器 |
| GET | `/v1/machines/{id}` | 单台：`state` / `maxRunMinutes` / `runStartedAt` / `cooldownUntil` / `autoSuspendAfterSeconds` |
| POST | `/v1/machines/{id}/exec` | `{"cmd":"...","timeout_seconds":120}`；**对 idle-suspend 的机器自带唤醒**，也是唯一能把 run 上限 +120 的"在用"信号 |
| POST | `/v1/machines/{id}/resume` | 手动挂起 / 冷却结束后恢复（需 `Idempotency-Key`） |
| POST | `/v1/machines/{id}/start` | `stopped` 状态才用 |
| POST | `/v1/machines/{id}/suspend` | 主动挂起（手动挂起不产生惩罚冷却，且清零连续运行计数） |
| POST | `/v1/machines/{id}/stop` | 停机 |
| PUT | `/v1/machines/{id}/activity-leases/{name}` | `{"ttlSeconds":900}` 续租；**不算"在用"**，只防空闲暂停 |
| GET | `/v1/machines/{id}/history` | exec 审计：谁在什么时候跑了什么（保活是否真的在跑，看这个最准） |
| GET | `/v1/machines/{id}/ports` | 已发布端口 |
| GET/POST | `/v1/machines/{id}/ssh-tokens` | 列/建 SSH token（用户名即 token） |
| GET | `/v1/me` | 当前 key 的身份 |
| GET | `/v1/orgs` | 所属组织与档位 |
| GET | `/v1/usage` | 配额（`maxMachines` 等） |

## 状态机

```
running ──空闲 30 分钟──▶ suspended（autoSuspendedAt 有值，可被 exec 自动唤醒）
running ──跑满 maxRun──▶ suspended + cooldownUntil（冷却期内所有唤醒路径 409 machine_cooldown）
running ──手动 suspend──▶ suspended（无冷却，可 resume）
stopped ──start──▶ running
```

## 常见错误码

| code | 含义 | 处理 |
| --- | --- | --- |
| `machine_not_running` | 机器没开 | 先 resume/start；idle-suspend 的用 exec 会自动醒 |
| `machine_cooldown` | 冷却中 | 读 `Retry-After`，等 |
| `revoked_key` | API key 已撤销 | 后台重签 |
| `malformed_key` | key 格式不对（必须 `ibk_` + 52 位小写字母/数字 2-7） | 检查是否被截断 |
| `operation_conflict` | 上一个操作还在跑（`retryable: true`） | 退避重试 |

## "在用"到底算什么（决定 run 能否延长）

| 算 | 不算 |
| --- | --- |
| `exec`、文件访问、端口请求、桌面操作、SSH 流量、CPU ≥ 0.25 vCPU | `activity lease`、`wake` |

每轮 run 起步 120 分钟；在剩 5 分钟时平台按最近 30 分钟的"在用"分钟数决定是否 +120（最高 480）。
所以想延长，必须每 30 分钟里至少有 5 分钟是真活动 —— 保活 Worker 每 5 分钟一条 `exec true` 就是干这个。
