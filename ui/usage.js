'use strict';
// SVG 图表只绘制已记录日；缺失日期用空位表达，不连成零消耗。
const usagePrefs = FamilyKit.util.storage('adp-usage');
let usageDays = [7, 14, 30].includes(usagePrefs.get('days')) ? usagePrefs.get('days') : 14;
let usageEnd;
let dashboard;
let usageRequest = 0;
const moneyText = n => `¥${Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function usageChart(rows, key, format, label) {
    if (!rows.some(r => r.hasData)) return '<div class="empty">暂无用量记录<br><small>快照接入后，这里会显示按日趋势</small></div>';
    const max = Math.max(...rows.map(r => r[key]), 1);
    const width = 560, base = 158, height = 120, step = 500 / rows.length;
    const labelEvery = Math.ceil(rows.length / 7);
    return `<svg class="usage-chart" viewBox="0 0 ${width} 194" role="img" aria-label="${esc(label)}；具体数值见按日明细"><title>${esc(label)}</title>${[0, 0.5, 1].map(f => `<line class="chart-gridline" x1="48" y1="${base - height * f}" x2="552" y2="${base - height * f}"/><text class="axis" x="42" y="${base - height * f + 4}" text-anchor="end">${esc(format(max * f))}</text>`).join('')}${rows.map((r, i) => {
        const x = 50 + step * i;
        const h = r.hasData ? height * r[key] / max : 0;
        return `<g><title>${esc(r.day)} · ${r.hasData ? format(r[key]) : '无记录'}</title>${r.hasData ? `<rect class="chart-bar" x="${x}" y="${base - Math.max(h, 2)}" width="${Math.max(step - 5, 3)}" height="${Math.max(h, 2)}" rx="2"/>` : `<text class="axis" x="${x + step / 2}" y="${base - 4}" text-anchor="middle">·</text>`}${i % labelEvery === 0 || i === rows.length - 1 ? `<text class="axis" x="${x + step / 2}" y="181" text-anchor="middle">${esc(r.day.slice(5))}</text>` : ''}</g>`;
    }).join('')}</svg><div class="chart-caption"><span>${esc(rows[0].day)}</span><span>柱高表示${esc(label)} · 悬停查看数值</span><span>${esc(rows.at(-1).day)}</span></div>`;
}

function renderUsageBreakdown() {
    if (!dashboard) return;
    const key = $('#usageMetric').value;
    const total = dashboard.totals[key];
    $('#usageBreakdown').innerHTML = dashboard.byTool.map(t => {
        const share = total ? t[key] / total * 100 : 0;
        return `<div class="breakdown-row"><div class="spread"><span>${esc(t.label)}</span><b>${t.hasData ? (key === 'tokens' ? tokens(t.tokens) : moneyText(t.costCny)) : '无记录'} <small class="muted">${share.toFixed(1)}%</small></b></div><div class="meter"><span style="width:${share}%"></span></div></div>`;
    }).join('') + `<p class="muted">未接入统计：${dashboard.untracked.map(esc).join('、')}。这里仅表示已记录的消耗占比。</p>`;
}

async function loadUsageDashboard() {
    const request = ++usageRequest;
    $('#usageContent').setAttribute('aria-busy', 'true');
    $('#usageError').hidden = true;
    document.querySelectorAll('[data-days]').forEach(b => { b.classList.toggle('on', Number(b.dataset.days) === usageDays); b.setAttribute('aria-pressed', String(Number(b.dataset.days) === usageDays)); });
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    $('#usageEnd').max = today;
    try {
        const query = new URLSearchParams({ days: usageDays });
        if (usageEnd) query.set('end', usageEnd);
        const d = await api(`usage/dashboard?${query}`);
        if (request !== usageRequest) return;
        dashboard = d;
        $('#usageContent').hidden = false;
        $('#usageEnd').value = d.end;
        const coverage = d.daily.filter(r => r.hasData).length;
        $('#usageRange').textContent = `${d.start} — ${d.end} · ${coverage}/${d.days} 天有记录${d.isToday ? '' : ' · 非今日数据'} · 最近记录 ${d.latestDay || '无'} · 快照约 4 小时更新`;
        const value = (n, fmt) => d.available ? fmt(n) : '—';
        $('#usageSummary').innerHTML = [
            ['累计 Token', value(d.totals.tokens, tokens), '保留各来源的缓存口径'],
            ['费用折算', value(d.totals.costCny, moneyText), 'API 等价消耗，非实际账单'],
            ['请求／会话', value(d.totals.requests, n => n.toLocaleString('zh-CN')), '按来源口径合并'],
            ['记录覆盖', `${coverage} / ${d.days}`, `${d.byHost.length} 台设备 · 缺失日留空`],
        ].map(([label, v, hint]) => `<article class="card metric"><span class="muted">${esc(label)}</span><strong>${esc(v)}</strong><small class="muted">${esc(hint)}</small></article>`).join('');
        $('#tokenChart').innerHTML = usageChart(d.daily, 'tokens', tokens, 'Token 消耗');
        $('#costChart').innerHTML = usageChart(d.daily, 'costCny', n => `¥${Number(n.toPrecision(3))}`, '费用折算');
        renderUsageBreakdown();
        $('#usageHosts').innerHTML = d.byHost.length ? d.byHost.map(h => `<div class="host-row"><div class="spread"><strong>${esc(h.host)}</strong><span class="pill ${h.stale ? 'warnText' : 'ok'}">${h.stale ? '快照待更新' : '近期更新'}</span></div><p class="muted">${esc(h.generatedAt ? new Date(h.generatedAt).toLocaleString('zh-CN') : '未提供生成时间')}</p><div class="spread"><span>${h.hasData ? `${tokens(h.tokens)} Token` : '所选区间无记录'}</span><b>${h.hasData ? moneyText(h.costCny) + ' 折' : '—'}</b></div></div>`).join('') : '<div class="empty">尚未发现有效快照<br><small>配置 usageSnapshotDir 后刷新</small></div>';
        $('#usageDaily').innerHTML = [...d.daily].reverse().map(r => `<tr><td>${esc(r.day)}</td><td class="num">${r.hasData ? Number(r.tokens).toLocaleString('zh-CN') : '无记录'}</td><td class="num">${r.hasData ? moneyText(r.costCny) + ' 折' : '—'}</td><td class="num">${r.hasData ? Number(r.requests).toLocaleString('zh-CN') : '—'}</td></tr>`).join('');
        $('#usageNotes').innerHTML = d.notes.map(n => `<li>${esc(n)}</li>`).join('');
    } catch (e) {
        if (request !== usageRequest) return;
        $('#usageContent').hidden = true;
        $('#usageRange').textContent = '统计读取失败';
        $('#usageError').textContent = `无法读取快照：${e.message}。可点击「刷新快照」重试。`;
        $('#usageError').hidden = false;
    } finally { if (request === usageRequest) $('#usageContent').setAttribute('aria-busy', 'false'); }
}
document.querySelectorAll('[data-days]').forEach(b => b.addEventListener('click', () => { usageDays = Number(b.dataset.days); usagePrefs.set('days', usageDays); loadUsageDashboard(); }));
$('#usageEnd').addEventListener('change', () => { usageEnd = $('#usageEnd').value || undefined; loadUsageDashboard(); });
$('#usageMetric').addEventListener('change', renderUsageBreakdown);
bind('#btnUsageRefresh', loadUsageDashboard);
bind('#btnUsageLatest', async () => { usageEnd = undefined; await loadUsageDashboard(); });
