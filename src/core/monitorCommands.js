'use strict';

const { addFromText } = require('./talent');

const SOURCES = ['twitter', 'bilibiliDynamic', 'bilibiliLive', 'youtube', 'twitch', 'missevan'];

function monitorLink(source, account) {
  const key = String(account.key || '');
  if (source === 'twitter') return `https://x.com/${account.username || key}`;
  if (source === 'bilibiliDynamic') return `https://space.bilibili.com/${account.mid || key}`;
  if (source === 'bilibiliLive') return `https://live.bilibili.com/${account.roomId || key}`;
  if (source === 'youtube') {
    if (account.handle) return `https://www.youtube.com/${account.handle}`;
    return `https://www.youtube.com/channel/${account.channelId || key}`;
  }
  if (source === 'twitch') return `https://www.twitch.tv/${account.username || key}`;
  if (source === 'missevan') {
    if (account.missEvanId) return `https://www.missevan.com/${account.missEvanId}/`;
    if (account.roomId) return `https://fm.missevan.com/live/${account.roomId}`;
  }
  return '';
}

function listMonitors(settings) {
  return SOURCES.flatMap((source) => (settings[source].accounts || []).flatMap((account) => {
    if (source === 'missevan') {
      const uid = account.missEvanId || account.missevanId || account.uid || (/^\d+$/.test(String(account.key)) ? account.key : '');
      const base = { source, key: String(account.key), label: String(account.label || account.key), enabled: settings[source].enabled };
      const entries = [];
      if (uid) entries.push({ ...base, part: 'profile', selector: `missevan:${account.key}:profile`, link: `https://www.missevan.com/${uid}/` });
      if (account.roomId && account.live !== false) entries.push({ ...base, part: 'room', selector: `missevan:${account.key}:room`, link: `https://fm.missevan.com/live/${account.roomId}` });
      return entries.map((entry) => ({ ...entry, links: [entry.link] }));
    }
    const link = monitorLink(source, account);
    const links = [link];
    if (source === 'youtube' && account.channelId) links.push(`https://www.youtube.com/channel/${account.channelId}`);
    if (source === 'youtube' && account.handle) links.push(`https://www.youtube.com/${account.handle}`);
    return [{ source, key: String(account.key), selector: `${source}:${account.key}`, label: String(account.label || account.key), link, links, enabled: settings[source].enabled }];
  })).filter((entry) => entry.link);
}

function canonicalLink(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    let host = url.hostname.toLowerCase().replace(/^www\./, '');
    let path = url.pathname.replace(/\/+$/, '');
    if (host === 'twitter.com') host = 'x.com';
    const patterns = {
      'space.bilibili.com': /^\/(\d+)(?:\/|$)/,
      'live.bilibili.com': /^\/(\d+)(?:\/|$)/,
      'x.com': /^\/([A-Za-z0-9_]{1,15})(?:\/|$)/,
      'twitch.tv': /^\/([A-Za-z0-9_]{1,25})(?:\/|$)/,
      'youtube.com': /^\/(@[^/]+|channel\/[^/]+)(?:\/|$)/,
      'missevan.com': /^\/(\d+)(?:\/|$)/,
      'fm.missevan.com': /^\/(live\/\d+)(?:\/|$)/,
    };
    const match = patterns[host] && path.match(patterns[host]);
    if (!match) return '';
    path = '/' + match[1];
    if (host === 'x.com' || host === 'twitch.tv') path = path.toLowerCase();
    return `${host}${path}`;
  } catch {
    return '';
  }
}

function createMonitorCommands(manager, onChange = () => {}) {
  return {
    list: () => listMonitors(manager.settings),
    async add(text) {
      const link = String(text || '').trim();
      const canonical = canonicalLink(link);
      if (!canonical || !/^(?:x\.com|space\.bilibili\.com|live\.bilibili\.com|youtube\.com|twitch\.tv|missevan\.com|fm\.missevan\.com)\//.test(canonical)) {
        return { error: '请提供支持的频道或主页链接（B站、X、YouTube、Twitch、猫耳FM）；QQ 频道需在应用中配置。' };
      }
      if (listMonitors(manager.settings).some((entry) => entry.links.some((url) => canonicalLink(url) === canonical))) {
        return { error: '该链接已在监控名单中。' };
      }
      if (canonical.startsWith('fm.missevan.com/live/')) {
        const room = canonical.split('/').pop();
        const key = `m-room-${room}`;
        const existing = manager.settings.talents.find((person) => person.key === key);
        const row = { ...(existing || { key, name: `猫耳直播 ${room}`, xHandles: [] }), enabled: true, missEvanRoom: room };
        const accounts = manager.settings.missevan.accounts.map((account) =>
          account.talent === key ? { ...account, roomId: room, live: true } : account
        );
        manager.saveSettings({ talents: [...manager.settings.talents.filter((person) => person.key !== key), row], missevan: { accounts } });
        onChange();
        return { row, notes: [] };
      }
      const original = manager.settings.talents;
      const result = await addFromText(manager.http, original, `https://${canonical}`);
      if (result.error) return result;
      if (manager.settings.talents !== original) return { error: '监控名单在识别期间已更改，请重试。' };
      manager.saveSettings({ talents: result.talents });
      onChange();
      return result;
    },
    remove(target) {
      const input = String(target || '').trim();
      const canonical = canonicalLink(input);
      const entries = listMonitors(manager.settings);
      const matches = entries.filter((entry) =>
        entry.selector === input || (canonical && entry.links.some((url) => canonicalLink(url) === canonical))
      );
      if (!matches.length) return { error: '未找到该监控链接；请用 /monitors 查看链接或标识。' };
      if (matches.length > 1) return { error: '链接对应多个监控项，请用 /monitors 显示的标识移除。' };
      const entry = matches[0];
      const settings = structuredClone(manager.settings);
      const account = settings[entry.source].accounts.find((a) => String(a.key) === entry.key);
      const same = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
      settings.talents = settings.talents.map((person) => {
        if (entry.source === 'twitter') person.xHandles = (person.xHandles || []).filter((h) => !same(h, account.username || account.key));
        if (entry.source === 'bilibiliDynamic' && same(person.biliUid, account.mid || account.key)) person.biliUid = '';
        if (entry.source === 'bilibiliLive' && same(person.biliRoom, account.roomId || account.key)) person.biliRoom = '';
        if (entry.source === 'youtube' && ((person.youtubeChannelId && same(person.youtubeChannelId, account.channelId || account.key)) || (person.youtubeHandle && same(person.youtubeHandle, account.handle || account.key)))) {
          person.youtubeHandle = '';
          person.youtubeChannelId = '';
        }
        if (entry.source === 'twitch' && same(person.twitchHandle, account.username || account.key)) person.twitchHandle = '';
        if (entry.source === 'missevan' && entry.part === 'profile' && same(person.missEvanId, account.missEvanId || account.missevanId || account.uid || account.key)) person.missEvanId = '';
        if (entry.source === 'missevan' && entry.part === 'room' && same(person.missEvanRoom, account.roomId)) person.missEvanRoom = '';
        return person;
      });
      settings[entry.source].accounts = settings[entry.source].accounts.filter((a) => String(a.key) !== entry.key);
      if (entry.source === 'missevan' && entry.part === 'profile' && account.roomId && account.live !== false) {
        settings.missevan.accounts.push({ ...account, key: `room-${account.roomId}`, missEvanId: '', missevanId: '', uid: '' });
      }
      if (entry.source === 'missevan' && entry.part === 'room' && (account.missEvanId || account.missevanId || account.uid || /^\d+$/.test(entry.key))) {
        settings.missevan.accounts.push({ ...account, roomId: '', live: false });
      }
      if (entry.source === 'bilibiliLive') settings.bilibiliLive.rooms = settings.bilibiliLive.accounts;
      manager.replaceSettings(settings);
      onChange();
      return { entry };
    },
  };
}

module.exports = { createMonitorCommands, listMonitors };
