# 排查指南

## 先做只读诊断

双击 `cmd\diagnose.cmd`，或运行：

```powershell
python monitor_daemon.py --dry-run
```

它会显示：外网探测结果、无线网卡状态、目标 WiFi 是否已连接、认证门户是否可访问。不会登录、不会回连、不会写状态。

查看运行状态与最近 8 条日志：

```powershell
python monitor_daemon.py --status
```

日志文件：`logs\monitor.log`（超过 1 MB 启动时轮换为 `monitor.log.old`）。

## 常见问题

### 计划任务提示找不到 `config.json`

先复制配置并修改：

```powershell
Copy-Item config.example.json config.json
```

至少填写 `network.ssid`、`portal.baseUrl`、`portal.loginPath`。

### 一直显示“需要认证”但没有自动登录

1. 确认已运行 `cmd\set-credentials.cmd` 保存账号密码。
2. 运行 `cmd\diagnose.cmd`，确认“认证门户：可访问”。
3. 查看 `logs\monitor.log`：
   - `无法访问认证门户`：检查 `portal.baseUrl` / `loginPath`、是否需要连上 WiFi 后才能访问门户。
   - `读取本机加密凭据失败`：重新运行 `cmd\set-credentials.cmd`。凭据由当前 Windows 用户的 DPAPI 加密，换用户或重装系统后需要重新保存。
   - `门户接口认证未成功`：可能是 Srun 版本差异；会自动尝试浏览器方式。若浏览器也不行，把 `portal.type` 改为 `"browser"` 并检查 `portal.browser.selectors`。
   - `需要人工完成认证`：门户要求图形验证码。程序会打开可见的浏览器并填好账号密码，手动输入验证码并点击登录即可；之后监控会自动恢复在线。

### 浏览器自动填表失败

1. 用浏览器手动打开 `portal.baseUrl + loginPath`，确认页面加载正常。
2. 右键检查账号框、密码框、登录按钮的 CSS 选择器，更新 `portal.browser.selectors`。
3. 如果登录成功后跳转的 URL 不含 `srun_portal_success`，调整 `portal.browser.successUrlPattern`；实际上登录后只要外网探测通过也会判定成功。
4. 确认本机安装了 Microsoft Edge 或 Google Chrome；也可以在 `portal.browser.executablePath` 指定其他 Chromium 浏览器路径。

### WiFi 不会自动回连

1. `netsh wlan show profiles` 确认系统已保存目标 WiFi 的配置文件，且名称与 `network.ssid` 完全一致。
2. 部分网卡/驱动不允许命令行发起连接；先手动连接一次并勾选“自动连接”。
3. 当前连接的是其他 WiFi/热点时，程序**不会强行切回**目标 WiFi（设计如此），只有完全未连接且扫描到目标 SSID 时才回连。
4. `autoReconnect` 设为 `true`。

### 刚开机时网络还没好

监控计划任务在用户登录后延迟 30 秒启动；如果网卡启动较慢，会按 `reconnectCooldownSec` 间隔持续重试。需要修改延迟可在 PowerShell 中重新运行：

```powershell
.\scripts\Install.ps1 -DelaySec 45
```

### 想临时停用/卸载

- 停止并移除自启：双击 `cmd\uninstall.cmd`（只移除计划任务和监控进程，保留配置、凭据和日志）。
- 重新安装：双击 `cmd\install.cmd`。
- 查看计划任务：任务计划程序中任务名为 `CampusWiFiGuard-Monitor`。

### 代理 / VPN 环境

默认探测地址走系统普通 HTTP 请求。如果开启了全局 VPN/代理且探测始终显示在线，但网页打不开，请调整 `probes` 或暂时关闭代理后再诊断。

### 门户使用 802.1X / 客户端证书 / 小程序认证

本项目只支持“网页门户认证”场景（深澜 Srun 接口或 HTML 表单），不支持 802.1X 企业认证、客户端证书或必须用学校客户端/小程序的认证方式。

## 手动运行（调试）

```powershell
# 只做一次只读诊断，不写状态、不发认证、不回连
python monitor_daemon.py --dry-run

# 检查 + 需要时自动认证（等同于后台监控的一轮，不常驻）
python monitor_daemon.py --once

# 直接运行认证模块（不弹窗）
node auth_worker.js --no-popup

# 运行测试
node tests/monitor_core.test.js
node tests/srun.test.js
node tests/auth_worker.integration.test.js
python tests/test_monitor_daemon.py
```

如果手动运行后测试失败，请先提交 issue 并附上脱敏后的日志（删除其中的账号、IP 等个人信息）。