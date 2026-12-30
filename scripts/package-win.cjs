'use strict';
// Build from a committed tree. Never enumerate an installation's data/ or bin/.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const {pins, stable35, hash} = require('../src/integrity.cjs');
const {inventory} = require('./verify-portable.cjs');
const root = path.resolve(__dirname, '..');
const entries = [
    'LICENSE','package.json','package-lock.json','adp.cmd','启动络阶.cmd','启动网络助手.cmd','打开控制面板.cmd','关闭并恢复网络.cmd',
    'cli/adp.cjs','docs/PORTABLE.md','desktop/PanelApi.cs','desktop/Tray.cs','desktop/Tray.xaml','desktop/ShellIcon.cs',
    ...['launch-client.cjs','launch-client.ps1','computer-control.cjs','computer-control.ps1','start-resident.ps1',
        'safe-browser-opener.cjs','core-update.cjs','install-core-update.ps1','stop-old-core.ps1','build-tray.ps1',
        'migrate-to-desktop.cjs','rescue-network.cmd','try-claude.cmd','try-desktop.cmd','try-vscode.cmd','verify-portable.cjs'].map(f=>'scripts/'+f)
];
function include(file) {
    return entries.includes(file) || /^src\/[\w-]+\.cjs$/.test(file) ||
        /^rules\/[\w-]+\.(json|txt)$/.test(file) ||
        /^ui\/(?:(?:brand|shared)\/)?[\w-]+\.(css|js|html|svg|png|webmanifest)$/.test(file);
}
function runtimeFiles(runtime, digest=hash) {
    const choices = ['bin/mihomo.exe','data/backups/mihomo-previous.exe'].map(f=>path.join(runtime,f));
    // A machine-bound upgrade receipt is not a distributable trust anchor.
    const core = choices.find(f=>fs.existsSync(f) && digest(f)===stable35);
    if (!core) throw new Error('需要仓库固定的 Mihomo v1.19.35，请检查内核和上次升级备份。');
    const result = {'bin/mihomo.exe':core};
    for (const [file,expected] of Object.entries(pins)) {
        if (file==='mihomo.exe') continue;
        const relative = 'data/runtime/'+file, source = path.join(runtime,relative);
        if (digest(source)!==expected) throw new Error('分流数据校验失败：'+file);
        result[relative]=source;
    }
    return result;
}
function run(file,args,options={}) {
    return execFileSync(file,args,{cwd:root,windowsHide:true,encoding:'utf8',timeout:180000,...options}).trim();
}
const git = (...args)=>run('git',args);
function powershell(command,vars) {
    return run('powershell.exe',['-NoProfile','-NonInteractive','-Command',
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; "+command],
        {env:{...process.env,...vars}});
}
function extract(zip,folder) {
    powershell('[IO.Compression.ZipFile]::ExtractToDirectory($env:LJ_ZIP,$env:LJ_OUTPUT)',{LJ_ZIP:zip,LJ_OUTPUT:folder});
}
function license(repo,version) {
    const item=JSON.parse(run('gh',['api','repos/'+repo+'/contents/LICENSE?ref='+version]));
    if(item.encoding!=='base64' || item.size<1000) throw new Error('缺少许可证 '+repo);
    return Buffer.from(item.content,'base64');
}
function build(runtime) {
    if (process.platform!=='win32' || process.arch!=='x64' || !process.env.npm_execpath || !runtime)
        throw new Error('在 Windows x64 上运行 npm run package:win -- "已有运行目录"');
    if (git('status','--porcelain','--untracked-files=no')) throw new Error('请先提交源码改动。');
    // Let Windows PowerShell load its own modules even when npm was launched by pwsh 7.
    delete process.env.PSModulePath;
    const revision=git('rev-parse','HEAD');
    const files=git('ls-tree','-rz','--name-only',revision).split('\0').filter(include);
    for (const f of entries) if (!files.includes(f)) throw new Error('缺少发布文件 '+f);
    const assets=runtimeFiles(path.resolve(runtime));
    const stage=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-build-'));
    const app=path.join(stage,'LuoJie'), dest=f=>path.join(app,f);
    const version=require('../package.json').version;
    const name='LuoJie-'+version+'-'+revision.slice(0,8)+'-win-x64.zip';
    const output=path.join(root,'dist',name);
    try {
        const source=path.join(stage,'source.zip');
        git('archive','--format=zip','-o',source,revision,'--',...files);
        extract(source,app);
        run(process.execPath,[process.env.npm_execpath,'ci','--omit=dev','--ignore-scripts','--no-bin-links','--no-audit','--no-fund'],{cwd:app});
        run('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',dest('scripts/build-tray.ps1')],{cwd:app});
        fs.rmSync(dest('desktop'),{recursive:true});
        fs.unlinkSync(dest('scripts/build-tray.ps1'));
        fs.renameSync(dest('docs/PORTABLE.md'),dest('使用说明.txt'));
        fs.rmdirSync(dest('docs'));
        fs.copyFileSync(process.execPath,dest('bin/node.exe'));
        powershell("$s=Get-AuthenticodeSignature -LiteralPath $env:LJ_NODE; if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '^CN=OpenJS Foundation,'){throw 'Invalid Node.js signature'}",
            {LJ_NODE:dest('bin/node.exe')});
        fs.mkdirSync(dest('data/runtime'),{recursive:true});
        for(const [target,original] of Object.entries(assets)) fs.copyFileSync(original,dest(target));
        if(hash(dest('bin/mihomo.exe'))!==stable35) throw new Error('内核复制校验失败');
        fs.mkdirSync(dest('licenses'));
        fs.writeFileSync(dest('licenses/node.txt'),license('nodejs/node',process.version));
        fs.writeFileSync(dest('licenses/mihomo.txt'),license('MetaCubeX/mihomo','v1.19.35'));
        const manifest={format:1,version,revision,node:process.version,mihomo:'v1.19.35',files:inventory(app)};
        fs.writeFileSync(dest('portable.json'),JSON.stringify(manifest,null,2)+'\n');
        const zip=path.join(stage,name);
        powershell('[IO.Compression.ZipFile]::CreateFromDirectory($env:LJ_APP,$env:LJ_ZIP,[IO.Compression.CompressionLevel]::Optimal,$true)',
            {LJ_APP:app,LJ_ZIP:zip});
        const unpack=path.join(stage,'解压 验收');
        extract(zip,unpack);
        const cwd=path.join(unpack,'LuoJie');
        const env={...process.env,PATH:[process.env.SystemRoot+'\\System32',process.env.SystemRoot+'\\System32\\WindowsPowerShell\\v1.0',process.env.SystemRoot].join(';')};
        for(const key of Object.keys(env)) if (/^node_|^npm_|^path$/i.test(key) && key!=='PATH') delete env[key];
        const status=run('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File','scripts/launch-client.ps1','-CheckOnly'],{cwd,env});
        if(!JSON.parse(status).portable) throw new Error('未使用内置 Node.js');
        console.log(run(path.join(cwd,'bin/node.exe'),['scripts/verify-portable.cjs','--smoke'],{cwd,env}));
        fs.mkdirSync(path.dirname(output),{recursive:true});
        fs.copyFileSync(zip,output,fs.constants.COPYFILE_EXCL);
        fs.writeFileSync(output+'.sha256',hash(output)+'  '+name+'\n');
        console.log(output);
    } finally { fs.rmSync(stage,{recursive:true,force:true,maxRetries:5}); }
}
if(require.main===module) build(process.argv[2]);
module.exports={include,runtimeFiles};
