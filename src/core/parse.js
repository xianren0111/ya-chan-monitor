'use strict';
/**
 * "Add a person" helpers: turn anything the user pastes — a space link, a live
 * room link, an X profile, a YouTube handle, a bare id, or a whole bio block —
 * into a talent row. Pure parsing here (no network), so it is unit-testable;
 * `inspect()` in talent.js then verifies the ids against Bilibili.
 */
const { handle } = require('./talent');

const RX = {
  biliUid: /space\.bilibili\.com\/(\d{4,12})(?![\d])/i,
  biliRoom: /live\.bilibili\.com\/(\d{3,12})(?![\d])/i,
  biliAnyUid: /(?:space|person|medialist)\.bilibili\.com\/[^\s'"]*?(uid=(\d{4,12}))/i,
  xProfile: /(?:x|twitter|nitter)\.com\/(@?[A-Za-z0-9_]{1,15})(?![A-Za-z0-9_])/gi,
  xReserved: /^(home|search|explore|notifications|messages|i|intent|share|hashtag|settings|login|status)$/i,
  ytHandle: /youtube\.com\/(@[A-Za-z0-9_.-]{2,40})(?![A-Za-z0-9_.-])/i,
  ytChannel: /youtube\.com\/channel\/(UC[\w-]{22})(?![\w-])/i,
  ytUser: /youtube\.com\/user\/([A-Za-z0-9_.-]{2,40})/i,
  ytVid: /youtu(?:\.be\/|be\.com\/watch\?v=)([\w-]{11})/i,
  twitch: /(?:^|[^\w.-])(?:https?:\/\/)?(?:www\.)?twitch\.tv\/([a-z0-9_]{1,25})(?![a-z0-9_])/i,
  qqChannel: /qun\.qq\.com\/channels?[^\s'"]*?(?:channel|guild)?[=/#](\d{5,20})(?!\d)/i,
  qqBare: /(?:频道|channel|guild)\s*(?:id)?\s*[:：]?\s*(\d{5,20})/i,
};

const SPECIAL_HOSTS = /live\.bilibili\.com|space\.bilibili\.com|x\.com|twitter\.com|youtu|missevan|twitch\.tv/i;

/** parse free text -> partial talent record */
function parseTalentInput(text, opts = {}) {
  const raw = String(text || '');
const out = { biliUid: null, biliRoom: null, xHandles: [], youtubeHandle: '', youtubeChannelId: '', twitchHandle: '', missEvanId: null, qqChannel: '', name: '', notes: [], numbers: [], unknown: [] };
  const me = raw.match(/missevan\.com\/(\d{4,12})(?:\/|$)/i);
  if (me) out.missEvanId = Number(me[1]);
  const md = raw.match(/missevan\.com\/drama\/(\d{2,12})/i);
  if (md && !out.missEvanId) out.missEvanDrama = Number(md[1]);

  const uid = raw.match(RX.biliUid);
  if (uid) out.biliUid = Number(uid[1]);
  const room = raw.match(RX.biliRoom);
  if (room) out.biliRoom = Number(room[1]);
  if (!out.biliUid) {
    const alt = raw.match(RX.biliAnyUid);
    if (alt) out.biliUid = Number(alt[2]);
  }

  if (!/x\.com\/[^/]+\/status\/\d/i.test(raw) || opts.keepStatusUser !== false) {
    const seen = new Set();
    let m;
    RX.xProfile.lastIndex = 0;
    while ((m = RX.xProfile.exec(raw))) {
      const h = handle(m[1]);
      if (!h || RX.xReserved.test(h) || seen.has(h.toLowerCase())) continue;
      // /name/status/123 belongs to that same person
      seen.add(h.toLowerCase());
      out.xHandles.push(h);
    }
  }

  const yt = raw.match(RX.ytHandle) || raw.match(RX.ytUser);
  if (yt) out.youtubeHandle = yt[1].startsWith('@') ? yt[1] : '@' + yt[1];
  const yc = raw.match(RX.ytChannel);
  if (yc) out.youtubeChannelId = yc[1];
  if (RX.ytVid.test(raw)) out.notes.push('粘贴的是视频链接，已忽略（需要频道链接或 @handle）');
  const twitch = raw.match(RX.twitch);
  if (twitch && !/^(directory|downloads|settings|login|signup|videos|search)$/i.test(twitch[1])) out.twitchHandle = twitch[1].toLowerCase();

  const qq = raw.match(RX.qqChannel) || raw.match(RX.qqBare);
  if (qq) out.qqChannel = qq[1];

  // a title-ish thing: first line that is not a url
  for (const line of raw.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (out.name) break;
    if (SPECIAL_HOSTS.test(line)) continue;
    if (!/[\p{L}]/u.test(line) || /^\d[\d\s,、，:：#-]*$/.test(line)) continue; // ids / punctuation only
    if (line.length > 40) continue;
    out.name = line;
  }

  // bare numbers: ambiguous uid vs room, resolved by the caller via inspect()
  for (const m of raw.matchAll(/(?:^|[\s,、，:：])(\d{5,12})(?=$|[\s,、，:：/])/g)) {
    const n = Number(m[1]);
    if (!out.numbers.includes(n)) out.numbers.push(n);
  }
  for (const token of raw.split(/[\s,、，;；]+/)) {
    if (/^[A-Za-z][A-Za-z0-9_]{2,29}$/.test(token) && !/^(https?|www|com|cn|http)$/i.test(token) && !out.unknown.includes(token)) out.unknown.push(token);
  }
  return out;
}

/**
 * decide what a bare number is: room ids and uids overlap in length, so the
 * caller passes lookup results and we assign greedily.
 * probe = { asRoom?: {roomUid,...}, asUid?: {uname,...} }
 */
function classifyNumber(n, probe = {}) {
  const roomOk = !!(probe.asRoom && (probe.asRoom.roomUid || probe.asRoom.roomTitle));
  const uidOk = !!(probe.asUid && probe.asUid.uname);
  if (roomOk && uidOk) return { kind: 'both', roomUid: probe.asRoom.roomUid, uname: probe.asUid.uname };
  if (roomOk) return { kind: 'room', roomUid: probe.asRoom.roomUid, uname: probe.asRoom.uname || '' };
  if (uidOk) return { kind: 'uid', uname: probe.asUid.uname };
  return { kind: 'unknown' };
}

/** merge a parsed record into a talents array (append or update by key) */
function mergeTalent(talents, rec) {
  const key =
    rec.key ||
    (rec.biliUid
      ? 'u' + rec.biliUid
      : rec.biliRoom
      ? 'r' + rec.biliRoom
      : rec.xHandles && rec.xHandles[0]
      ? 'x' + rec.xHandles[0]
      : rec.missEvanId
      ? 'm' + rec.missEvanId
      : rec.twitchHandle
      ? 'twitch-' + rec.twitchHandle.toLowerCase()
      : 't' + Date.now().toString(36));
  let notesFromDup = null;
  const row = {
    key,
    name:
      rec.name ||
      rec.uname ||
      (rec.xHandles && rec.xHandles.length ? '@' + rec.xHandles[0] : '') ||
      rec.youtubeHandle ||
      (rec.twitchHandle ? '@' + rec.twitchHandle : '') ||
      (rec.biliUid ? 'B站 ' + rec.biliUid : rec.biliRoom ? 'B站直播 ' + rec.biliRoom : `监控 ${key}`),
    enabled: true,
    biliUid: rec.biliUid || '',
    biliRoom: rec.biliRoom || '',
    missEvanId: rec.missEvanId || '',
    xHandles: rec.xHandles || [],
    youtubeHandle: rec.youtubeHandle || '',
    youtubeChannelId: rec.youtubeChannelId || '',
    twitchHandle: rec.twitchHandle || '',
    qqChannel: rec.qqChannel || '',
  };
  const list = talents.slice();
  // the same person pasted twice under different keys must not double-monitor:
  // match on key, then on shared bili uid / room / x handle
  let i = list.findIndex((t) => t.key === key);
  if (i < 0) {
    i = list.findIndex(
      (t) =>
        (rec.biliUid && String(t.biliUid) === String(rec.biliUid)) ||
        (rec.biliRoom && String(t.biliRoom) === String(rec.biliRoom)) ||
        (rec.missEvanId && String(t.missEvanId) === String(rec.missEvanId)) ||
        (rec.twitchHandle && String(t.twitchHandle || '').toLowerCase() === rec.twitchHandle.toLowerCase()) ||
        (rec.xHandles || []).some((h) => (t.xHandles || []).some((x) => x.toLowerCase() === h.toLowerCase()))
    );
    if (i >= 0) notesFromDup = list[i].key;
  }
  if (i >= 0) row.key = list[i].key; // identity is stable: never re-key an existing person
  if (i >= 0) {
    list[i] = {
      ...list[i],
      ...row,
      biliUid: row.biliUid || list[i].biliUid,
      biliRoom: row.biliRoom || list[i].biliRoom,
      missEvanId: row.missEvanId || list[i].missEvanId,
      youtubeHandle: row.youtubeHandle || list[i].youtubeHandle,
      youtubeChannelId: row.youtubeChannelId || list[i].youtubeChannelId,
      twitchHandle: row.twitchHandle || list[i].twitchHandle,
      qqChannel: row.qqChannel || list[i].qqChannel,
      xHandles: [...new Set([...(list[i].xHandles || []), ...row.xHandles])],
      name: list[i].name && list[i].name !== key ? list[i].name : row.name,
    };
    return { talents: list, row: list[i], updated: true, mergedInto: notesFromDup };
  }
  list.push(row);
  return { talents: list, row, updated: false };
}

module.exports = { parseTalentInput, classifyNumber, mergeTalent, RX };
