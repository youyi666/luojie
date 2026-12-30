'use strict';
let residentialFormLoaded = false, savingResidential = false;
let residentialFrontCandidates = [];
let residentialFrontGroups = ['AI_FRONT_POOL', 'PROJECT_US_AUTO', 'PROJECT_AUTO'];
const FRONT_GROUP_LABELS = {
    AI_FRONT_POOL: '自动优选前置池（AI_FRONT_POOL · 60s 测速自动容灾，推荐）',
    PROJECT_US_AUTO: '自动优选 · 美区前置（PROJECT_US_AUTO · 60s 测速）',
    PROJECT_AUTO: '自动优选 · 全局前置（PROJECT_AUTO · 60s 测速）',
};
const residentialAutoCaveat = '自动前置池每 60 秒测速选优，单个机场节点抽风或断流时自动切换到健康节点，无需手动干预。';
const residentialFixedCaveat = '单节点模式在所选机场节点掉线时不会自动切换；日常高可用建议选择上方「自动优选前置池」。';
function renderResidentialFront(details, preferred = details.dialerProxy) {
    residentialFrontCandidates = Array.isArray(details.frontCandidates) ? details.frontCandidates : [];
    residentialFrontGroups = Array.isArray(details.frontGroups) && details.frontGroups.length ? details.frontGroups : ['AI_FRONT_POOL', 'PROJECT_US_AUTO', 'PROJECT_AUTO'];
    const choice = preferred || 'AI_FRONT_POOL';
    const isAuto = residentialFrontGroups.includes(choice);
    const isFixed = residentialFrontCandidates.includes(choice);
    const stale = choice && !isAuto && !isFixed;
    $('#residentialDialer').innerHTML =
        `<optgroup label="高可用自动故障转移（推荐）">${residentialFrontGroups.map(g => `<option value="${esc(g)}">${esc(FRONT_GROUP_LABELS[g] || g)}</option>`).join('')}</optgroup>`
        + (stale ? `<option value="${esc(choice)}" disabled>${esc(choice)} · 原单节点不可用，建议改用自动前置池</option>` : '')
        + (residentialFrontCandidates.length ? `<optgroup label="指定单个具体机场节点（无自动容灾）">${residentialFrontCandidates.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('')}</optgroup>` : '');
    $('#residentialDialer').value = stale ? 'AI_FRONT_POOL' : choice;
    $('#residentialFrontHint').textContent = stale
        ? '原单节点已不在订阅中，已为你默认切到「自动优选前置池」，保存后即可自动故障转移。'
        : isAuto ? residentialAutoCaveat : residentialFixedCaveat;
}
async function loadResidential() {
    const details = await api('residential');
    if (!residentialFormLoaded) {
        $('#residentialServer').value = details.server;
        $('#residentialPort').value = details.port;
        $('#residentialUsername').value = details.username;
        $('#residentialExpectedIp').value = details.expectedIp;
        renderResidentialFront(details);
        $('#residentialPassword').placeholder = details.hasPassword ? '已保存；原入口留空保留密码' : '请输入服务商提供的密码';
        const policy = details.scope === 'ai' ? details.policy : { intervalSec:30,maxLatencyMs:10000,maxJitterMs:5000,autoResume:true };
        $('#residentialInterval').value = policy.intervalSec;
        $('#residentialLatency').value = policy.maxLatencyMs;
        $('#residentialJitter').value = policy.maxJitterMs;
        $('#residentialAutoResume').checked = policy.autoResume;
        residentialFormLoaded = true;
    }
    if ($('#btnResidentialDisable')) {
        $('#btnResidentialDisable').hidden = !details.enabled;
    }
}
bindForm('#residentialForm', '#btnResidentialSave', async () => {
    if (savingResidential) return;
    const dialer = $('#residentialDialer').value || 'AI_FRONT_POOL';
    if (!residentialFrontGroups.includes(dialer) && !residentialFrontCandidates.includes(dialer)) throw new Error('请选择自动前置池或有效的机场节点');
    const body = { server:$('#residentialServer').value.trim(),port:Number($('#residentialPort').value),username:$('#residentialUsername').value.trim(),password:$('#residentialPassword').value,expectedIp:$('#residentialExpectedIp').value.trim(),dialerProxy:dialer,scope:'ai',autoResume:$('#residentialAutoResume').checked,intervalSec:Number($('#residentialInterval').value),maxLatencyMs:Number($('#residentialLatency').value),maxJitterMs:Number($('#residentialJitter').value) };
    if (!await confirmAction('将校验并应用这份独立出口配置，链路检测通过后将自动放行 AI 连接；日常网页按规则分流。', { title:'应用独立出口配置',ok:'保存并启用' })) return;
    savingResidential = true;
    $('#residentialSaveResult').textContent = '正在校验配置并应用，请稍候…';
    try {
        const result = await api('residential/setup',body);
        $('#residentialPassword').value = '';
        residentialFormLoaded = false;
        await loadAccess(); await loadResidential(); await loadNetwork();
        $('#residentialSaveResult').textContent = result.message;
        $('#residentialEditor').open = false;
        toast('独立出口已启用，检测通过后自动放行');
    } catch (error) { $('#residentialSaveResult').textContent = error.message; throw error; }
    finally { savingResidential = false; }
});
if ($('#btnResidentialDisable')) {
    bind('#btnResidentialDisable', async () => {
        if (savingResidential) return;
        if (!await confirmAction('停用独立 IP 后，Claude、ChatGPT / Codex 和 Gemini 将直接走订阅高可用自动容灾池；本机已保存的住宅连接资料会保留，方便以后随时重新启用。', { title:'停用独立 IP', ok:'停用并切回订阅池' })) return;
        savingResidential = true;
        $('#residentialSaveResult').textContent = '正在停用独立 IP 并切回订阅自动池…';
        try {
            const result = await api('residential/disable', {});
            residentialFormLoaded = false;
            await loadAccess(); await loadResidential(); await loadNetwork();
            $('#residentialSaveResult').textContent = result.message;
            $('#residentialEditor').open = false;
            toast('已停用独立 IP，AI 已切回订阅自动容灾池');
        } catch (error) { $('#residentialSaveResult').textContent = error.message; throw error; }
        finally { savingResidential = false; }
    });
}
bind('#btnResidentialFrontRefresh', async () => {
    const selected = $('#residentialDialer').value;
    renderResidentialFront(await api('residential'), selected);
});
$('#residentialDialer').addEventListener('change', () => {
    const isAuto = residentialFrontGroups.includes($('#residentialDialer').value);
    $('#residentialFrontHint').textContent = isAuto ? residentialAutoCaveat : residentialFixedCaveat;
});
bind('#btnHomePauseAI', async () => { await api('guard/pause',{}); await loadAccess(); toast('AI 连接已暂停，需手动恢复'); });
