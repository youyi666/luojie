'use strict';
// Youyi Works 几何叠片规则：48 网格、实心大形、单焦点、1.2 同色描边。
// 络阶：两条分离的数据路径汇入右侧出口。
const candidates = {
    luojie: { label: '络阶 · 汇流', k: ['M11 12H17L24 19H18z', 'M11 36H17L24 29H18z'], a: ['M29 19L34 24L29 29L24 24z'] },
    bridge: { label: '桥接 · 两端相连', k: ['M11 15H18V33H11z', 'M30 15H37V33H30z'], a: ['M21 21H27V27H21z'] },
    gate: { label: '门户 · 独立出口', k: ['M12 12H26V36H12z'], a: ['M29 19L37 24L29 29z'] },
    orbit: { label: '环流 · 分流环绕', k: ['M12 13H26V20H19V35H12z'], a: ['M29 24H36V35H24V28H29z'] },
};
module.exports = { candidates, selected: 'luojie' };
