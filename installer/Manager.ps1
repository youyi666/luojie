param(
    [ValidateSet('Install','Launch','Auto','Check','Pending','ApplyNow','SilentUpdate','Uninstall')][string]$Action='Launch',
    [switch]$Quiet, [switch]$Automatic, [switch]$AllowActiveProxy
)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$version='@VERSION@'
$publisher='@KEY@'
$digest='@DIGEST@'
$homeDir=[Environment]::GetFolderPath('LocalApplicationData')
$programs=[Environment]::GetFolderPath('Programs')
$desktop=[Environment]::GetFolderPath('DesktopDirectory')
$registry='HKCU:\Software\Microsoft\Windows\CurrentVersion'
$lab=$env:LUOJIE_INSTALL_TEST
if ($lab) {
    if ($lab -notmatch '^[a-f0-9]{32}$') { throw 'Invalid test id' }
    $homeDir=Join-Path ([IO.Path]::GetTempPath()) "LuoJieLab-$lab"
    $programs=$desktop=$homeDir
    $registry="HKCU:\Software\LuoJieLab-$lab"
}
$root=Join-Path $homeDir 'LuoJieDesktop'
$app="$root\app"
$manager="$root\Manager.ps1"
$saved="$root\saved-data"
$status="$root\client-update.json"
$record="$registry\Uninstall\LuoJieDesktop"
$run="$registry\Run"
$shell=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$options='-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+$manager+'" -Action '
$manifest='luojie-win-x64.json'
$cache="$root\download"
$utf8=[Text.UTF8Encoding]::new($false)
$ui=(!$Quiet -and $Action -notin 'Auto','SilentUpdate')
if ($ui) { Add-Type -AssemblyName System.Windows.Forms }

function Assert-PlainPath($Path) {
    if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "不支持链接目录或文件：$Path"
    }
}
function Assert-PlainTree($Path) {
    Assert-PlainPath $Path
    foreach ($item in [IO.Directory]::EnumerateFileSystemEntries($Path)) {
        $attr=[IO.File]::GetAttributes($item)
        if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw "请先检查链接：$item" }
        if ($attr -band [IO.FileAttributes]::Directory) { Assert-PlainTree $item }
    }
}
function Invoke-FileOperation([scriptblock]$Operation) {
    # Scanners may retain a file handle after node.exe and the tray exit.
    # Retry only filesystem failures and keep each operation idempotent.
    for ($attempt=0; ; $attempt++) {
        try { & $Operation; return }
        catch {
            $cause=$_.Exception.GetBaseException()
            if ($attempt -ge 20 -or ($cause -isnot [IO.IOException] -and $cause -isnot [UnauthorizedAccessException])) { throw }
            Start-Sleep -Milliseconds 400
        }
    }
}
function Move-ClientDirectory($From,$To) {
    foreach ($item in $From,$To) {
        if (![IO.Path]::GetFullPath($item).StartsWith("$root\",[StringComparison]::OrdinalIgnoreCase)) { throw '无效的安装路径。' }
        Assert-PlainPath $item
    }
    if ([IO.Directory]::Exists($To)) { throw "目标已存在：$To" }
    Invoke-FileOperation { [IO.Directory]::Move($From,$To) }
}
function Remove-WorkDirectory($Path) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    $full=[IO.Path]::GetFullPath($Path)
    if ([IO.Path]::GetDirectoryName($full) -ne $root -or [IO.Path]::GetFileName($full) -notmatch '^(work-[a-f0-9]{32}|previous|download)$') {
        throw '工作目录校验失败'
    }
    if (Test-Path -LiteralPath "$full\data") { throw '此目录仍有配置，已保留。' }
    Assert-PlainTree $full
    Invoke-FileOperation { if ([IO.Directory]::Exists($full)) { [IO.Directory]::Delete($full,$true) } }
}
function Write-AtomicText($Path,$Text) {
    Assert-PlainPath $Path
    $temp="$Path.$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($temp,$Text,$utf8)
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp,$Path,"$temp.bak"); [IO.File]::Delete("$temp.bak") }
    else { [IO.File]::Move($temp,$Path) }
}
function Write-UpdateState($State,$Latest='',$Detail='') {
    $info=@{state=$State; latest=$Latest; checkedAt=[DateTime]::UtcNow.ToString('o')}
    if ($Detail) {
        $clean=([string]$Detail -replace '[\x00-\x1F\r\n]+',' ').Trim()
        if ($clean.Length -gt 180) { $clean=$clean.Substring(0,180) }
        if ($clean) { $info.detail=$clean }
    }
    Write-AtomicText $status ($info | ConvertTo-Json -Compress)
}
function Read-LocalJson($Path) {
    if (![IO.File]::Exists($Path)) { return }
    Assert-PlainPath $Path
    return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json)
}
function Get-InstalledProcesses {
    Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='mihomo.exe' OR Name='LuoJie.Tray.exe'" |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath -eq "$app\bin\$($_.Name)" }
}
function Test-LocalPort([int]$Port) {
    $client=[Net.Sockets.TcpClient]::new()
    try {
        $ar=$client.BeginConnect('127.0.0.1',$Port,$null,$null)
        if (!$ar.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($ar)
        return $true
    } catch { return $false }
    finally { $client.Dispose() }
}
function Test-NetworkOwned {
    $dir="$app\data\state"
    $windows=(Read-LocalJson "$dir\windows-integration.json").system
    $apps=Read-LocalJson "$dir\application-proxy.json"
    $session=Read-LocalJson "$dir\computer-session.json"
    $settings=Read-LocalJson "$app\data\settings.json"
    return ($windows.applied -or $windows.pending -or $apps.applied -or $apps.pending -or
        $settings.fullComputer -or $session.phase -in 'starting','on','recovery' -or
        (Test-Path -LiteralPath "$dir\pending-change.json") -or (Test-Path -LiteralPath "$dir\core-swap.json"))
}
function Test-UpgradeBlockingState {
    $dir="$app\data\state"
    $windows=(Read-LocalJson "$dir\windows-integration.json").system
    $apps=Read-LocalJson "$dir\application-proxy.json"
    $session=Read-LocalJson "$dir\computer-session.json"
    $settings=Read-LocalJson "$app\data\settings.json"
    return ($windows.pending -or $apps.pending -or
        $settings.fullComputer -or $session.phase -in 'starting','on','recovery' -or
        (Test-Path -LiteralPath "$dir\pending-change.json") -or (Test-Path -LiteralPath "$dir\core-swap.json"))
}
function Stop-ClientForUpgrade {
    $workers=@(Get-InstalledProcesses)
    foreach ($worker in ($workers | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*resident.cjs*' })) {
        $p=Get-Process -Id $worker.ProcessId -ErrorAction SilentlyContinue
        if ($p -and $p.Path -eq $worker.ExecutablePath -and [Math]::Abs(($p.StartTime-$worker.CreationDate).TotalSeconds) -lt 1) {
            try { $p.Kill(); [void]$p.WaitForExit(3000) } catch {}
        }
    }
    if ($workers.Name -contains 'mihomo.exe') {
        $prev=$ErrorActionPreference
        $ErrorActionPreference='Continue'
        try {
            Push-Location $app
            & "$app\bin\node.exe" -e "const s=require('./src/settings.cjs'),m=require('./src/mihomo.cjs');m.stop(s.loadSettings(),{force:true,preserveIntent:true}).catch(()=>process.exit(1));" 2>$null | Out-Null
        } finally {
            Pop-Location
            $ErrorActionPreference=$prev
        }
        $deadline=(Get-Date).AddSeconds(3)
        while ((Get-Date) -lt $deadline -and (@(Get-InstalledProcesses | Where-Object { $_.Name -eq 'mihomo.exe' }).Count -gt 0)) {
            Start-Sleep -Milliseconds 200
        }
    }
    foreach ($worker in @(Get-InstalledProcesses)) {
        $p=Get-Process -Id $worker.ProcessId -ErrorAction SilentlyContinue
        if ($p -and $p.Path -eq $worker.ExecutablePath -and [Math]::Abs(($p.StartTime-$worker.CreationDate).TotalSeconds) -lt 1) {
            try { $p.Kill(); [void]$p.WaitForExit(3000) } catch {}
        }
    }
    $waitUntil=(Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $waitUntil -and @(Get-InstalledProcesses).Count -gt 0) {
        Start-Sleep -Milliseconds 250
    }
    if (@(Get-InstalledProcesses).Count -gt 0) { throw '仍有络阶进程未退出，已取消安装。' }
}
function Restart-ClientAfterUpgrade([switch]$Silent) {
    if ($lab) { return }
    $savedNodeEnvProxy=$env:NODE_USE_ENV_PROXY
    $env:NODE_USE_ENV_PROXY=$null
    try {
        $startup=(Read-LocalJson "$app\data\state\windows-integration.json").startup
        if (($Silent -or $startup.applied) -and [IO.File]::Exists("$app\src\resident.cjs") -and [IO.File]::Exists("$app\bin\node.exe")) {
            Start-Process -FilePath "$app\bin\node.exe" -ArgumentList @("""$app\src\resident.cjs""") -WorkingDirectory $app -WindowStyle Hidden | Out-Null
        }
        if ([Environment]::UserInteractive -and [IO.File]::Exists("$app\bin\LuoJie.Tray.exe")) {
            Start-Process -FilePath "$app\bin\LuoJie.Tray.exe" -WorkingDirectory $app -WindowStyle Hidden | Out-Null
        }
        if (!$Silent) { Start-Client }
    } finally {
        if ($null -ne $savedNodeEnvProxy) { $env:NODE_USE_ENV_PROXY=$savedNodeEnvProxy }
    }
}
function Set-ClientLinks([switch]$Remove) {
    $wsh=New-Object -ComObject WScript.Shell
    $links=@{
        "$desktop\络阶.lnk"='Launch'
        "$programs\络阶网络助手.lnk"='Launch'
        "$programs\络阶 - 检查客户端更新.lnk"='Check'
        "$programs\络阶 - 卸载.lnk"='Uninstall'
    }
    foreach ($file in $links.Keys) {
        Assert-PlainPath $file
        # WScript.Shell uses the system ANSI code page for the .lnk filename.
        $temp=Join-Path $root ([guid]::NewGuid().ToString('N')+'.lnk')
        try {
            $arguments=$options+$links[$file]
            if ([IO.File]::Exists($file)) {
                [IO.File]::Copy($file,$temp)
                $existing=$wsh.CreateShortcut($temp)
                if ($existing.TargetPath -ne $shell -or $existing.Arguments -ne $arguments) {
                    if ($Remove) { continue }
                    throw "已有其他程序的同名快捷方式，未覆盖：$file"
                }
                if ($Remove) { [IO.File]::Delete($file) }
                continue
            }
            if ($Remove) { continue }
            $shortcut=$wsh.CreateShortcut($temp)
            $shortcut.TargetPath=$shell
            $shortcut.Arguments=$arguments
            $shortcut.WorkingDirectory=$root
            $shortcut.IconLocation="$app\LuoJie.ico,0"
            $shortcut.Save()
            [IO.File]::Copy($temp,$file)
        } finally { [IO.File]::Delete($temp) }
    }
}
function Register-Client {
    $uninstall='"'+$shell+'" '+$options+'Uninstall'
    $auto='"'+$shell+'" '+$options+'Auto'
    $existing=(Get-ItemProperty -LiteralPath $record -ErrorAction SilentlyContinue)
    $previous=(Get-ItemProperty -LiteralPath $run -ErrorAction SilentlyContinue).LuoJieClientUpdate
    if (($existing -and $existing.InstallLocation -ne $root) -or ($previous -and $previous -ne $auto)) { throw '已有其他安装记录，未覆盖。' }
    Set-ClientLinks
    foreach ($key in $record,$run) { if (!(Test-Path -LiteralPath $key)) { [void](New-Item -Path $key -Force) } }
    $properties=@{DisplayName='络阶网络助手';DisplayVersion=$version;InstallLocation=$root;DisplayIcon="$app\LuoJie.ico";UninstallString=$uninstall}
    foreach ($name in $properties.Keys) { Set-ItemProperty -LiteralPath $record -Name $name -Value $properties[$name] }
    Set-ItemProperty -LiteralPath $run -Name LuoJieClientUpdate -Value $auto
}
function Unregister-Client {
    Set-ClientLinks -Remove
    if ((Get-ItemProperty -LiteralPath $record -ErrorAction SilentlyContinue).InstallLocation -eq $root) {
        Remove-Item -LiteralPath $record
    }
    $entries=Get-ItemProperty -LiteralPath $run -ErrorAction SilentlyContinue
    if ($entries.LuoJieClientUpdate -eq ('"'+$shell+'" '+$options+'Auto')) {
        Remove-ItemProperty -LiteralPath $run -Name LuoJieClientUpdate
    }
    $startup='powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$app+'\scripts\start-resident.ps1"'
    if ($entries.YouyiWorksLuoJie -eq $startup) { Remove-ItemProperty -LiteralPath $run -Name YouyiWorksLuoJie }
}
function Assert-Client($Folder) {
    $result=& $shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$Folder\scripts\launch-client.ps1" -CheckOnly
    if ($LASTEXITCODE -ne 0 -or !($result | ConvertFrom-Json).portable) { throw '客户端未通过运行环境校验。' }
}
function Install-Client {
    $current=Read-LocalJson "$app\portable.json"
    if ($current) {
        if ([version]$version -lt [version]$current.version) { throw '已安装的版本更新，已拒绝降级。' }
        if ($Automatic -and [version]$version -eq [version]$current.version) { return }
        if ((Get-InstalledProcesses) -or $(if ($AllowActiveProxy) { Test-UpgradeBlockingState } else { Test-NetworkOwned })) { throw '请先还原代理并退出络阶，或在下次登录时更新。' }
    } elseif (Test-Path -LiteralPath $app) { throw '安装目录不属于络阶，已保留。' }
    $zip="$PSScriptRoot\client.zip"
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $digest) { throw '安装包损坏，请重新获取。' }
    $work=Join-Path $root ('work-'+[guid]::NewGuid().ToString('N'))
    $candidate="$work\LuoJie"
    [void][IO.Directory]::CreateDirectory($work)
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($zip,$work)
        [IO.File]::Copy("$PSScriptRoot\LuoJie.ico","$candidate\LuoJie.ico")
        if ((Read-LocalJson "$candidate\portable.json").version -ne $version) { throw '版本信息不匹配。' }
        Assert-Client $candidate
        if ($current -and ((Get-InstalledProcesses) -or $(if ($AllowActiveProxy) { Test-UpgradeBlockingState } else { Test-NetworkOwned }))) { throw '安装期间检测到网络正在使用。' }
        $previous="$root\previous"
        if (Test-Path -LiteralPath $previous) { throw '上次切换未完成，请先检查 previous 目录。' }
        if ($current -and (Test-Path -LiteralPath $saved)) { throw '存在两份配置，已保留。' }
        $data=if ($current) { "$previous\data" } else { $saved }
        $reuse=$current -or [IO.Directory]::Exists($saved)
        if ($reuse) { Move-ClientDirectory "$candidate\data" "$work\stock" }
        $moved=$false
        $swapped=$false
        $attached=$false
        try {
            if ($current) { Move-ClientDirectory $app $previous; $moved=$true }
            Move-ClientDirectory $candidate $app
            $swapped=$true
            if ($reuse) {
                Move-ClientDirectory $data "$app\data"
                $attached=$true
                # Do not silently downgrade an already verified independent core update.
                if ($current -and [IO.File]::Exists("$app\data\state\core-approvals.dpapi") -and
                    (Get-FileHash "$previous\bin\mihomo.exe").Hash -ne $current.files.'bin/mihomo.exe') {
                    [IO.File]::Copy("$previous\bin\mihomo.exe","$app\bin\mihomo.exe",$true)
                }
                Assert-Client $app
            }
            Register-Client
            [IO.File]::Copy($PSCommandPath,"$root\Manager.new",$true)
            if ([IO.File]::Exists($manager)) { [IO.File]::Replace("$root\Manager.new",$manager,"$work\Manager.old") }
            else { [IO.File]::Move("$root\Manager.new",$manager) }
        } catch {
            if ($attached) { Move-ClientDirectory "$app\data" $data }
            if ($swapped) { Move-ClientDirectory $app $candidate }
            if ($moved) { Move-ClientDirectory $previous $app }
            if (!$current) { Unregister-Client }
            elseif ((Get-ItemProperty -LiteralPath $record -ErrorAction SilentlyContinue).InstallLocation -eq $root) {
                Set-ItemProperty -LiteralPath $record -Name DisplayVersion -Value $current.version
            }
            throw
        }
        if ($moved) { Remove-WorkDirectory $previous }
        [IO.File]::Delete("$root\install-error.txt")
        Write-UpdateState 'installed' $version
    } finally { Remove-WorkDirectory $work }
}
function Uninstall-Client {
    if ($ui -and [Windows.Forms.MessageBox]::Show("将卸载络阶，保留此账户的订阅、设置和恢复记录。重新安装时自动接回。"+[Environment]::NewLine+$saved,'卸载络阶','OKCancel','Question') -ne 'OK') { return }
    if (!(Test-Path -LiteralPath "$app\portable.json") -or (Test-Path -LiteralPath $saved)) { throw '无法确认安装目录，未卸载。' }
    if (Test-NetworkOwned) { throw '请先在络阶中还原代理接入和全机接管，再卸载。' }
    if (!$lab -and (Test-Path -LiteralPath "$app\data\state\core-schedule.json")) {
        & $shell -NoProfile -ExecutionPolicy Bypass -File "$app\scripts\install-core-update.ps1" -Uninstall
        if ($LASTEXITCODE) { throw '请先移除本安装的内核升级任务。' }
    }
    $workers=@(Get-InstalledProcesses)
    foreach ($worker in $workers) {
        if ($worker.Name -eq 'node.exe' -and !$worker.CommandLine.Contains("$app\src\server.cjs") -and !$worker.CommandLine.Contains("$app\src\resident.cjs")) {
            throw '络阶还有其他任务正在运行，请稍后再试。'
        }
    }
    if ($workers.Name -contains 'mihomo.exe') {
        & "$app\bin\node.exe" "$app\cli\adp.cjs" stop | Out-Null
        if ($LASTEXITCODE -or (Get-InstalledProcesses).Name -contains 'mihomo.exe') { throw '网络内核仍有依赖，请先停用后重试。' }
    }
    foreach ($worker in ($workers | Sort-Object { if ($_.CommandLine -like '*resident.cjs*') {0} else {1} })) {
        if ($worker.Name -eq 'mihomo.exe') { continue }
        $p=Get-Process -Id $worker.ProcessId -ErrorAction SilentlyContinue
        if ($p -and $p.Path -eq $worker.ExecutablePath -and [Math]::Abs(($p.StartTime-$worker.CreationDate).TotalSeconds) -lt 1) {
            $p.Kill()
            [void]$p.WaitForExit(5000)
        }
    }
    if ((Get-InstalledProcesses) -or (Test-NetworkOwned)) { throw '络阶仍在运行或有待恢复的设置，已保留。' }
    Assert-PlainTree $app
    if (Test-Path -LiteralPath "$root\previous") { throw '请先处理未完成的升级。' }
    Move-ClientDirectory $app "$root\previous"
    try { Move-ClientDirectory "$root\previous\data" $saved }
    catch { Move-ClientDirectory "$root\previous" $app; throw }
    Unregister-Client
    Remove-WorkDirectory "$root\previous"
    Remove-WorkDirectory $cache
    [IO.File]::Delete($status)
    [IO.File]::Delete($manager)
    if ($ui) { [void][Windows.Forms.MessageBox]::Show("已卸载。配置保存在 $saved",'络阶') }
}
function Read-SignedRelease($File) {
    if ((Get-Item -LiteralPath $File).Length -gt 16384) { throw '更新清单过大。' }
    $envelope=Read-LocalJson $File
    $bytes=[Convert]::FromBase64String($envelope.payload)
    $rsa=[Security.Cryptography.RSACryptoServiceProvider]::new()
    try {
        $rsa.PersistKeyInCsp=$false
        $rsa.FromXmlString($publisher)
        if (!$rsa.VerifyData($bytes,'SHA256',[Convert]::FromBase64String($envelope.signature))) { throw '更新签名无效。' }
    } finally { $rsa.Dispose() }
    $release=$utf8.GetString($bytes) | ConvertFrom-Json
    if ($release.product -cne 'LuoJie-win-x64' -or $release.version -notmatch '^\d+\.\d+\.\d+$' -or
        $release.sha256 -notmatch '^[a-f0-9]{64}$' -or $release.size -lt 1 -or $release.size -gt 268435456) { throw '更新清单无效。' }
    return $release
}
function Get-ReleaseAsset($Source,$Name,$Destination) {
    if ($Source -eq 'github') {
        $url='https://github.com/youyi666/luojie/releases/latest/download/'+$Name
        $directOk=$false
        $directErr=''
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Destination -TimeoutSec 120
            if ([IO.File]::Exists($Destination) -and (Get-Item -LiteralPath $Destination).Length -gt 0) { $directOk=$true }
        } catch {
            $directErr=$_.Exception.Message
            if ([IO.File]::Exists($Destination)) { try { [IO.File]::Delete($Destination) } catch {} }
        }
        if ($directOk) { return }
        $proxySettings=Read-LocalJson "$app\data\settings.json"
        $proxyPort=if ($proxySettings -and $proxySettings.mixedPort) { [int]$proxySettings.mixedPort } else { 17998 }
        if (Test-LocalPort $proxyPort) {
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $url -Proxy "http://127.0.0.1:$proxyPort" -OutFile $Destination -TimeoutSec 120
                if ([IO.File]::Exists($Destination) -and (Get-Item -LiteralPath $Destination).Length -gt 0) { $directOk=$true }
            } catch {
                if (!$directErr) { $directErr=$_.Exception.Message }
                if ([IO.File]::Exists($Destination)) { try { [IO.File]::Delete($Destination) } catch {} }
            }
        }
        if ($directOk) { return }
        $gh=Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe'
        if ([IO.File]::Exists($gh)) {
            $prev=$ErrorActionPreference
            $ErrorActionPreference='Continue'
            try { $output=& $gh release download --repo youyi666/luojie --pattern $Name --output $Destination 2>&1 }
            finally { $ErrorActionPreference=$prev }
            if ($LASTEXITCODE -eq 0) { return }
            $text=(($output | ForEach-Object { $_.ToString() }) -join ' ').Trim()
            if ($text -match '401|Bad credentials|not logged into|auth login|token') {
                throw '无法连接 GitHub 发布源，请检查网络或使用本地 updates 目录更新。'
            }
            if ($text -match 'connect|timeout|EOF|TLS|lookup|proxy|network') {
                throw '无法连接 GitHub 发布源，请检查网络或代理状态后重试。'
            }
        }
        if ($directErr -match '404') { throw 'GitHub 发布源暂未找到该版本文件。' }
        throw '无法连接 GitHub 发布源，请检查网络或使用本地 updates 目录更新。'
    } elseif ($Source -match '^https://') {
        Invoke-WebRequest -UseBasicParsing -Uri ($Source.TrimEnd('/')+'/'+$Name) -OutFile $Destination -TimeoutSec 120 -MaximumRedirection 0
    } else {
        if ($Source -notmatch '^(?:[a-z]:\\|\\\\)') { throw '更新源只支持 HTTPS 或 Windows 绝对路径。' }
        $sourceFile=Join-Path $Source $Name
        if (![IO.File]::Exists($sourceFile)) { throw "本地更新源缺少文件：$Name" }
        [IO.File]::Copy($sourceFile,$Destination)
    }
}
function Remove-CachedInstaller($Release) {
    # Windows may retain a running image briefly after process exit. Never turn
    # a successful upgrade into a failure just because the cache is still busy.
    $file="$cache\$($Release.sha256).exe"
    for ($i=0; $i -lt 4; $i++) {
        try { [IO.File]::Delete($file); return }
        catch [IO.IOException] { Start-Sleep -Milliseconds 250 }
        catch [UnauthorizedAccessException] { return }
    }
}
function Invoke-VerifiedSetup($Release, [switch]$ApplyNow, [switch]$Silent) {
    # Keep the verified bytes locked against replacement until setup exits.
    $Installer="$cache\$($Release.sha256).exe"
    Assert-PlainPath $Installer
    $stream=[IO.File]::Open($Installer,'Open','Read','Read')
    $disposed=$false
    try {
        if ($stream.Length -ne $Release.size -or (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ne $Release.sha256) { throw '更新包校验失败。' }
        if ($ApplyNow) {
            if (Test-UpgradeBlockingState) {
                if ($Silent) {
                    Write-UpdateState 'pending' $Release.version '全机接管或网络变更期间已暂缓自动更新，空闲后将自动安装'
                    return '新版已下载，将在全机接管关闭或网络空闲后自动安装。'
                }
                throw '请先关闭「全机接管」或等待当前网络变更完成后再更新。'
            }
            $wasRunning=[bool](Get-InstalledProcesses)
            if ($wasRunning) {
                Start-Sleep -Milliseconds 600
                Stop-ClientForUpgrade
            }
            $child=Start-Process -FilePath $Installer -ArgumentList '--apply-now' -WindowStyle Hidden -PassThru -Wait
            $installOk=$false
            try {
                $installOk=($child.ExitCode -eq 0 -and (Read-LocalJson "$app\portable.json").version -eq $Release.version)
            } finally { $child.Dispose() }
            $stream.Dispose(); $disposed=$true
            if (!$installOk) {
                if ($wasRunning) { Restart-ClientAfterUpgrade -Silent:$Silent }
                throw '新版未能安装，已恢复原版本并重新启动。'
            }
            [IO.File]::Delete("$cache\$manifest")
            Remove-CachedInstaller $Release
            if ($wasRunning -or !$Quiet) { Restart-ClientAfterUpgrade -Silent:$Silent }
            return "络阶已更新至 $($Release.version)，正在重新启动。"
        }
        if ((Get-InstalledProcesses) -or (Test-NetworkOwned)) {
            Write-UpdateState 'pending' $Release.version
            return '新版已下载。网络空闲且客户端退出后，下次登录或启动时将自动安装。'
        }
        $child=Start-Process -FilePath $Installer -ArgumentList '--apply' -WindowStyle Hidden -PassThru -Wait
        try {
            if ($child.ExitCode -ne 0 -or (Read-LocalJson "$app\portable.json").version -ne $Release.version) { throw '新版未能安装，请查看安装记录。' }
        } finally { $child.Dispose() }
    } finally { if (!$disposed) { $stream.Dispose() } }
    [IO.File]::Delete("$cache\$manifest")
    Remove-CachedInstaller $Release
    return "络阶已更新至 $($Release.version)。"
}
function Invoke-ClientUpdate([switch]$CachedOnly, [switch]$ApplyNow, [switch]$Silent) {
    Assert-PlainPath $cache
    [void][IO.Directory]::CreateDirectory($cache)
    $lock=[IO.File]::Open("$root\update.lock",'OpenOrCreate','ReadWrite','None')
    try {
        $current=[version](Read-LocalJson "$app\portable.json").version
        if ([IO.File]::Exists("$cache\$manifest")) {
            try { $release=Read-SignedRelease "$cache\$manifest" }
            catch { [IO.File]::Delete("$cache\$manifest"); throw }
            if ([version]$release.version -gt $current) {
                try { return Invoke-VerifiedSetup $release -ApplyNow:$ApplyNow -Silent:$Silent }
                catch { [IO.File]::Delete("$cache\$manifest"); throw }
            }
            [IO.File]::Delete("$cache\$manifest")
            Remove-CachedInstaller $release
        }
        if ($CachedOnly) { return }
        $source='github'
        if ([IO.File]::Exists("$root\channel.txt")) { $source=[IO.File]::ReadAllText("$root\channel.txt").Trim() }
        if ([IO.File]::Exists("$root\updates\$manifest")) { $source="$root\updates" }
        $partial="$cache\$([guid]::NewGuid().ToString('N'))"
        try {
            Get-ReleaseAsset $source $manifest "$partial.json"
            $release=Read-SignedRelease "$partial.json"
            if ([version]$release.version -le $current) {
                Write-UpdateState 'current' $release.version
                return '当前已是最新版本。'
            }
            $installer="$cache\$($release.sha256).exe"
            Assert-PlainPath $installer
            if ([IO.File]::Exists($installer) -and (Get-FileHash -LiteralPath $installer).Hash -ne $release.sha256) {
                Remove-CachedInstaller $release
            }
            if (![IO.File]::Exists($installer)) {
                Get-ReleaseAsset $source "LuoJie-Setup-$($release.version)-x64.exe" "$partial.exe"
                if ((Get-Item -LiteralPath "$partial.exe").Length -ne $release.size -or
                    (Get-FileHash -LiteralPath "$partial.exe").Hash -ne $release.sha256) { throw '更新包校验失败。' }
                [IO.File]::Move("$partial.exe",$installer)
            }
            [IO.File]::Delete("$cache\$manifest")
            [IO.File]::Move("$partial.json","$cache\$manifest")
            try { return Invoke-VerifiedSetup $release -ApplyNow:$ApplyNow -Silent:$Silent }
            catch { [IO.File]::Delete("$cache\$manifest"); throw }
        } finally {
            [IO.File]::Delete("$partial.json")
            [IO.File]::Delete("$partial.exe")
        }
    } finally { $lock.Dispose() }
}
function Start-Client {
    Start-Process -FilePath $shell -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+$app+'\scripts\launch-client.ps1"') -WorkingDirectory $app -WindowStyle Hidden
}

$guard=$null
try {
    Assert-PlainPath $root
    if ($Action -eq 'Install') {
        if ([IO.Directory]::Exists($root) -and ![IO.File]::Exists("$root\.luojie-desktop")) { throw '同名目录已存在，未覆盖。' }
        [void][IO.Directory]::CreateDirectory($root)
        if (![IO.File]::Exists("$root\.luojie-desktop")) {
            [IO.File]::WriteAllText("$root\.luojie-desktop",$publisher)
        }
        [void][IO.Directory]::CreateDirectory("$root\updates")
    }
    foreach ($path in $app,$manager,$saved,"$root\.luojie-desktop","$root\previous","$app\data","$root\updates") { Assert-PlainPath $path }
    if ([IO.File]::ReadAllText("$root\.luojie-desktop") -cne $publisher) { throw '安装来源与原版本不一致。' }
    if ($Action -in 'Install','Uninstall') { $guard=[IO.File]::Open("$root\install.lock",'OpenOrCreate','ReadWrite','None') }
    switch ($Action) {
        'Install' {
            Install-Client
            if (!$Quiet) { Start-Client }
        }
        'Launch' {
            try { [void](Invoke-ClientUpdate -CachedOnly) } catch { Write-UpdateState 'failed' '' $_.Exception.Message }
            Start-Client
        }
        'Pending' { [void](Invoke-ClientUpdate -CachedOnly) }
        'ApplyNow' {
            $message=Invoke-ClientUpdate -ApplyNow
            if ($ui) { [void][Windows.Forms.MessageBox]::Show($message,'络阶客户端更新') }
        }
        'SilentUpdate' {
            [void](Invoke-ClientUpdate -ApplyNow -Silent)
        }
        'Check' {
            $message=Invoke-ClientUpdate
            if ($ui) {
                $st=Read-LocalJson $status
                if ($st -and $st.state -eq 'pending' -and $st.latest) {
                    $prompt="新版本 $($st.latest) 已下载并校验完成。$([Environment]::NewLine)$([Environment]::NewLine)是否立即关闭并安装新版本？安装完成后将自动重新打开络阶（所有订阅和代理设置均会保留）。"
                    if ([Windows.Forms.MessageBox]::Show($prompt,'发现新版本 · 络阶','YesNo','Question') -eq 'Yes') {
                        $applied=Invoke-ClientUpdate -CachedOnly -ApplyNow
                        [void][Windows.Forms.MessageBox]::Show($applied,'络阶客户端更新')
                    }
                } else {
                    [void][Windows.Forms.MessageBox]::Show($message,'络阶客户端更新')
                }
            }
        }
        'Uninstall' { Uninstall-Client }
        default {
            $message=Invoke-ClientUpdate
            if ($ui) { [void][Windows.Forms.MessageBox]::Show($message,'络阶客户端更新') }
        }
    }
} catch {
    $problem=$_.Exception.Message
    if ($Action -eq 'Install' -and [IO.Directory]::Exists($root) -and [IO.File]::Exists("$root\.luojie-desktop")) {
        Write-AtomicText "$root\install-error.txt" $problem
    }
    if ($Action -in 'Check','Auto','ApplyNow','SilentUpdate' -and [IO.File]::Exists($manager)) { Write-UpdateState 'failed' '' $problem }
    if ($ui) { [void][Windows.Forms.MessageBox]::Show($problem,'络阶','OK','Warning') }
    else { [Console]::Error.WriteLine($problem) }
    exit 1
} finally { if ($guard) { $guard.Dispose() } }
