# 界面与品牌

当前 v0.3.0 日常入口为根目录「启动网络助手.cmd / 关闭并恢复网络.cmd / 打开控制面板.cmd」及首页全机总开关。首页单独显示独立 IP 状态，客户端、AI 单项维护与诊断默认折叠；浏览器入口标注「整窗独立出口」，区分整窗 HTTP/HTTPS 与普通浏览器的域名分流。行为与验收见 [全机说明](WHOLE_COMPUTER.md)、[统一出口验收](UNIFIED_EXIT_ACCEPTANCE.md)。旧 screenshots 目录中的 v0.2.1 图片不代表当前入口文案。

`npm run preview` 启动独立的只读预览，输出临时本机地址，不启动看门狗或写流量统计；可检测网站和测速，不允许切线、改订阅和写设置。`npm run test:ui` 用同一预览服务进行浏览器验收；需安装 Playwright 或设置 `PW_DIR` 指向已有安装，并使用本机 Edge。正式面板仍使用 `npm run ui`；已在运行的守护进程需要重启才能载入新后端接口。页面信息架构、操作流程、自动化边界见 [NETWORK_EXPERIENCE.md](NETWORK_EXPERIENCE.md)。

界面设计遵循现代暗黑沉浸式设计系统与统一应用骨架，公共样式与工具位于 `ui/shared/`，不依赖任何外部在线服务。

应用使用 `.shell` / `.shell--admin` 统一应用骨架（桌面左侧导航栏、移动端底部 5 项标签栏），以及 FamilyKit 的请求、转义和偏好存储，Lucide 图标（`data-ic` / `FamilyIcons.svg()`）。确认框采用原生 dialog，保持键盘焦点、Esc 和移动端可用，样式严格使用家庭主题令牌，不包含硬编码色值或 Emoji 图标。

Logo 采用 48 网格、25% 底圆角、实心几何大形和单焦点设计，1.2 同色描边。产品名「络阶」，保留 AI Dev Proxy 英文名。四个不同方向在 `ui/brand/preview.html` 比较，采用「汇流」，两条路径汇入独立出口。

字形源为 `brand/glyphs.cjs`，玻璃组件模板位于 `brand/lib/`。运行 `npm run brand:build` 生成页面组件、釉面 SVG favicon 和对比页，`npm run brand:check` 核对副本。PNG favicon 和主屏图标由 `scripts/render-brand.cjs` 从同一 SVG 渲染。

统计读取本机 agentsview 或可选配置的 `usageSnapshotDir`。当前支持 Claude Code、Codex 与可选中转快照；未接入来源明确列出。按主机合并，重复主机快照只取最新版本。7/14/30 天默认以最近有记录的日期结束，也可指定不晚于今天的结束日期。空白日表示缺少记录；记录中的 0 与缺少记录分开。多主机覆盖不一致时，已记录日也可能是部分数据。

费用统一标注「折算」，不是账单，不混入固定订阅费用。请求与会话保持来源原口径；缓存 Token 保留但提示不可视为计费 Token。快照时间和超过八小时未更新的状态随设备展示。
