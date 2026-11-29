/*
 * Renderer-side QA harness for the backfill-window work.
 * Run with: YW_QAFILE=scripts/qa-window.js YW_DIR=/tmp/yw-wait npx electron .
 * Prints one THEME_QA line with pipes so CI text stays greppable.
 */
(() => {
  const txt = (el) => (el ? String(el.textContent).replace(/\s+/g, ' ').trim() : '');
  const out = [];

  // 1) every date in the document must be a plausible year
  const years = [...document.body.innerText.matchAll(/(\d{4,})年/g)].map((m) => Number(m[1]));
  const bad = years.filter((y) => y > 2100 || y < 1990);
  out.push(`years=${years.length} bad=${JSON.stringify(bad.slice(0, 4))}`);

  // 2) the 回溯 buttons must speak about the window, not a stale horizon
  const btns = [...document.querySelectorAll('button[data-older]')].map((b) => txt(b));
  out.push(`olderBtns=${JSON.stringify(btns).slice(0, 420)}`);

  // 3) sidebar status rows (detail text carries 近N天未取全 / 窗口说明)
  const rows = [...document.querySelectorAll('.srow, .statusrow, tr.src')]
    .slice(0, 12)
    .map((r) => txt(r).slice(0, 110));
  out.push(`statusRows=${JSON.stringify(rows).slice(0, 700)}`);

  // 4) feed kinds, including the new YouTube 帖子
  const kinds = {};
  for (const el of document.querySelectorAll('.tag')) {
    const k = txt(el);
    kinds[k] = (kinds[k] || 0) + 1;
  }
  out.push(`kinds=${JSON.stringify(kinds)}`);
  const cards = document.querySelectorAll('.card').length;
  out.push(`cards=${cards}`);

  // 5) newest-first order must survive the window fill
  const when = [...document.querySelectorAll('.card .when')].slice(0, 6).map((e) => txt(e));
  out.push(`when=${JSON.stringify(when).slice(0, 260)}`);

  // 6) posts items must not claim a precise time
  const approx = [...document.querySelectorAll('.card')]
    .filter((c) => txt(c.querySelector('.tag')) === '帖子')
    .map((c) => txt(c.querySelector('.when')).slice(0, 30));
  out.push(`postWhen=${JSON.stringify(approx).slice(0, 260)}`);

  const cov = [...document.querySelectorAll('.src .cov, .coverage')]
    .slice(0, 8)
    .map((e) => txt(e));
  out.push(`cov=${JSON.stringify(cov).slice(0, 240)}`);
  return out.join(' | ');
})();
