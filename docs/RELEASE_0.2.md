# v0.2 接入与日常使用迭代

对应计划：[DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md)。这是可操作的开发迭代，尚未完成旧 17997 链路整体替换。

## 怎样试用

```powershell
npm run dev
```

打开输出的临时本机地址。新版与原面板并存，不重启原服务，不启动第二套看门狗或流量写入。新面板能调用真实 API；页面上的系统代理、规则和登录启动操作会在用户点击后执行。只想查看时仍可使用 `npm run preview`。

首页点击“打开代理浏览器”，或进入“应用接入”：

1. 浏览器使用独立配置与当前代理端口，普通浏览器不受影响；新窗口第一次使用需要登录网站。启动前会准备网络，准备失败则停止启动。
2. 终端接入与 Codex Desktop 启动沿用已存在的代理注入；已有 Codex 窗口需用户自行关闭，不自动结束当前工作。
3. “验证 Codex 连接”会发送固定最小请求。只有回复正确且同一个 CLI 进程的源端口能匹配到代理链，才算完整通过；仅回复通过显示路线未确认。任务有 90 秒超时，不保存模型原始输出。
4. 域名监听默认 30 秒。连接与新增日志互相补充，结束后勾选实际观察到的公共域名再应用，失败恢复原规则文件。
5. 系统代理接入先备份 Windows 原设置（包括 PAC 与缺失字段），还原时检测其它工具的改动。备份在本机 `data/state/windows-integration.json`，不进入 Git。
6. 登录启动只设置本软件自己的 HKCU Run 项，由 ASCII PowerShell 薄封装隐藏拉起 Node 常驻进程，避免留下登录控制台窗口。当前正式端口若有旧版或无法确认身份的服务，常驻进程不会关闭或覆盖它。
7. 迁移检查只读取 Windows、Git、用户代理和旧端口客户端数量；其它服务明确标为待验证。检查清单不代表已经迁移。

## 命令行

```powershell
adp browser
adp browser --browser=chrome https://x.com/
adp run -- codex
adp run --stop-on-exit -- some-tool
adp run --no-start -- some-tool
adp codex-check
adp migration
```

`--stop-on-exit` 只尝试回收本次新起的同一个代理实例，保留已有实例、被替换的实例和仍有客户端依赖的实例。不会强制关闭共享网络。

系统代理与登录启动命令属于显式设置操作，只有需要时执行：`adp system-proxy apply|restore`、`adp startup on|off`。

## 验证边界

44 项自动测试和浏览器流程检查通过；已核对本机 Codex CLI 支持需要的参数。注册表/登录启动测试使用隔离状态和模拟适配器，页面写操作使用请求桩；没有为验证而覆盖本机代理、注册登录项、关闭现有客户端或消耗真实 Codex 请求额度。

正式替代前仍需 v0.3 真机验收：独立浏览器登录访问、Codex 实际请求、系统代理往返、登录冷启动与监督恢复，以及 Gemini Adapter、AI Gateway、下载服务、Tailscale 和出口网关逐项迁移。
