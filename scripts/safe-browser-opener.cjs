#!/usr/bin/env node
'use strict';
async function main(argv = process.argv.slice(2), deps = {}) {
    if (argv.length !== 1) throw new Error('请传入一个完整授权 URL；Windows 客户端忽略 BROWSER 时请使用 adp open-auth 或面板');
    const settings = (deps.loadSettings || require('../src/settings.cjs').loadSettings)();
    return (deps.openAuth || require('../src/clients.cjs').openAuth)(settings, argv[0]);
}
if (require.main === module) main().catch(() => { console.error('授权页面未打开，请检查出口保护状态，并使用 adp open-auth 或面板重试'); process.exitCode = 1; });
module.exports = { main };
