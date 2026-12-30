'use strict';
let startupChecking = false, startupView = null, startupTimer;
function renderStartup(view) {
    startupView = view;
    $('#startupHeadline').textContent = view.headline;
    $('#startupHeadline').className = view.ready ? 'ok' : 'warnText';
    $('#startupSummary').textContent = view.summary;
    $('#startupCheck').classList.toggle('needs-setup', !view.ready);
    $('#startupIssues').innerHTML = view.checks.filter(c => ['missing', 'warning'].includes(c.status)).map(c => `<article class="startup-issue"><div><strong>${esc(c.title)}</strong><p>${esc(c.message)}</p></div>${c.action ? `<button class="small" data-setup-target="${esc(c.action.target)}">${esc(c.action.label)}</button>` : ''}</article>`).join('');
    $('#btnStartupPrepare').disabled=Boolean(state.network?.preview);
    $('#startupChecks').innerHTML = view.checks.map(c => `<li><span class="${c.status === 'ok' ? 'ok' : c.status === 'info' ? 'muted' : 'warnText'}">${c.status === 'ok' ? '已就绪' : c.status === 'info' ? '提示' : '待处理'}</span><div><strong>${esc(c.title)}</strong><p class="muted">${esc(c.message)}</p></div></li>`).join('');
}
async function refreshStartup() {
    if (startupChecking) return;
    startupChecking = true; $('#btnStartupCheck').disabled = true;
    try { renderStartup(await api('startup/check')); }
    catch { $('#startupHeadline').textContent = '启动检查暂时无法完成'; $('#startupSummary').textContent = '请确认络阶服务已启动，再点「重新检查」。当前网络设置保持原样。'; }
    finally { startupChecking = false; $('#btnStartupCheck').disabled = false; }
}
async function openStartupTarget(target) {
    if (target === 'environment') { $('#startupHelp').showModal(); return; }
    if (target === 'subscriptions') {
        await showTab('subs');
        const input = $('#subUrl'); input.scrollIntoView({ block: 'center', behavior: 'instant' }); input.focus(); return;
    }
    await showTab(target==='computer'?'home':'residential');
    await loadAccess();
    if (target === 'residential') {
        await loadResidential(); $('#residentialEditor').open = true;
        $('#residentialEditor').scrollIntoView({ block: 'start', behavior: 'instant' });
        const inputs = ['#residentialServer', '#residentialPort', '#residentialUsername', '#residentialPassword', '#residentialExpectedIp'];
        const first = inputs.map(selector => $(selector)).find(input => !input.value && !input.placeholder.startsWith('已保存')) || $('#residentialServer'); first.focus();
    } else {
        const button = target === 'computer' ? $('[data-do="tun"]') : $('#btnCheckResidential');
        if (target === 'ai-check') button.closest('details').open = true;
        button.scrollIntoView({ block: 'center', behavior: 'instant' }); button.focus();
    }
}
bind('#btnStartupCheck', refreshStartup);
bind('#btnStartupPrepare', async () => {
    $('#startupPrepareResult').textContent = '正在查找本机已有运行文件…';
    try { const result = await api('startup/prepare-files', {}); $('#startupPrepareResult').textContent = result.message; await refreshStartup(); }
    catch (error) { $('#startupPrepareResult').textContent = `尚未准备完成：${error.message}。请按上面的安装说明准备文件。`; }
});
document.addEventListener('click', event => {
    const button = event.target.closest('[data-setup-target]');
    if (button) void runAction(button, () => openStartupTarget(button.dataset.setupTarget));
});
document.addEventListener('DOMContentLoaded', () => void refreshStartup());
window.addEventListener('adp-config-changed', () => { clearTimeout(startupTimer); startupTimer = setTimeout(() => void refreshStartup(), 500); });
