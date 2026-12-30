'use strict';
const fs = require('fs');
const path = require('path');
const { candidates, selected } = require('../brand/glyphs.cjs');
const root = path.resolve(__dirname, '..');
const dest = path.join(root, 'ui', 'brand');
const check = process.argv.includes('--check');
const ink = { ink: '#2b2720', glyphInk: '#2a251c', glyphHi: '#fffdf8' };
const glyphs = Object.fromEntries(Object.entries(candidates).map(([id, g]) => [id, { ...g, c: '#f2b6cf', d: '#d886a8' }]));
const template = fs.readFileSync(path.join(root, 'brand/lib/yw-logo.template.js'), 'utf8');
const component = template.replace('/*GLYPHS*/', JSON.stringify(glyphs)).replace('/*INK*/', JSON.stringify(ink));
const g = glyphs[selected];
function svg(square = false) {
    const paths = (list, color) => list.map(d => `<path d="${d}" fill="${color}" stroke="${color}"/>`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192" viewBox="0 0 48 48"><defs><linearGradient id="glaze" x2="1" y2="1"><stop stop-color="${g.c}"/><stop offset="1" stop-color="${g.d}"/></linearGradient></defs><rect width="48" height="48" rx="${square ? 0 : 12}" fill="url(#glaze)"/><g stroke-width="1.2" stroke-linejoin="round">${paths(g.k, ink.glyphInk)}${paths(g.a, ink.glyphHi)}</g></svg>\n`;
}
const preview = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>络阶 Logo 方案</title><link rel="stylesheet" href="../shared/theme.css"><script src="yw-logo.js"></script><style>body{margin:32px;font-family:var(--font-sans)}section{padding:24px;margin:16px 0;border-radius:12px;display:flex;gap:32px;flex-wrap:wrap}.item{display:grid;gap:12px}.sizes{display:flex;gap:12px;align-items:center}small{color:inherit}</style><h1>络阶 · AI Dev Proxy</h1><p>采用「汇流」：两条数据路径汇入独立出口。下列四案在六种背景比较；同一形体同时用于玻璃与釉面。</p>${['#1b1a17','#322637','#000','#73545b','#f6f1e8','#fff'].map((bg,i) => `<section style="background:${bg};color:${i>3?'#2b2720':'#eeeede'}" data-logo-tone="${i>3?'light':'dark'}">${Object.entries(candidates).map(([id,v]) => `<div class="item"><strong>${v.label}${id===selected?' · 采用':''}</strong><div class="sizes">${[16,32,44,96].map(size=>`<yw-logo name="${id}" style="width:${size}px;height:${size}px"></yw-logo>`).join('')}</div><yw-logo name="${id}" variant="glaze"></yw-logo></div>`).join('')}</section>`).join('')}</html>`;
const outputs = { 'yw-logo.js': component, 'icon.svg': svg(), 'icon-square.svg': svg(true), 'preview.html': preview };
let stale = false;
for (const [name, text] of Object.entries(outputs)) {
    const file = path.join(dest, name);
    if (check) {
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) { console.error(`品牌资源过期：${name}`); stale = true; }
    } else { fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(file, text); }
}
if (stale) process.exitCode = 1;
else console.log(check ? '品牌资源检查通过' : '品牌资源已生成');
