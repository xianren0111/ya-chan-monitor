/*
 * Renderer QA harness for the forced-resync feature (runs inside the app via
 * YW_QAFILE). Exercises the real api surface a user's click would use.
 */
(async () => {
  const out = [];
  const txt = (x) => (x == null ? '' : String(x.nodeType ? x.textContent : x).replace(/\s+/g, ' ').trim());
  const q = (sel) => document.querySelector(sel);
  const all = (sel) => [...document.querySelectorAll(sel)];

  out.push(`api=${typeof window.yw?.resync}/${typeof window.yw?.integrity}`);

  // the controls must exist and be labelled with the configured window
  const btnAll = q('#btnResyncAll');
  out.push(`btn=${btnAll ? txt(btnAll) : 'MISSING'}`);
  out.push(`perSrc=${all('[data-rsrc]').length}`);
  out.push(`daysInput=${q('#resyncDays') ? q('#resyncDays').value : 'MISSING'}`);

  // run a real resync through IPC (one source keeps it quick inside the harness)
  const t0 = Date.now();
  let events = [];
  const seenPhase = {};
  try {
    const off = window.yw.on && window.yw.on('engine:resync', (p) => {
      events.push(p.phase);
      if (p && p.phase) seenPhase[p.phase] = (seenPhase[p.phase] || 0) + 1;
    });
    const r = await window.yw.resync('youtube');
    void off;
    out.push(
      `resync ok=${!!r && r.ok !== false} added=${r && r.added} refreshed=${r && r.refreshed} pages=${r && r.pages} ms=${r && r.ms} pending=${r && r.pending}`
    );
    out.push(`events=${JSON.stringify(events).slice(0, 90)}`);
    const one = await window.yw.resync('missevan');
    out.push(`missevan added=${one && one.added} ref=${one && one.refreshed} note=${txt(q('#resyncPanel')).slice(0, 60)}`);
  } catch (e) {
    out.push(`resync ERR ${e.message}`);
  }
  out.push(`elapsed=${Date.now() - t0}ms`);

  // integrity block must report the archive honestly
  try {
    const rep = await window.yw.integrity();
    out.push(
      `integrity ok=${rep.ok} files=${(rep.files || []).map((f) => f.kind + ':' + f.source).join(',')} backups=${JSON.stringify(rep.backups || []).slice(0, 80)} recovered=${rep.recovered}`
    );
  } catch (e) {
    out.push(`integrity ERR ${e.message}`);
  }

  // feed must still be newest-first and dates must stay sane
  const when = all('.card .when').slice(0, 4).map((e) => txt(e));
  out.push(`when=${JSON.stringify(when).slice(0, 220)}`);
  const years = [...document.body.innerText.matchAll(/(\d{4,})年/g)].map((m) => Number(m[1]));
  out.push(`years=${years.length} bad=${JSON.stringify(years.filter((y) => y > 2100 || y < 1990).slice(0, 3))}`);
  const unread = all('.card.unread').length;
  out.push(`unreadAfterSync=${unread}`);
  out.push(`status=${txt(q('#status') || q('.status'))}`);
  return out.join(' | ');
})();
