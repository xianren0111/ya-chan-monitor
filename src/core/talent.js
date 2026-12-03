'use strict';
/**
 * Talent watch-list: one row per streamer. Every adapter's account list is
 * derived from these rows, so adding a person (and their B站/X/YouTube/QQ
 * presences) is one edit instead of four separate arrays. A blank optional
 * field simply means "not monitored there".
 */
const { biliData } = require('./util');

const TALENTS = [
  {
    key: 'yahchan',
    name: 'やーちゃん',
    enabled: true,
    biliUid: 1377545740,
    biliRoom: 25760587,
    xHandles: ['yahchan88', 'yaaahchan888'],
    youtubeHandle: '@Ya-chan',
    youtubeChannelId: 'UC5k7bnDqybM_etGKfVMXWvQ',
    twitchHandle: 'yaaaaaachan',
    missEvanId: 37680929,
    // verified via fm.missevan.com/api/v2/live/869215180 -> creator_id 37680929
    missEvanRoom: 869215180,
    qqChannel: '',
  },
  {
    key: 'kanoa',
    name: '卡诺娅Kanoa',
    enabled: true,
    biliUid: 688053738,
    biliRoom: 22529843,
    xHandles: [],
    youtubeHandle: '',
    youtubeChannelId: '',
    qqChannel: '',
  },
];

const handle = (h) => String(h || '').replace(/^@/, '').trim();

/** account lists consumed by the adapters, rebuilt from the talent rows */
function deriveAccounts(talents) {
  const list = (talents || []).filter((t) => t && t.enabled !== false);
  return {
    bilibiliDynamic: list
      .filter((t) => t.biliUid)
      .map((t) => ({
        key: String(t.biliUid),
        mid: Number(t.biliUid),
        label: `${t.name} · B站动态`,
        talentName: t.name,
        talent: t.key,
        enabled: true,
      })),
    bilibiliLive: list
      .filter((t) => t.biliRoom)
      .map((t) => ({
        key: String(t.biliRoom),
        roomId: Number(t.biliRoom),
        label: `${t.name} · 直播 ${t.biliRoom}`,
        talentName: t.name,
        talent: t.key,
        enabled: true,
      })),
    twitter: list.flatMap((t) =>
      (t.xHandles || []).map(handle).filter(Boolean).map((h) => ({
        key: h,
        username: h,
        label: `${t.name} (@${h})`, talentName: t.name,
        talent: t.key,
        enabled: true,
      }))
    ),
    youtube: list
      .filter((t) => t.youtubeHandle || t.youtubeChannelId)
      .map((t) => ({
        key: t.youtubeChannelId || t.youtubeHandle,
        label: `${t.name} (${t.youtubeHandle || t.youtubeChannelId})`,
        handle: t.youtubeHandle,
        channelId: t.youtubeChannelId,
        talent: t.key,
        enabled: true,
      })),
    twitch: list
      .filter((t) => t.twitchHandle)
      .map((t) => ({
        key: handle(t.twitchHandle).toLowerCase(),
        username: handle(t.twitchHandle).toLowerCase(),
        label: `${t.name} · Twitch`,
        talentName: t.name,
        talent: t.key,
        enabled: true,
      })),
    // a MissEvan 直播间 id is a separate namespace from the person id (the API 404s on
    // user_id as a room), so it rides on the same account row and enables live tracking
    missevan: list
      .filter((t) => t.missEvanId || t.missEvanRoom)
      .map((t) => ({
        key: String(t.missEvanId || `room-${t.missEvanRoom}`),
        missEvanId: Number(t.missEvanId) || 0,
        roomId: t.missEvanRoom ? String(t.missEvanRoom) : '',
        label: `${t.name} · 猫耳FM`,
        talentName: t.name,
        talent: t.key,
        enabled: true,
      })),
    qq: list.map((t) => ({
      key: `qq-${t.key}`,
      label: `${t.name} · QQ 频道`,
      talent: t.key,
      channelId: t.qqChannel || '',
      match: [...new Set([...(t.qqGroups || []), String(t.biliUid || ''), String(t.biliRoom || '')].filter((x) => x && x.length > 2))],
      enabled: true,
    })),
  };
}

/** derived rows first, then user edits by key, then hand-added extra accounts */
function mergeAccounts(derived, user) {
  const keyOf = (a) => a.key || a.username || String(a.mid || a.roomId || '');
  const out = (derived || []).map((d) => {
    const u = (user || []).find((x) => keyOf(x) === d.key);
    if (!u) return d;
    // { ...d, ...u } let a STALE saved label win forever, so renaming a person in 设置
    // left 「新艺名 · B站动态」 (the placeholder from ＋新增) hanging in the sidebar and
    // the sync report. A label that is still shaped like an auto-generated one
    // (same trailing part, different name) is derived -> refresh it. Only an
    // explicitly custom label (labelCustom) or a label that no longer resembles the
    // derived form at all is kept from storage.
    const derivedTail = derivedTailOf(d);
    const stored = String(u.label || '');
    const looksAuto = !derivedTail || stored.endsWith(derivedTail);
    // auto-shaped labels (ending in 「 · B站动态」 etc) are regenerated so a rename in
    // 监控名单 takes effect and the 「新艺名」 template cannot outlive itself; anything the
    // user wrote that does NOT look auto-generated, or that is pinned with labelCustom, is
    // left exactly as typed.
    const label = u.labelCustom || !looksAuto ? stored || d.label : d.label;
    // the derived row is authoritative for *who* an account belongs to: a stale
    // `talent` saved by an older build would otherwise keep labelling new rows with a
    // person who may have been deleted or renamed
    return { ...d, ...u, key: d.key, talent: d.talent || u.talent, label };
  });
  for (const u of user || []) {
    const k = keyOf(u);
    if (k && !out.some((o) => o.key === k)) out.push({ enabled: true, label: k, ...u, key: k });
  }
  return out;
}

/** the part of a derived label after the person's name, e.g. " · B站动态" */
function derivedTailOf(d) {
  const label = String(d.label || '');
  const name = String(d.talentName || '');
  if (name && label.startsWith(name)) return label.slice(name.length);
  const sep = label.lastIndexOf(' · ');
  if (sep > 0) return label.slice(sep);
  const par = label.lastIndexOf(' (');
  return par > 0 ? label.slice(par) : '';
}

/** map a pushed QQ message ({"account":"kanoa"} or a channel id) to its row */
function resolveAccount(accounts, talents, hint) {
  const want = String(hint || '').trim().toLowerCase();
  const list = accounts || [];
  if (want) {
    const byTalent = list.find((a) => a.talent === want || a.key === `qq-${want}` || a.key === want);
    if (byTalent) return byTalent;
    const byChannel = list.find((a) => a.channelId && String(a.channelId).toLowerCase() === want);
    if (byChannel) return byChannel;
    const t = (talents || []).find((x) => x.name.toLowerCase().includes(want) || x.key.toLowerCase() === want);
    if (t) {
      const acc = list.find((a) => a.talent === t.key);
      if (acc) return acc;
    }
  }
  return list[0] || { key: 'qq-main', label: 'QQ 频道' };
}

/**
 * Identity lookup — both endpoints answer anonymously, which lets the app verify
 * that a room id really belongs to the uid it is listed under.
 */
async function inspect(http, row = {}) {
  const uid = row.uid || row.biliUid;
  const roomId = row.roomId || row.biliRoom;
  const out = { requestedUid: uid ? Number(uid) : null, roomId: roomId ? Number(roomId) : null, ok: false };
  if (out.roomId) {
    const r = await http(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${out.roomId}`, { retries: 1 });
    const d = biliData(r);
    if (d) {
      out.roomUid = Number(d.uid) || null;
      out.roomTitle = d.title || '';
      out.liveStatus = Number(d.live_status) || 0;
      out.followers = Number(d.attention) || 0;
      out.ok = true;
    } else {
      out.roomError = r.json?.message || r.error || `http ${r.status}`;
    }
  }
  const target = out.requestedUid || out.roomUid;
  if (target) {
    const m = await http(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${target}`, { retries: 1 });
    const info = biliData(m, 'info');
    if (info) {
      out.uid = Number(info.uid) || target;
      out.uname = info.uname || '';
      out.face = info.face || '';
      out.verified = info.official_verify?.desc || '';
      out.ok = true;
    } else if (!out.roomError) {
      out.nameError = m.json?.message || m.error || `http ${m.status}`;
    }
  }
  // the point of the check: does that room actually belong to that uid?
  out.roomMatchesUid =
    out.requestedUid && out.roomUid ? out.requestedUid === out.roomUid : out.requestedUid || out.roomUid ? true : null;
  out.mismatch = out.roomMatchesUid === false;
  return out;
}


/**
 * Paste anything (space link, room link, X profile, YouTube handle, bare ids, a
 * bio paragraph) -> a complete talent row. Bare numbers are disambiguated by
 * asking Bilibili whether they answer as a live room and/or an uid, and the
 * display name is filled from the resolved anchor name when the user gave none.
 */
async function addFromText(http, talents, text) {
  const { parseTalentInput, classifyNumber, mergeTalent } = require('./parse');
  const parsed = parseTalentInput(text);
  const notes = [...(parsed.notes || [])];
  const rec = { ...parsed, talentsRef: undefined };
  delete rec.numbers;
  delete rec.unknown;
  delete rec.notes;

  const free = [];
  if (rec.biliUid) free.push('uid');
  if (rec.biliRoom) free.push('room');
  for (const n of parsed.numbers || []) {
    if (String(n) === String(rec.biliUid) || String(n) === String(rec.biliRoom)) continue;
    const asRoom = await inspect(http, { roomId: n });
    const asUid = asRoom.roomUid ? { uid: n, ok: asRoom.ok, uname: asRoom.roomUid === Number(n) ? asRoom.uname || '' : '' } : await inspect(http, { uid: n });
    const cls = classifyNumber(n, {
      asRoom: asRoom.roomUid || asRoom.roomTitle ? { roomUid: asRoom.roomUid, roomTitle: asRoom.roomTitle, uname: asRoom.uname } : null,
      asUid: asUid.uname ? { uname: asUid.uname } : null,
    });
    if (cls.kind === 'room' && !rec.biliRoom) {
      rec.biliRoom = n;
      notes.push(`${n} 是直播间号（主播 uid ${cls.roomUid || '?'}）`);
      if (!rec.biliUid && cls.roomUid) rec.biliUid = cls.roomUid;
    } else if (cls.kind === 'uid' && !rec.biliUid) {
      rec.biliUid = n;
      notes.push(`${n} 是空间 UID（${cls.uname}）`);
      if (!rec.name && cls.uname) rec.name = cls.uname;
    } else if (cls.kind === 'both') {
      notes.push(`${n} 同时能作为 UID 与房间号解析，已按 UID 记录，请确认`);
      if (!rec.biliUid) rec.biliUid = n;
    } else {
      notes.push(`${n} 未能在 B站查询到 UID 或直播间，已忽略`);
    }
  }
  for (const token of parsed.unknown || []) {
    if (!rec.xHandles.includes(token)) notes.push(`未识别的文本「${token}」（如果是 X 用户名，请用链接或 @用户名）`);
  }

  // auto-complete the companion id: UID -> room, room -> UID, and the display name
  const hy = await hydrate(http, { biliUid: rec.biliUid, biliRoom: rec.biliRoom, name: rec.name });
  if (hy.biliRoom && !rec.biliRoom) rec.biliRoom = hy.biliRoom;
  if (hy.biliUid && !rec.biliUid) rec.biliUid = hy.biliUid;
  for (const nt of hy.notes || []) notes.push(nt);
  if ((!rec.name || /^(B站 |监控 |\d)/.test(rec.name)) && hy.name) rec.name = hy.name;
  if (hy.face) rec.face = hy.face;

  // fill the name from Bilibili when nothing sensible was typed
  if (!rec.name) {
    const probe = await inspect(http, { uid: rec.biliUid, roomId: rec.biliRoom });
    if (probe.uname) rec.name = probe.uname;
    if (probe.roomUid && !rec.biliUid) rec.biliUid = probe.roomUid;
    if (probe.mismatch) notes.push(`注意：直播间 ${rec.biliRoom} 的主播是 uid ${probe.roomUid}，与填写的 UID ${rec.biliUid} 不一致`);
  }
  if (!rec.name && rec.xHandles[0]) rec.name = '@' + rec.xHandles[0];
  if (!rec.name && parsed.name) rec.name = parsed.name;
  if (!rec.biliUid && !rec.biliRoom && !rec.xHandles.length && !rec.youtubeHandle && !rec.youtubeChannelId && !rec.twitchHandle && !rec.missEvanId && !rec.qqChannel) {
    return { error: '没有识别出任何可监视的账号（支持 B站空间/直播间、X、YouTube、Twitch、猫耳FM、QQ 频道链接或数字 ID）', notes };
  }
  const merged = mergeTalent(talents, rec);
  if (merged.mergedInto && merged.mergedInto !== merged.row.key)
    notes.push(`已合并进现有条目「${merged.row.name}」（同一个 B站/X 账号）`);
  return { row: merged.row, updated: merged.updated, notes, talents: merged.talents };
}


/**
 * Fill the gaps of a talent row from Bilibili's own public endpoints:
 *   mid -> room id  : /room/v1/Room/getRoomInfoOld?mid=
 *   mid -> name/face : /live_user/v1/Master/info?uid=
 *   room -> mid      : /room/v1/Room/get_info (uid field)
 * This is what lets the watch-list be populated from a single channel id.
 */
async function hydrate(http, row = {}) {
  const out = { biliUid: row.biliUid ? Number(row.biliUid) : null, biliRoom: row.biliRoom ? Number(row.biliRoom) : null, name: row.name || '', face: row.face || '', notes: [] };
  if (!out.biliUid && !out.biliRoom) return out;
  // lookups are best-effort: a blocked/offline Bilibili must never break
  // paste-add, so every call is swallowed and simply leaves the field empty
  const tryHttp = async (url, opts) => {
    try {
      return await http(url, opts);
    } catch (e) {
      out.partialError = e.message;
      return { ok: false, status: 0, text: '', json: null, headers: {} };
    }
  };
  if (!out.biliRoom && out.biliUid) {
    const r = await tryHttp(`https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=${out.biliUid}`);
    const d = biliData(r);
    if (d && (d.roomid || d.room_id)) {
      out.biliRoom = Number(d.roomid || d.room_id);
      out.roomTitle = d.title || '';
      out.roomLive = Number(d.live) || Number(d.room_status) || 0;
      out.notes.push(`直播间自动填为 ${out.biliRoom}`);
    } else {
      out.notes.push('该 UID 没有正在直播的房间（或房间未公开）');
    }
  }
  if (!out.biliUid && out.biliRoom) {
    const r2 = await tryHttp(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${out.biliRoom}`);
    const d2 = biliData(r2);
    if (d2 && d2.uid) {
      out.biliUid = Number(d2.uid);
      out.notes.push(`房间归属 UID ${out.biliUid}`);
    }
  }
  if (out.biliUid && (!out.name || /^B站 |^监控 |^\d+$/.test(out.name))) {
    const m = await tryHttp(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${out.biliUid}`);
    const info = biliData(m, 'info');
    if (info && info.uname) {
      out.name = info.uname;
      out.face = info.face || out.face;
      out.verified = (info.official_verify || {}).desc || '';
      out.notes.push(`名称自动填为「${info.uname}」`);
    } else {
      const sp = await tryHttp(`https://api.bilibili.com/x/space/acc/info?mid=${out.biliUid}`);
      const sd = biliData(sp);
      if (sd && sd.name) {
        out.name = sd.name;
        out.face = sd.face || out.face;
        out.notes.push(`名称取自空间资料「${sd.name}」`);
      }
    }
  }
  return out;
}

module.exports = { TALENTS, hydrate, addFromText, deriveAccounts, mergeAccounts, resolveAccount, inspect, handle };
