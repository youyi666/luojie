'use strict';
// Candidate metadata is derived from cached enabled subscriptions only. Never
// expose proxy endpoints, credentials, subscription URLs, or mutate live groups.
const fs = require('fs');
const net = require('net');
const subscriptions = require('./subscriptions.cjs');

const AUTO_FRONT = 'AI_FRONT_POOL';
const SMART_AUTO = 'PROJECT_SMART_AUTO';
const SMART_POOLS = ['PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO'];
const LEGACY_GROUPS = ['PROJECT_US_AUTO', 'PROJECT_AUTO'];
const AUTO_GROUPS = [AUTO_FRONT, ...LEGACY_GROUPS];
const PINNED_FRONT = 'ADP_RESIDENTIAL_FRONT';
const RESERVED = new Set(['DIRECT','REJECT','REJECT-DROP','PASS','COMPATIBLE','GLOBAL',
    'PROJECT_PROXY', SMART_AUTO, ...SMART_POOLS, ...AUTO_GROUPS, PINNED_FRONT, 'AI_EXIT_PIN','ADP_RESIDENTIAL','ADP_AI_GUARDED_ENTRY','CLASH_VERGE_7897']);
const GROUP_TYPES = new Set(['select','selector','url-test','urltest','fallback','load-balance','loadbalance','relay','direct','reject','reject-drop','rejectdrop','pass','compatible']);

function permittedName(settings, name) {
    return typeof name === 'string' && !subscriptions.isNotice(name) && name.trim() === name && name.length > 0 && name.length <= 200 &&
        !/[\r\n\x00]/.test(name) && !RESERVED.has(name.toUpperCase()) && !/^AI_/i.test(name) &&
        !(settings.customProxies || []).some(proxy => proxy.name === name) &&
        name !== settings.residential?.node && name !== settings.aiGuard?.node;
}

function localServer(server) {
    let value = String(server || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!value || /[\s/@?#]/.test(value)) return true;
    if (!net.isIP(value)) {
        try { value = new URL(`http://${value}`).hostname.replace(/\.$/, ''); }
        catch { return true; }
    }
    if (value === 'localhost' || /\.(?:localhost|local|lan)$/.test(value)) return true;
    if (net.isIPv4(value)) {
        const [a,b] = value.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) || (a === 192 && b >= 168) || (a === 100 && b >= 64 && b <= 127);
    }
    return net.isIP(value) === 6 && (value === '::' || value === '::1' || /^(?:fc|fd|fe[89ab])/i.test(value) || /^::ffff:/i.test(value));
}

function sanitize(settings, names) {
    return [...new Set((Array.isArray(names) ? names : []).filter(name => permittedName(settings, name)))].sort();
}

function candidates(settings, deps = {}) {
    const list = deps.list || subscriptions.list;
    const read = deps.readProvider || (id => fs.readFileSync(subscriptions.providerFile(id), 'utf8'));
    const counts = new Map(), eligible = new Set();
    let items;
    try { items = list(); } catch { return []; }
    if (!Array.isArray(items)) return [];
    for (const item of items) {
        if (!item?.enabled || !/^[A-Za-z0-9_-]+$/.test(item.id || '')) continue;
        let proxies;
        try { proxies = subscriptions.parseProxies(read(item.id)).proxies || []; }
        catch { continue; }
        for (const proxy of proxies) {
            if (typeof proxy?.name !== 'string') continue;
            counts.set(proxy.name, (counts.get(proxy.name) || 0) + 1);
            if (permittedName(settings, proxy.name) && !GROUP_TYPES.has(String(proxy.type).toLowerCase()) &&
                !proxy['dialer-proxy'] && !proxy.dialerProxy && !localServer(proxy.server)) eligible.add(proxy.name);
        }
    }
    // Duplicate names can refer to different endpoints after a subscription
    // refresh. Do not guess which one the kernel will resolve.
    return [...eligible].filter(name => counts.get(name) === 1).sort();
}

function resolve(settings, supplied) {
    return sanitize(settings, supplied === undefined ? candidates(settings) :
        typeof supplied === 'function' ? supplied(settings) : supplied);
}

function assertFixed(settings, name, names) {
    if (!permittedName(settings, name) || !sanitize(settings, names).includes(name)) {
        throw new Error('住宅前置必须选择当前启用订阅中的具体机场节点；不能使用自动组、本地入口或递归链路');
    }
    return name;
}

function assertFront(settings, name, names) {
    const target = typeof name === 'string' && name.trim() ? name.trim() : AUTO_FRONT;
    if (AUTO_GROUPS.includes(target)) return target;
    return assertFixed(settings, target, names);
}

function identityError(message) {
    const error = new Error(message);
    error.kind = 'identity';
    return error;
}

function configured(settings) {
    if (!settings.residential?.enabled) return { mode:'disabled' };
    const landing = (settings.customProxies || []).find(proxy => proxy.name === settings.residential.node);
    const frontNode = landing?.dialerProxy || landing?.['dialer-proxy'];
    if (frontNode === AUTO_FRONT) return { mode:'auto',frontNode,group:AUTO_FRONT };
    if (LEGACY_GROUPS.includes(frontNode)) return { mode:'legacy',frontNode,group:frontNode };
    if (!permittedName(settings, frontNode)) throw identityError('住宅固定前置配置缺失或包含非法入口，禁止自动换线');
    return { mode:'fixed',frontNode,group:PINNED_FRONT };
}

function verifyMembers(settings, all, route) {
    const group = all?.[PINNED_FRONT], leaf = all?.[route.frontNode];
    if (!group || !['select','selector'].includes(String(group.type).toLowerCase()) ||
        !Array.isArray(group.all) || group.all.length !== 2 ||
        !group.all.includes('REJECT') || !group.all.includes(route.frontNode) ||
        !['REJECT',route.frontNode].includes(group.now) ||
        !leaf || typeof leaf.type !== 'string' || GROUP_TYPES.has(leaf.type.toLowerCase()) ||
        leaf.now || leaf.all || leaf['dialer-proxy'] || leaf.dialerProxy) {
        throw identityError('住宅固定前置组缺失、包含其他成员或指定节点不是具体线路，保持断开');
    }
    return group;
}

function inspect(settings, all) {
    const route = configured(settings);
    if (route.mode !== 'fixed') return route;
    const group = verifyMembers(settings, all, route);
    if (group.now !== route.frontNode) throw identityError('住宅固定前置未生效或已改变，禁止自动换线');
    return route;
}

async function activate(settings, client) {
    const route = configured(settings);
    if (route.mode !== 'fixed') return { ...route,selected:false };
    const all = (await client.proxies()).proxies || {};
    const group = verifyMembers(settings, all, route);
    if (group.now === route.frontNode) return { ...inspect(settings,all),selected:false };
    await client.select(PINNED_FRONT, route.frontNode);
    return { ...inspect(settings,(await client.proxies()).proxies || {}),selected:true };
}

// A PUT of URLTest.now pins the current winner, even across config reloads.
// Only the three application-managed pools are automatic. Fixed routes use selectors.
async function releaseAutoPools(client, groups) {
    const all = groups || (await client.proxies()).proxies;
    for (const name of [...AUTO_GROUPS, ...SMART_POOLS]) {
        if (all[name]?.type !== 'URLTest' || !all[name].fixed) continue;
        await client.call('DELETE', '/proxies/' + name);
        if ((await client.proxy(name)).fixed) throw new Error(name + ' 未能恢复自动选路');
    }
}

function emptyRegionalPool(group) {
    return group?.type === 'URLTest' && Array.isArray(group.all) &&
        group.all.every(name => ['COMPATIBLE', 'REJECT', 'DIRECT'].includes(name));
}

async function recoverEmptyRegionalPool(settings, client, groups) {
    if (settings.residential?.enabled && settings.residential.scope !== 'ai') return false;
    const main = groups.PROJECT_PROXY, fallback = groups.PROJECT_AUTO;
    if (main?.now !== 'PROJECT_US_AUTO' || !main.all?.includes('PROJECT_AUTO') ||
        !emptyRegionalPool(groups.PROJECT_US_AUTO) || fallback?.type !== 'URLTest' ||
        !fallback.now || !fallback.all?.includes(fallback.now) || RESERVED.has(fallback.now) ||
        !groups[fallback.now]?.alive) return false;
    await client.select('PROJECT_PROXY','PROJECT_AUTO');
    return true;
}

module.exports = { emptyRegionalPool, recoverEmptyRegionalPool, releaseAutoPools, AUTO_FRONT, SMART_AUTO, SMART_POOLS, AUTO_GROUPS, LEGACY_GROUPS, PINNED_FRONT, candidates, resolve, assertFixed, assertFront, sanitize, inspect, activate };
