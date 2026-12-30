'use strict';
const fs = require('fs');
const { randomUUID } = require('crypto');
const { PATHS, loadSettings, saveSettings } = require('./settings.cjs');
const { build } = require('./config_builder.cjs');
const { validateForRecovery } = require('./validate.cjs');
const { controller, healthy } = require('./net.cjs');

const modeOf = settings => settings.routingMode || 'rule';
function check(settings, computer, request) {
    if (!['rule','global','direct'].includes(request.mode)) throw new Error('无效的分流模式');
    if (modeOf(settings) !== request.expected) throw new Error('分流模式已变化，请刷新后再试');
    if (settings.fullComputer || computer.active || computer.restoreAvailable || computer.busy)
        throw new Error('全机接管期间不能切换分流模式');
    if (settings.aiGuard?.enabled || settings.residential?.enabled)
        throw new Error('独立出口保护期间不能切换分流模式');
}

async function change(settings, request, deps) {
    const file = deps.file || PATHS.config;
    const client = deps.client || controller(settings);
    const read = deps.read || loadSettings;
    const save = deps.save || saveSettings;
    const online = () => (deps.healthy || healthy)(settings);
    check(settings, await deps.computer(), request);
    if (request.mode === modeOf(settings)) return {mode:request.mode, message:'当前已在此模式'};
    if (!await online()) throw new Error('服务未就绪，未更改分流');
    const original = fs.readFileSync(file);
    const stage = file + '.' + randomUUID() + '.yaml';
    const reload = () => client.call('PUT','/configs?force=true',{path:file},30000);
    const same = () => fs.readFileSync(file).equals(original);
    const current = await client.call('GET','/configs');
    if (current.tun?.enable || current.mode !== 'rule') throw new Error('运行配置与智能分流不匹配，未执行操作');
    if (request.mode === 'global') {
        const proxy = await client.proxy('PROJECT_PROXY');
        if (!proxy.now || ['DIRECT','REJECT','CLASH_VERGE_7897'].includes(proxy.now))
            throw new Error('请选择可用的代理节点后再切换');
    }
    try {
        await (deps.build || build)({settings:{...settings,routingMode:request.mode}, configPath:stage});
        const candidate = fs.readFileSync(stage);
        const validation = await (deps.validate || validateForRecovery)({configPath:stage});
        if (!validation.ok) throw new Error('新规则校验未通过，已保留原模式');
        check(read(), await deps.computer(), request);
        if (!same() || !candidate.equals(fs.readFileSync(stage))) throw new Error('配置已变化，请重新检查');
        fs.renameSync(stage,file);
        try {
            await reload();
            if (!await online()) throw new Error('代理核心没有响应');
            const applied = await client.call('GET','/configs');
            if (applied.tun?.enable || applied.mode !== 'rule') throw new Error('远控保护规则未确认');
            save({routingMode:request.mode});
            return {mode:request.mode,message:'分流模式已更新'};
        } catch (failure) {
            if (!candidate.equals(fs.readFileSync(file))) throw new Error('其他程序已修改配置，未覆盖，请检查线路');
            fs.writeFileSync(stage,original);
            fs.renameSync(stage,file);
            try {
                await reload();
                if (!await online()) throw new Error('offline');
            } catch { throw new Error('模式切换失败，原配置文件已还原，运行状态待确认'); }
            throw new Error('模式切换失败，已恢复原配置');
        }
    } finally { fs.rmSync(stage,{force:true}); }
}

async function dnsCheck(lookup = require('dns').promises.lookup, timeout = 4000) {
    let timer;
    try {
        const answer = await Promise.race([lookup('www.microsoft.com'), new Promise(resolve => {
            timer = setTimeout(() => resolve(null), timeout);
        })]);
        return {ok:Boolean(answer?.address), at:new Date().toISOString()};
    } catch { return {ok:false,at:new Date().toISOString()}; }
    finally { clearTimeout(timer); }
}
module.exports = { change, modeOf, dnsCheck };
