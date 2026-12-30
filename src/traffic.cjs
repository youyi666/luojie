'use strict';
/**
 * 按 AI 工具归类 mihomo 连接。归类依据：进程名（find-process-mode: always）优先，其次目标域名后缀。
 * 累计流量：守护进程每隔几秒轮询 /connections，按连接 id 记录上次字节数、累加增量，按天落盘 data/state/traffic-<日期>.json。
 * 已知误差：两次轮询之间建立又关闭的短连接、以及连接关闭前最后一段增量会漏计，数字偏小，只用于看趋势和比例。
 */
const fs = require('fs');
const path = require('path');
const { PATHS, loadTools, readJson, writeJson } = require('./settings.cjs');

function localDay(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function hostMatches(host, suffix) {
    host = String(host || '').toLowerCase();
    return host === suffix || host.endsWith(`.${suffix}`);
}

function classify(conn, tools) {
    const md = conn.metadata || {};
    const proc = String(md.process || path.basename(md.processPath || '')).toLowerCase();
    const host = md.host || md.sniffHost || '';
    for (const t of tools) if (proc && t.processes.some(p => p.toLowerCase() === proc)) return t.id;
    for (const t of tools) if (t.domains.some(d => hostMatches(host, d))) return t.id;
    return 'other';
}

/** 当前连接快照汇总：每个工具的连接数、上下行、出口节点、主机名/进程名 TopN。 */
function summarize(connections, tools = loadTools()) {
    const out = {};
    const blank = label => ({ label, connections: 0, upload: 0, download: 0, chains: {}, hosts: {}, processes: {} });
    for (const t of tools) out[t.id] = blank(t.label);
    out.other = blank('其它');
    for (const c of connections || []) {
        const id = classify(c, tools);
        const row = out[id];
        const md = c.metadata || {};
        row.connections += 1;
        row.upload += c.upload || 0;
        row.download += c.download || 0;
        const chain = (c.chains || [])[0] || 'DIRECT';
        row.chains[chain] = (row.chains[chain] || 0) + 1;
        const host = md.host || md.destinationIP || '?';
        row.hosts[host] = (row.hosts[host] || 0) + 1;
        const proc = md.process || '?';
        row.processes[proc] = (row.processes[proc] || 0) + 1;
    }
    const top = obj => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => ({ name: k, count: v }));
    for (const row of Object.values(out)) { row.chains = top(row.chains); row.hosts = top(row.hosts); row.processes = top(row.processes); }
    return out;
}

/** 有状态的累加器（守护进程里一个实例）。 */
function createAccumulator(tools = loadTools()) {
    const last = new Map();
    let day = localDay();
    let file = path.join(PATHS.state, `traffic-${day}.json`);
    let totals = readJson(file, {});
    let dirty = false;
    const unknownHosts = new Map();

    function ingest(connections) {
        const today = localDay();
        if (today !== day) { flush(); day = today; file = path.join(PATHS.state, `traffic-${day}.json`); totals = readJson(file, {}); }
        const seen = new Set();
        for (const c of connections || []) {
            seen.add(c.id);
            const prev = last.get(c.id);
            const du = Math.max(0, (c.upload || 0) - (prev ? prev.up : 0));
            const dd = Math.max(0, (c.download || 0) - (prev ? prev.down : 0));
            last.set(c.id, { up: c.upload || 0, down: c.download || 0 });
            const id = classify(c, tools);
            const t = totals[id] = totals[id] || { upload: 0, download: 0, connections: 0 };
            if (!prev) {
                t.connections += 1;
                // 走 MATCH 兜底进代理的未知域名，供「加入白名单」参考
                const md = c.metadata || {};
                if (id === 'other' && /^match/i.test(c.rule || '') && md.host) unknownHosts.set(md.host, (unknownHosts.get(md.host) || 0) + 1);
            }
            t.upload += du; t.download += dd;
            if (du || dd || !prev) dirty = true;
        }
        for (const key of [...last.keys()]) if (!seen.has(key)) last.delete(key);
    }

    function flush() {
        if (!dirty) return;
        writeJson(file, totals);
        dirty = false;
    }

    return {
        ingest, flush,
        today: () => ({ day, totals: JSON.parse(JSON.stringify(totals)) }),
        unknownHosts: () => [...unknownHosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([host, count]) => ({ host, count })),
    };
}

function readDay(day = localDay()) {
    return readJson(path.join(PATHS.state, `traffic-${day}.json`), {});
}

module.exports = { classify, summarize, createAccumulator, readDay, localDay, hostMatches };
