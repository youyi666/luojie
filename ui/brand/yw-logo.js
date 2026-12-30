/* Youyi Works 玻璃图标组件。由 _shared/brand/build.cjs 生成，不要手改；改图形去 glyphs.cjs，改样式去 lib/yw-logo.template.js。
 *
 * 用法：<script src="yw-logo.js"></script>（放在 <head>，不加 defer，图标出现时就已经是成品），然后
 *   <yw-logo name="qinjie"></yw-logo>                 毛玻璃底，透出背后的颜色（默认，用在深色底上）
 *   <yw-logo name="qinjie" tone="light"></yw-logo>    浅色底：大形换成墨色、焦点换成深一号的产品色
 *   <yw-logo name="qinjie" variant="glaze"></yw-logo> 釉面实色（不透明），放在照片、视频这类不可控的画面上
 * 祖先元素写 data-logo-tone="light" 时，里面所有图标都按浅色底处理。
 * 尺寸用 CSS 的 width/height（默认 44px），圆角固定是边长的 25%。旁边有文字名称时加 aria-hidden="true"。
 *
 * 程序调用（画布、分享图、下载）：
 *   YwLogo.names                         所有可用的名字
 *   YwLogo.label('qinjie')               中文名
 *   YwLogo.svg('qinjie')                 独立 SVG 字符串，釉面实色（不透明，适合导出）
 *   YwLogo.svg('qinjie', { variant: 'mark', tone: 'light', size: 96 })   只要图形；tone 按底色选 dark / light
 * 使用规范见 _shared/brand/GUIDELINES.md。
 */
(() => {
  if (customElements.get('yw-logo')) return;
  const GLYPHS = {"luojie":{"label":"络阶 · 汇流","k":["M11 12H17L24 19H18z","M11 36H17L24 29H18z"],"a":["M29 19L34 24L29 29L24 24z"],"c":"#f2b6cf","d":"#d886a8"},"bridge":{"label":"桥接 · 两端相连","k":["M11 15H18V33H11z","M30 15H37V33H30z"],"a":["M21 21H27V27H21z"],"c":"#f2b6cf","d":"#d886a8"},"gate":{"label":"门户 · 独立出口","k":["M12 12H26V36H12z"],"a":["M29 19L37 24L29 29z"],"c":"#f2b6cf","d":"#d886a8"},"orbit":{"label":"环流 · 分流环绕","k":["M12 13H26V20H19V35H12z"],"a":["M29 24H36V35H24V28H29z"],"c":"#f2b6cf","d":"#d886a8"}};
  const INK = {"ink":"#2b2720","glyphInk":"#2a251c","glyphHi":"#fffdf8"}; // brand.json 的 colors：ink 浅色底墨色、glyphInk / glyphHi 釉面上的大形 / 焦点
  const CSS = `
yw-logo{--yw-ink:#fff;--yw-hi:var(--yw-c);display:inline-block;flex:none;width:44px;height:44px;border-radius:25%;vertical-align:middle;position:relative;isolation:isolate;
 background:rgb(40 37 32/.72);
 background:linear-gradient(150deg,rgb(255 255 255/.30),rgb(255 255 255/.07) 55%,rgb(255 255 255/.04)),color-mix(in srgb,var(--yw-c) 26%,rgb(22 20 16/.34));
 -webkit-backdrop-filter:blur(20px) saturate(1.6);backdrop-filter:blur(20px) saturate(1.6);
 box-shadow:inset 0 1px 0 rgb(255 255 255/.55),inset 0 0 0 1px rgb(255 255 255/.16),0 6px 16px -8px rgb(0 0 0/.45)}
yw-logo>svg{display:block;width:100%;height:100%;overflow:visible;filter:drop-shadow(0 1px 1.5px rgb(0 0 0/.35))}
yw-logo .yw-k{fill:var(--yw-ink);stroke:var(--yw-ink)}yw-logo .yw-a{fill:var(--yw-hi);stroke:var(--yw-hi)}
yw-logo[tone=light],[data-logo-tone=light] yw-logo:not([tone=dark]){--yw-ink:${INK.ink};--yw-hi:var(--yw-d);
 background:rgb(255 255 255/.8);
 background:linear-gradient(150deg,rgb(255 255 255/.85),rgb(255 255 255/.55)),color-mix(in srgb,var(--yw-c) 30%,rgb(255 255 255/.5));
 box-shadow:inset 0 1px 0 #fff,inset 0 0 0 1px rgb(0 0 0/.06),0 6px 16px -8px rgb(60 40 20/.35)}
yw-logo[tone=light]>svg,[data-logo-tone=light] yw-logo:not([tone=dark])>svg{filter:none}
yw-logo[variant=glaze],[data-logo-tone] yw-logo[variant=glaze]{--yw-ink:${INK.glyphInk};--yw-hi:${INK.glyphHi};-webkit-backdrop-filter:none;backdrop-filter:none;
 background:linear-gradient(135deg,var(--yw-c),var(--yw-d));box-shadow:inset 0 1px 0 rgb(255 255 255/.55),0 6px 16px -8px rgb(0 0 0/.45)}
yw-logo[variant=glaze]>svg,[data-logo-tone] yw-logo[variant=glaze]>svg{filter:none}`;
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const paths = (list, cls) => (list || []).map((d) => `<path class="${cls}" d="${d}"/>`).join('');
  class YwLogo extends HTMLElement {
    static get observedAttributes() { return ['name']; }
    connectedCallback() { this.paint(); }
    attributeChangedCallback() { if (this.isConnected) this.paint(); }
    paint() {
      const g = GLYPHS[this.getAttribute('name')];
      if (!g) { this.innerHTML = ''; return; }
      this.style.setProperty('--yw-c', g.c);
      this.style.setProperty('--yw-d', g.d);
      if (this.getAttribute('aria-hidden') !== 'true') {
        this.setAttribute('role', 'img');
        if (!this.hasAttribute('aria-label')) this.setAttribute('aria-label', g.label);
      }
      this.innerHTML = '<svg viewBox="0 0 48 48" aria-hidden="true" stroke-width="1.2" stroke-linejoin="round">'
        + paths(g.k, 'yw-k') + paths(g.a, 'yw-a') + '</svg>';
    }
  }
  customElements.define('yw-logo', YwLogo);

  let uid = 0;
  window.YwLogo = {
    names: Object.keys(GLYPHS),
    label: (name) => (GLYPHS[name] || {}).label || '',
    // variant：'glaze' 釉面实色（默认）| 'mark' 只有图形；tone：'dark' 深色底（默认）| 'light' 浅色底，只对 mark 生效
    svg(name, { variant = 'glaze', tone = 'dark', size = 48 } = {}) {
      const g = GLYPHS[name];
      if (!g) return '';
      const glaze = variant === 'glaze', light = tone === 'light';
      const ink = glaze ? INK.glyphInk : light ? INK.ink : '#fff';
      const hi = glaze ? INK.glyphHi : light ? g.d : g.c;
      const id = 'yw-glaze-' + (++uid);
      const bg = glaze ? `<defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${g.c}"/><stop offset="1" stop-color="${g.d}"/></linearGradient></defs><rect width="48" height="48" rx="12" fill="url(#${id})"/>` : '';
      const P = (list, c) => (list || []).map((d) => `<path d="${d}" fill="${c}" stroke="${c}"/>`).join('');
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48">${bg}<g stroke-width="1.2" stroke-linejoin="round">${P(g.k, ink)}${P(g.a, hi)}</g></svg>`;
    },
  };
})();
