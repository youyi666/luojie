'use strict';

(() => {
    const desk = $('#workspace');
    const action = key => desk.querySelector('[data-do="' + key + '"]');
    let busy = false, lines, status, simple, checking, sampling, previous, observedAt;
    let history = [], dns;
    const validDns = () => dns && Date.now() - Date.parse(dns.at) < 300000;
    const visible = () => !document.hidden;
    const message = toast;
    const drawer = $('#dDrawer');
    drawer.addEventListener('close',()=>$('#dCurrent').setAttribute('aria-expanded','false'));
    drawer.addEventListener('click',event=>{
        if (event.target===drawer && event.clientX<drawer.getBoundingClientRect().left) drawer.close();
    });
    async function copyText(text) {
        if (navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch { /* fallback below */ }
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        document.body.removeChild(ta);
        return ok;
    }


    function toggle(key, on, blocked) {
        const btn = action(key);
        btn.setAttribute('aria-checked', String(Boolean(on)));
        btn.disabled = Boolean(busy || state.network?.preview || blocked);
    }

    function clock() {
        const seconds = Math.max(0, Math.floor((Date.now() - observedAt) / 1000));
        $('#dTime').hidden = !observedAt;
        if (observedAt) $('#dTime').textContent = '已观察 ' + [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(n => String(n).padStart(2, '0')).join(':');
    }

    function render() {
        const i = integrationState, c = i?.computer, a = i?.applications;
        const selected = usesSystemProxy(i);
        const healthy = state.network?.engine?.healthy ?? status?.mihomo?.healthy ?? simple?.quickMeta?.engineHealthy;
        const full = c?.active, pending = c?.restoreAvailable && !full;
        const active = Boolean(healthy && (selected || full));
        const unknown = selected == null || healthy == null || !state.network;
        // The global guard banner already covers a paused or unavailable AI exit.
        const outerWarnings = state.network?.outerWarnings || [];
        const issues = [
            ...outerWarnings,
            pending && '上次全机接管尚未恢复',
            status?.mihomo?.foreignListener && '监听端口被其他程序占用',
            healthy === false && '代理服务未响应',
            status?.watchdog?.adapterPending && '接管网卡尚未就绪',
            simple?.state === 'healing' && simple.headline,
            simple?.quickMeta?.subscriptionsCount === 0 && '没有可用订阅',
            a?.pending && '有未恢复的应用设置',
            validDns() && !dns.ok && '系统域名解析检测未通过',
        ].filter(Boolean);
        const isAdv = desk.dataset.advanced === 'true';
        $('#dAlert').hidden = !issues.length || state.tab==='health' || (!isAdv && state.tab==='home' && !outerWarnings.length);
        $('#dAlert span').textContent = issues.join(' · ');
        desk.dataset.on = String(active && !unknown && !pending);
        observedAt = desk.dataset.on === 'true' ? observedAt || Date.now() : null;
        clock();
        $('#simpleHeadline').textContent = unknown ? '正在连接…' : full ? '已连接 · 全机加速中'
            : selected ? healthy ? '已连接 · 智能加速中' : '服务未就绪' : i.system.enabled ? '正在使用其他代理' : '未连接';
        $('#dDesc').textContent = unknown ? '正在读取网络状态…' : pending ? '增强模式待还原，点击下方开关恢复'
            : !healthy ? '代理服务未响应，点击下方「一键修复网络」恢复' : full ? '本机所有软件流量均已接管加速' : selected ? '浏览器与常用应用已自动加速'
            : '打开开关即可自动优选最快线路';
        if ($('#heroActions')) $('#heroActions').hidden = !(issues.length > 0 && !unknown && simple?.quickMeta?.subscriptionsCount !== 0);
        toggle('power', selected, unknown || !c || c.busy || full || pending || a?.pending);
        const locked = state.network?.routingMode && state.network.routingMode !== 'rule';
        toggle('tun', full || pending, !c || c.busy || locked && !full && !pending);
        toggle('startup', i?.startup?.enabled, !i?.startup || i.startup.conflict);
        $('#dTunText').textContent = !c ? '正在核对设置' : locked ? '请先切回智能分流' : pending ? '等待还原' : full ? '已开启，关闭时自动还原系统设置' : '让不走系统代理的桌面软件也能加速';
        $('#dPort').textContent = i?.proxy || (status?.mihomo?.mixedPort ? '127.0.0.1:' + status.mihomo.mixedPort : '未读取');
        $('#dHealth').textContent = issues.length ? '点击修复 ›' : unknown ? '待确认 ›' : healthy ? '网络正常' : '网络诊断 ›';
        $('#dHealth').classList.toggle('warning', !!issues.length);
        for (const btn of desk.querySelectorAll('[data-do]:not([role="switch"]):not([data-do="drawer"]):not([data-do="copy"]):not([data-do="port"])'))
            btn.disabled = Boolean(busy || state.network?.preview || btn.dataset.do === 'sites' && state.checking);
        const restore = pending || full || a?.restoreAvailable || i?.system?.managed;
        action('recover').disabled = !!(busy || state.network?.preview || !restore || !c || c.busy);
        $('#dDns').textContent = validDns() ? (dns.ok ? '系统域名解析正常' : '未能解析测试域名') : 'DNS 尚未单独检测';
        renderRoutes();
        diagnostics(issues);
    }

    function delay(row) {
        if (row?.state === 'failed') return '未通过';
        if (!row?.delay) return '未测速';
        return (lines.at ? '' : '历史 ') + row.delay + ' ms';
    }
    function renderRoutes() {
        const n = state.network;
        if (!n) return;
        const sub = n.subscriptions?.find(s => s.inUse && s.loaded);
        $('#dSub').textContent = sub?.name || '订阅归属待确认';
        $('#dQuota').textContent = sub?.quota?.remaining != null || sub?.quota?.remainingText
            ? '剩余 ' + quotaRemaining(sub.quota) : sub ? (sub.count || 0) + ' 个节点' : '请添加订阅';
        $('#dSync').textContent = (sub?.name || '暂无订阅') + ' · ' + ago(sub?.updatedAt) + (lines?.at ? ' · 测速 ' + ago(lines.at) : '');
        const route = n.route || {}, rows = lines?.rows || [];
        const row = rows.find(r => r.name === route.node);
        const direct = n.routingMode === 'direct';
        const name = direct ? '直连 · 不经过节点' : route.resolved === false ? '出站待确认' : route.node || '暂未选中';
        $('#dNode').textContent = name;
        $('#dNode').title = name;
        $('#dSub').title = sub?.name || '管理订阅';
        const isDead = !direct && (route.alive === false || row?.state === 'failed');
        $('#dDelay').textContent = direct ? '直连' : isDead ? '未连通' : delay(row);
        $('#dDelay').className = 'd-latency' + (isDead || row?.delay > 200 || !row?.delay ? ' slow' : '');
        $('#dProtocol').textContent = direct ? '' : [isDead ? '已选中 · 未连通' : '', route.blocked?'无合规出口':route.onBackup?'同地区备用':route.mode === 'automatic' ? '自动选择' : route.mode === 'manual' ? '手动选择' : '',row?.protocol].filter(Boolean).join(' · ');
        const blocked = !integrationState || n.protectedExit || integrationState?.computer?.active || integrationState?.computer?.restoreAvailable;
        $('#dMode').textContent = blocked ? '增强模式或独立出口期间锁定模式' :
            ({rule:'国内网站直连，海外网站自动加速', global:'所有外网流量均通过代理加速',
                direct:'暂时直连，不经过代理节点'})[n.routingMode] || '正在读取加速模式';
        for (const b of desk.querySelectorAll('[data-mode]')) {
            b.setAttribute('aria-pressed',String(n.routingMode === b.dataset.mode));
            b.disabled = Boolean(busy || blocked || !n.routingMode || !n.engine?.healthy || n.preview || n.routingMode === b.dataset.mode);
        }
        action('auto').setAttribute('aria-pressed', String(route.mode === 'automatic'));
        action('auto').disabled = Boolean(direct || busy || n.preview);
        $('#dCurrent').disabled = Boolean(direct || busy);
        const saved=policyInfo('default');
        if(saved?.locked)$('#dCurrent').disabled=true;
        const eligible=filteredRows(rows,saved?.policy||{});
        const grid = eligible.map(r => `<button data-pick="${esc(r.name)}" aria-pressed="${r.name === route.node}" title="${esc(r.name)}">
            <span>${esc(r.name)}<small>${esc(r.protocol || r.subscriptions?.[0]?.name || '订阅节点')}</small></span>
            <em class="d-latency${r.delay > 200 || !r.delay ? ' slow' : ''}">${esc(delay(r))}</em></button>`).join('') || '暂无节点，请检查订阅。';
        for (const list of desk.querySelectorAll('#dDrawer .d-grid')) {
            if (list.lastGrid !== grid) { list.innerHTML = grid; list.lastGrid = grid; }
            for (const b of list.querySelectorAll('button')) b.disabled = Boolean(direct || busy || n.preview);
        }
    }

    function diagnostics(issues) {
        const core = status?.mihomo, i = integrationState;
        const flag = (v, yes, no) => v == null ? '待确认' : v ? yes : no;
        const checks = [
            ['代理服务', flag(state.network?.engine?.healthy ?? core?.healthy,'响应正常','未响应')],
            ['混合端口', flag(core?.mixedOpen, core?.mixedPort + ' · 正在监听','未监听')],
            ['设置备份', i?.computer?.restoreAvailable ? '全机设置可还原' : i?.applications?.restoreAvailable || i?.system?.managed ? '系统设置可还原' : '未发现备份'],
        ];
        $('#dChecks').innerHTML = checks.map(([key,value]) => '<div><b>' + key + '</b><span>' + esc(value) + '</span></div>').join('');
        $('#dLog').textContent = [...issues, ...(simple?.recentEvents || []).map(e => e.text)].join(' · ') || '暂无近期记录';
        const sites = state.network?.sites || [];
        const markup = sites.map(s => {
            const c = s.check, fresh = Date.now() - Date.parse(c?.at) < 600000;
            const key = c?.proxy?.state;
            const label = state.checking ? '检测中…' : !fresh ? (c ? '结果已过期' : '未检测')
                : ({accessible:'可访问', restricted:'网站拒绝请求', redirect:'页面跳转', failed:'连接失败', 'response-error':'响应异常'})[key] || '待确认';
            const code = !state.checking && fresh && c.proxy?.status >= 400 ? ' ' + c.proxy.status : '';
            return `<button data-url="${esc(s.url)}"><span>${esc(s.name)}</span><small>${esc(label + code + (fresh && c.service?' · '+serviceLabel(c):''))} ›</small></button>`;
        }).join('') || '暂无关注网站';
        const list = $('#simpleSites');
        if (list.lastGrid !== markup) { list.innerHTML = markup; list.lastGrid = markup; }
        $('#dNote').textContent = '网站检测不验证登录。若网站拒绝检测请求，请用浏览器确认。';
    }

    async function sample() {
        if (!visible() || sampling || state.tab!=='home') return;
        sampling = true;
        try {
            const live = (await api('traffic').catch(() => null))?.live;
            const age = Date.now() - Date.parse(live?.at);
            const current = age >= -5000 && age < 30000 ? live : null;
            const apps = new Set(), labels = { chrome:'Chrome', msedge:'Microsoft Edge', feishu:'飞书', code:'VS Code', firefox:'Firefox' };
            for (const t of Object.values(current?.byTool || {})) for (const p of t.processes || []) {
                const name = String(p.name || '').split(/[\\/]/).pop().replace(/\.exe$/i,'');
                if (name && p.count > 0) apps.add(Object.hasOwn(labels, name.toLowerCase()) ? labels[name.toLowerCase()] : name);
            }
            $('#simpleApps').textContent = apps.size ? '近期连接  ·  ' + [...apps].join('、') : current ? '暂未看到活跃的应用连接' : '暂无近期连接数据';
            $('#simpleApps').title = $('#simpleApps').textContent;
            if (current && previous?.at === current.at) return;
            const dt = (Date.parse(current?.at) - Date.parse(previous?.at)) / 1000;
            const rates = ['downloadTotal','uploadTotal'].map(k => (current?.[k] - previous?.[k]) / dt);
            const valid = dt > 0 && dt < 30 && rates.every(r => Number.isFinite(r) && r >= 0);
            previous = current;
            history = valid ? history.concat([rates]).slice(-36) : [];
            $('#graphWait').hidden=history.length>=2;
            $('#graphWait').textContent=current?'正在采样…':'暂无实时采样';
            const peak = Math.max(1024, ...history.flat());
            ['Down','Up'].forEach((label,i) => {
                $('#d' + label).textContent = valid ? bytes(rates[i]) + '/s' : '—';
                $('#d' + label + 'Graph').setAttribute('points', history.map((pair,j) =>
                    (180 - (history.length - 1 - j) * 5) + ',' + (44 - pair[i] / peak * 41)).join(' '));
            });
        } finally { sampling = false; }
    }

    async function refresh() {
        if (!visible() || checking || !['home','health','prefs','subs'].includes(state.tab)) return;
        checking = true;
        try {
            const [core, summary, catalog] = await Promise.all([
                api('status').catch(() => null), api('simple/status').catch(() => null), lineData().catch(() => null)
            ]);
            status = core;
            simple = summary;
            if (!lines?.at || Date.now() - Date.parse(lines.at) > 60000 || !catalog ||
                lines.rows.length !== catalog.rows.length || !catalog.rows.every(r => lines.rows.some(old => old.name === r.name))) lines = catalog;
            if(state.tab==='home'){
                state.lines=lines;
                updateEditor();
            }
            render();
        } finally { checking = false; }
    }

    async function changeSwitch(key, wasOn) {
        await loadAccess();
        const i = integrationState, c = i?.computer, a = i?.applications;
        const now = key === 'startup' ? i?.startup?.enabled : key === 'tun' ? Boolean(c?.active || c?.restoreAvailable) : usesSystemProxy(i);
        if (!c || now !== wasOn || c.busy) throw new Error('状态已变化，请确认后再操作');
        if (key === 'tun') return changeComputerAccess();
        if (key === 'startup') {
            if (i.startup.conflict) throw new Error('登录启动项存在冲突');
            if (!await confirmAction(now?'当前网络服务仍会运行。':'登录后自动启动常驻监督进程，不会改变系统代理。',{title:now?'关闭登录启动？':'开启登录启动？',ok:now?'关闭':'开启'})) return;
            return api('access/startup', {enabled: !now});
        }
        if (c.active || c.restoreAvailable || a?.pending) throw new Error('请先检查接管和还原状态');
        if (now && !a?.restoreAvailable && !i.system.managed) throw new Error('未找到可还原的记录，已保留系统设置');
        const app = now ? a?.restoreAvailable : !i.system.managed;
        const scope = app ? 'Windows 系统代理和应用代理变量' : 'Windows 系统代理';
        const question = (now ? '将还原接入前的' : '将备份并修改') + scope + '。可能中断远控或自动化任务，已打开的应用可能需要重新启动。';
        if (!await confirmAction(question,{title: now ? '关闭系统代理？' : '开启系统代理？', ok: now ? '还原' : '开启', danger:true})) return;
        return api('access/' + (app ? 'applications' : 'system') + (now ? '/restore' : '/apply'), {});
    }

    async function perform(btn) {
        const key = btn.dataset.do, node = btn.dataset.pick;
        if (key === 'port') {
            if (!integrationState?.proxy || !await copyText('http://' + integrationState.proxy)) throw new Error('暂时无法复制地址');
            return {message:'已复制代理地址'};
        }
        if (key === 'copy') {
            const report = await api('help/ai-report');
            let text = report.text;
            if (simple?.quickMeta?.systemSelected === undefined && simple?.state === 'off' && usesSystemProxy(integrationState)) {
                text = text.replace(/^当前状态：.*$/m, () => '当前状态：' + $('#simpleHeadline').textContent)
                    .replace(/^系统说明：.*$/m, () => '系统说明：' + $('#dDesc').textContent)
                    .replace(/^建议动作：.*$/m, '建议动作：检查网络诊断中的网站结果');
            }
            if (!await copyText(text)) throw new Error('剪贴板不可用，请检查浏览器权限');
            return {message:'已复制诊断报告，分享前请检查内容。'};
        }
        if (state.network?.preview) throw new Error('当前为只读预览');
        if (['power','tun','startup'].includes(key)) return changeSwitch(key, btn.getAttribute('aria-checked') === 'true');
        if (key === 'sites') return checkWatchedSites();
        if (key === 'dns') {
            $('#dDns').textContent = '正在检测系统域名解析…';
            dns = await api('network/dns-check',{});
            return;
        }
        if (key === 'mode') {
            const mode = btn.dataset.mode, expected = state.network.routingMode;
            const hint = {rule:'恢复智能分流和自定义网站规则。',global:'外网统一走代理。保留局域网和远控直连。',
                direct:'普通外网连接将使用本地出口，可能暴露本地 IP。'}[mode];
            if (await confirmAction(hint + ' 将重新载入规则，可能影响当前连接。',{title:'切换分流模式？',ok:'切换',danger:true}))
                return api('network/mode',{mode,expected});
            return;
        }
        if (key === 'recover') {
            await loadAccess();
            const i=integrationState, c=i?.computer;
            if (c?.active || c?.restoreAvailable) return changeComputerAccess();
            const endpoint = i?.applications?.restoreAvailable ? 'applications' : i?.system?.managed ? 'system' : null;
            if (!endpoint || !c || c.busy) throw new Error('未确认可还原的记录，已保留当前设置');
            if (await confirmAction('仅还原络阶保存的代理设置。依赖代理的应用可能断开，部分应用需要重新打开。不会重置网卡或重启电脑。',
                {title:'还原接入前的网络设置？',ok:'还原',danger:true})) return api('access/' + endpoint + '/restore',{});
            return;
        }
        if (key === 'test') {
            lines = await lineData(true);
            state.lines=lines;
            updateEditor();
            return {message:'测速完成，未切换线路。'};
        }
        if (node || key === 'auto') {
            if (!await confirmAction('默认线路将切换为' + (node || '自动选线') + '，部分连接可能需要重连。',{title:'切换默认线路？',ok:'切换'})) return;
            const result = await api('network/lines/select',{scope:'default',name:node,mode:node ? 'manual' : 'automatic'});
            policyKey='';
            drawer.close();
            $('#dCurrent').setAttribute('aria-expanded','false');
            return result;
        }
        if (key === 'heal' && await confirmAction('将重新检测线路并修复异常连接，可能影响当前连接。',{title:'修复线路？',ok:'继续'})) {
            return api('network/heal',{});
        }
    }
    desk.addEventListener('click', async event => {
        const btn = event.target.closest('button');
        if (!btn || btn.disabled || busy) return;
        if (btn.dataset.url) return openSiteCheck(btn.dataset.url);
        const key = btn.dataset.do;
        if (!key && !btn.dataset.pick) return;
        if (key==='drawer') {
            if (drawer.open) drawer.close();
            else { drawer.showModal(); $('#dCurrent').setAttribute('aria-expanded','true'); }
            return;
        }
        busy = true;
        render();
        desk.setAttribute('aria-busy','true');
        if (key === 'test') message('正在测速…');
        try {
            const result = await perform(btn);
            if (result?.message) message(result.message);
            if (!['copy','port','dns','test','sites'].includes(key)) await Promise.all([loadAccess(), loadNetwork(), refresh()]);
        } catch (error) {
            message(error.message);
        } finally {
            busy = false;
            desk.setAttribute('aria-busy','false');
            render();
        }
    });
    function update() {
        if (!visible()) return;
        void refresh();
        if (state.tab==='home') void sample();
        else { previous=null; history=[]; }
    }
    window.addEventListener('workspace-view',update);
    window.addEventListener('lines-tested',event=>{lines=event.detail;render();});
    window.addEventListener('adp-access-rendered',render);
    window.addEventListener('adp-sites-rendered',render);
    document.addEventListener('visibilitychange',update);
    setInterval(()=>{ if (visible()) clock(); },1000);
    setInterval(()=>{ if (state.tab==='home') void sample(); },3000);
    setInterval(refresh,15000);
})();
