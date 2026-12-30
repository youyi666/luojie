# 独立客户端沙盒、OAuth 路由与只读诊断

适用版本：v0.3.0，2026-11-07（Asia/Shanghai）。

## 启动门禁与网络路径

`adp browser`、`adp run`、`adp terminal`、`adp vscode` 和面板的浏览器/终端入口必须先启用出口保护，并从 `19100 /__adp_guard` 取得 `phase=protected`、`allowed=true`、`active=true`、`enabled=true`、未过期的数值租约。返回的节点、认可出口、入口与固定监听端口必须和当前配置一致。Locked、Recovering、守护不可达、租约过期均拒绝启动，不自动恢复或降级使用 `17998`。

启动前和准备结束后分别检查；运行期间继续由原有保护入口执行租约与断流。网络拓扑保持 `17998` 分流 → `19100` 保护 → `19110` 固定监听 → `AI_EXIT_PIN` → 机场前置 → 住宅出口。独立客户端直接进入 `19100`。

独立 Chromium 的参数包含独立 `--user-data-dir`、显式 `--proxy-server`，以及：

```text
--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1
--disable-quic
--disable-extensions
--force-webrtc-ip-handling-policy=disable_non_proxied_udp
--enforce-webrtc-ip-permission-check
--no-first-run
--no-default-browser-check
```

目标域名通过 HTTP 代理/CONNECT 交给上游解析；禁止浏览器本地目标解析和非代理 UDP。受保护浏览器不再放行局域网和 Tailnet 代理例外，仅保留 localhost、127.0.0.1、::1 以支持本机 OAuth 回调。普通分流、全机模式原有本地/Tailnet 规则保持原有职责。

同 Profile 的旧 Chromium 进程可能忽略新参数。启动器检查其主进程参数，缺少保护参数时拒绝复用；应关闭旧沙盒及后台进程，或新建沙盒。面板展示的是启动配置和当前门禁，不把配置当作浏览器行为实测。这是独立浏览器配置与网络约束，不是操作系统文件权限隔离。

## Profile 生命周期

```powershell
adp browser                       # 使用当前独立沙盒
adp browser --fresh                # 新建 UUID 沙盒并选为当前沙盒，保留旧目录
adp browser --reset-profile        # 关闭当前沙盒后，清除并重建它
adp browser --browser=chrome --fresh
```

两种生命周期选项不能同时使用。目录仅位于 `data/browser-profiles/`，按浏览器和入口端口分组。`*.current.json` 只保存当前目录名，供后续浏览器及 OAuth 打开器复用；`adp-owner.json` 只保存项目所有权，不保存 URL。

重置必须通过所有权、路径、真实目录、运行进程及生命周期互斥检查；拒绝目录 junction/symlink、越界路径和仍被使用的 Profile。历史目录没有所有权标记时使用 `--fresh`；普通打开成功后，本项目目录会获得标记。面板重置按钮会说明清理范围并要求确认，取消不发送请求。新建/重置都不操作日常浏览器 Profile。

生命周期同时使用进程内互斥及独占 `.lock` 文件，避免面板、CLI 与 OAuth 打开器并发重置/切换。同一进程内正常成功或失败均释放锁；异常崩溃遗留锁时拒绝继续操作，需确认没有其他沙盒操作后清理对应 `.lock` 文件，不自动猜测并删除它。

## OAuth 安全打开器

新子进程 `BROWSER` 为带引号的 Node 命令，调用 `scripts/safe-browser-opener.cjs`。打开器只接受单个公共 HTTPS 授权 URL，通过门禁后使用同一浏览器启动器，拒绝文件协议、明文 HTTP、凭据 URL、控制字符及非标准端口。

OAuth 使用独立的 `authUrl` 校验路径，**返回原字符串**，不调用普通网站诊断的 `siteUrl` 清理器，不重建 `URLSearchParams`。重复参数、百分号编码、空值、`+`、`state`、PKCE、`redirect_uri`、`scope`、fragment 都原样作为一个参数，通过 `spawn(..., { shell:false })` 传给 Chromium。结果、错误、沙盒清单和本软件日志不记录授权 URL，启动错误不会回显 argv。后台环境漂移日志也只记录进程名称、PID 和时间，不写命令行或原始异常；代理变量漂移仅报告字段状态，不持久化原值。普通网站诊断仍清除 query/fragment。

`BROWSER` 不是 Windows 全局协议关联的接管。仅对按命令解释该变量的工具生效；使用 Windows `start`、系统协议关联、原生浏览器 API 或仅接受单一可执行文件路径的工具可能忽略它。可用：

```powershell
adp open-auth 'https://auth.example.com/authorize?state=EXAMPLE&code_challenge=EXAMPLE&scope=openid+email'
```

实际授权链接请优先粘贴到面板「安全打开 OAuth 授权页」的隐藏输入框；提交后立即清空，不写 localStorage。命令参数可能进入外部终端的历史记录，浏览器也可能保存访问历史，因此不要把真实链接写进脚本、工单或 shell 历史。这里不更改系统默认浏览器关联，不读取 CLI 身份凭据。

本机只读检查发现 Claude 启动器转发到 Claude Desktop 内置原生程序（目录 2.1.308），Codex 启动器为 npm 包 0.165.0；未执行其登录流程。作为实现依据，[Codex 登录源码](https://github.com/openai/codex/blob/main/codex-rs/login/src/server.rs) 使用 `webbrowser::open`，[该库 Windows 实现](https://github.com/amodm/webbrowser-rs/blob/master/src/windows.rs) 从系统协议关联寻找浏览器。该上游源码会演进，不代表对本机二进制行为完成端到端验证；手动入口是明确送入保护沙盒的路径。

## 子进程语言、时区与遥测

`data/settings.json` 可选字段（面板也可编辑）：

```json
{
  "clientEnv": {
    "timezone": "",
    "lang": "en_US.UTF-8",
    "disableTelemetry": false
  }
}
```

CLI 可用 `adp config set 'clientEnv={"timezone":"America/New_York","lang":"en_US.UTF-8","disableTelemetry":true}'`。部分字段保存时保留其他字段；时区用 IANA 名称，语言支持 `en_US`、`en_US.UTF-8`、`en-US`。时区非空注入 `TZ`，语言非空注入 `LANG`/`LC_ALL`，浏览器将 POSIX 格式规范化为 BCP-47，同时设置 `--lang=en-US`、`--accept-lang=en-US,en`，并在进程启动前向 `Default/Preferences` 写入 `intl.accept_languages="en-US,en"`。首次打开、新建及重置都会初始化该首选项，已有文件合并保留其它字段；运行中的兼容浏览器不会被外部改写首选项。旧进程缺少新的语言参数时拒绝复用，应完全退出或使用 `--fresh`。空语言保留系统默认，`C` / `POSIX` 不传给 Chromium；CLI 的 `LANG` 仍原样保留 `en_US.UTF-8`。不通过此配置伪造浏览器时区或语言指纹。

开启遥测退出后注入：

```text
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
DISABLE_TELEMETRY=1
DO_NOT_TRACK=1
```

依据 [Claude Code 官方环境变量文档](https://code.claude.com/docs/en/env-vars)，这会同时关闭自动更新、遥测、错误上报等非必要后台请求；也可能影响依赖远程特性开关的功能。不是所有第三方软件都会识别这些变量。关闭本软件开关时不额外注入，也不撤销用户原本设置的退出变量。

上述变量及 `BROWSER` 只注入新子进程和独立 VS Code 配置，不写 User 环境、不加入系统/Git/全机快照。`application-proxy` 与旧 `user-env` 路径显式排除这些客户端变量，`computer.cjs` 未修改。已有窗口需重新启动才能读取新环境。

## 共享依赖与 IPv6 探针

`rules/ai-tools.json` 将 `sentry.io`、`statsig.com`、`statsigapi.net`、`segment.io`、`honeycomb.io`、`intercom.io`、`stripe.com` 纳入 `AI_CLAUDE`。AI 专线模式下，该组与其他受保护 AI 组使用同一个 `ADP_AI_GUARDED_ENTRY`，共享域名规则优先于网站覆写，禁止改为直连。共享服务在非 AI 网站使用时也会采用此路线。

`scripts/check-unified-exit.cjs` 仅在已知 Cloudflare 探针有双来源加密 DNS 证据（无 A、有 AAAA），且实际连接尝试仍在固定组、未回退时，归类为 `ipv6ProbeExpectedReject`。报告另列 `coreBusinessAvailabilityPassed`，同时保留 `availabilityOfEveryHostnamePassed=false`，不把 IPv6 探针失败算作核心端点失败或伪装为连接成功。域名清单本身不足以豁免错误。

## 只读 Claude 诊断与接口

```powershell
adp claude-check
```

仅读取本项目状态和 controller GET 接口，向 `api.anthropic.com/v1/models`、`claude.ai/login` 发起不带凭据的公共 GET；不跟随登录跳转、不运行 Claude、不读取 `.claude`/`.codex` 身份文件、不调用模型、不自动启停或解锁。首次无配置时也不生成 secret 或设置文件。退出码 0 表示端点与路由证据齐全，2 表示未全部确认。

报告区分预期子进程注入与当前诊断进程的环境匹配情况，不导出完整环境。实际路线使用**本次探测的源端口** → 保护入口活动隧道的中转端口 → controller 同域名/端口连接 → `AI_EXIT_PIN` 与目标节点关联；单独的历史连接、仅配置正确或仅 HTTP 成功都不算路由证据。诊断前后检查固定组选项，期间租约失效则不通过。

401/403 表示收到远端响应，不表示账号、授权回调或模型可用。此次本机只读诊断观察到 Anthropic API 401、Claude 页面 403，两者均取得 `19100 → 19110 → AI_EXIT_PIN` 的本次关联证据。

| 接口 | 内容 |
| --- | --- |
| `GET /api/access/status` | `sandbox` 门禁、配置保护、OAuth 与客户端环境状态 |
| `POST /api/access/browser` | 可选 `fresh:true` 或 `resetProfile:true` |
| `POST /api/access/open-auth` | body `{url, browser?}`，URL 不作响应或持久化 |
| `POST /api/access/client-env` | 保存 `{timezone, lang, disableTelemetry}`，下次启动生效 |
| `POST /api/access/claude-check` | 发起上述只读联网诊断 |

写入口沿用 Host、`X-ADP:1`、全机事务忙碌与只读预览约束。诊断 API 使用 POST 触发受限公共探测，未提供任意目标 URL。

## 验证与加载

- `npm test`：150/150，通过原有 120 项及新增 30 项。新增覆盖门禁与 CLI、OAuth 原字节与错误脱敏、环境和快照边界、只读首次加载、Profile 新建/重置/占用/目录链接/旧进程、共享依赖规则和诊断端口关联。
- 真实 Edge 语言检查：`test/browser-locale-check.cjs` 从日语首选项初始化独立测试 Profile，仅访问本机假代理；实际 `Accept-Language` 为 `en-US,en;q=0.9`，`navigator.language` 为 `en-US`，`navigator.languages` 为 `["en-US","en"]`，未转发外网请求。
- 两项真实 mihomo 隔离测试通过：`test/guard-kernel-check.cjs`、`test/residential-kernel-check.cjs`；使用本机假上游，不访问外网。
- Playwright 通过新增设置保存、新建/重置及取消、OAuth 输入清空与无本地保存、Claude 诊断、只读拦截，以及原流程和 390/768px 全页签布局。写操作使用测试接口桩。
- 真实 `adp claude-check` 只读联网通过，未执行真实 OAuth 登录、验证码、账号或模型验收。未运行会重载现役配置的统一出口联网脚本。

面板已按用户要求重启加载新版；代理内核与恢复快照保持不变，未热加载内核规则。守护重启会按原策略保持 Locked，需要重新检测并连接 AI。共享依赖规则在下一次正常配置构建/应用时生效，独立浏览器的全部目标则始终经保护入口。全机恢复快照不做迁移或改写。
