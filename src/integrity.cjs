'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {PATHS} = require('./settings.cjs');
// Shipped baselines. Never learn a hash from an installed executable.
const pins = Object.freeze({
  'mihomo.exe':'6f63c759f4841a193c4ad7478fc6d0eb495d7a4c8aa4b25139af973546b696a8',
  'Country.mmdb':'c15419857854fac49f42fa4ef9687e5db83930ab4d9d0ec023136edc6e86cb62',
  'geoip.dat':'2d4f9bd36a2743e55d7c574f07513444ab706f56cc994e9f37d27be4f731387a',
  'geosite.dat':'0f1f6dc3878f80ce3587c4cf3206531b79d2baa68873b555c8dce32948f430a2'
});
const stable35 = 'c9fd94ddd922bbf0151d046f3b3db4f4be02da9f8bfc32cf288acde0cd507f27';
function hash(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error('SHA-256 校验只接受普通文件');
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function verify(file,name=path.basename(file)) {
  const digest = hash(file);
  if (name==='mihomo.exe' && (digest===stable35 ||
      digest!==pins[name] && require('./core-trust.cjs').approved(digest))) return;
  if (!Object.hasOwn(pins,name) || digest!==pins[name])
    throw new Error('文件未通过 SHA-256 校验，请重新核对安装包 '+name);
}
function verifyRuntime(bin=PATHS.bin) {
  verify(bin,'mihomo.exe');
  for (const name of Object.keys(pins).slice(1)) verify(path.join(PATHS.runtime,name),name);
  if (fs.existsSync(path.join(PATHS.runtime,'geoip.metadb'))) throw new Error('未批准的 GeoIP 文件');
}
module.exports={verify,verifyRuntime,pins,hash,stable35};
