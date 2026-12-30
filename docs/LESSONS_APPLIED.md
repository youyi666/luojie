# 历史踩坑 → 本项目的做法

> **状态（2026-10-30 更新）**：本表记录历史问题的代码处理，不能当作旧系统全功能迁移或真机验收完成的证明。v0.2 状态见 [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md)。
> 来源是早期实验代理 `project_proxy_lab` 的排障笔记与代理/看门狗/编码实践记录。
> 每条写的是「坑 → 现在怎么做 → 在哪」，改相关代码前先看这里，别把修好的坑再挖回来。

## 0. 与现役链路共存

17997 的历史和候选消费者包括 start_dev_network（系统代理、git 全局代理、看门狗）、AI 中转 :8000、Gemini adapter、下载应用、
`tailscale serve` 的 17997 转发和出口网关。具体依赖需按机器和实际配置核对，不能仅凭旧脚本或端口登记认定正在使用。
17997 仅作为历史兼容端口保留；旧出口网关已停用，下载应用未启动也不等于故障。

- 默认端口 **17998 / 19098 / 19099**；7897（Clash Verge）永远拒绝；17997 只有 `takeover17997: true` 才允许。→ `src/settings.cjs` `assertPortsAllowed`，测试 `test/config.test.cjs`
- 从 17997 切到本项目是单独的迁移任务，要逐个迁移上面的依赖，**v0.1 不做**。

## A. mihomo 进程生命周期（`src/mihomo.cjs`）

| # | 坑 | 现在的做法 |
|---|---|---|
| A1 | 进程活着 ≠ 健康（CacheFile 锁死的僵尸） | 复用前探 controller `/version`；不应答就当僵尸杀掉重启；冷启动后 30 秒内必须应答，否则报错 |
| A2 | pid 文件丢了，孤儿进程死占端口 | 按**完整可执行路径**找孤儿，只杀路径等于本项目 `bin/mihomo.exe` 的；Clash Verge 的 verge-mihomo 绝不碰 |
| A3 | PID 被系统复用 | pid 记录里存 pid + 路径 + 启动时间，三项都对上才算自己的 |
| A4 | `[CacheFile] can't open cache file: timeout` 被误当卡死 | `mihomo -t` 在独立临时目录跑（`src/validate.cjs`），不和运行实例抢 cache.db；判断卡死只看 controller |
| A5 | PS5 下 Path/PATH 重复导致 Start-Process 失败 | 由 Node spawn，env 里的 Path 键去重 |
| A6 | 守护进程被静默杀掉 | mihomo 以 detached 启动，界面/守护进程挂了网络照样通 |
| A7 | stop 打断正在用代理的客户端 | stop 前审计活跃连接、Process/User 级代理变量、git 全局代理，有依赖就拒绝，要 `--force` |
| A8 | 用户主动 stop 后被看门狗拉起 | `data/state/intent.json` 记 `stopped`，看门狗读到就不自愈 |
| A9 | 沙箱里杀不掉用户会话进程 | stop/start 的结论以普通终端实测为准 |
| A10 | 选节点测速全失败就卡死 | 只警告、还原原选择，冒烟测试把关（`src/nodes.cjs` `autoSelect`、`src/ready.cjs`） |
| A11 | **新**（10-27 实测）：同一节点对 api.openai.com 一半 TLS 超时，只探一次会把半坏节点选上 | 选节点时 chatgpt.com / api.openai.com / api.anthropic.com 三个端点各探两轮，全过才选 |

## B. 看门狗（`src/watchdog.cjs`，跑在守护进程里）

| # | 坑 | 现在的做法 |
|---|---|---|
| B1 | 旧看门狗用 WScript Popup 弹窗 | 不弹窗、不开浏览器、不发通知，只写 `data/logs/watchdog.log`，状态在界面看 |
| B2 | 重复启动叠加多个看门狗 | 看门狗随守护进程单实例：界面端口被占就不再起第二个（`adp ui` 幂等复用） |
| B3 | 故障时刷屏 | 首次故障立即自愈，之后按 `watchdogCooldownSec` 冷却；只在状态变化时写日志 |
| B4 | User 代理变量被未知进程删掉（09-26），VS Code 重启后才暴露成 403 | 持久注入模式下巡检漂移，只记日志并附上最近几分钟新启动的进程 |
| B5 | 计划任务要管理员；`New-Item -Force` 清空 Run 键同级值 | v0.2 通过 `windows-integration.cjs` 仅维护自己的 HKCU Run 值，`resident.cjs` 独立监督面板；设置回滚/身份冲突已测试，本机登录冷启动待验收 |
| B6 | 后台服务弹出窗口 | 后台服务使用隐藏窗口；用户主动打开的独立浏览器和终端正常显示 |

## C. 配置生成（`src/config_builder.cjs`，校验在 `src/validate.cjs`）

| # | 坑 | 现在的做法 |
|---|---|---|
| C1 | 公共 DNS 混入 proxy-server-nameserver → 专线入口握手 EOF | fake-ip；proxy-server-nameserver 只放服务商私有 DNS，生成和校验两处都拒绝公共 DNS |
| C2 | 代理没起来时解析不了节点域名 | 生成时预解析节点 host 写进 `hosts:`；用 js-yaml 解析（provider 缓存可能是 JSON，旧实验包用正则会解析出 0 个） |
| C3 | `GEOIP,CN,no-resolve` 漏判国内域名（京东跳国际站） | 不加 no-resolve，校验会拦 |
| C4 | memconservative 下 GEOSITE 惰性加载不可靠 | `rules/cn-direct-domains.txt` 显式规则放在 GEOSITE 前 |
| C5 | 白名单漏域名 → Claude OAuth「App unavailable」 | 默认 `MATCH,PROJECT_PROXY`；应急 `--match=DIRECT` / 界面按钮。**显式指定会写进 settings**，否则看门狗自愈重建时会悄悄切回（10-27 发现并修复） |
| C6 | tailscaled 控制面被代理吞；访问 100.x 返回 502 | 规则最前：`PROCESS-NAME,tailscaled.exe`、`IP-CIDR,100.64.0.0/10` 直连；fake-ip-filter 排除 tailscale 域名 |
| C7 | 别的 AI 改了生成文件，下次重建修复丢失 | 生成物在 `data/runtime/mihomo.yaml`，文件头写明勿手改；规则源是 `rules/` |
| C8 | 节点被注入 client-fingerprint 等字段 | 节点原样透传 |
| C9 | 外层 Clash Verge 系统代理/TUN 造成出站套娃 | 启动时检测并警告，不改（`mihomo.outerProxyWarnings`） |
| C10 | 订阅缓存陈旧 | 界面/CLI「刷新订阅」；`/api/providers/refresh` 调 controller 刷新 |
| C11 | 保留 Clash Verge 作为上游 | `CLASH_VERGE_7897` 只作出站选项，默认不选，不监听 7897 |
| C12 | 用实际访问的域名补白名单 | v0.2「应用接入」限时监听连接与新增日志，结束后勾选实际域名加入 `data/state/observed-domains.txt` 并热加载；失败恢复原文件 |

## D. 注入（`src/inject.cjs`）

| # | 坑 | 现在的做法 |
|---|---|---|
| D1 | 已运行的进程吃不到新环境变量 | 界面/文档明确提示要重开；验收只看新起的进程 |
| D2 | 长期写 User 级代理指向死端口会污染后续进程 | 默认进程级 `adp run` / 注入终端；User 级分「临时桥接」（Codex Desktop，启动后立即还原）和「持久」（显式点、写前备份、一键还原） |
| D3 | 只设大写变量不够 | 大小写两套都设；childEnv 不区分大小写去掉旧值，避免新旧并存 |
| D4 | curl 不认 NO_PROXY 里的 `100.*` | NO_PROXY 用 CIDR |
| D5 | WindowsApps 下 Codex.exe 被权限拦 | 用 VS Code 扩展目录的 `codex.exe app` + 临时 User 桥接；没看到新 PID 提示先关掉所有 Codex 窗口 |
| D6 | Gemini 只认 `GEMINI_PROXY` | `rules/ai-tools.json` 每个工具可带 `extraEnv` |
| D7 | Node 22 的 fetch 不读代理变量 | 子进程注入 `NODE_USE_ENV_PROXY=1`（Node 24+ 生效）；不写进 User 级 |
| D8 | git 不支持代理 fallback | 写 git 全局代理前确认端口活着，并备份原值可还原 |
| D9 | 深信服 `SSLKEYLOGFILE` 让 Python HTTPS 报错 | 子进程里默认去掉（`stripSslKeyLog`），不改系统 |
| D10 | Claude Code 授权后扩展仍 403 | 工具说明里提示清 globalStorage 缓存，不自动删 |

## E. 测试与验证

| # | 坑 | 现在的做法 |
|---|---|---|
| E1 | PowerShell/.NET/curl Schannel 误报 TLS 失败 | 冒烟用 Node CONNECT+TLS，401/403 算可达（`src/net.cjs`） |
| E2 | Invoke-RestMethod 把中文节点名解码错 | controller 全在 Node 里调，节点名 encodeURIComponent |
| E3 | curl 测 100.x 被本机代理截胡 | 测 tailnet 地址一律 `--noproxy '*'` |
| E4 | 真机验证和用户抢同一环境 | 独立端口，不动 17997 |
| E5 | 节点有倍率 | 界面解析节点名里的倍率并显示 |
| E6 | **新**：PowerShell 5.1 `Get-Content` 按 ANSI 读 UTF-8 文件，`Set-Content` 写回后中文全毁（10-27 毁过一次 package.json） | 改文件只用 Node / 编辑器，不用 PS 管道读写 |

## F. 仓库与编码

| # | 坑 | 现在的做法 |
|---|---|---|
| F1 | 中文 .ps1 无 BOM 读乱 | 业务逻辑放在 Node；`adp.cmd` 与登录隐藏启动薄封装 `scripts/start-resident.ps1` 仅含 ASCII |
| F2 | bare require 会真的跑起脚本 | 入口都有 `require.main === module` 门禁，测试只 require `src/` |
| F3 | 迁移漏掉 gitignore 的内核和 geo 数据 | `adp setup` 从 Clash Verge 复制 |
| F4 | 订阅 URL 含 token | 只在 `data/`（gitignore），界面/CLI 一律掩码，controller secret 只留在服务端 |
| F5 | Syncthing 回滚活状态 | 状态在仓库内 `data/`，每台机器独立 |
| F6 | 按钮太多、缺少用户流程 | 首页回答网站/线路/订阅状态，并提供代理浏览器；应用接入、排障、订阅与更新各自成页，技术诊断折叠 |
| F7 | Clash Verge 数据目录换过名 | 两个目录都扫；js-yaml 是自己的依赖 |
| F8 | **新**：改了守护进程代码但进程没重启，还在跑旧代码（和控制面板同一个坑） | 改 `src/` 后重启守护进程再验证 |

## G. AI 用量

- Claude / Codex 优先读本机 agentsview 按机器、按天的用量；其它来源可从可选的 `usageSnapshotDir` 快照文件补齐。界面标出数据时间。
- 不调用外部全量扫描脚本（耗时高且会耦合多个仓库）。
- 数据缺失只显示「无数据」，不当故障提示。

## 已知限制

- 累计流量靠每 3 秒轮询 `/connections` 算增量：两次轮询之间开关的短连接（如一次 `git ls-remote`）会漏计，数字偏小，只看趋势和比例。
- 「注入终端」「Codex Desktop 桥接」「User 级写入」「git 代理写入」v0.1 没有在真机上点过（会改用户当前的环境），代码路径和实验包一致。
