'use strict';
const fs=require('fs');
const path=require('path');
const {PATHS,writeJson}=require('./settings.cjs');
const {readRecord,hasFlags}=require('./proxy-snapshot.cjs');
const win=require('./winproc.cjs');
const {healthy}=require('./net.cjs');
const key='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const runKey='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const runName='YouyiWorksLuoJie';
const names=['ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL'];
const quote=value=>`'${String(value).replace(/'/g,"''")}'`;
const startupCommand=()=>`powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "${path.join(PATHS.root,'scripts/start-resident.ps1')}"`;
const changedNotification=`if(-not ('AdpInternetSettings' -as [type])){Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class AdpInternetSettings{[DllImport("wininet.dll")]public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int n);}'};[void][AdpInternetSettings]::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0);[void][AdpInternetSettings]::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0)`;

async function readSystem(){
    const script=`$k=Get-Item ${quote(key)};$r=[ordered]@{};foreach($n in @(${names.map(quote).join(',')})){$has=$k.GetValueNames() -contains $n;$r[$n]=@{exists=$has;value=$(if($has){$k.GetValue($n,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}else{$null});kind=$(if($has){$k.GetValueKind($n).ToString()}else{$null})}};$r|ConvertTo-Json -Depth 4 -Compress`;
    return JSON.parse(await win.runPsAsync(script));
}
async function writeSystem(values){
    if(!isRestorableSystem(values))throw new Error(snapshotError);
    const commands=[];
    for(const name of names){const v=values[name];if(!v||!v.exists){commands.push(`Remove-ItemProperty -LiteralPath ${quote(key)} -Name ${quote(name)} -ErrorAction SilentlyContinue`);continue;}
        if(!['String','DWord','ExpandString'].includes(v.kind))throw new Error('系统代理原值类型无法安全恢复，请手动检查');
        commands.push(`New-ItemProperty -LiteralPath ${quote(key)} -Name ${quote(name)} -PropertyType ${v.kind} -Value ${v.kind==='DWord'?Number(v.value):quote(v.value)} -Force|Out-Null`);
    }
    await win.runPsAsync(`$ErrorActionPreference='Stop';${commands.join(';')};${changedNotification}`);
}
async function readStartup(){
    const data=await win.runPsAsync(`$p=Get-ItemProperty -LiteralPath ${quote(runKey)} -ErrorAction SilentlyContinue;@{value=$p.${runName}}|ConvertTo-Json -Compress`);
    return JSON.parse(data).value??null;
}
async function writeStartup(value){
    await win.runPsAsync(value==null?`Remove-ItemProperty -LiteralPath ${quote(runKey)} -Name '${runName}' -ErrorAction SilentlyContinue`:`$ErrorActionPreference='Stop';if(-not(Test-Path -LiteralPath ${quote(runKey)})){New-Item -Path ${quote(runKey)}|Out-Null};New-ItemProperty -LiteralPath ${quote(runKey)} -Name '${runName}' -PropertyType String -Value ${quote(value)} -Force|Out-Null`);
}
function desiredSystem(settings, current = {}) {
    // Preserve explicit tailnet exceptions, including remote recovery desktops.
    // Do not import arbitrary old bypasses for sites subject to AI routing.
    const existing = current.ProxyOverride?.exists ? String(current.ProxyOverride.value || '') : '';
    const tailnets = new Set(existing.split(';').map(v => v.trim().toLowerCase())
        .filter(v => /^(\*|[a-z0-9-]+)\.[a-z0-9-]+\.ts\.net$/.test(v)));
    return {
        ProxyEnable: {exists:true,value:1,kind:'DWord'},
        ProxyServer: {exists:true,value:'127.0.0.1:' + Number(settings.mixedPort),kind:'String'},
        ProxyOverride: {exists:true,value:['<local>','localhost','127.*','10.*','192.168.*','*.local','*.lan','*.ts.net',
            ...tailnets, ...Array.from({length:16},(_,i)=>'172.'+(i+16)+'.*'),
            ...Array.from({length:64},(_,i)=>'100.'+(i+64)+'.*')].join(';'),kind:'String'},
        AutoConfigURL: {exists:false,value:null,kind:null},
    };
}
function equal(a,b){return names.every(n=>Boolean(a[n]?.exists)===Boolean(b[n]?.exists)&&(!a[n]?.exists||(a[n].value===b[n].value&&a[n].kind===b[n].kind)));}
function ownedPartial(current,before,desired){
  return names.every(n=>[before,desired].some(values=>equal({[n]:current[n]},{[n]:values[n]})));
}
const snapshotError='原系统代理恢复快照缺失或不完整，未修改设置';
function isRestorableSystem(system) {
    // A missing entry is not equivalent to a known absent registry value.
    return names.every(name => {
        const v=system?.[name];
        if(typeof v?.exists!=='boolean')return false;
        if(!v.exists)return v.kind==null && v.value==null;
        if(v.kind==='DWord')return Number.isInteger(v.value) && v.value>=-2147483648 && v.value<=2147483647;
        return ['String','ExpandString'].includes(v.kind) && typeof v.value==='string';
    });
}
const usable = record => isRestorableSystem(record?.before) && isRestorableSystem(record?.desired);
function create(deps={}){
    const read=deps.readSystem||readSystem,write=deps.writeSystem||writeSystem;
    const readRun=deps.readStartup||readStartup,writeRun=deps.writeStartup||writeStartup;
    const isFile=deps.startupFileExists || (f=>{try{return fs.statSync(f).isFile();}catch{return false;}});
    function hasStartupFiles(node){
        return Boolean(node && path.isAbsolute(node) && isFile(node) &&
            ['scripts/start-resident.ps1','src/resident.cjs','src/server.cjs'].every(f=>isFile(path.join(PATHS.root,f))));
    }
    function startupStatus(value,record){
        const registered=value===startupCommand();
        const enabled=registered && Boolean(record?.applied) && hasStartupFiles(record.nodePath);
        return {enabled,conflict:value!=null&&!registered,incomplete:registered&&!enabled};
    }
    const file=path.join(deps.stateDir||PATHS.state,'windows-integration.json');
    const state=()=>readRecord(file, s=>!Object.hasOwn(s,'system') || hasFlags(s.system));
    const save=patch=>writeJson(file,{...state(),...patch});
    return{
        async status(settings){
            const [system,startup]=await Promise.all([read(),readRun()]);
            const s=state(), backupAvailable=usable(s.system);
            return {system:{enabled:Boolean(system.ProxyEnable?.value),server:system.ProxyServer?.value||null,
                managed:Boolean(s.system?.applied && backupAvailable && equal(system,s.system.desired)),
                backupAvailable,restoreAvailable:Boolean(s.system?.applied||s.system?.pending),
                autoConfigPresent:Boolean(system.AutoConfigURL?.exists)},startup:startupStatus(startup,s.startup),
                proxy:`127.0.0.1:${Number(settings.mixedPort)}`};
        },
        async applySystem(settings){
            if(!await(deps.healthy||healthy)(settings))throw new Error('网络服务未就绪，未修改系统代理');
            const before=await read(),previous=state().system;
            if(!isRestorableSystem(before) || ((previous?.pending||previous?.applied) && !usable(previous)))throw new Error(snapshotError);
            if(previous?.pending)throw new Error("上次系统代理修改尚未恢复");
            if(previous?.applied&&!equal(before,previous.desired))throw new Error('系统代理已被其它工具修改，未覆盖。请先确认当前网络设置。');
            const desired=desiredSystem(settings,before),record={applied:false,pending:true,before:previous?.applied?previous.before:before,desired,at:new Date().toISOString()};
            save({system:record});
            try{await write(desired);if(!equal(await read(),desired))throw new Error('系统代理写入后核对失败');save({system:{...record,applied:true,pending:false}});}
            catch(error){try{const now=await read();
      if(!isRestorableSystem(now)||!ownedPartial(now,before,desired))throw new Error('系统代理已被其它应用修改');
      if(!equal(now,before))await write(before);
      if(!equal(await read(),before))throw new Error('恢复失败');
      save({system:previous||{...record,pending:false}});}catch{throw new Error('设置失败，自动恢复也未完成。备份保存在 data/state/windows-integration.json，请手动检查系统代理。');}throw error;}
            return{applied:true,message:'系统代理已指向本软件。浏览器可能需要重新打开；VPN/TUN 和应用自己的代理设置仍可能影响出站。'};
        },
        async recoverSystem(failed=false){
      const s=state().system;
      if(s?.pending||(failed&&s?.applied))return this.restoreSystem();
    },
    async restoreSystem(){
      const s=state().system;if(!(s?.applied||s?.pending))throw new Error('没有本软件需要还原的系统代理记录');
      if(!usable(s))throw new Error(snapshotError);
      const current=await read();
      if(!isRestorableSystem(current))throw new Error(snapshotError);
      if(!equal(current,s.desired)&&!(s.pending&&ownedPartial(current,s.before,s.desired)))
        return{restored:false,conflict:true,message:'系统代理已被其它工具修改，未覆盖它的新设置。原值仍保存在本软件的本机备份中。'};
      save({system:{...s,pending:true}});
      if(!equal(current,s.before))await write(s.before);if(!equal(await read(),s.before))throw new Error('系统代理还原后核对失败，请检查本机备份');save({system:{...s,applied:false,pending:false}});return{restored:true,message:'已还原接入前的系统代理设置'};
        },
        async setStartup(enabled){
            if(typeof enabled!=='boolean')throw new Error('请选择开启或关闭登录启动');
            const current=await readRun(),s=state().startup;
            if(enabled){
                if(startupCommand().length>259)throw new Error('安装目录过长，无法可靠设置 Windows 登录启动，请使用较短的项目路径');
                if(current!=null&&current!==startupCommand())throw new Error('同名登录启动项属于其它路径，未覆盖');
                if(!hasStartupFiles(process.execPath))throw new Error('登录启动所需的 Node、脚本或面板文件缺失，未修改启动项');
                const before=s?.applied?s.before:current;
                save({startup:{before:before===startupCommand()?null:before,nodePath:process.execPath,applied:false,at:new Date().toISOString()}});
                try{await writeRun(startupCommand());if(await readRun()!==startupCommand())throw new Error('登录启动设置未通过核对');save({startup:{...state().startup,applied:true}});}
                catch(error){try{await writeRun(current);save({startup:s||{applied:false,before:current}});}catch{throw new Error('登录启动设置和恢复均未完成，请检查本机备份');}throw error;}
            }
            else{if(current!=null&&current!==startupCommand())return{enabled:false,conflict:true,message:'登录启动项已被修改，未覆盖其它设置'};const target=s?.before===startupCommand()?null:(s?.before??null);
                await writeRun(target);
                if((await readRun()??null)!==target)throw new Error('关闭登录启动未通过核对，保留原始备份');
                save({startup:{...s,applied:false}});}
            return{enabled,message:enabled?'已开启下次登录自动启动。常驻进程会监督面板服务，网站访问能力仍需单独检测。':'已关闭以后的登录启动，当前网络服务继续运行。'};
        },
    };
}
module.exports={ownedPartial,create,desiredSystem,equal,isRestorableSystem,startupCommand,readSystem,writeSystem};
