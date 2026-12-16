# win-wifi-portal-autologin

面向 Windows 的 **WiFi 自动连接 + 认证门户（Captive Portal）自动登录** 工具集。全部逻辑在本机运行，不依赖云端服务；适合校园网、宿舍网、实验室等需要网页认证的无线网络。

> [English overview](README.en.md)

## 解决什么问题

很多 Windows 主机（尤其是台式机外插 USB 无线网卡）在彻底断电后第一次开机时，可能暂时识别不到 WiFi 信号；或者能连上 WiFi，但每次都要手动打开浏览器登录校园网/内网门户。

放在实验室或办公室的电脑、又需要从外面远程控制时，这个问题更具体：一旦意外断电或重启，Wi-Fi 不会自己认证，远程控制软件就连不上——只能专程跑一趟，或者请人帮忙按开机键（还得把 Windows 密码告诉对方，对方也可能看到电脑里的文件）。本项目把“上电之后到恢复在线”的每一步都自动化：人工只需负责上电（外接自动开机硬件或请人点一下开机键），剩下的 Windows 自动登录、连接 Wi-Fi、门户认证全部自动完成；不用时用一键开关即可一键关闭整套自动登录，恢复原状。

本项目把下面这些事情串成一套可配置的自动化流程：

- 登录桌面后检查能否识别到 WiFi 信号；
- 完全识别不到任何 WiFi 信号时，**最多自动重启一次**，避免无限重启；
- 有信号时连接目标 WiFi，检测外网是否已激活；
- 未激活时自动打开认证门户，填写账号密码并登录；
- **一键开关（同步提供）**：`switch_on.cmd` / `switch_off.cmd` 一次双击即可同时开启或关闭 **Windows 开机自动登录** 与 **开机任务 `WiFiPortal-AutoLogin`**；`switch_status.cmd` 查看当前状态。首次开启时保存一份经 DPAPI 加密的 Windows 密码，之后可反复一键切换；关闭不会删除配置、门户凭据和程序文件。
- 提供低占用后台监控，掉线或会话过期时自动回连、重新认证；
- 可选：配置 Windows 自动登录桌面（`AutoAdminLogon` + LSA Secret）；
- 支持一键安装/卸载计划任务，以及 DPAPI 加密保存门户凭据。

## 功能特性

- **一键开关（同步提供）**：`switch_on.cmd` 一键开启 Windows 自动登录和开机任务 `WiFiPortal-AutoLogin`；`switch_off.cmd` 一键关闭两者（不删除配置、凭据与计划任务本身，再次开启即可恢复）；`switch_status.cmd` 只读查看开关状态。
- **开机恢复流程**：`netsh` 扫描 WiFi → 无任何 SSID 时重启一次 → 有信号时连接目标 WiFi → 外网探测 → 门户认证。
- **重启防循环**：通过 `state.json` 记录 boot epoch 与重启标记，重启一次后仍无信号则停止重启并弹窗提示。
- **两种门户适配**：
  - `srun`：深澜（Srun）门户接口 + Edge 浏览器兜底（默认选择器适配常见深澜页面）；
  - `browser`：通用网页表单，自动填写并点击登录；CSS 选择器、成功页 URL 规则均可配置。
- **Edge 独立会话**：通过 Edge DevTools Protocol 使用临时 profile 操作，不读取、不修改你日常 Edge 的配置和密码；登录成功后自动关闭临时窗口并清理 profile。
- **后台监控**：Python 标准库常驻进程（默认每 10 秒探测外网，在线时几乎不占资源），按需调用 Node 认证；认证失败指数退避；使用其他 WiFi 时不强制切回。
- **本机凭据保护**：门户账号密码通过 Windows DPAPI（当前用户）加密为 `credentials.dat`，不写入日志、不进入仓库。
- **计划任务自启**：开机主任务与后台监控任务分别通过 `install_task.ps1` / `install_monitor.ps1` 安装，隐藏窗口运行。
- **可选 Windows 自动登录**：`autologon.ps1` 可在校验 Windows 密码后写入 LSA Secret 并配置 `AutoAdminLogon`，实现开机直达桌面；默认不启用。
- **脱敏模板**：仓库只包含 `config.example.json` 模板，真实配置、凭据、日志、状态文件全部被 `.gitignore` 忽略。

## 工作流程

### 开机单次流程（`auto_login.js`）

1. 登录桌面后等待 `startDelaySec` 秒（默认 5 秒），获取进程锁，清理过期 Edge 临时 profile。
2. 最多等待 `signalWaitSec` 秒，用 `netsh wlan show interfaces` 与 `netsh wlan show networks mode=bssid` 检查无线网卡和可见 SSID。
3. **完全没有识别到任何 WiFi 信号**：
   - 如果这是彻底关机后的首次启动，写入重启标记并执行 `shutdown /r /t 5`；
   - 自动重启后的第二次启动仍无信号：清空重启标记、记录已处理、弹窗提示并停止自动重启；
   - 同一次启动内重复运行不会重复重启。
4. **识别到 WiFi 信号**：尝试连接 `ssid` 指定的网络（若系统没有该网络配置，仅当 `allowOpenProfile=true` 时才自动创建开放网络配置）。
5. 连接成功并拿到 IPv4 后探测外网（MIUI 204 与微软 NCSI 两个端点）。
6. 已在线：记录结果并退出，不启动浏览器。
7. 未在线：访问 `portalBaseUrl + portalLoginPath`，确认是认证门户后：
   - `portalType=srun`：优先 Edge 自动填表登录；失败则调用深澜接口；捕获验证码时提示人工输入；
   - `portalType=browser`：使用配置的 CSS 选择器在 Edge 中自动填表登录。
8. 登录后再次确认外网连通，成功后写入 `state.json` 并自动退出进程。

> 如果能看到其他 WiFi 信号、但看不到目标 `ssid`，不会触发重启（重启只针对“完全无信号”的 USB 网卡冷启动场景），程序会报告连接失败并退出。

### 后台监控（`monitor_daemon.py` + `monitor.js`）

- `monitor_daemon.py` 仅用 Python 标准库，每 `checkIntervalSec` 秒探测一次外网。
- 在线时不调用 `netsh`、不启动浏览器；SSID 每 `ssidRefreshSec` 秒刷新一次。
- 检测到门户拦截或“外网不通但门户可达”时，运行 `monitor.js --auth-once`（优先 `srun` 接口，失败用无窗口 Edge；也可配置为纯浏览器模式）。
- 目标 WiFi 断开且没有连接其他 WiFi 时，扫描到目标信号后自动回连；若当前连接的是其他 WiFi，不强制切回。
- 认证失败按 `authRetryBaseSec` 起步、指数增长，最高 `authRetryMaxSec` 秒；图形验证码场景会打开可见 Edge 并等待人工完成。
- `monitor.js` 也支持独立常驻（`node monitor.js`）和单次诊断（`node monitor.js --dry-run`）。

## 环境要求

- Windows 10 / Windows 11（x64）
- **Node.js 22 或更高版本**（使用内置 `fetch` 与 `WebSocket`；在 Node.js 26 上测试）
- **Python 3.9+**（后台监控 `monitor_daemon.py`；仅使用标准库，无需 pip 安装依赖）
- Microsoft Edge（已安装默认路径即可，也可在 `config.json` 指定 `browserPath`）
- PowerShell 5.1+（Windows 自带；安装计划任务、设置凭据、配置自动登录时使用）

> 不需要 `npm install`，项目没有第三方依赖。运行脚本的 `cmd` 入口默认查找 `C:\Program Files\nodejs\node.exe` 和 PATH 中的 `node.exe` / `python.exe`；如安装在其他位置，请把对应目录加入 PATH。

## 快速开始

### 1. 准备配置

复制 `config.example.json` 为 `config.json`，用文本编辑器按自己的网络修改：

```json
{
  "ssid": "YOUR_WIFI_SSID",
  "portalType": "srun",
  "portalBaseUrl": "http://192.0.2.10",
  "portalFallbackBaseUrls": [],
  "portalLoginPath": "/srun_portal_pc?ac_id=1&theme=pro",
  "portalPagePattern": "CONFIG|srun_portal_pc|srun_portal",
  "allowOpenProfile": false
}
```

`192.0.2.10` 是文档示例地址，请替换成你所在网络实际的认证网关地址。你也可以用环境变量 `WIFI_PORTAL_CONFIG` 指向其他位置的配置文件。

### 2. 保存门户账号密码

双击 `setup_credentials.cmd`，在弹窗里输入账号和密码。凭据由 Windows DPAPI 按当前用户加密保存为 `credentials.dat`，只有同一 Windows 用户能解密。

### 3. 先手动验证一次

- 双击 `run_once.cmd`：立即执行一次开机登录流程（带控制台输出）；
- 双击 `diagnose_network.cmd` 或运行 `python monitor_daemon.py --dry-run`：只检查外网、无线状态与门户可达性，不登录、不回连；
- 也可以运行 `node auto_login.js --dry-run` 查看信号与门户判断结果。

### 4. 安装开机自启与后台监控

- 双击 `install_autostart.cmd`：注册计划任务 `WiFiPortal-AutoLogin`（用户登录后延迟 10 秒，隐藏运行 `auto_login.js`）；
- 双击 `install_monitor.cmd`：注册计划任务 `WiFiPortal-Monitor`（用户登录后延迟 30 秒，用 `pythonw.exe` 隐藏运行 `monitor_daemon.py`）。

需要卸载时分别运行 `uninstall_autostart.cmd` 和 `uninstall_monitor.cmd`。

### 5. （可选）开机自动登录 Windows 桌面

只有当你希望电脑在输入 Windows 密码之前就自动进入桌面、无需人工登录时才需要这一步：

- 双击 `enable_autologon.cmd`，在弹窗中输入**当前 Windows 账户的登录密码**（会先调用 `LogonUser` 校验）；
- 脚本会写入 Winlogon 的 `AutoAdminLogon`、`DefaultUserName`、`DefaultDomainName`，并将密码保存到本机 LSA Secret，同时把 `DevicePasswordLessBuildVersion` 设为 `0` 以兼容经典自动登录；
- 双击 `disable_autologon.cmd` 可清除自动登录配置。

**安全提示**：Windows 自动登录意味着任何能物理接触这台电脑的人都可以直接进入你的桌面。LSA Secret 虽然不会以明文出现在注册表或项目文件中，但仍属于本机可恢复凭据。请仅在个人自用、物理环境可信的电脑上启用；不要在公共或共享电脑上启用。此步骤需要管理员权限，UAC 弹窗需要你确认。

### 6. 一键开关：一次双击开启 / 关闭整套自动登录（同步提供）

如果不想分别操作自动登录和开机任务，可以直接使用项目同步提供的一键开关：

| 文件 | 作用 |
| --- | --- |
| `switch_on.cmd` | **一键开启**：启用 `WiFiPortal-AutoLogin` 开机任务（不存在时自动调用 `install_task.ps1` 安装），并开启 Windows 开机自动登录直达桌面 |
| `switch_off.cmd` | **一键关闭**：禁用 `WiFiPortal-AutoLogin` 开机任务并清除 Windows 自动登录配置；不删除程序、`config.json`、门户凭据 `credentials.dat` 和已保存的密码副本，随时可再次一键开启 |
| `switch_status.cmd` | 只读查看当前状态：已开启 / 已关闭 / 部分开启，以及 Windows 自动登录、开机任务、密码保存状态 |

- 开启或关闭时 Windows 会弹出一次 UAC，点击“是”即可。
- 首次一键开启时会弹窗要求输入**当前 Windows 账户的登录密码**并校验；校验通过后，脚本会把一份仅当前 Windows 用户可解密的 DPAPI 加密副本保存到 `windows_password.dat`，之后再次开启无需重新输入密码（若修改过 Windows 密码，旧副本校验失败时会自动弹窗要求输入新密码并更新）。
- 关闭后不会修改 WiFi 配置文件，也不会删除 `windows_password.dat`；如果不想保留加密副本，可在关闭后手动删除该文件。
- 一键开关的控制范围是 **Windows 开机自动登录 + 开机任务 `WiFiPortal-AutoLogin`**；独立的后台监控任务（`WiFiPortal-Monitor` 或 `CampusWiFiGuard-Monitor`）不受影响，需要时用各自的卸载脚本管理。

## 配置参考（`config.json`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `ssid` | 必填 | 目标 WiFi 名称（区分大小写） |
| `portalType` | `"srun"` | `srun`：深澜接口 + 浏览器兜底；`browser`：通用网页表单（仅浏览器） |
| `portalBaseUrl` | 必填 | 认证门户基础 URL，例如 `http://192.0.2.10` |
| `portalFallbackBaseUrls` | `[]` | 备用门户地址列表 |
| `portalLoginPath` | `srun` 模式默认深澜登录路径；`browser` 默认 `/` | 登录页路径，例如 `/login` |
| `portalPagePattern` | 示例中为深澜匹配规则 | 判断“返回内容是否为认证门户”的正则；留空表示 HTTP 200 且内容非空即视为门户页面 |
| `allowOpenProfile` | `false` | 系统没有目标 WiFi 配置时，是否允许自动创建**开放网络**配置；WPA/WPA2 网络请先手动连接一次保存配置，不要开启 |
| `startDelaySec` | `5` | 开机流程启动后的等待秒数 |
| `signalWaitSec` | `60` | 等待扫描到 WiFi 信号的最长秒数 |
| `postRebootWindowMin` | `20` | 重启标记的有效时间窗（分钟），超时视为陈旧标记 |
| `connectTimeoutSec` | `45` | 连接目标 WiFi 并获取 IPv4 的超时时间 |
| `useBrowser` | `true` | 开机流程是否先使用 Edge 自动填表 |
| `browserVisible` | `true` | 开机流程的 Edge 是否可见（可被 `--headless` 覆盖） |
| `keepBrowserOpen` | `false` | 登录成功后是否保留认证浏览器窗口（默认关闭并清理临时 profile） |
| `browserPath` | `""` | Edge 可执行文件路径；留空自动探测常见安装位置 |
| `browser.selectors.username` | `#username` | 用户名输入框 CSS 选择器 |
| `browser.selectors.password` | `#password` | 密码输入框 CSS 选择器 |
| `browser.selectors.submit` | `#login-account` | 登录按钮 CSS 选择器 |
| `browser.selectors.captchaInput` | `#captcha` | 验证码输入框 CSS 选择器 |
| `browser.selectors.captchaPanel` | `.panel-captcha` | 验证码面板选择器；留空字符串表示只检查输入框 |
| `browser.successUrlPattern` | `srun_portal_success` | 登录成功后 URL 的正则片段（不区分大小写） |
| `monitor.checkIntervalSec` | `10` | 后台监控探测周期（秒，最小 3） |
| `monitor.probeTimeoutMs` | `3000` | 外网探测超时（毫秒） |
| `monitor.portalProbeTimeoutMs` | `3500` | 门户页面探测超时（毫秒） |
| `monitor.ssidRefreshSec` | `60` | 外网在线时刷新无线 SSID 的间隔（秒） |
| `monitor.reconnectCooldownSec` | `25` | 自动回连尝试的最小间隔（秒） |
| `monitor.reconnectWaitSec` | `20` | 单次回连等待秒数 |
| `monitor.authRetryBaseSec` | `30` | 认证失败退避起始秒数 |
| `monitor.authRetryMaxSec` | `900` | 认证失败退避上限秒数 |
| `monitor.stateHeartbeatSec` | `60` | `monitor_state.json` 心跳写入间隔（秒） |
| `monitor.heartbeatLogMin` | `60` | 心跳日志间隔（分钟） |
| `monitor.autoReconnect` | `true` | 目标 WiFi 未连接且扫描到信号时是否自动回连 |
| `monitor.useBrowserFallback` | `true` | `srun` 接口失败后是否用 Edge 兜底；`browser` 模式始终使用浏览器 |

### 适配非深澜门户（`portalType: "browser"`）

1. 把 `portalType` 改为 `"browser"`，`portalLoginPath` 改为实际登录页路径（如 `/login`），`portalPagePattern` 可留空或填写页面特征正则；
2. 在浏览器中打开该门户并按 F12，用元素选择器工具找到用户名输入框、密码输入框、登录按钮的 CSS 选择器；
3. 填入 `browser.selectors`，按需修改 `browser.successUrlPattern` 或留空（仍会通过外网探测判断是否成功）；
4. 若门户登录后不是跳转而是弹窗/异步刷新，当前浏览器适配依靠登录后的 URL 规则或外网探测判定成功，通常可以正常工作。

### 适配深澜门户（`portalType: "srun"`）

默认配置按常见深澜 Srun PC 门户填写：`portalLoginPath` 为 `/srun_portal_pc?ac_id=1&theme=pro`，接口路径 `/cgi-bin/get_challenge`、`/cgi-bin/srun_portal` 等已内置在 `lib/srun.js`。不同学校/版本的深澜页面字段可能有差异：

- 如果页面选择器不同，修改 `browser.selectors`；
- 接口登录需要的 `ac_id` 会从门户页面中自动识别 `acid: ...` 或 `ac_id=...`，识别不到时使用 `1`；
- 如果门户要求验证码，程序无法绕过，会打开可见 Edge 并提示人工输入，或弹窗提醒。

## 目录结构

```text
win-wifi-portal-autologin/
├─ auto_login.js            # 开机单次流程入口
├─ monitor.js               # Node 认证/监控模块（--auth-once 供 Python 调用）
├─ monitor_daemon.py        # Python 标准库后台监控（默认安装为计划任务）
├─ lib/
│  ├─ browser.js            # Edge CDP 自动填表登录（选择器可配置）
│  ├─ srun.js               # 深澜 Srun 接口实现
│  ├─ monitor_core.js       # 外网探测分类、netsh 解析、退避（纯函数）
│  └─ reboot_guard.js       # “冷启动最多重启一次”判定（纯函数）
├─ set_credentials.ps1      # DPAPI 凭据设置窗口（extract_edge_login.js 辅助预填账号）
├─ decrypt_secret.ps1       # 解密 credentials.dat（仅 Node 认证模块调用）
├─ autologon.ps1            # 可选的 Windows 自动登录开关
├─ switch.ps1               # 一键开关核心：同时切换 Windows 自动登录与开机任务（DPAPI 保存密码副本）
├─ switch_on.cmd / switch_off.cmd / switch_status.cmd # 一键开启 / 一键关闭 / 查看状态
├─ install_task.ps1 / uninstall_task.ps1       # 开机任务安装/卸载
├─ install_monitor.ps1 / uninstall_monitor.ps1 # 监控任务安装/卸载
├─ run_hidden.vbs           # 无窗口启动 auto_login.js
├─ *.cmd                    # 双击入口
├─ config.example.json      # 配置模板
└─ tests/                   # Node / Python 离线测试
```

运行后会生成以下**本地文件**（均已被 `.gitignore` 忽略，提交前请确认不要纳入版本管理）：

- `config.json`：真实配置（可能含内网地址）；
- `credentials.dat`：DPAPI 加密的门户凭据；
- `state.json`、`monitor_state.json`、`monitor.pid`、`run.lock`；
- `logs/auto_login.log`、`logs/monitor.log`、`logs/autologon_result.json` 等；
- `windows_password.dat`（使用一键开关后生成的 DPAPI 加密密码副本）、`last_result.json`、`switch.log`；
- `browser-profile/`：Edge 临时 profile 目录（通常会自动清理）。

## 测试

```powershell
# Node.js 离线测试（13 项解析/分类测试 + 6 项重启守卫/配置测试；集成测试默认跳过）
node --test tests

# Python 离线测试（不访问真实网络，使用临时配置与假门户/假 worker）
python tests/test_monitor_daemon.py
```

需要在本机已配置好 `config.json` 与凭据的前提下运行原有集成测试时：

```powershell
$env:RUN_INTEGRATION = '1'
node tests/monitor_flow.test.js
```

## 常见问题

**Q：第一次开机 WiFi 信号完全没识别到，程序重启了一次；第二次还是没信号怎么办？**
A：程序只自动重启一次，之后会停止并提示。检查 USB 无线网卡接触、驱动、主板 USB 供电或 BIOS 设置；也可以进入系统后运行 `diagnose_network.cmd` 查看 `netsh` 输出。

**Q：能搜到其他 WiFi，但搜不到我的 WiFi，会重启吗？**
A：不会。只要 `netsh wlan show networks` 能列出任意 SSID，就视为网卡已经工作，不走“无信号重启”分支。程序会尝试连接目标 SSID，失败后退出并记录日志。

**Q：为什么已经连上 WiFi 却没有自动登录？**
A：先用 `python monitor_daemon.py --dry-run` 或 `node monitor.js --dry-run` 看外网探测与门户判断；再检查 `portalBaseUrl`/`portalLoginPath` 是否能从本机打开，`portalPagePattern` 是否匹配门户页面，以及 `browser.selectors` 是否与页面一致。

**Q：需要图形验证码怎么办？**
A：自动化流程无法识别验证码。`srun` 模式检测到验证码或浏览器页面出现验证码时，会保留可见 Edge 窗口并填好账号密码，等待人工输入；后台监控会给予较长重试间隔。

**Q：后台监控会不会在我用其他 WiFi/热点时抢回目标 WiFi？**
A：不会。当前连接的是其他 WiFi 时，监控只记录为 `other_network`，不会主动切换到目标网络。只有目标 WiFi 未连接且未连接其他网络、并扫描到目标信号时才会回连。

**Q：安装计划任务失败怎么办？**
A：`install_task.ps1` 在无法注册计划任务时会退回当前用户“启动”文件夹快捷方式；`install_monitor.ps1` 需要能创建计划任务，建议在管理员 PowerShell 中运行，或检查系统是否禁用了 Task Scheduler。

**Q：如何彻底关闭所有自动化？**
A：双击 `switch_off.cmd` 可一键关闭 Windows 自动登录与开机任务 `WiFiPortal-AutoLogin`；后台监控任务再运行 `uninstall_monitor.cmd`（以及若另行安装过的 `uninstall_autostart.cmd`）。程序、配置与日志会保留，可手动删除目录。

## 安全与隐私

- 门户凭据仅保存在本机：`credentials.dat` 使用 Windows DPAPI（`CurrentUser`）加密，只有加密时的 Windows 用户可解密；
- 一键开关的 `windows_password.dat` 同样是 Windows DPAPI（`CurrentUser`）加密副本，仅供当前 Windows 用户在本机再次一键开启自动登录使用；删除后下次开启会重新弹窗要求输入密码；
- 日志不记录密码、Cookie、access_token 等敏感内容；
- Edge 自动登录使用独立临时 profile，不读取你日常浏览器配置与保存的密码；`extract_edge_login.js` 只读取目标门户主机已保存的**用户名**用于预填，不读取浏览器密码；
- 程序会访问 MIUI 204 与微软 NCSI 探测端点判断外网连通性，并访问你配置的认证门户；不连接任何第三方统计或云服务；
- 仓库中的 `config.example.json` 使用占位地址 `192.0.2.10`，不包含任何真实学校、单位或内网信息；
- 请勿把真实 `config.json`、`credentials.dat`、日志或 `logs/` 目录提交到公开仓库（`.gitignore` 已默认忽略）。

## 已知限制

- 仅支持 Windows；依赖 `netsh`、PowerShell 与 Microsoft Edge；
- 界面和日志文案为中文；
- 有线网络、企业 802.1X（WPA-Enterprise）登录、代理认证、Portal 的 JavaScript 加密挑战等不在范围内；
- 宽度/分辨率极高的表单、iframe 内登录表单或需要多步短信验证的门户需要自行调整或手动登录；
- 自动登录 Windows 桌面需要管理员权限，并且不适用于已加入域且受组策略限制的账户；
- 外网探测端点固定为 MIUI 204 与微软 NCSI；若所在网络拦截这两个地址，可能误判为离线，需要自行修改 `lib/monitor_core.js`、`monitor_daemon.py` 与 `auto_login.js` 中的探测地址（并保持探测名与预期响应一致）。

## 搭配使用：网页认证 Wi-Fi 下的远程开机与远程控制

本项目负责“开机段”，使主机在无人值守时自动进入桌面、连上 Wi-Fi 并完成首次门户认证；开机之后的长期守护可交给 [campus-wifi-guard](https://github.com/VivrerviV/campus-wifi-guard)：

1. **外接自动开机硬件**（远程开机插座、开机卡等）给主机上电；
2. **本项目**：`enable_autologon.cmd`（可选）配置 Windows 自动登录直达桌面；`install_autostart.cmd` 注册的开机任务 `WiFiPortal-AutoLogin` 处理彻底关机后的冷启动——等待 USB 无线网卡就绪、完全无信号时最多重启一次、连接目标 Wi-Fi 并完成首次门户认证；
3. [campus-wifi-guard](https://github.com/VivrerviV/campus-wifi-guard) 负责驻留段：每 10 秒轻量探测，运行中掉线、会话过期或被门户拦截时自动回连并按需重新认证，在线时近零占用（组合使用时可不安装本项目的 `install_monitor.cmd`）；
4. 网络恢复后，RustDesk / ToDesk / 向日葵 / RDP 等远程控制程序即可从外部接入。

两个项目各自配置 `config.json` 并各自保存一份 DPAPI 凭据；图形验证码仍需人工输入一次。更完整的链路说明与部署步骤见 [portal-wifi-remote-kit](https://github.com/VivrerviV/portal-wifi-remote-kit)。

## 许可证

[MIT](LICENSE) © 2026 VivrerviV