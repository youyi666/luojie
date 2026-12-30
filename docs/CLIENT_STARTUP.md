# 络阶独立窗口与启动检查

2026-11-08，America/Los_Angeles。

## 用户入口

- 桌面「络阶网络助手」：一键打开独立网页应用窗口。优先使用 Edge，随后尝试 Chrome，均不可用时打开系统浏览器。
- 项目根目录 `启动络阶.cmd`，以及兼容入口 `启动网络助手.cmd`、`打开控制面板.cmd`，执行同一启动流程。
- 网页仍可直接访问 `http://127.0.0.1:19099/`；家庭 APP 的 `/network/` 也显示同样的启动检查。

打开客户端保留网络开关状态。需要改变全机网络时，使用首页总开关。面板版本重载会重建保护入口；启动器只在旧会话已放行且固定节点、认可出口均未改变时，重新检测原出口。手动暂停不会因打开客户端而解除。检查不自动导入订阅、不填写或改变出口 IP。

## 缺项引导

启动时顶部显示消息条，包含缺项原因和对应配置按钮：

| 检查 | 未完成时的引导 |
| --- | --- |
| Windows、Node.js 20+、js-yaml 依赖、项目文件 | 原生弹窗解释如何安装 Node.js、执行 npm install 或恢复完整项目；网页打不开时仍能看到提示 |
| 可写配置目录 | 引导把整个项目移到有写入权限的位置 |
| mihomo.exe、Country.mmdb、geosite.dat | 弹出安装说明；可明确点击按钮从本机已安装的 Clash Verge 准备运行文件 |
| 基础端口与节点 DNS | 提示检查 data/settings.json，不编辑生成配置 |
| 启用且已有缓存的订阅 | 「添加订阅 / 更新订阅」跳到「我的订阅」并聚焦订阅链接 |
| AI 固定出口资料与保护策略 | 「配置独立 IP」打开首页对应表单，聚焦缺少的字段；提示入口、端口、账号、密码和认可出口 IP |
| 管理员权限 | 提示从桌面入口重新打开并允许 Windows 权限提示 |
| 上次接管待恢复 | 定位首页「一键关闭并恢复原设置」 |
| 已配置但 AI 尚未放行 | 定位「检测并连接 AI」，保留用户原有暂停状态 |

配置保存、保护状态变化后会自动刷新检查结果，也可点击「重新检查」。检查只核对安装、配置和实时开关状态；网站连通性、出口一致性仍以连接时的真实检测为准。Node.js 与库依赖检查在桌面启动层执行，运行文件与网络资料检查在面板执行。

分流数据模式与官方来源参见 [mihomo 官方配置说明](https://wiki.metacubex.one/config/general/)。当前生成配置使用默认 MMDB 模式，单独存在 geoip.dat 不能代替 Country.mmdb。

## 维护

面板在启动时生成本机登录密钥。运行时若 `data/state/panel-<端口>.key` 丢失或内容不匹配，重新打开络阶时，正在运行的面板会用内存中的原密钥恢复文件，保留已有会话。密钥只写回原来的状态目录。遇到链接、目录被替换或写入失败时，保留正在运行的服务，检查目录权限后再打开。不要手动填写密钥，也不要删除 `data/vault.key`。

此修复在新版面板进程启动后生效。升级前若已有旧进程在运行，且正在使用 AI 专线或全机代理，请在方便中断连接时重启电脑，再打开络阶。仅关闭浏览器窗口不会更新后台进程。

如果面板初始化失败，服务会释放端口。查看 `data/logs/daemon.log` 或 `data/logs/watchdog.log` 中最近的 `[panel-start]` 记录。`journal.recover` 表示恢复上次配置失败，`secureExisting` 表示本机配置保护失败，`publishKey` 和 `writePid` 分别表示无法发布登录密钥和记录进程信息。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/launch-client.ps1 -InstallShortcut
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/launch-client.ps1 -CheckOnly
npm run client
```

快捷方式保存在当前用户桌面，图标从现有品牌 PNG 生成至 `data/state/luojie-client.ico`。重装快捷方式不会覆盖来自其它目录的同名入口。中文 PowerShell 脚本保存为 UTF-8 BOM，兼容 Windows PowerShell 5。

后端入口：`src/startup-check.cjs`，GET `/api/startup/check`。POST `/api/startup/prepare-files` 只在用户点击后复制本机已有运行文件，不启动内核、不接管网络。检查结果不回传订阅 token、代理密码或 controller secret。

独立窗口启动：`scripts/launch-client.cjs` 与 `launch-client.ps1`。复用现有面板；端口身份不匹配时拒绝接管并弹出错误，未执行任意进程清理。

## 验证

`npm test`：167 / 167 通过。新增检查覆盖完整配置、首次使用、缺缓存、缺密码、认可 IP 不合法、保护配置不一致、无管理员权限、手动暂停、上次恢复未完成、Node 版本和目录权限；Windows 原生预检在隔离目录中验证缺依赖提示。另覆盖客户端启动保留网络开关、升级后只复核原批准出口，以及独立窗口 / 系统浏览器降级。

实际桌面入口已创建，独立 Edge 窗口启动成功，当前配置显示检查通过。隔离首次使用预览验证缺项按钮跳转、表单焦点、安装说明与 390×844 无横向溢出；没有改动现有订阅与出口资料。家庭 APP 同源检查接口及前端资源返回成功。

首次使用预览工具 `node test/startup-preview.cjs` 仅监听本机随机端口，使用测试数据，所有写操作拒绝，不连接正式接口。
