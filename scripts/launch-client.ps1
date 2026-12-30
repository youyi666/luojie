param([switch]$CheckOnly, [switch]$InstallShortcut)
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$clientRoot = Split-Path -Parent $PSScriptRoot

function Show-ClientMessage([string]$Message) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($Message, '络阶 · 启动提示', 'OK', 'Warning')
}

try {
    if ($InstallShortcut) {
        $iconDirectory = Join-Path $clientRoot 'data\state'
        New-Item -ItemType Directory -Path $iconDirectory -Force | Out-Null
        $pngPath = Join-Path $clientRoot 'ui\brand\icon-192.png'
        $iconPath = Join-Path $iconDirectory 'luojie-client.ico'
        $pngBytes = [IO.File]::ReadAllBytes($pngPath)
        $stream = [IO.MemoryStream]::new()
        $writer = [IO.BinaryWriter]::new($stream)
        try {
            $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]1)
            $writer.Write([byte]192); $writer.Write([byte]192); $writer.Write([byte]0); $writer.Write([byte]0)
            $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$pngBytes.Length); $writer.Write([uint32]22); $writer.Write($pngBytes)
            [IO.File]::WriteAllBytes($iconPath, $stream.ToArray())
        } finally { $writer.Dispose(); $stream.Dispose() }
        $shortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) '络阶网络助手.lnk'
        $shortcutShell = New-Object -ComObject WScript.Shell
        if (Test-Path -LiteralPath $shortcutPath) {
            $previousShortcut = $shortcutShell.CreateShortcut($shortcutPath)
            if ($previousShortcut.Arguments -notlike ('*' + $PSCommandPath + '*')) {
                throw '桌面已有同名但来自其它位置的快捷方式，未覆盖。请先重命名已有快捷方式。'
            }
        }
        $shortcut = $shortcutShell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '"'
        $shortcut.WorkingDirectory = $clientRoot
        $shortcut.IconLocation = $iconPath
        $shortcut.Description = '打开络阶独立窗口，检查环境并引导配置；保留现有网络开关状态。'
        $shortcut.Save()
        Write-Output $shortcutPath
        exit 0
    }
    $portable = Test-Path -LiteralPath (Join-Path $clientRoot 'portable.json')
    $savedNodeEnvProxy = $env:NODE_USE_ENV_PROXY
    $env:NODE_USE_ENV_PROXY = $null
    try {
    if ($portable) {
        $nodePath = Join-Path $clientRoot 'bin\node.exe'
        if (-not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw '免安装包缺少 bin\node.exe，请将原始压缩包完整解压到新目录。' }
        $check = & $nodePath (Join-Path $PSScriptRoot 'verify-portable.cjs')
        if ($LASTEXITCODE -ne 0) { throw ('免安装包校验失败，请完整解压到新目录并保留原目录。' + ($check -join ' ')) }
    } else {
        $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $nodeCommand) { throw '缺少 Node.js。请从 https://nodejs.org 安装当前 LTS 版本，安装时保留加入 PATH 选项，然后重新打开络阶。' }
        $nodePath = $nodeCommand.Source
    }
    $nodeVersion = & $nodePath --version
    if ($nodeVersion -notmatch '^v(\d+)' -or [int]$Matches[1] -lt 20) { throw 'Node.js 版本过低。络阶需要 Node.js 20 或以上版本，请从 https://nodejs.org 安装当前 LTS 版本后重试。' }
    if (-not (Test-Path -LiteralPath (Join-Path $clientRoot 'node_modules\js-yaml\package.json'))) { throw ('缺少运行依赖。请在项目文件夹打开终端，执行 npm install，再重新打开络阶。项目位置：' + $clientRoot) }
    if (-not (Test-Path -LiteralPath (Join-Path $clientRoot 'src\server.cjs'))) { throw '项目文件不完整。请恢复完整的络阶文件夹后重新启动。' }
    if ($CheckOnly) { @{ ready = $true; node = $nodeVersion; dependencies = 'ready'; portable = $portable } | ConvertTo-Json -Compress; exit 0 }
    & $nodePath (Join-Path $PSScriptRoot 'launch-client.cjs')
    if ($LASTEXITCODE -ne 0) { throw ('面板未能打开。请检查 data\state 的写入权限和面板端口，查看 data\logs\daemon.log 中最近的 [panel-start] 记录。请勿手动创建密钥。项目位置：' + $clientRoot) }
    } finally {
        if ($null -ne $savedNodeEnvProxy) { $env:NODE_USE_ENV_PROXY = $savedNodeEnvProxy }
    }
} catch {
    if ($CheckOnly) { @{ ready = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress }
    else { Show-ClientMessage $_.Exception.Message }
    exit 1
}
