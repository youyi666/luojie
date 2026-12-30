'use strict';
/**
 * Windows 进程/端口/环境变量小工具。调 PowerShell 一律走 -EncodedCommand（不拼引号）并强制 UTF-8 输出，
 * 否则子进程 stdout 按 ANSI 代码页写出，中文路径/进程名读回来是乱码。所有子进程 windowsHide，不闪窗。
 */
const { execFile, execFileSync, spawnSync } = require('child_process');

function psArgs(script) {
    const full = `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;${script}`;
    return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')];
}

// Explicit slow-machine mode. Normal installs keep the original fresh process.
const reusePowerShell = process.platform === 'win32' && process.env.LUOJIE_PS_REUSE === '1';
function runPs(script, { timeout = 20000 } = {}) {
    if (reusePowerShell) return require('./ps-worker.cjs').sync(script, {timeout:Math.max(timeout,125000)});
    return execFileSync('powershell.exe', psArgs(script), { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 }).trim();
}

/**
 * 异步版：守护进程里周期性调用的（状态页每 5 秒一次）必须用这个。同步版一次要卡事件循环 ~0.5–1 秒，
 * 期间正在跑的测速/冒烟全被拖慢，界面上的延迟会被系统性拉高（10-28 实测几项全变成 ~1083ms）。
 */
function runPsAsync(script, { timeout = 20000 } = {}) {
    if (reusePowerShell) return require('./ps-worker.cjs').asyncCall(script, {timeout:Math.max(timeout,125000)});
    return new Promise((resolve, reject) => {
        execFile('powershell.exe', psArgs(script), { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
            (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())));
    });
}

const parsePsJson = out => { if (!out) return []; const v = JSON.parse(out); return Array.isArray(v) ? v : [v]; };
const psJson = (script, opts) => parsePsJson(runPs(`${script} | ConvertTo-Json -Depth 4 -Compress`, opts));
const psJsonAsync = async (script, opts) => parsePsJson(await runPsAsync(`${script} | ConvertTo-Json -Depth 4 -Compress`, opts));

/** 进程列表（含完整可执行路径和启动时间）。nameFilter 形如 'mihomo.exe'。 */
function processes(nameFilter) {
    const filter = nameFilter ? ` -Filter "Name='${String(nameFilter).replace(/'/g, '')}'"` : '';
    return psJson(`Get-CimInstance Win32_Process${filter} | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='Created';e={$_.CreationDate.ToString('o')}}`)
        .map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, path: p.ExecutablePath || null, cmd: p.CommandLine || '', created: p.Created || null }));
}

async function processesAsync() {
    return (await psJsonAsync("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='Created';e={$_.CreationDate.ToString('o')}}"))
        .map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, path: p.ExecutablePath || null, cmd: p.CommandLine || '', created: p.Created || null }));
}

const byIdScript = pid => `Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object ProcessId,Name,ExecutablePath,CommandLine,@{n='Created';e={$_.CreationDate.ToString('o')}}`;
const toProc = p => ({ pid: p.ProcessId, name: p.Name, path: p.ExecutablePath || null, cmd: p.CommandLine || '', created: p.Created || null });

function processById(pid) {
    if (!Number.isInteger(Number(pid))) return null;
    return psJson(byIdScript(pid)).map(toProc)[0] || null;
}

async function processByIdAsync(pid) {
    if (!Number.isInteger(Number(pid))) return null;
    return (await psJsonAsync(byIdScript(pid))).map(toProc)[0] || null;
}

function parseNetstat(text) {
    const rows = [];
    for (const line of String(text).split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)$/i);
        if (!m) continue;
        const port = s => Number(s.slice(s.lastIndexOf(':') + 1));
        const host = s => s.slice(0, s.lastIndexOf(':')).replace(/^\[|\]$/g, '');
        rows.push({ localHost: host(m[1]), localPort: port(m[1]), remoteHost: host(m[2]), remotePort: port(m[2]), state: m[3].toUpperCase(), pid: Number(m[4]) });
    }
    return rows;
}

function netstat() {
    const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return parseNetstat(r.stdout || '');
}

function netstatAsync() {
    return new Promise((resolve, reject) => execFile('netstat', ['-ano','-p','TCP'], { encoding:'utf8', windowsHide:true, timeout:10000 }, (error, stdout) => error ? reject(error) : resolve(parseNetstat(stdout))));
}

function listenerPids(port, rows = netstat()) {
    return [...new Set(rows.filter(r => r.state === 'LISTENING' && r.localPort === Number(port)).map(r => r.pid))];
}

/** 连到 port 的本机客户端进程（不含服务端自己）。 */
function clientPids(port, rows = netstat()) {
    return [...new Set(rows.filter(r => r.state === 'ESTABLISHED' && r.remotePort === Number(port) && /^(127\.0\.0\.1|::1)$/.test(r.remoteHost)).map(r => r.pid))];
}

function kill(pid) {
    try { process.kill(Number(pid)); return true; } catch { return false; }
}

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy'];

/** 读 User/Machine 级环境变量（注册表里的持久值，不是本进程继承来的）。 */
function getEnv(scope, names = PROXY_VARS) {
    const list = names.map(n => `'${n}'`).join(',');
    const out = runPs(`$r=[ordered]@{};foreach($n in @(${list})){$r[$n]=[Environment]::GetEnvironmentVariable($n,'${scope}')};$r | ConvertTo-Json -Compress`);
    return out ? JSON.parse(out) : {};
}

async function getEnvAsync(scope, names = PROXY_VARS) {
    if (!['User','Machine','Process'].includes(scope) || names.some(n => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) throw new Error('环境变量查询参数无效');
    const list = names.map(n => `'${n}'`).join(',');
    const out = await runPsAsync(`$r=[ordered]@{};foreach($n in @(${list})){$r[$n]=[Environment]::GetEnvironmentVariable($n,'${scope}')};$r | ConvertTo-Json -Compress`);
    return out ? JSON.parse(out) : {};
}

/** Ask Windows to build a fresh user environment, rather than inspecting this old process. */
async function newUserEnvironment(names = PROXY_VARS) {
    if (names.some(n => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) throw new Error('环境变量查询参数无效');
    const list = names.map(n => `'${n}'`).join(',');
    const script = `$ErrorActionPreference='Stop';if (-not ('AdpFreshEnvironment' -as [type])) {Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AdpFreshEnvironment {
    [DllImport("userenv.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
    [DllImport("userenv.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool DestroyEnvironmentBlock(IntPtr block);
    public static string Read(IntPtr block, string name) {
        for (IntPtr item = block; ; ) {
            string value = Marshal.PtrToStringUni(item);
            if (String.IsNullOrEmpty(value)) return null;
            if (value.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) return value.Substring(name.Length + 1);
            item = IntPtr.Add(item, (value.Length + 1) * 2);
        }
    }
}
'@
}
$block=[IntPtr]::Zero;try{if(-not [AdpFreshEnvironment]::CreateEnvironmentBlock([ref]$block,[Security.Principal.WindowsIdentity]::GetCurrent().Token,$false)){throw '无法生成 Windows 新应用环境'};$r=[ordered]@{};foreach($n in @(${list})){$r[$n]=[AdpFreshEnvironment]::Read($block,$n)};$r|ConvertTo-Json -Compress}finally{if($block -ne [IntPtr]::Zero){[void][AdpFreshEnvironment]::DestroyEnvironmentBlock($block)}}`;
    return JSON.parse(await runPsAsync(script));
}

/** 批量写 User 环境后只发一次有时限的通知，避免逐变量广播被无响应窗口拖到超时。 */
function userEnvScript(map) {
    const lines = Object.entries(map).map(([k, v]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`非法变量名 ${k}`);
        const val = v === null || v === undefined ? '$null' : `'${String(v).replace(/'/g, "''")}'`;
        return v === null || v === undefined ? `$key.DeleteValue('${k}',$false)` : `$key.SetValue('${k}',${val},[Microsoft.Win32.RegistryValueKind]::String)`;
    });
    return lines.length ? `$ErrorActionPreference='Stop';$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');try{${lines.join(';')}}finally{$key.Close()};if (-not ('AdpEnvironmentNotice' -as [type])) {Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class AdpEnvironmentNotice{[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr SendMessageTimeout(IntPtr h,uint m,UIntPtr w,string l,uint f,uint t,out UIntPtr r);}'};$result=[UIntPtr]::Zero;[void][AdpEnvironmentNotice]::SendMessageTimeout([IntPtr]65535,26,[UIntPtr]::Zero,'Environment',2,100,[ref]$result)` : '';
}
function setUserEnv(map) { const script = userEnvScript(map); if (script) runPs(script); }
async function setUserEnvAsync(map) { const script = userEnvScript(map); if (script) await runPsAsync(script); }

/** Windows 原生进程创建：不加入当前终端/应用的作业，应用退出后仍能执行离线恢复。 */
function quoteWindowsArg(value) {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error('非法进程参数');
    return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}
async function startIndependent(file, args = [], cwd) {
    if (process.platform !== 'win32') throw new Error('离线恢复进程目前仅支持 Windows');
    const command = [file, ...args].map(quoteWindowsArg).join(' ');
    const q = value => `'${String(value).replace(/'/g, "''")}'`;
    const output = await runPsAsync(`$ErrorActionPreference='Stop';$startup=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0};Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${q(command)};CurrentDirectory=${q(cwd)};ProcessStartupInformation=$startup}|Select-Object ReturnValue,ProcessId|ConvertTo-Json -Compress`);
    const result = JSON.parse(output);
    if (result.ReturnValue !== 0 || !result.ProcessId) throw new Error(`独立恢复进程启动失败（${result.ReturnValue}）`);
    return Number(result.ProcessId);
}

function gitGlobal(key) {
    const r = spawnSync('git', ['config', '--global', '--get', key], { encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : null;
}

function gitGlobalAsync(key, { strict = false } = {}) {
    return new Promise((resolve, reject) => {
        execFile('git', ['config', '--global', '--get', key], { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
            // Only a missing key means the original value can safely be unset.
            if (error && strict && (error.code !== 1 || stderr?.trim())) {
                return reject(new Error('无法读取 Git 代理原值，已保留现有配置'));
            }
            resolve(error ? null : String(stdout).replace(/\r?\n$/, ''));
        });
    });
}

function setGitGlobal(key, value) {
    const args = value === null ? ['config', '--global', '--unset', key] : ['config', '--global', key, value];
    const r = spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0 && !(value === null && r.status === 5)) throw new Error(`git ${args.join(' ')} 失败：${r.stderr}`);
}

/** Windows 系统代理（只读，用于检测外层代理套娃）。 */
const SYS_PROXY_PS = `$p=Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';@{enable=[int]$p.ProxyEnable;server=[string]$p.ProxyServer} | ConvertTo-Json -Compress`;

function systemProxy() {
    try { return JSON.parse(runPs(SYS_PROXY_PS)); } catch { return null; }
}

async function systemProxyAsync() {
    try { return JSON.parse(await runPsAsync(SYS_PROXY_PS)); } catch { return null; }
}

module.exports = {
    quoteWindowsArg, startIndependent,
    runPs, runPsAsync, processes, processesAsync, processById, processByIdAsync, parseNetstat, netstat, netstatAsync, listenerPids, clientPids, kill,
    getEnv, getEnvAsync, newUserEnvironment, setUserEnv, setUserEnvAsync, gitGlobal, gitGlobalAsync, setGitGlobal, systemProxy, systemProxyAsync, PROXY_VARS,
};
