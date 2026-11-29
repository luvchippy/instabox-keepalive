# 白虎面板（BaiHu）部署记录

**实测时间**：2026-11-29，机器 `m_agq3igqp6ahsogpy6l4deimtka`（ka-test）
**面板版本**：v1.7.0（构建 2026-11-14）
**访问地址**：`https://8052-agq3igqp6ahsogpy6l4deimtka.instabox.tech`
**登录账号**：`admin`（初始密码在容器日志里，见下文）

> 上游：<https://github.com/engigu/baihu-panel>
> 镜像：`ghcr.io/engigu/baihu:latest`（1.13 GB，注意不是 Docker Hub）

---

## 一、为什么白虎比青龙更适合这台机器

| | 青龙 | 白虎 |
|---|---|---|
| 镜像体积 | 766 MB | 1.13 GB |
| **运行内存** | 165 MB | **87 MB** |
| 运行时 | Node.js + 4 个进程 | Go 单二进制 |
| 磁盘占用 | +0.7 GB | +0.3 GB（envs）+ 2.4 MB（data） |

但两者有个**共同的致命问题**，见第四节。

---

## 二、部署步骤（可复现）

### 1. 拉镜像

```bash
sudo docker pull ghcr.io/engigu/baihu:latest
```

`ghcr.io` 匿名可拉，不需要登录。实测 1.13 GB。

### 2. 起容器

**关键点：必须把 `/data/checkin` 挂进容器。** 面板的任务是在容器内执行的，
不挂载的话任务会以 `exit 127: bash: /data/checkin/run.sh: No such file or directory` 失败。

```bash
mkdir -p /data/baihu/{data,envs,configs}

sudo docker run -d --name baihu --restart unless-stopped \
  -p 8052:8052 \
  -v /data/baihu/data:/app/data \
  -v /data/baihu/envs:/app/envs \
  -v /data/baihu/configs:/app/configs \
  -v /data/checkin:/data/checkin \
  -e TZ=Asia/Shanghai \
  -e BH_SERVER_PORT=8052 \
  -e BH_SERVER_HOST=0.0.0.0 \
  -e BH_DB_TYPE=sqlite \
  -e BH_DB_PATH=/app/data/baihu.db \
  -e BAIHU_SECRET_KEY=<32位随机串> \
  ghcr.io/engigu/baihu:latest
```

`BAIHU_SECRET_KEY` 生成：

```bash
openssl rand -hex 16
```

### 3. 取初始密码

容器**只在第一次启动时**创建管理员并打印密码，之后不再显示：

```bash
sudo docker logs baihu 2>&1 | sed -n '/管理员账号创建成功/,/请妥善保管/p'
```

输出形如：

```
[Init] 管理员账号创建成功:
[Init] 用户名: admin
[Init] 密  码: 1LVeyx8aeMyE
[Init] 请妥善保管您的密码，并登录后及时修改。
```

**忘了密码**用容器内的 CLI 重置（交互式）：

```bash
sudo docker exec -it baihu baihu resetpwd
```

### 4. 发布端口

```bash
curl -X POST "https://api.instabox.sh/v1/machines/$MID/ports" \
  -H "Authorization: Bearer $IBK_KEY" \
  -H "Idempotency-Key: p8052-$(date +%s)" \
  -H "Content-Type: application/json" \
  -d '{"port":8052,"name":"baihu-panel","access":"public"}'
```

返回：

```json
{"port":8052,"protocol":"http","url":"https://8052-agq3igqp6ahsogpy6l4deimtka.instabox.tech","access":"public"}
```

### 5. 验证

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://8052-<机器ID>.instabox.tech/
# → 200
```

登录接口（走公网）：

```bash
curl -sS -X POST -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<密码>"}' \
  https://8052-<机器ID>.instabox.tech/api/v1/auth/login
# → {"code":200,"msg":"success","data":{"user":"admin"}}
```

---

## 三、接口速查（实测有效）

面板所有 API 前缀是 `/api/v1`，**登录后靠 `BHToken` cookie**（HttpOnly + Secure）。

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/v1/auth/login` | 登录，`{"username","password"}` |
| GET | `/api/v1/auth/me` | 当前用户 |
| GET | `/api/v1/tasks` | 任务列表（分页 `?page=1&pageSize=10`） |
| POST | `/api/v1/tasks` | 建任务，**必填 `name`**（不是 `task_name`） |
| PUT | `/api/v1/tasks/{id}` | 改任务（`trigger_type` + `schedule`） |
| DELETE | `/api/v1/tasks/{id}` | 删任务 |
| GET | `/healthz` | 健康检查（唯一不需要 cookie 的） |

### 建任务的正确字段

踩过的坑：传 `task_name` 会报 `Key: 'TaskCreateReq.Name' Error:Field validation for 'Name' failed`。

```json
{
  "name": "ibk-checkin",
  "command": "bash /data/checkin/run.sh --force",
  "trigger_type": "cron",
  "schedule": "0 8 * * *",
  "enabled": true
}
```

注意 `trigger_type` + `schedule` 是分开的两个字段，`cron_expression` / `schedule_type` 都不认。

### 用 CLI 操作（比 REST 省事）

```bash
sudo docker exec baihu baihu task list
sudo docker exec baihu baihu task run ibk-checkin
sudo docker exec baihu baihu task status dc5sg8r1c29c7uarg9p0
sudo docker exec baihu baihu task history ibk-checkin
```

`baihu task run` 支持**任务名模糊匹配**，不用记 ID。

---

## 四、好消息：打开面板 URL 会自动唤醒机器

实测（2026-11-29）：

```
08:06:24  机器空闲自睡（autoSuspendedAt 有值）
08:12:53  我 curl 面板 URL
          → 返回完整 HTML，不是 503
08:12:58  runStarted 更新 → 新的 run，机器已被唤醒
```

原因在官方文档「What wakes a machine」那节：

> A request to a public port URL (HTTP) | Yes | The request waits for the resume.

**所以日常使用很简单：直接打开 URL 就行，不用先去控制台点唤醒。**

### 但要区分两种情况

| 怎么睡的 | 打开面板 URL | 说明 |
|---|---|---|
| **空闲自睡**（`autoSuspendedAt` 有值，`desiredState=running`） | ✅ **自动唤醒**，等几秒 | 正常情况 |
| 手动 suspend（`desiredState=suspended`） | ❌ 返回 `Sandbox offline: ... only a sandbox that paused itself for being idle wakes on a visit` | 必须 `instabox resume` |

**所以别手动 suspend 这台机器**，让它自己睡，URL 就能当正常网址用。

> 唤醒耗时：这次是 6 分钟内自睡后又访问，约 5 秒就恢复。
> 长时间（几小时）空闲后的冷唤醒实测可达 130 秒（内存气球回收后要重新 fault-in），
> 浏览器会转圈一会儿，别急着刷新。

## 五、⚠️ 致命限制：面板的 cron 在机器挂起时冻结

这和青龙一样，是平台层面的问题，不是面板的 bug。

**实测证据**（2026-11-27，青龙容器）：

```
机器 idle-suspend → 容器跟内核一起停 → 面板内部定时器不触发
```

**实测证据**（2026-11-29，白虎容器）：

面板起来后机器一直没 idle-suspend（跑了 20+ 分钟仍 running），
说明容器的存在本身也可能让机器「被认为在用」。

所以：

| 你想要的 | 能不能 |
|---|---|
| 用面板的定时任务每天跑签到 | ❌ 机器睡着时不触发 |
| 用面板看执行历史、手动点一下跑 | ✅ 机器醒着就行 |
| 一直能打开面板 URL | ❌ 机器挂起时返回 `503` |

**结论：白虎只能当「可视化的手动控制台 + 结果查看器」，调度必须放在机器外面。**

---

## 五、正确的组合用法

```
外部定时器（cron-job.org / Worker）
    ↓ POST /exec  {"cmd":"docker exec baihu baihu task run ibk-checkin"}
面板容器（醒着的时候才执行）
    ↓
/data/checkin/run.sh  → 签到脚本
    ↓
面板「执行历史」里能看到结果
```

这样：

- **调度**由外部定时器保证（不受挂起影响）
- **执行**通过面板触发，结果落在面板的执行历史里，可视化
- **查看**时先唤醒机器，再打开面板 URL

---

## 六、资源占用（实测）

```
docker stats:  baihu  CPU 0.01%  MEM 87 MiB (1.09%)

磁盘：
  /        4.6G → 5.7G   (+1.1G，主要是镜像层)
  /data    4.1G → 4.7G   (+0.6G)
    /data/baihu/envs   300M   ← mise 运行时（Node/Python 多版本）
    /data/baihu/data   2.4M   ← sqlite + 脚本
    /data/baihu/configs 4K
```

免费机 20 GiB 磁盘，装完还剩 15 GiB，够用。

---

## 七、常用运维

```bash
# 看日志
sudo docker logs -f baihu

# 重启
sudo docker restart baihu

# 升级（数据在 /data/baihu，不丢）
sudo docker rm -f baihu
sudo docker pull ghcr.io/engigu/baihu:latest
# 重新跑上面的 docker run（SECRET_KEY 要一致，否则登录态失效）

# 备份
sudo docker exec baihu baihu backup            # 或用面板「系统设置 → 备份」

# 彻底删除
sudo docker rm -f baihu
sudo docker rmi ghcr.io/engigu/baihu:latest
sudo rm -rf /data/baihu                        # 注意：这会删掉所有任务和日志
```

---

## 八、安全提醒

1. **这个 URL 是公网可达的。** 初始密码必须立刻改。
2. 想要 token 保护：发布端口时用 `"access":"private"`，会返回一个需要 `?_token=` 的私有链接。
3. 面板能执行任意命令（`/execute/command`），等于给了一台机器的 shell。
   `BAIHU_SECRET_KEY` 别泄露，别用弱密码。
4. 想彻底关掉：`sudo docker stop baihu`（端口发布可以先留着，反正 503）。