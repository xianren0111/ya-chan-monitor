# やーちゃん Watch

Desktop monitor (Electron) for a VTuber **watch-list** — unified timeline, system
tray, desktop notifications and sound alerts for new posts and live-stream starts.

Documentation: **[`docs/APPLICATION.md`](docs/APPLICATION.md)** — architecture, adapter
contract, data model and integrity, full configuration reference, notification/Telegram
delivery pipeline, time handling, QQ capture, IPC map, build & release, verification scripts,
troubleshooting index, known limitations.
Android packaging: [`docs/android.md`](docs/android.md).

Ships with two talents configured (add/remove them in 设置 → 监控名单):

| 人员 | B站动态 | B站直播 | X | YouTube | QQ 频道 |
| --- | --- | --- | --- | --- | --- |
| **やーちゃん / Ya-chan** | `1377545740` | `25760587` | `@yahchan88`, `@yaaahchan888` | `@Ya-chan` | bridge |
| **卡诺娅Kanoa** | `688053738` | `22529843` | — | — | bridge |

第六个来源：**MissEvan / 猫耳FM**（`https://www.missevan.com/<主页id>/`，例：Ya酱 `37680929`）。

Each row derives its own monitor accounts, labels, unread counters and QQ routing,
so adding a third person is one form row — the per-source boxes remain available as
overrides (`!id` retires a derived row, `id |显示名` renames it).

| 来源 | 内容 | 抓取方式 |
| --- | --- | --- |
| X / Twitter | every handle in the watch-list | API v2 · 账号 Cookie(GraphQL) · syndication · RSSHub/Nitter · **内置浏览器会话** |
| MissEvan / 猫耳FM | `37680929` 主页对匿名请求返回空列表（合法响应），界面明确提示需登录；`user_id=9` 实测抓到剧集「百炼成神」并解析 `newest: "04"` |
| 排序与窗口 | 各标签页实测 `sorted_desc=true`；YouTube 一次轮询「丢弃 7 条早于 7 天窗口」，只剩 11-26…11-21 倒序 |
| Bilibili 动态 | every `biliUid` in the watch-list | 签名 Web API (WBI + buvid3) · **内置浏览器会话**兜底 |
| MissEvan | 三个 feed 的 `page` 游标翻页；缺日期时标记时间未知 |
| Bilibili 直播 | every `biliRoom` in the watch-list | 公开房间 API 轮询（开播/下播状态机） |
| YouTube | every `youtubeHandle` in the watch-list | 频道 RSS（新视频/开播）+ 三重直播探测 |
| QQ 消息 / 频道 | 你所在的群与频道 | 剪贴板捕获 / 本机辅助脚本 / 官方网关 / REST |
| MissEvan 猫耳FM | 主页 `user_id` | `/person/getusersound`、`/dramaapi/getuserdramas`、`/person/getuseralbum`（公开接口）+ 内置浏览器会话 |

Everything runs locally: cookies, tokens and the item history stay in your user
profile folder. Nothing is uploaded anywhere.

---

## 0. 现成程序（不用 npm）

Build deliverables are staged in `dist/release/`, with `SHA256SUMS.txt`:

| File | Platform |
| --- | --- |
| `yachan-watch-<version>-portable.exe` | Windows x64, double-click to run |
| `yachan-watch-<version>-win-x64.zip` | Windows x64, extract and run the EXE |
| `yachan-watch-<version>.apk` | Android 5.1+, signed release (optional) |

Only selected targets are built. Android compilation is deferred for now.
Windows binaries are unsigned and may trigger Windows SmartScreen.

## 1. Run it

```bash
cd ya-chan-monitor
npm install          # pulls electron + electron-builder (dev deps only)
npm start            # desktop app (window + tray + notifications)
```

On Windows you can instead double-click `start.bat` (installs dependencies on first run, then launches the app). It also accepts a mode: `start.bat headless` or `start.bat probe`.
The launcher switches the console to UTF-8 so Chinese and Japanese logs remain readable.
If running `npm start` directly from Command Prompt, run `chcp 65001` first.
Application-generated logs use English. Quit the app from its tray menu before restarting
to load source changes; closing the window may leave the old process running.
For Chromium/DirectX compiler (DXC) errors, try `npm start -- --disable-gpu` after quitting
the app. This disables GPU acceleration for that run only.

Other entry points:

```bash
npm run probe        # CLI health check of all five monitors, no GUI
npm run headless     # engine only, notifications printed to the terminal
npm test             # Automated tests; some integration tests require network access
npm run qq:test      # push a sample message through the QQ bridge
npm run phone:demo   # rehearse the whole phone path locally (no credentials, no internet)
npm run webdev       # desktop UI on :3000 with mock data (preview only)
npm run web:build    # bundle the Node-free engine for the WebView/Android build
npm run web:check    # run that bundle in sandboxed Chromium (no require/process/Buffer)
npm run web:serve    # http://localhost:3000/?offline=1 -> the same UI, engine only
```

### Windows builder

Install Node.js 20+ and run `npm ci` once. Then double-click `build.bat`,
or use PowerShell:

```powershell
.\build.bat --check             # Windows prerequisite check only
.\build.bat                     # Fresh web assets, portable EXE + ZIP, verified staging
.\build.bat android --check     # Android setup check; does not build an APK
.\build.bat android             # Signed release APK (requires local signing setup)
.\build.bat android --debug     # Debug APK
.\build.bat all                 # Explicitly build both
npm run stage -- win --check    # Verify staged Windows checksums
```

`npm run dist`, `npm run dist:win`, and `npm run release:win` use the same Windows
builder. Android uses `gradlew.bat` on Windows, not Bash; see
[`docs/android.md`](docs/android.md). Outputs stay inside the project; no old
outputs, dependencies, or runtime data are deleted. Build tools may download
public Gradle/packaging components on the first build. Caches default to `.cache/`;
`ELECTRON_BUILDER_CACHE` and `GRADLE_USER_HOME` can override their locations.

Only Windows and Android packaging targets are supported.
On Linux without a sandbox helper the app already passes `--no-sandbox`; on
macOS/Windows nothing special is needed.

## 2. First launch

The app starts polling immediately, but **the first pass is silent**: existing
posts are stored as history instead of firing dozens of notifications. From then
on every genuinely new item pops a notification.

Open **诊断 (Diagnostics)** to see per-source health, the strategy used, and any
hint. Expect this on a fresh machine:

* `Bilibili 直播` and `YouTube` → **正常** out of the box (public APIs, verified).
* `X (Twitter)` → usually `429` anonymously; and `Bilibili 动态` → often `412`
  from cloud/VPN/proxy IPs. Fix both in 30 seconds (next section).

### Unlocking X and Bilibili 动态

Two options, pick either:

1. **Built-in browser session (recommended, no keys).**
   设置 → X / Twitter → 「打开内置浏览器登录 X」, log in once in that window.
   The session lives in a private partition (`persist:x`) inside the app and the
   monitor reads the real timeline from it. Same button exists for Bilibili
   (`persist:bilibili`). This survives restarts.
2. **Credentials.** X API v2 bearer token (**most reliable**), or the
   `auth_token` + `ct0` cookies for the GraphQL path, or a self-hosted
   RSSHub/Nitter base URL (`{user}` placeholder supported).
   Bilibili also accepts a pasted cookie string (`SESSDATA` makes the full
   dynamic list visible).

Cookies/tokens are write-only in the UI: they are stored in
`<userData>/yachan-watch/settings.json` and sent to the renderer only as
`__SET__:xxxx` markers.

## 2b. Adding (or removing) people at any time

设置 → **① 监控名单** has a paste box: drop in **any** link or bare id and the app
works out what it is, then derives every monitor for that person automatically.

```text
https://space.bilibili.com/688053738/dynamic     → B站动态
https://live.bilibili.com/22529843              → B站直播间（顺便解析出主播 UID 与名字）
https://x.com/some_vtuber                       → X 账号（可一行多个 / 逗号分隔）
https://www.youtube.com/@SomeChannel            → YouTube
https://qun.qq.com/channels.html#/channel/123   → QQ 频道 id
688053738 22529843                              → 纯数字：逐个回答 API 后自动判断是 UID 还是房间号
新人酱 https://live.bilibili.com/9999           → 混着写也行（第一行非链接文字作为显示名）
```

Behaviour that matters in practice:

* **no duplicates** — pasting the same person again merges into the existing row
  (matched by UID / room / handle, case-insensitive), and a settings file that
  already contains a duplicate heals itself on load
* **auto-naming** — 名称留空时取 B站返回的主播名（已对 `绝区零`、`卡诺娅Kanoa` 等实测）
* **验证身份** per row queries the room + anchor endpoints, so a typo'd room/UID is
  caught immediately (`✔ … 房间归属一致` / `⚠ 房间 uid 与此不符`)
* **停用不移除** — uncheck a row to keep its history but stop polling; the per-source
  boxes still accept `!id` overrides for one-off exclusions
* **remove / 新增一行 / 复制名单 JSON / 从导出文件导入** — 换机器或换手机端时直接搬名单

Adding a person immediately creates their accounts in all five monitors (with
per-account status rows), so nothing has to be configured twice.

## 3. QQ 频道 — 三种「不带第三方桥」的直连方式

QQ 没有匿名读取接口，但我核对了官方端点，**不必用 OneBot/NapCat 之类的桥**也能直连。
设置 → ⑦ QQ 频道 → 接入方式 有四选一：

| 方式 | 能看到什么 | 前置条件 | 备注 |
| --- | --- | --- | --- |
| **`session` 网页会话**（主播频道适用） | **你作为成员能看到的所有频道**，包括やーちゃん / 卡诺娅的官方频道 | 扫码登录一次（会话存在 `persist:qq`，重启仍有效） | `pd.qq.com` 就是腾讯官方「频道」网页版（实测标题「腾讯频道｜让热爱找到组织」）。抓 DOM 而非逆向私有协议；页面结构改了会在 诊断 里回吐 DOM 样本，便于补选择器 |
| **`gateway` 官方机器人网关**（直连、推送、最稳） | **只有你的机器人被拉进去的频道** | QQ 开放平台建应用 → AppID/AppSecret → 开通消息意图 → 把机器人加进目标频道 | WebSocket 直连 `api.sgroup.qq.com`：`getAppAccessToken → /gateway/bot → op2 IDENTIFY → op1 心跳 → op0 事件`，断线自动 `op6 RESUME`。**已用真实 WebSocket 服务器验证整条握手** |
| **`bridge` 本地推送桥** | 你的脚本 / Tasker / HA 投过来的任何消息 | 零凭据 | `POST http://127.0.0.1:8789/qq`，支持 `{"account":"kanoa"}` 或 `X-Account` 路由到对应人员 |
| `bot` REST 轮询 | 同 gateway 的范围 | 需应用已开通消息接口 | `/channels/{id}/messages` 存在（实测返回 11244 鉴权阶段，而非未知路由），但开放平台通常只给推送，优先用 gateway |

**为什么别人的频道不能用官方 bot API？** 机器人只能读它所在的频道；你无法把 bot 加进主播的频道。
所以对「关注别人的频道」这个场景，**`session` 是唯一真正的直连方式**，而 `bridge` 是你自己转发时的零风险选择。

实测过的细节：
- `Authorization` 方案是 **`QQBot <token>`**：错的 scheme 会被区分开（`Bot`→11242 Token错误，`Bearer`→11241 格式错误，`QQBot`→11244 AccessToken无效=进入鉴权阶段）——我最初的 REST 代码用了 `Bot`，已修正并加了回归测试
- 凭据错误会原样透出（实测假 AppID 得到 `机器人不存在` code 10004），不用猜
- Electron 主进程是 Node 20，**没有全局 `WebSocket`** → gateway 懒加载 `ws`（已加入 dependencies）；Node ≥22 / headless 直接用平台 WebSocket
- intents 位掩码可填（默认 4608 = 公域频道消息 + 频道消息），并有 沙箱(sandbox.api.sgroup.qq.com) 开关
- 事件 `GUILD_MSG_CREATE / AT_MESSAGE_CREATE / C2C / GROUP` 会被清洗（剥掉 `<at>`、`<face>`、`<img>` 等内联标记）、「开播」类文本自动识别为 `live_start`，并按 channelId 路由到对应人员

```bash
npm run qq:test     # 走 bridge
npm run phone:demo  # 桥 + 转发 + 只读页面的一次性演练
```

## 3c. QQ 消息（群/好友）本机抓取 —— 不用 QQ API

上面那套是给「频道」用的；如果你的目标是 QQ **群消息**（你已在本机登录 QQ），有三条不走 QQ 接口的路：

| 方式 | 怎么做 | 覆盖 |
| --- | --- | --- |
| **剪贴板捕获**（推荐，跨平台，已单元测试） | QQ 里选中消息 → Ctrl+C → 应用轮询剪贴板（默认 1.2s），命中关键词就入库并弹提醒 | 群聊、私聊、任意文本；完全本机，不注入、不联网 |
| **`qq-watch-toast.ps1`**（Windows） | 复制并解析系统通知库 `wpndatabase.db`（用 Windows 自带的 winsqlite3.dll），把 QQ 弹过的通知 POST 到本机桥接口 | 只需 QQ 开了通知 + 显示通知内容；不用装任何东西 |
| **`qq-watch-uia.ps1`**（Windows） | 用 UI Automation 读 QQ 窗口里可见的消息文本（Narrator 用的同一套无障碍接口） | 窗口开着即可抓；不 hook、不改内存 |

两个 `.ps1` 会随应用**解压到** `%APPDATA%\yachan-watch\helpers\`（因为 pack 在 asar 里 PowerShell 读不出来 —— 这是我实测发现的），设置界面里直接给出可复制的运行命令；**先加 `-DryRun`** 看它到底读到什么。
匹配不到群名但形如「群名⏎内容」的剪贴板行不会丢：会进 **待归属** 列表，点一下就把该群名记到某个人员名下，之后同群的复制自动归属。

> 诚实说明：`.ps1` 是在 Linux 沙箱里写的，**无法在这里对真实 Windows/QQ 跑过**；逻辑与端点是照 Windows 公开接口写的，但请先用 `-DryRun` 验证，把输出发回来我再对齐你机器上的实际字段名/控件名。

### Windows QQ bridge launcher (no bot registration)

Requirements: Windows, PowerShell 5.1+, your normal QQ account logged in, and membership
of the chat/channel you want to monitor. **No QQ Open Platform application, AppID,
AppSecret, bot account, OneBot or NapCat registration is required.**

1. Start the desktop app with `start.bat`. In Settings > QQ, enable QQ, select
   **Local push bridge (`bridge`)**, and save. The default port is `8789`.
2. Open the target QQ chat and keep the window visible.
3. From the project folder, run `start-qq-bridge.bat -DryRun`. Review the text previews
   before enabling capture. Non-ASCII characters are shown as `\uXXXX` escapes.
   If nothing appears, try `start-qq-bridge.bat -ListTypes`.
4. Run `start-qq-bridge.bat` to send captured text into the feed. Choose the monitored
   person's QQ account when prompted, or pass `-Account qq-yahchan` (use your actual
   account key). If QQ has multiple visible windows, choose the one to capture.
   Only that window's text is assigned to the selected person.
5. Stop with **Ctrl+C** before switching to a chat belonging to a different person.

The launcher reads the app's saved port and optional bridge token; it does not modify
settings or print the token. Use `-CheckOnly -Account <key>` to verify the bridge without
reading chat text. Custom profiles can pass `-SettingsPath "<path>\settings.json"` or
use the same `YW_DIR` environment variable as the app.

Packaged builds expose equivalent PowerShell commands in Settings > QQ and extract the
launcher to `%APPDATA%\yachan-watch\helpers\qq-watch-bridge.ps1`.

**Multiple visible chats/channels:** open each target chat in its own QQ window, then run:

```powershell
.\start-qq-bridge.bat -MultiWindow -DryRun
.\start-qq-bridge.bat -MultiWindow
```

The launcher lists each window's title/handle and asks which monitored person it belongs
to; enter `0` to skip a window. Routing is by window handle, not by words inside a message.
Identical text in different windows is retained separately. Keep the windows visible and
restart capture if they close/reopen or switch to different chats. This cannot monitor
unopened/background channels or several hidden chat tabs in one QQ window.

Both Windows helpers preserve the UTF-8 byte-array upload type. Older versions could
enumerate bytes into a numeric string (`123 34 ...`), which the bridge stored as a `raw`
message. JSON requests with invalid bodies are now rejected instead of stored.
Stop old watchers with Ctrl+C and restart the desktop app/helpers to load this fix.
Already archived numeric messages are not rewritten or deleted automatically.

UI Automation capture is experimental: it only sees accessible text in visible QQ
windows, may include interface labels, cannot recover unopened chats/history or images,
and deduplicates identical text within each window during one watcher run. It is not a private QQ API reader.
The tool-session accessibility check did not detect QQ, so real QQ capture still requires
a successful dry run on your desktop. If QQ exposes no accessible text, use clipboard
capture or the Windows notification helper instead.

## 3d. B站：只要 UID，其余自动补全

「① 监控名单」里填 `biliUid` 点 **自动补全**，或直接在粘贴框丢任意链接/数字，都会调用

```
mid → 房间/名称   https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=
房间 → mid        https://api.live.bilibili.com/room/v1/Room/get_info?room_id=
mid → 昵称/头像    https://api.live.bilibili.com/live_user/v1/Master/info?uid=
```

实测：`688053738` → 直播间 `22529843` + 名称「卡诺娅Kanoa」；`25760587` → UID `1377545740` + 「やーちゃん_Ya酱」；无直播间时会明确说明而不是留空。查询失败不会打断粘贴流程（best-effort 包装）。

## 3e. 主题与字号

默认改为**浅色主题**（可切深色 / 跟随系统），基准字号 14px → **15.5px**，卡片标题 ≈16.4px，顶栏 A−/A＋ 或 设置 → ② 外观 的滑块（90%–170%，整体缩放而不是只放大字）。亮色下的每个颜色对都算过对比度：正文 **7.7:1**、时间戳 **5.9:1**、提示 **5.3–6.6:1**、各来源标签 **6.5–17:1**（全部过 WCAG AA；原先 `--ink3` 只有 3.8:1，已调深）。日期改成绝对显示（`11-27 21:04`）并加了「今天/昨天/11月25日」分节条。


## 3f. MissEvan / 猫耳FM

在监控名单里填「猫耳FM 主页 id」= 主页地址里的数字（`https://www.missevan.com/37680929/` → `37680929`）；
粘贴该链接也会自动识别。监听三个 feed：

| feed | 接口（实测存在，公开可访问） |
| --- | --- |
| 声音 | `/person/getusersound?user_id=&page_size=` |
| 剧集 | `/dramaapi/getuserdramas?user_id=&page_size=` |
| 音单 | `/person/getuseralbum?user_id=&page_size=` |

必须说清楚的两件事（都实测过）：

* **匿名调用常返回空列表**：`{success:true, info:{Datas:[]}}` 是合法响应而不是错误（Ya酱的主页就是这样）。所以「无内容」不代表配置错了 —— 界面会直接提示改用内置浏览器登录后抓取（`persist:missevan`）。
* **猫耳几乎不给日期**：剧集行没有任何时间字段，分集的 `create_time/modified_time/date` 实测都是 `0`（`/dramaapi/getdramainfo`、`/sound/getinfobyid` 等则直接 404）。因此这类条目会标 `时间未知`，并用 `更新至 NN 集` 作为「有新内容」的判据，而不是伪造一个时间。

## 4. Notifications

* 🔴 live-start and ⏹ live-end always bypass the burst-coalescing window
* keyword list (default `配信, 直播, LIVE, ガチャ, 緊急`) breaks through 免打扰时段
  and is highlighted in the timeline
* 直播看板 shows both streaming platforms side by side — she simulcasts YouTube +
  Bilibili, so a single 开播 event per session is announced (3-minute dedupe)
* tray: unread count, live state, pause, check-now, quick links
* Windows taskbar overlay badge via `assets/badge.png`

Timings (all adjustable): Bilibili live 45s · YouTube/X 120s · Bilibili 动态 180s.
Live-start latency ≈ that interval; posts are batched per poll.


## 4a. 回溯多少天 / 「载入更早」

设置 → ② 通知与常规 → **「初次抓取 / 每次『载入更早』的天数」**（默认 7 天）：

* 首次运行只写入最近 `backfillDays` 天内的内容；更早的不会自动拉
* 想看更早的：信息流底部（或 诊断每行、侧栏右键）点 **「更早 7 天」** —— 每次把窗口再往前推**同样的天数**，只把结果静默入库，**不弹通知**
* 拉过的进度按账号记在 `state.json` 的 `coveredFromTs` + 各自的游标（B站 offset / X next_token 或 GraphQL cursor / YouTube continuation token / QQ msg_id），下次点会从上次断点继续
* `historyChunkDays` 想让每次步长不同于初始回溯，就单独设
* 侧栏每个来源会显示 **「至 M/D ↓」**（还能继续挖）或 **「至 M/D ✓」**（已到底）
* 上限：单次最多 8 页 / ~300 条，防止手滑把几年的量一次拉完；`maxItems` 决定信息流总共留多少条（超出的最早内容会被裁掉，游标仍在，重取即可）

各来源能回溯到什么程度（都实测/核对过）：

| 来源 | 回溯方式 | 说明 |
| --- | --- | --- |
| Bilibili 动态 | `feed/space` 的 `offset` 游标翻页 | 可行；受 B站风控影响，登录后成功率更高 |
| YouTube | 频道「视频」页 innertube continuation | **实测可用**：一次点拉到 30 条、日期从相对标签（`1 か月前`/`2 年前`）换算，覆盖到 2022-11 |
| X | API v2 `start_time`/`end_time` + `next_token`；或登录 Cookie 模式的 GraphQL cursor | 需要凭据；匿名 syndication / RSS **没有分页**，会明确告知 |
| QQ 频道 | 仅 REST 模式按 `msg_id` 向前翻 | `bridge` / `gateway` 是实时推送，无历史，界面会说明而不是静默失败 |

## 4c. Font scaling must not break scrolling (v1.3.2)

`fontScale` is applied as CSS `zoom` **only to non-scrolling boxes**. The shipped bug
was `document.body.style.zoom` combined with `.layout{height:calc(100vh - 96px)}` and
`html,body{overflow:hidden}`: zoom scales the vh-derived height too, so the layout grew
past the window (measured: 84 px overflow at 115%, 358 px at 150%) with no scrollable
ancestor — the bottom of the settings was clipped and unscrollable, scrollbar included.
Now the shell is flex-based (no `vh`), `.content`/`.sources` are never zoomed (only their
children), `scrollbar-gutter:stable` reserves the gutter, and the settings pane gained a
sticky jump-chip bar plus keyboard scrolling (PageUp/PageDown/Space/arrows/Home/End) so
reachability never depends on a wheel gesture. `test/layout.test.js` locks all of this in.

## 4d. Dates: one format, no invented times (v1.3.4)

Every displayed date is `2026年11月27日 21:04` (`fmtCN`), day dividers add the weekday
and a 今天/昨天 hint. Two real bugs were fixed behind that:

* **`58876年1月18日`** - QQ desktop emits 16-digit **microsecond** timestamps; the old
  "bigger than 1e12 means ms" rule passed them straight through. `normTs()` now classifies
  seconds / ms / µs / ns by magnitude and accepts digit strings and fractional seconds
  (`Get-Date -UFormat %s`), verified against all four units.
* **text dates silently zeroed** - `'1795797209943'` returned 0, so valid items rendered as
  时间未知. `toTs()` now tries the numeric path first, then relative/absolute text.
* unrecognisable values (e.g. a Bilibili dynamic id) stay 时间未知 / `≈` while the item is
  still sortable and still alerts - no fabricated date.

## 4e. The N-day window is fetched, not assumed (v1.3.5)

Three separate problems were hiding behind "我设置了 7 天":

* **The horizon label lied.** `coveredFromTs` was a monotonic minimum: once a
  backfill (or a relative label such as "4 年前" -> `now - 4y`) pushed it to 2021 it
  stayed there forever, so the sidebar kept saying 现至 2021年12月2日 regardless of what
  the feed held. The paging frontier and the stored data are now separate numbers, and
  every "covered" statement comes from `windowStatus()` over the rows actually stored.
* **A poll only fetched page 1.** `检查更新` now auto-pages each source's own cursor
  (`fillWindow`, max 3 pulls, silent, never older than the window) until the configured
  `backfillDays` range is continuous, and re-checks every 30 min or when the setting
  changes. If a strategy cannot page, the status row says why ("未配置 X 凭据…").
* **Accounts were serialized.** All accounts of a source now run concurrently inside one
  pass (index-stable so the sidebar order is unchanged, and an exception in one account
  cannot abort the others), on top of the per-source independent timers.

YouTube community posts are extracted too: the Videos RSS has none, so the adapter posts
an innertube `browse` with the Posts tab params, follows continuations until the window
floor, and maps `postRenderer` (id, text, images, poll choices, votes, `/post/<id>` URL).
Only relative labels exist there, so rows carry `tsApprox` ("≈ 3 天前") or `timeUnknown`.
Verified live: 12 videos + 12 posts in one pass; toggles in 设置 -> ⑦ YouTube.

## 4f. Forced resync + archive integrity (v1.3.6)

`Manager.resync(source|'all', { days })` re-pulls the whole window for every account:

* clears per-account incremental cursors first (`CURSOR_KEYS`: `sinceId`, `offset`,
  `page*`, `history*`, `posts*`, `lastMsgId`, `coveredFromTs`, `window*`, `seen`) while
  deliberately keeping identity (`channelId`, `userId`, `wbiKey`, `buvid`) and the live
  state machine (`live`, `liveVideoId`, `startedAt`, `liveStartSig`) - wiping those would
  re-announce an ongoing stream as a new 开播;
* inserts `mergeItem()`-style: bypasses the "already seen" skip so a row lost from
  `items.json` comes back, refreshes existing rows in place, and preserves `read`/`star`;
* sweeps with each adapter's own paging until the floor is reached (12 pages max), keeps
  only in-window rows, never deletes older history, and is silent (no notifications);
* reports per source/account: fetched / added / refreshed / outside / pages / covered plus
  the real reason paging was impossible, e.g. `未配置 X 凭据…`, `翻页失败：HTTP 412`;
* regular polls are held off for that source while a sweep runs (`{ skipped: 'resync' }`).

The store stopped being the weak link: atomic temp+fsync+rename writes, a recovery point
guaranteed **after** every write (`.bak1`/`.bak2`), backup-first on shrink, damaged files
quarantined as `items.json.corrupt-<ts>` instead of silently loading as empty, ENOSPC
keeping the old archive. Live proof (`scripts/verify-resync.js`): truncating
`items.json` right after a one-write session used to recover 0 rows; it now recovers all 6.

## 4g. Telegram bot: alerts + remote commands (v1.3.7)

`src/core/telegram.js` is a dependency-free Bot API client plus command loop, wired in
`src/main/main.js` as `tgBot`; the alert fan-out became a small router so an item can go
to the existing forwarder *and* the bot without duplicating (when
`forward.provider === 'telegram'` the bot copy is suppressed).

* Credentials are not duplicated: the bot reads `forward.telegramToken` /
  `forward.telegramChat`; `telegram.*` only configures behaviour (`alerts`,
  `commands`, `urgentOnly`, `silent`, `preview`, `pollTimeout`, `apiBase`, `allowChats`,
  `bootstrap`), all clamped in `config.normalize` (a non-https `apiBase` is rejected).
* Transport details that actually bite: `text` is split at Telegram's 4096-char cap
  (newline-first), HTTP 429 honours `parameters.retry_after` with one bounded retry,
  `{ok:false,description}` is surfaced as a failure (never a silent success), and
  long polling sets an HTTP timeout larger than the server's with `retries: 0` because
  retrying `getUpdates` would duplicate updates.
* Two escaping modes: alert text is HTML-escaped as untrusted data; our own command
  replies are pre-rendered markup whose fields are escaped individually (`rawHtml`),
  otherwise `<a href=…>` would arrive as literal text.
* Commands: `/status` `/now [src]` `/sync [days] [src]` `/latest [n]` `/mute <min>`
  `/chatid` `/help`, mapped to the manager (`check`, `resync`, `feed`) and the notifier.
  Authorization = configured chat id ∪ `allowChats`; bootstrap mode only reports the id.
* The `getUpdates` offset lives in `state.json` (`stateFor('telegram','bot')`) so a
  restart cannot replay yesterday's `/sync`. 409 (second poller / webhook) and 401
  (bad token) stop the loop with a readable reason.
* Verified without touching api.telegram.org: `scripts/verify-telegram.js` runs a loopback
  mock Bot API against the real manager - alert routed and escaped, five commands
  answered, real forced sync performed from `/sync 7`, offset 105 persisted and resumed
  with no replay, 429 handled with exactly one extra call.

Migration handling (v1.3.8): Telegram silently upgrades groups to supergroups and the
chat id changes to a `-100…` value, which makes every later `sendMessage` fail with
"Bad Request: group chat was upgraded to a supergroup chat". The bot now consumes
`migrate_to_chat_id` updates, records the alias, auto-adopts the new id through
`hooks.setChatId`, and greets `new_chat_members` with the group's id + the privacy-mode
note. API errors are translated into actionable Chinese hints (`chat not found` → send
/start first; `409` → another poller/webhook holds the token).

The WebView/Android host builds a real `TelegramBot` (alerts + commands + local `/mute`
respect), it no longer answers "desktop only" for test/send.

Setup notes (BotFather, group privacy mode, mirror `apiBase` for blocked networks) are in
`app-builds/README-使用说明.md`.

## 4h. Why 动态 came back empty while logged in (v1.3.9)

The report was "logged in, still zero dynamics, and the app says 正常". Reviewing
`bilibiliDynamic.check()` showed three distinct failures collapsing into one healthy-looking
row, plus two concrete bugs:

* **Risk control looked like an empty account.** Bilibili answers `-352/-412` with HTTP 200,
  `biliData()` returned null, and `blocked` needed `!!error` - fine for the throw path, but
  the retry that a stale fingerprint needs did not exist. `apiFetch()` now detects the
  business code (`isRisk`), rotates the wbi key *and* buvid3, re-signs, and retries once.
* **The logged-in session was skipped.** The browser fallback only ran when the API *threw*,
  so an "OK, empty items" reply (what a stale/anonymous fingerprint gets) never tried the
  session the user had just logged into. The condition is now "nothing collected", so the
  WebView session actually gets used.
* **A parser-shape change masqueraded as health.** `raws.length > 0 && items.length === 0`
  is our bug, not theirs: it now reports `接口结构变化：抓到 N 条但解析出 0 条` with a hint to
  send the 诊断 log, instead of `0 条动态 · 正常`.
* `ok` is no longer `true` for an empty sweep, and the resync table prints `抓到 0 条` rather
  than `正常` when nothing was fetched - the exact misleading cell from the screenshot.
* `manager.bilibiliAuth()` reports whether SESSDATA is actually in play and whether it came
  from the embedded browser or a paste, surfaced as a line in 设置 → ⑤ Bilibili 动态.

`新艺名` had a separate cause: `mergeAccounts()` spread the stored account over the derived
one, so a saved auto-label (from the `＋ 手动新增一行` template) outlived the rename forever.
Auto-shaped labels now follow the talent name, while a genuinely custom label (or
`labelCustom: true`) is preserved.

## 4i. MissEvan streaming rooms (v1.4.0)

Ya-chan's room is `869215180`, cross-checked against the API rather than trusted:
`/api/v2/live/869215180` returns `creator_id: 37680929` and `creator.user_id: 37680929`,
the same person id as `https://www.missevan.com/37680929/`.

* `talent.missEvanRoom` -> derived account `roomId`; the account id is deliberately a
  separate namespace (`/api/v2/live/37680929` 404s), so it cannot be guessed from the
  person id.
* `fetchRoom()` reads `status.open` / `broadcasting` / `open_time` / `close_time` /
  `statistics.online|accumulation|attention_count` and yields `live_start` / `live_end`
  items through the same state machine as bilibiliLive, with the duration taken from the
  real timestamps (measured against her last stream: 22:31 -> 01:13 = 162 minutes).
* Probing is throttled (60 s while live, 5 min backoff after a failure).
* **Discovery fallback**: MissEvan exposes no user->room endpoint (five path guesses 404;
  `/api/v2/chatroom/search` exists but rejects every parameter shape tried), so when the
  room field is empty the adapter sweeps `/api/v2/chatroom/open/list?page_size=100`
  (~340 rooms, at most every 30 min) and matches `creator_id`, persisting the room id it
  learns. An empty configured field plus no match reports `未填猫耳直播间 id`.
* Latent bug found while wiring this: the adapter read `account.missevanId` but
  `deriveAccounts()` writes `missEvanId`, so three call sites only worked through the
  `account.key` fallback - that fallback yields NaN for the new `room-<id>` keys. Replaced
  by one `uidOf()` that accepts both spellings and only treats numeric keys as ids.
* A pre-existing test leaked a `mv.check` stub into later tests (adapters are module
  singletons); it now restores the original.

## 4j. Self-healing the migrated group id (v1.4.1)

`getUpdates` only keeps ~24 h of updates, so if the group was upgraded to a supergroup
*before* the bot started polling, the `migrate_to_chat_id` service message is gone and no
listener can adopt the new id - the user just sees `sent 0 / failed 5` plus
`Bad Request: group chat was upgraded to a supergroup chat`. Because that transform is
deterministic (a basic group `-(peerId)` becomes `-100(peerId)`), `send()` now re-derives
the id with `migratedChatId()`, retries once, and persists it through `hooks.setChatId`,
which also repairs the forwarder path since both read `forward.telegramChat`.
Safety: ids that already carry `-100`, positive user ids, or implausible lengths are never
rewritten (tested), and if both ids fail the error names both plus the manual route
(`/chatid@yourbot` in the group, then 用最近会话).

## 4k. Parser drift and interpretable empties (v1.4.2)

User report: "X and Bilibili are logged in but still erroring". The forced-sync table
answered the question precisely - `Bilibili 动态: 抓到 13 条但解析出 0 条` (fetch fine,
**our parser** dropped everything) and `X: 窗口外 99 / 抓取 0` (fetch fine, that account
simply has nothing inside the 30-day window). Fixes:

* `dynId()` / `dynText()` accept the current and legacy spellings (`id`, `id_str`,
  `dynamic_id(_str)`, nested `content/card/origin/modules`, and opus bodies under
  `module_dynamic.opus.summary` / `rich_text_nodes`), so a field rename upstream no longer
  silently zeroes the feed.
* when items *still* fail to parse, `check()` logs the real key paths (`结构样本 …`) and
  returns `shapeSample`, because this sandbox gets HTTP 412 from Bilibili and cannot
  reproduce user payloads - the log line makes the next report actionable.
* resync rows now carry `newestSeen` (the newest item the sweep saw, including
  window-rejected ones) and show it as `｜抓到最新 …`, which separates "logged in, nothing
  new" from "login/风控 failed" - and the note now combines the adapter's `detail` and
  `hint` (reason + remedy) instead of one or the other.

## 4l. The clipboard feedback loop (v1.4.7)

QQ capture is clipboard-based, so *anything* the user copies becomes a candidate message -
including text this app renders itself. `やーちゃん · QQ 频道` (an account label) showed up in
the feed as a "QQ message". Three layers now prevent that: label-shaped lines are rejected in
`interpretClipboard`, `manager.noteSelfCopy()` tracks text the app writes to the clipboard
(hash, 10 min TTL) and `ingestClipboard` refuses it, and `purgeSelfCaptured()` removes rows
older builds already stored while clearing the matching `seen` entries so real future copies
are not deduped away. Renderer copy buttons announce their writes via `clip:self`.

## 4m. Why polling stopped surfacing new 动态 (v1.5.1)

`apiFetch()` (the path `check()` uses) read **and advanced** the paging cursor:

```js
offset: state.offset || '',  page: state.page || 1,
...
state.offset = data.offset;  state.page += 1;      // ← the bug
```

`loadOlder()` read and wrote the *same* two keys. So the first poll moved the cursor to
page 2, the next to page 3, and a single 载入更早 (or the automatic window fill, which runs
on the same code path) jumped it deep into history. Every later poll then requested an
progressively **older** page: brand-new dynamics at the head of the feed were never fetched
again, which is precisely the reported "动态 is not updating new posts for poll".

Fix: the poll always reads the head (`offset: ''`, `page: 1`) and records only the
continuation token in `state.latestOffset`; backfill keeps its own `state.historyOffset` /
`state.historyPage`, seeded once from `latestOffset` so 载入更早 continues right after the
newest page instead of re-reading it. Both cursor families are in `CURSOR_KEYS`, so a forced
resync resets them together. Two regression tests now pin the HTTP query actually sent:
three consecutive polls must request `head` three times, and a poll following a backfill must
still start at the head.

## 4n. YouTube was polling one channel for everyone (v1.5.5)

`deriveAccounts()` already gives every talent with a `youtubeHandle` / `youtubeChannelId`
its own account, but `check()` resolved and polled **`cfg.handle`** - the single field in
设置 → ⑦. With several people in the list, all of them polled the same channel, and the
extra accounts produced nothing (their rows deduped against the first channel's), which is
what "monitoring all users with youtube channels?" exposed.

* `acctTarget(ctx)` resolves per account: `account.channelId` → `@handle` key → `UC…` key,
  falling back to `cfg.handle` only for a source configured without talent rows; the
  resolved id and handle are cached in that account's own state.
* `probeLive` and every `accountLabel` now use the account (no hardcoded person).
* A channel whose feed is valid but empty reports 「该频道没有公开视频」 with `ok: true`
  instead of throwing `rss unavailable`; a genuinely broken feed is still loud
  (`ok: false`, `订阅源不可用…` + the underlying reason), and RSS failures no longer abort
  the live/post probes for that channel.
* `normalize()` dedupes accounts sharing one key: two people on the same channel become a
  single poll entry whose label keeps both names (double-polling one feed would otherwise
  burn quota and silently dedupe the second account's rows).
* 设置 → ⑦ now lists exactly which people are monitored and the handle field is labelled
  「默认频道 handle（名单未填时兜底）」 so its role is unambiguous.

## 4o. Telegram alerts are one image + three lines (v1.6.0)

The bot used to paste up to 900 chars of body text, which on a phone meant scrolling per
alert. `TelegramBot.sendAlert()` now sends exactly: name, title, cover/post image, link.

* `sendPhoto` with `photo=<item.images[0]>` and an HTML caption (`emoji + person + title`
  / `原帖|直播间：<url>`), clamped to the 1024-char caption cap (`alertCaption`);
* **CDN fallback**: `i0.hdslb.com` etc. can reject Telegram's fetcher, so on failure the app
  downloads the bytes itself (raw response, **no Referer** - the browser-referer request is
  what 403s) and uploads it via multipart (Node) / `FormData`+`Blob` (WebView);
* **content sniffing**: only `ff d8` / `89 50` / `47 49` / `WEBP` magic or an `image/*`
  content-type is uploadable, and size must be 1.2 KB..4.8 MB - an HTML error page or JSON
  body yields `null` and the alert degrades to a short text message instead of a broken photo;
* no body excerpt anywhere; the `provider=telegram` forwarder path was compacted the same way;
* fixed a duplicated settings section number (two groups were both labelled ⑬).

## 4p. Timezone, duplicated header, live latency (v1.6.1)

* **Times were 8h off** because `bilibiliLive` parsed Bilibili's naive Beijing string as
  UTC (`Date.parse(s.replace(' ','T') + 'Z')`): a 20:37 start became 04:37 next day and the
  card was tagged 预约中. Added `zoneTime()/cnTime()` in `core/timefmt`, parsed as +08:00, with
  a clamp so a future-dated skew cannot survive. Verified against three live rooms.
* **The person's name printed twice** (`小小桃纸哟 · 小小桃纸哟 · 直播 22725947`) because the
  account label already contains it; `tailFor()` strips the repeated prefix. Measured in-app:
  `who=["小小桃纸哟·直播 22725947", ...] dupNames=0`.
* **开播 alerts could lag a whole forced-sync.** `check()` returned `{skipped:'resync'}` for
  any source under a forced sweep, freezing live rooms; live sources (`kind === 'live'`) are
  now exempt, and `liveFastLane()` re-polls the room the moment a 动态 announces 开播
  (20 s cooldown, fire-and-forget). Detection latency is now logged: `（开播 …，检测延迟 N 分）`.

## 4q. The QQ notification echo loop (v1.6.2)

"QQ 号是空的，怎么有 qq 消息？" - the rows were the app reading its own notifications back.
`qq-watch-toast.ps1` selects toast rows by substring `'QQ'`, and this app's desktop
notification titles are `🐧 QQ 频道 · <person>`, which contain that word - so our own toasts
were captured, POSTed to the bridge, and stored as fake QQ messages (their bodies were
literally our label text, e.g. `卡诺娅Kanoa · QQ 频道`).

Three layers now stop it: the helpers gained a `$SelfMarkers` exclusion list (and the same
keywords in `SkipKeywords`); `manager.isSelfEcho()` rejects such text at ingest even for
someone still running the old script; and `purgeSelfCaptured()` deletes echoes stored by
earlier versions at startup. Real messages are unaffected (tested). 设置 → ⑧ now also states
that clipboard/bridge modes intentionally need no QQ number or channel id, and which modes
do. Helpers remain 100% ASCII and parse cleanly under PowerShell.

## 4r. Live cards now state start / end / duration (v1.6.3)

A single bare timestamp on a `live_start` row could not be read as "still streaming" or
"finished", so every live row now renders a timing line:

```
🕒 开播 11月28日 18:29 · 正在进行 · 已播 2 小时 59 分
🕒 开播 11月28日 20:30 · 结束 11月28日 22:30 · 时长 2 小时 0 分
```

* `bilibiliLive` stamps `startTs` from the platform's own `live_time` (+08:00), plus
  `endTs`/`durationMin` on `live_end`; `missevan` uses `open_time`/`close_time`;
  YouTube has no platform start stamp, so `startSource: 'observed'` prints
  `（首次检测到）` instead of implying we know the real start.
* Two metrics are kept apart, because conflating them blamed the app for its own downtime:
  `runningMin` = how long the stream had been live when we noticed, `pollDelayMin` = gap
  since the previous poll. The log prints both.
* The live board shows `🕒 开播 …` and `上次结束 …` (from `snapshot.lastStart/lastEnd`).
* Telegram captions include 开播 / 结束 / 时长 so a phone notification read an hour later
  cannot be mistaken for an ongoing stream.
* `rel()` no longer calls anything 1 minute future a `预约中` reservation: >1 day = 预约中,
  a few hours = 即将开始. The duplicated `·` separator in the card header moved to CSS.

## 4s. Release targets are Windows + Android (v1.6.4)

Historical release notes: the builder and staging instructions above supersede
the original commands and external delivery-folder layout described below.

Per the user's audience, Linux and macOS packaging is gone: `build.linux`/`build.mac` were
removed from package.json, `dist:linux`/`dist:mac` scripts deleted, and `npm run dist` is now
`electron-builder --win portable zip --x64`. New scripts: `release:win`, `release:android`,
`release` (tests first), and `stage` → `scripts/stage-artifacts.js`, which copies builder
output into `app-builds/`, signs the release APK, and **fails an audit** if any
`.AppImage`/`.deb`/`.dmg` appears or if the current version's exe/zip/apk are missing
(`node scripts/stage-artifacts.js --check`, enforced by `test/packaging.test.js`).

Two real bugs surfaced while writing it, both mine, both caught by verification rather than
assumption: the first draft deleted already-shipped artifacts whose build sources were absent
(now it only replaces a file whose new source actually exists), and its stale-version regex
`^yachan-watch-([0-9][^-]*)` captured `1.6.4.apk` as the version, so the script deleted the
APK it had just signed - the version match is now `\d+\.\d+\.\d+` and every copied or
signed file is stat-verified afterwards. This saves ~103 MB and one full build per release.

## 4t. Stream-end notifications (v1.6.5)

Start and end shared one switch, one sound and one urgency, and the end time was often just
"when the app happened to look again". Now:

* `notifyOnLiveStart` / `notifyOnLiveEnd` split out of `notifyOnLive`; `liveEndSilent`
  (default on) delivers an end quietly and `liveEndQuietHours` (default on) defers it through
  quiet hours, while 开播 stays critical and always breaks through;
* adapters record `lastSeenLiveAt`, so `live_end` carries `endTs` bounded by the last real
  sighting plus `endApprox`/`endUnknown`; `liveEndLine()` words it honestly
  `（11/28 21:00 开播，最后确认直播中 22:35，实际结束时间未监测到）` instead of inflating the session;
* the same formatter is reused by the desktop popup, the feed card and the Telegram caption —
  the card previously re-implemented the wording and dropped the approximate case, which a
  QA probe caught; `src/renderer/timefmt.js` now mirrors `liveEndLine` for the classic-script
  renderer, and a test forbids re-introducing a second implementation;
* `liveBoard()` gained the previous session (`lastStart`/`lastEnd`) and now includes MissEvan
  rooms, so the board cannot keep showing LIVE after a stream ended.

`scripts/verify-live-end.js` walks adapter → accept → policy → Telegram gate, including the
app-was-asleep scenario. `scripts/seed-end-scenarios.js` seeds a profile for screenshots.

## 4y. X history was gated on the poll strategy (v1.6.10)

The v1.6.9 run report read `X: 抓取 29 · 新增 12 · 翻页 1 · ✗ 未到窗口起点 · 当前策略 browser
不支持向更早翻页` **while 设置 → ④ said 「✓ 已抓到 X 会话 Cookie」** - i.e. a capable strategy
existed and was refused. My own v1.6.7 fix caused it: `check()` stores the winning strategy in
`state.strategy` so the sidebar can label the pass, and `loadOlder()` treated that field as a
*configuration* for paging, so `browser` (a head-page strategy with no cursor) blocked backfill
entirely. A 60-day sync therefore archived exactly one rendered screenful.

* `loadOlder()` chooses a cursor-capable mode itself: cookies → `graphql`, bearer → `api`, and
  only if neither exists does it return the unsupported message (which is then true).
* `ensureRestId()` was extracted, because history can now run before any GraphQL poll and
  `vars.userId` was previously filled from a field only the poll set.
* `graphqlPageItems()` replaced the history branch's private walker, which still expected
  `content.tweet` / `content.itemContent.tweet` and silently parsed **0 tweets** from the payload
  the poll parsed correctly - the reason paging looked "unsupported" even where a cursor existed.
  Deduplicating the two walkers removed 33 lines and is covered by tests asserting the same
  payload yields items through both entry points.
* Coverage semantics: an exhausted timeline (`hasMore:false`) now counts as covered with the note
  「已到该账号最早内容（翻到 …），近 N 天窗口已完整覆盖」. Claiming ✗ 未到窗口起点 for an account
  whose history we walked to its end was blaming the app for the account being quiet; a walk that
  stops because pages remain still reports ✗ plus the date reached (regression test for each).

`scripts/verify-x-resync-depth.js` runs the reported scenario end-to-end (browser returns 12
recent tweets, GraphQL serves two older pages): `抓取 16 / 新增 16 / 翻页 2 / ✓`, request sequence
`restId → tweets:page1 → tweets:page2`, archive ages `0…55` days. 272 offline tests.

## 4x. The transient resync window was a lie (v1.6.9)

The user's screenshot was internally contradictory: header `强制同步结果 · 近 60 天`, row
`X: 抓取 0 / 窗口外 26 / 新增 0`, yet the feed displayed X posts dated 10/31 and 10/30. All
three were consistent with one bug: `_resyncAccount` derived its floor from the run's
`days`, but the write filter `_window(list)` re-read `settings.general.backfillDays` (7).
So a 60-day sweep paged 60 days deep and then discarded everything between day 8 and day 60
as 窗口外 - any run wider than the saved setting silently could not backfill.

* `_window(list, runDays)` takes the run's day count (clamped 1-365) and both resync call
  sites pass `days`; the saved setting stays the default for ordinary polling.
* `fetched` now counts everything the adapter returned, with `outside` as the dropped subset
  - the old disjoint counters produced the impossible `抓取 0 · 窗口外 26`.
* `covered` requires `fetched > 0`: an account that answered nothing had proven nothing, but
  used to print `✓ 已覆盖`. When the sweep stops short, the reason column names the depth
  reached (`已回到 2026年11月1日，仍未到 60 天前的窗口起点`) instead of a bare cross.
* The button label reads the run value (`rsRunDays()`), not the saved setting, and re-renders
  as the number box is edited, so the number clicked matches the number reported.
* `scripts/verify-resync-window.js` proves it: backfillDays=7, run=60, 26 tweets aged 3-28
  days -> 抓取 26 / 新增 26 / 窗口外 0 and all 26 archived (old code: 0 / 0 / 26).

The two 10/31 and 10/30 rows in their feed were **not** stale-dated garbage: they are
correctly-timestamped history archived by an earlier wider sync. Resync only adds and
refreshes; it never deletes older rows, which is deliberate (deleted history cannot be
re-fetched once the platform stops serving it). Narrowing a sync window is not a way to
filter the list - the feed's own time range control is. 266 offline tests.

## 4w. Telegram shows the cover, not a url (v1.6.8)

Two user questions, both real defects:

* **Link previews never appeared.** `forward.telegramNoPreview` defaulted to `true` and had
  **no control anywhere in the UI**, so previews were permanently off and unfixable. The key
  is now `telegramPreview` / `telegramPhoto` (positive, both rendered as checkboxes in
  设置 → 转发), `telegramNoPreview` stays as a legacy alias so existing configs keep their
  intent, and the page link is emitted bare on its own line instead of `链接：<url>` because
  the prefix is what Telegram's preview matcher dislikes.
* **"Can the image be displayed directly, not an image link?"** Yes. The forward path only
  knew `sendMessage`, so it printed `封面：https://i0.hdslb.com/…jpg` as text. `mirror()`
  forwards whole items, so the forwarder now reuses `alertCaption()` and sends a ladder:
  `sendPhoto(photo=url)` -> on refusal, `fetchBytes()` + multipart `sendPhoto(photo=bytes)`
  for CDNs that block Telegram's fetcher -> on total failure, `sendMessage` with preview on.
  `send()` walks that ladder, and treats a 200 whose body contains `"ok":false` as a failure
  (Telegram does answer that way), which previously logged 已推送到手机 for an undelivered alert.

Structurally the bigger find: `main.js` skipped the bot path whenever
`forward.provider === 'telegram'`, so **the v1.6.6 card never reached users on the forward
channel** - they kept getting the old `⏹ B站直播结束 / 链接：…` text. Both senders now share
one caption builder, so there is one format again.

Two contracts I had to read instead of guess: `multipartBody(fields, file)` returns
`{boundary, body}` (not `headers`) and takes `{field, name, type, buffer}`; and byte
sniffing must window `new Uint8Array(buf.buffer, buf.byteOffset, n)` - `buf.buffer ?? buf`
reads a pooled ArrayBuffer's unrelated head bytes, which made a valid JPEG fail the image
check in both `telegram.js` and the new forwarder path.

`latestImage()`/`sampleAlert()` feed 发送测试消息 with a real archived item (image included)
instead of a hard-coded text-only sample, so the button now tests the photo path it claims
to test. Note the platform limit: a Telegram *photo* message carries no separate site-preview
card, so inline image and preview card are two different messages by design. 262 offline tests.

## 4v. Channel mix-ups and X staleness (v1.6.7)

Two reports, one root cause each:

* **One person's video appeared under every other talent.** Not the live board - the
  YouTube feed. `acctTarget()` read `(ctx.state.channelId)` **before** `account.channelId`,
  and an older build had written the first resolved `UC…` into *every* account's state, so
  each talent kept serving the same channel (different view counts per row are the
  separate copies of one fetch). Account identity now wins: a cache that disagrees with the
  account id - or with the handle it was resolved for (`state.channelHandle`) - is dropped,
  re-resolved and logged (`丢弃过期的频道缓存`). Handle-only accounts get a one-time
  handle -> id verification per handle (`state.channelChecked`), which is wrapped in
  try/catch so a failed verification cannot stop polling. Ids that are not `UC`+22 are
  treated as paste damage and re-derived from the handle. Rows already polluted in the
  store are cleaned at boot by `dedupeCrossChannel()`, which keeps the copy whose account
  really owns the channel (`_talentOwns`) instead of "keep the first", and deliberately skips
  `qq`/`missevan` where identical ids across accounts are legitimate. `warnSharedChannels()`
  tells the user when two talents were given the same uid/channel.
* **X said 0 条 while the embedded browser showed fresh posts.** The `ORDER.auto` comment
  claimed browser-first but the array was `['api','graphql','browser',…]`, and the loop
  returned on the *first non-empty* result - so a GraphQL answer of 25 months-old tweets
  counted as success and the logged-in browser never ran. Order is now
  `['browser','graphql','api','syndication','rss']`, and a result whose newest tweet is
  outside the window no longer short-circuits: it is collected in `staleResults`, the chain
  continues, and if nothing is recent the alert says `N 条推文 · graphql · 最新仅到 <date>`
  with `staleOnly: true` instead of pretending there was nothing to fetch. 设置 → ④ now
  offers `browser（只用内置浏览器）` for users who do not want any API call at all.

Three existing fixtures had to be corrected while doing this: they used stub ids like
`UCx`/`UCxxxx` that a real channel id can never match, which is exactly what the new
validity guard rejects - and writing realistic ids is the right fix, not loosening the
guard. `ctx.days` (not a new setting) is the staleness horizon. 254 offline tests.

## 4u. Telegram alerts became cards (v1.6.6)

"通知里没名字，不知道是谁" was real: `sendAlert` received emoji + title + body, and the
title adapters set is generically `🔴 B站开播了！`, so the person lived only in a field the
caption ignored. The caption is now a structured card, always in this order:

```
⏹ 已下播  <b>棠果Anthea</b>
B站 · 房间 1764823434
泥嚎！陪我聊天——小果暂时跟各位说再见了！
🕒 开播 11月28日 21:33 - 结束 11月29日 00:40 · 本场时长 3 小时 7 分
https://live.bilibili.com/1764823434
```

* line 1 is always `event + bold person`; the name falls back through account label →
  author → room id from the URL → place label, so a nameless alert is structurally
  impossible (tested with `{}` and blank inputs);
* `eventLabel`/`placeLabel` phrase the platform line (`B站 · 房间 x`, `YouTube · @h`,
  `X · @h`, `猫耳FM · 房间 x`), and generic adapter titles are dropped in favour of the
  real stream/post text;
* 直播结束 always shows a duration - computed from the stamps when the adapter did not
  supply `durationMin`;
* live `live_end` items now carry a cover: adapters cache `lastCover`/`liveCover`/`lastThumb`
  while streaming, because Bilibili stops returning `user_cover` after the stream ends and
  the alert would otherwise degrade to a text-only message;
* body text is capped (140 chars per line, whole caption trimmed by dropping the least
  important line rather than truncating the name), reversing the earlier "no body at all"
  rule that had made cards content-free.

Two self-inflicted bugs were caught by verification while doing this, both worth recording:
`alertCaption` had been defined **twice** (the later, older definition silently shadowed the
new card code, so my first "fixed" outputs were actually the old text), and a caller-side
`kind` omission plus a regex requiring a trailing `！` made inferred events wrong. Both are
now covered by tests (`a live card that forgets kind…`, `card content is bounded…`).

## 5. Layout

```
src/core/       config · store (atomic JSON) · item model · scheduler+dedupe (manager)
                notifyRules (pure policy) · util (fetch/xml/text) · wbi (Bilibili signing)
                history.js (backfill window maths + JP/CN/EN relative-date parsing)
src/adapters/   twitter · bilibiliDynamic · bilibiliLive · youtube · qqChannel
src/main/       main (window/tray/IPC) · browserSession (hidden Chromium per site)
                qqBridge (127.0.0.1 push server) · notifier (OS popup)
                mobileServer (token-protected read-only phone page over LAN)
src/core/notifyRules.js  quiet hours / keyword escalation / burst coalescing (pure)
src/core/forwarders.js   ntfy · telegram · pushover · webhook outbound alerts
src/preload/    contextBridge (no node in the page)
src/renderer/   index.html · styles.css · app.js · demo.js
scripts/        probe · headless · qq-example-push · serve-preview
test/*.test.js 150 offline tests (fixtures, no network)
scripts/ui-qa.js      in-renderer smoke test, driven by main.js under YW_QA=1
```

Adapters are Electron-free (`check(ctx)` → `{items, ok, detail, hint}`), so the
same engine runs in the CLI. Each adapter is a small state machine: cursors and
live-session flags persist in `state.json`, item ids are de-duplicated forever
(or until 清空).

## 6. Troubleshooting

| Symptom | Meaning | Fix |
| --- | --- | --- |
| `HTTP 412` / `-352` Bilibili | risk control on this IP (datacenter/VPN/proxy) | login via built-in browser, or paste cookies; keep polling from a home IP |
| `HTTP 429` X | anonymous embed limit | bearer token / cookie / browser session; the app backs off automatically |
| YouTube only reports videos, never "LIVE" | YouTube bot-gating of the player endpoint on that IP | the RSS path still announces a stream start as a new item; run on a residential IP for the `live_stream`/innertube probe |
| QQ `EADDRINUSE` | another instance holds 8789 | 设置 → change `bridgePort` (the panel reports the real listener state) |
| Nothing but 未检查 | source disabled | 设置 → enable that source |
| No desktop popups | Linux without a notification daemon / macOS permission | in-app toasts + sound still fire; grant notifications in System Settings, or use 诊断 |

Data lives in `<appData>/yachan-watch/` (or `$PWD` when `YW_DIR` is set):
`settings.json`, `items.json`, `state.json`. 设置 → 数据 exports everything as JSON.

## Verified in this build

`npm test` (272 offline tests: WBI signing, X's four response shapes, Bilibili
dynamic/live parsers, YouTube live state machine, store atomicity, QQ bridge,
notification policy, manager dedupe/silence rules) plus live runs:

| check | result |
| --- | --- |
| backfill (real network) | 一次点击 YouTube 拿到 **+30 条历史视频（覆盖至 2022-11-28）**，状态栏「已载入更早内容：+30 条」；B站动态在此 IP 返回 412 并按账号显示原因；QQ 桥模式明确回复「只收实时消息」 |
| QQ 本机抓取 | 剪贴板行按你的真实群名（Ya酱笑声护理协会 / 卡诺娅储备军大本营）正确归属；URL/密码/不相关群被过滤；未匹配群名进入待归属并可一键归属（有测试覆盖） |
| B站 自动补全 | `688053738 → 房间 22529843 /「卡诺娅Kanoa」`、`25760587 → UID 1377545740 /「やーちゃん_Ya酱」`（真实接口实测） |
| 布局/滚动 | 旧版实测 115%→溢出 84px、150%→358px 且无可滚祖先；新版 100–170% 全部 overflowPx=0、bodyScrollable=0，跳转 chips 与键盘滚动均可用（`test/layout.test.js`） |
| 日期修复 | 动态 id 不再被当成时间戳（原来会出现 1998 年）；未知时间显式标注「时间未知」而不是伪造 |
| MissEvan / 猫耳FM | `user_id=9` 实测抓到剧集「百炼成神」，`newest:"04"` → 文案「更新至 04 集」；Ya酱 `37680929` 合法返回空列表 → 提示登录而不是报错误配置；三个 feed 的 `page_size`/`page` 参数已核对 |
| 排序 & 窗口 | 探针日志 `[youtube] 丢弃 7 条早于 7 天窗口的内容`，信息流仅剩 11-26→11-21 且严格倒序；UI 侧对 6 个标签页逐一断言 `sorted_desc=true` |
| 日期修复 | 猫耳剧集行无日期 → `时间未知` + `≈`；YouTube 粗粒度「N 年前」→ `tsApprox`，不再伪装成精确时刻 |
| `npm run probe` (real network, 2 talents) | live board lists **both** rooms (`やーちゃん 25760587`, `卡诺娅Kanoa 22529843` → live title 「天命人酸败修仙大乱斗！」) · YouTube ok (RSS + live probes) · Bilibili 动态 / X report 412 / 429 **with the fix hint** on restricted IPs |
| QQ bridge | `npm run qq:test` → item lands in the feed, `live_start` alert fires, persists to `items.json`. Pushes with `{"account":"kanoa"}` (or the `X-Account` header) land on 卡诺娅's row; no hint falls back to the first talent |
| Electron boot under Xvfb | window + tray + all four tabs render, CJK fonts fine |
| 验证身份 against live Bilibili | `✓ やーちゃん_Ya酱 · 房间归属一致`, `✓ 卡诺娅Kanoa · 房间归属一致` (83,390 followers, room 22529843 → uid 688053738) |
| hidden browser session | loads and scrapes `live.bilibili.com/25760587`, returns the room title |
| UI smoke (IPC) | settings round-trip, search filter, pause toggle, diag rows + per-account subrows, live cards, 9 settings groups, watch-list verify button |
| 排序 / 窗口 | 真机探针：`[youtube] 丢弃 7 条早于 7 天窗口的内容`，信息流只剩 11-26→11-21 严格倒序；UI 断言 6 个标签页 `sorted_desc=true` |
| watch-list paste | links/bare ids mixed text → correct UID/room/handles; re-paste merges instead of duplicating |
| WebView portability (`npm run web:check`) | `require`/`process`/`Buffer`/`module` all undefined; 5 monitors ran; 13 cards at 420×860; add-talent persisted; ntfy forward 200; reload restored items/talents/settings |
| phone path (local rehearsal) | `npm run phone:demo`: QQ push → `live_start` → webhook body `{event:'live_start',talent:'kanoa',urgent:true}` received by the mock phone; read-only page 200 + 401 without token |
| phone path (real ntfy.sh) | publish `200`; polled message: title `🔴 开播 · 卡诺娅Kanoa`, `priority 4`, `tags ["rotating_light"]`, `click`=room URL |
| phone page at 410×860 | header LIVE pill, both talents, no horizontal clipping or overlap |

Dev flags (env-gated, no effect in normal use): `YW_DIR`, `YW_WAIT`,
`YW_SHOT=feed=/tmp/a.png,live=/tmp/b.png,…` (capture tabs), `YW_QA=1` (drive the UI
through IPC and print the result), `YW_BROWSER_TEST=1` (probe the hidden browser),
`YW_URL=http://127.0.0.1:3000/` + `YW_NOPRELOAD=1` (review the UI with mock data).

## 7. Notes on ToS / etiquette

Polling interval floors are enforced (≥15s; defaults 45s–3min) to keep load on
these services negligible. Cookie/browser-session scraping is for *your own*
account, personal use; the official X API bearer path is the compliant option for
anything heavier. Do not republish the scraped content — this app only shows it
to you.
