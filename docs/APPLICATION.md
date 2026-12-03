# やーちゃん monitor — application documentation

Version documented: **1.6.9** (Android versionCode 38). Source of truth for behaviour is the
code plus its 266 offline tests; this document explains how the pieces fit, where each
decision lives, and which parts are verified versus assumed.

- End-user guide (Chinese, install + settings walkthrough): `../app-builds/README-使用说明.md`
- Engineering changelog per version (English): `../README.md`
- WebView/APK packaging: `android.md`

## Contents

1. [What the application does](#1-what-the-application-does)
2. [Process model and layers](#2-process-model-and-layers)
3. [Source map](#3-source-map)
4. [Adapter contract](#4-adapter-contract)
5. [Per-platform behaviour](#5-per-platform-behaviour)
6. [Data model](#6-data-model)
7. [Persistence and integrity](#7-persistence-and-integrity)
8. [Configuration reference](#8-configuration-reference)
9. [Talents and account derivation](#9-talents-and-account-derivation)
10. [Polling, windows and coverage](#10-polling-windows-and-coverage)
11. [Notification pipeline](#11-notification-pipeline)
12. [Telegram delivery (two senders)](#12-telegram-delivery-two-senders)
13. [Time handling](#13-time-handling)
14. [QQ capture paths and self-echo defence](#14-qq-capture-paths-and-self-echo-defence)
15. [Electron main process](#15-electron-main-process)
16. [Renderer](#16-renderer)
17. [Web and Android portability](#17-web-and-android-portability)
18. [Build, test and release](#18-build-test-and-release)
19. [Verification assets](#19-verification-assets)
20. [Troubleshooting index](#20-troubleshooting-index)
21. [Known limitations](#21-known-limitations)

## 1. What the application does

A single-user监视器 for a set of VTuber accounts ("talents"). It watches seven content sources,
merges them into one local archive, and pushes alerts to the user's desktop, phone, or Telegram.

| Source | `source` key | What it detects | Auth needed |
| --- | --- | --- | --- |
| Bilibili dynamics | `bilibiliDynamic` | new 动态 / 转发 / 预约 / videos | none for the space feed, cookies improve depth |
| Bilibili live rooms | `bilibiliLive` | 开播 / 下播, title, viewers, cover | none |
| X (Twitter) | `twitter` | new posts, images, metrics | logged-in embedded browser (recommended), or cookie/API |
| YouTube | `youtube` | new videos, 社区帖子, live start/end | none |
| Twitch | `twitch` | live start/end via channel page | desktop browser; login may be needed |
| MissEvan 猫耳FM | `missevan` | new 声音/剧集/音单, live room state | none |
| QQ 频道/消息 | `qq` | chat messages (push-only source) | bot credentials, local bridge, or clipboard |

Outward behaviour: desktop notifications, a Material 3 feed UI (list + grid), a live board,
Telegram bot alerts with commands, phone forwarding (ntfy / pushover / webhook / telegram),
a LAN mobile reader, and JSON export. Inward behaviour that dominates the code: fighting
platform rate-limits and shape changes, keeping timestamps honest, and never silently losing
the archive.

Non-goals: it is not a multi-user server, not a scraper framework, and not a downloader.

## 2. Process model and layers

```
┌────────────────────────── Electron ──────────────────────────┐
│ main (src/main, 1.7k LOC)                                     │
│  ├─ Manager (src/core/manager.js)  ← the whole engine         │
│  ├─ Store         settings/state/items + backups              │
│  ├─ browserSession  hidden WebContents per partition (persist:x│
│  │                   /persist:bilibili) used by adapters      │
│  ├─ mobileServer  LAN HTTP reader + /qq push sink (:8790)     │
│  ├─ TelegramBot   long-poll getUpdates + commands + alerts    │
│  ├─ Forwarder     phone push (ntfy/pushover/webhook/telegram) │
│  └─ ipcMain       ~40 channels, see §15                       │
│ renderer (src/renderer, 3.0k LOC) — vanilla DOM, no framework │
└───────────────────────────────────────────────────────────────┘
      │ npm run web:build (esbuild, shims)           │ npm run web:ui
      ▼                                              ▼
 src/web/out/engine.js (7.3k lines bundle)   app-web/ → Capacitor → APK
```

Design rules that the code follows:

* `src/core/*` and `src/adapters/*` are **platform-agnostic**: no Electron, no Node-only APIs
  at module scope, and every side-effecting dependency (`http`, `browser`, `log`, `store`) is
  injected. This is what allows one engine to run in Electron, in a plain browser bundle, and
  inside an Android WebView.
* The renderer never talks to a platform API directly; it goes through `api.*` → IPC → Manager.
* Adapters never notify. They return items; `Manager.accept()` plus `notifyRules.decide()`
  decide what is new and what deserves an alert, so alert policy stays in one place.

## 3. Source map

Measurements from v1.6.9 (`wc -l`):

| Path | LOC | Responsibility |
| --- | --- | --- |
| `src/core/manager.js` | 1437 | orchestration: scheduling, windows, cursors, resync, dedupe, live state machine, status reporting |
| `src/core/telegram.js` | 739 | Telegram client, commands, alert card builder (`alertCaption`), photo upload |
| `src/adapters/youtube.js` | 696 | channel resolution, RSS + innertube, live probe, community posts |
| `src/adapters/bilibiliDynamic.js` | 549 | space feed parsing, cursor split, opus/attachments |
| `src/adapters/twitter.js` | 526 | 5-strategy ladder (browser/graphql/api/syndication/rss) |
| `src/adapters/missevan.js` | 468 | dramas/albums/audio feeds + live room discovery |
| `src/adapters/qqChannel.js` | 346 | bot REST / gateway / bridge / clipboard ingestion |
| `src/core/talent.js` | 344 | talent table → per-source account lists, renaming, re-attribution |
| `src/core/store.js` | 335 | atomic JSON persistence, rotation, quarantine, integrity report |
| `src/core/config.js` | 319 | defaults + validation + migration |
| `src/core/util.js` | 312 | HTTP wrapper (proxy, retries, cookie handling), XML/HTML helpers |
| `src/core/qqGateway.js` | 297 | QQ official websocket gateway |
| `src/core/forwarders.js` | 280 | phone push providers; Telegram photo ladder |
| `src/core/timefmt.js` | 202 | epoch normalisation, China-time formatting, relative labels |
| `src/main/browserSession.js` | 188 | hidden browser windows, scripted page reads |
| `src/core/history.js` | 176 | 「载入更早」 paging engine |
| `src/adapters/bilibiliLive.js` | 175 | room status probe, start/end/duration bookkeeping |
| `src/adapters/twitch.js` | — | desktop browser channel status and live transitions |
| `src/core/parse.js` | 161 | robust JSON-ish extraction for hostile HTML/JS payloads |
| `src/main/mobileServer.js` | 157 | LAN reader + QQ push endpoint |
| `src/main/qqBridge.js` | 140 | local HTTP bridge (`:8789`) the Windows helpers POST to |
| `src/main/safeWin.js` | 96 | window creation guards (size/state restore, `test/safewin.test.js`) |
| `src/main/notifier.js` | 57 | desktop `Notification` wrapper (silent/on-click focus) |
| `src/preload/preload.js` | 51 | the only Electron surface the renderer may call |
| `src/core/qqClip.js` | 149 | clipboard capture of QQ messages |
| `src/renderer/app.js` | 2685 | entire UI (feed, live board, settings ①–⑮, diagnostics) |
| `src/renderer/styles.css` | 549 | Material 3 tokens + components |
| `src/main/main.js` | 1111 | bootstrap, window/tray, IPC registry, alert router, injected http |
| `test/*.test.js` | 5374 | 266 offline tests |
| `scripts/*.js` | 1713 | bundling, signing/staging, verification harnesses |


## 4. Adapter contract

An adapter is a plain module object. Required and optional members, as consumed by `Manager`:

```js
module.exports = {
  source: 'twitter',            // key into settings and into item.source
  label: 'X (Twitter)',         // shown in the sidebar
  kind: 'posts' | 'live' | 'both' | 'push',
  icon: '𝕏',
  history: true,                // supports paging at all
  historyHow: '…',              // human sentence used in the 回溯 column
  pushOnly: true,               // (qq) one shared listener, not one job per account
  async check(ctx) { … },       // one poll
  async loadOlder(ctx) { … },   // optional: move the backfill cursor one chunk older
};
```

`check(ctx)` returns `{ items, detail, hint?, ok?, resyncNote?, strategy?, tried? }`:

* `items` — array built with `makeItem()` (§6). Returning items whose `id` already exists is
  fine: `accept()` treats it as a refresh, not a duplicate alert.
* `detail` — one-line status shown in the sidebar and in the sync table (「13 条推文 · browser」).
* `ok:false` marks the pass as failed even when no exception was thrown (risk control,
  unparsable shape) so the UI cannot label a failure as「正常」.
* `hint` is the remediation text; `tried` is the per-strategy failure trail (X, YouTube, 猫耳).

`ctx` is assembled by `_checkAccount()`/`_resyncAccount()` and always contains:

| key | meaning |
| --- | --- |
| `source`, `cfg`, `account` | config section, plus this account merged into `cfg.account` |
| `days` | window this run must cover (polling: `general.backfillDays`; resync: the requested days) |
| `http` | injected fetcher: proxy-aware, retries, returns `{ok,status,json,text,body,headers}` |
| `state` | **per-account** object `stateFor(source, account.key ‖ 'default')` — cursors, live flags, caches |
| `browser` | `{available, read(url,{waitSelector,script,scroll,partition})}` from `browserSession` |
| `bilibiliCookies`, `bilibiliHasAuth`, `xHasAuth` | credential availability, so adapters can pick strategies |
| `qqBridge`, `gateway`, `clip` | QQ ingestion channels |
| `log(msg)` | routed into the app log with a `[source/sync]` prefix |

Adapters must not: throw away `state` writes (they are persisted), call `notify` (see §11),
or use Node APIs — no adapter references `fs` or `Buffer`. The only Node-bound module in
`src/core` is `store.js`, which the bundler keeps `external`
(`scripts/build-web.js`: `external: ['fs','path','os','crypto','electron']`) because a web/
Android host injects a `WebStore` instead; `scripts/webview-check.js` fails the build if
anything else reaches for them.

## 5. Per-platform behaviour

**bilibiliDynamic** — `x/polymer/web-dynamic/v1/feed/space`. Polling always reads the head
page (`offset:''`, `page:1`); the backfill cursor lives in separate keys (`historyOffset`,
`historyPage`) because sharing one cursor made the poll follow the backfill and report「0 条」
for hours. Parses id/text/attachments (`opus` cards, live reservations, videos), detects
response-shape changes (`shapeShifted`) and surfaces them instead of silently yielding zero.
`pub_ts` is read as China wall time. A dynamic that announces 开播 triggers `liveFastLane()`
which re-polls `bilibiliLive` immediately (20 s cooldown) so 开播 alerts arrive in seconds
rather than one interval later.
Images come from opus-level `pics` (or legacy `summary.pics`), draw items, replay
`archive.cover` (or legacy `pic`), and browser-scraped media. Protocol-relative URLs
are converted to HTTPS before rendering.
Custom emoji from rich-text nodes are kept separately as `extra.emojis` and rendered
inline, not treated as post photos. Browser media extraction excludes emoji and avatars.
The browser reader waits for cards rather than an empty feed container, captures before
scrolling and after each viewport step, and merges captures by string ID within that page
load. Dynamic polling accepts, persists and publishes each account's new items as soon as
its check finishes, without waiting for other accounts or automatic history backfill.
Click-only cards may have no permalink anchor. Their string ID is read from the card's
own loaded Vue props/data or DOM ID attributes, without requesting an API. Canonical
feed data is passed through the existing item parser, retaining text, cover and publish
time; an account mismatch is rejected and the card's ID takes precedence over quoted links.
Sync reports preserve a first-page parsing failure alongside the browser-only history
limitation instead of replacing the actual failure with the backfill explanation.
Video posts are read from the dynamic feed only; there is no separate upload-page check.
Previously saved upload-page identities remain usable to avoid duplicate notifications.
The ordinary polling window skips newly fetched out-of-window items; it does not delete
saved records. Its logs explicitly distinguish this filter from calendar-day cleanup.

**bilibiliLive** — `room/v1/Room/get_info`. Emits `live_start` / `live_end` and
maintains `state.live`, `state.startedAt`, `state.lastCover`. `live_time` is parsed as China
time (treating it as UTC produced alerts claiming a stream started 8 hours in the future).
End detection is detection-based: if the app was closed during 下播 there is no true end
stamp, so the item carries `endApprox`/`endUnknown` and the card prints「最后确认直播中 …
（实际结束未监测到）」. Covers are cached (`lastCover`) precisely because the API stops
returning `user_cover` once a room goes offline — without the cache, end alerts are text-only.
When `user_cover` is empty, the live-room `keyframe` preview is used and cached instead.
Hidden browser windows are muted. A browser live-room read blocks common playback URL
and media requests for that hidden webContents only, then navigates away after extraction.
The visible login window and room metadata requests are unaffected; unrecognized playback
requests cannot be guaranteed blocked if the site changes its player.

**twitter** — strategy ladder, ordered `browser → graphql → api → syndication → rss` (v1.6.7),
because the logged-in embedded browser is the only reliably fresh anonymous-free source;
the loop also refuses to treat "returned something" as success when every returned tweet is
older than the window (`staleResults`, then labels the result `staleOnly`). GraphQL path walks
`UserByScreenName` → `UserTweets` cursors; syndication caches a 429 penalty (`syndicateUntil`).
`accounts` come from the talent table (`xHandles`, `!`-prefixed rows disabled, `|显示名` suffix).
The hidden reader shares the login window's `persist:x` session and disables background
throttling. It captures posts before scrolling and after each pass, retaining posts that X
removes from its virtualized timeline. Login and retry screens are reported explicitly instead
of being treated as a missing tweet selector.
Media extraction includes photos and video posters. The configured network proxy applies to
both persistent login/scraping sessions and the main window's default session, which loads
timeline images; it is applied before the window loads and awaited when settings change.
The browser reader also captures link-preview/quoted-post media, emoji `alt` text, and
expanded external URLs. It waits for the initial card to hydrate, scrolls by viewport-sized
steps, and retains the fullest text/media capture for each post. Grid cards show the full body
instead of silently clipping later lines; list cards retain their expandable layout.
Empty and nested quote-layout wrappers do not add blank lines. Existing archived X posts
also display at most one blank line between paragraphs, without truncating their text.

Backfill is deliberately **not** bound to the poll strategy (v1.6.10): `state.strategy` records
what the last poll used, and a browser poll has no cursor, so trusting it made a 60-day sync
stop after one screenful with「当前策略 browser 不支持向更早翻页」while session cookies were
available. `loadOlder()` now picks a cursor-capable mode itself (cookies → `graphql`,
bearer → `api`, else the unsupported message) and resolves `rest_id` if history runs before any
GraphQL poll. Both callers share `graphqlPageItems()`/`ensureRestId()` — the history branch had
its own outdated walker looking for `content.tweet`, which parsed 0 tweets from the very payload
the poll parsed fine.

**youtube** — needs a channel identity: `account.channelId` / UC-shaped key first, then
`state.channelId` only when it agrees with that account (and with `state.channelHandle`), and
an optional one-time handle→id verification per handle. This precedence is a bug fix: the
cache used to win, so every talent served the first talent's videos. Emits `video`, `post`
(community posts, flagged approximate) and `live_start`/`live_end` via a player probe.
Non-`UC`+22 ids are treated as paste damage.
Live-page video candidates must belong to the channel's RSS feed or have matching player
channel metadata; a manifest alone is not enough. An unverifiable candidate preserves the
last live state and reports a warning. A persisted live state proven to belong to another
channel is cleared without emitting a false end event. Live cards never borrow another
video's thumbnail.
Video RSS descriptions are omitted, including livestream archives. Existing saved video
descriptions are hidden in the feed; titles, thumbnails, timestamps, metrics and links remain.
The feed hides description bodies on all `video` cards, not only YouTube.
Community-post text, live-event stream titles and short history duration labels are retained.

**missevan** — three feeds (`/api/v2/album/{id}` style) plus live-room monitoring: the room id
comes from `talent.missEvanRoom`; if missing, `discoverRoom()` sweeps `open/list` pages
(throttled 30 min) and matches `creator_id`.

**qq** — see §14.

## 6. Data model

One merged feed of `Item` objects (`src/core/item.js`):

```js
{
  id,                  // `${source}:${accountId}:${nativeId}` — dedupe key
  source, accountId, accountLabel,
  talent,              // talent key, filled from the talent table (see §9)
  kind,                // 'post' | 'video' | 'audio' | 'album' | 'drama'
                       // | 'live_start' | 'live_end' | 'reserve' | 'forward'
  title, text, url, author, avatar,
  images,              // https urls, max 4
  ts,                  // ms epoch, always normalised (§13)
  metrics,             // { likes, reposts, comments, views, online }
  live,                // boolean "this row is about a live stream"
  extra,               // source-specific; live rows keep startTs/endTs/durationMin/
                       // endApprox/roomId/handle/channelId/timeUnknown
  read, starred        // user state, mutated only by the renderer
}
```

`makeItem()` guarantees: `ts` in ms, `id` derived from `nativeId` (else a hash of url/text),
`images` filtered to http(s), and never a `NaN` metric. `live: true` rows are exempt from the
"nothing new" logic since they describe transitions, not content.

## 7. Persistence and integrity

`src/core/store.js` writes three JSON documents into `DATA_DIR`, which is
`process.env.YW_DIR ‖ path.join(app.getPath('appData'), 'yachan-watch')` (the Windows path is
therefore `C:\Users\<you>\AppData\Roaming\yachan-watch\`) — note it is `appData`, **not**
Electron's `userData`, so the archive survives an app rename: `settings.json`, `state.json`,
`items.json`.

Policy, all of it exercised by `test/store.test.js`:

1. **atomic write**: temp file → `fsync` → `rename`, so a crash cannot truncate the archive;
2. **pre-write rotation**: `.bak1 → .bak2`, current → `.bak1`;
3. **post-write recovery point**: a good snapshot is taken *after* a successful write, so the
   backups never hold an already-bad document;
4. **quarantine instead of overwrite**: a file that fails to parse is renamed
   `<name>.corrupt-<epochMs>` before a fallback is written;
5. **shrink guard**: an incoming `items`/`state` payload far smaller than what is stored is
   refused (protects against a partial-write or code bug wiping history);
6. **ENOSPC handling**: a full disk marks the store read-only and reports it rather than
   dying inside a rename;
7. `integrityReport()` exposes `{ corruptionSeen, lastWriteAt, itemCt, backups }` to
   IPC `app:integrity` so the UI can show「档案健康」.

`items.json` is a ring buffer capped by `general.maxItems` (newest first). Nothing else keeps
history: backfilling older than the cap is not recoverable, which is why resync never deletes.


## 8. Configuration reference

Defaults from `src/core/config.js`; the renderer edits the same shape (`settings:set` IPC).

**general** — `notifications:true` `sound:true` `notifyOnPosts:true` `notifyOnLive:true`
`notifyOnUpload:true` `quietHours:{enabled:false,from:'23:00',to:'07:00'}`
`keywordAlerts:['配信','直播','LIVE','ガチャ','緊急']` `onlyMentions:false`
`minimizeToTray:true` `startHidden:false` `autostart:false` `maxItems:600` `theme:'light'`
`fontScale:110` `density:'comfortable'` `backfillDays:7` `historyChunkDays:0` `historyAutoPull:false`.
Live-transition switches `notifyOnLiveStart` / `notifyOnLiveEnd` / `liveEndQuietHours` /
`liveEndSilent` are deliberately **not** in DEFAULTS: the rules read them as `x !== false`, and
the 设置③ switches write them, so all four behave as ON until the user turns one off and only
appear in `settings.json` after that (§11).

**Per-source sections** share `enabled`, `intervalMs`, `accounts[]`, plus:

- `bilibiliLive 45000 ms`, `bilibiliDynamic 180000 ms`, `twitter 120000 ms`,
  `youtube 120000 ms`, `missevan 300000 ms`, `qq intervalMs:0` (push-driven).
- `twitter`: `strategy:'auto'`, `bearer`, `authCookie`, `ct0`, `rssUrl`.
- `youtube`: `channelId`, `handle`, `notifyUploads`, `liveStrategies:['live_stream','innertube','html']`.
- `missevan`: `strategy`, `pageSize:30`.
- `bilibiliDynamic`: `strategy`.

`accounts[]` is normally **derived** from the talent table (§9); rows may be added manually as
`!key|显示名` strings in several settings fields (`!` prefix = disabled row).

**browser** — `enabled:true` (hidden sessions for X/Bilibili reads), `autoHeal:true`
(re-login detection), `bilibiliCookies`.

**network** — `proxy:''` (e.g. `http://127.0.0.1:7890`, applied to every adapter request and to
Telegram), `testTargets[]` used by 设置→网络「测试连通性」(`net:test`).

**telegram** (`telegram.*`, behaviour only; credentials live in `forward.telegramToken/Chat`) —
`alerts:false` `commands:true` `urgentOnly:true` `silent:false` `preview:false`
`pollTimeout:25` `apiBase:'https://api.telegram.org'` `allowChats:[]` `bootstrap:true`.
`urgentOnly` is why a user can see 开播 alerts but not 动态 alerts.

**forward** — `enabled:false` `provider:'ntfy'` (`ntfy|telegram|pushover|webhook`)
`server` `topic` `ntfyToken` `telegramToken` `telegramChat` `telegramPhoto:true`
`telegramPreview:true` `telegramNoPreview:false` (legacy alias) `pushoverApp` `pushoverUser`
`webhookUrl` `webhookToken` `sendLive/sendPosts/sendVideos:true` `maxPerMinute:8`.

**mobile** — `enabled:false` `port:8790` `token:''` (`token` empty ⇒ binds 127.0.0.1 only).

**qq** — `mode:'bridge'` (`bridge|bot|clip`), `bridgePort:8789`, `bridgeToken`, `botAppId`,
`botSecret`, `intents`, `sandbox`, `sessionUrl`, `guildIds`, `channelIds`, `clipPollMs:1200`,
`clipMinLen:4`, `clipMaxLen:2000`, `clipRequireKeyword:true`, `clipKeywords:[]`,
`clipIgnore:['密码','password','验证码']`.

Validation is `normalize()`/`applyEdits()` in `src/core/config.js`, applied on every save and
at load, so hand-edited JSON cannot put the engine into an impossible state:

| field | rule |
| --- | --- |
| `general.maxItems` | 50–5000 (default 600) |
| `general.backfillDays`, `historyChunkDays` | `clampDays()` → 1–365; `historyChunkDays` falls back to `backfillDays` when falsy |
| `<source>.intervalMs` | ≥ 15 000 ms, except `qq` which is push-based (`min 0`, kept at 0) |
| `mobile.port` | 1024–65535 |
| `<source>.accounts` | **always rebuilt** as `mergeAccounts(deriveAccounts(talents), legacy)` filtered to enabled rows, then de-duplicated by `key/username/mid/roomId` — two people pointing at one account collapses into a single entry whose label keeps both names (`A / B`) |
| `talents[]` | `dedupeTalents()`, `enabled` defaulted true, `xHandles` stripped of `@` and of empties |

`cfg.mobile.port` binding: `mobileServer.listen(port, token ? '0.0.0.0' : '127.0.0.1')`, i.e. an
empty token keeps the reader loopback-only.

## 9. Talents and account derivation

`settings.talents[]` is the single roster; every account list is derived from it
(`src/core/talent.js`):

```js
{ key:'yahchan', name:'やーちゃん', enabled:true,
  biliUid:1377545740, biliRoom:25760587,
  xHandles:'yahchan88,yaaahchan888',
  youtubeHandle:'@Ya-chan', youtubeChannelId:'UC5k7bnD…',
  missEvanId:37680929, missEvanRoom:869215180,
  qqChannel:'' }
```

`deriveAccounts(talents)` maps that to `{ bilibiliDynamic:[{key,mid,label,talent}],
bilibiliLive:[{key:room,roomId,…}], twitter:[{key:username,username,…}],
youtube:[{key:channelId||handle,channelId,handle,…}], missevan:[…], qq:[…] }`.

Two consistency mechanisms exist because renaming/merging people happened in practice:

* `mergeAccounts()` — when a stored account label matches the auto-generated shape
  (`derivedTailOf()`), the derived label wins, so renaming a talent in 设置② propagates to the
  sidebar instead of keeping「新艺名」forever.
* `reattributeTalents()` — at boot, rewrites `item.talent` for archived rows using the current
  roster, so cards and colours follow renames; logs「已为 N 条历史条目补上人员归属」.
* `warnSharedChannels()` — logs when two talents were given the same uid/channel, which is how
  one person's content appears under another's name.

`talent:add` (IPC) accepts a pasted URL (`space.bilibili.com/…`, `live.bilibili.com/…`,
`x.com/…`, `youtube.com/@…`, or a bare number) and classifies it; `talent:inspect` probes the
identity back (room exists? channel exists?) before saving.

## 10. Polling, windows and coverage

`reschedule()` owns `setTimeout` per source; `enabledSources()` filters by `enabled` +
non-empty accounts. One pass per source, accounts **in parallel** (`Promise.all`, no
serialising await) because a 12-account X sweep at 4 s each would exceed the interval.

Windows:

* Every write goes through `_window(list, runDays)` — rows older than the floor are counted as
  `窗口外` and not inserted, but never deleted. `extra.timeUnknown` rows always survive, flagged.
* `fillWindow()` runs after a poll when the archive does not yet reach the floor: it pages via
  `loadOlder` in `general.historyChunkDays` steps (bounded by `RESYNC_MAX_PAGES`).
* **Coverage is measured, not guessed.** `windowStatus()` separates `frontierTs` (how far our
  paging walked) from `storedOldest` (what is really in the feed) — conflating them made the
  sidebar claim「现至 2021年」for years after those rows were trimmed by `maxItems`.
* `state.windowDaysApplied` / `windowCoveredAt` record which window a coverage claim belongs to.

`resync(source, {days})` (§ forced sync in the UI, `/sync` in Telegram): clears incremental
cursors via `resetCursors()` (`CURSOR_KEYS`: `sinceId,lastId,maxId,offset,historyOffset,
historyPage,latestOffset,feedHasMore,page,pageCursor,historyToken,historyCursor,historySeen,
historyOlderThan,…`), then per account pulls the newest page plus `loadOlder` sweeps down to
the floor, inserting with `mergeItem()` which **bypasses the `seen` filter** so previously
dropped rows come back. Live sources are exempt from the `resyncing` freeze, otherwise a 开播
during a 60-day backfill would be swallowed. Results are reported per source/account with
`{fetched, added, refreshed, outside, pages, covered, oldest, newestSeen, note, errors}`.
Since v1.6.9 `fetched` counts everything an adapter returned and `outside` is the dropped
subset; `covered` additionally requires `fetched > 0`, and a short walk names the date reached.
Since v1.6.10 an exhausted timeline (`hasMore:false` from the platform) also counts as
`covered`, phrased as「已到该账号最早内容（翻到 <date>），近 N 天窗口已完整覆盖」- a source that
proves nothing older exists is not the same as a sweep that stopped early, and showing ✗ there
blamed the app for an inactive account.

## 11. Notification pipeline

```
adapter.check() → accept(items) → for each fresh item:
    notifyRules.decide(item, general, now)  →  {send, urgent, silent, important, reason}
        ├─ desktop Notification (main.js alert router)
        ├─ Manager.mirror() → Forwarder (phone)
        └─ TelegramBot.sendAlert() (when telegram.alerts && not duplicated by forwarder)
```

`decide()` gates: master `notifications`, per-kind switches (`notifyOnPosts`,
`notifyOnLive`+`notifyOnLiveStart`, `notifyOnLiveEnd`, `notifyOnUpload`), `onlyMentions`,
keyword urgency, and quiet hours — with the deliberate asymmetry that a `live_end` may bypass
quiet hours when `liveEndQuietHours:false` and is delivered `silent:true, important:true`
("log it, wake me only if I said so"). `titleFor(item, who)` produces the desktop title
(`🔴 开播 · 名`, `⏹ 下播 · 名`, `▶️ 新视频 · 名`, `📝 新动态 · 名`).

`liveEndLine()` formats the session honestly: `（11/28 21:00 - 11/28 22:30 · 1 小时 30 分）`,
or, when the exact end was never observed, `（开播 …，最后确认直播中 …（实际结束未监测到））`
— no invented duration.

`publish(fresh)` fans events out and `liveFastLane(fresh)` jumps the live poll when a dynamic
announces 开播 (`isSelfEcho` guards the loop, §14).


## 12. Telegram delivery (two senders)

There are **two independent code paths that can post to Telegram**, and their
interaction caused a user-visible bug (v1.6.8):

| | path | used when | capabilities |
| --- | --- | --- | --- |
| A | `core/telegram.js` `TelegramBot.sendAlert()` | `telegram.alerts` **and** forwarder is not Telegram | generated image card, commands, chat migration |
| B | `core/forwarders.js` provider `telegram` | `forward.enabled && forward.provider==='telegram'` | same image card when `forward.telegramPhoto` is enabled |

On desktop and in the web/Android host, all alert kinds are rendered locally as a PNG
containing the author, event, source, post title and text, and applicable live timing.
Telegram receives that image via `sendPhoto` with a short caption containing the event
type, author and original link (for example, `【直播开播】 Kanoa` followed by the room URL).
The event label is shared with the card heading, so the alert's nature is visible without
opening the image; post bodies are not repeated in the caption.
The source appears beneath the name; the footer shows post publication time instead
of repeating the source, marks approximate or unknown times, and retains live timing.
Cards use an available profile avatar, falling back to the name initial. Bilibili live
avatars come from already-loaded room metadata and can be retained through stream end;
YouTube avatars are taken from community posts only when the author channel matches.
Notifications may also reuse an archived Bilibili dynamic avatar for the exact same
configured talent. No extra Bilibili API request is made for avatars. Missing or
unavailable avatars fall back to the initial.
Custom Bilibili emoji in post text are fetched from Bilibili's image hosts and drawn
inline on both Telegram card paths. Failed or unsupported images retain their text
codes and are logged; at most 32 distinct codes are loaded per card.
The first available post image or live cover is embedded in the card; use the link for
other media or video. Cards are limited to 96 body lines, with an explicit truncation
notice directing readers to the original. Generation or upload failures are logged and
reported as failures rather than silently sending a long text message.

The Telegram forwarder's `telegramPhoto:false` setting retains its text-only format.
The Node-only headless host has no canvas renderer and logs that it uses the previous
cover/text delivery format. Telegram command replies remain text. A photo message does
not carry a separate link preview card.

Bot extras: `getUpdates` long-poll loop with `pollTimeout`, offset persisted in
`state.json` (so a restart does not replay commands), per-chat allowlist (`allowChats`,
`bootstrap` for first-contact pairing), `migratedChatId()` handling when a supergroup is
upgraded (the old id stops working and the `migrate_to_chat_id` field says where it went), and
commands `/status` `/now [来源]` `/sync [天数] [来源]` `/latest [条数]` `/mute N` `/help`
and `/monitors [page]`, `/monitor_add <link>`, `/monitor_remove <link-or-source:key>`.
Monitor management requires a configured Telegram chat ID or allow-list; bootstrap
access alone cannot change or list monitors. Bilibili, X, YouTube, Twitch and
MissEvan accounts are supported; configure QQ channels in the application.
Removal affects one link, not the person's other links. Adding a Bilibili link may
also discover its companion profile or room. A disabled source must be enabled
in settings before it is polled. Android WebView command polling is not reliable
while the app is backgrounded.
(alias map `x|bili|yt|qq|ms`).

## 13. Time handling

`src/core/timefmt.js` exists because the platforms are inconsistent:

* `parseEpochLike()` / `normTs()` accept seconds, ms, µs and ns epochs (distinguished by
  magnitude), ISO strings, Bilibili's `YYYY-MM-DD HH:MM:SS`, and `刚刚/x分钟前` text — the µs/ns
  cases had stored dates in the year 56000.
* `cnTime()` parses wall-clock strings **as Asia/Shanghai** regardless of machine locale.
  Appending `Z` to `live_time` was a real bug (+8 h, streams that had not started yet).
* `fmtCN(ts)` renders `2026年11月27日 16:54`; `rel()` renders `7 小时前` with thresholds for
  `即将开始` / `预约中` so a future reservation is not labelled as started.
* Anything the source cannot date is stored with `extra.timeUnknown` and shown without a
  fake timestamp (single-timestamp rule in the UI, §16).

## 14. QQ capture paths and self-echo defence

QQ has no clean read API, so three modes (`qq.mode`) feed the same `ingest()` entry point:

1. **bridge** (default): a companion listens on `127.0.0.1:8789` (`POST /qq` also exists on the
   mobile server) and pushes messages captured out-of-band. Windows helpers
   `qq-watch-toast.ps1` / `qq-watch-uia.ps1` are packaged with the desktop app for
   notification-tray/UIA capture and can be extracted from Settings.
2. **bot**: official app credentials — `qqGateway.js` implements the websocket handshake
   (`intents`, `sandbox`) plus REST paging; restricted to channels the app owns.
3. **clip**: clipboard polling (`clipPollMs`) with length bounds and
   `clipKeywords`/`clipIgnore` filters, so passwords and 验证码 are never archived.

Because the app's *own* Telegram/desktop messages were landing in the clipboard and being
re-ingested, producing an infinite alert loop, three layers prevent it: a shared marker
vocabulary (`uiLabelPatterns()`), `isSelfEcho()`/`isSelfCopy()` rejecting text that matches
notification titles (`🐧 QQ 频道 · X`, `X · B站动态`, …), and `purgeSelfCaptured()` at boot which
removes already-archived echoes.

On Windows, `start-qq-bridge.bat` launches `scripts/qq-watch-bridge.ps1`, which reads
the saved bridge port/token, verifies the local listener, and chooses an explicit QQ account
before running the UIA watcher. `-DryRun` previews without ingestion, `-ListTypes` checks
accessibility, and `-CheckOnly -Account <key>` validates configuration/listener health.
No bot registration or API credentials are required. Settings are never rewritten by the
launcher. UIA uses QQ process identity rather than window-title substrings, ignores offscreen
controls and editable draft fields, and retries failed posts instead of marking them delivered.
Only visible accessible text is captured. Single-window capture selects one QQ window;
`-MultiWindow` maps each visible window handle to its own monitored account (0 skips).
Identical text is deduplicated per window/account, not across channels. Keep target chats
in separate visible windows and restart when their windows are recreated or switch chats;
unopened/background channels are not captured. Routing has fixture coverage, not live QQ
multi-window verification.

Both UIA and toast helpers return UTF-8 bytes as one `byte[]` object, preventing PowerShell
pipeline enumeration from uploading a space-separated byte list. The bridge rejects
malformed `application/json` requests explicitly, while retaining plain-text intake.
Previously archived numeric `raw` entries are left intact rather than silently deleted.

## 15. Electron main process

`src/main/main.js` (1111 lines) responsibilities:

* **window & tray**: standard window created through `safeWin.js`, `minimizeToTray`, `startHidden`, `autostart`
  (via `app:setLoginItemSettings`), single-instance lock, `open:external` guarded to http(s).
* **alert router**: `notifyRules.decide()` → `Notification` (silence on muted/quiet hours) →
  manager fan-out (`mirror`), plus `notify:test`.
* **`electronRawRequest`**: the injected `http` — Node `net`/`https` with `proxy` from
  `network.proxy`, cookie header assembly, redirect policy, `raw:true` returning `body` bytes
  (used for image uploads), size caps, and timeouts. Every adapter request goes through it.
* **network**: `applyNetwork()` pushes proxy/TLS settings; `net:test` walks `testTargets` and
  translates Node errors (`ECONNREFUSED`, `ETIMEDOUT`, `ERR_TLS_*`, 412/429) into Chinese hints.
* **browser sessions**: `browser:login` opens a visible window on a **persist partition** so the
  login survives restarts; `browser:status` reports which cookies were picked up
  (`xAuth()`, `bilibiliAuth()`); a periodic cookie harvest feeds the cheap API strategies.
* **IPC channels** (`ipcMain.handle`). The renderer never sees Electron: `src/preload/preload.js` (51 lines) exposes a curated `window.yw` via `contextBridge.exposeInMainWorld`, and `app.js` starts with `const api = window.yw || window.__DEMO_API__` so the same UI runs in the browser/APK build with a fetch-backed demo API.

| group | channels |
| --- | --- |
| state/settings | `state:get` `settings:set` `feed:get` `feed:read` `export:json` `log:tail` |
| engine | `source:check` `engine:resync` `engine:pause` `history:coverage` `history:load` |
| talents | `talent:add` `talent:hydrate` `talent:inspect` |
| network/browser | `net:test` `browser:login` `browser:status` `app:integrity` |
| telegram | `tg:status` `tg:start` `tg:stop` `tg:setchat` `tg:send` `tg:test` |
| qq | `qq:gateway-test` `qq:clip-test` `qq:clip-status` `clip:adopt` `clip:self` |
| misc | `forward:stats` `forward:test` `mobile:status` `helperPaths` `notify:test` `app:quit` `app:autostart` `open:external` |

`tg:send` sends a **real archived item** (`manager.sampleAlert()`) when one is available,
otherwise a sample, so the button exercises generated image delivery.
Application-generated logs use English in desktop, headless, and web/Android hosts.
Non-ASCII identifiers and upstream diagnostics are retained as `\\uXXXX` escapes in
engine logs, rather than being discarded or depending on the Windows console code page.
Notification/clipboard logs report item metadata rather than post content; the interface,
notifications, and archived post text keep their existing language.

## 16. Renderer

`src/renderer/app.js` (2685 lines, no framework) plus `styles.css` (Material 3 tokens:
`--md-sys-color-*`, state layers, `--fz` zoom applied to content children rather than the
root so the shell stays crisp):

* **Views**: feed (list | grid | compact via `general.density`), live board, source rail, log,
  settings `①…⑮`.
* The watch-list editor uses collapsed per-person summaries (name, enabled state and
  configured platforms), with one person expanded at a time. Search matches names,
  account IDs, room IDs and QQ group names without changing saved settings. The open
  person and search survive settings redraws; new people open for editing. Adding and
  importing people is in a separate collapsible panel, and all existing fields and
  actions remain available.
* Feed item: media rail (cover from `images[0]`, `referrerpolicy="no-referrer"` — hdslb 403s
  otherwise), one badge, **one single absolute timestamp** (without a relative “minutes ago”
  suffix), `whoHtml()`
  coloured person chip, expandable body, metrics row, `打开 ↗`.
* `displayName()`/`tailFor()`/`talentColor()` keep a person identically named and coloured in
  the feed, the live board and the alerts.
* Settings groups reflect engine state rather than caching: 强制同步 numbers come from the
  resync events (`R.days`, per-source live progress `已抓取 N / 已翻页 M`), and the button
  label follows the day-count box immediately while typing. Per-run edits remain visible
  through redraws and do not change the saved backfill setting; values normalize to 1–365
  on blur, so the number clicked is the number reported.
* Grid cards with no post media omit the large source-icon placeholder. Custom Bilibili
  emoji render inline; if the emoji image fails to load, its original code remains visible.
* Offline mode (`?offline=1`, `src/renderer/demo.js`) renders the same components against
  fixtures, which is how the UI is testable without network (`test/layout.test.js` asserts
  structure on the source).

## 17. Web and Android portability

`npm run web:build` bundles core+adapters into `src/web/out/engine.js` with shims for
`require`/`process`/`Buffer` and injected fetch; `npm run web:ui` copies the renderer into
`app-web/`. `scripts/webview-check.js` proves boot under a page where `require`, `process`,
`Buffer` and `module` are `undefined` — the WebView constraint that matters (`docs/android.md`
covers the Capacitor setup, signing and the per-ABI caveats). Consequences for the code: no
`fs`, no child processes, no Node TLS options, therefore the QQ bridge, the built-in browser
sessions and the tray are **desktop-only features**, and the Android app is a reader/alert
receiver (forwarder + Telegram) rather than a poller of the same strength.


## 18. Build, test and release

```
npm test                      Automated tests; some integrations require network access
build.bat --check             Windows prerequisite check only
build.bat                     Fresh web assets + portable EXE/ZIP + verified staging
build.bat android --check     Android prerequisite/signing check; no APK compilation
build.bat android             Signed release APK + signature check + verified staging
build.bat android --debug     Debug APK + verified staging
npm run stage -- win --check  Check staged Windows files and SHA-256 checksums
```

* Windows output: `yachan-watch-<ver>-portable.exe` and `-win-x64.zip` (no installer targets,
  no macOS/Linux builds — removed in v1.6.4; `test/packaging.test.js` asserts `package.json`
  has no Linux/mac targets so a regression fails the suite).
* Android output: `yachan-watch-<ver>.apk` or `…-debug.apk`. APK compilation is deferred
  for now. JDK 17 and SDK Platform 34 / Build-Tools 34.0.0 are required. Release signing
  uses local `YACHAN_KEYSTORE_*` / `YACHAN_KEY_*` environment variables; see `android.md`.
  `versionName` comes from `package.json`; `versionCode` stays in `android/app/build.gradle`.
* `scripts/stage-artifacts.js` copies selected artifacts into `dist/release/`, verifies
  copies and records `SHA256SUMS.txt`. Missing/empty selected files fail before copying.
  Staging does not sign APKs, delete older artifacts or change runtime data. Audit mode
  also rejects Linux/macOS files without deleting them. Windows builds do not need
  Android tools or signing credentials.

**Testing convention**: adapters are module singletons, so tests construct a real `Manager` on
a temp dir and patch adapter methods for one test (`useAd()` in `test/window.test.js`), or
inject a stub `http` returning realistic payloads. Fixtures use real-shaped ids (a YouTube
channel id must be `UC`+22) — when a guard rejects a fixture, the fixture is wrong.

| test file | focus |
| --- | --- |
| `selftest.js` (985) | broad unit coverage: parsers, store, rules, forwarders, export |
| `qq-gateway.test.js` (619) | gateway handshake, intents, reconnect, attribution |
| `telegram.test.js` (562) | commands, migration, caption card, upload ladder |
| `bilibili-diag.test.js` (501) | cursor split, timezone, shape shift, resync exemption, fast lane |
| `window.test.js` (269) | windows, concurrency, coverage truth, transient day counts (v1.6.9) |
| `history.test.js` / `resync.test.js` | paging depth, merge semantics, cursor reset |
| `store.test.js` | atomicity, backups, quarantine, shrink guard |
| `missevan*.test.js` | feeds, room discovery, live transitions |
| `live-times.test.js` | start/end/duration, quiet-hour asymmetry, cover cache |
| `youtube-accounts.test.js` / `youtube-posts.test.js` / `media-ownership.test.js` | per-account identity, community posts, cross-channel dedupe |
| `forward-telegram.test.js` | the forwarder's photo→upload→text ladder |
| `bilibili-attachments.test.js`, `timefmt.test.js`, `layout.test.js`, `safewin.test.js`, `network.test.js`, `packaging.test.js` | attachments, time formats, UI structure, window safety, proxy, build targets |

## 19. Verification assets

`scripts/` holds executable proof for claims that unit tests cannot make convincingly. Run the
file; it prints the scenario, the numbers, and exits non-zero on regression:

| script | proves |
| --- | --- |
| `verify-resync-window.js` | a 60-day sync archives day-8…60 rows even when `backfillDays=7` |
| `verify-resync.js`, `qa-resync.js` | resync accounting, cursor reset, merge-not-insert |
| `verify-live-end.js` | the whole 下播 chain: adapter → accept → decide → Telegram gate, incl. "app was asleep" |
| `verify-telegram.js` | send/upload/migrate against a loopback mock Bot API |
| `verify-youtube-attribution.js` | a polluted `state.channelId` no longer overrides the account |
| `qa-window.js`, `qa-network.js`, `theme-qa.js`, `ui-qa.js` | window coverage math, proxy paths, theme/zoom, UI structure |
| `seed-layout.js`, `seed-end-scenarios.js`, `phone-demo.js` | demo data for screenshots/phone review |
| `probe.js`, `probe-bili-shape.js` | live shape probing (needs a real network/cookie, prints field names) |
| `webview-check.js` | engine boots with `require`/`process`/`Buffer`/`module` undefined |

## 20. Troubleshooting index

| symptom | where the answer is | first check |
| --- | ---| --- |
| "X 抓到 0 条" but the browser shows posts | §5 twitter ladder, §10 | sidebar `𝕏` detail: does it list `browser:empty` or a strategy that never ran? 设置④ → strategy `browser` |
| same video/post under several people | §5 youtube precedence, §9 `warnSharedChannels` | log lines 丢弃过期的频道缓存 / 有两人指向同一个账号 |
| wrong stream date / "预约中" for a live room | §13 | is the machine clock/timezone sane; check `live_time` parsing |
| alerts have no name or image | §11 title, §12 caption + photo ladder | 设置⑭ 发送测试消息 (now sends a real item); log `telegram 图片未被接受（…）` |
| only 开播 arrives, 动态 doesn't | §8 `telegram.urgentOnly`, §11 switches | 设置③/⑭ |
| archive looks short after a big sync | §7 `maxItems` ring buffer, §10 window | `app:integrity` report; 强制同步 with a wider window |
| phone gets nothing | §8 forward, §12 | `forward:stats` lastStatus/lastError; provider credentials; `maxPerMinute` |
| QQ repeats itself / loop | §14 | log 已清理 echo; `clipIgnore`, `isSelfEcho` markers |
| 「窗口外」 large, 新增 0 | §10 | increase the day count in the box (v1.6.9 makes it actually apply) |
| 412/429 from Bilibili/X | §5 | `net:test`; wait out `syndicateUntil`; use the logged-in session |

## 21. Known limitations

Stated plainly, because several of them shape the design:

* **No platform access from the development sandbox.** `api.bilibili.com` feed endpoints
  (412 risk control) and `api.x.com` (401/429 without the user's cookies) were never reachable,
  so parser field names for Bilibili `reserve`/`additional`/`orig` and the X GraphQL walker are
  verified against known response shapes and fixtures — not against the live API. `probe.js`
  and `probe-bili-shape.js` exist to close that gap on a real machine.
* **Telegram delivery was verified against a loopback mock Bot API**, never the real service;
  `sendPhoto` URL acceptance for `hdslb.com`/`i.ytimg.com` depends on Telegram's fetcher.
* **Live-end detection is detection, not truth**: an interval without a poll cannot know when a
  stream ended, hence `endApprox`/`endUnknown` and the "实际结束未监测到" wording.
* **QQ capture is inherently lossy** in bridge/clipboard mode (only what arrives while the app
  runs), and the Windows PowerShell helpers are unverified against real QQ notification stores.
* YouTube community-post paging is approximate (`extra.approximate`), and RSS-only channels
  expose just the latest 15 rows.
* The Android build is a reader/alert receiver: no tray, no built-in browser sessions, no local
  QQ bridge (§17).
* Single-user by design: no auth model beyond the optional `mobile.token`, no multi-account
  isolation, no server deployment story.
* `docs/android.md` remains authoritative for Capacitor specifics; this file documents the
  engine, delivery, and operational contracts.

