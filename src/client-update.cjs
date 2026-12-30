'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PATHS } = require('./settings.cjs');

function installation() {
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
    const root = path.join(process.env.LOCALAPPDATA, 'LuoJieDesktop');
    if (path.relative(PATHS.root, path.join(root,'app')) ||
        !fs.existsSync(path.join(root,'.luojie-desktop')) ||
        !fs.existsSync(path.join(root,'Manager.ps1'))) return null;
    return root;
}

function sanitizeDetail(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/[\x00-\x1F\r\n]+/g, ' ').trim().slice(0, 180);
}

function describe(root = installation()) {
    const name = '络阶客户端';
    if (!root) return {name, automatic:false, status:'手动更新', detail:'安装版支持自动升级。源码版和免安装版请手动更新。'};
    let result;
    try { result = JSON.parse(fs.readFileSync(path.join(root,'client-update.json'),'utf8')); } catch { /* not checked yet */ }
    const latest = /^\d+\.\d+\.\d+$/.test(result?.latest) ? result.latest : '';
    const reason = sanitizeDetail(result?.detail);
    const status = {
        installed:'已安装', current:'当前版本已是最新', failed:'检查或安装未完成，请检查更新源',
        pending:'已下载 '+latest+'，等待退出后安装',
    }[result?.state] || '等待首次检查';
    const baseDetail = '登录时和运行期间每天检查。需要立即检查时，在开始菜单打开「络阶 - 检查客户端更新」。';
    const detail = result?.state === 'failed' && reason ? `${reason} ${baseDetail}` : baseDetail;
    return {name,automatic:true,status,detail};
}

function schedule() {
    const root = installation();
    if (!root) return;
    const check = () => {
        const env = {...process.env};
        delete env.PSModulePath;
        const shell = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
        const worker = spawn(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
            '-File',path.join(root,'Manager.ps1'),'-Action','Auto'],{cwd:root,env,windowsHide:true,stdio:'ignore'});
        worker.on('error',()=>{ /* check again at the next interval */ });
        worker.unref();
    };
    setTimeout(check,60000).unref();
    setInterval(check,86400000).unref();
}
module.exports = {describe,schedule};
