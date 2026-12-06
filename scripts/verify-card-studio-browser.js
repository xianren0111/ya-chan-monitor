'use strict';

// Browser-only fallback when the environment cannot launch Electron.
const fs = require('fs');
const path = require('path');
const { cardFields, drawCard, renderCardData } = require('../src/core/telegramCard');

const root = path.join(__dirname, '..', 'src', 'card-studio');
const fields = {
  name: 'Fixture author', source: 'youtube', kind: 'video', title: 'Fixture title', text: 'Fixture body',
  url: 'https://www.youtube.com/watch?v=abcdefghijk', ts: Date.parse('2026-11-28T12:00:00Z'),
  coverDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
};
const serialized = JSON.stringify(fields);
const fixture = `
const drawCard = ${drawCard.toString()};
const renderCardData = ${renderCardData.toString()};
const fixtureFields = ${serialized};
let savedImage = '';
window.cardStudio = {
  fetch: async url => url.includes('unsupported') ? {ok:false,error:'Unsupported link'} :
    {ok:true,fields:fixtureFields,warnings:[]},
  render: async fields => {
    const original = ${JSON.stringify(cardFields(fields))};
    const result = await renderCardData({...original,name:fields.name,body:[fields.title,fields.text].filter(Boolean).join('\\n\\n')});
    return {ok:true,...result,warnings:[],caption:'Fixture author\\n'+fields.url};
  },
  save: async () => {savedImage = document.getElementById('preview').src; return {ok:true};},
  copyImage: async () => ({ok:true}), copyCaption: async () => ({ok:true}), login: async () => ({ok:true})
};
`;
const checks = `
(async () => {
  const $ = id => document.getElementById(id);
  const assert = (value, message) => {if(!value) throw new Error(message);};
  const wait = async expression => {
    for(let i=0;i<100;i++) {
      if(expression()) return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw new Error('Timed out: '+$('status').textContent);
  };
  try {
    $('url').value = fixtureFields.url;
    $('fetch-form').requestSubmit();
    await wait(()=>!$('save').disabled && $('preview').naturalWidth===900);
    assert($('name').value==='Fixture author','Author not fetched');
    const first = $('preview').src;
    $('text').value='Edited body';
    $('text').dispatchEvent(new Event('input',{bubbles:true}));
    assert($('save').disabled && $('preview').hidden,'Stale export still enabled');
    $('edit-form').requestSubmit();
    await wait(()=>!$('save').disabled);
    assert($('preview').src!==first,'Edited PNG did not change');
    $('save').click();
    await wait(()=>$('status').textContent==='PNG saved.');
    assert(savedImage.startsWith('data:image/png;base64,'),'Export lacks PNG');
    $('copy-caption').click();
    await wait(()=>$('status').textContent==='Caption and post link copied.');
    $('url').value='https://unsupported.test/post';
    $('fetch-form').requestSubmit();
    await wait(()=>$('status').classList.contains('error') && !$('fetch').disabled);
    assert($('save').disabled,'Failed fetch exports stale card');
    const result={ok:true,checks:'900px rendered PNG, changed image after editing, stale export protection, export actions, error handling'};
    $('status').textContent='Browser verification passed: '+result.checks;
  } catch(error) {
    $('status').textContent='Browser verification failed: '+error.message;
  }
})();
`;

const out = path.join(__dirname, '..', '.cache', 'card-studio-browser-check');
fs.mkdirSync(out, { recursive: true });
for (const name of ['app.js', 'styles.css']) fs.copyFileSync(path.join(root, name), path.join(out, name));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
  .replace('<script src="app.js">', '<script src="fixture.js"></script><script src="app.js">')
  .replace('</body>', '<script src="checks.js"></script></body>');
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.writeFileSync(path.join(out, 'fixture.js'), fixture);
fs.writeFileSync(path.join(out, 'checks.js'), checks);
console.log(`Open ${require('url').pathToFileURL(path.join(out, 'index.html')).href}; the status line reports browser-only checks.`);
