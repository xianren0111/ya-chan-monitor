'use strict';
/**
 * Diagnostic probe: dump the real shape of one Bilibili dynamic item so the parser can be
 * matched to production data instead of guessed. Writes nothing to the store.
 *   node scripts/probe-bili-shape.js [mid]
 */
const mid = Number(process.argv[2] || 1377545740);
const { http } = require('../src/core/util');
const wbi = require('../src/core/wbi');
const mv = require('../src/adapters/bilibiliDynamic');

(async () => {
  const key = await wbi.getKeys(http);
  const cookie = await wbi.getBuvid(http);
  const p = {
    host_mid: mid,
    offset: '',
    features: 'itemOpusStyle',
    timezone_offset: -480,
    page: 1,
    pub_view: 3,
    gather_day: 31,
    screen_id: 0,
    subject_type: 1,
    type: 'ALL',
    wts: Math.floor(Date.now() / 1000),
  };
  const { query } = wbi.sign(p, key);
  const r = await http(`https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?${query}`, {
    headers: { referer: `https://space.bilibili.com/${mid}/dynamic`, origin: 'https://www.bilibili.com', cookie },
  });
  const items = (r.json && r.json.data && r.json.data.items) || [];
  console.log(`http ${r.status} code=${r.json && r.json.code} msg=${r.json && r.json.message} items=${items.length}`);
  if (!items.length) {
    console.log('no items - either risk control here or an empty window; raw head:', String(r.text || '').slice(0, 160));
    return;
  }
  for (const it of items.slice(0, 3)) {
    const md = (it.modules || {}).module_dynamic || {};
    console.log('--- item', it.id, '| type', it.type);
    console.log('    top keys      :', Object.keys(it).join(','));
    console.log('    modules keys  :', Object.keys(it.modules || {}).join(','));
    console.log('    module_dynamic:', Object.keys(md).join(','));
    console.log('    desc?', !!md.desc, 'opus?', !!md.opus, 'major?', !!md.major, 'id_str?', !!it.id_str);
    if (md.opus) {
      console.log('    opus keys     :', Object.keys(md.opus).join(','));
      console.log('    opus.summary  :', JSON.stringify(String(md.opus.summary && (md.opus.summary.text || md.opus.summary.rich_text_nodes ? '' : '')).slice(0, 60)));
    }
  }
  // attachment-relevant keys: these are the names the v1.4.3 parser guesses, and this
  // probe exists so a machine that can reach Bilibili can confirm them in one command
  for (const it of items.slice(0, 3)) {
    const md = (it.modules || {}).module_dynamic || {};
    const att = (mv._internal.attachments || (() => []))(it, md);
    const og = it.orig ? Object.keys(it.orig).join(',') : 'NONE';
    console.log('    attach found :', att.length ? JSON.stringify(att.map((a) => ({ t: a.type, label: a.label, title: String(a.title).slice(0, 22) }))) : 'none');
    console.log('    orig keys    :', og.slice(0, 120));
    console.log('    md keys      :', Object.keys(md).join(','));
    console.log('    dynText      :', JSON.stringify(String((mv._internal.dynText || (() => ''))(it)).slice(0, 60)));
  }
  const fs = require('fs');
  const out = '/tmp/bili-items.json';
  fs.writeFileSync(out, JSON.stringify(items.slice(0, 3), null, 1));
  console.log('raw sample saved to', out, '- paste that file if the app shows none of the above');
})().catch((e) => console.log('probe failed:', e.message));
