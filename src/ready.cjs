'use strict';
/**
 * 一键就绪：setup 检查 → 生成配置 → 校验 → 启动/复用 → 自动选节点（失败只警告）→ 冒烟测试（真正的把关）。
 * 冒烟不过就返回 ok=false，并给出两个自助方向（僵尸进程 / 订阅节点陈旧），不会假装成功。
 * 配置热加载后节点/DNS 可能尚未就绪，因此日常冒烟会做有限次重试，全部失败才判定未通过。
 */
const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirs } = require('./settings.cjs');
const { build } = require('./config_builder.cjs');
const { validateForRecovery } = require('./validate.cjs');
const mihomo = require('./mihomo.cjs');
const nodes = require('./nodes.cjs');

const SMOKE_RETRY = { attempts: 3, delaysMs: [1000, 2000], budgetMs: 15000 };

const VERGE_CORES = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Clash Verge', 'verge-mihomo.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Clash Verge Rev', 'verge-mihomo.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'clash-verge', 'verge-mihomo.exe'),
];

/** 首次初始化：从 Clash Verge 复制内核和 geo 数据（这些是 gitignore 的，迁移仓库时不会跟着走）。不碰正在运行的 Clash Verge。 */
function setup({ core } = {}) {
    ensureDirs();
    const notes = [];
    if (!fs.existsSync(PATHS.bin)) {
        const src = core || VERGE_CORES.find(p => fs.existsSync(p));
        if (!src) throw new Error(`没找到 mihomo 内核。把 mihomo.exe 放到 ${PATHS.bin}，或 adp setup --core=<路径>`);
        fs.mkdirSync(path.dirname(PATHS.bin), { recursive: true });
        require('./integrity.cjs').verify(src,'mihomo.exe');
        fs.copyFileSync(src, PATHS.bin,fs.constants.COPYFILE_EXCL);
        notes.push(`内核：${src} → ${PATHS.bin}`);
    } else {
        notes.push(`内核已存在：${PATHS.bin}`);
    }
    const copied = mihomo.copyGeoAssets();
    notes.push(copied.length ? `geo 数据：${copied.join(', ')}` : 'geo 数据已就绪');
    return notes;
}

function smokePassed(smoke) {
    const results = smoke?.results || [];
    const critical = results.filter(r => !/baidu/.test(r.url));
    const google = results.find(r => /google/.test(r.url));
    return critical.length > 0 && critical.filter(r => r.ok).length >= Math.ceil(critical.length / 2) && Boolean(google?.ok);
}

async function smokeUntilReady(settings, options = {}, deps = {}) {
    const run = deps.smoke || nodes.smoke;
    const wait = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const clock = deps.now || Date.now;
    const attempts = deps.attempts || SMOKE_RETRY.attempts;
    const delaysMs = deps.delaysMs || SMOKE_RETRY.delaysMs;
    const budgetMs = deps.budgetMs || SMOKE_RETRY.budgetMs;
    const begin = clock();
    let last = { ok: false, results: [] };
    let tried = 0;
    for (let i = 0; i < attempts; i++) {
        const remainingMs = budgetMs - (clock() - begin);
        if (remainingMs <= 0) break;
        last = await run(settings, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 12000, remainingMs) });
        tried = i + 1;
        if (clock() - begin > budgetMs) break;
        if (smokePassed(last)) return { ...last, ok: true, attempts: tried };
        const delay = delaysMs[i];
        if (i >= attempts - 1 || delay == null) break;
        if (clock() - begin + delay >= budgetMs) break;
        await wait(delay);
    }
    return { ...last, ok: false, attempts: tried };
}

async function ready(settings, { matchTarget, log = () => {}, skipSelect = false, onReload, smoke, sleep, now } = {}) {
    const steps = [];
    const step = (name, ok, detail) => { steps.push({ name, ok, detail }); log(`${ok ? '✓' : '✗'} ${name}${detail ? `：${detail}` : ''}`); };
    try {
        setup().forEach(n => log(`  ${n}`));
        const b = await build({ settings, matchTarget });
        step('生成配置', true, `${b.providers} 个订阅，${b.rules} 条规则，预解析 ${b.pinnedHosts} 个节点域名，MATCH→${b.match}`);
        const v = await validateForRecovery();
        if (!v.ok) { step('校验配置', false, v.errors.join('；')); return { ok: false, steps }; }
        step('校验配置', true, '静态检查 + mihomo -t 通过');
        const s = await mihomo.start(settings, { skipValidate: true });
        if (s.action === 'reused') {
            const c = require('./net.cjs').controller(settings);
            onReload?.();
            await c.call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
            await require('./front-routes.cjs').releaseAutoPools(c);
            // 热重载后 url-test 组可能暂时停在列表首个失效节点，立即触发一次快速测速选出可用节点
            const testUrl = encodeURIComponent('https://www.gstatic.com/generate_204');
            await Promise.allSettled([
                c.call('GET', `/group/PROJECT_US_AUTO/delay?timeout=5000&url=${testUrl}`, null, 7000),
                c.call('GET', `/group/PROJECT_AUTO/delay?timeout=5000&url=${testUrl}`, null, 7000),
            ]);
        }
        const fronts = require('./front-routes.cjs'), client = require('./net.cjs').controller(settings);
        if (s.action !== 'reused') await fronts.releaseAutoPools(client);
        if (s.action === 'reused') await fronts.recoverEmptyRegionalPool(settings, client, (await client.proxies()).proxies || {});
        await fronts.activate(settings, client);
        s.notes.forEach(n => log(`  ${n}`));
        step('启动 mihomo', true, `${s.action}，PID ${s.pid}，代理 http://127.0.0.1:${settings.mixedPort}`);
        if (!skipSelect && s.action !== 'reused') {
            const sel = await nodes.autoSelect(settings, { log: m => log(`  ${m}`) });
            step('选节点', true, sel.ok ? `PROJECT_PROXY → ${sel.selected}` : `警告：${sel.warning}`);
        }
        const split = settings.residential?.enabled && settings.residential.scope === 'ai';
        const result = await smokeUntilReady(settings, split ? { urls: ['https://www.google.com/generate_204', 'https://api.github.com/'] } : {}, { smoke, sleep, now });
        for (const r of result.results) log(`  ${r.ok ? 'OK ' : 'FAIL'} ${r.url} ${r.status || ''}${r.ms ? ` ${r.ms}ms` : ''}${r.error ? ` ${r.error}` : ''}`);
        const ok = result.ok;
        const retryNote = result.attempts > 1 ? `（第 ${result.attempts} 次检测${ok ? '通过' : '仍失败'}）` : '';
        step('冒烟测试', ok, ok ? `${result.results.filter(r => r.ok).length}/${result.results.length} 可达${split ? '；日常网页已检查，AI 保护需单独确认出口' : ''}${retryNote}` : `代理链路不通：请查看服务状态和订阅更新结果后重试${retryNote}`);
        return { ok, steps, smoke: result };
    } catch (error) {
        step('出错', false, error.message);
        return { ok: false, steps };
    }
}

module.exports = { setup, ready, smokePassed, smokeUntilReady, SMOKE_RETRY };
