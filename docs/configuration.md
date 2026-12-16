# 配置说明

配置文件为项目根目录下的 `config.json`。首次使用请复制 `config.example.json`：

```powershell
Copy-Item config.example.json config.json
```

`config.json` 与 `credentials.dat` 都已写入 `.gitignore`，不会被提交到 Git。

## 最小配置

```json
{
  "network": { "ssid": "YourCampusWiFi" },
  "portal": {
    "type": "srun",
    "baseUrl": "http://10.0.0.1",
    "loginPath": "/srun_portal_pc?ac_id=1&theme=pro"
  }
}
```

未写的 `probes` 与 `monitor` 字段会使用默认值。

## network

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ssid` | string | 必填 | 需要监控和回连的 WiFi 名称（区分大小写） |

## probes

用于判断“外网是否真的可用”的 HTTP 探测列表，按顺序探测，任一满足预期即视为在线。`expectEmpty: true` 表示响应体为空才算在线；`expectText` 要求去掉首尾空白后文本完全匹配（不区分大小写）。

默认配置：

```json
[
  { "name": "miui-204", "url": "http://connect.rom.miui.com/generate_204", "expectStatus": 204, "expectEmpty": true },
  { "name": "msft-connecttest", "url": "http://www.msftconnecttest.com/connecttest.txt", "expectStatus": 200, "expectText": "Microsoft Connect Test" }
]
```

可以替换成自己学校/网络环境稳定的检测地址，例如 `http://captive.apple.com/hotspot-detect.html`（配合 `expectText: "Success"`）、Google `generate_204` 等。建议至少保留两个独立探测点。

判定规则：

- 达到预期状态码且满足预期内容 → `online`
- HTTP 3xx 跳转、511、2xx 却返回了非预期网页/内容、401/403/404/407 且页面像登录页 → `portal`（需要认证）
- 超时、连接失败、5xx 等 → `error`，所有探测点都失败时记为离线

## portal

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `type` | string | `"srun"` | 认证方式：`"srun"`（深澜接口优先 + 浏览器兜底）、`"browser"`（只用浏览器自动填表）、`"none"`（只监控和回连，不自动认证） |
| `baseUrl` | string | 必填（`none` 除外） | 认证门户的协议 + 主机 + 端口，如 `http://10.0.0.1`，末尾不要带 `/` |
| `fallbackBaseUrls` | string[] | `[]` | 备用门户地址，主地址不可用时依次尝试 |
| `acId` | string | `"1"` | 深澜门户的 `ac_id`；通常可从登录页 URL 或页面脚本里的 `acid` 读取，页面读不到时用此值 |
| `loginPath` | string | Srun: `/srun_portal_pc?ac_id=<acId>&theme=pro`；browser: `/` | 门户登录页路径（包含查询参数） |
| `pageMatchPattern` | string | 见示例 | 判断返回内容是否为认证门户页面的正则表达式（不区分大小写） |

### 如何填写 Srun 门户参数

1. 连接目标 WiFi（未登录状态）。
2. 在浏览器打开任意一个 HTTP 网站，被跳转后的地址通常形如：
   `http://10.0.0.1/srun_portal_pc?ac_id=1&theme=pro`
3. `baseUrl` 填 `http://10.0.0.1`，`loginPath` 填 `/srun_portal_pc?ac_id=1&theme=pro`，`acId` 填 URL 中的 `ac_id`。
4. 不同版本的深澜门户路径/接口可能不同。本项目的 Srun 接口实现按常见 `srun_bx1` 协议实现（`/cgi-bin/get_challenge`、`/cgi-bin/srun_portal`）；如果接口认证失败，会自动退回浏览器填表登录。仍不成功时可把 `type` 改为 `"browser"` 并调整浏览器选择器。

### portal.browser

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `executablePath` | string | 自动查找 | Edge/Chrome 可执行文件路径；留空自动查找 Edge，再查找 Chrome |
| `selectors.username` | string | `#username` | 账号输入框 CSS 选择器 |
| `selectors.password` | string | `#password` | 密码输入框 CSS 选择器 |
| `selectors.submit` | string | `#login-account` | 登录按钮 CSS 选择器 |
| `selectors.captcha` | string | `#captcha` | 图形验证码输入框 CSS 选择器（没有可留空） |
| `selectors.captchaPanel` | string | `.panel-captcha` | 验证码区域容器 CSS 选择器（没有可留空） |
| `successUrlPattern` | string | `srun_portal_success` | 判断登录成功跳转页的正则表达式（匹配当前 URL） |

浏览器使用独立的临时配置目录（`browser-profile/`），不会读取你的日常浏览器配置、历史或已保存密码，认证结束后自动清理。

## monitor

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `checkIntervalSec` | `10` | 外网探测周期（秒），建议 10 |
| `probeTimeoutMs` | `3000` | 单个 HTTP 探测超时（毫秒） |
| `portalProbeTimeoutMs` | `3500` | 探测认证门户页是否可访问的超时（毫秒） |
| `ssidRefreshSec` | `60` | 在线状态下刷新 SSID/IP 的间隔（秒） |
| `reconnectCooldownSec` | `25` | 两次自动回连尝试的最小间隔（秒） |
| `reconnectWaitSec` | `20` | 发起 `netsh wlan connect` 后等待 IPv4 的时间（秒） |
| `authRetryBaseSec` | `30` | 认证失败后的首次退避时间（秒），之后每次翻倍 |
| `authRetryMaxSec` | `900` | 退避上限（秒） |
| `stateHeartbeatSec` | `60` | 无状态变化时刷新 `monitor_state.json` 的间隔（秒） |
| `heartbeatLogMin` | `60` | 在线心跳日志间隔（分钟） |
| `autoReconnect` | `true` | 未连接且扫描到目标信号时是否自动回连 |
| `useBrowserFallback` | `true` | Srun 接口失败时是否允许浏览器自动登录 |
| `showNotifications` | `true` | 需要验证码或认证失败时是否弹窗提示 |
| `openPortalOnFailure` | `true` | 自动认证失败时是否打开门户页面供手动登录 |

## 环境变量（高级/测试用）

| 变量 | 作用 |
| --- | --- |
| `CAMPUS_WIFI_GUARD_DATA_DIR` | 将 `config.json`、`logs/`、`monitor_state.json`、`credentials.dat` 等运行数据放到指定目录（默认是项目根目录） |
| `CAMPUS_WIFI_GUARD_CONFIG` | 单独指定配置文件路径（默认 `<DATA_DIR>/config.json`） |

安装计划任务时不会设置这两个变量，默认读写项目根目录。