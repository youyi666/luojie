'use strict';
// Only browser tests import these fixtures; they are never served as production data.
const { parseUserinfo, subscriptionQuota } = require('../src/subscriptions.cjs');
function fixtures() {
    const at = new Date().toISOString();
    const route = { node: '美国测试线路', mode: 'manual', resolved: true, subscriptions: [{ id: 'test-a', name: '测试订阅 A' }] };
    const network = { engine: { healthy: true, running: true }, route,
        subscriptions: [{ id: 'test-a', name: '测试订阅 A', enabled: true, loaded: true, inUse: true, kind: 'url', count: 3, quotaUpdatedAt: at, quota: parseUserinfo({Upload:1024,Download:2*1024**3,Total:100*1024**3,Expire:Math.floor(Date.now()/1000)+86400*20}) },
            { id: 'test-b', name: '测试订阅 B', enabled: false, loaded: false, inUse: false, kind: 'file', count: 2, quotaUpdatedAt: at, quota: parseUserinfo(null) },
            { id: 'test-c', name: '节点摘要订阅', enabled: true, loaded: true, inUse: false, kind: 'url', count: 3, quotaUpdatedAt: at, quota: subscriptionQuota({id:'test-c'}, {proxies:[{name:'剩余流量：647 GB'},{name:'套餐到期：2026-12-05'}]}) }],
        sites: [['ChatGPT','https://chatgpt.com/','restricted'],['Google','https://www.google.com/','accessible'],['X','https://x.com/','failed'],['Claude','https://claude.ai/','accessible']].map(([name,url,status])=>({name,url,host:new URL(url).hostname,check:{at,url,proxy:{state:status,status:status==='restricted'?403:status==='accessible'?200:null},route:{kind:'proxy',node:route.node}}})),
        scopes: [{ id:'default',name:'默认线路',route:{...route} },...['openai','claude','gemini','github'].map(id=>({id,name:id,route:{...route}}))] };
    const lines = { rows: [{ name:'美国测试线路',delay:50,state:'responsive',subscriptions:route.subscriptions },{ name:'日本测试线路',delay:80,state:'responsive',subscriptions:route.subscriptions },{ name:'失效测试线路',delay:0,state:'failed',subscriptions:[] }], at:null,recommended:null };
    const diagnostic = {url:'https://chatgpt.com/',host:'chatgpt.com',at,proxy:{state:'restricted',status:403,ms:52},direct:{state:'accessible',status:200,ms:30},route:{kind:'proxy',node:route.node,subscriptions:route.subscriptions},existing:[],observationAvailable:true,tip:'已连接到网站，但网站限制访问。检查账号、所在地区或网站限制；换线不一定能解决。'};
    const maintenance={appVersion:'0.1.0',engineVersion:'v1.2.3',releaseUrl:'https://github.com/MetaCubeX/mihomo/releases/latest',updates:[{name:'订阅线路',automatic:true,status:'服务运行且订阅已启用时，每小时检查',detail:'服务商提供新线路。'},{name:'网络引擎',automatic:false,status:'需手动升级',detail:'不自动安装。'},{name:'网站分流规则',automatic:false,status:'随软件版本维护',detail:'不自动更新。'}]};
    const access={browser:'edge',codexAvailable:true,integration:{system:{enabled:false,managed:false,backupAvailable:false},startup:{enabled:false,conflict:false},proxy:'127.0.0.1:17998',applications:{managed:false,restoreAvailable:false,proxy:'http://127.0.0.1:17998',scope:'系统代理与新应用启动环境'}}};
    const guard={enabled:false,active:false,allowed:false,phase:'locked',reason:'尚未启用',streak:0,latest:null,lastCheck:null,alerts:[],managed:[],actionResults:[],notification:null,proxy:'http://127.0.0.1:19100',scope:'仅保护使用此入口的应用',config:{...require('../src/ai-guard.cjs').DEFAULTS}};
    const residential={enabled:false,scope:'ai',server:'',port:'',username:'',hasPassword:false,expectedIp:'',dialerProxy:'PROJECT_US_AUTO',frontPinned:false,frontCandidates:['美国测试线路','日本测试线路'],frontWarning:'原自动前置待更换',policy:{...guard.config}};
    access.residential={...residential,guard};
    access.sandbox={gate:'Locked',allowed:false,extensionsDisabled:true,webrtcProtected:true,clientEnv:{...require('../src/settings.cjs').DEFAULTS.clientEnv},oauth:{configured:true}};
    access.integration.applications.systemProxy='http://127.0.0.1:17998';
    access.integration.computer={active:false,phase:'off',restoreAvailable:false,tunEnabled:false};
    return {network,lines,diagnostic,maintenance,access,guard,residential,at};
}
module.exports=fixtures;
