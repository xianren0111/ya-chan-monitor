(async () => {
  const out = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const px = (el, p) => (el ? getComputedStyle(el)[p] : '');
  try {
    out.push(`html-theme=${document.documentElement.dataset.theme} density=${document.documentElement.dataset.density} zoom=${document.body.style.zoom}`);
    out.push(`body-bg=${px(document.body, 'backgroundColor')} body-font=${px(document.body, 'fontSize')}`);
    const it = document.querySelector('#feed .item');
    const t = document.querySelector('#feed .ititle');
    out.push(`card-bg=${px(it, 'backgroundColor')} card-color=${px(t, 'color')} card-title-font=${px(t, 'fontSize')}`);
    const tag = document.querySelector('#feed .tag');
    out.push(`tag=${px(tag, 'backgroundColor')}/${px(tag, 'color')} contrastRatio=${contrast(px(tag, 'color'), px(tag, 'backgroundColor')).toFixed(2)}`);
    out.push(`text-color-contrast=${contrast(px(t, 'color'), px(it, 'backgroundColor')).toFixed(2)}`);
    // switch to dark and re-measure
    document.getElementById('btnTheme').click();
    await sleep(700);
    out.push(`after-toggle=${document.documentElement.dataset.theme}`);
    const it2 = document.querySelector('#feed .item');
    out.push(`dark-card-bg=${px(it2, 'backgroundColor')} dark-text-contrast=${contrast(px(document.querySelector('#feed .ititle'), 'color'), px(it2, 'backgroundColor')).toFixed(2)}`);
    document.getElementById('btnTheme').click();
    await sleep(500);
    // bigger text
    const before = px(document.querySelector('#feed .ititle'), 'fontSize');
    document.getElementById('btnFontUp').click();
    await sleep(600);
    out.push(`zoom ${before} -> body zoom=${document.body.style.zoom}`);
    out.push(`theme-group-visible=${!!document.querySelector('#settings .acc')}`);
    // date readability on cards
    const when = [...document.querySelectorAll('#feed .when')].slice(0, 3).map((w) => w.textContent.trim());
    out.push(`card-dates=${JSON.stringify(when)}`);
    out.push(`day-dividers=${[...document.querySelectorAll('#feed .daydiv span')].slice(0, 4).map((d) => d.textContent).join('/')}`);
    out.push(`cards=${document.querySelectorAll('#feed .item').length}`);
  } catch (e) {
    out.push(`ERR ${e.message}`);
  }
  return out.join(' | ');
  function contrast(fg, bg) {
    const L = (c) => {
      const m = String(c).match(/\d+(\.\d+)?/g) || [0, 0, 0];
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(+m[0]) + 0.7152 * f(+m[1]) + 0.0722 * f(+m[2]);
    };
    const a = L(fg), b = L(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
})();
