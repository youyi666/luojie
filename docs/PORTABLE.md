# 络阶网络助手 · Windows x64 免安装版

## 第一次打开

1. 在 Windows 10 或 11 的 64 位电脑上，使用 Windows 自带解压功能把整个 ZIP 解压到当前用户可写的新目录，例如「文档」下的 LuoJie。请勿直接在压缩包内运行，也不要覆盖正在使用的旧目录。
2. 双击「启动络阶.cmd」。启动器会校验程序和分流数据，然后打开本机面板。已包含 Node.js、程序依赖、Mihomo 和 Windows 托盘。无需另装 npm、Git 或 Clash Verge。系统需具备 Windows PowerShell 5.1、.NET Framework 4.8 和浏览器。
3. 进入「节点与订阅 → 订阅管理」，添加你自己的订阅。检查线路和网站能否访问后，再根据需要开启系统代理。首次打开不会替你更改系统代理、启用全机接管或注册开机启动。
4. 需要托盘时，打开 bin 文件夹中的 LuoJie.Tray.exe。可在面板里设置登录后启动。更改启动设置后，请保留当前安装目录的位置。

## 常见问题

- 如果提示校验失败，请重新核对 ZIP 的 SHA-256 并完整解压。若已有旧版运行，请先在旧版中还原代理设置，避免直接删除原目录。
- 默认面板端口为 19099，代理端口为 17998。已有另一套络阶时，请先确认使用哪个目录。不要同时启动两套正式服务。
- 数据保存在本目录的 data 文件夹。使用后请勿把整个目录转发给其他人。其他电脑请从原始 ZIP 开始，分别配置订阅。
- 关闭浏览器不等于断开代理。如需撤销接入，请先使用面板的还原功能。需要时使用「关闭并恢复网络.cmd」并核对操作结果。

## 版本与来源

portable.json 记录源码版本、内置 Node.js 版本和各文件校验值。本包供内部试用，包含以下上游组件。

- Node.js 的版本对应 https://github.com/nodejs/node ，许可说明见 licenses/node.txt。
- Mihomo v1.19.35 的源码见 https://github.com/MetaCubeX/mihomo/tree/v1.19.35 ，许可说明见 licenses/mihomo.txt。
- js-yaml 和 argparse 的版本与来源见 package-lock.json，许可证随各自的 node_modules 子目录提供。
- 分流数据使用项目固定校验值对应的 Country.mmdb、geoip.dat、geosite.dat。对外发布前还需核对这些数据的来源和分发条件。
