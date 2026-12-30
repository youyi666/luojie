'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PATHS, atomicWrite } = require('./settings.cjs');
const random = () => crypto.randomBytes(32).toString('hex');
const file = port => path.join(PATHS.state, 'panel-' + Number(port) + '.key');
const keyError = '无法读取面板登录密钥，请检查 data\\state 目录权限和 data\\logs\\daemon.log。';
function directoryId() {
  return [PATHS.data, PATHS.state].map(dir => {
    const stat = fs.lstatSync(dir, { bigint:true });
    if (!stat.isDirectory()) throw new Error(keyError);
    return stat.dev + '/' + stat.ino;
  }).join(':');
}
function readKey(port) {
  const name = file(port);
  const stat = fs.lstatSync(name, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(keyError);
  return stat.size === 64 ? fs.readFileSync(name,'utf8') : null;
}
function header(port) {
  try {
    directoryId();
    const token = readKey(port);
    if (token && /^[a-f0-9]{64}$/.test(token)) return {'X-ADP-Token':token};
  } catch { /* Report a local setup error without disclosing file contents. */ }
  throw new Error(keyError);
}

function create(now = Date.now) {
  const secret = random();
  let publishedDir;
  const tickets = new Map(), sessions = new Map();
  function issue(store, ttl) {
    for (const [k,exp] of store) if (exp <= now()) store.delete(k);
    if (store.size >= 64) store.delete(store.keys().next().value);
    const value = random();
    store.set(value, now() + ttl);
    return value;
  }
  function native(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) &&
      crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(value));
  }
  return {
    publish(port) {
      const dir = directoryId();
      require('./private-data.cjs').restrict(PATHS.state);
      readKey(port); // Refuse links and non-regular files before replacing an old key.
      atomicWrite(file(port), secret);
      publishedDir = dir;
    },
    ensurePublished(port) {
      // Only a fully initialized listener may restore its own in-memory key.
      // Never publish into a replaced directory or rotate live sessions.
      if (directoryId() !== publishedDir) throw new Error(keyError);
      if (!native(readKey(port))) atomicWrite(file(port), secret);
    },
    native, valid: value => native(value) || sessions.get(value) > now(),
    ticket: () => issue(tickets, 45000),
    exchange(value) {
      const expires = tickets.get(value);
      tickets.delete(value);
      return expires > now() ? issue(sessions, 12 * 3600000) : null;
    }
  };
}
async function panelUrl(port) {
  const base = 'http://127.0.0.1:' + Number(port) + '/';
  let credentials;
  try { credentials = header(port); }
  catch {
    // The file may have disappeared after the launcher's initial inspection.
    const live = await require('./daemon.cjs').inspect({uiPort:port});
    if (live.state !== 'current') throw new Error(live.message || keyError);
    credentials = header(port);
  }
  const response = await fetch(base + 'api/pair', { method:'POST', redirect:'error',
    headers:{...credentials, 'X-ADP':'1','Content-Type':'application/json'}, body:'{}',
    signal: AbortSignal.timeout(5000) });
  const result = await response.json();
  if (!result.ok || !/^[a-f0-9]{64}$/.test(result.data?.ticket)) throw new Error('无法验证面板身份');
  return base + '#pair=' + result.data.ticket;
}
function sameOrigin(req) {
  const {origin,host} = req.headers;
  return (!origin || origin === 'http://' + host) &&
    (!req.headers['sec-fetch-site'] || ['same-origin','none'].includes(req.headers['sec-fetch-site']));
}
function checkInput(url, body, elevated) {
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      ['__proto__','prototype','constructor'].some(k=>Object.hasOwn(body,k))) throw new Error('参数格式无效');
  if (elevated !== false && /^\/api\/(inject\/(terminal|codex-desktop)|access\/(antigravity|browser|open-auth|claude-check|codex-check))$/.test(url))
    throw new Error('请从普通权限面板启动外部程序');
  if (url === '/api/computer/start' && elevated !== true) throw new Error('全机接管需要单独通过管理员授权');
  if (/^\/api\/guard\/(register|remove)$/.test(url) && (!Number.isSafeInteger(body.pid) || body.pid < 1))
    throw new Error('进程编号无效');
  if (['/api/access/startup','/api/subs/set-active','/api/subs/toggle'].includes(url) && typeof body.enabled !== 'boolean')
    throw new Error('开关参数无效');
  if (url === '/api/inject/terminal' && (body.cwd || (body.tool && !require('./settings.cjs').loadTools().some(t=>t.id===body.tool))))
    throw new Error('只允许在默认工作目录启动已登记的工具');
  if (body.name != null && (typeof body.name !== 'string' || /[\u0000-\u001f]/.test(body.name) || body.name.length > 512))
    throw new Error('名称无效');
}
module.exports = { create, header, panelUrl, sameOrigin, checkInput };
