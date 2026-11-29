(async () => {
  const groups = [...document.querySelectorAll('.acc h3, .acc summary, .acc-head, details summary')].map((n) => n.textContent.trim()).filter(Boolean);
  const bodyText = document.body.innerText;
  const hasHeading = bodyText.includes('⑬ 网络与代理') || bodyText.includes('网络与代理');
  const proxyInput = [...document.querySelectorAll('input')].find((i) => (i.value || i.placeholder || '').includes('7890') || (i.placeholder || '').includes('127.0.0.1')) || null;
  const btns = [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((t) => t.includes('连通') || t.includes('代理'));
  let test = 'not-run';
  if (window.yw && window.yw.netTest) {
    const r = await window.yw.netTest();
    test = `proxy=${r.proxy || '直连'} rows=${(r.rows || []).map((x) => `${x.url.replace(/^https:\/\//, '')}:${x.ok ? '✓' + x.status : '✗' + String(x.error).slice(0, 14)}${x.ms}ms`).join(' ')}`;
  }
  return `hasHeading=${hasHeading} proxyInput=${proxyInput ? 'yes' : 'no'} buttons=${JSON.stringify(btns)} netTest=${test}`;
})()
