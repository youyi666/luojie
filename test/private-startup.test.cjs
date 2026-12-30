'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');

// Real file and AES operations, isolated Windows transport for non-Windows CI.
// The native DPAPI test in security.test.cjs also runs on Windows.
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-start-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const data=path.join(root,'data');
  fs.mkdirSync(data);
  const control={};
  function shell(program,args,{input}) {
    assert.ok(args.includes('-EncodedCommand'));
    const ps=Buffer.from(args.at(-1),'base64').toString('utf16le');
    assert.ok(!ps.includes(input));
    if (control.fail) throw Object.assign(new Error('private text'),{stderr:'LJ:'+control.fail});
    if (ps.includes('GetAccessControl')) {
      assert.match(ps,/AccessControlSections\]::Access/);
      assert.match(ps,/EACL_CONFLICT/);
      return 'OK';
    }
    assert.match(ps,/::CurrentUser/);
    const bytes=Buffer.from(input,'base64');
    if (ps.includes('::Protect(')) return Buffer.concat([Buffer.from('fixture'),bytes]).toString('base64');
    assert.match(ps,/::Unprotect\(/);
    return (control.badUnwrap?Buffer.alloc(32):bytes.subarray(7)).toString('base64');
  }
  function load() {
    const context=vm.createContext({Buffer,process:{platform:'win32',env:{}}});
    const modules={};
    function resolve(name) {
      if (name==='node:child_process') return {execFileSync:shell};
      if (!name.startsWith('./')) return require(name);
      if (modules[name]) return modules[name].exports;
      const module=modules[name]={exports:{}};
      const script=fs.readFileSync(path.resolve(__dirname,'../src',name),'utf8');
      vm.runInContext('(function(module,require,__dirname){'+script+'\n})',context)(module,resolve,path.join(root,'src'));
      return module.exports;
    }
    return resolve('./settings.cjs');
  }
  return {control,load,vault:path.join(data,'vault.key'),store:load()};
}
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const raw=file=>fs.readFileSync(file,'utf8');
test('migration validates settings and subscription URLs across restarts without rewriting empty URLs',t=>{
  const {store,load}=fixture(t);
  const settings={secret:'ab'.repeat(32),customProxies:[{name:'测试',password:'test-password'}],aiGuard:{enabled:false}};
  const subs=[{id:'one',url:'https://example.test/secret-url'},{id:'empty',url:''}];
  write(store.PATHS.settings,settings);write(store.PATHS.subscriptions,subs);
  store.secureExisting();
  const first=raw(store.PATHS.subscriptions);
  assert.doesNotMatch(first,/secret-url/);
  assert.doesNotMatch(raw(store.PATHS.settings),/test-password/);
  const next=load();
  next.secureExisting();
  assert.equal(first,raw(store.PATHS.subscriptions));
  assert.equal(JSON.stringify(next.readJson(next.PATHS.settings)),JSON.stringify(settings));
  assert.equal(JSON.stringify(next.readJson(next.PATHS.subscriptions)),JSON.stringify(subs));
});
test('failed ACL checks report safe stage only and leave data untouched',t=>{
  const {control,store,vault}=fixture(t);
  write(store.PATHS.settings,{secret:'sensitive'});
  for(const code of ['EACL_WRITE','EACL_CONFLICT','EACL_VERIFY']) {
    control.fail=code;
    assert.throws(()=>store.secureExisting(),e=>e.code===code&&!/private text|sensitive/.test(e.message));
    assert.equal(fs.existsSync(vault),false);
  }
  assert.equal(raw(store.PATHS.settings),'{"secret":"sensitive"}');
});
test('no key written if the first DPAPI round trip fails',t=>{
  const {control,store,vault}=fixture(t);
  control.badUnwrap=true;
  write(store.PATHS.settings,{secret:'a'});
  assert.throws(()=>store.secureExisting(),{code:'EVAULT_VERIFY'});
  assert.ok(!fs.existsSync(vault));
});
test('a missing key never gets replaced when existing data is protected',t=>{
  const {store,vault}=fixture(t);
  write(store.PATHS.subscriptions,[{id:'previous',url:{protectedV1:'unknown'}}]);
  write(store.PATHS.settings,{secret:'still original'});
  assert.throws(()=>store.secureExisting(),{code:'EVAULT_MISSING'});
  assert.ok(!fs.existsSync(vault));
  assert.equal(raw(store.PATHS.settings),'{"secret":"still original"}');
});
test('corrupt subscriptions block both writes even if settings migration was prepared',t=>{
  const {store,load}=fixture(t);
  store.writeJson(store.PATHS.subscriptions,[{id:'one',url:'https://example.test/x'}]);
  const list=JSON.parse(raw(store.PATHS.subscriptions));
  list[0].id='changed';
  for(const values of [list,list.concat({id:'two',url:'https://example.test/y'})]){
    write(store.PATHS.subscriptions,values);write(store.PATHS.settings,{secret:'unchanged'});
    assert.throws(()=>load().secureExisting(),{code:'ESUBS_AUTH'});
    assert.equal(raw(store.PATHS.settings),'{"secret":"unchanged"}');
    assert.equal(raw(store.PATHS.subscriptions),JSON.stringify(values));
  }
});
test('no write under a stale cached key after replacement',t=>{
  const {store,vault}=fixture(t);
  store.writeJson(store.PATHS.settings,{secret:'before'});
  const old=raw(store.PATHS.settings);
  fs.writeFileSync(vault,'changed');
  assert.throws(()=>store.writeJson(store.PATHS.settings,{secret:'after'}),{code:'EVAULT_CHANGED'});
  assert.equal(raw(store.PATHS.settings),old);
});
