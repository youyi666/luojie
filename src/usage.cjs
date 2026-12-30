'use strict';
/**
 * 对接 AI 用量数据：优先读本机 agentsview（127.0.0.1:8095）按机器、按天的 Claude / Codex 用量。
 * 其它 agentsview 未覆盖的来源，可从可选配置的 usageSnapshotDir 下的 <主机>.json 补齐。
 * agentsview 不可用时回退到全部快照文件。只读聚合数字，不扫描会话、不 require 生成器。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const { loadTools } = require('./settings.cjs');
const { localDay } = require('./traffic.cjs');

const USD_TO_CNY = 7.25;
const AV_AGENT_SOURCE = { claude: 'claude_cli', codex: 'codex_cli' };
const AV_SOURCES = new Set(Object.values(AV_AGENT_SOURCE));

function tokensOf(source, d) {
    if (!d) return 0;
    if (source === 'claude_cli') return ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((n, key) => n + number(d[key]), 0);
    return number(d.total_tokens);
}
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const money = value => Math.round(value * 100) / 100;
const validDay = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T12:00:00Z`)) && new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) === day;

function readAgentsviewConfig() {
    try {
        const text = fs.readFileSync(path.join(os.homedir(), '.agentsview', 'config.toml'), 'utf8');
        const token = (text.match(/^auth_token\s*=\s*"([^"]+)"/m) || [])[1];
        const port = Number((text.match(/^port\s*=\s*(\d+)/m) || [])[1] || 8095);
        return token && port ? { token, port } : null;
    } catch {
        return null;
    }
}

function agentsviewGet(port, token, apiPath) {
    return new Promise((resolve,reject) => {
        const req = http.get({host:'127.0.0.1',port,path:apiPath,agent:false,
            headers:{Authorization:'Bearer '+token, Accept:'application/json'}}, res => {
            if (res.statusCode !== 200) { res.destroy(); return reject(new Error('用量服务不可用')); }
            let size=0;
            const chunks=[];
            res.on('data',chunk=>{
                if ((size+=chunk.length)>4194304) res.destroy(new Error('用量响应过大'));
                else chunks.push(chunk);
            });
            res.on('error',reject);
            res.on('end',()=>{ try {resolve(JSON.parse(Buffer.concat(chunks).toString()));} catch(e){reject(e);} });
        });
        const deadline=setTimeout(()=>req.destroy(new Error('用量请求超时')),3500);
        req.once('close',()=>clearTimeout(deadline));
        req.once('error',reject);
    });
}

function costCny(breakdown) {
    const cost = breakdown && breakdown.cost;
    const micro = cost && typeof cost === 'object' ? Number(cost.microdollars || 0) : 0;
    return { usd: micro / 1e6, cny: micro / 1e6 * USD_TO_CNY };
}

function bucketFromBreakdown(agent, br) {
    const { usd, cny } = costCny(br);
    const input = number(br.inputTokens);
    const output = number(br.outputTokens);
    const cacheCreation = number(br.cacheCreationTokens);
    const cacheRead = number(br.cacheReadTokens);
    if (agent === 'claude') {
        return { input_tokens: input, output_tokens: output, cache_creation_input_tokens: cacheCreation, cache_read_input_tokens: cacheRead, cost_usd: usd, cost_cny: cny };
    }
    return { input_tokens: input, output_tokens: output, cached_input_tokens: cacheRead, cache_write_input_tokens: cacheCreation, total_tokens: input + output + cacheCreation + cacheRead, cost_usd: usd, cost_cny: cny };
}

function snapshotFromSummary(host, generatedAt, summary) {
    const snap = { host, generated_at: generatedAt, claude_cli: { available: false, daily: {} }, codex_cli: { available: false, daily: {} } };
    for (const day of summary.daily || []) {
        if (!day || !validDay(day.date)) continue;
        for (const br of day.agentBreakdowns || []) {
            const source = AV_AGENT_SOURCE[br.agent];
            if (!source) continue;
            snap[source].daily[day.date] = bucketFromBreakdown(br.agent, br);
            snap[source].available = true;
        }
    }
    return { host, generatedAt, snap };
}

async function readAgentsviewSnapshots() {
    const cfg = readAgentsviewConfig();
    if (!cfg) return [];
    try {
        const machines = await agentsviewGet(cfg.port, cfg.token, '/api/v1/machines');
        const status = await agentsviewGet(cfg.port, cfg.token, '/api/v1/sync/status');
        const generatedAt = status.last_sync || new Date().toISOString();
        const labels = machines.machine_labels || {};
        const names = [...new Set((machines.machines || []).map(id => labels[id] || id).filter(Boolean))];
        if (!names.length) return [];
        const today = localDay();
        const out = [];
        for (const name of names) {
            const qs = `from=2026-03-01&to=${today}&timezone=Asia/Shanghai&machine=${encodeURIComponent(name)}`;
            const summary = await agentsviewGet(cfg.port, cfg.token, `/api/v1/usage/summary?${qs}`);
            out.push(snapshotFromSummary(name, generatedAt, summary));
        }
        return out;
    } catch {
        return [];
    }
}

function mergeAgentsviewWithFiles(avRows, fileRows) {
    const byHost = new Map(avRows.map(row => [String(row.host).toUpperCase(), { host: row.host, generatedAt: row.generatedAt, snap: { ...row.snap } }]));
    for (const file of fileRows) {
        const key = String(file.host).toUpperCase();
        const existing = byHost.get(key);
        if (!existing) {
            byHost.set(key, file);
            continue;
        }
        for (const [source, block] of Object.entries(file.snap || {})) {
            if (AV_SOURCES.has(source) || !block || typeof block !== 'object') continue;
            existing.snap[source] = block;
        }
    }
    return [...byHost.values()];
}

function readSnapshots(dir) {
    if (!dir || !fs.existsSync(dir)) return [];
    const out = [];
    let names;
    try { names = fs.readdirSync(dir); } catch { return []; }
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
            const snap = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
            if (!snap || typeof snap !== 'object' || Array.isArray(snap)) continue;
            out.push({ host: snap.host || name.slice(0, -5), generatedAt: snap.generated_at || null, snap });
        } catch { /* 坏文件跳过 */ }
    }
    // 同主机的备份副本只保留最新一份，避免重复累加。
    const hosts = new Map();
    for (const row of out) {
        const old = hosts.get(row.host);
        if (!old || (Date.parse(row.generatedAt) || 0) > (Date.parse(old.generatedAt) || 0)) hosts.set(row.host, row);
    }
    return [...hosts.values()];
}

async function refresh(settings) {
    return settings?.usageFromAgentsview ? {...settings, agentsviewRows:await readAgentsviewSnapshots()} : settings;
}
function loadUsageSnapshots(settings) {
    const files = readSnapshots(settings && settings.usageSnapshotDir);
    if (!settings || !settings.usageFromAgentsview) return files;
    const av = settings.agentsviewRows || [];
    if (!av.length) return files;
    return mergeAgentsviewWithFiles(av, files);
}

/** 快照里出现过的最新日期（任一主机、任一来源）。 */
function latestDay(snaps, tools) {
    let max = null;
    for (const t of tools) for (const source of t.usage || []) for (const { snap } of snaps) {
        if (snap[source]?.available === false) continue;
        for (const d of Object.keys(((snap[source] || {}).daily) || {})) if (validDay(d) && d <= localDay() && (!max || d > max)) max = d;
    }
    return max;
}

/**
 * 按工具汇总某天的 token / 费用 / 请求数，按主机分列。
 * 不指定 day 时取今天；数据还没覆盖到今天就退回最近一天，并用 isToday=false 标明，
 * 否则界面上一排 0 会被误读成「今天没用」。
 */
function usageByTool(settings, { day } = {}) {
    const snaps = loadUsageSnapshots(settings);
    const tools = loadTools();
    const today = localDay();
    if (!day) { const latest = latestDay(snaps, tools); day = latest && latest < today ? latest : today; }
    const result = { day, isToday: day === today, available: snaps.length > 0, dir: settings.usageSnapshotDir, source: settings.usageFromAgentsview ? 'agentsview' : 'snapshots', hosts: snaps.map(s => ({ host: s.host, generatedAt: s.generatedAt })), tools: {} };
    for (const t of tools) {
        const row = { tokens: 0, costCny: 0, requests: 0, sources: [] };
        for (const source of t.usage || []) {
            for (const { host, snap } of snaps) {
                const block = snap[source];
                if (!block || block.available === false) continue;
                const d = (block.daily || {})[day];
                if (!d) continue;
                const tokens = tokensOf(source, d);
                row.tokens += tokens;
                row.costCny += number(d.cost_cny);
                row.requests += number(d.requests ?? d.sessions);
                row.sources.push({ host, source, tokens, costCny: money(number(d.cost_cny)) });
            }
        }
        row.costCny = Math.round(row.costCny * 100) / 100;
        result.tools[t.id] = row;
    }
    return result;
}

/** 有限融合运营台的统计视图；优先读 agentsview，不扫描会话、不依赖中转服务。 */
function usageDashboard(settings, { days = 14, end } = {}) {
    days = Number(days);
    if (![7, 14, 30].includes(days)) throw new Error('统计周期只支持 7、14、30 天');
    const today = localDay();
    if (end && (!validDay(end) || end > today)) throw new Error('结束日期必须是有效日期且不能晚于今天');
    const snaps = loadUsageSnapshots(settings);
    const tools = loadTools().filter(t => t.usage?.length);
    const latest = latestDay(snaps, tools);
    const endDay = end || latest || today;
    const rows = [];
    for (let i = days - 1; i >= 0; i--) {
        const date = new Date(`${endDay}T12:00:00Z`);
        date.setUTCDate(date.getUTCDate() - i);
        rows.push({ day: date.toISOString().slice(0, 10), tokens: 0, costCny: 0, requests: 0, hasData: false });
    }
    const byTool = tools.map(t => ({ id: t.id, label: t.label, tokens: 0, costCny: 0, requests: 0, hasData: false }));
    const byHost = snaps.map(s => ({ host: s.host, generatedAt: s.generatedAt, tokens: 0, costCny: 0, requests: 0, hasData: false,
        stale: !s.generatedAt || !Number.isFinite(Date.parse(s.generatedAt)) || Date.now() - Date.parse(s.generatedAt) > 8 * 3600000 }));
    const bySource = [];
    for (const [index, t] of tools.entries()) for (const source of t.usage) {
        const sourceRow = { source, tool: t.id, tokens: 0, costCny: 0, requests: 0, hasData: false };
        bySource.push(sourceRow);
        for (const [hostIndex, { snap }] of snaps.entries()) {
            const block = snap[source];
            if (!block || block.available === false) continue;
            for (const row of rows) {
                const d = block.daily?.[row.day];
                if (!d || typeof d !== 'object') continue;
                const values = { tokens: tokensOf(source, d), costCny: number(d.cost_cny), requests: number(d.requests ?? d.sessions) };
                for (const target of [row, byTool[index], byHost[hostIndex], sourceRow]) {
                    target.hasData = true;
                    for (const key of Object.keys(values)) target[key] += values[key];
                }
            }
        }
    }
    const totals = rows.reduce((sum, row) => {
        for (const key of ['tokens', 'costCny', 'requests']) sum[key] += row[key];
        return sum;
    }, { tokens: 0, costCny: 0, requests: 0 });
    for (const row of [...rows, ...byTool, ...byHost, ...bySource, totals]) row.costCny = money(row.costCny);
    return { available: rows.some(r => r.hasData), days, start: rows[0].day, end: endDay, isToday: endDay === today,
        latestDay: latest, totals, daily: rows, byTool, byHost, bySource,
        untracked: loadTools().filter(t => !t.usage?.length).map(t => t.label),
        notes: ['费用为 API 等价折算，仅作消耗参考，不是实际账单或订阅月费。',
            'Claude Token 含缓存写入与命中；Codex 的会话数和其它来源的请求数合并展示，不等同于 API 调用次数。',
            'Claude / Codex 优先读本机 agentsview（含已同步的其它机器，通常每 15 分钟更新）。gpt_relay 等仍可能来自本地快照文件。缺失日期留空，不表示零消耗。'] };
}

module.exports = { refresh, usageByTool, usageDashboard, readSnapshots, loadUsageSnapshots, readAgentsviewSnapshots, tokensOf, USD_TO_CNY };
