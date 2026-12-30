#requires -Version 5.1
<#
.SYNOPSIS
  络阶 / ai-dev-proxy 家庭电脑一键强行解锁与恢复脚本。

.DESCRIPTION
  - 仅终止命令行属于本项目的 node.exe，以及路径属于本项目的 mihomo.exe
  - 备份并归位卡死的 computer-session.json，清理错误的 stopped 意图
  - 绝对不修改 application-proxy.json 原始快照与 settings.json 住宅配置
  - 优先尝试项目现有还原命令（若 node 可用），但该路径依赖快照文件且失败会被忽略
  - 随后用纯 PowerShell/注册表/环境变量/git config 做本地兜底：不依赖 mihomo、外网/DNS，也不依赖 node 能启动
  - 兜底只清除仍指向本项目本地端口的系统代理/User 环境变量/Git 代理，不改用户其它真实代理
  - 还原后调用 WinINet InternetSetOption 立即生效，再按顺序执行 adp ready 与 adp ui
  - 支持 -DryRun / -WhatIf：只打印将要执行的步骤，不改动系统

.NOTES
  右键“以管理员身份运行”，或双击同目录的 force-rescue-home.cmd。
  项目根目录由本脚本位置自动推算，不写死盘符路径。
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DryRun,
    [switch]$SkipElevate
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Step([string]$Message) { Write-Host "[急救] $Message" -ForegroundColor Cyan }
function Write-Ok([string]$Message) { Write-Host "[成功] $Message" -ForegroundColor Green }
function Write-WarnStep([string]$Message) { Write-Host "[注意] $Message" -ForegroundColor Yellow }
function Write-Fail([string]$Message) { Write-Host "[失败] $Message" -ForegroundColor Red }

# 脚本位于 <root>\scripts\force-rescue-home.ps1
$ProjectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$WhatIfPreferred = $DryRun -or $WhatIfPreference

function Test-IsAdmin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not $SkipElevate -and -not (Test-IsAdmin)) {
    Write-Step "当前不是管理员，正在请求提权…"
    if ($WhatIfPreferred) {
        Write-WarnStep "DryRun：将重新以管理员启动本脚本"
        return
    }
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath), '-SkipElevate')
    if ($DryRun) { $argList += '-DryRun' }
    Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argList | Out-Null
    exit
}

Write-Host ""
Write-Host "==== 络阶 ai-dev-proxy 一键急救 ====" -ForegroundColor Magenta
Write-Host ("项目根目录: {0}" -f $ProjectRoot)
if ($WhatIfPreferred) { Write-WarnStep "DryRun / WhatIf 模式：不会终止进程、不会改文件、不会改系统代理、不会启动服务" }
Write-Host ""

if (-not (Test-Path (Join-Path $ProjectRoot 'cli\adp.cjs'))) {
    Write-Fail "未找到 cli\adp.cjs，请确认本脚本位于项目的 scripts 目录下。"
    exit 1
}
if (-not (Test-Path (Join-Path $ProjectRoot 'package.json'))) {
    Write-Fail "未找到 package.json。"
    exit 1
}

# node 不是网络还原的前提：家里若 PATH 损坏或 node 无法启动，仍必须把代理恢复成直连。
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$Node = $null
if ($nodeCmd) {
    $Node = $nodeCmd.Source
    Write-Ok ("已找到 node.exe: {0}" -f $Node)
} else {
    Write-WarnStep "未找到 node.exe。将跳过 adp 还原与服务拉起，但仍执行纯本地网络兜底。"
}
$Adp = Join-Path $ProjectRoot 'cli\adp.cjs'
$StateDir = Join-Path $ProjectRoot 'data\state'
$SessionFile = Join-Path $StateDir 'computer-session.json'
$IntentFile = Join-Path $StateDir 'intent.json'
$AppProxyFile = Join-Path $StateDir 'application-proxy.json'
$WinIntegrationFile = Join-Path $StateDir 'windows-integration.json'
$UserEnvStateFile = Join-Path $StateDir 'user-env.json'
$GitStateFile = Join-Path $StateDir 'git-proxy.json'
$SettingsFile = Join-Path $ProjectRoot 'data\settings.json'
$InternetKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupDir = Join-Path $ProjectRoot ("data\backups\force-rescue-{0}" -f $Stamp)
$UserEnvNames = @(
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy',
    'NO_PROXY', 'no_proxy', 'GEMINI_PROXY', 'ADP_PROXY_URL'
)
$GitProxyKeys = @('http.proxy', 'https.proxy')

function Invoke-Adp {
    param(
        [string[]]$AdpArgs,
        [int]$TimeoutSec = 0
    )
    Write-Step ("执行: node cli/adp.cjs {0}" -f ($AdpArgs -join ' '))
    if ($WhatIfPreferred) { Write-WarnStep "DryRun：跳过实际执行"; return @{ Code = 0; Output = @('DryRun') } }
    if (-not $Node) {
        Write-WarnStep "node.exe 不可用，跳过该命令"
        return @{ Code = 127; Output = @('node missing') }
    }
    if ($TimeoutSec -le 0) {
        $out = & $Node $Adp @AdpArgs 2>&1
        $code = $LASTEXITCODE
        if ($out) { $out | ForEach-Object { Write-Host ("  {0}" -f $_) } }
        return @{ Code = $code; Output = @($out) }
    }

    $argParts = @($Adp) + @($AdpArgs)
    $argLine = ($argParts | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ([string]$_).Replace('"', '\"') + '"' } else { [string]$_ }
    }) -join ' '
    $tmpOut = [System.IO.Path]::GetTempFileName()
    $tmpErr = [System.IO.Path]::GetTempFileName()
    try {
        $proc = Start-Process -FilePath $Node -ArgumentList $argLine -WorkingDirectory $ProjectRoot -NoNewWindow -PassThru -RedirectStandardOutput $tmpOut -RedirectStandardError $tmpErr
        if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
            try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
            Write-WarnStep ("命令超时（{0} 秒），已终止，改走本地兜底" -f $TimeoutSec)
            return @{ Code = 124; Output = @('timeout') }
        }
        $out = @()
        if (Test-Path $tmpOut) { $out += @(Get-Content -LiteralPath $tmpOut -ErrorAction SilentlyContinue) }
        if (Test-Path $tmpErr) { $out += @(Get-Content -LiteralPath $tmpErr -ErrorAction SilentlyContinue) }
        if ($out) { $out | ForEach-Object { if ($_ -ne '') { Write-Host ("  {0}" -f $_) } } }
        return @{ Code = $proc.ExitCode; Output = @($out) }
    } catch {
        Write-WarnStep ("启动 adp 失败: {0}" -f $_.Exception.Message)
        return @{ Code = 1; Output = @($_.Exception.Message) }
    } finally {
        Remove-Item -LiteralPath $tmpOut, $tmpErr -Force -ErrorAction SilentlyContinue
    }
}

function Get-SafeProcessRows {
    try {
        return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            $_.Name -match '^(node|mihomo)\.exe$'
        } | Select-Object ProcessId, Name, ExecutablePath, CommandLine)
    } catch {
        Write-WarnStep ("枚举进程失败: {0}" -f $_.Exception.Message)
        return @()
    }
}

function Test-IsProjectNode($row) {
    if (-not $row) { return $false }
    $root = $ProjectRoot.ToLowerInvariant().Replace('/', '\')
    $cmd = ([string]$row.CommandLine).ToLowerInvariant().Replace('/', '\')
    $exe = ([string]$row.ExecutablePath).ToLowerInvariant().Replace('/', '\')
    if (-not $cmd -and -not $exe) { return $false }
    if ($cmd -and $cmd.Contains($root) -and ($cmd.Contains('server.cjs') -or $cmd.Contains('adp.cjs') -or $cmd.Contains('\ai-dev-proxy\') -or $cmd.Contains('computer-control.cjs'))) {
        return $true
    }
    if ($cmd -and $cmd.Contains($root) -and $row.Name -match '^node\.exe$') { return $true }
    return $false
}

function Test-IsProjectMihomo($row) {
    if (-not $row) { return $false }
    $root = $ProjectRoot.ToLowerInvariant().Replace('/', '\')
    $exe = ([string]$row.ExecutablePath).ToLowerInvariant().Replace('/', '\')
    $cmd = ([string]$row.CommandLine).ToLowerInvariant().Replace('/', '\')
    if ($exe -and $exe.Contains($root)) { return $true }
    if ($cmd -and $cmd.Contains($root)) { return $true }
    $runtimeHint = (Join-Path $ProjectRoot 'data').ToLowerInvariant().Replace('/', '\')
    if ($exe -and $exe.Contains($runtimeHint) -and $row.Name -match '^mihomo\.exe$') { return $true }
    return $false
}

function Read-JsonFile([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch {
        Write-WarnStep ("读取 JSON 失败（只读，未改文件）: {0}" -f $Path)
        return $null
    }
}

function Get-Prop($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Import-ProjectPorts {
    $ports = New-Object 'System.Collections.Generic.HashSet[int]'
    # 默认 mixed / controller / ui / AI 守护入口 / 探测端口。不纳入 7897（Clash Verge）或 17997（其它实验包），除非本机 settings 明确配置了它们。
    foreach ($p in @(17998, 19098, 19099, 19100, 19110)) { [void]$ports.Add($p) }
    $settings = Read-JsonFile $SettingsFile
    if ($settings) {
        foreach ($name in @('mixedPort', 'controllerPort', 'uiPort')) {
            $raw = Get-Prop $settings $name
            if ($null -ne $raw -and $raw -match '^\d+$') {
                $v = [int]$raw
                if ($v -ge 1 -and $v -le 65535) { [void]$ports.Add($v) }
            }
        }
        $guard = Get-Prop $settings 'aiGuard'
        if ($guard) {
            foreach ($name in @('port', 'probePort')) {
                $raw = Get-Prop $guard $name
                if ($null -ne $raw -and $raw -match '^\d+$') {
                    $v = [int]$raw
                    if ($v -ge 1 -and $v -le 65535) { [void]$ports.Add($v) }
                }
            }
        }
    }
    return $ports
}

function Test-TokenPointsToProject([string]$Token, $Ports) {
    if ([string]::IsNullOrWhiteSpace($Token) -or $null -eq $Ports) { return $false }
    $candidate = $Token.Trim()
    if ($candidate -match '^[A-Za-z][A-Za-z0-9+-]*=' ) {
        $candidate = $candidate.Substring($candidate.IndexOf('=') + 1).Trim()
    }
    $candidate = $candidate.Trim().Trim('"').Trim("'")
    $hostPattern = '127\.0\.0\.1|localhost|\[::1\]|::1'
    $port = $null
    if ($candidate -match ('(?i)^(?:https?|socks5h?|socks)://' + '(?:' + $hostPattern + ')' + '(?::(\d+))?(?:[/?#].*)?$')) {
        if ($Matches[1]) { $port = [int]$Matches[1] } else { $port = 80 }
    } elseif ($candidate -match ('(?i)^(?:' + $hostPattern + '):(\d+)$')) {
        $port = [int]$Matches[1]
    } else {
        return $false
    }
    return $Ports.Contains($port)
}

function Test-ValuePointsToProject([string]$Value, $Ports) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    $parts = @($Value -split '[;\s]+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    foreach ($part in $parts) {
        if (Test-TokenPointsToProject $part $Ports) { return $true }
    }
    return $false
}

function Get-ValueWithoutProjectPorts([string]$Value, $Ports) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    $kept = @()
    foreach ($part in @($Value -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
        if (-not (Test-TokenPointsToProject $part $Ports)) { $kept += $part }
    }
    return ($kept -join ';')
}

function Get-InternetSetting([string]$Name) {
    try {
        $item = Get-Item -LiteralPath $InternetKey -ErrorAction Stop
        if ($item.GetValueNames() -contains $Name) {
            return $item.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        }
    } catch {}
    return $null
}

function Test-SystemSnapshotSafe($System, $Ports) {
    if ($null -eq $System) { return $false }
    $server = $null
    $pac = $null
    $serverEntry = Get-Prop $System 'ProxyServer'
    $pacEntry = Get-Prop $System 'AutoConfigURL'
    if ($serverEntry -and $null -ne (Get-Prop $serverEntry 'value')) { $server = [string](Get-Prop $serverEntry 'value') }
    if ($pacEntry -and $null -ne (Get-Prop $pacEntry 'value')) { $pac = [string](Get-Prop $pacEntry 'value') }
    if (Test-ValuePointsToProject $server $Ports) { return $false }
    if (Test-ValuePointsToProject $pac $Ports) { return $false }
    return $true
}

function Get-SafeSystemSnapshot($Ports) {
    $app = Read-JsonFile $AppProxyFile
    if ($app) {
        $applied = [bool](Get-Prop $app 'applied')
        $pending = [bool](Get-Prop $app 'pending')
        $before = Get-Prop $app 'before'
        $system = $null
        if ($before) { $system = Get-Prop $before 'system' }
        if (($applied -or $pending) -and $system -and (Test-SystemSnapshotSafe $system $Ports)) {
            Write-Ok "只读采用 application-proxy.json 中的原始系统代理快照（文件本身不修改）"
            return $system
        }
        if (($applied -or $pending) -and $system -and -not (Test-SystemSnapshotSafe $system $Ports)) {
            Write-WarnStep "application-proxy.json 的 before 快照仍指向本项目端口，忽略该快照，改为直接清除"
        }
    }
    $win = Read-JsonFile $WinIntegrationFile
    if ($win) {
        $state = Get-Prop $win 'system'
        if ($state -and [bool](Get-Prop $state 'applied')) {
            $before = Get-Prop $state 'before'
            if ($before -and (Test-SystemSnapshotSafe $before $Ports)) {
                Write-Ok "只读采用 windows-integration.json 中的原始系统代理快照"
                return $before
            }
            if ($before -and -not (Test-SystemSnapshotSafe $before $Ports)) {
                Write-WarnStep "windows-integration.json 的 before 快照仍指向本项目端口，忽略该快照，改为直接清除"
            }
        }
    }
    return $null
}

function Get-SafeEnvSnapshot($Ports) {
    $map = @{}
    $found = $false
    $app = Read-JsonFile $AppProxyFile
    if ($app) {
        $before = Get-Prop $app 'before'
        $env = $null
        if ($before) { $env = Get-Prop $before 'env' }
        if ($env) {
            foreach ($p in $env.PSObject.Properties) {
                $val = $p.Value
                if (Test-ValuePointsToProject ([string]$val) $Ports) { continue }
                $map[$p.Name] = $val
                $found = $true
            }
            if ($found) { Write-Ok "只读采用 application-proxy.json 中的原始用户环境变量快照（文件本身不修改）" }
        }
    }
    if (-not $found) {
        $state = Read-JsonFile $UserEnvStateFile
        $backupPath = $null
        if ($state) { $backupPath = [string](Get-Prop $state 'backup') }
        if (-not $backupPath) {
            $backupRoot = Join-Path $ProjectRoot 'data\backups'
            if (Test-Path -LiteralPath $backupRoot) {
                $latest = Get-ChildItem -LiteralPath $backupRoot -Filter 'user-env-*.json' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
                if ($latest) { $backupPath = $latest.FullName }
            }
        }
        if ($backupPath -and (Test-Path -LiteralPath $backupPath)) {
            $backup = Read-JsonFile $backupPath
            $values = $null
            if ($backup) { $values = Get-Prop $backup 'values' }
            if ($values) {
                foreach ($p in $values.PSObject.Properties) {
                    $val = $p.Value
                    if (Test-ValuePointsToProject ([string]$val) $Ports) { continue }
                    $map[$p.Name] = $val
                    $found = $true
                }
                if ($found) { Write-Ok ("只读采用环境变量备份: {0}" -f $backupPath) }
            }
        }
    }
    if ($found) { return $map }
    return $null
}

function Get-SafeGitSnapshot($Ports) {
    $candidates = @()
    $backupSession = Join-Path $BackupDir 'computer-session.json'
    if (Test-Path -LiteralPath $backupSession) { $candidates += $backupSession }
    if (Test-Path -LiteralPath $SessionFile) { $candidates += $SessionFile }
    foreach ($path in $candidates) {
        $session = Read-JsonFile $path
        $before = $null
        if ($session) { $before = Get-Prop $session 'before' }
        $git = $null
        if ($before) { $git = Get-Prop $before 'git' }
        if ($git) {
            $map = @{}
            $usable = $true
            foreach ($key in $GitProxyKeys) {
                $val = Get-Prop $git $key
                if (Test-ValuePointsToProject ([string]$val) $Ports) { $usable = $false; break }
                $map[$key] = $val
            }
            if ($usable) {
                Write-Ok ("只读采用 {0} 中的 Git 原值（文件本身不修改）" -f $path)
                return $map
            }
            Write-WarnStep "computer-session 中的 Git 快照仍指向本项目端口，忽略该快照"
        }
    }
    $state = Read-JsonFile $GitStateFile
    if ($state -and [bool](Get-Prop $state 'applied')) {
        $before = Get-Prop $state 'before'
        if ($before) {
            $map = @{}
            $usable = $true
            foreach ($key in $GitProxyKeys) {
                $val = Get-Prop $before $key
                if (Test-ValuePointsToProject ([string]$val) $Ports) { $usable = $false; break }
                $map[$key] = $val
            }
            if ($usable) {
                Write-Ok "只读采用 git-proxy.json 中的 Git 原值（文件本身不修改）"
                return $map
            }
            Write-WarnStep "git-proxy.json 的 before 快照仍指向本项目端口，忽略该快照"
        }
    }
    return $null
}

function Set-InternetSettingValue([string]$Name, $Entry) {
    if ($null -eq $Entry -or -not [bool](Get-Prop $Entry 'exists')) {
        Remove-ItemProperty -LiteralPath $InternetKey -Name $Name -ErrorAction SilentlyContinue
        return
    }
    $kind = [string](Get-Prop $Entry 'kind')
    $value = Get-Prop $Entry 'value'
    if ($kind -eq 'DWord') {
        New-ItemProperty -LiteralPath $InternetKey -Name $Name -PropertyType DWord -Value ([int]$value) -Force | Out-Null
    } elseif ($kind -eq 'ExpandString') {
        New-ItemProperty -LiteralPath $InternetKey -Name $Name -PropertyType ExpandString -Value ([string]$value) -Force | Out-Null
    } else {
        New-ItemProperty -LiteralPath $InternetKey -Name $Name -PropertyType String -Value ([string]$value) -Force | Out-Null
    }
}

function Invoke-WinINetRefresh {
    if (-not ('AdpInternetSettings' -as [type])) {
        Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class AdpInternetSettings{[DllImport("wininet.dll")]public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int n);}'
    }
    # 39 = INTERNET_OPTION_SETTINGS_CHANGED, 37 = INTERNET_OPTION_REFRESH
    [void][AdpInternetSettings]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
    [void][AdpInternetSettings]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
}

function Invoke-EnvironmentBroadcast {
    if (-not ('AdpEnvironmentNotice' -as [type])) {
        Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class AdpEnvironmentNotice{[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr SendMessageTimeout(IntPtr h,uint m,UIntPtr w,string l,uint f,uint t,out UIntPtr r);}'
    }
    $result = [UIntPtr]::Zero
    [void][AdpEnvironmentNotice]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 100, [ref]$result)
}

function Get-GitGlobal([string]$Key) {
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    if (-not $git) { return $null }
    $out = & $git.Source @('config', '--global', '--get', $Key) 2>$null
    if ($LASTEXITCODE -eq 0) { return ([string]$out).Trim() }
    return $null
}

function Set-GitGlobal([string]$Key, $Value) {
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    if (-not $git) { throw '未找到 git.exe，无法改写全局 Git 代理' }
    if ($null -eq $Value -or [string]$Value -eq '') {
        & $git.Source @('config', '--global', '--unset', $Key) 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 5) { throw ("git config --global --unset {0} 失败，退出码 {1}" -f $Key, $LASTEXITCODE) }
        return
    }
    & $git.Source @('config', '--global', $Key, [string]$Value) 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ("git config --global {0} 失败，退出码 {1}" -f $Key, $LASTEXITCODE) }
}

function Write-CurrentProxyState($Ports) {
    $enable = Get-InternetSetting 'ProxyEnable'
    $server = Get-InternetSetting 'ProxyServer'
    $pac = Get-InternetSetting 'AutoConfigURL'
    Write-Host ("  系统代理 ProxyEnable={0}; ProxyServer={1}; AutoConfigURL={2}" -f $enable, $server, $pac)
    foreach ($scope in @('User', 'Process', 'Machine')) {
        foreach ($name in $UserEnvNames) {
            $val = [Environment]::GetEnvironmentVariable($name, $scope)
            if ($null -ne $val -and $val -ne '' -and (Test-ValuePointsToProject $val $Ports)) {
                Write-Host ("  {0} 环境变量 {1}={2}" -f $scope, $name, $val)
            }
        }
    }
    foreach ($key in $GitProxyKeys) {
        $val = Get-GitGlobal $key
        if ($val) { Write-Host ("  git {0}={1}" -f $key, $val) }
    }
}

function Repair-NetworkOffline($Ports) {
    $changed = $false
    $systemActions = @()
    $enable = Get-InternetSetting 'ProxyEnable'
    $server = Get-InternetSetting 'ProxyServer'
    $pac = Get-InternetSetting 'AutoConfigURL'
    $systemDirty = (Test-ValuePointsToProject ([string]$server) $Ports) -or (Test-ValuePointsToProject ([string]$pac) $Ports)
    $snapshot = $null
    if ($systemDirty) { $snapshot = Get-SafeSystemSnapshot $Ports }

    if ($systemDirty -and $snapshot) {
        $systemActions += '按只读快照还原系统代理（快照不含本项目端口）'
        if (-not $WhatIfPreferred) {
            foreach ($name in @('ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL')) {
                Set-InternetSettingValue $name (Get-Prop $snapshot $name)
            }
        }
        $changed = $true
    } elseif ($systemDirty) {
        if (Test-ValuePointsToProject ([string]$server) $Ports) {
            $kept = Get-ValueWithoutProjectPorts ([string]$server) $Ports
            if ([string]::IsNullOrWhiteSpace($kept)) {
                $systemActions += '清除指向本项目端口的 ProxyServer，并将 ProxyEnable=0'
                if (-not $WhatIfPreferred) {
                    Remove-ItemProperty -LiteralPath $InternetKey -Name 'ProxyServer' -ErrorAction SilentlyContinue
                    New-ItemProperty -LiteralPath $InternetKey -Name 'ProxyEnable' -PropertyType DWord -Value 0 -Force | Out-Null
                }
            } else {
                $systemActions += ("仅从 ProxyServer 去掉本项目端口，保留其它代理: {0}" -f $kept)
                if (-not $WhatIfPreferred) {
                    New-ItemProperty -LiteralPath $InternetKey -Name 'ProxyServer' -PropertyType String -Value $kept -Force | Out-Null
                }
            }
            $changed = $true
        }
        if (Test-ValuePointsToProject ([string]$pac) $Ports) {
            $systemActions += '清除指向本项目端口的 AutoConfigURL'
            if (-not $WhatIfPreferred) {
                Remove-ItemProperty -LiteralPath $InternetKey -Name 'AutoConfigURL' -ErrorAction SilentlyContinue
                $serverNow = Get-InternetSetting 'ProxyServer'
                if ([string]::IsNullOrWhiteSpace([string]$serverNow) -or (Test-ValuePointsToProject ([string]$serverNow) $Ports)) {
                    New-ItemProperty -LiteralPath $InternetKey -Name 'ProxyEnable' -PropertyType DWord -Value 0 -Force | Out-Null
                }
            }
            $changed = $true
        }
    } else {
        $systemActions += '系统代理未指向本项目端口，保持不动'
    }

    foreach ($msg in $systemActions) {
        if ($WhatIfPreferred) { Write-WarnStep ("DryRun：系统代理将执行 — {0}" -f $msg) } else { Write-Ok $msg }
    }

    $envSnapshot = Get-SafeEnvSnapshot $Ports
    $envTouched = $false
    $envPatch = @{}
    foreach ($scope in @('User', 'Process', 'Machine')) {
        foreach ($name in $UserEnvNames) {
            $current = [Environment]::GetEnvironmentVariable($name, $scope)
            $desired = $current
            $need = $false
            if ($scope -eq 'User' -and $envSnapshot -and $envSnapshot.ContainsKey($name)) {
                $snapVal = $envSnapshot[$name]
                if ($null -eq $snapVal -or [string]$snapVal -eq '') {
                    if (-not [string]::IsNullOrWhiteSpace([string]$current) -and ((Test-ValuePointsToProject ([string]$current) $Ports) -or ($current -ne $snapVal))) {
                        # 只在当前值指向本项目端口时按快照删除；若当前是用户其它代理则不动。
                        if (Test-ValuePointsToProject ([string]$current) $Ports) {
                            $desired = $null
                            $need = $true
                        }
                    }
                } else {
                    if (Test-ValuePointsToProject ([string]$current) $Ports) {
                        $desired = [string]$snapVal
                        $need = $true
                    }
                }
            } elseif (Test-ValuePointsToProject ([string]$current) $Ports) {
                $desired = $null
                $need = $true
            }
            if ($need) {
                $shown = $(if ($null -eq $desired -or $desired -eq '') { '(删除)' } else { $desired })
                if ($WhatIfPreferred) {
                    Write-WarnStep ("DryRun：将修改 {0} 环境变量 {1}: '{2}' -> {3}" -f $scope, $name, $current, $shown)
                } else {
                    [Environment]::SetEnvironmentVariable($name, $desired, $scope)
                    Write-Ok ("已修改 {0} 环境变量 {1}: '{2}' -> {3}" -f $scope, $name, $current, $shown)
                }
                $envTouched = $true
                $changed = $true
            }
        }
    }
    if ($envTouched -and -not $WhatIfPreferred) { Invoke-EnvironmentBroadcast }

    $gitSnapshot = Get-SafeGitSnapshot $Ports
    $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
    if (-not $gitCmd) {
        Write-WarnStep "未找到 git.exe，跳过 Git 代理检查"
    } else {
        foreach ($key in $GitProxyKeys) {
            $current = Get-GitGlobal $key
            $need = $false
            $desired = $null
            if (Test-ValuePointsToProject ([string]$current) $Ports) {
                $need = $true
                if ($gitSnapshot -and $gitSnapshot.ContainsKey($key) -and -not (Test-ValuePointsToProject ([string]$gitSnapshot[$key]) $Ports)) {
                    $desired = $gitSnapshot[$key]
                } else {
                    $desired = $null
                }
            }
            if ($need) {
                $shown = $(if ($null -eq $desired -or $desired -eq '') { '(清除)' } else { $desired })
                if ($WhatIfPreferred) {
                    Write-WarnStep ("DryRun：将修改 git {0}: '{1}' -> {2}" -f $key, $current, $shown)
                } else {
                    Set-GitGlobal $key $desired
                    Write-Ok ("已修改 git {0}: '{1}' -> {2}" -f $key, $current, $shown)
                }
                $changed = $true
            }
        }
    }

    if ($systemDirty) {
        if ($WhatIfPreferred) {
            Write-WarnStep "DryRun：将调用 InternetSetOption(SETTINGS_CHANGED / REFRESH) 刷新 WinINet"
        } else {
            Invoke-WinINetRefresh
            Write-Ok "已调用 InternetSetOption，使系统代理立即生效"
        }
    } elseif (-not $changed) {
        Write-Ok "本地兜底检查完成：没有指向本项目端口的残留代理"
    }

    return $changed
}

function Test-NetworkResidual($Ports) {
    $residual = @()
    $server = Get-InternetSetting 'ProxyServer'
    $pac = Get-InternetSetting 'AutoConfigURL'
    if (Test-ValuePointsToProject ([string]$server) $Ports) { $residual += ("系统代理 ProxyServer={0}" -f $server) }
    if (Test-ValuePointsToProject ([string]$pac) $Ports) { $residual += ("系统代理 AutoConfigURL={0}" -f $pac) }
    foreach ($scope in @('User', 'Process', 'Machine')) {
        foreach ($name in $UserEnvNames) {
            $val = [Environment]::GetEnvironmentVariable($name, $scope)
            if (Test-ValuePointsToProject ([string]$val) $Ports) { $residual += ("{0} 环境变量 {1}={2}" -f $scope, $name, $val) }
        }
    }
    foreach ($key in $GitProxyKeys) {
        $val = Get-GitGlobal $key
        if (Test-ValuePointsToProject $val $Ports) { $residual += ("git {0}={1}" -f $key, $val) }
    }
    return $residual
}

# ---------- 1) 终止本项目残留进程 ----------
Write-Step "扫描并终止本项目残留的 node / mihomo …"
try {
    $rows = Get-SafeProcessRows
    $targets = @()
    foreach ($row in $rows) {
        if ($row.Name -match '^node\.exe$' -and (Test-IsProjectNode $row)) { $targets += $row }
        elseif ($row.Name -match '^mihomo\.exe$' -and (Test-IsProjectMihomo $row)) { $targets += $row }
    }
    if (-not $targets.Count) {
        Write-Ok "未发现需要清理的本项目 node/mihomo 进程"
    } else {
        foreach ($row in $targets) {
            $summary = "PID $($row.ProcessId) $($row.Name)"
            if ($WhatIfPreferred) {
                Write-WarnStep ("DryRun：将终止 {0}" -f $summary)
                continue
            }
            try {
                Stop-Process -Id $row.ProcessId -Force -ErrorAction Stop
                Write-Ok ("已终止 {0}" -f $summary)
            } catch {
                Write-WarnStep ("终止失败 {0}: {1}" -f $summary, $_.Exception.Message)
            }
        }
        Start-Sleep -Seconds 1
    }
} catch {
    Write-WarnStep ("进程清理阶段异常: {0}" -f $_.Exception.Message)
}

# ---------- 2) 归位事务锁（保留网络备份与住宅配置） ----------
Write-Step "归位卡死的全机代理事务锁（保留 application-proxy.json / settings.json）…"
try {
    if (-not $WhatIfPreferred) {
        New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
    } else {
        Write-WarnStep ("DryRun：将创建备份目录 {0}" -f $BackupDir)
    }

    foreach ($keep in @($AppProxyFile, $SettingsFile)) {
        if (Test-Path $keep) {
            Write-Ok ("保留不改: {0}" -f $keep)
        } else {
            Write-WarnStep ("未找到（跳过）: {0}" -f $keep)
        }
    }

    if (Test-Path $SessionFile) {
        $backupSession = Join-Path $BackupDir 'computer-session.json'
        if ($WhatIfPreferred) {
            Write-WarnStep ("DryRun：将备份并重置 {0}" -f $SessionFile)
        } else {
            Copy-Item -Force $SessionFile $backupSession
            $reset = @{
                phase = 'off'
                restoredAt = (Get-Date).ToUniversalTime().ToString('o')
                rescuedBy = 'force-rescue-home'
                note = '急救脚本归位；原始内容见同目录备份'
                conflicts = @()
            }
            ($reset | ConvertTo-Json -Depth 5) | Set-Content -Encoding UTF8 $SessionFile
            Write-Ok ("已备份并重置 computer-session.json -> {0}" -f $backupSession)
        }
    } else {
        Write-Ok "无 computer-session.json，无需归位"
    }

    if (Test-Path $IntentFile) {
        try {
            $intent = Get-Content -Raw $IntentFile | ConvertFrom-Json
            if ($intent.intent -eq 'stopped') {
                if ($WhatIfPreferred) {
                    Write-WarnStep "DryRun：将清除 intent.json 中的 stopped 标记"
                } else {
                    Copy-Item -Force $IntentFile (Join-Path $BackupDir 'intent.json')
                    $next = @{ intent = 'unknown'; reason = 'force-rescue-home cleared stopped'; at = (Get-Date).ToUniversalTime().ToString('o') }
                    ($next | ConvertTo-Json -Depth 5) | Set-Content -Encoding UTF8 $IntentFile
                    Write-Ok "已清除错误的 stopped 意图标记（看门狗可再次拉起）"
                }
            } else {
                Write-Ok ("当前意图为 '{0}'，无需清除 stopped" -f $intent.intent)
            }
        } catch {
            Write-WarnStep ("读取 intent.json 失败: {0}" -f $_.Exception.Message)
        }
    } else {
        Write-Ok "无 intent.json"
    }
} catch {
    Write-WarnStep ("事务锁归位异常: {0}" -f $_.Exception.Message)
}

# ---------- 3) 重置系统代理 / 环境变量 / Git 代理到直连（可离线） ----------
Write-Step "准备离线还原系统代理、用户环境变量、Git 代理…"
$ProjectPorts = Import-ProjectPorts
Write-Ok ("本项目将识别的本地端口: {0}" -f ((@($ProjectPorts) | Sort-Object) -join ', '))
Write-Host "当前残留（还原前）："
Write-CurrentProxyState $ProjectPorts

# 先尽力调用现有 adp 还原（仅本地读写快照与注册表，不访问控制器/外网）。
# 缺口：全机代理快照在 application-proxy.json / computer-session.json，不在这三个命令的状态文件里；
# 无快照或快照本身仍指向 127.0.0.1:本项目端口时会抛错或还原失败；本脚本原先会吞掉错误。
# 因此无论 adp 是否成功，后面都必须再跑纯 PowerShell 兜底并校验。
if ($Node) {
    Write-Step "尝试调用项目现有还原命令（最多等待 30 秒，失败不阻断兜底）…"
    try { $null = Invoke-Adp @('system-proxy', 'restore') -TimeoutSec 30 } catch { Write-WarnStep ("system-proxy restore: {0}" -f $_.Exception.Message) }
    try { $null = Invoke-Adp @('user-env', 'restore') -TimeoutSec 30 } catch { Write-WarnStep ("user-env restore: {0}" -f $_.Exception.Message) }
    try { $null = Invoke-Adp @('git-proxy', 'restore') -TimeoutSec 30 } catch { Write-WarnStep ("git-proxy restore: {0}" -f $_.Exception.Message) }
} else {
    Write-WarnStep "跳过 adp restore：没有可用的 node.exe，直接进入本地兜底"
}

Write-Step "执行纯本地兜底（注册表 / 用户环境变量 / git config，不依赖 mihomo 或外网）…"
try {
    $null = Repair-NetworkOffline $ProjectPorts
} catch {
    Write-WarnStep ("本地兜底过程出现异常，将继续校验: {0}" -f $_.Exception.Message)
}

Write-Host "校验（还原后）："
Write-CurrentProxyState $ProjectPorts
$residual = @()
if (-not $WhatIfPreferred) { $residual = @(Test-NetworkResidual $ProjectPorts) }
if ($WhatIfPreferred) {
    Write-WarnStep "DryRun：未改动系统代理/环境变量/Git 代理，因此不把当前残留当作失败。"
} elseif ($residual.Count) {
    Write-Fail "仍检测到指向本项目本地端口的代理残留："
    foreach ($item in $residual) { Write-Fail ("  - {0}" -f $item) }
} else {
    Write-Ok "校验通过：系统代理、用户环境变量、Git 代理均已不再指向本项目本地端口。"
}

# ---------- 4) 按顺序拉起内核与面板 ----------
if (-not $Node) {
    Write-WarnStep "未找到 node.exe，跳过 ready / ui。网络兜底已执行；安装 Node.js 20+ 后可再运行本脚本拉起服务。"
} else {
    Write-Step "拉起内核：node cli/adp.cjs ready"
    $ready = Invoke-Adp @('ready')
    if (-not $WhatIfPreferred -and $ready.Code -ne 0) {
        Write-WarnStep "ready 未完全成功，仍尝试拉起面板以便你查看诊断"
    }

    Write-Step "拉起面板：node cli/adp.cjs ui"
    $ui = Invoke-Adp @('ui')
    if (-not $WhatIfPreferred -and $ui.Code -ne 0) {
        Write-Fail "面板拉起失败，请查看 data/logs/daemon.log"
    }
}

# ---------- 5) 诊断提示 ----------
Write-Host ""
Write-Host "==== 急救后请按此核对 ====" -ForegroundColor Magenta
Write-Host "1. 浏览器应打开本机面板（默认 http://127.0.0.1:19099/ ）。"
Write-Host "2. 若提示 AI 守护仍为 Locked，或住宅出口 IP 已变化："
Write-Host "   - 打开首页「我的网络」卡片中的「配置或更换独立 IP」，核对/更新认可出口后点「保存并应用独立 IP」；"
Write-Host "   - 然后在同一页展开「单独检测或暂停 AI 专线」，点击「重新检测并连接 AI」；"
Write-Host "   - 也可进入「AI 出口守护」页：先「检测」，连续稳定后点「确认恢复受保护连接」（按钮：恢复）。"
Write-Host "3. 全机代理请用项目根目录「启动网络助手.cmd」（管理员），不要强行绕过 expectedIp 校验。"
Write-Host "4. Fail-Closed 仍然有效：出口未核对前不会放行 AI 流量，也不会回退普通机场。"
Write-Host ("5. 本次备份目录: {0}" -f $BackupDir)
Write-Host "6. application-proxy.json 与 settings.json 未被本脚本修改。"
Write-Host ""
if ($WhatIfPreferred) {
    Write-WarnStep "DryRun 结束：未对系统做任何修改。"
} else {
    Write-Ok "急救流程结束。若面板打不开，把 data/logs/daemon.log 末尾发回继续排查。"
}

if (-not $WhatIfPreferred) {
    Write-Host ""
    Write-Host "按任意键退出…"
    try { $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown') } catch { Start-Sleep -Seconds 2 }
}

# Dirty-run residual should surface as a non-zero exit after the pause prompt.
if (-not $WhatIfPreferred -and $residual.Count) { exit 2 }
