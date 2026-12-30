'use strict';
let guardView, guardFormLoaded=false, guardLastAlert=null, guardPolling=false;
function renderGuard(view, fill=false){
    const connectionChanged = !guardView || guardView.allowed !== view.allowed || guardView.phase !== view.phase;
    if (connectionChanged) window.dispatchEvent(new Event('adp-config-changed'));
    guardView=view;const c=view.config;
    const ipMatches = Boolean(view.latest?.ip && (!c.expectedIp || view.latest.ip === c.expectedIp));
    const minStreak = c.autoApprove ? 1 : 3;
    const warnings=view.platformWarnings || [], ready=view.active&&!view.allowed&&!view.autoRecovery&&view.streak>=minStreak&&ipMatches;
    $('#guardHeadline').textContent=!view.enabled?'出口守护尚未启用':view.allowed?warnings.length?'独立出口保护中，部分平台待排查':'AI 正在使用受保护出口':view.autoRecovery?'AI 连接快检恢复中':ready?'出口检测已通过，可恢复连接':view.active?'AI 连接已暂停':'出口守护未运行，应用未获保护';
    $('#guardHeadline').className=view.allowed?warnings.length?'warnText':'ok':ready?'warnText':view.enabled?'bad':'muted';
    $('#guardReason').textContent=view.enabled?view.reason:'选择线路并启用，再接入你的 AI 应用。';
    $('#guardPlatforms').innerHTML=(view.latest?.checks || []).map(r=>`<div><span class="muted">${esc(r.label||r.tool)}</span><strong class="${r.ok===false?'warnText':'ok'}">${r.ok===false?'平台检测异常':'端点已响应'}</strong><small class="muted">${esc(r.error||(r.status?'HTTP '+r.status+' · 未验证账号':'尚无响应详情'))}</small></div>`).join('')
        + (view.latest?.sources?.length ? `<p class="muted">出口校验来源：${esc(view.latest.sources.join('、'))}。</p>` : '')
        + (view.latest?.sourceWarnings || []).map(r=>`<p class="warnText">${esc(r.source)} 检测服务超时或异常${r.status?'（HTTP '+esc(r.status)+'）':''}；已由可信来源放行。</p>`).join('');
    $('#guardFacts').innerHTML=[['受保护节点',c.node||'未选择'],['认可的出口',c.expectedIp||'不限制固定 IP（自动放行）'],['本次观测出口',view.latest?.ip||'尚未检测'],['连续稳定检测',`${view.streak} 次`],['最近检测',view.lastCheck?dateText(view.lastCheck):'尚未检测'],['出口信誉 / 住宅 / 独享','未验证']].map(([label,value])=>`<div><span class="muted">${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('');
    $('#guardProxy').textContent=view.proxy;$('#guardScope').textContent=view.scope;
    $('#guardRecovery').textContent=c.autoApprove?'已开启自动放行与故障快检自愈：检测通过即自动连接，超时以 3–5 秒退避重试并自动刷新前置节点；仅手动暂停或明确出现陌生冲突 IP 时保持断开。':c.autoResume?'短暂故障后，原出口连续两次稳定时自动恢复。首次使用、出口变化、手动暂停仍需检测并确认。':'当前使用手动恢复：连续三次稳定并核对出口后，再恢复连接。';
    for(const [id,disabled] of [['#btnGuardResume',!view.active||view.streak<minStreak||!ipMatches||view.allowed],['#btnGuardCheck',!view.active],['#btnGuardPause',!view.active]]){$(id).disabled=disabled;$(id).dataset.locked=String(disabled);}
    $('#guardNotification').textContent=view.notification||'仅在已放行的连接变为暂停时提醒；暂停或等待确认期间不重复弹窗，检测记录保留在这里。';
    $('#guardAlerts').innerHTML=view.alerts.length?view.alerts.slice().reverse().map(a=>`<div class="guard-event"><strong class="bad">${esc(a.reason)}</strong><small>${esc(dateText(a.at))}</small></div>`).join(''):'<p class="muted">暂无预警记录；没有记录不代表应用已经受到保护。</p>';
    $('#guardApps').innerHTML=view.managed.length?view.managed.map(p=>`<div class="spread guard-event"><span>${esc(p.name)} · PID ${p.pid}<small>仅关闭仍匹配原路径和启动时间的进程</small></span><button class="small" data-guard-remove="${p.pid}">移除</button></div>`).join(''):'<p class="muted">未加入任何关闭对象，异常时只断开受保护连接。</p>';
    if(view.actionResults?.length)$('#guardApps').innerHTML+=view.actionResults.map(r=>`<p>PID ${r.pid}：${esc(r.result)}</p>`).join('');
    $('#guardBanner').hidden=!view.enabled||view.allowed;$('#guardBannerText').textContent=view.active?`AI 连接已暂停：${view.reason}`:'出口守护未运行，请先检查；已有普通代理应用未受保护。';
    const alert=view.alerts.at(-1);
    if(alert?.notify&&guardLastAlert!==null&&alert.id!==guardLastAlert){toast(`AI 出口预警：${alert.reason}`);if('Notification'in window&&Notification.permission==='granted')new Notification('络阶：AI 出口预警',{body:alert.reason,tag:'adp-ai-guard'});}
    guardLastAlert=alert?.id||'';
    if(fill){$('#guardIp').value=c.expectedIp;$('#guardInterval').value=c.intervalSec;$('#guardLatency').value=c.maxLatencyMs;$('#guardJitter').value=c.maxJitterMs;$('#guardAutoResume').checked=Boolean(c.autoResume);$('#guardAction').value=c.action;document.querySelectorAll('[name="guardTool"]').forEach(b=>b.checked=c.tools.includes(b.value));}
    if (typeof renderHomeAI === 'function') renderHomeAI(view);
    applyPreviewState();
}
async function loadGuard(){
    const view=await api('guard');renderGuard(view,!guardFormLoaded);
    await loadGuardApps();
    if(!guardFormLoaded){
        const lines=await api('network/lines').catch(()=>({rows:[]}));
        const names=[...new Set([view.config.node,...lines.rows.map(r=>r.name)].filter(Boolean))];
        $('#guardNode').innerHTML='<option value="">请选择固定订阅节点</option>'+names.map(name=>`<option value="${esc(name)}">${esc(name)}</option>`).join('');$('#guardNode').value=view.config.node;guardFormLoaded=true;
    }
}
async function loadGuardApps(){
    const apps=await api('guard/apps');
    $('#guardPid').innerHTML='<option value="">请选择运行中的 AI 软件</option>'+apps.map(p=>`<option value="${p.pid}">${esc(p.name)} · ${p.pid}</option>`).join('');
    $('#guardAppHint').textContent=apps.length?'选择你希望在异常时关闭的软件，再加入名单。相同软件的多个进程会分别列出。':'未找到可确认身份的独立 AI 软件。请先打开软件，再刷新列表；仍可使用网络暂停保护。';
}
bind('#btnGuardAppsRefresh',loadGuardApps);
bindForm('#guardForm','#btnGuardSave',async()=>{
    const next={enabled:true,node:$('#guardNode').value,expectedIp:$('#guardIp').value.trim(),intervalSec:Number($('#guardInterval').value),maxLatencyMs:Number($('#guardLatency').value),maxJitterMs:Number($('#guardJitter').value),autoResume:$('#guardAutoResume').checked,action:$('#guardAction').value,tools:[...document.querySelectorAll('[name="guardTool"]:checked')].map(i=>i.value)};
    if(!await confirmAction(`保存后将重新检测并暂停保护入口，连续稳定 3 次后由你手动恢复。${next.action==='close'?'异常时会关闭名单中的进程，可能中断未保存的任务。':''}`,{title:'启用固定出口保护',ok:'保存并启用'}))return;
    try{renderGuard(await api('guard/config',next),true);$('#guardSaveResult').textContent='已启用。请等待连续检测、核对出口 IP，并手动恢复后重新接入应用。';}
    catch(error){await api('guard').then(v=>renderGuard(v)).catch(()=>{});$('#guardSaveResult').textContent=`保护未就绪：${error.message}`;throw error;}
});
bind('#btnGuardUseIp',()=>{if(!guardView?.latest?.ip)throw new Error('请先完成出口检测');$('#guardIp').value=guardView.latest.ip;toast('已填入，请核对后保存；尚未恢复连接');});
bind('#btnGuardDisable',async()=>{if(!await confirmAction('停用后不会自动把已有应用改回普通代理。旧保护入口会断开，需自行重新接入；之后应用不再受到出口守护。',{title:'停用出口守护',ok:'停用',danger:true}))return;renderGuard(await api('guard/config',{enabled:false}));});
bind('#btnGuardCheck',async()=>renderGuard(await api('guard/check',{})));
bind('#btnGuardPause',async()=>renderGuard(await api('guard/pause',{})));
bind('#btnGuardResume',async()=>{if(!await confirmAction(`当前出口为 ${guardView.latest?.ip}。恢复后使用固定线路 ${guardView.config.node}，异常仍会再次暂停。`,{title:'确认恢复受保护连接',ok:'恢复'}))return;renderGuard(await api('guard/resume',{}));});
bindForm('#guardAppForm','#btnGuardRegister',async()=>{const pid=Number($('#guardPid').value);if(!await confirmAction(`将 PID ${pid} 加入名单；选择“关闭”策略后，异常会结束该进程并中断任务。请确认这是需要保护的 AI 应用。`,{title:'加入关闭名单',ok:'加入',danger:true}))return;renderGuard(await api('guard/register',{pid}));$('#guardPid').value='';});
document.addEventListener('click',event=>{const button=event.target.closest('[data-guard-remove]');if(button)runAction(button,async()=>renderGuard(await api('guard/remove',{pid:Number(button.dataset.guardRemove)})));});
bind('#btnGuardNotify',async()=>{if(!('Notification'in window))throw new Error('当前浏览器不支持桌面提醒，请查看系统提醒与预警记录');const result=await Notification.requestPermission();toast(result==='granted'?'已允许浏览器桌面提醒':'未允许浏览器提醒；Windows 提醒和面板记录仍保留');});
async function pollGuard(){
    if(guardPolling||document.hidden)return;guardPolling=true;
    try{renderGuard(await api('guard'));}catch{if(guardView?.enabled){$('#guardBanner').hidden=false;$('#guardBannerText').textContent='无法读取出口守护状态，请暂停使用 AI 并检查保护服务。';}}
    finally{guardPolling=false;}
}
document.addEventListener('DOMContentLoaded',()=>void pollGuard());setInterval(()=>void pollGuard(),5000);
