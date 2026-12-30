# 登录流程统一路线修复与验收

2026-11-07（Asia/Shanghai）。修复目标是主站及登录、验证码等依赖使用同一条受保护的固定代理链路，不以账号注册或身份核验结果判断网络是否合格。

## 已修复的缺口

原日志显示 Claude 主站进入 `AI_CLAUDE → ADP_AI_GUARDED_ENTRY → AI_EXIT_PIN → ADP_RESIDENTIAL`，Google 登录、Cloudflare 验证、hCaptcha 等依赖则进入普通机场，形成混合路线。

`rules/ai-tools.json` 现将下面这些已观察到的依赖纳入 `AI_CLAUDE`：

| 域名后缀 | 覆盖范围 |
| --- | --- |
| `accounts.google.com` | Google 登录入口 |
| `challenges.cloudflare.com` | 验证资源及其子域名 |
| `hcaptcha.com` | 脚本、API 与动态子域名 |
| `cdn.auth0.com` | 已观察到的 Auth0 公共资源 |

规则高于网站覆写和普通海外兜底；保护组只有固定保护入口与 REJECT，不在保护暂停时回退机场。这些域名是共享基础服务，其他网站使用相同服务时也会进入独立出口。普通 Google 内容、国内网站与其他普通海外内容维持原有分流。

不把整个 `google.com` 或 `cloudflare.com` 改成住宅代理。尚未出现的新依赖无法仅靠静态清单穷尽。

## 整窗入口

首页「应用快捷入口」明确标注 **Claude / ChatGPT · 整窗独立出口** 和 **AI 浏览器 · 整窗独立出口**。

这些入口使用已有独立 profile，将浏览器 HTTP/HTTPS 明确送入 `19100`，不限于 AI 域名清单；禁用 QUIC，海外域名不在本地绕过列表中。因此新出现的网页辅助域名也使用同一保护链路。保护未就绪时拒绝启动，运行中保护失效时中断受保护连接，不切回普通机场。

普通浏览器依靠域名规则；独立浏览器对整个窗口的 HTTP/HTTPS 提供固定路线。这里不声称接管所有浏览器扩展自建隧道或其它 VPN。

## 验证

- 120 项单元测试通过，新增依赖规则优先级、父域名直连覆写拒绝，以及整窗入口固定保护端口的测试。
- 真实 mihomo 隔离测试直接使用生成的依赖规则，确认主站与六个辅助主机到达同一假住宅上游；保护关闭后请求失败，未到达普通机场；普通和国内流量仍工作。
- 原生 `curl --noproxy *` 经 TUN 测试 Claude、Google 登录、Cloudflare、hCaptcha 脚本/API、Auth0，记录每个主机的首跳保护组及第二跳固定住宅组，无机场或 DIRECT 路线。
- 浏览器仅加载公开页面，不登录、不注册、不填写表单、不处理验证码。整窗保护入口加载 Claude 公开页面，并加载未登记的 `example.com`，检查实际连接记录。页面宣布但未产生连接日志的主机可在隔离 context 中访问公开根地址；该证据与原页面请求分开标记。成功连接与固定组内失败的连接尝试分开记录，不把失败尝试当作连接成功。
- 测试前后使用两个 IP 查询服务比对认可出口；不输出 IP、账号、Cookie、令牌或代理密码。
- 界面回归通过，包括 390 / 768px 布局。

本轮最终结果为 `routingAcceptance: passed`，`availabilityOfEveryHostnamePassed: false`：六组原生请求的保护首跳及固定住宅第二跳均确认；浏览器的 Claude 公开页、Cloudflare 主验证资源、未登记的 example.com 返回 200 并经过固定住宅组。`brunhild.challenges.cloudflare.com` 则在固定组中返回 502，无普通机场或直连回退。

对失败子域名的两组加密 DNS 检查一致：无 A 记录，有两个 AAAA 记录。该子域的 IPv6 可用性保留未通过；不能仅凭此结果确定上游内部失败的具体原因。Cloudflare [官方故障说明](https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/#failed-subdomain-network-requests-during-turnstile-challenges) 指出这类子域探测错误可能属于非阻断的正常执行行为。这里保留告警，不把整个页面或账号流程的可用性标为全部通过，也不为该子域增加其它出口回退。

复测：设置 `PW_DIR` 指向 Playwright 安装位置，运行 `node scripts/check-unified-exit.cjs`；需要应用当前规则时带 `--apply`。应用前备份生成配置，失败尝试恢复原配置和分组；应用后关闭仍在旧路线上的依赖连接。测试结果位于本机忽略目录 `data/state/unified-exit-acceptance.json`，控制台记录在 `data/unified-route-live.txt`。

## 验收边界

以上验收覆盖生成规则、已知辅助域名、公开页面实际请求与整窗 HTTP/HTTPS 路由。未提交账号注册、登录或 Persona 核验，因此不将提交后才出现的业务分支列为已执行验收。

固定代理组与两个查询站返回相同 IP，并不能独立证明每个目标站实际观测到的公网 IP、代理住宅属性、独享性或信誉。目标服务自行检查账号身份的行为，不属于网络代理的验收指标。
