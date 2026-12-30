'use strict';
// 通过本机 Chromium 将同一份釉面 SVG 渲染为 PNG。
const fs = require('fs');
const path = require('path');
async function main() {
    const { chromium } = require(process.env.PW_DIR || 'playwright');
    const dir = path.resolve(__dirname, '../ui/brand');
    const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true });
    try {
        const page = await browser.newPage({ deviceScaleFactor: 1 });
        for (const [name, size, square] of [['favicon-16',16,false], ['favicon-32',32,false], ['apple-touch-icon',180,true], ['icon-192',192,false], ['icon-512',512,false], ['icon-maskable-512',512,true]]) {
            const svg = fs.readFileSync(path.join(dir, square ? 'icon-square.svg' : 'icon.svg'), 'utf8');
            await page.setViewportSize({ width: size, height: size });
            await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
            await page.screenshot({ path: path.join(dir, `${name}.png`), omitBackground: !square });
        }
    } finally { await browser.close(); }
    console.log('PNG 品牌资源已生成');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
