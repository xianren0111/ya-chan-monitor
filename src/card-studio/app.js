'use strict';

const api = window.cardStudio;
const $ = id => document.getElementById(id);
let fields = null;
let busy = false;
let fetchWarnings = [];
const exportButtons = [...document.querySelectorAll('#exports button')];

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function invalidate() {
  exportButtons.forEach(button => { button.disabled = true; });
  $('preview').hidden = true;
  $('preview').removeAttribute('src');
  $('caption').textContent = '';
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('url').readOnly = true;
  const inputs = [...document.querySelectorAll('#edit-form input, #edit-form textarea')];
  inputs.forEach(input => { input.readOnly = true; });
  const enabled = [...document.querySelectorAll('button')].filter(button => !button.disabled);
  enabled.forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) { status(error.message, true); }
  finally {
    busy = false;
    $('url').readOnly = false;
    inputs.forEach(input => { input.readOnly = false; });
    enabled.forEach(button => { button.disabled = false; });
    exportButtons.forEach(button => { button.disabled = $('preview').hidden; });
  }
}

function checked(result) {
  if (!result.ok) throw new Error(result.error);
  return result;
}

function localTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

async function generate() {
  invalidate();
  fields = { ...fields, name: $('name').value.trim(), title: $('title').value.trim(), text: $('text').value.trim(),
    ts: $('time').value ? new Date($('time').value).getTime() : 0,
    extra: { ...fields.extra, timeUnknown: !$('time').value } };
  const result = checked(await api.render(fields));
  $('preview').src = result.dataUrl;
  $('preview').hidden = false;
  $('caption').textContent = result.caption;
  const warnings = [...fetchWarnings, ...result.warnings];
  status(warnings.length ? `Card ready with warnings:\n${warnings.join('\n')}` : 'Card ready. Save or copy it to share.', warnings.length > 0);
}

$('fetch-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    invalidate();
    fields = null;
    $('fields').disabled = true;
    status('Fetching the requested post...');
    const result = checked(await api.fetch($('url').value));
    fields = result.fields;
    fetchWarnings = result.warnings;
    $('name').value = fields.name || '';
    $('title').value = fields.title || '';
    $('text').value = fields.text || '';
    $('time').value = localTime(fields.extra?.timeUnknown ? 0 : fields.ts);
    $('fields').disabled = false;
    await generate();
  });
});

$('edit-form').addEventListener('submit', event => { event.preventDefault(); run(generate); });
$('edit-form').addEventListener('input', () => {
  invalidate();
  status('Content changed. Update the preview before sharing.');
});
$('url').addEventListener('input', () => {
  invalidate();
  fields = null;
  $('fields').disabled = true;
  status('URL changed. Fetch the new post before sharing.');
});
for (const button of document.querySelectorAll('[data-login]')) {
  button.addEventListener('click', () => run(async () => {
    checked(await api.login(button.dataset.login));
    status('Finish signing in in the separate window, close it, then fetch the post again.');
  }));
}
for (const [id, action, message] of [
  ['save', () => api.save(), 'PNG saved.'],
  ['copy-image', () => api.copyImage(), 'Image copied. Paste it into your chat.'],
  ['copy-caption', () => api.copyCaption(), 'Caption and post link copied.'],
]) {
  $(id).addEventListener('click', () => run(async () => {
    const result = checked(await action());
    status(result.canceled ? 'Save canceled.' : message);
  }));
}
