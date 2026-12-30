# 客户端试用与验收

网页连通只代表前置检查通过。每个客户端需要“真实模型回复”和“本次客户端进程经过新代理的连接证据”，两者都通过才标记完成。登录失败、订阅不可用和仅观察到后台联网不能记为成功。

测试期间保留旧代理 `17997` 给当前对话和诊断；新代理使用 `17998`。这里的桌面应用指本机开始菜单中 AppID 为 `OpenAI.Codex_…!App` 的 ChatGPT/Codex 应用。

## VS Code：独立测试窗口

双击 `scripts/try-vscode.cmd`，或运行 `adp vscode`。它会打开标题含“新代理客户端验收 :17998”的新实例，使用单独用户配置与空测试目录。编辑器网络、集成终端、Claude Code 扩展变量都指向新代理；复用已安装的扩展，不复制凭据，也不修改原 VS Code 窗口的配置。

在这个窗口中分别测试：

1. Cline 扩展发送“只回复 PROXY_CLIENT_OK”，等待完整回复，并确认该次请求经过新端口。编辑器能联网不代表 Cline 已改用新代理。
2. Codex 扩展发送同样的测试消息，等待完整回复。
3. Claude Code 扩展发送同样的测试消息，等待完整回复；如果提示登录或订阅问题，单独记录。

新实例可能要求信任测试目录或重新登录扩展。登录由用户在应用内完成，不导出或复制其它窗口的凭据。

## Claude Code 命令行

双击 `scripts/try-claude.cmd`，或执行：

```powershell
adp run --tool=claude -- claude
```

只给新起的 Claude 进程注入代理。命令行和 VS Code 扩展自带的 Claude 程序可能版本不同，验收应分别记录。

## 当前 ChatGPT/Codex 桌面应用

先保存这段说明，再退出当前桌面应用，然后从资源管理器双击 `scripts/try-desktop.cmd`。也可在应用外的终端执行 `adp desktop`。

启动器先检查当前应用已退出，再确认新代理就绪；备份用户代理变量，临时写入新代理，通过 Windows 已登记的应用入口启动；等主应用及原生运行时启动后还原用户变量。旧代理始终保留。若应用仍在运行，启动器只提示退出，不会终止它或修改代理。

重新进入本聊天后发送一条消息。还需要核对这次桌面应用原生进程是否连接 `17998` 及对应的 OpenAI 路由；仅窗口出现不能算通过。不同客户端网络层仍需分别核对，不能假设用户环境变量涵盖所有界面流量。

如果测试应用无法联网，退出它，再按平常方式重新打开应用；临时用户变量已经还原，原来的旧通道仍在。桥接失败时原值备份位于 `data/backups/desktop-client-*.json`。

## 网络证据

项目的 `adp codex-check` 会启动单独的 Codex CLI，发送最小请求，并匹配该进程连接新端口的源端口与 mihomo controller 的路由链。这能证明被测 CLI 的真实请求，不能代替桌面窗口或 VS Code 扩展 UI 验收。

VS Code 明确区分编辑器与扩展的代理行为，见 [官方网络说明](https://code.visualstudio.com/docs/setup/network)。Claude Code 启动时读取代理变量，见 [官方网络配置](https://code.claude.com/docs/en/network-config)。
