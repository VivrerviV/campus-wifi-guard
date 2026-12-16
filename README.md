# Campus WiFi Guard

轻量级 Windows 校园网后台守护工具：实时检测指定 WiFi 的联网状态，在需要网页认证时自动登录。常驻监控只依赖 Python 标准库；认证模块按需启动，认证完成后立即退出，尽量降低后台 CPU 与内存占用。

> [English README](README.en.md)

## 特性

- **低占用常驻监控**：`pythonw.exe` 无窗口运行，在线时只做轻量 HTTP 探测，不启动 Node、不打开浏览器，也不轮询网卡。
- **断线/需重认证检测**：通过可配置的 HTTP 探测点（状态码 + 可选空响应/文本）区分“真正在线”和“被门户劫持/需要登录”。
- **按需自动认证**
  - 深澜 Srun 门户：先用接口快速登录（`srun_bx1` 协议），失败自动降级。
  - 浏览器自动填表：通过 CDP 驱动本机 Edge/Chrome（无头 → 可见窗口），使用隔离的临时配置目录。
  - 图形验证码：自动弹出可见浏览器并填好账号密码，人工输入验证码后继续，监控检测到恢复在线自动继续常驻。
  - `none` 模式：只监控、只回连，不进行任何认证。
- **WiFi 自动回连**：完全未连接且扫描到目标 SSID 时，按冷却时间调用 `netsh wlan connect` 重连；不会在连接着其他网络时强行切换。
- **凭据安全**：账号密码由 Windows DPAPI（当前用户）加密保存在 `credentials.dat`，日志和进程输出不打印密码，浏览器不读取你日常浏览器的保存密码。
- **失败退避**：认证失败按 30 秒起指数退避（上限 15 分钟），避免反复弹出窗口或发起请求。
- **易于安装/卸载**：登录后延迟 30 秒注册计划任务，异常自动重启；卸载保留配置与日志。
- **可配置、可测试**：SSID、探测地址、门户地址/登录路径、浏览器选择器、超时与间隔均可配置；附带 Node 与 Python 自动化测试和本地模拟 Srun 门户的端到端测试。

## 工作方式

```text
┌──────────────────────────────┐
│ monitor_daemon.py (常驻)      │  每 10 秒 HTTP 探测；在线时每 60 秒刷新一次 netsh 信息
│  Python 标准库，pythonw 无窗口 │
└───────────────┬──────────────┘
                │ 判定需要认证（run.lock 互斥）
                ▼
┌──────────────────────────────┐
│ auth_worker.js (按需启动)     │  仅认证期间运行，结束立即退出
│  Node 22+，内置 fetch         │
└───────┬───────────────┬──────┘
        │ 先尝试         │ 回退
        ▼               ▼
  Srun 门户 HTTP API   Edge/Chrome CDP 自动填表（无头 → 可见）
```

关键设计：

1. **探测判定**：在线探测返回 HTTP 204 且空响应（或匹配预期文本）才判定在线；遇到 3xx 跳转、返回网页/登录页时判定为“门户拦截”，需要认证；超时/5xx 等记为错误。
2. **认证互斥**：监控进程和手动触发的认证共用 `run.lock` 文件锁，避免同时认证。
3. **认证阶梯**：`srun` 模式依次尝试 `接口登录 → 无头浏览器填表 → 可见浏览器填表`；`browser` 模式跳过接口直接走浏览器；遇到验证码则打开可见窗口等待人工完成。
4. **登录后复核**：认证模块会再次探测外网，确认真正恢复在线才报告成功。
5. **单实例**：监控用 `monitor.pid` 保证单实例；状态 `monitor_state.json`、日志 `logs/monitor.log` 写入项目目录。

## 资源占用参考

在 Windows 11、Python 3.9 上实测（取决于系统版本、探测频率和网络环境，仅供参考）：

- 常驻 `pythonw.exe` 工作集约 19–20 MB，私有内存约 11 MB，在线时 CPU 增量接近 0%。
- 在线时每 10 秒 1 次 HTTP 探测请求，每 60 秒 1 次 `netsh` 查询。
- Node 与浏览器进程只在需要认证时短暂启动，认证结束即退出；正常在线期间约 0 MB。

## 环境要求

- Windows 10 / 11（依赖 `netsh wlan` 与 Windows DPAPI）
- Python 3.9+（需要 `pythonw.exe`，官方安装包默认自带）
- Node.js 22+（仅在需要认证时使用；依赖内置 `fetch` 与 `WebSocket`）
- Microsoft Edge 或 Google Chrome（仅浏览器认证路径使用；Chromium 内核浏览器也可在配置中指定路径）
- 一个已保存密码/已连接过的目标 WiFi，以及可访问的校园网门户

> 本项目面向 **Windows 桌面会话**。计划任务在用户登录后触发；如果系统停留在登录界面，监控尚未启动。这是 Windows 用户级认证/DPAPI 的设计边界。

## 快速开始

1. 获取项目目录（克隆或下载 ZIP 后解压到任意可写目录，路径尽量不要包含空格以外的特殊符号）。
2. 复制配置文件并填写：

   ```powershell
   Copy-Item config.example.json config.json
   ```

   编辑 `config.json`，至少修改 `network.ssid`、`portal.baseUrl`、`portal.loginPath`（以及必要时 `portal.acId`）。字段说明见 [docs/configuration.md](docs/configuration.md)。

3. 保存登录账号密码（弹窗输入，使用 DPAPI 加密）：

   ```powershell
   .\cmd\set-credentials.cmd
   ```

4. 只读诊断一次，不产生任何登录/回连操作：

   ```powershell
   .\cmd\diagnose.cmd
   ```

   或手动运行 `python monitor_daemon.py --dry-run`。

5. 安装并启动后台监控（注册登录后 30 秒启动的计划任务 `CampusWiFiGuard-Monitor`）：

   ```powershell
   .\cmd\install.cmd
   ```

6. 查看状态与最近日志：

   ```powershell
   .\cmd\status.cmd
   ```

7. 卸载（移除计划任务与监控进程，保留配置/凭据/日志）：

   ```powershell
   .\cmd\uninstall.cmd
   ```

> 如果你是**直接下载源码**运行：请确保 `python.exe` 与 `pythonw.exe` 在 PATH 中，或通过 `scripts\Install.ps1 -PythonExe <路径>` 指定。`cmd\*.cmd` 会自动查找 `python` / `py` 启动器。

## 支持的认证方式

| `portal.type` | 适用场景 | 行为 |
| --- | --- | --- |
| `srun`（默认） | 深澜 Srun 网页门户（`/srun_portal_pc`、`get_challenge`、`srun_portal` 接口） | 先尝试接口快速登录；失败或需要验证码时回退浏览器自动填表 |
| `browser` | 其他 HTML 表单登录页，或 Srun 接口不兼容的门户 | 打开登录页，按 CSS 选择器自动填表并提交；可无头→可见降级 |
| `none` | 只想检测/自动回连，认证由其他工具负责 | 只分类状态为“需要认证”，不发起任何登录 |

若你的学校门户使用不同页面结构，可以修改 `portal.pageMatchPattern` 与 `portal.browser.selectors` 适配；见 [docs/configuration.md](docs/configuration.md)。

## 检测与触发逻辑

- **在线**：任一探测点返回预期状态码与内容（默认小米 204 + 微软 connecttest）。
- **需要认证**：探测被 3xx 重定向、返回 511、或 2xx 但内容不符合预期且像登录页；同时监控会尝试访问门户登录页确认其可达。
- **未连接/离线**：所有探测均失败。若当前没有连接任何 WiFi 且目标 SSID 可见，按冷却时间自动回连；连接着其他 WiFi 时不会强行切网，只记录状态。
- **认证失败退避**：30s → 60s → 120s … 上限 900s；期间仍持续探测，一旦恢复在线立即清零退避并记录恢复日志。
- **人工验证码**：检测到验证码后弹一次可见浏览器（同一退避周期内不重复打扰），等待你输入验证码；随后外网恢复在线即自动继续。

## 安全与隐私

- 仓库不包含任何真实账号、密码、SSID、门户 IP 或日志；`config.json`、`credentials.dat`、`logs/`、`monitor_state.json`、`browser-profile/` 等均被 `.gitignore` 忽略。
- 密码使用 Windows DPAPI `CurrentUser` 作用域加密，只有当前 Windows 用户在本机可解密；换用户、重装系统或复制到其他电脑后需重新运行 `cmd\set-credentials.cmd`。忘记密码时删除 `credentials.dat` 重新设置即可。
- 认证模块使用独立的临时浏览器配置目录，不读取你 Edge/Chrome 的个人资料、书签、历史或已保存密码，认证结束后删除。
- 不修改系统 `Winlogon` 自动登录设置，不收集遥测，不向第三方上传数据；请求只发往你配置的探测点与校园网门户。
- 日志不含密码；请自行注意不要将包含个人 IP、账号的日志公开上传。

## 项目结构

```text
campus-wifi-guard/
├── auth_worker.js              # 按需认证 worker（Node 22+）
├── monitor_daemon.py           # 常驻监控（Python 3.9+ 标准库）
├── config.example.json         # 配置示例（占位值）
├── lib/
│   ├── monitor_core.js         # 纯函数：探测判定、netsh 解析、退避
│   ├── srun.js                 # 深澜 Srun 接口登录与加密
│   └── browser.js              # Chromium CDP 自动填表
├── scripts/
│   ├── Install.ps1             # 注册计划任务并启动
│   ├── Uninstall.ps1           # 移除计划任务与监控进程
│   ├── Set-Credentials.ps1     # WinForms 凭据保存（DPAPI）
│   └── decrypt_secret.ps1      # 临时明文凭据供认证模块读取（仅进程内）
├── cmd/
│   ├── install.cmd
│   ├── uninstall.cmd
│   ├── set-credentials.cmd
│   ├── status.cmd
│   └── diagnose.cmd
├── docs/
│   ├── configuration.md
│   └── troubleshooting.md
├── tests/
│   ├── monitor_core.test.js
│   ├── srun.test.js
│   ├── auth_worker.integration.test.js
│   └── test_monitor_daemon.py
├── .github/workflows/ci.yml
├── LICENSE                     # MIT
└── README.md
```

## 测试

需要 Node.js 22+ 与 Python 3.9+：

```powershell
node tests/monitor_core.test.js
node tests/srun.test.js
node tests/auth_worker.integration.test.js   # Windows：DPAPI + 本地模拟 Srun 门户端到端测试；非 Windows 自动跳过
python tests/test_monitor_daemon.py
```

或直接 `npm test`（`test:py` 默认调用 `python tests/test_monitor_daemon.py`）。测试使用临时目录与随机端口，不读取/写入项目根目录的 `config.json` 或凭据，也不会启动计划任务。

CI 在 GitHub Actions 的 `windows-latest` 与 `ubuntu-latest` 上运行；Linux 仅做核心逻辑与 Python 单元测试，Windows 额外运行 DPAPI 端到端集成测试。

## 搭配使用：网页认证 Wi-Fi 下的远程开机与远程控制

本项目的后台监控是“用户登录桌面后”才启动的计划任务，且不修改 Windows 自动登录设置——这正是它与 [win-wifi-portal-autologin](https://github.com/VivrerviV/win-wifi-portal-autologin) 的衔接点：

1. **外接自动开机硬件**（远程开机插座、开机卡等）给主机上电；
2. [win-wifi-portal-autologin](https://github.com/VivrerviV/win-wifi-portal-autologin) 负责开机段：可选的 Windows 自动登录直达桌面；`auto_login.js` 等待 USB 无线网卡就绪、完全无信号时最多重启一次、连接目标 Wi-Fi 并完成首次门户认证；
3. **本项目**负责驻留段：`CampusWiFiGuard-Monitor` 每 10 秒轻量探测，运行中掉线、会话过期或被门户拦截时自动回连并按需重新认证，在线时近零占用；
4. 网络恢复后，RustDesk / ToDesk / 向日葵 / RDP 等**远程控制程序**即可从外部接入。

组合使用时：开机任务装 `win-wifi-portal-autologin` 的 `install_autostart.cmd`（可选 `enable_autologon.cmd`），常驻监控装本项目的 `cmd\install.cmd`；两个项目各自配置 `config.json` 并各自保存一份 DPAPI 凭据。开机侧项目还**同步提供一键开关**：`switch_on.cmd` / `switch_off.cmd` / `switch_status.cmd` 一次双击即可开启或关闭 Windows 自动登录与 `WiFiPortal-AutoLogin` 开机任务（不删除配置与凭据，也不影响本项目的 `CampusWiFiGuard-Monitor` 任务）。图形验证码仍需人工输入一次。更完整的链路说明与部署步骤见 [portal-wifi-remote-kit](https://github.com/VivrerviV/portal-wifi-remote-kit)。

## 限制与合规提示

- 仅支持 Windows；仅支持网页门户认证，不支持 802.1X 企业认证、客户端证书、必须用学校客户端或小程序的场景。
- 深澜接口实现按常见 `srun_bx1` 协议编写，不同学校版本可能不同；失败会回退浏览器自动填表，必要时改为 `portal.type: "browser"` 并调整选择器。
- 浏览器自动化依赖页面 DOM 选择器；门户改版后可能需要更新配置。
- 认证测试基于本地模拟门户与深澜接口；实际门户行为因校而异，首次部署请先运行 `cmd\diagnose.cmd` 并查看日志。
- 请仅用于你本人有权使用的网络与账号，遵守所在学校/单位的网络使用规定；自动化登录可能受学校政策限制，使用前请自行确认合规性。因使用本工具造成的账号或网络问题由使用者自行承担。

## 许可证

[MIT License](LICENSE)