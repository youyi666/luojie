# ai-dev-proxy：架构、拓扑与诊断交接

更新：**2026-11-07（Asia/Shanghai）**。当前版本 `0.3.0`。本文对应现役全机总开关、整窗独立出口、登录依赖规则；原 Windows portproxy 将 17997 转到 17998 的兼容转发已撤销，旧实验室代理重新自行监听 17997。日常操作见 [全机代理说明](WHOLE_COMPUTER.md)，最新网络结果见 [统一出口验收](UNIFIED_EXIT_ACCEPTANCE.md)。第 10 节保留的 v0.2.1 截图仅作历史记录。

客户端启动与环境注入新增 [沙盒、OAuth 与诊断模块](CLIENT_SANDBOX.md)。CLI/面板受保护启动入口要求当前 Protected 有效租约，不自动解锁；OAuth URL 使用独立校验器原字节传递，普通诊断继续清理参数。`browser-sandbox.cjs` 管理独立 Profile、保护参数与安全重置；`safe-browser-opener.cjs` 是子进程 `BROWSER` 命令入口，Windows 协议关联使用面板或 `adp open-auth` 明确打开。`clientEnv` 仅影响新子进程，不写入全机恢复清单。`claude-check` 以本次源端口关联门禁隧道与 controller 固定链路，不读取身份凭据。

## 1. 目标、技术与本轮变化

Windows 本机代理管理工具，品牌「络阶 · 网络助手」。Node.js 管理独立 mihomo，提供原生网页面板、命令行、多订阅、AI 独立出口、应用接入、检测、统计和故障恢复。

| 部分 | 实现 |
| --- | --- |
| 后端 | Node.js 20+，CommonJS、原生 HTTP/net/TLS、Windows 子进程调用；npm 运行依赖 `js-yaml` |
| 前端 | 原生 HTML/CSS/JavaScript，首页总开关、独立 IP 状态、折叠的客户端快捷入口 |
| 内核 | `bin/mihomo.exe`，detached 运行，与 Clash Verge 分开管理 |
| 持久化 | 本机 JSON、YAML、文本和日志，无数据库服务；`data/`、`bin/` 被 Git 忽略 |
| 测试 | `node:test`，外部提供的 Playwright，隔离目录中的真实 mihomo 与本机假上游 |
| 外部集成 | 读取多主机 Token/费用聚合快照；独立对话备份和旧中转服务不由本仓实现 |

系统浏览器不再直接指向强制住宅入口；独立 IP 不再需要手动同步三份设置；短暂故障不再一律永久锁定。v0.3.0 增加 TUN、统一应用分流与原设置恢复，细节和实际验证见全机代理说明。

当前分工为：系统代理、全机模式的全局应用变量和 Git 使用 `17998`；忽略代理设置的应用经 `LuoJie` TUN 进入同一规则引擎；已登记 AI 与登录依赖进入 `19100`；整窗独立浏览器和显式 AI 客户端直接使用 `19100`。旧实验室内核已重新自行监听 `17997`；原先把 `17997` 转到 `17998` 的 Windows portproxy 兼容转发已撤销。

## 2. 控制与进程拓扑

实线表示启动、调用或文件读写，虚线表示监督与控制。

```mermaid
flowchart TB
    USER["用户"] --> CLI["adp.cmd / cli/adp.cjs"]
    USER --> UI["ui/ 网页面板"]
    USER --> ENTRY["启动 / 关闭并恢复 / 打开面板 .cmd"]
    ENTRY --> CONTROL["computer-control.ps1 / cjs<br/>提权、识别与复用本项目面板"]
    CONTROL --> DAEMON
    CLI --> DAEMON["daemon.cjs<br/>识别并启动或复用面板"]
    DAEMON --> SERVER["server.cjs · Node 进程<br/>19099 · Web UI 与 API"]
    UI -->|"同源 /api/*"| SERVER
    LOGIN["可选 HKCU 登录项"] --> RESIDENT["resident.cjs · 独立进程"]
    RESIDENT -. "每 30 秒监督面板" .-> DAEMON
    SERVER --> CONFIG["配置生成与校验<br/>ready / config_builder / validate"]
    CLI --> CONFIG
    INPUT["rules/ 与本机 settings / subscriptions / providers"] --> CONFIG
    CONFIG --> YAML["data/runtime/mihomo.yaml"]
    YAML --> CORE["独立 mihomo 进程"]
    SERVER --> CTRL["19098 · controller<br/>Bearer secret"]
    CTRL --> CORE
    SERVER --> WATCH["watchdog.cjs"]
    WATCH -. "健康巡检与内核恢复" .-> CORE
    SERVER --> SETUP["residential.cjs<br/>临时校验、同步配置、应用与回退"]
    SETUP --> CONFIG
    SETUP --> CTRL
    SERVER --> GUARD["ai-guard + guard-proxy<br/>检测、恢复、19100 保护入口"]
    GUARD --> CTRL
    SERVER --> ACCESS["application-proxy / windows-integration / inject<br/>系统代理、用户环境、核验与恢复"]
    SERVER --> COMPUTER["computer.cjs<br/>全机启停事务与恢复快照"]
    COMPUTER --> CONFIG
    COMPUTER --> CTRL
    COMPUTER --> ACCESS
    ACCESS --> WINDOWS["Windows 设置与新启动的应用"]
    SERVER --> OBSERVE["network / traffic / capture / usage<br/>诊断与统计"]
    OBSERVE --> CTRL
    OBSERVE --> STATE["本地状态 / 外部用量快照"]
```

`server.cjs` 在同一个 Node 进程承载 API、保护入口、检测与租约计时器、看门狗和流量轮询。`daemon.cjs` 是进程管理模块，不是另一个常驻进程。mihomo 可独立于面板运行，面板退出后普通网页仍可能工作，AI 入口则关闭。

可选 resident 每 30 秒检查正式面板，只在缺失时拉起；身份、版本或端口不明时不强行接管。内核看门狗默认 120 秒巡检，持续失败受 300 秒冷却约束；用户停止意图 `stopped` 阻止自动拉起。内核恢复不自动继承 AI 放行授权。

管理员启动入口与 resident 的职责不同：`computer-control.cjs` 可以在校验根目录标识、PID 和脚本路径后重载本项目旧版或非管理员面板；不终止其它软件。若复用的普通内核无法创建 TUN，总开关可从管理员面板重新拉起本项目内核并保留选组。

### 2.1 全机事务与恢复

```mermaid
stateDiagram-v2
    [*] --> Off
    Off --> Starting: 管理员检查并保存原值
    Starting --> On: 线路与出口、网卡、应用变量、Git、实际联网均通过
    Starting --> Off: 开启失败且自动还原完成
    Starting --> Recovery: 自动还原未完成
    On --> Off: 关闭并恢复成功
    On --> Recovery: 关闭失败或第三方设置冲突
    Recovery --> Off: 再次恢复且冲突已处理
```

`data/state/computer-session.json` 的阶段为 `off / starting / on / recovery`，记录开启前内核是否运行、全机模式和 Git 原值。`application-proxy.json` 保存系统代理与用户变量的原值、缺失值和待恢复状态。重复开启不覆盖原始快照，并发修改拒绝执行。

开启顺序：准备机场 → 连续核对认可出口 → 启用 TUN → 校验网卡与路由 → 系统/全局应用接入 → Git → `curl --noproxy *` 实际联网。已开启时再次执行启动入口，会重新核对面板重启后可能锁定的 AI 入口。

关闭先持久化关闭意图、禁用 TUN，再用本机 provider 重建关闭配置；恢复不依赖订阅下载或 DNS 预解析。控制器失联时只停止本项目内核以移除接管路由，按原运行状态恢复普通内核。第三方修改过的值保留并记录冲突；不把部分还原显示为全部成功。

「关闭并恢复」不是清空所有代理：恢复原设置，且只回收本轮新启动的内核。开启前已运行的内核可继续运行。原先把 `17997` 转到新内核的 Windows 兼容转发已撤销，不再属于全机事务的恢复内容。旧应用与原始快照的彻底迁移需要另行审计。

## 3. 网络拓扑

### 3.1 新默认：日常分流与 AI 专线

新表单保存 `residential.scope='ai'`。全机模式的系统代理、全局用户代理变量和 Git 统一走 `17998`，按域名分流；由独立启动入口显式注入代理的 AI 客户端、终端和整窗浏览器走 `19100`。旧的单项应用接入模式仍保留，其用户变量可以指向 `19100`，不能与全机模式混写恢复记录。

```mermaid
flowchart LR
    SYSTEM["系统浏览器 / 全局应用变量 / Git"] --> MIX["17998 · mihomo mixed"]
    RAW["忽略代理设置的应用"] --> TUN["LuoJie · TUN"]
    TUN --> RULES
    OLD["旧实验室代理 · 17997"] --> MIXLAB["独立出站，不再转发到 17998"]
    MIX --> RULES["规则分流"]
    RULES -->|"本地 / Tailscale / 国内"| DIRECT["DIRECT"]
    RULES -->|"普通海外 / GitHub"| MAIN["PROJECT_PROXY<br/>普通机场线路池"]
    RULES -->|"已登记 AI / 登录与验证码依赖"| GROUP["对应 AI 工具组"]
    GROUP --> HOP["ADP_AI_GUARDED_ENTRY<br/>本机 HTTP 出站"]
    HOP --> GATE["19100 · Node 保护入口"]
    APPS["整窗独立出口浏览器 / 显式 AI 客户端<br/>直接使用保护入口"] --> GATE
    GATE --> LISTENER["19110 · 固定组监听器"]
    LISTENER --> PIN["AI_EXIT_PIN<br/>住宅节点或 REJECT"]
    PIN --> FRONT["机场前置<br/>PROJECT_US_AUTO 或 PROJECT_AUTO"]
    FRONT --> HOME["住宅 HTTP 代理"]
    HOME --> AI["AI 平台 / 目标网站"]
    MAIN --> WEB["普通目标网站"]
    DIRECT --> LOCAL["国内网络 / 局域网 / Tailnet"]
```

这层本机 HTTP 出站使 **AI 域名经系统浏览器访问时仍经过 Node 保护**，而不只是把工具组直接指向住宅节点。保护入口锁定后，相关 AI 请求失败；普通机场流量与直连不依赖 Node 闸门。

独立 AI 浏览器直接接入 `19100`，其 HTTP/HTTPS 请求不依赖 AI 域名清单。普通浏览器按已知域名分流，未登记的辅助域名可能走普通机场；完整 AI 网站会话优先使用独立浏览器。

已观察依赖 `accounts.google.com`、`challenges.cloudflare.com`（包括子域）、`hcaptcha.com`、`cdn.auth0.com` 已纳入 `AI_CLAUDE`。共享服务在其它网站使用时也走独立出口，但没有将整个 `google.com` 或 `cloudflare.com` 父域强制住宅化。普通浏览器对尚未登记的依赖仍无法仅靠静态清单保证；首页「整窗独立出口」将整个窗口的 HTTP/HTTPS 送入保护入口，并禁用 QUIC。

### 3.2 固定链路与探测

```mermaid
flowchart LR
    APP["AI HTTP / CONNECT 请求"] --> GATE["19100 · 检查放行与租约"]
    GATE -->|"仅放行时转发"| FIXED["19110 · proxy: AI_EXIT_PIN"]
    FIXED --> DIAL["住宅节点的 dialer-proxy"]
    DIAL --> AIRPORT["机场前置节点"]
    AIRPORT --> LANDING["住宅代理入口<br/>IP 或域名"]
    LANDING --> TARGET["目标站点<br/>最终认可出口 IPv4"]
    CHECK["双来源 IP 与所选 AI 端点检测"] -->|"绕过锁定入口，经相同固定组"| FIXED
    CHECK -. "前后核对固定组" .-> FIXED
    CHECK -. "故障暂停 / 同出口恢复" .-> GATE
```

入口地址和最终出口 IP 分开保存，允许不同。住宅节点通过 `PROJECT_US_AUTO` 或 `PROJECT_AUTO` 建立连接；实际网络顺序为“本机 → 机场 → 住宅 → 目标”。前置节点可切换，住宅节点不回退到机场或直连。

`19110` 强制使用固定组，不执行普通 `rules`，并且自身不判断 Node 租约。本机程序若直接连接 `19110`，可绕过 `19100`；loopback 监听不等于本机权限隔离。

### 3.3 旧模式兼容

- 无住宅模式时仍支持传统工具组、普通机场自动组、显式直连及可选 Clash Verge 上游。
- 旧 `residential.enabled=true` 且没有 `scope` 的配置继续按全住宅模式解释：默认组、工具组仅住宅与 REJECT；本地/Tailscale/国内普通规则仍可直连。
- 新表单默认显式迁移为 `scope='ai'`，清除旧 GitHub 强制住宅覆写。保存时同步 `customProxies`、`residential`、`aiGuard`、相关工具设置，不悄悄修改既有运行中应用的环境。
- 本机原工程内核与看门狗已停止，旧 controller `19097` 无监听；`17997` 只保留 Windows TCP 转发到 `127.0.0.1:17998`。新代理失败时不再有独立旧链路可用，不能把兼容端口当作备用机场。
- 该转发只绑定 loopback、由 Windows IP Helper 管理，不是 Node 守护或第二个 mihomo；本轮停止运行中的旧进程不等于所有旧计划任务、服务配置和自动化入口都已迁移。
- `7897` 是可显式选择的外部上游，不是自动失败回退；住宅保护链路没有该回退。

## 4. 端口、DNS 与规则

| 默认端口 | 所属 | 用途 |
| --- | --- | --- |
| `17998` | mihomo | 日常 HTTP/SOCKS mixed；新模式 AI 域名再进入保护链路 |
| `19098` | mihomo | controller，loopback、Bearer secret |
| `19099` | Node | 正式面板 / API，loopback、Host 校验、写入头校验 |
| `19100` | Node | AI HTTP/CONNECT 保护入口、连接追踪与断流 |
| `19110` | mihomo | loopback 固定组监听器，供保护层转发和探测 |
| `17997` | 旧实验室 mihomo | 由 project_proxy_lab 内核自行监听并独立出站；原 Windows portproxy 转到 `17998` 的规则已撤销 |
| `19097` | 旧实验室内核 controller | 独立管理旧 `17997` 链路，不作为新代理健康端口 |
| `7897` | Clash Verge | 本项目拒绝监听；普通池内可选外部上游 |

普通规则优先级为：Tailscale → 本地/局域网 → 网站覆写 → 工具域名 → 通用代理 → 国内规则 → MATCH。AI 专线模式将受保护 AI 域名提前到网站覆写之前，并拒绝其直连覆写，避免父域名规则绕过保护。`19110` 使用固定组，不按这些规则分流。

全机模式启用 `LuoJie`、mixed 协议栈、`auto-route`、`auto-detect-interface`、`strict-route`、UDP/TCP 53 DNS 接管、HTTP/TLS/QUIC 域名识别，并配置 IPv6 接管地址。局域网和 Tailscale 地址在排除路由中保留；规则中继续保护 Tailscale 进程。UDP/443 在工具域名规则之前 REJECT，使支持回退的浏览器改用 TCP，避免 HTTP 住宅节点不能承载 QUIC。配置存在不等于所有 IPv6 目的地均已连通。

| DNS 路径 | 当前实现 |
| --- | --- |
| 订阅节点构建前预解析 | `dns.lookup`，成功结果写入生成配置 `hosts`；最多等待 2.5 秒/域名 |
| 机场节点引导 DNS | 配置的服务商解析器；拒绝名单中的公共 DNS，住宅模式要求 HTTPS/TLS |
| 日常目标网站 DNS | AI 专线模式使用普通 `dns.nameserver`，避免日常域名全部依赖住宅；保留部分 Claude 域名经住宅 DoH 的策略 |
| 全住宅模式目标 DNS | 经住宅节点标记的 DoH |
| 全机模式应用 DNS | TUN 使用 DNS 接管与严格路由；排除地址、应用自设 DoH/代理及其它 VPN 仍需分别验证，不能仅凭 fake-ip 宣称所有 DNS 都经过住宅 |

`brunhild.challenges.cloudflare.com` 的两组加密查询均无 A、有 AAAA 记录，实际固定组连接返回 502。当前只确认路由仍指向固定组且无机场/直连回退；该目的地的 IPv6 可用性未通过，不据此断定所有 IPv6 或平台身份验证的根因。详见统一出口验收中的官方说明与本机证据。

## 5. 守护状态与自动恢复

```mermaid
stateDiagram-v2
    [*] --> Locked: 服务启动 / 配置改变
    Locked --> Protected: 用户确认原出口，至少三次稳定检测
    Protected --> Protected: 单次普通失败，重试但不续租
    Protected --> Recovering: 连续两次普通失败、耗时或波动，或租约过期
    Recovering --> Recovering: 继续检测，失败则重新累计
    Recovering --> Protected: 原认可 IP 连续两次稳定且允许自动恢复
    Protected --> Locked: 手动暂停 / 出口或配置变化 / 固定组异常
    Recovering --> Locked: 手动暂停 / 身份异常
    Locked --> Locked: 后台成功不解除人工暂停
```

图中 Recovering 仍然阻断连接，不能因为正在恢复就显示 AI 可用。`enabled` 仅为配置启用，`active` 为服务监听，`allowed` 才代表当前放行。

- 默认 30 秒检测、出口 IP 检测最高耗时 10000ms、相邻耗时差最高 5000ms。`ms` 是双源 IP 阶段耗时，`durationMs` 为包含并发平台探测的总耗时；不把两批耗时相加判断出口，也不当作 TCP RTT。
- 双来源检测 `api.ipify.org` 与 `checkip.amazonaws.com`，要求 HTTP 200 和相同公网 IPv4；不跟随跳转，不回退直连。检测前后检查固定组。
- 所选 AI 端点的 403/407/429/5xx 或传输失败在 `checks` 与 `platformWarnings` 中单独记录，不作为全局出口身份失败；401/404 等回应不代表账号或模型可用。双源检测失败仍不能续租。
- 租约 `max(intervalSec × 2500, 20000)` 毫秒；默认 75 秒，从双源 IP 实际观测时刻起算。新请求检查租约，另有 1 秒巡检断开已建立连接。
- `failureThreshold=2`：已放行时，单次普通失败只显示重试、不续租；连续失败才暂停，防止一个检测站抖动立即中断全部 AI 连接。IP/固定组变化、双源不一致和旧租约过期不享受此容错。
- 自动恢复只适用于本进程会话内已经人工确认过的相同节点/IP，以及 `action='pause'`。首次启动、IP/组/配置改变、双源不一致、手动暂停、关闭进程策略不自动恢复。已有采样在手动暂停后作废，不能晚到解锁。
- `autoResume=false` 时仍使用三次稳定检测后手动恢复。授权不跨进程重启保存；重启后保持锁定。
- 仅从放行变为暂停时尝试提醒，最多每 5 分钟一次，冷却落盘；已暂停、等待确认和恢复期间的错误变化只记历史。事件 `notify` 控制浏览器通知，避免每次轮询重复弹出。可选结束进程策略仅作用于登记且身份匹配的独立 AI 进程，不自动重启，不保证通知送达或所有子进程退出。

## 6. 独立 IP 配置与应用接入事务

`GET /api/residential` 返回可编辑字段、`hasPassword` 和恢复策略，不返回密码或 controller secret。`POST /api/residential/setup` 提交：

```json
{
  "server": "gateway.example.com",
  "port": 12323,
  "username": "example-account",
  "password": "<仅在本机填写>",
  "expectedIp": "<已核对的公网 IPv4>",
  "dialerProxy": "PROJECT_US_AUTO",
  "scope": "ai",
  "intervalSec": 30,
  "maxLatencyMs": 10000,
  "maxJitterMs": 5000,
  "autoResume": true
}
```

原入口/端口/账号不变时可留空密码保留；换入口或账号需要密码。支持的前置为两种机场自动组，拒绝递归指向主组或固定组。

事务顺序：校验输入 → 构建临时 YAML → 隔离内核校验 → 停止旧保护入口 → 原子替换生成配置并保存设置 → 内核热加载/启动与选组 → 重启锁定的守护。输入和校验失败不碰现役入口；激活失败恢复原磁盘文件、旧内核配置与选组，无法完整恢复则明确报告并保持 AI 断开。

应用住宅配置时阻止其它写 API 交叉修改，保留 GET 和手动暂停。首次或换出口仍需要点击「检测并连接 AI」，配置成功不假装出口已验证。

日常首页总开关通过 `computer.cjs` 编排，不再使用旧的网页接入单项按钮。全机模式下，`application-proxy.cjs` 备份/核验系统代理和用户变量，两者都进入 `17998`，Git 同步进入该分流入口；AI 守护核对是总开关的前置步骤。Windows `CreateEnvironmentBlock` 启动环境核验失败会回滚；第三方修改会保留并报告冲突。已有应用和旧终端需要重开。

非全机的旧单项应用接入仍可按「系统代理 17998、用户变量 19100」使用，且无需先放行 AI 才写入网页接入。全机事务生效时相关系统/User/Git 单项写 API 被拒绝，避免交叉覆盖快照。`GET /api/computer` 返回实际 TUN/事务状态；`POST /api/computer/start` 和 `/stop` 是总开关入口。

## 7. 文件、模块与运行节奏

| 文件 / 模块 | 职责 |
| --- | --- |
| `cli/adp.cjs` | 命令行、订阅、内核、客户端和救援入口 |
| `src/server.cjs` | API、接入编排、配置热加载、正式后台任务与写入互斥 |
| `src/computer.cjs` | 全机启停、管理员检查、TUN/路由核对、系统/应用/Git 事务及恢复 |
| `src/residential.cjs` | 输入计划、脱敏编辑视图、预校验、统一配置和回退 |
| `src/config_builder.cjs` / `validate.cjs` | 普通/AI 专线/全住宅生成，源规则与 DNS，静态和隔离内核校验 |
| `src/ai-guard.cjs` / `guard-proxy.cjs` | 固定出口采样、授权、租约、自动恢复与 HTTP/CONNECT 断流 |
| `src/application-proxy.cjs` / `windows-integration.cjs` / `inject.cjs` | 系统与用户接入、启动环境、备份恢复、Git 和进程注入 |
| `src/ready.cjs` / `mihomo.cjs` / `daemon.cjs` / `resident.cjs` / `watchdog.cjs` | 启动、身份、配置复用热加载、停止意图和监督 |
| `src/network.cjs` / `nodes.cjs` / `net.cjs` | 网站对照、连接证据、选线、CONNECT/TLS 与 controller |
| `src/access.cjs` / `clients.cjs` / `winproc.cjs` | 独立客户端、进程/TCP 证据、Windows 集成 |
| `src/capture.cjs` / `traffic.cjs` / `usage.cjs` | 域名、本机网络流量、外部 Token/费用快照 |
| `src/migration.cjs` / `recovery.cjs` | 旧消费者审计、独立离线救援 |
| `scripts/computer-control.ps1` / `.cjs` | 根目录三种 .cmd 的提权、面板身份识别、调用总开关与打开面板 |
| `scripts/retire-legacy.cjs` | `--restore` 只撤销已记录的 `127.0.0.1:17997` 兼容转发；`--retire` 为旧的一次性退役路径，默认不再执行 |
| `scripts/verify-computer.cjs` / `computer-safety.cjs` | 全机开启/还原验收与独立限时恢复，仅用于维护测试 |
| `scripts/check-unified-exit.cjs` | 账号无关的已知依赖与整窗路线测试，分开记录路由、连接成功和 IPv6 告警 |
| `scripts/inspect-local.cjs` / `audit-ai-routes.cjs` / `check-dependency-upstream.cjs` | 脱敏状态、主机路线及加密 DNS 诊断 |
| `ui/app.js` / `access.js` / `residential.js` / `guard.js` / `usage.js` | 网页各操作流程 |
| `scripts/capture-ui.cjs` | 读取正式面板、浏览器内脱敏、按尺寸截图并生成交接索引；不参与运行时流量转发 |

配置源为 `rules/`、`data/settings.json`、`data/subscriptions.json`、`data/runtime/providers/` 和观察域名。`data/runtime/mihomo.yaml` 是生成物；内核选择可能保存在 `cache.db`。不要只复制源码或修改生成 YAML 就宣称配置已部署。

`data/state/` 保存进程身份、停止意图、守护预警/登记进程、全机事务、应用接入恢复记录、每日流量与离线救援状态。`legacy-retirement.json` 记录旧内核停用和转发结果；`computer-acceptance-result.json` 记录还原证据；`unified-exit-acceptance.json` 分别记录路线、目的地可用性及业务流程未测标记。`data/backups/` 的快照可能含凭据，只保存在本机。Windows portproxy 映射不保存在 Node 配置内。外部 `usageSnapshotDir` 为只读聚合数字，不含对话正文。

订阅额度由 `subscriptions.cjs` 统一整理，`network.overview`、首页详情与订阅卡片共用：优先读取运行时 `subscriptionInfo` 和已保存的 `subscription-userinfo`；缺失的余额或到期日期再从运行时 provider 的节点名称提取，内核不可读时使用本机 YAML 缓存。`quota.sources` 分字段标记 `running`、`saved`、`node-name`，卡片对节点摘要标注来源。`remainingText` 保留摘要的数值和单位；`expiresOn` 保留日期字符串，以上海日历判断到期和剩余天数，不制造精确的到期时间。缺失的总量、已用量仍为 null，冲突或非法摘要保持未知。

| 后台任务 | 默认节奏 |
| --- | --- |
| AI 检测 / 租约巡检 | 30 秒 / 1 秒 |
| 内核看门狗 / 持续失败冷却 | 120 秒 / 300 秒 |
| 面板监督 | 启用 resident 时每 30 秒 |
| 连接流量轮询 / 落盘 | 3 秒 / 60 秒；可能漏掉短连接 |
| 机场自动组检测 | 300 秒 |
| provider 健康检查 / 在线更新 | 600 秒 / 3600 秒；静态导入不在线更新 |
| 关注网站 | 首页打开时补查缺失或超过 10 分钟结果，不是常驻网站监控 |
| 外部用量生成/同步 | 可选任务，默认 240 分钟 |

## 8. 检测口径与验证

| 证据 | 可以说明 | 不能说明 |
| --- | --- | --- |
| controller 回应 | 内核管理面可用 | 外网、AI 放行或账号成功 |
| 全机网卡/路由 + 无代理变量请求 | 本轮 TUN 接管及测试目的地的实际分流 | 所有应用、所有协议或所有目的地均可用 |
| 新模式 `ready` 冒烟 | 日常普通线路可达；复用内核时本次配置已热加载 | 保护入口和真实 AI 对话已通过 |
| 网站排障 / 首页网站详情 | 经 `17998` 按当前规则取得回应；AI 域名会经过保护入口 | 完整浏览器会话、所有辅助域名或账号已可用 |
| 双源 IP 与固定组一致 | 采样时两个检测服务看到相同 IP，组符合配置 | 所有目的站同 IP、住宅/独享/信誉或免验证 |
| 已知依赖的保护首跳和固定第二跳 | 这些主机实际进入同一受保护代理链路 | 账号提交后所有隐藏分支均已执行 |
| 整窗入口与未登记域名实测 | 该浏览器 HTTP/HTTPS 无需逐一登记域名也使用固定入口 | 所有浏览器扩展、其它 VPN、账号或 KYC 均已验收 |
| 固定组内的 502 连接尝试 | 请求未因失败切回普通机场或直连 | 该目标已成功连接；不计为可用性通过 |
| 后台 TCP 使用新入口 | 观测到对应后台的代理连接 | 全部流量与模型真实回复 |
| Codex 固定回复与本次路由证据 | 该次 CLI 的模型回复和代理路径通过 | 其它客户端已分别通过 |

受保护 Codex CLI 证据链为 PID 源端口 → Node 活动隧道中转端口 → mihomo 连接及固定住宅节点；证据缺失时保持未知。普通浏览器经 mixed 再进入保护的多跳证据也需要按层解释，不能只把主组显示当成单次请求证明。

最近一次 `npm test` **150/150**，包括原有全机事务、回退冲突、旧设置幂等、出口与平台区分、租约、登录依赖规则优先级和整窗入口，以及新增 30 项沙盒/OAuth/环境/诊断测试；Playwright 覆盖总开关、配置表单、平台诊断、沙盒生命周期、授权输入清空、环境设置、只读与 390/768px 布局。两项真实 mihomo 检查使用本机假上游，覆盖固定监听器、完整代理链及登录依赖；保护关闭后依赖不回退机场、普通流量仍可用。

现场两轮全机启停的系统代理、用户变量和 Git 原值逐项一致，TUN 撤销。最新账号无关联网验收中，六组原生请求均记录到保护首跳和固定住宅第二跳，浏览器公开页面及未登记 example.com 使用固定组；测试前后双源 IP 与认可出口一致。结果为 `routingAcceptance: passed`、`availabilityOfEveryHostnamePassed: false`、`completeSignupTested: false`。失败的 IPv6 子域仍是可用性告警，不将 502 算作连接成功。证据与复测见 [统一出口验收](UNIFIED_EXIT_ACCEPTANCE.md)。

`adp ui` 是正式服务；`npm run dev` 只隔离 UI 端口/PID/后台任务，共享本机设置和 controller；`npm run preview` 拦截设置写入但允许检测与测速。面板 API 业务失败通常是 HTTP 200 加 `ok:false`，不能只检查 HTTP 状态。

## 9. 尚未改变的边界与后续诊断方向

1. 全机 TUN 已加入，但其它 VPN、显式自设代理、扩展自建隧道及直接使用内部监听器仍需独立评估；普通浏览器对未登记依赖的覆盖有限，应选整窗入口。IPv6 专用目的地仍有未通过项。
2. API、守护与部分 Windows 同步查询共用事件循环，可能影响定时器与断流响应，独立进程化仍是后续选项。
3. 订阅节点的本机预解析与服务商引导 DNS 的优先关系、缓存 TTL、前置自动组对最终链路的选择质量需要继续验证。
4. 总开关已阻止相关单项接入 API 混写，但旧恢复记录、临时桌面桥接、第三方修改与 Windows 兼容转发仍需核对所有权和恢复顺序。
5. 单次轮询和双源检测不能证明每个远端请求的出口；短连接统计、同名节点归属、完整 mixed 多跳证据仍有限制。
6. 核心、规则与 geo 没有完整可信自动升级、配置迁移和回滚发布体系；Playwright 依赖目前由环境提供。
7. HTTPS CONNECT 在本项目不终止浏览器到目标站点的 TLS。平台是否要求手机号/身份由平台决定，不能仅依据延迟、IP 标签或指纹推断 KYC 原因，也不提供绕过验证功能。

供其他 AI 审查时，请给出文件/函数、前置条件、复现证据、影响、最小修改、验证与回退；区分已复现缺陷、架构取舍和可选优化。不要把 `17997` 转发误认成独立救援链路，不自动重启旧内核；变更前准备可回退的测试，不输出凭据或对话正文。

## 10. 前端页面与交接入口

前端为一个 `ui/index.html` 的 hash 路由页面，不同页签按需读取同源 API；品牌预览是独立静态辅助页。共用样式为 `ui/style.css` 与 `ui/shared/`，路由及常规管理在 `ui/app.js`。当前首页支持默认自动优选与全机总开关，独立 IP 状态单独显示，客户端与诊断入口默认折叠。

主要页面与路由：
- `/#/home`：连接状态、默认自动选线与总开关
- `/#/usage`：AI 用量（读取本机 agentsview 或可选的外部快照目录 `usageSnapshotDir`）
- `/#/nodes`：节点选择与筛选测速
- `/#/subs`：订阅导入、启停、刷新与额度
- `/#/health` / `/#/diagnose` / `/#/capture` / `/#/logs`：运行状况、网站排障、连接监听与日志
- `/#/prefs` / `/#/access` / `/#/residential` / `/#/guard` / `/#/settings`：常规、应用接入、独立 IP、出口保护与内核/通知设置

复现截图采集入口为 `npm run screenshots`，依赖外部提供的 Playwright 和浏览器；可用 `PW_DIR` 指定模块目录、`BROWSER_CHANNEL` 更换浏览器、`ADP_CAPTURE_URL` 指向本机 HTTP 面板。
