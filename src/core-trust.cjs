'use strict';
// A protected receipt for the last two validated official releases. Never trust a
// digest from an existing executable, a download cache or the panel status JSON.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {PATHS, atomicWrite} = require('./settings.cjs');
const file = path.join(PATHS.state, 'core-approvals.dpapi');
const digest = /^[a-f0-9]{64}$/;
let cache;

function crypt(operation, input) {
    if (process.platform !== 'win32') throw new Error('仅支持 Windows');
    const script = [
        "$ErrorActionPreference='Stop'",
        'Add-Type -AssemblyName System.Security',
        '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
        "$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser",
        "$context=[Text.Encoding]::UTF8.GetBytes('LuoJie verified core v1')",
        '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
            operation + '($bytes,$context,$scope)))'
    ].join(';');
    const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const out = execFileSync(shell, ['-NoProfile','-NonInteractive','-Command',script],
        {windowsHide:true, input:input.toString('base64'), encoding:'utf8', timeout:20000, stdio:'pipe'});
    return Buffer.from(out, 'base64');
}

function entries() {
    if (!fs.existsSync(file)) return [];
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > 16384) throw new Error('内核验证记录异常');
    const sealed = fs.readFileSync(file);
    if (!cache?.sealed.equals(sealed)) {
        const list = JSON.parse(crypt('Unprotect',sealed).toString('utf8'));
        if (!Array.isArray(list) || list.length > 2 || !list.every(e =>
            /^v\d+\.\d+\.\d+$/.test(e.version) && digest.test(e.sha256) && digest.test(e.archive)))
            throw new Error('内核验证记录无效');
        cache = {sealed, list};
    }
    return cache.list;
}

function approved(hash) {
    try { return entries().some(e => e.sha256 === hash); } catch { return false; }
}

// Called only after upstream ZIP verification, -t, isolated boot and HTTPS checks.
function remember(release, sha256, previous) {
    const next = {version:release.version, archive:release.digest, sha256};
    const bytes = Buffer.from(JSON.stringify([next, ...entries().filter(e => e.sha256 === previous)]));
    const sealed = crypt('Protect',bytes);
    if (!crypt('Unprotect',sealed).equals(bytes)) throw new Error('无法校验本机升级记录');
    atomicWrite(file,sealed);
    if (!approved(sha256)) throw new Error('保存内核验证记录失败');
}
module.exports = {approved, remember};
