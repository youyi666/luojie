'use strict';
const $ = FamilyKit.util.$, esc = FamilyKit.util.escapeHtml;
const panelHeaders = {};
const client = FamilyKit.createApi({ base: '/api/', timeout: 120000, headers:panelHeaders });
const signedIn = (async () => {
    const pair = /^#pair=([a-f0-9]{64})(&page=subs)?$/.exec(location.hash);
    if (pair) {
        history.replaceState(null,'',pair[2] ? '/#/nodes/subs' : '/#/overview');
        const response = await fetch('/api/session', {method:'POST', redirect:'error', cache:'no-store',
            headers:{'X-ADP':'1','X-ADP-Token':pair[1],'Content-Type':'application/json'},body:'{}'});
        if (!response.ok) throw new Error('登录已过期，请从络阶托盘重新打开面板');
        sessionStorage.setItem('panelSession',(await response.json()).data.session);
    }
    const session = sessionStorage.getItem('panelSession');
    if (session) panelHeaders['X-ADP-Token'] = session;
})();
const tokens = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(Number(n) || 0);
const bytes = n => { if (n == null) return '未提供'; const units = ['B','KB','MB','GB','TB']; let i = 0; while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; } return `${n.toFixed(i ? 1 : 0)} ${units[i]}`; };
const quotaRemaining = q => q.remainingText || bytes(q.remaining);
const quotaDate = q => q.expiresOn || (q.expiresAt ? new Date(q.expiresAt).toLocaleDateString('zh-CN') : null);
const ago = iso => { if (!iso) return '未提供更新时间'; const date = Date.parse(iso); if (!Number.isFinite(date)) return '未知时间'; const m = Math.max(0, Math.floor((Date.now() - date) / 60000)); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`; };
const dateText = iso => iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleString('zh-CN') : '服务商未提供';
let state = { tab: 'home', network: null, lines: null, diagnostic: null, checking: false };
let toastTimer;
function toast(message) { $('#toast').textContent = message; $('#toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.remove('show'), 4500); }
async function api(path, body) {
    await signedIn;
    let result;
    try {
        result = body === undefined ? await client.get(path) : await client.post(path, body, { headers: { 'X-ADP': '1' } });
        if (['network/overview','instance','status'].includes(path)) serviceState(true);
    } catch (error) {
        if (['network/overview','instance','status'].includes(path) || error.status===403) serviceState(false);
        throw error;
    }
    if (!result.ok) throw new Error(/(?:ECONNREFUSED|ECONNRESET|socket hang up|controller 超时)/i.test(result.error || '') ? '网络服务没有响应，请先连接网络后重试' : result.error || '操作未完成，请重试');
    if (body !== undefined && /^(subs\/|residential\/|guard\/(config|resume|pause)|computer\/|startup\/)/.test(path)) window.dispatchEvent(new Event('adp-config-changed'));
    return result.data;
}
function bind(selector, fn) {
    $(selector).addEventListener('click', e => runAction(e.currentTarget, () => fn(e.currentTarget)));
}
async function runAction(button, fn) {
    const wasDisabled = button.disabled; button.disabled = true;
    try { await fn(); } catch (error) { toast(error.message); }
    finally { button.disabled = wasDisabled || button.dataset.locked === 'true'; applyPreviewState(); }
}
function bindForm(selector, buttonSelector, fn) {
    $(selector).addEventListener('submit', e => { e.preventDefault(); runAction($(buttonSelector), fn); });
}
function confirmAction(text, { title = '确认操作', ok = '确定', danger = false } = {}) {
    const dialog = $('#confirmDialog');
    if (dialog.open) return Promise.resolve(false);
    $('#confirmTitle').textContent = title; $('#confirmText').textContent = text;
    $('#confirmOk').textContent = ok; $('#confirmOk').className = danger ? 'danger' : 'primary';
    dialog.returnValue = 'cancel';
    return new Promise(resolve => { dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }); dialog.showModal(); });
}
const writes = '#btnQuickAntigravity,#btnCheckResidential,#btnQuickOpenClaude,#btnQuickClaudeTerminal,#btnQuickOpenChatGPT,#btnQuickTestGemini,#btnReady,#btnLineAuto,#btnLineFollow,#btnQuickAutoLine,#btnPrefsQuickCheck,#btnRefreshSubs,#btnSubAdd,#btnSubText,#btnVergeScan,#btnCheckUpdates,#btnClientUpdateCheck,#btnClientUpdateApply,#btnBannerUpdate,#btnSidebarUpdate,#btnTerminal,#btnCodex,#btnUserApply,#btnUserRestore,#btnGitApply,#btnGitRestore,#btnApply,#btnApplyDirect,#btnApplyProxy,#btnStop,#btnAccessBrowser,#btnCodexCheck,#btnCaptureStart,#btnCaptureStop,#btnCaptureApply,#btnSystemApply,#btnSystemRestore,#siteForm button,[data-line],[data-use-sub],[data-sub-toggle],[data-sub-remove],[data-site-remove],[data-site-route],[data-import]';
function applyPreviewState() {
    const preview = Boolean(state.network?.preview);
    $('#previewNotice').hidden = !preview;
    $('#developmentNotice').hidden = !state.network?.development;
    if (preview) document.querySelectorAll(writes).forEach(button => { button.disabled = true; button.title = '只读预览，请在正式面板执行'; });
    if (preview) document.querySelectorAll('#btnBrowserFresh,#btnBrowserReset,#btnClientEnvSave,#btnOpenAuth,#btnClaudeCheck').forEach(button=>{button.disabled=true;button.title='只读预览，请在正式面板执行';});
    if (preview) document.querySelectorAll('#guardForm button,#btnGuardCheck,#btnGuardResume,#btnGuardPause,#btnStartupPrepare,[data-retry-activate],[data-refresh-from-diagnose],#btnGuardRegister,[data-guard-remove],#btnResidentialSave,#btnResidentialDisable,#btnHomePauseAI').forEach(b => { b.disabled = true; });
}
const routeName = route => route?.node === 'DIRECT' ? '直连' : route?.node === 'COMPATIBLE' ? '无可用节点（内核已回退）' : route?.resolved === false ? '未确认出站' : route?.node || '未确认出站';
const planNames = route => route?.subscriptions?.map(s => s.name).join('、') || (route?.node === 'DIRECT' ? '不使用订阅' : route?.node === 'COMPATIBLE' ? '当前订阅没有可用线路' : '未确认订阅归属');
const siteStates = {
    accessible: { text: '已收到正常响应', cls: 'ok', icon: 'status-ok' },
    redirect: { text: '已连接 · 页面跳转', cls: 'warnText', icon: 'status-maybe' },
    restricted: { text: '已连接 · 网站限制访问', cls: 'warnText', icon: 'status-maybe' },
    'response-error': { text: '已回应 · 页面异常', cls: 'warnText', icon: 'status-maybe' },
    failed: { text: '检测未通过', cls: 'bad', icon: 'status-off' },
    unknown: { text: '尚未检测', cls: 'muted', icon: 'status-unknown' },
};

function renderNetworkStatus() {
    const n = state.network; if (!n) return;
    const checks = n.sites.map(s => s.check).filter(Boolean);
    const fresh = checks.filter(c => Date.now() - Date.parse(c.at) < 10 * 60000);
    const failing = fresh.filter(c => c.proxy.state === 'failed' || c.proxy.state === 'response-error');
    const limited = fresh.filter(c => ['restricted','redirect'].includes(c.proxy.state));
    let title, explanation, cls;
    if (!n.engine.healthy) { title = n.engine.stopped ? '网络服务已停止' : '网络服务未就绪'; explanation = '先连接网络，再检查关注的网站。已有其它代理软件的连接不代表本软件可用。'; cls = 'bad'; }
    else if (!fresh.length) { title = '网络服务运行中，网站待检测'; explanation = '网络服务已响应。检测关注网站后，才能确认它们当前的连接结果。'; cls = 'muted'; }
    else if (failing.length) { title = `${failing.length} 个网站需要排查`; explanation = '先查看下方结果。可以比较代理与直连，再决定是否更新订阅或更换线路。'; cls = 'bad'; }
    else if (limited.length) { title = '线路有响应，部分网站仍需确认'; explanation = '网站返回了访问限制或跳转。网络已经连到对方，但不代表登录和页面功能都可用。'; cls = 'warnText'; }
    else { title = fresh.length === n.sites.length ? '关注的网站均已回应' : '已检测的网站有正常响应'; explanation = '本次检测已收到正常响应。浏览器仍打不开时，请到网站排障检查应用接入和其它依赖域名。'; cls = 'ok'; }
    $('#networkHeadline').textContent = title; $('#networkHeadline').className = cls;
    $('#networkExplanation').textContent = explanation;
    $('#statusPill').textContent = n.engine.healthy ? '服务正常' : '未连接';
    $('#statusPill').className = `pill ${n.engine.healthy ? 'ok' : 'bad'}`;
    $('#btnReady').hidden = n.engine.healthy;
}
function serviceLabel(check){
    const api=check?.service;
    if(!api)return '';
    const status={auth:'需要登录或密钥',restricted:'访问受限',accessible:'响应正常',failed:'连接失败',redirect:'跳转','response-error':'响应异常'};
    return 'API '+(api.status?api.status+' · ':'')+(status[api.state]||'待核实');
}
function renderSites() {
    window.dispatchEvent(new Event('adp-sites-rendered'));
    const list = state.network.sites;
    $('#siteList').innerHTML = list.length ? list.map(s => {
        const r = s.check, status = siteStates[r?.proxy.state || 'unknown'];
        const stale = r && Date.now() - Date.parse(r.at) >= 10 * 60000;
        const route = r?.route ? `${r.route.kind === 'direct' ? '直连' : r.route.kind === 'proxy' ? '代理' : '出站待确认'}${r.route.kind === 'proxy' ? ' · ' + r.route.node : ''}` : '出站未确认';
        return `<div class="site-row"><div class="site-mark ${status.cls}">${FamilyIcons.svg(status.icon)}</div><div class="grow"><strong>${esc(s.name)}</strong><span class="site-domain">${esc(s.host)}</span><div class="${status.cls} site-result">${state.checking ? '正在检测…' : status.text}${stale ? ' · 结果已过期' : ''}</div>${r?.service?`<small class="muted">${esc(serviceLabel(r))}</small>`:""}</div><div class="site-route"><span>${esc(route)}</span><small class="muted">${r ? esc(ago(r.at)) : '等待首次检测'}</small></div><button class="small" data-diagnose="${esc(s.url)}">排查</button></div>`;
    }).join('') : '<div class="empty">还没有关注的网站<br><small>在下方添加你需要访问的网站</small></div>';
    $('#siteManageList').innerHTML = list.map(s => `<div class="spread manage-site"><span>${esc(s.name)} · ${esc(s.host)}</span><button class="small" data-site-remove="${esc(s.url)}">移除</button></div>`).join('');
    const latest = list.map(s => s.check?.at).filter(Boolean).sort().at(-1);
    $('#siteCheckNote').textContent = state.checking ? '正在检测关注网站' : latest ? `最近检测 ${ago(latest)}` : '尚未检测';
}
function renderCurrentRoute() {
    const n = state.network, route = n.route;
    const active = n.subscriptions.filter(s => s.inUse && s.loaded);
    const current = active.length === 1 ? active[0] : null;
    $('#networkQuickFacts').innerHTML = [
        ['当前默认订阅', current?.name || (route.node === 'DIRECT' ? '当前直连' : n.engine.healthy ? '归属待确认' : '尚未连接')],
        ['这家订阅的剩余流量', current ? quotaRemaining(current.quota) : '未确认'],
        ['这家订阅的有效期', current && quotaDate(current.quota) ? current.quota.expired ? `已到期（${quotaDate(current.quota)}）` : quotaDate(current.quota) : current ? '服务商未提供' : '未确认'],
    ].map(([label,value]) => `<div><span class="muted">${label}</span><strong>${esc(value)}</strong></div>`).join('');
    $('#scopeRoutes').innerHTML = n.scopes.slice(1).map(s => `<div class="scope-row"><b>${esc(s.name)}</b><span>${esc(routeName(s.route))}</span><small class="muted">${esc(planNames(s.route))} · ${s.route.mode === 'automatic' ? '自动选线' : s.route.mode === 'direct' ? '直连' : '固定线路'}</small></div>`).join('');
    renderLineScope();
}
function quotaCard(s, actions = false, alert = null) {
    const q = s.quota;
    const percentage = q.total && q.used != null ? Math.min(100, q.used / q.total * 100) : null;
    const expiry = quotaDate(q) ? q.expired ? '已到期' : q.daysLeft === 0 ? '今日到期' : `${q.daysLeft} 天后到期` : '未提供有效期';
    const nodeFields = [q.sources?.remaining === 'node-name' ? '剩余流量' : null, q.sources?.expiry === 'node-name' ? '到期日期' : null].filter(Boolean);
    const sourceNote = nodeFields.length ? `<p class="muted quota-source">${nodeFields.join('、')}来自订阅节点名称，随订阅更新。</p>` : '';
    const active = s.inUse && s.loaded;
    const warning = alert ? `<p class="plan-warning ${alert.urgent ? 'bad' : 'warnText'}">${esc(alert.reasons.join('、'))}。${esc(alert.advice)}。</p>` : '';
    return `<article class="plan-card ${active ? 'in-use' : ''}"><div class="spread"><strong>${esc(s.name)}</strong><span class="pill ${q.expired ? 'bad' : active ? 'ok' : ''}">${q.expired ? '已到期' : active ? '正在使用' : s.enabled ? s.loaded ? '已启用' : '已保存 · 待应用' : '已停用'}</span></div><div class="quota-remaining"><strong>${esc(quotaRemaining(q))}</strong><span class="muted">${q.remaining == null ? '剩余流量未提供' : '剩余流量'}</span></div>${percentage == null ? '<div class="meter unavailable"></div>' : `<div class="meter ${percentage >= 90 ? 'near-limit' : ''}"><span style="width:${percentage}%"></span></div>`}<div class="spread muted"><span>已用 ${bytes(q.used)}</span><span>总量 ${bytes(q.total)}</span></div><div class="plan-expiry"><b class="${q.expired || (q.daysLeft != null && q.daysLeft <= 7) ? 'warnText' : ''}">${esc(expiry)}</b><span class="muted">${quotaDate(q) ? esc(quotaDate(q)) : '请在服务商账户确认'}</span></div>${sourceNote}<p class="muted">${esc(s.count ?? '未知')} 条线路 · 资料更新 ${esc(ago(s.quotaUpdatedAt))}</p>${warning}${actions ? `<div class="row">${s.enabled && s.loaded ? `<button class="primary" data-use-sub="${esc(s.id)}">选用此订阅</button>` : ''}<button data-sub-toggle="${esc(s.id)}" data-enabled="${!s.enabled}">${s.enabled ? '停用' : '启用'}</button><button data-sub-remove="${esc(s.id)}" class="small danger">删除</button></div><details><summary>订阅详情</summary><p class="muted masked-url">${esc(s.url || '手动导入的配置，没有在线更新链接')}</p><p class="muted">${s.kind === 'url' ? '在线订阅：网络服务运行时每小时检查新线路。' : '静态配置：不会自动获取新线路。'}</p></details>` : ''}</article>`;
}
function renderPlans() {
    const plans = state.network.subscriptions;
    if ($('#emptySubCard')) $('#emptySubCard').hidden = plans.length > 0;
    const alerts = subscriptionHealth(plans);
    const first = alerts[0];
    const banner = $('#subscriptionAlert');
    banner.hidden = !first;
    const extra = alerts.length > 1 ? `，另有 ${alerts.length - 1} 份订阅需关注` : '';
    const message = first ? `${first.plan.inUse ? '当前订阅' : '订阅'}「${first.plan.name}」${first.reasons.join('、')}${extra}` : '';
    if (banner.firstElementChild.textContent !== message) banner.firstElementChild.textContent = message;
    const byPlan = new Map(alerts.map(a => [a.plan, a]));
    const sorted = [...byPlan.keys(), ...plans.filter(p => !byPlan.has(p)).sort((a,b) => Number(b.inUse) - Number(a.inUse))];
    $('#subscriptionCards').innerHTML = sorted.map(p => quotaCard(p, true, byPlan.get(p))).join('') || '<p class="muted">暂无订阅。请在下方添加订阅链接。</p>';
}
async function loadNetwork() {
    const data = await api('network/overview');
    state.network = data;
    renderNetworkStatus(); renderSites(); renderCurrentRoute(); renderPlans(); applyPreviewState();
    return data;
}
let siteCheckTask;
async function checkWatchedSites() {
    if (siteCheckTask) return siteCheckTask;
    state.checking = true; if (state.network) renderSites();
    siteCheckTask = (async () => {
        try { await api('network/sites/check', {}); await loadNetwork(); }
        finally { state.checking = false; siteCheckTask = null; if (state.network) { renderSites(); renderNetworkStatus(); } }
    })();
    return siteCheckTask;
}
async function loadHome() {
    await Promise.all([loadNetwork(), loadAccess()]);

}

// 网站排障：本次探测的路由，与探测前观察到的应用连接分开呈现。
function resultCard(title, r) {
    const status = siteStates[r?.state || 'unknown'];
    return `<article class="card"><h3>${title}</h3><p class="diagnostic-state ${status.cls}">${status.text}</p><p>${r?.ms ? `${r.ms} ms` : '未确认响应时间'}${r?.status ? ` · HTTP ${r.status}` : ''}</p>${r?.error ? `<details><summary>连接细节</summary><p class="muted">${esc(r.error)}</p></details>` : ''}</article>`;
}
function evidenceText(r) {
    if (!r) return '<p class="muted">未取得本次检测的路由证据，暂时不能确认走了代理还是直连。</p>';
    return `<div class="kv"><span>实际路线</span><b>${r.kind === 'direct' ? '直连' : r.kind === 'proxy' ? '代理' : '无法确认'}</b><span>出站线路</span><span>${esc(r.node || '未确认')}</span><span>订阅</span><span>${esc(r.subscriptions.map(s => s.name).join('、') || (r.kind === 'direct' ? '不使用订阅' : '未确认归属'))}</span></div>`;
}
async function diagnoseSite() {
    $('#diagnoseProgress').hidden = false; $('#diagnoseResult').innerHTML = ''; $('#diagnoseEmpty').hidden = true;
    try {
        const r = await api('network/diagnose', { url: $('#diagnoseUrl').value, compare: $('#compareDirect').checked }); state.diagnostic = r;
        $('#diagnoseResult').innerHTML = `<p class="muted">${esc(r.host)} · ${esc(dateText(r.at))}</p><div class="chart-grid">${resultCard('通过本软件的分流规则', r.proxy)}${r.direct ? resultCard('不使用本软件代理', r.direct) : ''}</div><div class="chart-grid"><article class="card"><h2>本次检测实际走了哪里</h2>${evidenceText(r.route)}<p class="muted">这是本软件发起的检测，不代表你的浏览器使用了同一路线。</p></article><article class="card"><h2>检测前，你的应用是否经过这里</h2>${r.existing.length ? `<p>观察到 ${r.existing.length} 条访问该域名的连接。</p>${r.existing.map(c => `<div class="observed-route"><b>${esc(c.process || '未知应用')}</b>${evidenceText(c)}</div>`).join('')}<p class="muted">同域名可能有多个应用；不能仅凭域名确认某个浏览器已接入。</p>` : `<p>${r.observationAvailable ? '没有观察到该网站的已有连接。' : '未能读取已有连接。'}</p><p class="muted">可能是浏览器没有接入、连接已经结束，或正在访问其它依赖域名。这里无法据此判断它走了直连。</p><button data-go="access">查看应用接入方式</button>`}</article></div><article class="card next-step"><h2>下一步怎么做</h2><p>${esc(r.tip)}</p><div class="row"><button data-go="nodes" class="primary">测试并选择其它线路</button><button data-refresh-from-diagnose>更新订阅线路</button></div><details><summary>调整这个网站的访问方式</summary><p class="muted">仅影响接入本软件的应用，对当前域名及子域名生效。改完请重新检测。</p><div class="row"><button data-site-route="proxy">改为使用代理</button><button data-site-route="direct">改为直连</button><button data-site-route="auto">恢复默认规则</button></div></details></article>`;
        applyPreviewState();
    } finally { $('#diagnoseProgress').hidden = true; }
}
let policyKey='', savingPolicy=false, editorBusy=false;
const scopeId=()=>state.tab==='nodes'?$('#lineScope').value:'default';
const policyInfo=id=>state.network?.linePolicies?.find(p=>p.id===id);
const choices=()=>state.network?.regions || [];
function fillSelect(control,items,value){
    const stamp=JSON.stringify(items);
    if(control.dataset.items!==stamp){
        control.replaceChildren(...items.map(([id,text])=>new Option(text,id)));
        control.dataset.items=stamp;
    }
    control.value=items.some(([id])=>id===value)?value:(items[0]?.[0]??'');
}
function draftPolicy(){
    return {
        subscriptionId:$('#lineSubscription').value,
        region:$('#lineRegion').value,
        ...($('#lineMethod').value==='manual' && $('#pinFailover').checked?{failover:true}:{}),
        fallback:$('#lineMethod').value==='automatic' && $('#lineFallback').checked && !!$('#lineRegion').value,
        exclude:[...document.querySelectorAll('#lineExclusions input:checked')].map(el=>el.value),
        maxMultiplier:$('#lineMax').value===''?null:Number($('#lineMax').value)
    };
}
function filteredRows(rows,rule={}){
    return rows.filter(r=>(!rule.subscriptionId || r.subscriptions.some(s=>s.id===rule.subscriptionId)) &&
        (!rule.region || rule.region===r.region || rule.fallback) &&
        !rule.exclude?.includes(r.region) &&
        (rule.maxMultiplier==null || r.multiplier!=null && r.multiplier<=rule.maxMultiplier))
        .sort((a,b)=>Number(b.region===rule.region)-Number(a.region===rule.region));
}
let lastLineMethod='';
function changeEditor(){
    if(editorBusy)return;
    const nextMethod=$('#lineMethod').value;
    if(nextMethod==='manual' && lastLineMethod!=='manual' && !policyInfo(scopeId())?.policy?.mode){
        $('#pinFailover').checked=true;
    }
    lastLineMethod=nextMethod;
    policyKey='draft:'+scopeId();
    $('#policyError').hidden=true;
    updateEditor();
    renderLines();
}
function updateEditor(){
    const n=state.network, id=scopeId();
    if(!n || !['nodes','home'].includes(state.tab))return;
    const info=policyInfo(id);
    const scope=n.scopes.find(s=>s.id===id);
    if(!scope)return;
    const isFollow=info?.policy?.mode==='follow' || (!info?.policy && id!=='default' && scope.route.chain?.[1]==='PROJECT_PROXY');
    const saved=(isFollow?policyInfo('default')?.policy:info?.policy)||{};
    const key=JSON.stringify([id,saved,isFollow,n.subscriptions.map(s=>[s.id,s.enabled,s.loaded,s.name]),choices()]);
    const draft=policyKey==='draft:'+id;
    const reset=!draft && key!==policyKey;
    editorBusy=true;
    try {
        if(reset){
            policyKey=key;
            $('#policyError').hidden=true;
            const source=n.subscriptions.filter(s=>s.enabled && s.loaded);
            fillSelect($('#lineSubscription'),[['','全部已启用订阅'],...source.map(s=>[s.id,s.name])],saved.subscriptionId||'');
            fillSelect($('#lineRegion'),[['',n.regionLimited?'全部允许地区':'智能顺序（首选美欧，其次日本）'],...choices().map(x=>[x.id,x.name])],saved.region||'');
            const defaultExclude=!saved.mode?['HK']:(saved.exclude||[]);
            $('#lineExclusions').innerHTML=choices().map(r=>'<label class="check"><input type="checkbox" value="'+esc(r.id)+'"'+(defaultExclude.includes(r.id)?' checked':'')+'>'+esc(r.name)+'</label>').join('');
            $('#lineMethod').value=saved.mode==='manual'?'manual':'automatic';
            lastLineMethod=$('#lineMethod').value;
            $('#lineMax').value=saved.maxMultiplier??'';
            $('#lineFallback').checked=!!saved.fallback;
            $('#pinFailover').checked=saved.mode==='manual'?!!saved.failover:true;
        }
        const rule=draftPolicy(), manual=$('#lineMethod').value==='manual';
        const rows=filteredRows(state.lines?.rows||[],rule);
        const preferred=rows.filter(x=>!rule.region || x.region===rule.region).length;
        const pinned=draft?$('#pinnedNode').value:saved.name || scope.route.node;
        fillSelect($('#pinnedNode'),rows.map(x=>[x.name,x.name+(x.delay>0?' · '+x.delay+' ms':'')]),pinned);
        $('#pinField').hidden=!manual;
        $('#pinFailoverField').hidden=!manual;
        $('#autoFallbackField').hidden=manual;
        const quality=n.lineQuality;
        $('#qualityStats').hidden=!quality;
        if(quality){
            const detail=choices().map(x=>{
                const q=quality.byRegion[x.id];
                return q?x.name+' '+q.verified+'/'+q.total:'';
            }).filter(Boolean);
            $('#qualityStats').textContent='出口核验通过 · '+detail.join('　')+
                (quality.at?'　'+ago(new Date(quality.at).toISOString()):'')+'。未确认或地区不符的节点已隔离，每 30 分钟复查。';
            $('#qualityHint').textContent='通过 Cloudflare 核对出口国家。备用沿用订阅范围、地区限制和倍率上限。质量分综合响应时间、波动和最近 24 次核验的失败比例。';
        }
        $('#policyTitle').textContent=id==='default'?'默认线路':scope.name+' 专用线路';
        $('#regionNotice').textContent=quality?'已核验 '+quality.verified+' 条 · '+choices().map(r=>r.name).join('、'):n.regionLimited?'仅限 '+choices().map(r=>r.name).join('、'):'按节点名称识别地区';
        const locked=info?.locked || n.routingMode==='direct' || !n.engine.healthy || n.preview || savingPolicy;
        for(const el of $('#routeEditor').querySelectorAll('select,input'))el.disabled=!!locked;
        $('#lineFallback').disabled=!!locked||!rule.region||manual;
        const noMatch=state.lines && !rows.length;
        const invalid=rule.exclude.includes(rule.region) || !$('#lineMax').validity.valid;
        let label=info?.locked?'独立出口管理中':n.routingMode==='direct'?'直连中，暂停选线':
            savingPolicy?'正在校验并应用…':invalid?'请检查地区或倍率':!state.lines?'正在读取节点':
            noMatch?'无匹配节点，原线路保留':(draft?'待应用 · ':isFollow?'跟随默认 · ':saved.mode?'已保存 · ':'')+
            (rule.region && rule.fallback?preferred+' 首选 · '+(rows.length-preferred)+' 备用':rows.length+' 个可选节点');
        if(!draft && !locked && manual && saved.failover){
            const standby=rows.filter(x=>x.name!==saved.name && x.region===state.lines?.rows.find(r=>r.name===saved.name)?.region).length;
            label=scope.route.node==='REJECT'?'暂无已核验的同地区线路':scope.route.node!==saved.name?'备用运行中 · 等待主节点恢复':
                '已固定 · '+standby+' 条同地区备用';
        }
        $('#policyStatus').textContent=label;
        $('#policyStatus').className=draft || noMatch || invalid?'draft':saved.mode?'saved':'muted';
        const apply=$('#btnLineAuto');
        apply.textContent=savingPolicy?'应用中…':manual?'固定此节点':'应用自动选线';
        apply.disabled=!!(locked || invalid || !rows.length);
        apply.dataset.locked=String(apply.disabled);
        $('#btnLineFollow').disabled=!!locked;
        $('#lineScope').disabled=savingPolicy;
    }finally{editorBusy=false;}
}
$('#routeEditor').addEventListener('change',changeEditor);
$('#lineMax').addEventListener('input',changeEditor);
function renderLineScope() {
    if (!state.network) return;
    const scope = state.network.scopes.find(s => s.id === $('#lineScope').value);
    if (!scope) return;
    const aliveText = scope.route.alive === false ? '当前已选中（未连通）' : scope.route.alive === true ? '当前出站（已连通）' : '当前已选中';
    const subCls = scope.route.alive === false ? 'warnText' : 'muted';
    $('#lineCurrent').innerHTML = `<span class="muted">${aliveText}</span><b>${esc(routeName(scope.route))}</b><small class="${subCls}">${esc(planNames(scope.route))}${scope.route.alive === false ? ' · 节点测速未通过' : ''}</small>`;
    const follows=scope.route.chain?.[1]==='PROJECT_PROXY'||policyInfo(scope.id)?.policy?.mode==='follow';
    $('#lineAutomation').textContent=(follows?'跟随默认线路 · ':'')+(scope.route.mode==='automatic'
        ? '自动选线已开启（排除香港，首选美欧、其次日本），每 15 秒实时探测出站连通。' : scope.route.mode==='direct' ? '当前直连，不使用订阅线路。' : policyInfo(scope.id)?.policy?.failover?'主节点不可用时自动使用同地区备用，恢复后切回。':'固定节点，故障时将自动回退优选。');
    $('#btnLineFollow').hidden = $('#lineScope').value === 'default';
    if ($('#btnQuickAutoLine')) {
        $('#btnQuickAutoLine').hidden = !(scope.id === 'default' && scope.route.mode !== 'automatic' && state.network?.routingMode !== 'direct');
    }
    updateEditor();
}
function renderLines() {
    if (!state.lines) return;
    const filter = $('#nodeFilter').value.trim().toLowerCase();
    const scope = state.network?.scopes.find(s => s.id === $('#lineScope').value);
    const current = scope?.route.node;
    const totalAll = state.lines.rows.length;
    const afterPolicy = filteredRows(state.lines.rows, draftPolicy());
    const hiddenByFilter = totalAll - afterPolicy.length;
    const rows = afterPolicy.filter(r => `${r.name} ${r.subscriptions.map(s=>s.name).join(' ')}`.toLowerCase().includes(filter));
    const tip=$('#lineRecommendation');
    const best=state.lines.at && rows.find(x=>x.delay>0);
    if (state.lines.testError) {
        tip.hidden = false;
        tip.className = 'notice bad';
        const warnText = state.lines.outerWarnings?.length ? ` 检测到冲突：${esc(state.lines.outerWarnings.join('；'))}。` : '';
        tip.innerHTML = `全部线路测速未通过（${esc(state.lines.testError)}）。${warnText}可到「设置 → 复制诊断报告」查看具体原因。`;
    } else {
        tip.className = 'notice';
        tip.hidden = !best;
        if (best) tip.innerHTML='<div class="spread"><span>筛选范围内推荐 <b>'+esc(best.name)+'</b></span><button data-line="'+esc(best.name)+'" class="primary">固定此节点</button></div>';
    }
    $('#nodeCount').textContent = hiddenByFilter > 0 && !filter ? `${rows.length} / ${totalAll}（已排除 ${hiddenByFilter} 条默认过滤地区）` : String(rows.length);
    $('#nodeRows').innerHTML = rows.length ? rows.map(r => {
        const isCurrent = r.name === current;
        const isDeadCurrent = isCurrent && (r.state === 'failed' || r.alive === false);
        const badge = isCurrent ? (isDeadCurrent ? '<span class="pill bad">已选中 · 未连通</span>' : '<span class="pill ok">当前出站</span>') : '';
        const btnLabel = isCurrent ? (isDeadCurrent ? '已选中' : '使用中') : '选用';
        return `<article class="node-item ${isCurrent ? 'cur' : ''}">
        <div class="spread"><b>${esc(r.name)}</b>${badge}</div>
        <p class="muted">${esc([r.protocol,r.subscriptions.map(s=>s.name).join('、')||'未确认归属'].filter(Boolean).join(' · '))}</p>
        ${r.quality?`<p class="muted">出口已核验 · 质量 ${esc(r.quality.score)} 分 · ${esc(r.quality.samples)} 次核验 · 失败 ${esc(r.quality.loss)}%</p>`:''}
        <div class="spread"><span class="num ${r.state==='failed'?'bad':r.delay>200?'warnText':r.delay?'ok':'muted'}">${r.state==='failed'?'无法连通':r.delay?esc(r.delay)+' ms'+(state.lines.at?'':' · 历史'):'未测速'}</span>
        <button class="small" data-line="${esc(r.name)}">${btnLabel}</button></div>
        </article>`;
    }).join('') : '<p class="muted">没有符合条件的线路。可先添加或更新订阅。</p>';
    if(policyInfo(scopeId())?.locked || state.network?.routingMode==='direct' || savingPolicy)
        document.querySelectorAll('[data-line]').forEach(b=>b.disabled=true);
    updateEditor();
    applyPreviewState();
}
// Older daemons mix policy groups, previous local proxies and real nodes.
async function lineData(test = false) {
    const data = test ? await api('network/lines/test', { url: $('#lineTestUrl').value }) : await api('network/lines');
    const legacy = data.rows.some(row => !Object.hasOwn(row, 'protocol'));
    const catalog = legacy ? await api('groups') : null;
    const options = catalog?.groups?.find(g => g.name === 'PROJECT_PROXY')?.options;
    const nodes = new Map((catalog?.nodes || []).map(n => [n.name, n.type]));
    const rows = data.rows.filter(row => !legacy || (nodes.has(row.name) &&
        (!options || options.includes(row.name)) && !/^(?:AI_|ADP_|CLASH_VERGE_7897$|REJECT$|DIRECT$)/.test(row.name)))
        .map(row => ({...row, protocol:row.protocol || nodes.get(row.name)}));
    return { ...data, rows, recommended: rows.some(r => r.name === data.recommended) ? data.recommended : null };
}
async function loadLines() {
    await loadNetwork(); state.lines = await lineData(); updateEditor(); renderLines();
    $('#lineTestNote').textContent = '已有延迟仅作历史参考；点击“测试全部线路”获取当前结果。';
    $('#lineRecommendation').hidden = true;
}
async function testAllLines() {
    $('#lineTestNote').textContent = '正在测试全部线路，不修改你的选线设置；自动模式下出站仍可能变化…';
    try {
        state.lines = await lineData(true);
        window.dispatchEvent(new CustomEvent('lines-tested',{detail:state.lines}));
        renderLines();
        const good = state.lines.rows.filter(r=>r.state==='responsive').length;
        if (state.lines.testError) toast('全部线路测速未通过：' + state.lines.testError);
        $('#lineTestNote').textContent = state.lines.testError
            ? `0/${state.lines.rows.length} 条线路响应 · 错误：${state.lines.testError}`
            : `${good}/${state.lines.rows.length} 条线路响应 · 测试于 ${dateText(state.lines.at)} · ${state.lines.caveat}`;
        applyPreviewState();
    } catch (error) { $('#lineTestNote').textContent = '测试未完成，未切换线路。请检查网络服务是否运行后重试。'; throw error; }
}
async function chooseLine(name, mode='manual') {
    if(savingPolicy)return;
    const scope=scopeId(), policy=draftPolicy();
    if(mode==='manual' && !name)throw new Error('请选择要固定的节点');
    const action=mode==='manual'?'固定节点 '+name:mode==='follow'?'跟随默认线路':'自动优选';
    const target=state.network.scopes.find(s=>s.id===scope);
    const explain=mode==='follow'?'将取消此应用的独立选线偏好。':
        $('#lineSubscription').selectedOptions[0].text+' · '+$('#lineRegion').selectedOptions[0].text+
        (mode==='manual' && policy.failover?' · 同地区自动备用并切回':policy.fallback && mode==='automatic'?' · 允许跨地区备用':'')+'。';
    if (!await confirmAction(explain+' 规则将重新加载，现有连接可能受影响。',{title:target.name+' · '+action,ok:'确认应用'}))return;
    savingPolicy=true;
    $('#routeEditor').setAttribute('aria-busy','true');
    updateEditor();renderLines();
    try{
        const result=await api('network/lines/select',{scope,name,mode,policy});
        policyKey='';
        await loadNetwork();
        toast(result.message);
        $('#lineRecommendation').hidden=true;
    }catch(error){
        $('#policyError').hidden=false;
        $('#policyError').textContent=error.message;
        throw error;
    }finally{
        savingPolicy=false;
        $('#routeEditor').setAttribute('aria-busy','false');
        updateEditor();renderLines();
    }
}

// 订阅接入只在后端确认生效后显示成功，保存成功但启用失败时给出重试入口。
async function addSubscription(body) {
    $('#subAddProgress').textContent = '正在下载并校验订阅，随后启用线路。请勿重复提交…'; $('#subAddResult').hidden = true;
    try {
        const r = await api('subs/quick-add', body);
        $('#subAddResult').hidden = false;
        $('#subAddResult').innerHTML = r.active ? `<b class="ok">${esc(r.subscription.name)} 已启用</b><p>已加入 ${esc(r.subscription.count)} 条线路。可在网络诊断中检查关注的网站。</p><button data-go="health">前往网络诊断</button>` : `<b class="warnText">订阅已保存，尚未确认启用</b><p>${esc(r.error || '网络服务或网站验证尚未通过。原有线路可能仍在使用。')}</p><button data-retry-activate class="primary">重试连接网络</button>`;
        if (r.active) { $('#subUrl').value = ''; $('#subText').value = ''; }
        await loadNetwork();
    } catch (error) {
        $('#subAddResult').hidden = false;
        $('#subAddResult').innerHTML = `<b class="bad">订阅添加失败</b><p>${esc(error.message || '下载或校验订阅失败')}</p>`;
        throw error;
    } finally { $('#subAddProgress').textContent = ''; }
}
async function refreshSubscriptions(output) {
    $(output).textContent = '正在向服务商获取最新线路…';
    try {
        const result = await api('subs/refresh-active', {});
        $(output).textContent = result.results.map(r => `${r.name}：${r.ok ? '已更新' : (r.error || '更新失败')}`).join('；') + `。${result.applied ? '已应用到当前网络，请重新检测网站。' : result.error || '尚未应用到运行中的网络。'}`;
        await loadNetwork();
    } catch (error) { $(output).textContent = '订阅更新未完成，仍保留原线路。可稍后重试。'; throw error; }
}
async function connectNetwork() {
    const r = await api('ready', {});
    $('#readyResult').hidden = false;
    $('#readyResult').innerHTML = `<b class="${r.ok ? 'ok' : 'warnText'}">${r.ok ? '网络服务已连接，常用测试地址已回应' : '连接未完成，请检查订阅和线路'}</b><details><summary>查看检查详情</summary><ol>${r.steps.map(s=>`<li>${s.ok?'✓':'×'} ${esc(s.name)}${s.detail?'：'+esc(s.detail):''}</li>`).join('')}</ol></details>`;
    await loadNetwork();
    if (r.ok) checkWatchedSites().catch(e => toast(e.message));
}

async function loadSettings() {
    const [updates, status, notif] = await Promise.all([api('maintenance'), api('status'), api('notifications').catch(() => null)]);
    renderMaintenance(updates);
    if (notif) renderNotifications(notif);
    $('#accessSettings').innerHTML = `<div class="kv"><span>本软件代理地址</span><code>${esc(status.proxyUrl)}</code><span>Windows 系统代理</span><span>${status.systemProxy?.enable ? esc(status.systemProxy.server) : '未开启系统代理'}</span><span>用户代理设置</span><span>${status.userEnv.applied ? '已为后续启动的应用设置' : '未设置'}</span></div><p class="muted">浏览器需在其支持的代理设置中使用本软件地址；已有其它代理工具或 VPN 时，实际路线可能不同。用“网站排障”观察已有连接。</p>`;
    $('#advancedState').textContent = `Git 代理：${status.gitProxy.https || status.gitProxy.http || '未设置'}；服务恢复检查：${status.watchdog.lastAction || '尚无恢复动作'}。恢复机制只负责网络进程，不保证网站可访问。`;
    if ($('#injTool').options.length === 1) for (const tool of status.tools) $('#injTool').insertAdjacentHTML('beforeend', `<option value="${esc(tool.id)}">${esc(tool.label)}</option>`);
}
function renderNotifications(data) {
    const fo = data?.failover || {};
    const n = data?.ntfy || {};
    const onlineText = fo.online === true ? '出站连通正常' : fo.online === false ? `已检测到掉线（${fo.lastError || '等待恢复'}）` : '等待首次探测';
    const switchText = fo.lastSwitch?.to ? ` · 最近切线：${fo.lastSwitch.from || '未知'} → ${fo.lastSwitch.to}（${fo.lastSwitch.ms || 0}ms）` : '';
    $('#failoverStatusText').textContent = `${onlineText} · 每 ${fo.intervalSec || 15}s 检测${fo.currentNode ? ` · 当前：${fo.currentNode}` : ''}${switchText}`;
    $('#ntfyEnabled').checked = n.enabled !== false;
    $('#ntfyOnSwitch').checked = n.notifyOnSwitch !== false;
    $('#ntfyServer').value = n.server || 'https://ntfy.sh';
    $('#ntfyTopic').value = '';
    $('#ntfyTopic').placeholder = n.configured ? `已配置（${n.topicMasked}），留空保持不变` : '留空自动读取环境变量 NTFY_TOPIC（或外部 .env 配置）';
    $('#ntfyCooldown').value = n.cooldownSec || 300;
    const sourceLabel = { settings: '来自本机设置', env: '来自环境变量 NTFY_TOPIC', 'legacy-env': '已从外部 .env 文件读取', none: '尚未配置主题' }[n.source] || '未配置';
    $('#ntfySourceHint').textContent = `当前主题状态：${sourceLabel}${n.configured ? `（${n.topicMasked}）` : ''}。掉线告警采用直连发送，代理断线时也能送达手机。`;
}
let clientUpdateState = null;
let clientUpdating = false;
function renderClientUpdate(cu) {
    if (!cu || clientUpdating) return;
    clientUpdateState = cu;
    const ver = cu.currentVersion ? 'v' + cu.currentVersion : '—';
    const sideVer = $('#clientVersion');
    if (sideVer) sideVer.textContent = ver;
    const sideBtn = $('#btnSidebarUpdate');
    const hasNew = Boolean(cu.latest && (cu.canApply || cu.state === 'available'));
    if (sideBtn) {
        sideBtn.textContent = hasNew ? `更新 v${cu.latest}` : '检查更新';
        sideBtn.classList.toggle('has-update', hasNew);
    }
    const releaseHref = cu.releaseUrl && /^https:\/\/github\.com\/youyi666\/luojie\//i.test(cu.releaseUrl)
        ? cu.releaseUrl : 'https://github.com/youyi666/luojie/releases/latest';
    if ($('#clientReleaseLink')) $('#clientReleaseLink').href = releaseHref;
    if ($('#bannerReleaseLink')) $('#bannerReleaseLink').href = releaseHref;

    const pill = $('#clientUpdatePill');
    const summary = $('#clientUpdateSummary');
    const detail = $('#clientUpdateDetail');
    const applyBtn = $('#btnClientUpdateApply');
    if (pill && summary && detail && applyBtn) {
        let pillText = '未检查', pillCls = 'pill', sumText = `当前版本 ${ver}`, detText = '';
        if (cu.state === 'pending' && cu.canApply) {
            pillText = `新版本 v${cu.latest}`; pillCls = 'pill ok';
            sumText = `新版本 v${cu.latest} 已下载并校验完成。点击下方「立即安装并重启」即可自动升级（约 5 秒，保留所有配置）。`;
            detText = `当前版本 ${ver}${cu.checkedAt ? ' · 检查于 ' + dateText(cu.checkedAt) : ''}`;
        } else if (cu.state === 'available' && cu.latest) {
            pillText = `发现 v${cu.latest}`; pillCls = 'pill ok';
            sumText = `发现新版本 v${cu.latest}（当前 ${ver}）。当前为免安装版或源码版，请打开发布页下载更新。`;
            detText = cu.detail || '';
        } else if (cu.state === 'current') {
            pillText = cu.autoSilent ? '自动无感更新' : '已是最新'; pillCls = 'pill ok';
            sumText = cu.autoSilent
                ? `当前版本 ${ver} · 已开启后台自动无感升级，发现新版本将静默下载校验并自动完成更新，无需手动操作。`
                : `当前版本 ${ver} 已是最新版本。`;
            detText = (cu.checkedAt ? '上次检查：' + dateText(cu.checkedAt) : '') + (cu.autoSilent ? (cu.checkedAt ? ' · ' : '') + '每 2 小时自动静默检查' : '');
        } else if (cu.state === 'installed') {
            pillText = cu.autoSilent ? '自动无感更新' : '已更新'; pillCls = 'pill ok';
            sumText = cu.autoSilent
                ? `当前版本 ${ver} · 已开启后台自动无感升级，发现新版本将静默下载校验并自动完成更新，无需手动操作。`
                : `当前版本 ${ver} 已完成安装。`;
            detText = (cu.checkedAt ? '更新于：' + dateText(cu.checkedAt) : '') + (cu.autoSilent ? (cu.checkedAt ? ' · ' : '') + '每 2 小时自动静默检查' : '');
        } else if (cu.state === 'failed') {
            pillText = '检查失败'; pillCls = 'pill bad';
            sumText = `检查或安装更新未完成（当前 ${ver}）。`;
            detText = cu.detail || '请检查网络或代理状态后重试。';
        } else if (!cu.installed) {
            pillText = '手动更新';
            sumText = `当前版本 ${ver}（免安装版或源码版）。点击「检查更新」可查询最新发布。`;
            detText = cu.detail || '';
        } else {
            pillText = '自动无感更新'; pillCls = 'pill ok';
            sumText = `当前版本 ${ver} · 已开启后台自动无感升级，发现新版本将静默下载校验并自动完成更新，无需手动操作。`;
            detText = '每 2 小时自动静默检查，不打扰使用。';
        }
        pill.textContent = pillText;
        pill.className = pillCls;
        summary.textContent = sumText;
        detail.textContent = detText;
        applyBtn.hidden = !(cu.installed && cu.canApply && cu.latest);
        if (!applyBtn.hidden) applyBtn.textContent = `立即安装并重启（v${cu.latest}）`;
    }

    const banner = $('#clientUpdateBanner');
    const bannerText = $('#clientUpdateBannerText');
    const bannerBtn = $('#btnBannerUpdate');
    const bannerLink = $('#bannerReleaseLink');
    if (banner && bannerText && bannerBtn && bannerLink) {
        if (cu.installed && cu.canApply && cu.latest) {
            banner.hidden = false;
            banner.className = 'notice ready';
            bannerText.textContent = `新版本 v${cu.latest} 已就绪（已通过签名校验）。点击按钮即可自动安装并重启，保留全部订阅和设置。`;
            bannerBtn.hidden = false;
            bannerBtn.textContent = '立即安装并重启';
            bannerLink.hidden = true;
        } else if (cu.state === 'available' && cu.latest) {
            banner.hidden = false;
            banner.className = 'notice ready';
            bannerText.textContent = `发现新版本 v${cu.latest}（当前 ${ver}）。当前为免安装或源码版，请前往发布页下载。`;
            bannerBtn.hidden = true;
            bannerLink.hidden = false;
        } else {
            banner.hidden = true;
            bannerBtn.hidden = true;
            bannerLink.hidden = true;
        }
    }
}

async function applyClientUpdate(targetVersion) {
    const label = targetVersion ? 'v' + targetVersion : '新版本';
    const ok = await confirmAction(
        `将短暂中断网络约 5 秒以安装 ${label} 并自动重新打开络阶，所有订阅和代理设置均会保留。立即更新吗？`,
        { title: '立即安装并重启', ok: '立即安装并重启' }
    );
    if (!ok) return;
    let oldInfo = null;
    try {
        const res = await fetch('/api/instance', { cache: 'no-store' });
        if (res.ok) oldInfo = (await res.json())?.data || null;
    } catch { /* ignore */ }
    const oldVersion = oldInfo?.version || clientUpdateState?.currentVersion || '';
    const oldBuildId = oldInfo?.buildId || '';

    clientUpdating = true;
    const progress = `正在安装 ${label} 并自动重启络阶，请勿关闭窗口（约 5–10 秒）…`;
    const banner = $('#clientUpdateBanner');
    if (banner) {
        banner.hidden = false;
        banner.className = 'notice ready';
        $('#clientUpdateBannerText').textContent = progress;
        $('#btnBannerUpdate').hidden = true;
        $('#bannerReleaseLink').hidden = true;
    }
    if ($('#clientUpdateSummary')) $('#clientUpdateSummary').textContent = progress;
    if ($('#btnClientUpdateApply')) $('#btnClientUpdateApply').disabled = true;
    if ($('#btnClientUpdateCheck')) $('#btnClientUpdateCheck').disabled = true;
    if ($('#btnSidebarUpdate')) $('#btnSidebarUpdate').disabled = true;

    try {
        await api('client-update/apply', {});
    } catch (error) {
        clientUpdating = false;
        if ($('#btnClientUpdateApply')) $('#btnClientUpdateApply').disabled = false;
        if ($('#btnClientUpdateCheck')) $('#btnClientUpdateCheck').disabled = false;
        if ($('#btnSidebarUpdate')) $('#btnSidebarUpdate').disabled = false;
        if (clientUpdateState) renderClientUpdate(clientUpdateState);
        throw error;
    }

    let sawDown = false;
    const deadline = Date.now() + 60000;
    let finishedMsg = '';
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 1500));
        try {
            const res = await fetch('/api/instance', { cache: 'no-store' });
            if (!res.ok) { sawDown = true; continue; }
            const data = (await res.json())?.data;
            if (!data) continue;
            const changed = (data.version && oldVersion && data.version !== oldVersion) || (oldBuildId && data.buildId && data.buildId !== oldBuildId);
            if (changed) {
                finishedMsg = `✓ 已成功更新至 v${data.version || targetVersion}！新版本窗口已自动打开（如未自动弹出，点击右下角托盘图标即可打开）。`;
                toast(`已成功更新至 v${data.version || targetVersion}`);
                break;
            }
            if (sawDown) {
                finishedMsg = `更新未完成，已自动恢复原版本 v${data.version || oldVersion}，请从托盘重新打开面板查看详情。`;
                toast('更新未完成，已恢复原版本');
                break;
            }
        } catch {
            sawDown = true;
        }
    }
    if (!finishedMsg) {
        finishedMsg = '安装重启耗时较长，请检查系统托盘或桌面快捷方式重新打开络阶。';
    }
    clientUpdating = false;
    if ($('#btnClientUpdateCheck')) $('#btnClientUpdateCheck').disabled = false;
    if ($('#btnSidebarUpdate')) $('#btnSidebarUpdate').disabled = false;
    if ($('#clientUpdateSummary')) $('#clientUpdateSummary').textContent = finishedMsg;
    if ($('#clientUpdateBannerText')) $('#clientUpdateBannerText').textContent = finishedMsg;
    if ($('#btnClientUpdateApply')) { $('#btnClientUpdateApply').disabled = false; $('#btnClientUpdateApply').hidden = true; }
}

async function checkClientUpdate() {
    if ($('#clientUpdateSummary')) $('#clientUpdateSummary').textContent = '正在连接更新源并校验签名，请稍候…';
    if (state.tab !== 'prefs') toast('正在检查客户端更新…');
    const cu = await api('client-update/check', {});
    renderClientUpdate(cu);
    if (cu.installed && cu.canApply && cu.latest) {
        await applyClientUpdate(cu.latest);
    } else if (cu.state === 'available' && cu.latest) {
        toast(`发现新版本 v${cu.latest}，当前为免安装/源码版，请从发布页下载更新`);
    } else if (cu.state === 'current') {
        toast(`当前 v${cu.currentVersion} 已是最新版本`);
    } else if (cu.state === 'failed') {
        toast(`检查更新未完成：${cu.detail || '请检查网络后重试'}`);
    }
}

function renderMaintenance(data) {
    if (data.clientUpdate) renderClientUpdate(data.clientUpdate);
    $('#versionInfo').textContent = `本软件 ${data.appVersion} · 网络引擎 ${data.engineVersion || '服务未运行，版本待确认'}`;
    if (/^https:\/\/github\.com\/MetaCubeX\/mihomo\/releases(?:\/|$)/i.test(data.releaseUrl)) $('#engineReleaseLink').href = data.releaseUrl;
    $('#engineVersion').textContent=data.engineVersion?'Mihomo '+data.engineVersion:'内核版本待确认';
    const versionSummary = data.latest ? `官方稳定版 ${data.latest.version} · 检查于 ${dateText(data.latest.checkedAt)}。` : '尚未检查官方版本。';
    $('#engineReleaseStatus').textContent = versionSummary + (data.daily ? '已安排每日自动升级。' : '当前不会自动下载安装。');
    $('#updatePolicies').innerHTML = data.updates.map(u=>`<div class="update-row"><div><b>${esc(u.name)}</b><span class="pill ${u.automatic ? 'ok' : ''}">${u.automatic ? '自动检查' : '手动维护'}</span></div><div><strong>${esc(u.status)}</strong><p class="muted">${esc(u.detail)}</p></div></div>`).join('');
}
const outputAdvanced = value => { $(state.tab==='settings'?'#serviceResult':'#advOut').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); };
async function snippet() { $('#snippet').textContent = (await api(`inject/snippet?${new URLSearchParams({ shell: $('#injShell').value, tool: $('#injTool').value })}`)).text; }

bind('#btnReady', connectNetwork);
bind('#btnHomeCheck', checkWatchedSites);
bind('#btnRefreshSubs', () => refreshSubscriptions('#subRefreshOut'));
bind('#btnGoDiagnose', async()=>showTab('diagnose')); bind('#btnGoLines', async()=>showTab('nodes')); bind('#btnGoSubs', async()=>showTab('subs'));
bindForm('#siteForm', '#siteForm button', async () => { await api('network/sites', { url: $('#siteUrl').value, name: $('#siteName').value }); $('#siteUrl').value = ''; $('#siteName').value = ''; await loadHome(); });
bindForm('#diagnoseForm', '#btnDiagnose', diagnoseSite);
bindForm('#quickSubForm', '#btnSubAdd', () => addSubscription({ url: $('#subUrl').value, name: $('#subName').value || undefined }));
bindForm('#ntfyForm', '#btnNtfySave', async () => {
    const topic = $('#ntfyTopic').value.trim();
    const payload = {
        enabled: $('#ntfyEnabled').checked,
        notifyOnSwitch: $('#ntfyOnSwitch').checked,
        server: $('#ntfyServer').value.trim(),
        cooldownSec: Number($('#ntfyCooldown').value),
    };
    if (topic) payload.topic = topic;
    const data = await api('notifications/config', payload);
    renderNotifications(data);
    $('#ntfyResult').textContent = '通知设置已保存。';
});
bind('#btnNtfyTest', async () => {
    const r = await api('notifications/test', {});
    $('#ntfyResult').textContent = r.ok ? `已通过直连 ntfy 发送测试通知（HTTP ${r.status}），请查看手机。` : `发送失败：${r.error || '请检查主题配置与网络'}`;
    toast(r.ok ? '测试通知已发送' : '测试通知发送失败');
});
bind('#btnFailoverCheck', async () => {
    const r = await api('failover/check', {});
    const data = await api('notifications');
    renderNotifications(data);
    toast(r.ok ? (r.action === 'switched' ? `已切换至 ${r.to || '备用线路'}` : '出站连通正常') : `检测未通过：${r.error || ''}`);
});
bind('#btnSubText', () => addSubscription({ text: $('#subText').value }));
bind('#btnTestAll', testAllLines); bind('#btnLineAuto', ()=>chooseLine($('#lineMethod').value==='manual'?$('#pinnedNode').value:null,$('#lineMethod').value)); bind('#btnLineFollow', ()=>chooseLine(null,'follow'));
if ($('#btnQuickAutoLine')) bind('#btnQuickAutoLine', async () => {
    await api('network/lines/select', { scope: 'default', mode: 'automatic' });
    await loadLines();
    toast('已切回自动优选');
});
if ($('#btnPrefsQuickCheck')) bind('#btnPrefsQuickCheck', async () => {
    const out = $('#prefsQuickCheckResult');
    if (out) out.textContent = '正在检测真实出站连通性…';
    const r = await api('failover/check', {});
    const msg = r.ok
        ? (r.action === 'switched' ? `已自动切换至备用线路：${r.to || '可用线路'}` : '✓ 网络连接正常（已通过真实出站测试）')
        : `⚠ 检测到网络异常：${r.error || '请尝试点击「一键修复」'}`;
    if (out) out.textContent = msg;
    toast(msg);
});
if ($('#toggleAdvancedMode')) bind('#toggleAdvancedMode', async () => {
    setAdvanced(!isAdvanced());
    toast(isAdvanced() ? '已开启高级模式，显示全部开发者功能' : '已切回简洁模式');
});
$('#lineScope').addEventListener('change',()=>{renderLineScope();renderLines();}); $('#nodeFilter').addEventListener('input',renderLines);
bind('#btnVergeScan', async()=>{
    const list = await api('subs/verge-scan',{});
    $('#vergeList').innerHTML = list.length ? list.map(p=>`<label class="check"><input type="checkbox" value="${esc(p.uid)}" ${p.current?'checked':''}>${esc(p.name)} · ${esc(p.count)} 条线路</label>`).join('')+'<button data-import class="primary">导入并应用</button>' : '<p class="muted">没有找到可导入的订阅。</p>';
});
bind('#btnCheckUpdates',async()=>{renderMaintenance(await api('maintenance/check',{}));toast('已检查官方稳定版，未安装更新。');});
bind('#btnClientUpdateCheck', checkClientUpdate);
bind('#btnSidebarUpdate', checkClientUpdate);
bind('#btnClientUpdateApply', () => applyClientUpdate(clientUpdateState?.latest));
bind('#btnBannerUpdate', () => applyClientUpdate(clientUpdateState?.latest));
bind('#btnTerminal',async()=>{await api('inject/terminal',{tool:$('#injTool').value||undefined});$('#accessResult').textContent='已打开接入本软件的终端。请在新窗口运行需要联网的应用。';});
bind('#btnCodex',()=>launchCodexClient());
bind('#btnSnippet',snippet);bind('#btnCopy',async()=>{if(!$('#snippet').textContent)await snippet();await navigator.clipboard.writeText($('#snippet').textContent);toast('命令已复制');});
for(const [selector,route,text] of [['#btnUserApply','user-env/apply','为之后新启动的应用设置用户代理？可能影响其它程序。原值会备份。'],['#btnGitApply','git/apply','让所有 Git 命令使用本软件代理？原值会备份。']])bind(selector,async()=>{if(await confirmAction(text)){outputAdvanced(await api(`inject/${route}`,{}));await loadSettings();}});
for(const [selector,route] of [['#btnUserRestore','user-env/restore'],['#btnGitRestore','git/restore']])bind(selector,async()=>{outputAdvanced(await api(`inject/${route}`,{}));await loadSettings();});
for(const [selector,match] of [['#btnApply',undefined],['#btnApplyDirect','DIRECT'],['#btnApplyProxy','PROJECT_PROXY']])bind(selector,async()=>{const r=await api('apply',match?{match}:{});outputAdvanced(r.reloaded?'配置已应用到当前网络':'配置已保存，网络服务尚未运行');await loadNetwork();});
bind('#btnStop',async()=>{if(!await confirmAction('停止后，接入本软件的应用可能无法联网。服务不会自动恢复，直到你再次连接。',{title:'停止网络服务',ok:'停止',danger:true}))return;let r=await api('stop',{});if(r.refused){if(!await confirmAction(`仍有应用正在使用：\n${r.dependencies.join('\n')}\n仍要停止吗？`,{title:'仍有应用联网',ok:'仍然停止',danger:true}))return;r=await api('stop',{force:true});}outputAdvanced('网络服务已停止');await loadNetwork();});
document.querySelectorAll('.logBtn').forEach(button=>button.addEventListener('click',()=>runAction(button,async()=>{$('#logText').textContent=(await api(`logs?which=${button.dataset.log}`)).text||'暂无记录';})));

document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.go) return showTab(b.dataset.go);
    if (b.dataset.diagnose) return openSiteCheck(b.dataset.diagnose);
    if (b.dataset.useSub) return runAction(b,async()=>{
        $('#lineScope').value='default';
        await showTab('nodes');
        $('#lineSubscription').value=b.dataset.useSub;
        if(!$('#lineSubscription').value)throw new Error('订阅尚未就绪，请先启用');
        $('#lineMethod').value='automatic';
        changeEditor();
        $('#lineRegion').focus();
    });
    if (b.dataset.line) return runAction(b,()=>chooseLine(b.dataset.line));
    if (b.dataset.siteRemove) return runAction(b,async()=>{await api('network/sites',{url:b.dataset.siteRemove,remove:true});await loadNetwork();});
    if (b.dataset.siteRoute) return runAction(b,async()=>{if(!await confirmAction('修改将影响通过本软件访问当前域名及子域名的应用。',{title:'调整网站路线',ok:'应用'}))return;const r=await api('network/site-route',{url:state.diagnostic.url,route:b.dataset.siteRoute});toast(r.apply.reloaded?'已应用，请重新检测':'已保存，连接网络后生效');});
    if (b.hasAttribute('data-refresh-from-diagnose')) return runAction(b,async()=>{await refreshSubscriptions('#subRefreshOut');toast($('#subRefreshOut').textContent);});
    if (b.hasAttribute('data-retry-activate')) return runAction(b,connectNetwork);
    if (b.dataset.subToggle) return runAction(b,async()=>{const enabled=b.dataset.enabled==='true';if(!enabled&&!await confirmAction('停用后这家订阅的线路会移出可用线路池，当前连接可能需要重新建立。',{title:'停用订阅',ok:'停用',danger:true}))return;const r=await api('subs/set-active',{id:b.dataset.subToggle,enabled});toast(r.applied?'订阅状态已应用':r.error||'已保存，连接网络后生效');await loadNetwork();});
    if (b.dataset.subRemove) return runAction(b,async()=>{if(!await confirmAction('删除本机订阅记录和缓存，不会取消服务商处的付费订阅。',{title:'删除订阅',ok:'删除',danger:true}))return;const result=await api('subs/remove',{id:b.dataset.subRemove});const r=result?.apply??await api('apply',{}).catch(()=>null);toast(r?.reloaded?'已删除并应用':'记录已删除，请检查其它可用订阅并重新连接');await loadNetwork();});
    if (b.hasAttribute('data-import')) return runAction(b,async()=>{const uids=[...document.querySelectorAll('#vergeList input:checked')].map(i=>i.value);if(!uids.length)throw new Error('请先选择要导入的订阅');const list=await api('subs/verge-import',{uids});const r=await api('apply',{});toast(`导入 ${list.length} 个订阅；${r.reloaded?'已应用到网络':'已保存，请连接网络'}`);await loadNetwork();});
});

// Each destination belongs to one workspace. Old bookmarks resolve here too.
const areas = [
    {id:'overview', label:'首页', pages:[['home','连接状态'],['usage','AI 用量']]},
    {id:'nodes', label:'线路', pages:[['nodes','节点选择']]},
    {id:'subs', label:'订阅', pages:[['subs','订阅管理']]},
    {id:'health', label:'网络诊断', pages:[['health','运行状况'],['diagnose','网站排障'],['capture','连接监听'],['logs','日志']]},
    {id:'prefs', label:'设置', pages:[['prefs','常规'],['access','应用接入'],['residential','独立 IP'],['guard','出口保护'],['settings','内核维护']]}
];
const ADVANCED_PAGES = new Set(['usage', 'health', 'diagnose', 'capture', 'logs', 'access', 'residential', 'guard', 'settings']);
const ADV_KEY = 'luojieAdvancedMode';
function isAdvanced() { return $('#workspace')?.dataset.advanced === 'true'; }
function setAdvanced(on, { persist = true } = {}) {
    const next = Boolean(on);
    if ($('#workspace')) $('#workspace').dataset.advanced = String(next);
    if ($('#toggleAdvancedMode')) $('#toggleAdvancedMode').setAttribute('aria-checked', String(next));
    if (persist) { try { localStorage.setItem(ADV_KEY, next ? '1' : '0'); } catch { /* ignore */ } }
    if (!next && ADVANCED_PAGES.has(state.tab)) showTab('prefs');
}
const destinations = new Map();
for (const area of areas) for (const [page,label] of area.pages) {
    destinations.set(page,{area,label,hash:'#/'+area.id+(page===area.pages[0][0]?'':'/'+page)});
}
function resolveRoute() {
    const value = location.hash;
    if (value === '#/nodes/subs') return 'subs';
    for (const [page,entry] of destinations) if (value === entry.hash) return page;
    const key=value.replace(/^#\/?/,'');
    if (destinations.has(key)) return key;
    return new Map([['tools','diagnose'],['inject','prefs'],['overview','home']]).get(key)||'home';
}
let navigation=0;
function serviceState(connected) {
    const status=$('#daemonStatus');
    status.textContent=connected?'守护进程已连接':'守护进程未连接';
    status.classList.toggle('connected',connected);
    if (!connected) {
        $('#statusPill').className='pill bad';
        $('#statusPill').textContent='无法读取状态';
    }
}
async function loadVersion(){
    const meta=await api('maintenance');
    $('#engineVersion').textContent=meta.engineVersion?'Mihomo '+meta.engineVersion:'内核版本待确认';
    if(meta.clientUpdate)renderClientUpdate(meta.clientUpdate);
}
async function openSiteCheck(url) {
    $('#diagnoseUrl').value=url;
    $('#diagnoseResult').replaceChildren();
    $('#diagnoseEmpty').hidden=false;
    state.diagnostic=null;
    await showTab('diagnose');
    if (state.tab==='diagnose') $('#diagnoseUrl').focus();
}
async function showTab(name,record=true) {
    if (!destinations.has(name)) name='home';
    const current=++navigation;
    if ($('#startupHelp').open) $('#startupHelp').close();
    const {area,hash}=destinations.get(name);
    if ($('#dDrawer').open) $('#dDrawer').close();
    if (location.hash!==hash) history[record?'pushState':'replaceState'](null,'',hash);
    state.tab=name;
    if(name==='nodes'||name==='home'){
        const place=$(name==='home'?'#homeChoices':'#nodeChoices');
        if(!place.contains($('#routeEditor')))place.appendChild($('#routeEditor'));
        if(name==='home')$('#lineScope').value='default';
        updateEditor();
    }
    $('#pageTitle').textContent=area.label;
    document.title=area.label+' · 络阶';
    for (const btn of document.querySelectorAll('[data-section]')) {
        if (btn.dataset.section===area.id) btn.setAttribute('aria-current','page');
        else btn.removeAttribute('aria-current');
    }
    const nav=$('#sections');
    if (nav.dataset.area!==area.id) {
        nav.dataset.area=area.id;
        nav.innerHTML=area.pages.map(([key,label])=>'<button data-go="'+esc(key)+'">'+esc(label)+'</button>').join('');
    }
    for (const button of nav.children) {
        if (button.dataset.go===name) button.setAttribute('aria-current','page');
        else button.removeAttribute('aria-current');
    }
    for (const view of document.querySelectorAll('[data-panel]')) view.hidden=view.dataset.panel!==name;
    $('#workspaceMain').scrollTop=0;
    $('#pageError').hidden=true;
    window.dispatchEvent(new Event('workspace-view'));
    try {
        const loaders = {
            home:loadHome, nodes:loadLines, subs:loadNetwork, usage:loadUsageDashboard,
            health:async()=>Promise.all([loadHome(),refreshStartup()]),
            diagnose:loadNetwork, capture:loadAccess, logs:async()=>{},
            prefs:async()=>Promise.all([loadSettings(),loadAccess()]),
            settings:loadSettings, access:loadAccess, guard:loadGuard, residential:loadResidential
        };
        await loaders[name]();
    } catch (error) {
        if (current!==navigation) return;
        $('#pageError').textContent='读取失败 · '+error.message;
        $('#pageError').hidden=false;
    }
}
document.querySelectorAll('#primary button').forEach(button=>button.addEventListener('click',()=>{
    const area=areas.find(x=>x.id===button.dataset.section);
    showTab(area.pages[0][0]);
}));
document.querySelectorAll('[data-icon],[data-ic]').forEach(el=>{
    const name=el.dataset.icon||el.dataset.ic;
    if (FamilyIcons.names.includes(name)) el.insertAdjacentHTML('afterbegin',FamilyIcons.svg(name));
});
document.addEventListener('DOMContentLoaded',async()=>{
    try {
        await signedIn;
        const name=resolveRoute();
        let savedAdv = false;
        try { savedAdv = localStorage.getItem(ADV_KEY) === '1'; } catch { /* ignore */ }
        setAdvanced(savedAdv || ADVANCED_PAGES.has(name), { persist: false });
        if (!['home','nodes','subs','health','diagnose'].includes(name)) await loadNetwork();
        await showTab(name,false);
        loadVersion().catch(()=>{ $('#engineVersion').textContent='版本暂不可用'; });
    } catch (error) {
        serviceState(false);
        $('#pageError').textContent=error.message;
        $('#pageError').hidden=false;
    }
});
window.addEventListener('hashchange',()=>showTab(resolveRoute(),false));
setInterval(()=>{
    if (document.hidden) return;
    if (['home','health'].includes(state.tab)) loadNetwork().catch(()=>{});
    else api('instance').catch(()=>{});
},15000);

