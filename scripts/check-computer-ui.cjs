'use strict';
const path = require('path'), fs = require('fs'), assert = require('node:assert/strict');
const { PATHS, loadSettings } = require('../src/settings.cjs');
async function main() {
    const { chromium } = require(process.env.PW_DIR || 'playwright');
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const errors = [], output = path.join(PATHS.data, 'ui-preview'); fs.mkdirSync(output, { recursive: true });
    try {
        for (const [name, width, height] of [['desktop',1440,1000], ['mobile',390,844]]) {
            const page = await browser.newPage({ viewport: { width, height } });
            page.on('pageerror', error => errors.push(error.message));
            await page.goto(await require('../src/panel-auth.cjs').panelUrl(loadSettings().uiPort));
            await page.waitForFunction(() => typeof integrationState !== 'undefined' && integrationState?.computer);
            await page.waitForFunction(() => !state.checking);
            assert.equal(await page.locator('.client-launch-card > details').evaluate(e => e.open), false);
            assert.match(await page.locator('#btnMasterSystemProxyToggle').innerText(), /一键.*全机代理|一键关闭并恢复原设置/);
            assert.equal(await page.locator('#btnNavSystemProxy').evaluate(e => e.tagName), 'SPAN');
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name + ' horizontal overflow');
            await page.evaluate(() => { document.querySelectorAll('#residentialExitState,#residentialSummary').forEach(e => { e.textContent = e.textContent.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,'已配置的独立 IP'); }); window.scrollTo(0,0); });
            await page.screenshot({ path: path.join(output, `computer-${name}.png`), fullPage: true });
            console.log(name, 'PASS', await page.locator('#btnMasterSystemProxyToggle').innerText());
            await page.close();
        }
        assert.deepEqual(errors, []);
    } finally { await browser.close(); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
