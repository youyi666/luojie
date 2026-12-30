# 络阶安装、卸载与客户端升级

## 第一次安装

在 Windows 10 或 11 x64 上，用日常使用的账户双击 `LuoJie-Setup-0.4.3-x64.exe`。安装器已内置经过解压验收的完整运行环境。安装后直接打开面板，可在「节点与订阅」添加自己的订阅。安装本身不接管网络。

程序放在 `%LOCALAPPDATA%\LuoJieDesktop\app`。桌面「络阶」打开面板。开始菜单还提供「络阶 - 检查客户端更新」和「络阶 - 卸载」。静默安装参数为 `--quiet`，安装成功后不打开面板。安装失败可检查安装根目录的 `install-error.txt`。

旧版或另一个目录的面板正在使用 19099 时，新程序会拒绝接管。先检查旧版的接入设置和订阅，选择维护时间停止旧版进程并清理旧登录启动项后，可用内置辅助脚本只读预检并迁移持久化数据（自动跳过旧进程锁和旧路径启动记录）：

```powershell
"%LOCALAPPDATA%\LuoJieDesktop\app\bin\node.exe" "%LOCALAPPDATA%\LuoJieDesktop\app\scripts\migrate-to-desktop.cjs" --from="<旧目录>"
"%LOCALAPPDATA%\LuoJieDesktop\app\bin\node.exe" "%LOCALAPPDATA%\LuoJieDesktop\app\scripts\migrate-to-desktop.cjs" --from="<旧目录>" --apply
```

请勿同时运行两个正式实例。

## 卸载与重新安装

1. 在面板还原应用代理、系统代理和全机接管。停止需要代理的任务并退出相关窗口。
2. 在 Windows「已安装的应用」中找到「络阶网络助手」并卸载，也可以使用开始菜单中的卸载入口。尚有待还原的网络状态时，卸载会暂停。
3. 卸载移除本安装的程序、快捷方式、登录更新项及所管理的启动项。原有 data 目录整体保留在 `%LOCALAPPDATA%\LuoJieDesktop\saved-data`，包括订阅、密钥、设置、缓存、浏览器资料、日志和备份。它包含私人资料，请勿转发。
4. 在同一台电脑、同一 Windows 账户下重新运行安装器，自动接回保留的目录。登录常驻和独立内核升级任务按需重新启用。保留目录和更新源均不会自动清空。

## 自动升级

安装版注册当前账户的登录检查，在正式面板启动一分钟后及运行期间每 24 小时检查一次。更新检查不依赖打开浏览器。最近结果见「设置 → 内核维护 → 络阶客户端」和安装根目录的 `client-update.json`。可通过开始菜单立即检查。

客户端使用独立的版本号与签名清单。更新程序先验证发布公钥签名，再核对安装器长度与 SHA-256。只自动安装版本号更高的安装包。客户端或内核运行中、存在未还原的代理接入时，仅缓存更新。还原接入并退出后，在下次登录或从桌面重新启动时应用。关闭网页可能仍有后台进程，必要时请在还原代理后重新登录 Windows。

新版本先在临时目录验收，通过后才切换程序并接回原数据。切换或注册出错会尝试恢复旧版。若电脑在切换过程中意外断电，发现安装目录存在 previous 时，保留 app、previous 和 saved-data，确认数据所在目录后再恢复。独立的 Mihomo 更新策略见 [内核升级说明](WINDOWS_SECURITY.md)。

### 更新源

安装根目录为 `%LOCALAPPDATA%\LuoJieDesktop`，按以下优先级查找。

1. `updates` 子目录存在 `luojie-win-x64.json` 时先用本地文件。把清单和对应的 EXE 放在一起即可离线升级。完成测试后可移走旧清单，避免遮住其他更新源。
2. 可在安装根目录创建纯文本 `channel.txt`，写入一个 HTTPS 静态目录地址或 Windows 绝对目录路径，包括可读取的网络共享。HTTPS 地址需直接返回文件。先放安装器，最后替换清单。
3. 默认直接从公开仓库 `https://github.com/youyi666/luojie/releases` 下载经过公钥签名的最新正式 Release（无需安装或登录 GitHub CLI；若直连失败且本机已安装 `gh`，会自动尝试通过 `gh` 回退下载）。无法连接时保留现有版本，也可改用本地 `updates` 目录更新。

## 构建和验收

先按 [免安装包构建说明](../README.md) 运行 `npm run package:win`。然后在原发布账户上执行以下命令。

```powershell
$zip = Get-ChildItem dist -Filter 'LuoJie-0.4.0-*-win-x64.zip' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
npm run setup:win -- -Zip $zip.FullName
powershell.exe -NoProfile -ExecutionPolicy Bypass -File test/installer-smoke.ps1 -Old dist\release-0.3.0\LuoJie-Setup-0.3.0-x64.exe -New dist\release-0.4.0\LuoJie-Setup-0.4.0-x64.exe
```

输出为 `dist\release-版本号` 下的安装器、校验文件和签名清单。测试使用独立临时目录和当前用户下单独的测试注册表项。按需保留旧版本安装器做跨版本验收。构建不会发布 Release。

客户端信任仓库中的 `installer/publisher.xml` 公钥。签名私钥由原发布账户的 Windows 密钥容器 `LuoJie.ClientRelease.v1` 管理，未随程序分发。构建时必须使用同一账户和密钥。不要替换已有公钥，否则已安装的客户端无法接受新签名。更换发布电脑前应提前完成密钥轮换方案。此签名只供客户端验证更新使用，首次分发的 EXE 尚无 Windows Authenticode 发行者签名。内部试用时，请用可信渠道的 SHA-256 核对安装器。
