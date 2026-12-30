'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const keys = new Map(), secured = new Set();

function failure(code) {
  return Object.assign(new Error('本机配置保护失败 (' + code + ')，请保留原始配置和 vault.key。'), {code});
}

// Do not forward PowerShell errors, command lines or payloads into daemon logs.
// The script is constant. Paths and key material travel only through stdin.
function run(stage, script, bytes) {
  const command = "$ErrorActionPreference='Stop'; $step='"+stage+"'; try {\n" +
    script + "\n} catch { [Console]::Error.Write('LJ:'+ $step); exit 1 }";
  try {
    return execFileSync(powershell,
      ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],
      {input:bytes.toString('base64'),windowsHide:true,timeout:30000,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
  } catch (e) {
    const match = /LJ:(E(?:ACL_(?:PATH|READ|WRITE|VERIFY|CONFLICT)|DPAPI_(?:LOAD|LOCK|UNLOCK)))(?![A-Z_])/.exec(String(e.stderr||''));
    throw failure(match?.[1] || (e.code==='ETIMEDOUT'?'EPOWERSHELL_TIMEOUT':e.code==='ENOENT'?'EPOWERSHELL_MISSING':'EPOWERSHELL_START'));
  }
}

function restrict(dir) {
  if (process.platform !== 'win32' || secured.has(dir)) return;
  fs.mkdirSync(dir,{recursive:true});
  // Read security identifiers directly. Setting the DACL alone does not try to
  // assign the existing owner or group to a non-elevated Windows process.
  const result = run('EACL_PATH',String.raw`
    $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
    $attr=[IO.File]::GetAttributes($p)
    if(!($attr -band [IO.FileAttributes]::Directory) -or ($attr -band [IO.FileAttributes]::ReparsePoint)){throw 'path'}
    $step='EACL_READ'
    $user=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $system=[Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $allowed=@($user.Value,$system.Value,'S-1-5-32-544')
    $section=[Security.AccessControl.AccessControlSections]::Access
    $acl=[IO.Directory]::GetAccessControl($p,$section)
    $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    $unexpected=@($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed })
    if($unexpected.Count -gt 0){
      $step='EACL_CONFLICT'
      if(@($rules | Where-Object { $_.IsInherited -and $_.AccessControlType -eq 'Deny' }).Count -gt 0){throw 'inherited deny'}
      $step='EACL_WRITE'
      $next=[Security.AccessControl.DirectorySecurity]::new()
      $next.SetAccessRuleProtection($true,$false)
      foreach($rule in $rules){
        if($rule.AccessControlType -eq 'Deny'){
          $next.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($rule.IdentityReference,$rule.FileSystemRights,$rule.InheritanceFlags,$rule.PropagationFlags,$rule.AccessControlType))
        }
      }
      foreach($sid in @($user,$system)){
        $next.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
      }
      [IO.Directory]::SetAccessControl($p,$next)
      $step='EACL_VERIFY'
      $acl=[IO.Directory]::GetAccessControl($p,$section)
      foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed){throw 'verify'}
      }
    }
    [Console]::Write('OK')
  `,Buffer.from(dir));
  if (result !== 'OK') throw failure('EACL_VERIFY');
  secured.add(dir);
}

function dpapi(operation,bytes) {
  const step = operation==='Protect'?'EDPAPI_LOCK':'EDPAPI_UNLOCK';
  const script = 'Add-Type -AssemblyName System.Security;' +
    "$step='"+step+"';"+
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());' +
    '[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::'+operation+
    '($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))';
  const encoded=run('EDPAPI_LOAD',script,bytes);
  const output=Buffer.from(encoded,'base64');
  if (!output.length || output.toString('base64')!==encoded) throw failure(step);
  return output;
}
function hasProtectedData(dir) {
  return ['settings.json','subscriptions.json'].some(name=>{
    const f=path.join(dir,name);
    if (!fs.existsSync(f)) return false;
    const raw=JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
    if (name==='subscriptions.json') return raw.some(s=>s?.url?.protectedV1!=null);
    return ['secret','customProxies','residential','aiGuard'].some(k=>raw[k]?.protectedV1!=null);
  });
}
function existingKey(filename) {
  const stat=fs.lstatSync(filename,{throwIfNoEntry:false});
  if (!stat) throw failure('EVAULT_MISSING');
  if (!stat.isFile() || stat.nlink!==1 || !stat.size) throw failure('EVAULT_INVALID');
  return fs.readFileSync(filename);
}
function checkKey(dir) {
  const cached=keys.get(dir);
  if (cached && !existingKey(path.join(dir,'vault.key')).equals(cached.wrapped)) throw failure('EVAULT_CHANGED');
}
function getKey(dir,create) {
  const filename=path.join(dir,'vault.key');
  if (keys.has(dir)) {
    if (create) checkKey(dir);
    return keys.get(dir).key;
  }
  restrict(dir);
  if (!fs.existsSync(filename)) {
    if (!create || hasProtectedData(dir)) throw failure('EVAULT_MISSING');
    const fresh=crypto.randomBytes(32);
    const wrapped=dpapi('Protect',fresh);
    if (!dpapi('Unprotect',wrapped).equals(fresh)) throw failure('EVAULT_VERIFY');
    // No overwrite, including when a second launcher wins first initialization.
    try {
      fs.writeFileSync(filename,wrapped,{flag:'wx',flush:true,mode:0o600});
      if (!existingKey(filename).equals(wrapped)) throw failure('EVAULT_CHANGED');
      keys.set(dir,{key:fresh,wrapped});
      return fresh;
    } catch (e) {
      if (e.code?.startsWith('EVAULT_')) throw e;
      if (e.code!=='EEXIST') throw failure('EVAULT_WRITE');
    }
  }
  const wrapped=existingKey(filename);
  const key=dpapi('Unprotect',wrapped);
  if (key.length!==32) throw failure('EVAULT_INVALID');
  keys.set(dir,{key,wrapped});
  checkKey(dir);
  return key;
}
function transform(file, value, encrypt) {
  const name=path.basename(file);
  if (!['settings.json','subscriptions.json'].includes(name)) return value;
  const dir=path.dirname(file);
  function field(key,data) {
    if(data==null) return data;
    if (encrypt) {
      if(process.platform!=='win32') return data;
      const iv=crypto.randomBytes(12);
      const c=crypto.createCipheriv('aes-256-gcm',getKey(dir,true),iv);
      c.setAAD(Buffer.from(name+'/'+key));
      const body=Buffer.concat([c.update(JSON.stringify(data),'utf8'),c.final()]);
      return {protectedV1:Buffer.concat([iv,c.getAuthTag(),body]).toString('base64')};
    }
    if (!Object.hasOwn(data,'protectedV1')) return data;
    const keyBytes=getKey(dir,false);
    try {
      const bytes=Buffer.from(data.protectedV1,'base64');
      const c=crypto.createDecipheriv('aes-256-gcm',keyBytes,bytes.subarray(0,12));
      c.setAAD(Buffer.from(name+'/'+key));
      c.setAuthTag(bytes.subarray(12,28));
      return JSON.parse(Buffer.concat([c.update(bytes.subarray(28)),c.final()]).toString());
    } catch {
      throw failure(name==='subscriptions.json'?'ESUBS_AUTH':'ESETTINGS_AUTH');
    }
  }
  if (name==='subscriptions.json') return value.map(item=>item.url ?
    {...item,url:field(item.id,item.url)} : item);
  const result={...value};
  for (const k of ['secret','customProxies','residential','aiGuard']) {
    if (Object.hasOwn(result,k)) result[k]=field(k,result[k]);
  }
  return result;
}
module.exports = {restrict,transform,checkKey};
