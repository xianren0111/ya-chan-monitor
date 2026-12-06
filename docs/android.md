# Android build (WebView / Capacitor)

The native Material Views rewrite is in progress. A navigation shell, initial
feed (including manual history sync), live and diagnostics views, monitor link, person renaming, polling,
Telegram and forwarding controls,
and a native-to-engine bridge are wired into an experimental native dashboard,
but that dashboard is not yet activated. The current UI and data storage remain
in the existing WebView until all native screens are ready. On narrow screens,
the WebView shows tabs for feed, live, diagnostics and settings below the header.

The monitoring engine is Node-free in the browser build (`npm run web:build` →
`src/web/out/engine.js`), and `scripts/webview-check.js`
proves it boots inside a sandboxed Chromium page with **`require`, `process`,
`Buffer` and `module` all `undefined`** — the same constraints an Android WebView
applies. So an APK is a packaging job, not a rewrite.

## Local sync with Windows

In the desktop app, enable **设置 → ⑮ 局域网同步** and copy the pairing code.
On Android, open the same settings section, enter the code and enable sync.
Both devices must be on the same IPv4 LAN, with clocks within five minutes.
Allow UDP 8792 for discovery and TCP 8791 for connections through the Windows
firewall on trusted private networks; Wi-Fi client isolation prevents discovery.
Keep the pairing code secret. Sync messages are encrypted; credentials such as
tokens and cookies remain local to each device.

The desktop's monitoring list and supported notification preferences replace
the phone's corresponding settings on first pairing. Subsequent offline edits
merge by latest edit time. While connected, the phone pauses monitoring and
Telegram command polling, receives desktop alerts as local notifications, and
syncs history. It resumes monitoring after disconnection. Read and starred
states are local; the desktop retains the most recent 500 sync alerts, and a
gap is reported if the phone misses older ones. A network partition or an
in-flight check may cause duplicate alerts. Android can suspend the WebView in
the background, so background monitoring and alert delivery are not guaranteed,
even with the optional foreground monitoring mode described below.
Physical Windows–Android discovery, notification delivery, and failover still
need verification on real devices.

To also monitor and forward from the phone while connected, enable **电脑在线时手机也监控并转发**
in the LAN sync settings. Configure the phone's own forwarding or Telegram credentials;
credentials are not synchronized. Synced desktop alerts are also forwarded by the phone
if it has not already detected them. Both devices may send the same alert, and monitoring
uses more battery and network traffic. Telegram command polling remains paused on the
phone while connected. This option is stored only on the phone and is off by default.

## 1. What already runs there (verified)

| Feature | Status in the WebView build |
| --- | --- |
| Watch-list (add / edit / remove / verify talents) | ✅ same code as desktop |
| Item model, dedupe, per-account status roll-up, live state machines | ✅ (`core/manager`, 44 unit tests) |
| Storage | ✅ `WebStore` → localStorage, chunked, survives reload (verified) |
| Outbound alerts (ntfy / Telegram / Pushover / webhook) | ✅ verified with a 200 from ntfy inside the WebView run |
| UI (timeline, 直播看板, 诊断, 设置) | ✅ renders at a 420×860 viewport |
| In-app `localStorage` notifications | ➖ needs a plugin (see §3) |
| LAN phone page, QQ local bridge | ❌ Node-only by nature — stay on the desktop |
| QQ official **gateway** mode | ⚠ works where a WebSocket exists (WebView has one); `ws` is Node-only, so the APK uses the platform `WebSocket` |
| QQ **session** mode (pd.qq.com scraping) | ❌ needs a second WebView + CookieManager; the desktop app is the right place for this one |

## 2. Build the APK on Windows

APK compilation is currently deferred. The builder is prepared, but no new APK
has been built or tested on a phone in this update. The verification records
below describe earlier runs, not certification of the current Android binary.

Prerequisites:

- Node.js 20+; run `npm ci` in the project folder.
- **JDK 17**, with `JAVA_HOME` set to its installation folder. Gradle 8.2.1
  cannot run on JDK 21.
- Android Studio SDK Manager: install Android SDK Platform 34 and Android SDK
  Build-Tools 34.0.0. Set `ANDROID_HOME` to the SDK folder (typically
  `%LOCALAPPDATA%\Android\Sdk`).
- The included Gradle wrapper downloads Gradle when needed; no global Gradle
  installation is required. The Android project already exists: do not run
  `cap init` or `cap add android` again.

```powershell
.\build-android-debug.bat --check # Check prerequisites using the project-local JDK and SDK
.\build-android-debug.bat         # Build the debug APK
.\build.bat android --check   # Prerequisites only
.\build.bat android --debug   # Debug APK, automatic debug signing
.\build.bat android           # Signed release APK
```

The debug helper prefers the JDK 17 and Android SDK in `.cache` when present,
and otherwise uses the configured environment. It calls the existing build
script directly through Node.js. The APK still uses the WebView interface;
the native redesign is not activated.

Release builds require an existing keystore and four local environment
variables: `YACHAN_KEYSTORE_FILE` (prefer an absolute path),
`YACHAN_KEYSTORE_PASSWORD`, `YACHAN_KEY_ALIAS`, and `YACHAN_KEY_PASSWORD`.
Set them in the terminal session that runs the builder, without committing
passwords or the signing key. Gradle reads them from the environment, not command
arguments. Missing credentials fail explicitly; there is no unsigned fallback.

For a first release, create a key interactively with JDK 17 `keytool`:

```powershell
keytool -genkeypair -v -keystore "$env:USERPROFILE\yachan-release.jks" -alias yachan -keyalg RSA -keysize 2048 -validity 10000
```

Back up the key securely. Reuse the same key to update an existing installation;
a different key cannot upgrade an APK signed by the previous key. The alias is
chosen by you; existing installations require their original key and alias.

The builder regenerates the web bundle/UI, runs Capacitor sync, then uses
`gradlew.bat assembleRelease --no-daemon` (or `assembleDebug`). Release signatures
are checked with `apksigner verify` before copying into `dist/release/`.
Release output: `yachan-watch-<version>.apk`; debug output:
`yachan-watch-<version>-debug.apk`. `SHA256SUMS.txt` records file hashes.
Staging replaces an existing output with the same filename. `versionName` comes from `package.json`;
increment Android `versionCode` in `android/app/build.gradle` for future updates.

`app-web/index.html` 是 WebView 入口（`scripts/build-webui.js` 由桌面端同一份
`src/renderer/index.html` 生成，只把脚本路径拍平，并去掉 demo.js）。`engine.js` 在没有
Electron preload 时接管 `window.yw`，所以 `app.js` 一行都不用改。
注意：这个目录里的 host 标记必须是**外部 js 文件**——页面 CSP 是 `script-src 'self'`，
写成内联 `<script>` 会被 WebView 直接拒掉（我第一版就这么踩了，实测 `PAGE_ERRORS` 里
出现 "Refused to execute inline script"，改成 host.js 后清零）。

## 3. Two things the APK must solve — and how

**a) CORS.**（已解决：`capacitor.config.json` 里 `plugins.CapacitorHttp.enabled = true`，实测 APK 内的配置文件确实带上了这一段） `api.bilibili.com`, `api.live.bilibili.com`, `x.com` and YouTube do
not send CORS headers, so `fetch()` from a WebView origin fails. The engine already
supports a swappable HTTP client:

```js
const { createEngine } = require('./src/web/engine');
window.yw = createEngine({ http: window.Capacitor.Plugins.Http }); // native requests
```

With `@capacitor/core`'s `CapacitorHttp` enabled (` Capacitor` config
`plugins.CapacitorHttp.enabled: true`) every request goes through OkHttp on the
device — no CORS, and the app works offline-demo mode with `?offline=1`.

**b) Background.** In **设置 → ⑯ Android 后台监控**, enable
**屏幕关闭时继续监控**. Allow app notifications
and leave the persistent monitoring notification enabled. A foreground service
and partial CPU wake lock help the existing WebView continue polling while the
screen is off, at the cost of increased battery use. Disable the switch to
release the wake lock. The preference is saved on the device. The service stops
when the activity is destroyed or the app is removed from recent tasks, and
the app attempts to restart it when reopened or brought to the foreground.
If restarting fails, the settings page reports the error and retains the preference.

This is best-effort, not a service-owned monitoring engine: Android or the device
manufacturer can still throttle or destroy the WebView or restrict networking.
It does not run after force-stop or reboot until the app is opened again, and
timely polling and notifications are not guaranteed. Verify screen-off behavior
on the actual device.

For more reliable 开播 alerts, keep the desktop machine (or a
  headless box / NAS) polling with the same engine —
  `npm run headless` — and let the phone receive the alerts via ntfy, Telegram,
  Pushover or your own webhook. This path is already built and was verified
  against real ntfy.sh, including CJK/emoji titles, `priority=4` and
  tap-through links.

**Notifications:** `npm i @capacitor/local-notifications`; `createEngine` posts
through the plugin automatically when `window.Capacitor.Plugins.LocalNotifications`
exists — the `deliver()` hook in `src/web/engine.js` is already written for it.

## 4. Verify the portability gate yourself

```bash
npm run web:build     # bundle + guard: no Node built-ins reachable from web entry
npm run web:check     # launches Chromium (file://, sandbox, no preload):
                      # ENV / BOOT / MONitors / UI / ADD_TALENT / FORWARD / PERSIST
                      # + screenshots/webview-feed.png
npm test              # 44 tests incl. md5-vs-node-crypto, WBI, parsers, web store
```

`web:check` output on this machine:

以下是对 **APK 里解出来的 assets/public/**（与源码 app-web/ 逐文件 sha256 相同）跑的结果：

```
ENV    {"require":"undefined","process":"undefined","Buffer":"undefined","module":"undefined","yw":"object","engine":"object"}
BOOT   {"platform":"web","talents":["やーちゃん","卡诺娅Kanoa","绝区零"],"lsKeys":["yachan:items","yachan:state","yachan:settings"]}
UI     {"cards":20,"groups":9,"talentOptions":4,"liveCards":3,"hasPhoneSection":true,"viewFeedActive":true}
PERSIST{"items":12,"talents":3,"forwardOn":true}
PAGE_ERRORS []
```

另外用 SDK 工具静态校验过 APK 本身：`apksigner verify` → v1/v2/v3 通过；
`aapt dump badging` → package `ai.qwenwork.yachanwatch`、label「やーちゃん Watch」、
minSdk 22 / targetSdk 34、`MainActivity` 可启动、权限含 `INTERNET`/`POST_NOTIFICATIONS`；
dex 内确认 `com/capacitorjs/plugins/localnotifications/LocalNotificationsPlugin` 存在。

## 5. QQ 频道的可行性排序（Android）

1. **收提醒**：桌面端跑 `session` / `gateway` / `bridge` 任一模式，转发到 ntfy → 手机照常收到（唯一可靠的「秒开播」方案，已实测）。
2. **APK 内 gateway 模式**：WebView 有 `WebSocket`，`src/core/qqGateway.js` 不用改；需要把 `CapacitorHttp` 注入进来取 token / `/gateway/bot`（CORS 原因），并且 Android 休眠会断线、依赖 op6 RESUME 重连。
3. **APK 内 session 模式**：要在 APK 里再开一个登录用 WebView 并共享 CookieManager —— 这是原生工作，不是打包工作。
