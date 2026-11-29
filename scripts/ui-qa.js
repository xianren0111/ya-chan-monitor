'use strict';
/**
 * In-renderer smoke test, executed by main.js when YW_QA=1.
 * Returns a single line of results; each check is labelled so a failure points
 * at the actual feature instead of "something in the UI broke".
 */
(async () => {
  const out = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (sel) => document.querySelector(sel);
  const n = (sel) => document.querySelectorAll(sel).length;
  try {
    const s0 = await window.yw.state();
    out.push(`items ${s0.items.length}`);
    out.push(`yt ${JSON.stringify((s0.statuses.find((x) => x.source === 'youtube') || {}).detail || '-')}`);
    out.push(`sources ${s0.statuses.length}`);
    out.push(`live ${s0.live.length}`);
    out.push(`mobile ${JSON.stringify({ run: s0.mobile && s0.mobile.running, en: s0.settings.mobile.enabled, port: s0.settings.mobile.port })}`);
    out.push(`forward ${JSON.stringify({ en: s0.forward && s0.forward.enabled, prov: s0.settings.forward.provider })}`);
    out.push(`talents ${s0.settings.talents.map((t) => t.name).join('+')}`);

    // settings round-trip through IPC
    await window.yw.setSettings({ twitter: { intervalMs: 900000 } });
    const s1 = await window.yw.state();
    out.push(`interval ${s0.settings.twitter.intervalMs}->${s1.settings.twitter.intervalMs}`);
    await window.yw.setSettings({ twitter: { intervalMs: s0.settings.twitter.intervalMs } });

    // search filter
    const inp = q('#search');
    inp.value = 'アズール';
    inp.dispatchEvent(new Event('input'));
    await sleep(400);
    out.push(`search cards ${n('#feed .item')}`);
    inp.value = '';
    inp.dispatchEvent(new Event('input'));
    await sleep(250);

    // talent selector
    const pick = q('#talentPick');
    out.push(`talent options ${pick.options.length}`);
    const other = [...pick.options].map((o) => o.value).filter((v) => v !== 'all')[1] || 'all';
    pick.value = other;
    pick.dispatchEvent(new Event('change'));
    await sleep(300);
    out.push(`filter ${other} -> ${n('#feed .item')} cards`);
    pick.value = 'all';
    pick.dispatchEvent(new Event('change'));
    await sleep(250);
    out.push(`all cards ${n('#feed .item')}`);

    // pause toggle
    q('#btnPause').click();
    await sleep(250);
    out.push(`pause label "${q('#btnPause').textContent.trim()}"`);
    q('#btnPause').click();

    // tabs
    q('[data-tab="diag"]').click();
    await sleep(400);
    out.push(`diag rows ${n('#diagTable tr')} subrows ${n('#diagTable .sub')}`);
    q('[data-tab="live"]').click();
    await sleep(250);
    out.push(`live cards ${n('#liveGrid .lcard')} names ${[...document.querySelectorAll('#liveGrid .lcard b')].map((b) => b.textContent).join(' + ')}`);

    // history: controls exist and a real pull works
    q('[data-tab="feed"]').click();
    await sleep(200);
    const hist = [...document.querySelectorAll('#feed .histbar button[data-older]')];
    out.push(`histbar buttons ${hist.length} (${hist.map((b) => b.dataset.older).join(',')})`);
    const ytb = hist.find((b) => b.dataset.older === 'youtube');
    if (ytb) {
      ytb.click();
      await sleep(9000);
      const st2 = await window.yw.state();
      const viaHist = st2.items.filter((i) => i.extra && i.extra.via === 'history').length;
      out.push(`yt backfill items ${viaHist} covered=${st2.history.youtube.oldest ? new Date(st2.history.youtube.oldest).toLocaleDateString('zh-CN') : '-'}`);
      out.push(`status after pull "${q('#statusLeft').textContent.trim()}"`);
    }
    const badge = document.querySelector('#sources .src .cov');
    out.push(`coverage badge "${badge ? badge.textContent : 'none'}"`);
    const st9 = await window.yw.state();
    out.push(`backfillDays ${st9.settings.general.backfillDays} chunk ${st9.settings.general.historyChunkDays}`);

    // settings groups + watch-list verify button
    q('[data-tab="settings"]').click();
    await sleep(300);
    try {
      renderSettings();
    } catch (e) {
      out.push(`renderSettings THREW ${e.message} @ ${(e.stack || '').split('\n').slice(1, 3).join(' <- ').replace(/file:\/\/[^)]*\//g, '')}`);
    }
    out.push(`groups ${n('#settings .acc')} talentRows ${n('#settings .trow')}`);
    const phone = [...document.querySelectorAll('#settings .acc summary')].find((x) => x.textContent.includes('手机'));
    if (phone) {
      phone.parentElement.open = true;
      await sleep(150);
      out.push(`phone inputs ${phone.parentElement.querySelectorAll('input,select,button').length}`);
      const tbtn = [...phone.parentElement.querySelectorAll('button')].find((b) => b.textContent.includes('测试推送'));
      if (tbtn) {
        tbtn.click();
        await sleep(800);
        out.push(`forward test status "${q('#statusLeft').textContent.trim()}"`);
      }
    }
    // paste-to-add flow
    const adder = q('#settings textarea');
    if (adder) {
    }
    const avbtn = [...document.querySelectorAll('#settings button')].find((b) => b.textContent.includes('识别并添加'));
    if (adder && avbtn) {
      adder.value = '新人酱 https://live.bilibili.com/22529843';
      adder.dispatchEvent(new Event('input'));
      avbtn.click();
      await sleep(3500);
      out.push(`add-status "${q('#statusLeft').textContent.trim()}"`);
      out.push(`talent rows after add ${n('#settings .trow')}`);
      const st3 = await window.yw.state();
      out.push(`talents now ${st3.settings.talents.length}`);
    }
    // official QQ gateway control: with no credentials it must report cleanly
    const qqAcc = [...document.querySelectorAll('#settings .acc summary')].find((x) => x.textContent.includes('QQ'));
    if (qqAcc) {
      qqAcc.parentElement.open = true;
      const modes = [...qqAcc.parentElement.querySelectorAll('select')][0];
      out.push(`qq modes ${[...modes.options].map((o) => o.value).join(',')}`);
      out.push(`qq has login btn ${[...qqAcc.parentElement.querySelectorAll('button')].some((b) => b.textContent.includes('登录 QQ 网页版'))}`);
      modes.value = 'gateway';
      modes.dispatchEvent(new Event('change'));
      await sleep(400);
      const gbtn = [...document.querySelectorAll('#settings button')].find((b) => b.textContent.includes('官方网关'));
      if (gbtn) {
        gbtn.click();
        await sleep(2500);
        out.push(`gateway status "${q('#statusLeft').textContent.trim()}"`);
        const stq = await window.yw.state();
        out.push(`qq diag ${JSON.stringify((stq.statuses.find((x) => x.source === 'qq') || {}).detail)}`);
      }
      modes.value = 'session';
      modes.dispatchEvent(new Event('change'));
      await sleep(400);
      const sst = await window.yw.state();
      const qs = sst.statuses.find((x) => x.source === 'qq') || {};
      out.push(`session in-flight=${!!qs.running} detail=${JSON.stringify(String(qs.detail || '').slice(0, 30))}`);
      await sleep(9000);
      const sst2 = await window.yw.state();
      const qs2 = sst2.statuses.find((x) => x.source === 'qq') || {};
      out.push(`session settled in-flight=${!!qs2.running} detail=${JSON.stringify(String(qs2.detail || '').slice(0, 60))}`);
      modes.value = 'bridge';
      modes.dispatchEvent(new Event('change'));
      await sleep(300);
    }

    // v1.2: appearance controls + talent auto-complete + clipboard capture
    q('[data-tab="settings"]').click();
    await sleep(350);
    const accs = [...document.querySelectorAll('#settings .acc summary')];
    const app = accs.find((x) => x.textContent.includes('外观'));
    if (app) app.parentElement.open = true;
    out.push(`theme radios ${[...document.querySelectorAll('#settings select')].length}`);
    const themeSel = [...document.querySelectorAll('#settings select')].find((s) => [...s.options].some((o) => o.value === 'dark'));
    out.push(`theme options ${themeSel ? [...themeSel.options].map((o) => o.value).join(',') : 'none'}`);
    const range = document.querySelector('#settings input[type=range]');
    out.push(`font range ${range ? range.min + '-' + range.max + '=' + range.value : 'none'}`);
    document.getElementById('btnFontUp').click();
    await sleep(200);
    out.push(`zoom after A+ ${document.body.style.zoom}`);
    const hyBtn = [...document.querySelectorAll('#settings .trow button')].find((b) => b.textContent.includes('自动补全'));
    if (hyBtn) { hyBtn.click(); await sleep(3000); out.push(`hydrate status "${q('#statusLeft').textContent.trim()}"`); }
    const qqAcc2 = [...document.querySelectorAll('#settings .acc summary')].find((x) => x.textContent.includes('QQ'));
    if (qqAcc2) { qqAcc2.parentElement.open = true; await sleep(120); }
    const modeSel2 = [...document.querySelectorAll('#settings select')].find((s) => [...s.options].some((o) => o.value === 'clipboard'));
    out.push(`qq modes2 ${modeSel2 ? [...modeSel2.options].map((o) => o.value).join(',') : 'none'}`);
    const clipTest = [...document.querySelectorAll('#settings button')].find((b) => b.textContent.includes('测试这条'));
    if (clipTest) {
      const ta = [...document.querySelectorAll('#settings textarea')].find((x) => x.value.includes('开播'));
      ta.value = 'Ya酱笑声护理协会\n某人：现在开播了！';
      ta.dispatchEvent(new Event('input'));
      clipTest.click();
      await sleep(700);
      out.push(`clip test "${[...document.querySelectorAll('#settings .hint')].map((h) => h.textContent).filter((t) => t.includes('会入库') || t.includes('不入库')).join('')}"`);
    }
    const vbtn = q('#settings .trow button');
    if (vbtn) {
      vbtn.click();
      await sleep(2600);
      out.push(`verify "${q('#settings .trow .who').textContent.trim()}"`);
    }
    const box = q('#settings input[type=checkbox]');
    box.click();
    await sleep(400);
    const s2 = await window.yw.state();
    out.push(`toggle persisted ${s2.settings.general.notifications}`);
    box.click();
    await sleep(200);

    // log tail
    const logs = await window.yw.logTail();
    out.push(`log lines ${logs.length}`);
    q('[data-tab="feed"]').click();
    await sleep(200);
    out.push(`final cards ${n('#feed .item')} unread ${s2.unread}`);
  } catch (e) {
    out.push(`ERR ${e.message} @ ${(e.stack || '').split('\n').slice(1, 3).join(' <- ').replace(/file:\/\/[^)]*\//g, '')}`);
  }
  return out.join(' | ');
})();
