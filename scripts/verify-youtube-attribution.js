'use strict';
/**
 * Reproduces the reported bug with the exact stale data shape: the old code cached
 * one account's UC id into every youtube account's state, so a talent that has its own
 * channel keeps polling the first channel and gets its videos re-labelled.
 *   node scripts/verify-youtube-attribution.js
 */
const yt = require('../src/adapters/youtube');

const YA = 'UC5k7bnDqybM_etGKfVMXWvQ';
const OTHER = 'UCvII3ZLa6g6wH4Y75iTOVeQ';

function targetOf(account, state) {
  return yt.internal.acctTarget({ account, state: state || {}, cfg: { handle: '@Ya-chan' } });
}

console.log('--- acctTarget precedence ---');
console.log('clean account        :', JSON.stringify(targetOf({ key: OTHER, channelId: OTHER, handle: '@Other' })));
console.log('polluted cache       :', JSON.stringify(targetOf({ key: OTHER, channelId: OTHER, handle: '@Other' }, { channelId: YA })));
console.log('handle-only account  :', JSON.stringify(targetOf({ key: '@SomeHandle', handle: '@SomeHandle' })));
console.log('legacy source config :', JSON.stringify(targetOf({ key: 'youtube' })));

const polluted = targetOf({ key: OTHER, channelId: OTHER, handle: '@Other' }, { channelId: YA });
console.log('\nWRONG-CHANNEL BUG REPRODUCED:', polluted.channelId === YA && polluted.channelId !==OTHER);
