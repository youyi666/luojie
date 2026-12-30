'use strict';
const accessPrefs=FamilyKit.util.storage('adp-access');
let integrationState, residentialView, captureJob, codexJob, capturePoll, codexPoll;
const browserPreference=accessPrefs.get('browser','auto');
$('#accessBrowser').value=['auto','edge','chrome'].includes(browserPreference)?browserPreference:'auto';
$('#accessBrowser').addEventListener('change',()=>accessPrefs.set('browser',$('#accessBrowser').value));

async function loadAccess(){
    let result;
    try { result = await api('access/status'); }
    catch (error) {
        integrationState = null;
        window.dispatchEvent(new Event('adp-access-rendered'));
        throw error;
    }
    integrationState=result.integration;residentialView=result.residential;
    window.dispatchEvent(new Event('adp-access-rendered'));
    const sandbox=result.sandbox;
    $('#sandboxState').textContent=sandbox?`启动门禁：${sandbox.gate} · ${sandbox.allowed?'允许启动，启动前会再次核对租约':'禁止启动，请先检测并连接 AI'} · 扩展隔离 / WebRTC 保护已配置`:'沙盒保护状态尚未读取，请刷新面板';
    $('#oauthOpenerState').textContent=sandbox?.oauth.configured?'OAuth 打开器已配置到子进程 BROWSER。Windows 客户端可能忽略此变量，可使用下方快捷入口。':'OAuth 打开器尚未确认，请检查安装或刷新面板。';
    if(!clientEnvEditing){$('#clientTimezone').value=sandbox?.clientEnv.timezone||'';$('#clientLang').value=sandbox?.clientEnv.lang??'en_US.UTF-8';$('#clientTelemetry').checked=Boolean(sandbox?.clientEnv.disableTelemetry);}
    $('#accessStatus').textContent=`${result.browser?'已找到 '+(result.browser==='edge'?'Edge':'Chrome'):'未找到受支持的浏览器'} · ${result.codexAvailable?'已找到 Codex CLI':'未找到 Codex CLI，验证功能暂不可用'}。可先使用独立浏览器，不必更改系统设置。`;
    const system=result.integration.system;
    renderComputerAccess();
    $('#systemProxyState').textContent=result.integration.applications?.restoreAvailable&&result.integration.applications.systemMatches?'Windows 系统代理已指向络阶':system.managed?'系统代理正在使用本软件，可还原接入前的设置':system.enabled?`系统代理当前为 ${system.server}，本软件尚未接管`:'当前未开启 Windows 系统代理';
    $('#startupState').textContent=result.integration.startup.enabled?'已设置下次登录自动启动；当前是否恢复网站访问仍需检测':result.integration.startup.conflict?'同名登录启动项属于其它路径，未修改它':result.integration.startup.incomplete?'登录启动项存在，但程序文件或登记信息不完整。请补齐文件后重新开启。':'未开启登录启动';
    $('#btnSystemRestore').dataset.locked=String(!(system.restoreAvailable??system.backupAvailable));$('#btnSystemRestore').disabled=!(system.restoreAvailable??system.backupAvailable);
    $('#btnCodexCheck').disabled=!result.codexAvailable||codexJob?.state==='running';
    for(const [key,kind] of [['captureJob','capture'],['codexJob','codex-check']]){
        const id=accessPrefs.get(key);if(!id||(key==='captureJob'?captureJob:codexJob))continue;
        try{const job=await api(`access/${kind}?${new URLSearchParams({id})}`);if(key==='captureJob'){renderCapture(job);pollCapture();}else{renderCodexJob(job);pollCodex();}}
        catch{accessPrefs.remove(key);}
    }
    applyPreviewState();
    if (typeof loadResidential === 'function' && !residentialFormLoaded) await loadResidential();
    await refreshApplicationConnections();
}
let openingBrowser=false;
async function openAccessBrowser(){
    if(openingBrowser)return;openingBrowser=true;
    $('#btnAccessBrowser').disabled=true;
    const report=message=>{$('#accessResult').textContent=message;};
    const urls=state.network?.sites.map(s=>s.url).slice(0,6);
    report('正在准备网络并启动独立浏览器，请稍候…');
    try{const result=await api('access/browser',{browser:$('#accessBrowser').value,urls:urls?.length?urls:undefined});report(result.message);toast(result.message);}
    catch(error){report(`浏览器尚未打开：${error.message}`);throw error;}
    finally{openingBrowser=false;renderHomeAI();}
}
bind('#btnAccessBrowser',openAccessBrowser);

let clientEnvEditing=false;
$('#clientEnvForm').addEventListener('input',()=>{clientEnvEditing=true;});
bindForm('#clientEnvForm','#btnClientEnvSave',async()=>{
    await api('access/client-env',{timezone:$('#clientTimezone').value.trim(),lang:$('#clientLang').value.trim(),disableTelemetry:$('#clientTelemetry').checked});
    clientEnvEditing=false;toast('已保存，下次启动客户端时生效');await loadAccess();
});
for(const [id,options] of [['#btnBrowserFresh',{fresh:true}],['#btnBrowserReset',{resetProfile:true}]])bind(id,async()=>{
    if(options.resetProfile&&!await confirmAction('清除当前独立沙盒中的 Cookie、Storage 与缓存，并重新打开？请先关闭其全部窗口与后台进程。',{title:'重置独立沙盒',ok:'清除并打开',danger:true}))return;
    const result=await api('access/browser',{browser:$('#accessBrowser').value,...options});$('#accessResult').textContent=result.message;toast(result.message);
});
bindForm('#authOpenForm','#btnOpenAuth',async()=>{
    const url=$('#authOpenUrl').value;$('#authOpenUrl').value='';
    const result=await api('access/open-auth',{url,browser:$('#accessBrowser').value});toast(result.message);
});
bind('#btnClaudeCheck',async()=>{
    $('#claudeCheckResult').textContent='正在检查保护状态和公共端点…';
    const result=await api('access/claude-check',{});
    $('#claudeCheckResult').textContent=result.message+' '+result.endpoints.map(r=>`${r.host}：HTTP ${r.status??'无响应'}，本次固定链路${r.routeVerified?'已确认':'未确认'}`).join('；');
});

function renderCodexJob(job){
    codexJob=job;
    accessPrefs.set('codexJob',job.id);
    $('#codexCheckResult').innerHTML=`<p class="${job.verified?'ok':job.state==='failed'?'bad':job.state==='running'?'muted':'warnText'}">${esc(job.message)}</p>${job.state==='running'?'':`<div class="kv"><span>固定回复</span><b>${job.replyPassed?'通过':'未通过'}</b><span>本次进程代理证据</span><b>${job.verified?'已确认':'未确认'}</b></div>`}`;
    $('#btnCodexCheck').dataset.locked=String(job.state==='running');$('#btnCodexCheck').disabled=job.state==='running';applyPreviewState();
}
async function pollCodex(){
    if(!codexJob||codexJob.state!=='running')return;
    const id=codexJob.id;
    try{const job=await api(`access/codex-check?${new URLSearchParams({id})}`);if(codexJob?.id!==id||codexJob.state!=='running')return;renderCodexJob(job);if(job.state==='running')codexPoll=setTimeout(pollCodex,1200);}
    catch(error){$('#codexCheckResult').textContent=`无法读取本次验证：${error.message}。可点击验证按钮重试读取。`;$('#btnCodexCheck').dataset.locked='false';$('#btnCodexCheck').disabled=false;applyPreviewState();}
}
bind('#btnCodexCheck',async()=>{clearTimeout(codexPoll);if(codexJob?.state==='running')return pollCodex();renderCodexJob(await api('access/codex-check',{}));pollCodex();});

function renderCapture(job){
    captureJob=job;
    accessPrefs.set('captureJob',job.id);
    const running=job.state==='running';
    $('#captureProgress').textContent=running?`监听中 · 约剩 ${job.remainingSec} 秒 · 已观察到 ${job.domains.length} 个域名。请在接入的应用中操作一次。`:`监听结束 · ${job.domains.length} 个公共域名${job.errors?' · 部分连接读取失败，结果可能不完整':''}。${job.note}`;
    $('#btnCaptureStart').dataset.locked=String(running);$('#btnCaptureStart').disabled=running;$('#btnCaptureStop').hidden=!running;$('#btnCaptureApply').hidden=running||!job.domains.length;
    $('#captureDomains').innerHTML=job.domains.length?`<div class="tableWrap"><table><thead><tr><th>${running?'观察到的域名':'选择要补充的域名'}</th><th>观察路线</th><th>应用</th></tr></thead><tbody>${job.domains.map(d=>`<tr><td>${running?'':`<input type="checkbox" class="capture-choice" value="${esc(d.host)}" aria-label="选择 ${esc(d.host)}"> `}${esc(d.host)}</td><td>${d.routes.map(r=>r==='proxy'?'代理':r==='direct'?'直连':'未知').join('、')}</td><td>${esc(d.processes.join('、')||'日志中未提供应用')}</td></tr>`).join('')}</tbody></table></div>`:running?'<p class="muted">尚未观察到域名。请确认应用已接入，再实际打开页面或发起请求。</p>':'<p class="muted">没有观察到公共域名。这不能证明应用一定走直连，可先使用独立代理浏览器试一次。</p>';
    applyPreviewState();
}
async function pollCapture(){
    if(!captureJob||captureJob.state!=='running')return;
    const id=captureJob.id;
    try{const job=await api(`access/capture?${new URLSearchParams({id})}`);if(captureJob?.id!==id||captureJob.state!=='running')return;renderCapture(job);if(job.state==='running')capturePoll=setTimeout(pollCapture,1200);}
    catch(error){$('#captureProgress').textContent=`无法读取监听结果：${error.message}。可点击开始监听重试读取。`;$('#btnCaptureStart').dataset.locked='false';$('#btnCaptureStart').disabled=false;applyPreviewState();}
}
bind('#btnCaptureStart',async()=>{clearTimeout(capturePoll);if(captureJob?.state==='running')return pollCapture();$('#captureApplyResult').textContent='';renderCapture(await api('access/capture',{seconds:Number($('#captureSeconds').value)}));pollCapture();});
bind('#btnCaptureStop',async()=>{if(captureJob){clearTimeout(capturePoll);renderCapture(await api('access/capture/stop',{id:captureJob.id}));}});
bind('#btnCaptureApply',async()=>{
    const domains=[...document.querySelectorAll('.capture-choice:checked')].map(c=>c.value);if(!domains.length)throw new Error('请先勾选要补充的域名');
    if(!await confirmAction(`将 ${domains.length} 个观察到的域名加入代理规则？本地网络和工具专属规则仍有更高优先级。`,{title:'补充代理规则',ok:'应用'}))return;
    const result=await api('access/capture/apply',{id:captureJob.id,domains});$('#captureApplyResult').textContent=result.apply.reloaded?`新增 ${result.added.length} 个域名，已应用。请重新打开目标页面验证。`:'规则已保存；连接网络后生效，尚未确认目标网站可用。';
});
bind('#btnSystemApply',async()=>{
    if(!await confirmAction('将影响遵循 Windows 系统代理的应用。会先保存现有设置，再指向本软件；系统 VPN/TUN 仍可能影响实际路线。',{title:'接入系统浏览器',ok:'接入'}))return;
    const result=await api('access/system/apply',{});$('#systemProxyResult').textContent=result.message;await loadAccess();
});
bind('#btnSystemRestore',async()=>{const result=await api('access/system/restore',{});$('#systemProxyResult').textContent=result.message;await loadAccess();});
function legacySummary({legacy,legacyPort,targetPort}) {
    if (!legacy) return '';
    const processState=value=>value==null?'未知':value?'运行中':'未发现';
    const count=value=>value==null?'未知':value+' 项';
    const forward={
        matched:`仍转发到本机 ${targetPort}`,unexpected:'转发与预期不符，请核对',
        absent:'未发现转发',unknown:'未知'
    };
    const rows=[
        ['旧内核',processState(legacy.coreRunning)],['旧看门狗',processState(legacy.watchdogRunning)],
        ['当前用户的旧登录项',count(legacy.loginEntries)],['可见的旧计划任务',count(legacy.scheduledTasks)],
        [`IPv4 端口 ${legacyPort}`,forward[legacy.compatibilityForward] || '未知']
    ];
    return '<ul class="help-steps">'+rows.map(([name,value])=>`<li>${esc(name)} · ${esc(value)}</li>`).join('')+'</ul>';
}
bind('#btnMigrationAudit',async()=>{
    $('#migrationResult').textContent='正在只读检查旧链路依赖…';
    const result=await api('access/migration');
    $('#migrationResult').innerHTML=`<p class="notice">${esc(result.message)}</p><p>旧端口 ${result.legacyPort} → 新端口 ${result.targetPort} · 当前观察到 ${result.activeLegacyClients} 个旧代理客户端进程</p>${legacySummary(result)}<div class="tableWrap"><table><thead><tr><th>消费者</th><th>当前设置</th><th>迁移状态</th></tr></thead><tbody>${result.dependencies.map(d=>`<tr><td>${esc(d.name)}</td><td>${esc(d.target)}</td><td class="${d.usesLegacy?'warnText':'muted'}">${d.usesLegacy?'仍指向旧代理':'未发现旧端口，仍需业务验证'}</td></tr>`).join('')}${result.services.map(s=>`<tr><td>${esc(s.name)}</td><td>${s.sourceExists?'发现相关源码目录':'未确认安装位置'}</td><td class="warnText">需核对配置与真实请求</td></tr>`).join('')}</tbody></table></div><ol class="help-steps">${result.steps.map(s=>`<li>${esc(s)}</li>`).join('')}</ol>`;
});

function showLaunchNotice(title, htmlContent, icon = 'ⓘ') {
    const notice = $('#aiLaunchNotice');
    if (!notice) return;
    $('#launchNoticeIcon').textContent = icon;
    $('#launchNoticeTitle').textContent = title;
    $('#launchNoticeDetails').innerHTML = htmlContent;
    notice.hidden = false;
    notice.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

bind('#btnCloseLaunchNotice', () => {
    const notice = $('#aiLaunchNotice');
    if (notice) notice.hidden = true;
});

function launchDescription(result) {
    return `<p>${esc(result.message || '请求已发送，请查看应用窗口并测试真实回复。')}</p><p class="muted">启动成功不代表出口或模型回复已经验证，请刷新后台连接。</p>`;
}
for (const [selector, url, label] of [['#btnQuickOpenClaude', 'https://claude.ai', 'Claude'], ['#btnQuickOpenChatGPT', 'https://chatgpt.com', 'ChatGPT']]) {
    bind(selector, async () => {
        const result = await api('access/browser', { browser: 'auto', urls: [url] });
        showLaunchNotice(`${label} 浏览器启动结果`, launchDescription(result));
    });
}
bind('#btnQuickClaudeTerminal', async () => {
    await api('inject/terminal', { tool: 'claude' });
    showLaunchNotice('Claude 终端已打开', '<p>请在新终端输入 claude。该终端及其新启动的子进程使用当前代理；已有终端保持原设置。</p>');
});
async function launchCodexClient() {
    const result = await api('inject/codex-desktop', {});
    $('#accessResult').textContent = result.message;
    showLaunchNotice(result.requiresExit ? '请先完全退出 Codex' : 'Codex 启动结果', launchDescription(result));
    await refreshApplicationConnections();
}
bind('#btnQuickAntigravity', async () => {
    const result = await api('access/antigravity', {});
    showLaunchNotice(result.requiresExit ? '请先完全退出 Antigravity' : 'Antigravity 启动结果', launchDescription(result));
    await refreshApplicationConnections();
});
bind('#btnQuickTestGemini', async () => {
    const started = Date.now();
    const response = await fetch('http://127.0.0.1:8000/health', { credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`本机中转返回 HTTP ${response.status}`);
    const result = await response.json();
    showLaunchNotice('本机中转已回应', `<p>检测耗时 ${Date.now() - started} 毫秒。出口代理：${esc(result.upstream_proxy || '未返回，尚未确认')}。</p><p>健康接口有响应不能证明模型回复或住宅出口已通过验证。</p>`);
});

async function refreshApplicationConnections() {
    const box = $('#applicationProxyClients');
    try {
        const result = await api('access/apps');
        const descriptions = { new: '已观察到后台连接新入口', old: '仍连接旧代理，请退出后重开', mixed: '新旧代理连接并存，请完全退出后重开', unobserved: '未观察到后台代理连接，请发送测试消息后刷新', stopped: '尚未运行，可打开试用' };
        box.innerHTML = result.apps.map(app => `<p><strong>${esc(app.name)}</strong>：${esc(descriptions[app.state] || '状态未知')}<small class="muted">（新入口 ${app.newConnections} 条，旧入口 ${app.oldConnections} 条）</small></p>`).join('');
    } catch (error) { box.textContent = `暂时无法读取后台连接：${error.message}`; }
}
bind('#btnRefreshAppProxy', async () => { await loadAccess(); });
function renderHomeAI(guard = residentialView?.guard, residential = residentialView) {
    const configured = Boolean(residential?.enabled || guard?.enabled);
    const expectedIp = guard?.config?.expectedIp || '';
    const ipOk = Boolean(guard?.latest?.ip && (!expectedIp || guard.latest.ip === expectedIp));
    const warnings = guard?.platformWarnings || [], ready = guard?.active && !guard.allowed && !guard.autoRecovery && ipOk && guard.streak >= (guard?.config?.autoApprove ? 1 : 3);
    const headline = !configured ? '当前使用订阅自动池（未启用独立 IP）' : guard?.allowed ? guard.failures ? 'AI 专线可用，快检重试中' : warnings.length ? '出口已连通，部分 AI 检测异常' : 'AI 独立出口已连通' : guard?.autoRecovery ? 'AI 连接快检恢复中' : ready ? '出口已核对，可恢复连接' : 'AI 连接已暂停';
    $('#residentialHeadline').textContent = headline;
    $('#residentialHeadline').className = (!configured || (guard?.allowed && !warnings.length)) ? 'ok' : 'warnText';
    $('#residentialExitState').textContent = !configured ? 'Claude、ChatGPT / Codex 和 Gemini 当前直接走订阅高可用自动容灾池，无需额外配置即可使用；如需住宅独立通道，可在下方选配开启。'
        : guard?.allowed ? guard.failures ? '本次出口检测暂时超时，后台正以 3–5 秒快检重试并刷新前置节点；当前连接保持。'
            : warnings.length ? '独立出口已连通；'+warnings.map(r=>r.label||r.tool).join('、')+'检测异常，请分别排查。'
            : expectedIp ? `出口检测通过，已自动放行认可出口（${guard.latest?.ip || expectedIp}）。` : `独立出口检测通过（当前出口 ${guard.latest?.ip || '已连通'}），已自动放行。`
        : guard?.autoRecovery ? '网络短暂抖动，后台正自动刷新前置节点并每 3–5 秒快检，恢复后立即自动放行。' : (guard?.reason || '请点击「修复线路」或重新检测连接。');
    $('#residentialSummary').textContent = !configured ? '未配置独立 IP，应用快捷入口使用标准分流。' : residential?.enabled && residential.scope !== 'ai' ? '当前仍是旧的全住宅模式。保存下方配置可切换为日常分流与 AI 专线。' : 'Claude、ChatGPT / Codex 和 Gemini 使用独立出口（前置自动容灾）。AI 暂停时，日常网页继续按分流规则连接。';
    $('#quickResidentialIp').textContent = !configured ? '订阅自动池（未启用独立 IP）' : guard?.latest?.ip ? guard.latest.ip + (expectedIp ? '（已匹配认可目标）' : '（动态出口 · 自动放行）') : expectedIp ? expectedIp + '（认可目标，尚未实测）' : '不限制固定 IP（待检测）';
    $('#quickClaudeDelay').textContent = guard?.latest ? guard.latest.ms + ' ms（出口 IP 检测耗时）' : '尚未检测';
    $('#quickOpenaiNode').textContent = guard?.proxy || integrationState?.applications?.proxy || '尚未接入';
    for (const [selector, disabled] of [['#btnCheckResidential',!guard?.enabled],['#btnHomePauseAI',!guard?.active]]) { $(selector).dataset.locked=String(disabled);$(selector).disabled=disabled; }
    for (const selector of ['#btnQuickOpenClaude','#btnQuickOpenChatGPT','#btnCodex','#btnQuickAntigravity','#btnQuickClaudeTerminal','#btnAccessBrowser']) {
        const disabled = Boolean((guard?.enabled && !guard.allowed) || (selector==='#btnAccessBrowser' && openingBrowser));
        $(selector).dataset.locked=String(disabled);$(selector).disabled=disabled;
        $(selector).title=disabled?'请点击「修复线路」或等待 AI 出口自动恢复':'';
    }
    applyPreviewState();
}
function usesSystemProxy(settings) {
    const system = settings?.system;
    if (system?.enabled == null) return null;
    if (!system.enabled) return false;
    const normalize = value => String(value || '').trim().toLowerCase()
        .replace(/^http:\/\//, '').replace(/\/$/, '').replace(/^(?:localhost|\[::1\]):/, '127.0.0.1:');
    return Boolean(settings.proxy && normalize(system.server) === normalize(settings.proxy));
}

function renderComputerAccess() {
    const applications = integrationState?.applications;
    const computer = integrationState?.computer;
    const managed = Boolean(computer?.active), restorable = Boolean(computer?.restoreAvailable);
    if (!changingApplicationProxy) $('#applicationProxyResult').textContent = managed || restorable || computer?.lastError || computer?.busy
        ? computer?.message || '正在读取接管状态…' : '全机接管会改变整机网络，可能中断远控。';
    $('#applicationProxyChecks').textContent = '虚拟网卡：' + (computer?.tunEnabled ? computer.device || '已接管' : '未接管') + ' · 应用分流入口：' + (applications?.systemProxy || '普通分流') + ' · 原设置备份：' + (restorable ? '可恢复' : '开启时保存') + (computer?.phase === 'off' && computer?.lastError ? ' · 上次失败原因：' + computer.lastError : '');
    renderHomeAI();
}
let changingApplicationProxy = false;
async function changeComputerAccess() {
    if (changingApplicationProxy) return;
    changingApplicationProxy = true;
    try {
        await loadAccess();
        const computer = integrationState?.computer;
        if (!computer || computer.busy) throw new Error('暂时无法切换，请稍后刷新状态');
        const restore = computer.restoreAvailable || computer.active;
        if (!await confirmAction(restore ? '关闭全机接管将还原接管前的网络设置，可能中断现有连接。' : '全机接管会更改整台电脑的网络设置，可能中断远控和正在运行的任务。', {title: restore ? '还原网络设置？' : '开启全机接管？', ok: restore ? '还原' : '开启', danger: true})) return;
        $('#applicationProxyResult').textContent = restore ? '正在关闭接管并恢复原设置…' : '正在检测线路、核对独立出口、备份原设置并接管全机流量，请稍候…';
        const result = await api(`computer/${restore ? 'stop' : 'start'}`, {});
        toast(result.message);
        await loadAccess();
        $('#applicationProxyResult').textContent = result.message;
    } catch (error) {
        await loadAccess().catch(() => {});
        $('#applicationProxyResult').textContent = `接入未完成：${error.message}`;
        throw error;
    } finally {
        changingApplicationProxy = false;
        applyPreviewState();
    }
}
bind('#btnCheckResidential', async () => {
    $('#residentialExitState').textContent = '正在刷新前置测速、清理旧连接并核对独立出口…';
    try {
        const result = await api('network/heal', {});
        await loadAccess();
        toast(result.guard?.allowed ? '独立出口检测通过，AI 已放行' : result.message);
    }
    catch (error) { await loadAccess().catch(() => {}); throw error; }
});
setInterval(() => { if (!document.hidden && ['home','health','prefs','access','residential'].includes(state.tab) && !changingApplicationProxy) loadAccess().catch(() => {}); }, 15000);
