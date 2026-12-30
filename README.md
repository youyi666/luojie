# ai-dev-proxy · 络阶网络助手

## Windows x64 安装版 v0.5.2

双击 `LuoJie-Setup-0.5.2-x64.exe` 安装到当前 Windows 账户。已安装 `v0.5.1` 的电脑将在后台自动无感升级至 `v0.5.2`。

v0.5.2 修复测速全部超时时的报错误导与出站状态混淆：保留真实的控制器测速错误（不再把 `HTTP 504 all proxies timeout` 误报为「网络服务没有响应」）；区分「已选中 · 未连通」与「当前出站（已连通）」；明确显示默认过滤的香港节点数量；在首页与线路页直接提示 Clash Verge TUN / `:7897` 外层代理冲突；增强默认加密引导 DNS 冗余（阿里/DNSPod 双 IP DoH），并在一键「复制诊断报告」中加入外层代理冲突、协议分布与加密 DNS 连通状态。

v0.5.1 新增**全自动无感后台升级（`SilentUpdate`）**：启动后 2 分钟及运行期间每 2 小时自动静默检查、验签并无感升级重启（不弹窗、不打断日常使用）。

v0.5.1 新增**全自动无感后台升级（`SilentUpdate`）**：启动后 2 分钟及运行期间每 2 小时自动静默拉取新版、校验 RSA/SHA-256 签名、安全切换覆盖并静默拉起后台服务与托盘（不弹出浏览器窗口）；全机接管（TUN）期间自动暂缓并在空闲后完成更新。

v0.5.0 全面重构普通用户界面体验：默认隐藏 AI 用量、诊断抓包、独立住宅 IP、出口保护、终端/Git 代理与内核维护等开发者功能（保留全部功能，可在设置中随时开启高级模式）；首页新增零订阅引导卡片与一键修复网络入口，线路页简化为「一键测速 + 搜索节点 + 切回自动优选」，手机掉线通知（ntfy）收敛为设置页可选折叠项。

v0.4.5 新增应用内一键在线更新体验：侧边栏、全局更新横幅与「设置 → 常规 → 络阶客户端 · 在线更新」卡片直接提供「检查更新 / 立即安装并重启」，自动完成下载验签 → 安全停止旧进程（保留代理设置与订阅）→ 原子覆盖安装 → 自动重启新版本并实时显示进度与完成结果；同时增强 GitHub 下载的 TLS 1.2 与本地代理回退能力。

v0.4.4 修复部分订阅服务端因旧 `User-Agent` 返回「客户端版本太老」提示节点的问题：升级默认请求标识为 `clash-verge/v2.4.3`，在遇到版本提示或格式不兼容响应时自动依次回退尝试 `mihomo/1.19.36` / `clash.meta` / `ClashMeta` 并记住可用标识；自动识别并拦截客户端兼容性提示节点，给出清晰错误指引；同时优化无可用节点时 `COMPATIBLE` 回退状态显示。

v0.4.3 正式切换至开源仓库 `youyi666/luojie`（MIT 协议），默认自动从公开 Release 下载并校验签名更新（无需安装 `gh`）。包含默认自动优选（排除香港，首选美欧 → 其次日本 → 其他非港地区）、严格 HTTP `204` 校验、15 秒实时出站探活与故障立即切线清连接，以及直连 `ntfy` 手机掉线/切线/恢复通知。

已经在使用源码版或免安装版的电脑，请先核对正在使用的目录。安装版不会接管其他目录的进程，不会自动复制其中的订阅。

## Windows x64 免安装包

新电脑使用原始 ZIP，首次启动见 [免安装版使用说明](docs/PORTABLE.md)。不要复制含订阅、密钥和恢复备份的运行目录。

构建机需要 Git、已登录的 GitHub CLI、官方签名的 x64 Node.js 20+ 与 npm、Windows PowerShell 和 .NET Framework 4.8。安装依赖和获取对应版本的许可证需要联网。提交改动后，在干净工作区运行下面的命令，参数指向本机已有的运行目录。

```powershell
npm run package:win -- "<已有运行目录>"
```

构建器只读取指定目录中校验通过的三份分流数据和 v1.19.35 内核（优先 bin/mihomo.exe，其次 data/backups/mihomo-previous.exe）。其他版本、用户升级凭据和个人配置不会随包分发。构建器从 Git 提交提取程序，以锁文件安装依赖，编译托盘，生成文件清单，再实际解压到含中文和空格的临时路径，在没有系统 Node.js 的 PATH 下验证启动入口、内核配置和随机回环端口的面板。通过后才将 ZIP 和 .sha256 写入 dist。相同文件名已存在时保留原包。

接收方可用 `Get-FileHash -Algorithm SHA256 .\文件名.zip` 与可信渠道取得的校验值比对。解压后运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\launch-client.ps1 -CheckOnly` 只检查运行环境。包内清单用于发现文件缺失或损坏，不能代替发行签名。每次启动会另行验证内核，支持本机已批准的内核升级。

基于独立 **mihomo** 实例的 Windows 本机代理管理工具，为日常网页与 Codex、Claude Code、Gemini 等 AI 客户端提供分流、独立出口、应用接入和诊断。

### Windows x64 内核自动升级

在装有络阶的目录里，用运行络阶的 Windows 账号执行下面的 PowerShell 命令。每台电脑单独启用。仅接入分流代理的电脑可以在不改动系统代理、订阅或手选线路的情况下自动升级。安装时会短暂重连。

```powershell
node scripts/core-update.cjs --check
.\scripts\install-core-update.ps1
node scripts/core-update.cjs
```

任务在当前用户登录时运行，每天 04:15 检查一次，错过后补跑。内核已关闭时保持关闭。遇到全机接管、独立出口保护或非规则模式会暂缓更换。首次从管理员启动的旧内核迁移时可手动执行 `node scripts/core-update.cjs --prompt-stop`，一次性同意 Windows 停止已核对的旧进程。定时任务不申请提权。

在「设置 → 代理内核」查看版本和执行结果。「检查官方更新」按钮只查询版本。卸载定时任务用 `.\scripts\install-core-update.ps1 -Uninstall`。升级前的校验、恢复文件和故障处理见 [Windows 恢复说明](docs/WINDOWS_SECURITY.md#内核升级和回退)。

v0.3.0 新增可恢复的全机代理总开关，详细实施与验收见 [全机代理说明](docs/WHOLE_COMPUTER.md)。

> **2026-12-11 更新：高可用自愈 + 独立 IP 可选 + 全新界面**
>
> - **前置不再单点**：住宅节点的 `dialer-proxy` 默认指向自动生成的 `AI_FRONT_POOL`（`url-test`，`interval: 60` / `tolerance: 100` / `lazy: false`），机场单节点掉线时内核自动换前置，住宅出口 IP 不变；`PROJECT_AUTO` / `PROJECT_US_AUTO` 同样 60 秒测速。仍可手动指定具体节点。
> - **内核保活**：生成配置顶层加入 `tcp-concurrent: true`、`keep-alive-idle: 15`、`keep-alive-interval: 15`，减少半开连接挂死。
> - **一键「刷新链路」**：首页总开关旁新增按钮（`POST /api/network/heal`），不切换开关，串行执行：组测速 → 恢复失效的固定节点 → 清空旧连接 → 立即重验出口。守护检测失败时也会自动触发同一流程。
> - **守护放宽**：默认自动放行（`autoApprove`）；单源超时按通过处理（`allowSingleSource`），只有任一来源**明确返回陌生 IP** 才锁定；故障时切入约 3.5 秒的快检模式，恢复即静默放行。认可出口 IP 改为可选，不再强制固定 IP。手动暂停仍不会被后台自行解除。
> - **看门狗兜底**：连续 ≥3 次全线超时（常见于休眠唤醒后路由错乱）时自动热重启 mihomo 并校验 TUN，90 秒冷却，免去重启电脑。`19100` 上游 15 秒无握手主动断开并开启 keepalive，所有 socket 错误均兜底。
> - **独立 IP 可选**：可通过面板或 `POST /api/residential/disable` 关闭；关闭后 AI 域名改走订阅自动池（`17998` 分流），启动检查中独立出口项降级为提示。
> - **全新界面**：按 Apple HIG 深色壳层设计：桌面左侧导航（概览 / 节点与订阅 / 网络诊断 / 设置），手机底部标签栏；共享样式位于 `ui/shared/`，界面无硬编码颜色与 emoji。详见 [UI 规范](docs/UI_SYSTEM.md)。

新增 [独立客户端沙盒与 OAuth 安全路由](docs/CLIENT_SANDBOX.md)：启动前强制校验保护租约、无扩展与 WebRTC/DNS 保护、`adp browser --fresh / --reset-profile`、`adp open-auth`、子进程语言/时区与遥测退出，以及不读取身份凭据的 `adp claude-check`。Windows 原生登录可能忽略 `BROWSER`，请通过面板粘贴完整授权 URL；所有参数原样传给独立浏览器，不写本软件日志。开启最小化遥测会同时关闭 Claude Code 自动更新等后台请求。

登录流程的统一路线修复见 [统一出口验收](docs/UNIFIED_EXIT_ACCEPTANCE.md)：已补齐 Google 登录、Cloudflare、hCaptcha 与 Auth0 的已观察依赖；需要整段网页流程及新辅助域名使用固定路线时，使用首页标注「整窗独立出口」的浏览器入口。普通浏览器仍按域名分流。网络路径验收不等于账号注册或身份验证通过。

## 一键使用（推荐）

点击桌面的 **「络阶网络助手」**，或在项目目录双击 **`启动络阶.cmd`**，允许 Windows 管理员提示。程序打开独立网页应用窗口，自动检查环境并显示缺项。原有 `启动网络助手.cmd` 与 `打开控制面板.cmd` 也使用同一个入口。

**打开客户端保留当前网络开关状态。** 缺少内核、分流数据、订阅、独立出口资料或管理员权限时，顶部消息条说明缺什么、去哪里配；按钮可直接定位到订阅或独立 IP 表单。配置变更、保护状态变化后会更新检查，也可点击「重新检查」。缺少 Node.js / 依赖导致网页无法打开时，桌面入口直接弹窗说明安装方法。详见 [一键客户端与启动检查](docs/CLIENT_STARTUP.md)。

接管网络时，使用首页的 **「一键开启全机代理 / 一键关闭并恢复原设置」**。也可直接双击 **`关闭并恢复网络.cmd`**。

- 国内、本地网络、Tailscale：直连。
- 普通海外网站：机场线路。
- 已登记的 Claude、OpenAI / ChatGPT / Codex、Gemini 域名：`AI_FRONT_POOL` 自动优选前置 → 受保护的独立 IP；未启用独立 IP 时走订阅自动池。
- 通过虚拟网卡覆盖忽略系统代理的 TCP / UDP 应用；UDP/443 被拒绝以使浏览器回退到 TCP。
- 系统代理、用户应用变量和 Git 同时进入统一分流端口 `17998`，关闭时恢复开启前的原值。

开启失败会自动回退；启用独立 IP 时，出口明确变成陌生 IP 会锁定 AI 请求，不会悄悄换到机场或直连。当前旧实验室内核仍独立监听 `17997`，用于保留管理与原客户端通道；它的 controller 为 `19097`。不要把旧端口误认为转发到 `17998`，也不要在未验收前停用。使用期间打开的应用，关闭代理后需退出重开以重新读取原环境。其它 VPN、显式自设代理及尚未登记的 AI 辅助域名仍需单独核对实际路线。

已用明确忽略 HTTP 代理变量的原生程序验证：Google `204` 经过机场，百度 `200` 直连，OpenAI `401` 经过 AI 保护入口和独立 IP。`401` 证明服务可达，不代表已登录或模型调用成功。两轮开启/关闭验收中，系统代理、用户变量、Git 与开启前逐项一致，接管已撤销。2026-11-14 两端提交前单元测试分别为家里 **223 项**、公司 **219 项**通过；独立窗口、首次配置跳转和 390px 启动检查布局已验证，既有真实内核及浏览器流程验收见对应文档。

最新统一路线验收为 `routingAcceptance: passed`；`availabilityOfEveryHostnamePassed: false`。已知主站与登录/验证码依赖进入固定链路；整窗浏览器访问未登记域名也使用同一入口。`brunhild.challenges.cloudflare.com` 的 IPv6 专用请求仍在固定组内返回 `502`，保留可用性告警且未切回机场。没有执行账号注册、登录或 Persona 提交，不将这些业务流程标为已通过。

「关闭并恢复」恢复的是开启前的设置，**不等于强制清空所有代理**。原先把 `17997` 转到 `17998` 的 Windows 兼容转发已按用户要求撤销；指向 `17997` 的原客户端应到达旧实验室代理本身，无需改端口。

下面的单项接入命令用于高级维护。全机模式启用时，优先使用首页总开关，避免单独改写其恢复快照。

## 本轮优化

- **全机总开关**：验证机场和认可出口后开启 `LuoJie` TUN，并统一管理系统代理、用户应用变量与 Git；关闭时撤销接管并恢复快照。
- **统一入口与专用入口分工**：全机模式的系统代理、全局应用变量和 Git 使用 `17998`，由规则送 AI 请求进入 `19100`；显式启动的独立 AI 浏览器、终端和客户端可以直接使用 `19100`。
- **AI 域名仍经过保护**：在新的 AI 专线模式下，经 `17998` 访问已登记的 Claude、OpenAI、Gemini 域名，会再转入 `19100`。暂停 AI 后，国内网页和普通机场线路继续工作。
- **表单配置独立 IP**：首页填写入口 IP/域名、端口、账号、密码、认可出口 IP 与机场前置，后端统一维护节点、住宅与守护配置。入口地址可以不同于出口 IP，不必手改三处 JSON。
- **短暂故障自动恢复**（2026-12-11 起）：默认自动放行；检测超时只短暂拦截并进入快检，出口恢复即放行，无需人工确认。仅当来源明确返回陌生 IP 时锁定；手动暂停和进程关闭策略仍需手动处理。
- **高可用前置与自愈**：`AI_FRONT_POOL` 自动换前置、内核保活、「刷新链路」一键清理僵尸连接、看门狗热重启内核（见文首更新说明）。
- **登录依赖统一路线**：已观察到的 Google 登录、Cloudflare 验证、hCaptcha 和 Auth0 资源纳入保护；共享服务在其它网站出现时也采用相同路线。
- **首页只保留一个网络总开关**：独立 IP 状态单独显示，客户端快捷入口、AI 单项维护和诊断默认折叠。整窗浏览器入口明确标注覆盖范围。

本机已应用 AI 专线模式，策略为 **30 秒检测 / 10000ms 最高出口 IP 检测耗时 / 5000ms 相邻波动 / 自动恢复开启**。平台探测与出口检测并发，单个平台异常单独显示，不连带暂停其它受保护请求。配置、保护放行、实际客户端请求与真实模型回复分别验证；不能只凭“设置成功”判断 AI 可用。

## 拓扑

```mermaid
flowchart LR
    APP["普通应用 / 系统浏览器"] --> MIX["17998 · 统一代理入口"]
    RAW["忽略代理设置的应用"] --> TUN["LuoJie · TUN"]
    OLD["旧实验室代理 · 17997"] --> MIXLAB["独立出站，不再转发到 17998"]
    MIX --> RULE["同一套分流规则"]
    TUN --> RULE
    RULE -->|"国内 / 本地 / Tailnet"| DIRECT["直连"]
    RULE -->|"普通海外 / GitHub"| AIRPORT["机场线路"]
    RULE -->|"已登记 AI 与登录依赖"| GATE["19100 · AI 保护入口"]
    AI["整窗独立出口浏览器 / 显式 AI 客户端"] --> GATE
    GATE --> PIN["19110 · 固定组监听器"]
    PIN --> FRONT["AI_FRONT_POOL · 自动优选前置池"]
    FRONT --> HOME["独立住宅代理"]
    HOME --> TARGET["AI 平台 / 目标网站"]
    GUARD["出口检测与恢复"] -. "暂停或放行" .-> GATE
```

独立 AI 浏览器直接使用 `19100`，覆盖其 HTTP/HTTPS 请求。普通系统浏览器依赖域名规则，辅助站点可能不在 AI 清单内；需要整段网站访问使用独立出口时，优先使用首页客户端入口。

## 快速开始

需要 Windows、Node.js **20+** 和独立 mihomo 内核。全机与统一路线的现场验收使用 Node.js `v22.17.0`、mihomo `v1.19.20`；早期文档中的 Node.js 24 环境属于旧轮次。代理变量是否被客户端读取取决于实现，TUN 另行覆盖忽略代理设置的程序；IPv6 实际出网仍有限制。

```powershell
cd ai-dev-proxy
npm install
node cli/adp.cjs setup                 # 从 Clash Verge 复制内核与 geo 数据
node cli/adp.cjs sub scan-verge
node cli/adp.cjs sub import-verge      # 可用 --uid=a,b 限定导入
node cli/adp.cjs ready
node cli/adp.cjs ui                    # 正式面板 http://127.0.0.1:19099/
```

也可用 `setup --core=<路径>` 指定内核，另行准备 geo 数据；通过面板、`adp sub add <url>` 或 `adp sub add-file <路径>` 导入订阅。将仓库加入 PATH 后可用 `adp.cmd`，以下简写为 `adp`。

## 日常使用

1. 首页使用「一键开启全机代理 / 一键关闭并恢复原设置」。总开关包括机场检查、出口检测、TUN、系统代理、应用变量和 Git；独立 IP 状态仍单独显示。掉线或卡顿时先点总开关旁的 **「刷新链路」**，无需关开关或重启电脑。
2. （可选）打开「配置或更换独立 IP」，填写服务商资料；认可出口 IPv4 可留空。密码不回显，原入口留空可保留；换入口或账号必须重新填写密码。不需要独立 IP 时可在同一处关闭，AI 改走订阅自动池。
3. 保存独立 IP 后先校验再切换，默认自动放行。日常总开关包含检测；只排查 AI 时，在「单独检测或暂停 AI 专线」中使用「重新检测并连接 AI」。切换失败尝试恢复原设置与配置。
4. 需要完整网页 HTTP/HTTPS 流程统一入口时，展开「应用快捷入口」，选择「Claude / ChatGPT · 整窗独立出口」或「AI 浏览器 · 整窗独立出口」。普通浏览器按已登记域名分流。已有程序与后台需完全退出后重开，旧终端可能保留旧变量。

默认策略自动放行并在故障后自动恢复。**手动点击“暂停 AI 连接”不会被后台自行解除**；任一来源明确返回陌生出口 IP 时立即锁定。仅延长检测周期无法修复不可用的住宅服务或机场链路。

检测超时、502、连接重置视为可用性问题：短暂拦截请求防止泄漏，同时切入约 3.5 秒的快检并自动刷新链路，出口恢复即放行，不进入人工确认。双来源中一个超时、另一个返回正常即按通过处理。旧版“连续两次 / 需人工确认”的严格模式仍可在高级守护页关闭 `autoApprove` 等选项恢复。

守护的耗时阈值只衡量双来源出口 IP 检测，不再把多个平台的探测耗时相加。平台受限或 TLS 错误显示在守护页，不代表出口已变化；仍需分别排查账号或上游。仅在已放行连接变为暂停时提醒，等待确认和暂停期间的错误留在面板记录中，不反复弹窗。

```powershell
adp browser                           # 独立 AI 浏览器与配置目录
adp browser --fresh                    # 新建并切换纯净沙盒，旧目录保留
adp browser --reset-profile            # 关闭沙盒后清理 Cookie/Storage/缓存并重建
adp open-auth 'https://auth.example.com/authorize?state=EXAMPLE&scope=openid+email'
adp claude-check                      # 只读环境、OAuth 配置与本次固定链路诊断
adp run -- codex                       # 仅给新命令及其子进程注入代理
adp run --tool=claude -- claude
adp terminal
adp vscode                            # 独立 VS Code 测试窗口
adp codex-desktop                      # 退出旧窗口后临时桥接启动
adp codex-check                        # 发送最小模型请求并核对本次路由证据
```

注入包括大小写两套 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`、`NO_PROXY`、`NODE_USE_ENV_PROXY=1` 和 Gemini 专属变量；子进程默认移除 `SSLKEYLOGFILE`。Windows 用户变量按不区分大小写去重。

## 端口与模式

| 用途 | 默认端口 | 说明 |
| --- | --- | --- |
| 普通 mixed 入口 | `17998` | 日常分流；AI 专线模式的已登记 AI 域名会再经过保护入口 |
| mihomo controller | `19098` | loopback，Bearer secret 仅留在后端 |
| 正式面板与 API | `19099` | loopback，校验 Host；非 GET API 要求 `X-ADP: 1` |
| AI HTTP/CONNECT 保护入口 | `19100` | Node 面板进程承载，判断租约并断流 |
| 固定组 HTTP 监听器 | `19110` | mihomo 承载，固定 `AI_EXIT_PIN`；自身不执行 Node 租约 |
| 旧实验室代理 | `17997` | 由 project_proxy_lab 内核自行监听（controller `19097`）；原 `17997 → 17998` 兼容转发已撤销 |
| Clash Verge | `7897` | 本项目拒绝监听；普通模式可作为显式上游 |

`residential.scope='ai'` 是新表单默认模式：Claude、OpenAI、Gemini 使用保护链路，GitHub 与普通网站回到普通分流。旧配置未写 `scope` 时仍按原全住宅模式解释，保存新表单才显式迁移；旧 GitHub 住宅覆写一并清理。

通用守护也可单独固定订阅节点。旧全住宅模式仍支持，但不会自动把新安装改成全住宅。住宅前置默认使用 `AI_FRONT_POOL` 自动优选池，`PROJECT_US_AUTO` / `PROJECT_AUTO` 等自动组也可直接使用，仍允许指定具体节点；固定节点失效时「刷新链路」会自动恢复到可用组。固定节点定义不保证其公网来源永久不变，最终住宅节点不回退到机场或直连。

## 配置与规则

源配置位于 `rules/`、`data/settings.json`、`data/subscriptions.json` 和本机观察域名文件。`data/runtime/mihomo.yaml` 每次生成覆盖，不手改。

首页详情和「我的订阅」优先读取服务商的标准额度信息。缺少剩余流量或到期时间时，会识别「剩余流量：647 GB」「套餐到期：2026-12-05」这类节点摘要，并标注来源；只补已提供的字段，已用流量和总量继续保留未知。日期摘要按原日期显示，按上海日历计算剩余天数，不假定精确到期时刻。

普通分流大致顺序：Tailscale → 本地/局域网 → 网站覆写 → AI 工具域名 → 通用代理域名 → 国内规则 → `MATCH`。AI 专线模式会将受保护 AI 域名置于网站覆写之前，并拒绝相关网站的直连覆写，避免用父域名规则绕过保护。

全机模式还在 AI 域名规则之前拒绝 UDP/443，促使支持回退的浏览器使用 TCP。保护清单包含 `accounts.google.com`、`challenges.cloudflare.com`（及子域）、`hcaptcha.com`、`cdn.auth0.com`；不会把整个 Google 或 Cloudflare 父域都改为住宅代理。未知辅助域名应通过整窗入口覆盖。

新住宅表单通过 `POST /api/residential/setup` 提交，`POST /api/residential/disable` 关闭独立 IP；`POST /api/network/heal` 执行一键刷新链路。`GET /api/residential` 返回编辑资料和 `hasPassword`，不会返回密码或 controller secret。普通端口通过 `adp config set mixedPort=17999` 调整，守护策略也可在高级守护页编辑。

## 开发与验证

```powershell
npm test
npm run dev                           # 随机端口，可写，共享真实配置和 controller
npm run preview                       # 随机端口，只读，仍可能发起外网检测
npm run test:ui                       # 需提供 Playwright 与浏览器
npm run screenshots                   # 正式面板全页截图；仅在截图浏览器中脱敏
node test/guard-kernel-check.cjs
node test/residential-kernel-check.cjs
node scripts/inspect-local.cjs          # 只读状态，不打印凭据
node scripts/audit-ai-routes.cjs        # 主机名/路线日志摘要与出口采样
node scripts/check-unified-exit.cjs     # 不操作账号的联网与整窗路线验收
npm run brand:check
```

2026-12-11 高可用与界面升级提交前：`npm test` 共 **249 项**，248 通过、1 跳过、0 失败；`npm run brand:check` 通过；新界面在 1440×900 与 390×844 下无控制台错误、无 404、无横向溢出。

早期 **150 项测试**轮次包含原有 120 项和新增 30 项沙盒/OAuth/环境/只读诊断测试；浏览器流程覆盖总开关、平台异常与出口状态区分、提醒去重、节点摘要额度与日期、表单取消/失败/成功、密码清空、暂停/恢复、新建与重置沙盒、OAuth 输入清空、环境设置、只读拦截与桌面/390/768px 布局。两项真实内核检查均使用隔离目录与本机假上游，验证固定监听器、机场到住宅链式连接、共享登录依赖以及暂停 AI 后无机场回退、普通网页继续工作，不访问外网。

`dev` 不启动第二个看门狗或重复流量累计，但写操作真实生效；不要把它当作配置沙箱。Playwright 由测试环境提供，不在 npm 运行依赖中。`ready` 复用健康内核时也会热加载本次配置；AI 专线模式的启动冒烟验证日常线路，首次 AI 放行仍需单独检查。

## 界面与截图

界面遵循 Apple HIG 现代暗黑壳层规范（桌面左侧导航 / 手机底部标签栏）。本仓库默认不内置含真实订阅或节点数据的历史截图；如需本地采集，可在启动正式面板后运行 `npm run screenshots`（需要外部 Playwright 与浏览器）。

## 文档与目录

| 文档 | 内容 |
| --- | --- |
| [安装、卸载与自动升级](docs/INSTALLER.md) | Windows x64 单文件安装、保留配置卸载与签名更新 |
| [免安装版使用说明](docs/PORTABLE.md) | 离线 ZIP 校验、启动与排查 |
| [架构与拓扑交接](docs/ARCHITECTURE.md) | 控制/数据拓扑、模块、DNS、接口与待改进边界 |
| [全机代理说明](docs/WHOLE_COMPUTER.md) | 一键开启/恢复、TUN、快照和旧端口兼容 |
| [统一出口验收](docs/UNIFIED_EXIT_ACCEPTANCE.md) | 登录依赖、整窗固定路线与边界说明 |
| [AI 出口守护](docs/AI_EXIT_GUARD.md) | 初次确认、自动恢复、暂停和身份变化 |
| [住宅与应用接入](docs/RESIDENTIAL_APPLICATION_ACCESS.md) | 新入口分工与旧模式兼容 |
| [客户端验收](docs/CLIENT_TESTING.md) | CLI、扩展和桌面应用逐项验收 |
| [代理测试与救援边界](docs/SAFE_PROXY_TESTING.md) | 限时测试与救援边界 |
| [UI 规范](docs/UI_SYSTEM.md) | 界面设计、品牌资源与统计说明 |

`cli/` 为命令行，`src/` 为后端，`ui/` 为原生网页，`rules/` 为规则源，`test/` 为测试，`scripts/` 为常驻/打包/维护脚本；`data/` 和 `bin/` 存放本机状态与内核，被 Git 忽略。AI 用量页读取本机 agentsview 或可选的外部快照目录。

## 能力边界

全机模式通过 TUN 覆盖忽略系统代理的应用，并使用 DNS 接管与域名规则分流；UDP/443 被拒绝以促使浏览器回退至 TCP。AI 保护覆盖显式使用 `19100` 的 HTTP/HTTPS，以及命中 AI 规则的请求。本机直接使用 `19110` 可绕过 Node 断流；其它 VPN、自设代理和未登记的辅助域名仍需核对。面板进程退出后 AI 入口失效，独立内核继续运行；关闭网页不影响后台服务。IPv6 配置已加入，现场无可用公网 IPv6，实际 IPv6 出网尚未验收。

出口 IP 一致和低延迟不证明住宅、独享或信誉，也不保证平台账号可用。HTTPS CONNECT 不在本项目解密浏览器 TLS；平台的手机号、身份或其它验证应按其要求完成，本项目不提供绕过验证或“免 KYC”保证。

订阅、住宅密码、controller secret、生成配置及回退快照只保存在本机忽略目录，绝不应提交到 Git 或直接发给他人。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
