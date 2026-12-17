# 桌面与 Android 操作手册

> 合并自旧的 `~/.zcode/skills/instabox-cloud/SKILL.md`（2026-12-09），
> 2026-12-17 去掉了"只认两台"的硬边界——技能现在对全部 instabox 主机通用。
> 具体数值（分辨率、路径）以实测为准，换机器可能不同。

## 通用前提

- 机器名/别名以 `node scripts/instabox.mjs list` 为准，不要写死。
- 家目录在 `/data/home`（持久盘），工作目录 `/data/workspace`。
- 长时间不操作会空闲挂起（30 分钟），但**内存和进程都保留**：桌面、浏览器、
  `nohup` 任务都还在，SSH 一连就自动唤醒。
- 被 `max-run` 冻结的机器 SSH 连不上，先 `node scripts/instabox.mjs wake <别名>`。

## Linux 桌面（X11 / XFCE 类）

桌面是平台托管的 Xvnc `:1`，和 instabox 控制台的 **Computer 页是同一个桌面**，
VNC 监听 `127.0.0.1:5901`。

### 截图与控制：`cloudpc`

机器上通常有 `/data/workspace/bin/cloudpc`（常软链到 `/usr/local/bin/cloudpc`）：

| 命令 | 作用 |
| --- | --- |
| `cloudpc shot` | 截屏 → 打印文件路径（scp 拉回本机后用看图工具看） |
| `cloudpc click X Y` / `move X Y` / `drag X1 Y1 X2 Y2` | 鼠标 |
| `cloudpc scroll up\|down [n]` | 滚轮 |
| `cloudpc type '...'` | 打字 |
| `cloudpc key Return`、`key ctrl+l` | 按键/组合键 |
| `cloudpc wins` / `activate <id>` | 列窗口 / 激活 |
| `cloudpc chrome <url>` | 在桌面里开浏览器（登录态在 `/data/workspace/chrome-profile`，持久） |
| `cloudpc desktop-start` | 桌面或 websockify 异常时重启（幂等） |
| `cloudpc keepalive-start <分钟>` / `keepalive-stop` | 无人值守时维持"在用" |

没有 `cloudpc` 的机器就直接用 `DISPLAY=:1` + `xdotool` / `import` / `scrot` 之类。

### noVNC（浏览器看实时桌面）

```bash
ssh -f -N -L 6080:127.0.0.1:6080 <别名>     # 建隧道
# 浏览器打开 http://127.0.0.1:6080/vnc.html
```

机器侧 websockify 监听 `127.0.0.1:6080`。

## Android（redroid 容器）

Android 跑在 docker 容器里，adb 监听 `127.0.0.1:5555`，设备名通常 `emulator-5554`。

```bash
adb devices
adb exec-out screencap -p > /tmp/a.png          # 截屏（约 700KB，拉回本机看）
adb shell input tap X Y                        # 点击
adb shell input swipe X1 Y1 X2 Y2              # 滑动
adb shell input text 'hello'                  # 输入
adb shell input keyevent KEYCODE_BACK         # 按键
adb install -r app.apk                        # 装应用
scrcpy                                       # 把 Android 镜像到 Linux 桌面窗口
```

常用按键：`KEYCODE_HOME`、`KEYCODE_BACK`、`KEYCODE_APP_SWITCH`、`KEYCODE_ENTER`。
分辨率一般 `720x1280`，以 `adb shell wm size` 为准。

Android 机同时也是完整的 Debian：`instabox-desktop`、`instabox-port` 都能用。

## 从本机拉图回来看

```bash
# 截图 -> 拉回 -> 本地路径
node scripts/instabox.mjs exec instabox-debian-2 -- '/data/workspace/bin/cloudpc shot'
node scripts/instabox.mjs pull instabox-debian-2 /data/workspace/bin/shots/xxx.png ./
# Android
node scripts/instabox.mjs exec instabox-android-1 -- 'adb exec-out screencap -p > /tmp/a.png'
node scripts/instabox.mjs pull instabox-android-1 /tmp/a.png ./
```

然后直接用看图工具读那个 png。

## 客户端远程连接（ZCode / VS Code 类）

- 客户端里「添加远程设备 → SSH」选对应别名即可；它会自动上传 server 到远端并启动。
- 机器挂起/冻结后连接会断：先 `wake`，再重连。
- 远端工作区通常**不支持 computer-use 插件**（官方限制），远程桌面一律走
  `cloudpc` + 截图回传。
- 机器重启/被重建后：`cloudpc install-deps` → `cloudpc desktop-start`。

## 安全边界

- 不要 `chmod`/`chown` `/`、`/etc`、`/etc/ssh`、`/usr`，不要动 `user` 账号——
  会让平台 SSH 通道锁死（每台机器 `~/MACHINE.md` 里有同样的警告）。
- 凭据只在 `~/.ssh/config` 的 `User` 行和 `~/.ssh/hosts/<别名>/api-key.txt`，
  不进代码、不进输出。
- 机器是共享的持久盘，别放隐私数据（用户明确要求的登录态除外）。
