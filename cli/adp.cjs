#!/usr/bin/env node
'use strict';
/**
 * @desc ai-dev-proxy 命令行：订阅管理、启动隔离 mihomo、选节点、给 AI 工具注入代理
 * @usage node cli/adp.cjs ready | adp sub import-verge | adp run --tool=claude -- claude
 * @keywords 代理 mihomo 订阅 codex claude 注入 环境变量
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS, loadSettings, saveSettings, readJson } = require('../src/settings.cjs');
const { tcpOpen, healthy } = require('../src/net.cjs');

const HELP = `ai-dev-proxy (adp) —— 给应用使用的项目级代理，默认不改系统代理

常用：
  adp ready [--match=DIRECT]     一键就绪：生成配置→校验→启动→选节点→冒烟测试
  adp ui                         打开界面（后台守护进程 + 看门狗）
  adp run [--tool=claude] -- <命令...>   只给这一个命令注入代理，例如 adp run -- codex
  adp terminal [--tool=openai]   开一个已注入代理的 PowerShell 窗口
  adp browser [--browser=edge|chrome] [https://网站]   自动准备网络并打开独立代理浏览器
  adp browser --fresh            新建并切换沙盒；--reset-profile 关闭沙盒后重置当前配置
  adp open-auth "<完整HTTPS授权URL>"   保留全部参数送入受保护浏览器（Windows start 的手动替代）
  adp claude-check               只读检查保护、注入、OAuth 配置及本次固定路由，不读凭据
  adp vscode                     打开固定使用新代理的独立 VS Code 测试窗口
  adp desktop                    退出桌面应用后，临时桥接新代理启动（随后还原用户设置）
  adp codex-check                发送最小请求，验证 Codex 回复与本次进程代理证据
  adp migration                 只读检查旧 17997 链路依赖与迁移顺序
  adp recovery arm [--seconds=120]  登记独立离线救援计时，未就绪前禁止关闭旧代理
  adp recovery status            查看限时测试救援状态
  adp rescue                     本机恢复旧诊断通道（不需要面板或联网）
  adp startup on|off             设置/关闭下次登录常驻启动
  adp system-proxy apply|restore  接入/还原 Windows 系统代理（先备份）
  adp run [--no-start] [--stop-on-exit] -- <命令>   自动准备网络；按需安全回收

订阅：
  adp sub list
  adp sub add <url> [--name=名字]
  adp sub add-file <路径> [--name=名字]
  adp sub scan-verge | import-verge [--uid=a,b]
  adp sub refresh <id|all> | enable <id> | disable <id> | rm <id>

内核与节点：
  adp setup [--core=<mihomo.exe>]   从 Clash Verge 复制内核和 geo 数据
  adp build [--match=DIRECT] | validate | start | stop [--force] | status
  adp nodes [--group=PROJECT_PROXY]   列节点和延迟
  adp select <组> <节点>  |  adp auto-select  |  adp test

注入：
  adp env [--shell=powershell|cmd|bash] [--tool=]   打印注入片段（复制到终端执行）
  adp user-env apply|restore     写入/还原 User 级环境变量（会先备份）
  adp git-proxy apply|restore    设置/还原 git 全局代理
  adp codex-desktop [--workspace=目录]   带代理启动 Codex Desktop（临时 User 环境桥接，启动后立即还原）
  adp logs [--watchdog]  |  adp daemon（前台跑守护进程，调试用）
`;

function parseArgs(argv) {
    const dash = argv.indexOf('--');
    const head = dash >= 0 ? argv.slice(0, dash) : argv;
    const rest = dash >= 0 ? argv.slice(dash + 1) : [];
    const flags = {};
    const pos = [];
    for (const a of head) {
        const m = a.match(/^--([^=]+)(?:=(.*))?$/);
        if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
        else pos.push(a);
    }
    return { pos, flags, rest };
}

const print = v => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const lib = name => require(`../src/${name}.cjs`);

async function proxyPortIfAlive(settings) {
    return (await healthy(settings)) ? Number(settings.mixedPort) : undefined;
}

function printSubs(items) {
    if (!items.length) return print('（还没有订阅。adp sub import-verge 或 adp sub add <url>）');
    for (const s of items) {
        print(`${s.enabled ? '●' : '○'} ${s.id}  ${s.name}  [${s.kind}]  ${s.count != null ? `${s.count} 个节点` : ''}  ${s.url || s.file || ''}  ${s.updatedAt || ''}`);
    }
}

async function cmdSub(settings, pos, flags) {
    const subs = lib('subscriptions');
    const [action, arg] = pos;
    if (action === 'disable' || action === 'rm') lib('line-policy').assertSubscriptionFree(settings, arg);
    switch (action) {
        case undefined:
        case 'list': return printSubs(subs.list().map(subs.publicView));
        case 'add': {
            if (!arg) throw new Error('用法：adp sub add <url>');
            const item = await subs.addUrl(arg, { name: flags.name, proxyPort: await proxyPortIfAlive(settings) });
            return printSubs([subs.publicView(item)]);
        }
        case 'add-file': {
            if (!arg) throw new Error('用法：adp sub add-file <路径>');
            return printSubs([subs.publicView(subs.addFile(path.resolve(arg), { name: flags.name }))]);
        }
        case 'scan-verge': {
            const found = subs.scanVerge();
            if (!found.length) return print('没找到 Clash Verge 的订阅（数据目录不存在或 profiles.yaml 为空）');
            for (const p of found) print(`${p.current ? '★' : ' '} ${p.uid}  ${p.name}  [${p.type}]  ${p.count} 个节点  ${p.url ? subs.maskUrl(p.url) : ''}`);
            return;
        }
        case 'import-verge': {
            const uids = flags.uid ? String(flags.uid).split(',') : undefined;
            return printSubs(subs.importVerge({ uids }).map(subs.publicView));
        }
        case 'refresh': {
            const ids = arg === 'all' || !arg ? subs.list().filter(s => s.enabled && s.kind === 'url').map(s => s.id) : [arg];
            const port = await proxyPortIfAlive(settings);
            for (const id of ids) {
                try { printSubs([subs.publicView(await subs.refresh(id, { proxyPort: port }))]); }
                catch (error) { print(`✗ ${id} 刷新失败：${error.message}`); }
            }
            return print('提示：刷新后 adp build 并重启（或在界面里「应用」）才会用上新节点');
        }
        case 'enable': return printSubs([subs.publicView(subs.setEnabled(arg, true))]);
        case 'disable': return printSubs([subs.publicView(subs.setEnabled(arg, false))]);
        case 'rm': subs.remove(arg); return print(`已删除 ${arg}`);
        default: throw new Error(`未知的 sub 子命令：${action}`);
    }
}

async function cmdNodes(settings, flags) {
    const { groups, nodes } = await lib('nodes').groups(settings);
    const want = flags.group;
    for (const g of groups) {
        if (want && g.name !== want) continue;
        print(`${g.name} [${g.type}] → ${g.now}${g.tool ? `   (${g.tool.label})` : ''}`);
    }
    if (!want) {
        print('');
        for (const n of nodes) print(`  ${n.delay ? String(n.delay).padStart(5) + 'ms' : '     - '}  ${n.multiplier ? `x${n.multiplier} ` : ''}${n.name}`);
    }
}

/** 守护进程以 detached + 隐藏窗口方式拉起：关掉命令行窗口不影响它；已在跑就复用（幂等）。 */
async function ensureDaemon(settings) {
    return lib('daemon').ensure(settings);
}

function openAppWindow(url) {
    const edge = [
        path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ].find(p => fs.existsSync(p));
    const child = edge
        ? spawn(edge, [`--app=${url}`, '--window-size=1280,860'], { detached: true, stdio: 'ignore' })
        : spawn('cmd.exe', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
}

async function main(argv) {
    const { pos, flags, rest } = parseArgs(argv);
    const cmd = pos.shift();
    if (!cmd || cmd === 'help' || flags.help) return print(HELP);
    const settings = loadSettings({ readOnly: cmd === 'claude-check' || cmd === 'migration' });
    const match = flags.match ? String(flags.match).toUpperCase() : undefined;

    switch (cmd) {
        case 'recovery': {
            const recovery = lib('recovery').create();
            if (pos[0] === 'arm') {
                const result = await recovery.arm(settings, { seconds: flags.seconds ?? 120 });
                print(result);
                return print('离线救援已就绪；尚未修改任何代理设置、未停用旧代理。新代理连续失败或计时结束会恢复旧诊断通道。');
            }
            if (pos[0] === 'status') return print(recovery.status());
            throw new Error('用法：adp recovery arm [--seconds=120] | recovery status');
        }
        case 'rescue': return print(await lib('recovery').create().restore());
        case 'setup': return lib('ready').setup({ core: flags.core }).forEach(n => print(n));
        case 'sub': return cmdSub(settings, pos, flags);
        case 'build': {
            const b = await lib('config_builder').build({ settings, matchTarget: match });
            return print(`已生成 ${b.path}：${b.providers} 个订阅，${b.rules} 条规则，预解析 ${b.pinnedHosts} 个节点域名，MATCH→${b.match}`);
        }
        case 'validate': {
            const v = lib('validate').validate();
            v.errors.forEach(e => print(`✗ ${e}`));
            (v.warnings || []).forEach(w => print(`! ${w}`));
            if (!v.ok) process.exitCode = 1;
            return print(v.ok ? '✓ 配置校验通过' : '配置校验未通过');
        }
        case 'start': {
            if (!fs.existsSync(PATHS.config) || match) await lib('config_builder').build({ settings, matchTarget: match });
            const r = await lib('mihomo').start(settings);
            await lib('front-routes').activate(settings, lib('net').controller(settings));
            r.notes.forEach(n => print(`  ${n}`));
            return print(`✓ mihomo ${r.action}，PID ${r.pid}，代理 http://127.0.0.1:${settings.mixedPort}`);
        }
        case 'stop': {
            const r = await lib('mihomo').stop(settings, { force: Boolean(flags.force) });
            if (r.refused) { process.exitCode = 2; return print(`拒绝停止，下列东西还在用 ${settings.mixedPort}：\n  ${r.dependencies.join('\n  ')}\n确认无影响再加 --force`); }
            return print(`✓ 已停止${r.killed && r.killed.length ? `（PID ${r.killed.join(', ')}）` : ''}；看门狗不会再拉起，下次 adp start / ready 恢复`);
        }
        case 'status': {
            const st = await lib('mihomo').status(settings);
            const env = lib('inject').userEnvState();
            print(`mihomo   ${st.healthy ? '✓ 健康' : st.running ? '✗ 进程在但 controller 不应答' : '○ 未运行'}${st.pid ? `  PID ${st.pid}` : ''}  意图=${st.intent.intent || '-'}`);
            print(`代理     http://127.0.0.1:${st.mixedPort}${st.foreignListener ? `  ⚠ 端口被别的进程占用：${st.foreignListener}` : ''}`);
            print(`控制器   127.0.0.1:${st.controllerPort}    界面 http://127.0.0.1:${settings.uiPort}/ ${(await tcpOpen(Number(settings.uiPort))) ? '(运行中)' : '(未运行，adp ui)'}`);
            print(`User 级注入 ${env.applied ? `已写入（备份 ${env.backup}）` : '未写入'}`);
            return;
        }
        case 'nodes': return cmdNodes(settings, flags);
        case 'select': {
            const [group, name] = pos;
            if (!group || !name) throw new Error('用法：adp select <组> <节点>');
            await lib('nodes').select(settings, group, name);
            return print(`✓ ${group} → ${name}`);
        }
        case 'auto-select': {
            const r = await lib('nodes').autoSelect(settings, { log: print });
            return print(r.ok ? `✓ PROJECT_PROXY → ${r.selected}` : `! ${r.warning}`);
        }
        case 'test':
        case 'smoke': {
            const r = await lib('nodes').smoke(settings);
            for (const x of r.results) print(`${x.ok ? 'OK  ' : 'FAIL'} ${x.url} ${x.status || ''}${x.ms ? ` ${x.ms}ms` : ''}${x.error ? ` ${x.error}` : ''}`);
            const lat = await lib('nodes').toolLatency(settings).catch(() => []);
            for (const t of lat) print(`  ${t.label.padEnd(12)} ${t.group.padEnd(10)} → ${t.node || '?'}  ${t.ok ? `${t.delay}ms` : `✗ ${t.error || ''}`}`);
            return;
        }
        case 'ready': {
            const r = await lib('ready').ready(settings, { matchTarget: match, log: print });
            if (!r.ok) process.exitCode = 1;
            return print(r.ok ? `\n✓ 就绪。下一步：adp run -- codex   或   adp terminal   或   adp ui` : '\n✗ 没就绪，见上面的提示');
        }
        case 'run': {
            if (!rest.length) throw new Error('用法：adp run [--tool=claude] -- <命令> [参数...]');
            await lib('ai-guard').assertReady(settings);
            const result = await lib('access').runManaged(settings, rest[0], rest.slice(1), { tool: flags.tool, autoStart: !flags['no-start'], stopOnExit: Boolean(flags['stop-on-exit']) });
            process.exitCode = result.code;
            if (result.cleanup && !result.cleanup.stopped) print('代理仍有依赖或实例已变化，已保留当前网络。');
            return;
        }
        case 'browser':
            await lib('ai-guard').assertReady(settings);
            return print(await lib('access').launchBrowser(settings, { browser: flags.browser || 'auto', urls: pos.length ? pos : undefined, fresh: Boolean(flags.fresh), resetProfile: Boolean(flags['reset-profile']) }));
        case 'open-auth': {
            if (pos.length !== 1) throw new Error('用法：adp open-auth "<完整HTTPS授权URL>"');
            return print(await lib('clients').openAuth(settings, pos[0], { browser: flags.browser }));
        }
        case 'claude-check': {
            const report = await lib('clients').claudeCheck(settings);
            print(report); if (!report.verified) process.exitCode = 2; return;
        }
        case 'vscode':
            await lib('ai-guard').assertReady(settings);
            return print(await lib('clients').launchVSCode(settings));
        case 'desktop': await lib('ai-guard').assertReady(settings); return print(await lib('clients').launchDesktop(settings));
        case 'codex-check': {
            await lib('ai-guard').assertReady(settings);
            let job = await lib('access').startCodexCheck(settings);
            print('正在验证 Codex；会发送一条最小请求，可能计入账号用量。');
            while (job.state === 'running') { await new Promise(r => setTimeout(r,1000)); job = lib('access').codexCheck(job.id); }
            print(job); if (!job.verified) process.exitCode = 2; return;
        }
        case 'migration': return print(await lib('migration').audit(settings));
        case 'startup': {
            if (!['on','off'].includes(pos[0])) throw new Error('用法：adp startup on|off');
            return print(await lib('windows-integration').create().setStartup(pos[0] === 'on'));
        }
        case 'system-proxy': {
            const integration = lib('windows-integration').create();
            if (pos[0] === 'apply') return print(await integration.applySystem(settings));
            if (pos[0] === 'restore') return print(await integration.restoreSystem());
            throw new Error('用法：adp system-proxy apply|restore');
        }
        case 'resident': return lib('resident').start();
        case 'env': return print(lib('inject').snippet(settings, flags.shell || 'powershell', { tool: flags.tool }));
        case 'terminal': await lib('ai-guard').assertReady(settings); await lib('access').ensureNetwork(settings); return print(await lib('inject').openTerminal(settings, { tool: flags.tool, cwd: flags.cwd || process.cwd() }));
        case 'user-env': {
            const inject = lib('inject');
            if (pos[0] === 'apply') return print(inject.applyUserEnv(settings));
            if (pos[0] === 'restore') return print(inject.restoreUserEnv(flags.file));
            return print(inject.userEnvState());
        }
        case 'git-proxy': {
            const inject = lib('inject');
            if (pos[0] === 'apply') return print(inject.applyGitProxy(settings, { alive: await healthy(settings) }));
            if (pos[0] === 'restore') return print(inject.restoreGitProxy());
            throw new Error('用法：adp git-proxy apply|restore');
        }
        case 'codex-desktop': {
            await lib('ai-guard').assertReady(settings);
            await lib('access').ensureNetwork(settings);
            const r = await lib('inject').launchCodexDesktop(settings, { workspace: flags.workspace });
            return print(r);
        }
        case 'ui': {
            const d = await ensureDaemon(settings);
            const url = `http://127.0.0.1:${settings.uiPort}/`;
            if (!flags['no-open']) openAppWindow(await lib('panel-auth').panelUrl(settings.uiPort));
            return print(`✓ 界面 ${url}（守护进程 ${d.action}${d.pid ? `，PID ${d.pid}` : ''}）`);
        }
        case 'daemon': return lib('server').serve();
        case 'logs': return print(flags.watchdog ? lib('watchdog').tail(80) : lib('mihomo').logTail(120));
        case 'config': {
            // adp config set key=value（只允许已有键），adp config 查看
            if (pos[0] === 'set' && pos[1]) {
                const [k, ...v] = pos[1].split('=');
                const cur = loadSettings();
                if (k === 'clientEnv') {
                    let value; try { value = JSON.parse(v.join('=')); } catch { throw new Error('clientEnv 需要 JSON 对象'); }
                    saveSettings({ clientEnv: value }); return print('✓ 客户端环境已保存，下次启动生效');
                }
                if (!(k in cur)) throw new Error(`没有这个设置项：${k}`);
                const raw = v.join('=');
                const val = typeof cur[k] === 'number' ? Number(raw) : typeof cur[k] === 'boolean' ? raw === 'true' : raw;
                saveSettings({ [k]: val });
                return print(`✓ ${k}=${JSON.stringify(val)}`);
            }
            const view = { ...readJson(PATHS.settings, {}) };
            for (const key of ['secret','customProxies','aiGuard','residential']) if (view[key]) view[key] = '***';
            return print(view);
        }
        default: throw new Error(`未知命令：${cmd}（adp help 看用法）`);
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => { console.error(`✗ ${error.message}`); process.exitCode = 1; });
}

module.exports = { main, parseArgs };
