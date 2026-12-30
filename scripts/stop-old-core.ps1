# One-shot migration only. The caller handles interactive consent and restart.
param(
    [Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$CorePid,
    [Parameter(Mandatory)][ValidatePattern('^[0-9]{1,15}$')][string]$CreatedMs,
    [Parameter(Mandatory)][ValidateRange(1,65535)][int]$MixedPort,
    [Parameter(Mandatory)][ValidateRange(1,65535)][int]$ControllerPort
)

$ErrorActionPreference = 'Stop'
$process = $null
try {
    if ($MixedPort -eq $ControllerPort) { throw 'Expected two distinct ports.' }
    $root = [IO.Directory]::GetParent($PSScriptRoot).FullName
    $bin = Join-Path $root 'bin'
    $expected = Join-Path $bin 'mihomo.exe'
    foreach ($path in @($PSScriptRoot, $root, $bin, $expected)) {
        if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Unexpected reparse point.'
        }
    }

    # Keep one process handle for all checks and termination, even if the PID is reused.
    $process = Get-Process -Id $CorePid
    if ($process.Handle -eq [IntPtr]::Zero -or $process.HasExited) { throw 'Invalid process.' }
    if (-not [string]::Equals($process.MainModule.FileName, $expected, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unexpected executable.'
    }
    $started = ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds()
    if ([Math]::Abs($started - [long]$CreatedMs) -ge 1000) { throw 'Start time mismatch.' }

    $instance = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$CorePid"
    $owner = Invoke-CimMethod -InputObject $instance -MethodName GetOwnerSid
    if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
        throw 'Process owner mismatch.'
    }
    $ports = @($MixedPort, $ControllerPort)
    $listeners = @(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $ports)
    foreach ($port in $ports) {
        $matchesForPort = @($listeners | Where-Object { $_.LocalPort -eq $port })
        if ($matchesForPort.Count -ne 1 -or $matchesForPort[0].OwningProcess -ne $CorePid) {
            throw 'Port owner mismatch.'
        }
    }

    if ($process.HasExited) { throw 'Process already exited.' }
    $process.Kill()
    if (-not $process.WaitForExit(10000)) { throw 'Timeout waiting for process.' }
} catch {
    exit 1
} finally {
    if ($null -ne $process) { $process.Dispose() }
}
exit 0
