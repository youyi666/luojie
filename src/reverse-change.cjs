'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { PATHS, writeJson, atomicWrite } = require('./settings.cjs');

// No absolute paths from the journal are ever used. Restore is repeatable
// if interrupted at any rename, including a partially written provider set.
function create(paths = PATHS) {
  const marker = path.join(paths.state, 'pending-change.json');
  const fixed = { settings: paths.settings, subscriptions: paths.subscriptions, config: paths.config,
    observed: path.join(paths.state, 'observed-domains.txt') };
  const provider = /^[a-z0-9_-]+\.yaml$/i;
  function files() {
    const result = new Map(Object.entries(fixed));
    if (fs.existsSync(paths.providers)) for (const name of fs.readdirSync(paths.providers)) {
      if (provider.test(name)) result.set(name, path.join(paths.providers, name));
    }
    return result;
  }
  function recover() {
    if (!fs.existsSync(marker)) return false;
    const record = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (record.version !== 1 || !Object.keys(fixed).every(k => Object.hasOwn(record.saved, k)))
      throw new Error('配置备份不完整，已暂停写入');
    const dest = files();
    for (const name of Object.keys(record.saved)) {
      if (provider.test(name)) dest.set(name, path.join(paths.providers, name));
      else if (!Object.hasOwn(fixed, name)) throw new Error('备份文件名无效');
    }
    for (const [name, file] of dest) {
      const value = record.saved[name];
      if (value == null) fs.rmSync(file, {force:true});
      else atomicWrite(file, Buffer.from(value,'base64'));
    }
    fs.unlinkSync(marker);
    return true;
  }
  async function run(task, rollback = async () => {}) {
    if (fs.existsSync(marker)) throw new Error('上一次配置还原尚未完成');
    const saved = Object.create(null);
    for (const [name,file] of files()) {
      saved[name] = fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : null;
    }
    writeJson(marker, { version:1, saved });
    try {
      const result = await task();
      if (result?.error || result?.active === false || result?.ok === false)
        throw new Error(result.error || '新配置未通过验证，已取消更改');
      fs.unlinkSync(marker);
      return result;
    } catch (error) {
      recover();
      await rollback();
      throw error;
    }
  }
  return { recover, run };
}

// Acquire before the first await. Health checks can run concurrently, but
// neither a second client nor an in-flight recovery may interleave writes.
function gate() {
  let busy = false;
  return { busy: () => busy, async run(task) {
    if (busy) throw new Error('其他网络操作尚未完成，请稍后再试');
    busy = true;
    try { return await task(); } finally { busy = false; }
  } };
}

async function recoverManaged({ windows, apps, computer, settings, failed = false }) {
  const comp = await computer.status();
  if (comp.busy) return;
  if (['starting','recovery'].includes(comp.phase)) return computer.stop();
  if (comp.restoreAvailable || settings.fullComputer) return;
  const state = await apps.status(settings);
  if (state.pending || (failed && state.managed)) return apps.restore();
  if (state.restoreAvailable) return;
  return windows.recoverSystem(failed);
}

module.exports = { create, gate, recoverManaged };
