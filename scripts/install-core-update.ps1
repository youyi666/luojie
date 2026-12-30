# Run from this checkout as the signed-in user. No credentials or elevated task.
[CmdletBinding(SupportsShouldProcess)]
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.IsSystem -or $identity.User.Value -in 'S-1-5-19','S-1-5-20') {
    throw 'Install core updates from your Windows user account.'
}
$root = [IO.Directory]::GetParent($PSScriptRoot).FullName
$sid = $identity.User.Value
$hash = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($sid + '|' + $root.ToUpperInvariant())
    $id = [BitConverter]::ToString($hash.ComputeHash($bytes), 0, 8).Replace('-', '')
} finally { $hash.Dispose() }
$name = "LuoJie-CoreUpdate-$id"
$description = "LuoJie daily verified Mihomo update ($id)"
$receipt = Join-Path $root 'data\state\core-schedule.json'
$shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
$existing = Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $name }
if ($existing) {
    $owner = $existing.Principal.UserId
    if ($owner -ne $sid) {
        $owner = [Security.Principal.NTAccount]::new($owner).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    if ($owner -ne $sid -or $existing.Description -ne $description -or
        $existing.Principal.RunLevel -ne 'Limited' -or $existing.Principal.LogonType -ne 'Interactive' -or
        @($existing.Actions).Count -ne 1 -or $existing.Actions[0].WorkingDirectory -ne $root -or
        $existing.Actions[0].Execute -ne $shell -or
        $existing.Actions[0].Arguments -notlike '* scripts\core-update.cjs --scheduled;*') {
        throw "Refusing to modify an unrelated task $name."
    }
}
if ($Uninstall) {
    if ($PSCmdlet.ShouldProcess($name, 'Remove daily core update')) {
        if ($existing) { Unregister-ScheduledTask -InputObject $existing -Confirm:$false }
        if (Test-Path -LiteralPath $receipt) { Remove-Item -LiteralPath $receipt }
    }
    return
}

$node = if (Test-Path -LiteralPath (Join-Path $root 'portable.json')) {
    Join-Path $root 'bin\node.exe'
} else { (Get-Command -Name node.exe -CommandType Application | Select-Object -First 1).Source }
$entry = Join-Path $PSScriptRoot 'core-update.cjs'
foreach ($dir in @($root, $PSScriptRoot)) {
    if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Expected a local project directory $dir."
    }
}
foreach ($file in @($node, $shell, $entry)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -or $file -match '[%"]' -or
        $file -notmatch '^[A-Za-z]:\\' -or (Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Invalid local update path $file."
    }
}

# Keep the task visible in Task Scheduler. Hide its console and report Node's exit code.
$nodePath = $node.Replace("'", "''")
$command = "& '$nodePath' scripts\core-update.cjs --scheduled; if (`$null -eq `$LASTEXITCODE) { exit 1 }; exit `$LASTEXITCODE"
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command + '"'
$action = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $root
$principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
$at = [DateTime]::Today.AddHours(4).AddMinutes(15)
if ($at -le [DateTime]::Now) { $at = $at.AddDays(1) }
$trigger = New-ScheduledTaskTrigger -Daily -At $at
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
$definition = @{
    TaskName = $name
    TaskPath = '\'
    Principal = $principal
    Trigger = $trigger
    Action = $action
    Settings = $settings
}
if ($PSCmdlet.ShouldProcess($name, 'Install daily core update at 04:15 local time')) {
    if ($existing) {
        Set-ScheduledTask @definition
    } else {
        Register-ScheduledTask @definition -Description $description
    }
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($receipt)) | Out-Null
    [IO.File]::WriteAllText($receipt, (@{ task = $name; time = '04:15' } | ConvertTo-Json -Compress))
}
