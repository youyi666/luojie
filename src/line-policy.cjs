'use strict';
// A policy belongs to one route, never to the global provider enable switches.
const fs = require('node:fs');
const { loadTools } = require('./settings.cjs');
const subs = require('./subscriptions.cjs');
const { protectedTool } = require('./residential.cjs');

const regions = [
    ['HK','香港',/香港|港岛|港島|香 港|香港特別行政區|九龙|九龍|深港|沪港|广港|\ud83c\udded\ud83c\uddf0|hong[ -]?kong|(?:^|[^a-z])(?:hk|hkg)(?![a-z])/i],
    ['TW','台湾',/台湾|台灣|臺灣|臺湾|臺中|新北|桃園|桃园|台北|臺北|台中|高雄|\ud83c\uddf9\ud83c\uddfc|taiwan|taipei|(?:^|[^a-z])(?:tw|tpe)(?![a-z])/i],
    ['US','美国',/美国|美國|洛杉矶|洛杉磯|纽约|紐約|西雅图|旧金山|圣何塞|芝加哥|达拉斯|硅谷|\ud83c\uddfa\ud83c\uddf8|united states|los angeles|san jose|seattle|new york|dallas|silicon valley|(?:^|[^a-z])(?:us|usa|lax|sfo)(?![a-z])/i],
    ['JP','日本',/日本|东京|東京|大阪|\ud83c\uddef\ud83c\uddf5|japan|tokyo|osaka|(?:^|[^a-z])(?:jp|nrt|tyo)(?![a-z])/i],
    ['SG','新加坡',/新加坡|狮城|獅城|\ud83c\uddf8\ud83c\uddec|singapore|(?:^|[^a-z])(?:sg|sgp)(?![a-z])/i],
    ['KR','韩国',/韩国|韓國|首尔|首爾|\ud83c\uddf0\ud83c\uddf7|korea|seoul|(?:^|[^a-z])kr(?![a-z])/i],
    ['GB','英国',/英国|英國|伦敦|倫敦|\ud83c\uddec\ud83c\udde7|united kingdom|london|(?:^|[^a-z])(?:uk|gb)(?![a-z])/i],
    ['DE','德国',/德国|德國|法兰克福|\ud83c\udde9\ud83c\uddea|germany|frankfurt|(?:^|[^a-z])de(?![a-z])/i],
    ['CA','加拿大',/加拿大|多伦多|温哥华|\ud83c\udde8\ud83c\udde6|canada|toronto|vancouver|(?:^|[^a-z])ca(?![a-z])/i],
    ['AU','澳大利亚',/澳大利亚|澳洲|悉尼|\ud83c\udde6\ud83c\uddfa|australia|sydney|(?:^|[^a-z])au(?![a-z])/i],
    ['FR','法国',/法国|法國|巴黎|\ud83c\uddeb\ud83c\uddf7|france|paris|(?:^|[^a-z])fr(?![a-z])/i],
    ['NL','荷兰',/荷兰|荷蘭|阿姆斯特丹|\ud83c\uddf3\ud83c\uddf1|netherlands|amsterdam|(?:^|[^a-z])nl(?![a-z])/i],
    ['OTHER','其他或未标注',null],
];
const GEMINI_EXCLUDED_REGIONS = ['HK'];
const GEMINI_BLOCKED_FILTER = '(?i)(香港|港岛|港島|香 港|九龙|九龍|深港|沪港|广港|\ud83c\udded\ud83c\uddf0|hong[ -]?kong|(?:^|[^a-z])(?:hk|hkg)(?![a-z])|澳门|澳門|macau|macao|俄罗斯|俄羅斯|russia|中国|中國|回国|回國)';
const USEU_FILTER = '(?i)(美国|美國|洛杉矶|洛杉磯|纽约|紐約|西雅图|旧金山|圣何塞|芝加哥|达拉斯|硅谷|\ud83c\uddfa\ud83c\uddf8|united states|los angeles|san jose|seattle|new york|dallas|silicon valley|(?:^|[^a-z])(?:us|usa|lax|sfo)(?![a-z])|英国|英國|伦敦|倫敦|\ud83c\uddec\ud83c\udde7|united kingdom|london|(?:^|[^a-z])(?:uk|gb)(?![a-z])|德国|德國|法兰克福|\ud83c\udde9\ud83c\uddea|germany|frankfurt|(?:^|[^a-z])de(?![a-z])|法国|法國|巴黎|\ud83c\uddeb\ud83c\uddf7|france|paris|(?:^|[^a-z])fr(?![a-z])|荷兰|荷蘭|阿姆斯特丹|\ud83c\uddf3\ud83c\uddf1|netherlands|amsterdam|(?:^|[^a-z])nl(?![a-z])|欧洲|歐洲|europe|瑞士|瑞典|波兰|意大利|西班牙|爱尔兰|芬兰|挪威|奥地利|比利时)';
const JP_FILTER = '(?i)(日本|东京|東京|大阪|\ud83c\uddef\ud83c\uddf5|japan|tokyo|osaka|(?:^|[^a-z])(?:jp|nrt|tyo)(?![a-z]))';
const USEU_REGIONS = new Set(['US', 'GB', 'DE', 'FR', 'NL']);
const DEFAULT_AUTO_POLICY = Object.freeze({ mode: 'automatic', subscriptionId: '', region: '', fallback: false, exclude: ['HK'], maxMultiplier: null, name: '' });
const geminiBlockedRe = new RegExp(GEMINI_BLOCKED_FILTER.replace(/^\(\?i\)/, ''), 'i');
const useuExtraRe = new RegExp(USEU_FILTER.replace(/^\(\?i\)/, ''), 'i');
const regionList = regions.map(([id,name])=>({id,name}));
const ids = new Set(regionList.map(x=>x.id));
function label(name) {
    return String(name).normalize('NFKC').replace(/[\u200B-\u200F\uFEFF]/g,'');
}
function region(name) { return regions.find(([, ,re])=>re?.test(label(name)))?.[0] || 'OTHER'; }
function isGeminiBlocked(name) { return geminiBlockedRe.test(label(name)); }
function tierOf(rowOrName) {
    const name = typeof rowOrName === 'string' ? rowOrName : rowOrName?.name || '';
    const reg = typeof rowOrName === 'string' ? region(name) : (rowOrName?.region || region(name));
    if (reg === 'HK' || isGeminiBlocked(name)) return 3;
    if (USEU_REGIONS.has(reg) || useuExtraRe.test(label(name))) return 0;
    if (reg === 'JP') return 1;
    return 2;
}
function multiplier(name) {
    const m=String(name).match(/(?:[x×]\s*(\d+(?:\.\d+)?))|(?:(\d+(?:\.\d+)?)\s*(?:倍|[x×](?![a-z])))/i);
    return m ? Number(m[1] || m[2]) : null;
}
// Optional device-wide country allowlist. Apply it at the provider boundary,
// so retry, a manual selector, and every underlying health pool see the same set.
function regionsFor(settings) {
    const allow=settings?.lineRegions;
    if(allow==null)return regionList;
    if(!Array.isArray(allow) || !allow.length || allow.some(id=>!ids.has(id) || id==='OTHER'))
        throw new Error('线路地区白名单无效');
    return regionList.filter(r=>allow.includes(r.id));
}
function permitted(settings,name){
    if (settings?.lineRegions==null)return true;
    if (!Array.isArray(settings.lineRegions))return false;
    const matches=regions.filter(([, ,re])=>re?.test(label(name)));
    return matches.length>0 && matches.every(([id])=>settings.lineRegions.includes(id));
}
function labelFilter(rows){
    return rows.length?'^('+rows.map(x=>literal(x.name)).join('|')+')$':'^$';
}
function providerFilter(rows,id){
    return labelFilter(rows.filter(x=>x.subscriptions.some(s=>s.id===id)));
}
function locked(settings,scope) {
    return Boolean(settings.residential?.enabled && settings.residential.scope!=='ai' ||
        scope!=='default' && (protectedTool(settings,scope) || settings.toolProxies?.[scope]?.length));
}
function normalize(input) {
    if (!input || typeof input!=='object' || Array.isArray(input)) throw new Error('线路偏好格式无效');
    const {mode,subscriptionId='',region:area='',fallback=false,failover=false,exclude=[],maxMultiplier=null,name=''}=input;
    if (Object.keys(input).some(k=>!['mode','subscriptionId','region','fallback','failover','exclude','maxMultiplier','name'].includes(k)) ||
        !['automatic','manual','follow'].includes(mode) ||
        typeof subscriptionId!=='string' || !/^[a-zA-Z0-9_-]{0,100}$/.test(subscriptionId) ||
        (area!=='' && !ids.has(area)) || typeof fallback!=='boolean' || typeof failover!=='boolean' ||
        !Array.isArray(exclude) || exclude.length>ids.size || exclude.some(x=>!ids.has(x)) ||
        (maxMultiplier!==null && (!Number.isFinite(maxMultiplier) || maxMultiplier<=0 || maxMultiplier>100)) ||
        typeof name!=='string' || name.length>256 || /[\u0000-\u001f]/.test(name) || (mode==='manual' && !name))
        throw new Error('线路选择无效，请重新选择订阅、地区和节点');
    if (mode==='follow') return {mode};
    if (area && exclude.includes(area)) throw new Error('首选地区不能同时被排除');
    return {mode,...(mode==='manual' && failover?{failover:true}:{}),subscriptionId,region:area,fallback:mode==='automatic' && !!area && fallback,exclude:[...new Set(exclude)].sort(),
        maxMultiplier,name:mode==='manual'?name:''};
}
function allowed(row,rule) {
    if (rule.subscriptionId && !row.subscriptions.some(s=>s.id===rule.subscriptionId)) return false;
    if (rule.exclude.includes(row.region)) return false;
    if (rule.maxMultiplier!==null && (row.multiplier==null || row.multiplier>rule.maxMultiplier)) return false;
    if (rule.region && row.region!==rule.region && !rule.fallback) return false;
    return rule.mode!=='manual' || row.name===rule.name;
}
function selectRows(rows,rule) {
    const selected=rows.filter(row=>allowed(row,rule));
    if (!selected.length) throw new Error(rule.mode==='manual'?'固定节点不在可用范围内，请先换线':'所选订阅和地区没有符合条件的节点，已保留原线路');
    if (rule.mode==='manual' && !rule.subscriptionId && selected[0].subscriptions.length>1)
        throw new Error('有同名节点，请先指定订阅');
    return selected;
}
function validLeaf(name) {
    return typeof name==='string' && name.length>0 && name.length<=256 && !/[\x00-\x1f]/.test(name) &&
        !/^(?:AI_|ADP_|PROJECT_|DIRECT$|COMPATIBLE$|PASS$|GLOBAL$|REJECT(?:-DROP)?$|CLASH_VERGE_7897$)/i.test(name) &&
        !subs.isNotice(name);
}
function catalog(providers,source=subs.providerFile) {
    const map=new Map();
    for (const p of providers) {
        const parsed=subs.parseProxies(fs.readFileSync(source(p.id),'utf8'));
        let names=parsed.proxies?.map(x=>x.name);
        // Share links carry their display name in the fragment (vmess uses ps).
        if (!names) {
            const text=parsed.format==='base64' ? Buffer.from(parsed.providerText,'base64').toString('utf8') : parsed.providerText || '';
            names=text.split(/\r?\n/).map(line=>{
                try {
                    const url=new URL(line.trim());
                    return url.hash ? decodeURIComponent(url.hash.slice(1)) :
                        url.protocol==='vmess:' ? JSON.parse(Buffer.from(line.trim().slice(8),'base64').toString('utf8')).ps : '';
                } catch { return ''; }
            });
        }
        for(const [i,name] of names.entries()){
            if(!validLeaf(name))continue;
            if(!map.has(name))map.set(name,{name,region:region(name),multiplier:multiplier(name),subscriptions:[]});
            // A subscription can reuse a display name for a different endpoint.
            const key=require('node:crypto').createHash('sha256')
                .update(JSON.stringify([p.id,name,parsed.proxies?.[i] ?? parsed.providerText])).digest('hex');
            map.get(name).subscriptions.push({id:p.id,key});
        }
    }
    return [...map.values()];
}
// Escape every label as a literal RE2 expression, including Mihomo's filter separator.
const literal = name=>name.replace(/[.*+?^$|(){}[\]\\]/g,'\\$&').replace(/\x60/g,'\\x60');
function rankedRows(rows,rule){
    const pinned=rule.mode==='manual';
    const area=pinned?region(rule.name):rule.region;
    const eligible=rows.filter(row=>{
        if(pinned && !rule.failover)return allowed(row,rule);
        if(pinned && (row.region!==area || (area==='OTHER' && row.name!==rule.name)))return false;
        return allowed(row,{...rule,mode:'automatic'});
    });
    const priority=x=>pinned?x.name===rule.name:x.region===area;
    return eligible.sort((a,b)=>Number(priority(b))-Number(priority(a)) ||
        (b.quality?.rank||0)-(a.quality?.rank||0) || a.name.localeCompare(b.name));
}
function compile(scope,group,input,rows,providers,url,verified=false) {
    const rule=normalize(input);
    if(rule.mode==='follow'){
        if(scope==='default')throw new Error('默认线路不能跟随自身');
        return [{name:group,type:'select',proxies:['PROJECT_PROXY']}];
    }
    const use=providers.map(p=>p.id).filter(k=>!rule.subscriptionId||k===rule.subscriptionId);
    if(!use.length)throw new Error('订阅已被线路偏好选用，请先更换线路偏好再停用或删除');
    // Each child has one exact provider leaf. Fallback follows the stable
    // priority order and returns to a recovered pin without overwriting it.
    if(verified || rule.failover){
        const id='ADP_LINE_'+scope;
        const ranked=rankedRows(rows,rule);
        if(!ranked.length){
            if(!verified)throw new Error('没有符合条件的线路');
            return [{name:group,type:'select',proxies:['REJECT']}];
        }
        const groups=ranked.map((r,i)=>({
            name:ranked.length===1?id:id+'_S'+i,type:'select',use:use.filter(k=>r.subscriptions.some(s=>s.id===k)),
            filter:'^('+literal(r.name)+')$'
        }));
        if(groups.length>1)groups.push({name:id,type:'fallback',url,'expected-status':'204',interval:30,lazy:false,proxies:groups.map(g=>g.name)});
        groups.push({name:group,type:'select',proxies:[id]});
        return groups;
    }
    const eligible=selectRows(rows,rule);
    const id='ADP_LINE_'+scope;
    const checks={url,'expected-status':'204',interval:30,lazy:false};
    const pool=(name,list)=>({
        name,...(rule.mode==='manual'?{type:'select'}:{type:'url-test',...checks,tolerance:50}),
        use,filter:'^('+list.map(x=>literal(x.name)).join('|')+')$'
    });
    const output=[];
    if(rule.mode==='automatic' && !rule.region){
        const tiers=[
            ['USEU',eligible.filter(x=>tierOf(x)===0)],
            ['JP',eligible.filter(x=>tierOf(x)===1)],
            ['OTHER',eligible.filter(x=>tierOf(x)>=2)],
        ].filter(([,list])=>list.length>0);
        if(tiers.length>1){
            const tierNames=[];
            for(const [tag,list] of tiers){
                const name=id+'_'+tag;
                tierNames.push(name);
                output.push(pool(name,list));
            }
            output.push({name:id,type:'fallback',...checks,proxies:tierNames});
        } else {
            output.push(pool(id,eligible));
        }
    } else {
        const primary=eligible.filter(x=>!rule.region || x.region===rule.region);
        const backup=eligible.filter(x=>rule.region && x.region!==rule.region);
        if(primary.length && backup.length){
            output.push(pool(id+'_FIRST',primary),pool(id+'_NEXT',backup),
                {name:id,type:'fallback',...checks,proxies:[id+'_FIRST',id+'_NEXT']});
        } else output.push(pool(id,eligible));
    }
    // The public selector has exactly one option so a stale cache cannot bypass the policy.
    output.push({name:group,type:'select',proxies:[id]});
    return output;
}
function scopes(settings){
    return [{id:'default',group:'PROJECT_PROXY'},...loadTools()].map(t=>({
        id:t.id,group:t.group,locked:locked(settings,t.id),policy:settings.linePolicies?.[t.id] || null
    }));
}
function plan(settings,body,rows) {
    const scope=body.scope ?? 'default',item=scopes(settings).find(x=>x.id===scope);
    if(!item) throw new Error('请选择有效的应用范围');
    if(item.locked) throw new Error('此应用由独立出口或专用代理管理，不能更改普通线路');
    if(settings.routingMode==='direct')throw new Error('请先退出直连模式');
    const old=item.policy;
    const options=body.policy===undefined?(old?.mode==='follow'?{}:old || {}):body.policy;
    if(!options || typeof options!=='object'||Array.isArray(options))throw new Error('线路偏好格式无效');
    const mode=body.mode ?? 'manual';
    if(scope==='default' && mode==='follow')throw new Error('默认线路不能跟随自身');
    const policy=normalize({...options,mode,name:body.name??''});
    // A user may explicitly pin a visible backup from the quick drawer.
    if(mode==='manual' && options.fallback && policy.region && !policy.exclude.includes(policy.region)){
        const pinned=rows.find(x=>x.name===policy.name);
        if(pinned && regionsFor(settings).some(r=>r.id===policy.region))policy.region=pinned.region;
    }
    if (policy.region && !regionsFor(settings).some(r=>r.id===policy.region))throw new Error('该地区不在本机允许范围内');
    if(policy.mode!=='follow')selectRows(rows.filter(r=>permitted(settings,r.name)),policy);
    return {...item,policy};
}
function assertSubscriptionFree(settings,id){
    if (scopes(settings).some(s=>s.policy?.subscriptionId===id))
        throw new Error('这份订阅正在被线路偏好使用，请先换到另一份订阅或全部订阅');
    if (!settings.fullComputer) return;
    const active=subs.list().filter(item=>item.enabled);
    if (!active.some(item=>item.id===id)) return;
    const remaining=active.filter(item=>item.id!==id && fs.existsSync(subs.providerFile(item.id)));
    const usable=settings.verifiedLines
        ? require('./line-quality.cjs').state(settings,remaining).allowed.length>0
        : catalog(remaining).some(row=>permitted(settings,row.name));
    if (!usable) throw new Error('全机接管期间请至少保留一份有可用节点的订阅。请先启用其他订阅，或关闭全机接管。');
}
async function verify(client,item,url='https://www.gstatic.com/generate_204',settings={}){
    if (settings.lineRegions!=null){
        const all=(await client.proxy('PROJECT_AUTO')).all;
        const checked=settings.verifiedLines?new Set(require('./line-quality.cjs').state(settings).allowed.map(x=>x.name)):null;
        if(!Array.isArray(all) || !all.length || all.some(name=>!permitted(settings,name) || checked && !checked.has(name)))
            throw new Error('自动线路池含有未允许的地区，已取消修改');
    }
    const {policy:rule,group,id}=item;
    if(rule.mode==='follow'){
        if((await client.proxy(group)).now!=='PROJECT_PROXY')throw new Error('未能跟随默认线路');
        return;
    }
    const root='ADP_LINE_'+id;
    const groups=(await client.proxies()).proxies || {};
    const branch=groups[root];
    if(!branch || groups[group]?.now!==root)throw new Error('内核未载入选线偏好');
    const pools=branch.type==='Fallback' ? branch.all : [root];
    if(rule.mode==='automatic'||rule.failover){
        await Promise.all(pools.filter(k=>groups[k]?.type==='URLTest').map(k=>client.groupDelay(k,url,5000,'204').catch(()=>null)));
        if(branch.type==='Fallback')await client.groupDelay(root,url,5000,'204').catch(()=>null);
    }
    const check=await client.delay(group,url,6000,'204').catch(()=>null);
    if(!(check?.delay>0))throw new Error('新线路未通过连通检测，已保留原线路');
    const live=(await client.proxies()).proxies || {};
    const providerMap=(await client.providers()).providers || {};
    let pool=root;
    for(let i=0;i<4 && live[pool]?.type==='Fallback' && live[pool].now;i++)pool=live[pool].now;
    const name=live[pool]?.now;
    const matches=Object.entries(providerMap).filter(([,p])=>p.proxies?.some(x=>(typeof x==='string'?x:x.name)===name)).map(([id])=>({id}));
    const candidate={name,region:region(name),multiplier:multiplier(name),subscriptions:matches};
    if(!validLeaf(name)||!permitted(settings,name)||!rankedRows([candidate],rule).length)
        throw new Error('选线结果与订阅或地区不匹配，已还原');
}
module.exports={labelFilter,rankedRows,regionsFor,permitted,providerFilter,assertSubscriptionFree,verify,regionList,region,multiplier,validLeaf,locked,normalize,allowed,selectRows,catalog,compile,scopes,plan,GEMINI_EXCLUDED_REGIONS,GEMINI_BLOCKED_FILTER,USEU_FILTER,JP_FILTER,USEU_REGIONS,DEFAULT_AUTO_POLICY,isGeminiBlocked,tierOf};
