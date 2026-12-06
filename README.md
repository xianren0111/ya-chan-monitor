# やーちゃん Watch

基于 Electron 的 VTuber **监控名单**应用：将动态和直播汇总到统一信息流，
通过系统托盘、桌面通知和提示音提醒新动态与开播事件。

文档：

- **[应用说明](docs/APPLICATION.md)**：架构、适配器约定、数据模型与完整性、
  配置参考、通知与 Telegram 发送流程、时间处理、QQ 抓取、IPC 接口、
  构建发布、验证脚本、故障排查及已知限制。
- **[Android 打包说明](docs/android.md)**：WebView 与 APK 的构建配置。

默认监控名单包括以下人员，可在「设置 → 监控名单」中新增或移除：

| 人员 | B站动态 | B站直播 | X | YouTube | Twitch | QQ 频道 |
| --- | --- | --- | --- | --- | --- | --- |
| **やーちゃん / Ya-chan** | `1377545740` | `25760587` | `@yahchan88`, `@yaaahchan888` | `@Ya-chan` | `yaaaaaachan` | 本地推送桥 |

第六个来源：**MissEvan / 猫耳FM**（`https://www.missevan.com/<主页id>/`，例：Ya酱 `37680929`）。

每位人员会自动生成对应的监控账号、标签、未读计数和 QQ 消息归属规则。
新增人员只需填写一行；各来源的独立配置仍可覆盖自动生成结果：
`!id` 停用对应账号，`id |显示名` 修改显示名称。

| 来源 | 内容 | 抓取方式 |
| --- | --- | --- |
| X / Twitter | 监控名单中的每个账号 | API v2 · 账号 Cookie（GraphQL）· syndication · RSSHub/Nitter · **内置浏览器会话** |
| MissEvan / 猫耳FM | `37680929` 主页对匿名请求返回空列表（合法响应），界面明确提示需登录；`user_id=9` 实测抓到剧集「百炼成神」并解析 `newest: "04"` |
| 排序与窗口 | 各标签页实测 `sorted_desc=true`；YouTube 一次轮询丢弃 7 条早于 7 天窗口的内容，只剩 11-26…11-21 倒序 |
| Bilibili 动态 | 监控名单中的每个 `biliUid` | 签名 Web API（WBI + buvid3）· **内置浏览器会话**兜底 |
| MissEvan | 三个信息流按 `page` 游标翻页；缺日期时标记时间未知 |
| Bilibili 直播 | 监控名单中的每个 `biliRoom` | 公开房间 API · **内置浏览器网页读取**（开播/下播状态机） |
| YouTube | 监控名单中的每个 `youtubeHandle` | 频道 RSS（新视频/开播）+ 三重直播探测 |
| Twitch 直播 | 监控名单中的每个 `twitchHandle` | 桌面内置浏览器读取频道页（开播/下播） |
| QQ 消息 / 频道 | 你所在的群与频道 | 剪贴板捕获 / 本机辅助脚本 / 官方网关 / REST |
| MissEvan 猫耳FM | 主页 `user_id` | `/person/getusersound`、`/dramaapi/getuserdramas`、`/person/getuseralbum`（公开接口）+ 内置浏览器会话 |

监控在本地运行，Cookie、令牌和历史内容保存在用户资料目录中。

---

## 0. 现成程序（不用 npm）

构建产物汇总到 `dist/release/`，校验值保存在 `SHA256SUMS.txt`：

| 文件 | 平台 |
| --- | --- |
| `yachan-watch-<version>-portable.exe` | Windows x64，双击运行，无需安装 |
| `yachan-watch-<version>-win-x64.zip` | Windows x64，解压后运行 EXE |
| `yachan-watch-<version>.apk` | Android 5.1+，已签名发布版（可选） |

只构建所选平台。目前暂不编译 Android APK。
Windows 程序未进行代码签名，可能触发 Windows SmartScreen 提示。

## 1. 启动应用

```bash
cd ya-chan-monitor
npm install          # 安装依赖，包括开发依赖 Electron 和 electron-builder
npm start            # 启动桌面应用：窗口、托盘和通知
```

Windows 用户也可以双击 `start.bat`：首次运行会安装依赖，然后启动应用。
启动脚本还支持 `start.bat headless` 和 `start.bat probe` 两种模式。
脚本会将控制台切换为 UTF-8，确保中文、日文内容能够正常显示。
如果直接在命令提示符中执行 `npm start`，请先运行 `chcp 65001`。

**程序生成的日志仍使用英文。** 修改源码后，请先从托盘菜单完全退出应用再启动；
只关闭窗口可能留下旧进程。遇到 Chromium/DirectX 编译器（DXC）错误时，
完全退出后可尝试 `npm start -- --disable-gpu`，仅对本次运行关闭 GPU 加速。

### 独立 Telegram 卡片生成器

#### 简单 Python 版（不需要 Electron / Node.js）

安装 Python 3.10+（Windows 官方安装包包含 Tkinter），只需两个依赖：

```powershell
python -m pip install -r scripts\requirements-card.txt
python scripts\telegram_card.py
```

在小窗口粘贴 B站动态 / opus、B站视频、X 推文、YouTube 视频 / 直播 / 回放、
B站直播间或 Twitch 频道 / VOD 链接，点击
**Fetch post**，编辑作者、标题、正文或发布时间后 **Update preview**。
**Copy everything (PNG + caption)** 一次将 PNG、说明和原链接放入 Windows 剪贴板，
同时提供图片、纯文本及包含图片和说明的 HTML 格式。接收应用决定使用哪种格式，
不能保证 Telegram 等聊天软件一次粘贴就同时附上图片和说明。
仍可用 **Save PNG** 保存 900 像素宽的卡片，**Copy caption + link** 单独复制说明和链接；
把 PNG 附加到聊天后粘贴说明即可。修改链接或正文会禁用旧预览的导出，防止分享错误内容。
程序不启动监控、不下载视频、不自动发送消息，分享 `scripts/telegram_card.py`
与 `scripts/requirements-card.txt` 即可，无需打包 EXE。

B站使用 opus 内容接口；YouTube 使用 yt-dlp 读取元数据；X 使用官方公开嵌入接口，
支持文字 / 图片推文，但私密、已删除或不可嵌入帖子不能抓取，嵌入正文截断时会显示警告。
B站视频元数据接口返回 HTTP 412 时，会显示警告并读取同一视频公开页面中的元数据，
仍核对视频编号；其他接口错误不会触发此回退，公开页面无法访问或缺少数据时明确报错。
需要登录的 B站或 YouTube 内容可以选择自己导出的 **Netscape 格式 cookies 文件**，
不要分享该文件；程序不保存 cookies 文件路径，也不读取监控应用的凭据。
默认遵循系统 / 环境代理，网络或站点限制仍会明确报错，不会绕过域名策略。
YouTube 只需元数据，不要求视频下载格式可用；提取器的登录、格式和运行时警告
都会显示在窗口中，缺失内容不会被当作完整内容隐藏。
PNG 使用 Windows 中文字体及 Segoe UI Emoji，封面只取第一张图；自定义 B站表情
从帖子及转发原文的富文本元数据下载图片，保留透明度并按单个表情在正文内换行、绘制。
装饰星号、分隔线、箭头等字符按实际字形覆盖选择中文字体或 Segoe UI Symbol，
不会强制交给缺少该字形的表情字体；彩色 emoji 仍使用 Segoe UI Emoji。缺少所需字体或字形时明确报错。
接口返回 HTTP 图片地址时改用 HTTPS 下载，不降级到 HTTP；GIF 图片使用第一帧生成静态 PNG。
同一代码只下载一次；下载失败时显示警告并保留文字代码，不会阻止其他表情或正文生成。
B站转发动态使用醒目的粉色 `转发动态` 标记，复制的说明也明确标为转发；
原文及其第一张图片（或视频封面，如有）放在圆角框内并标注 `【转发自：原作者】`，
与转发者的评论区分。图片获取失败时会显示警告。
可编辑评论和原文；请保留正文中的转发来源标记，以便生成时正确划分原文。
原文无法获取时仍保留转发标记并显示警告。
过长正文显示截断提示。没有时间时显示未知，YouTube 仅有发布日期时标记为近似。

直播卡片及复制的说明包含状态、开播时间、可获取的结束时间和时长：

- 支持 `live.bilibili.com/<房间号>`、YouTube `/watch?v=...` / `/live/...`、
  `twitch.tv/<频道>` 和 `twitch.tv/videos/<VOD编号>`。
- YouTube 优先使用平台的直播起止时间；仅有一个起止时间及回放长度时，计算另一个并标记 `≈`。
  不会把视频上传时间当作开播时间；剪辑过的回放长度不一定等于整场直播时长。
  直播标题保留平台原文，不添加抓取时间，也不删除原始标题中已有的日期。
- Twitch 频道使用实际开播时间；完整 VOD 使用回放建立时间和长度估算，起止时间均标记 `≈`。
  检测到 VOD 仍在录制时不会生成结束时间，精彩片段等非完整存档不会伪造整场起止时间。
- B站直播时间按北京时间解析，再以本机时区显示。直播间接口没有可靠的历史结束时间，
  下播或轮播时显示结束时间未知；可尝试使用平台回放链接。轮播不会被标成正在直播。
- 正在直播时显示状态、开播时间和 `已播：HH:MM:SS`，不显示结束时间；下播后仍显示可获取的结束时间和时长。
  已播时长按抓取时间减开播时间计算，开播时间未知时不显示。时间为抓取时的快照，不自动递增，
  重新 **Fetch post** 可更新。
  直播卡片的开播时间字段只读，避免手动改动造成起止时间与时长矛盾；普通帖子的发布时间仍可编辑。

验证：`python -m unittest discover -s test -p test_telegram_card.py`。

#### Electron 版

双击 `start-card-studio.bat`，或运行 `npm run card:studio`，启动独立 Windows
程序 **Telegram Card Studio**。它不启动监控，不读取监控历史或机器人凭据，
登录会话单独保存在 `%APPDATA%\yachan-card-studio`。

1. 粘贴 B站动态 / opus、B站视频、X 推文或 YouTube 视频链接，点击 **Fetch post**。
   短链接（例如 `b23.tv`）须先在浏览器打开，复制完整链接。
2. 需要登录时，使用对应的 **Sign in** 按钮；完成登录并关闭登录窗口后重新抓取。
   私密、已删除内容、站点限制或网络故障会明确报错，不会用其他帖子代替。
   若提示 `ERR_BLOCKED_BY_CLIENT`，错误信息会显示实际失败的 URL；请检查网络 /
   域名策略是否允许该地址。B站动态和视频的内容接口使用 `api.bilibili.com`，
   并非只访问粘贴链接中的 `www.bilibili.com`；图片还会访问接口返回的 CDN 地址。
   程序只阻止隐藏抓取窗口的音视频播放，不阻止其他窗口或主进程下载。
   `card:fetch` 表示帖子抓取失败，`card:render` 表示生成卡片时失败。
   B站动态接口启用与监控程序一致的 opus 内容格式，空内容响应不会生成伪成功卡片。
3. 预览使用监控程序现有的 Telegram 卡片样式；可编辑作者、标题、正文和发布时间，
   点击 **Update preview** 更新。封面使用第一张帖子图片，图片下载失败会显示警告。
   缺失时间显示未知，YouTube 仅有发布日期时标记为近似；过长正文沿用现有截断提示。
4. 使用 **Save PNG** 保存，或 **Copy image** 将卡片粘贴到聊天，再用
   **Copy caption + link** 粘贴原帖链接。不会自动向 Telegram 或其他服务发送内容。

运行 `npm run card:build` 构建便携 EXE 和 ZIP：
`dist/card-studio/telegram-card-studio-<version>-portable.exe`、
`dist/card-studio/telegram-card-studio-<version>-win-x64.zip`。
若 NSIS 工具无法启动，可运行 `npm run card:build -- --zip` 只构建 ZIP。
分享 EXE 或 ZIP 后，接收者无需安装 Node.js 或监控程序；ZIP 须完整解压，
再运行其中的 `Telegram Card Studio.exe`。抓取帖子仍需要联网，
站点登录及系统代理使用接收者自己的环境。构建需要项目现有的 Node.js 20+ 和
开发依赖；与主程序相同，EXE 未签名。

验证：`node --test test/card-studio.test.js` 检查链接和抓取逻辑；
`npm run card:check` 使用离线页面和图片验证真实 Chromium 预览、编辑、PNG 保存、
剪贴板与错误处理，不访问真实平台或 Telegram。
若当前环境不能启动 Electron，可运行 `node scripts/verify-card-studio-browser.js`，
在浏览器打开输出的本地页面查看验证结果；此模式使用模拟桌面接口，
只验证真实画布渲染与界面流程，不验证操作系统剪贴板或原生保存对话框。

### Windows 与 Android 局域网同步

1. 两台设备连接同一 IPv4 局域网并校准系统时间。在电脑「设置 → ⑮ 局域网同步」
   启用同步，取得配对码；仅在可信网络使用，不要公开配对码。
2. 在 Android 应用的同一设置项输入配对码并启用。首次配对以电脑的监控名单和
   支持同步的通知设置为准，手机已有的对应设置会被替换；此后离线修改按最新
   修改时间合并。令牌、Cookie 等凭据不会同步，需在每台设备单独配置。
3. 连接时手机停止监控和 Telegram 命令轮询，由电脑监控；新提醒同步到手机本地
   通知。断开后手机恢复监控，重新连接后继续同步。Android 可在「设置 → ⑯
   Android 后台监控」启用屏幕关闭时监控；设置会保存，重新打开应用时尝试恢复。
   常驻通知和 CPU 唤醒会增加耗电，系统仍可能暂停 WebView 或网络，
   后台监控和提醒不保证及时。

发现使用 UDP 8792，连接使用 TCP 8791；请在 Windows 防火墙中仅对可信的专用网络
允许这两个端口，并确保 Wi-Fi 没有禁止设备互访。两台设备的时间差超过五分钟会
导致请求被拒。历史分批同步，未读和收藏状态各自保留；电脑最多保留最近 500 条
同步提醒，离线太久会显示提醒缺口。网络中断或切换时可能出现重复提醒。
目前尚未完成真实 Windows–Android 设备间验证，请先在实际设备上测试配对、提醒和断线恢复。

其他入口：

```bash
npm run probe        # 命令行监控健康检查，不打开图形界面
npm run headless     # 仅运行引擎，将通知输出到终端
npm test             # 自动化测试；部分集成测试需要网络
npm run qq:test      # 向 QQ 本地推送桥发送示例消息
npm run phone:demo   # 本地演练手机接收流程，无需凭据或外网
npm run webdev       # 在 :3000 使用模拟数据预览桌面界面
npm run web:build    # 打包不依赖 Node 的 WebView/Android 引擎
npm run web:check    # 在无 require/process/Buffer 的 Chromium 沙箱中验证
npm run web:serve    # http://localhost:3000/?offline=1，仅运行引擎和共享界面
```

### Windows 构建脚本

安装 Node.js 20+，在项目目录运行一次 `npm ci`，然后双击 `build.bat`，
或使用 PowerShell：

```powershell
.\build.bat --check             # 仅检查 Windows 构建前置条件
.\build.bat                     # 重新生成网页资源，构建便携 EXE 和 ZIP，并验证产物
.\build.bat android --check     # 仅检查 Android 配置，不构建 APK
.\build.bat android             # 已签名发布版 APK，需要本地签名配置
.\build.bat android --debug     # 调试版 APK
.\build.bat all                 # 明确选择同时构建两个平台
npm run stage -- win --check    # 验证已汇总的 Windows 产物校验值
```

`npm run dist`、`npm run dist:win` 和 `npm run release:win` 使用同一套 Windows
构建流程。Android 在 Windows 上使用 `gradlew.bat`，不依赖 Bash，详见
[Android 打包说明](docs/android.md)。

产物保存在项目内，不删除旧产物、依赖或运行数据。首次构建时可能下载公开的
Gradle 或打包工具组件。缓存默认位于 `.cache/`，可通过
`ELECTRON_BUILDER_CACHE` 和 `GRADLE_USER_HOME` 指定其他位置。

目前仅支持 Windows 和 Android 打包。在缺少沙箱辅助程序的 Linux 环境中，
应用会传入 `--no-sandbox`；macOS 和 Windows 不需要此处理。

## 2. 首次启动

应用启动后立即轮询，**首次历史抓取保持静默**，不会一次弹出大量旧内容通知。
当前正在进行的 B站直播例外：本场首次发现时提醒一次，之后不重复。

打开**诊断**页面，可查看各来源的健康状态、实际使用的抓取策略和处理建议。
新环境中的常见情况：

- `Bilibili 直播` 和 `YouTube` 使用公开接口，通常可直接显示**正常**。
- `X / Twitter` 匿名访问经常返回 `429`；`Bilibili 动态` 在云服务器、VPN 或代理
  IP 上经常返回 `412`。可按下一节配置登录。

### 配置 X 和 B站动态登录

任选一种方式：

1. **内置浏览器会话（推荐，无需申请密钥）。**
   在「设置 → X / Twitter」点击「打开内置浏览器登录 X」，在窗口中登录一次。
   会话保存在应用的独立分区 `persist:x`，监控直接读取真实时间线。
   B站有相同入口，使用 `persist:bilibili`；重启后会话仍保留。
2. **手动配置凭据。**
   X 可使用 API v2 Bearer 令牌，或供 GraphQL 使用的 `auth_token` + `ct0` Cookie，
   也可配置自建 RSSHub/Nitter 地址，支持 `{user}` 占位符。
   B站支持粘贴完整 Cookie，包含 `SESSDATA` 时可读取更完整的动态列表。

界面不会回显完整 Cookie 或令牌：凭据存入
`<userData>/yachan-watch/settings.json`，返回渲染界面时只显示
`__SET__:xxxx` 标记。

## 2b. 随时新增或移除监控人员

「设置 → **① 监控名单**」提供粘贴框，可输入链接或纯 ID。
应用会识别来源，并自动生成该人员的监控配置。

人员默认折叠为名称、启停状态和已配置平台的紧凑摘要；
点击后展开完整字段，同时只展开一人。顶部搜索可按名称、UID、
房间号、账号或 QQ 群名筛选，不改变监控配置。
验证、补全等操作刷新界面后保留当前展开项及搜索；
新增人员会自动展开。添加、导入工具收在单独的折叠面板中。

```text
https://space.bilibili.com/1377545740/dynamic    → B站动态
https://live.bilibili.com/25760587              → B站直播间，同时解析主播 UID 和名称
https://x.com/some_vtuber                       → X 账号，可一行多个或逗号分隔
https://www.youtube.com/@SomeChannel            → YouTube
https://www.twitch.tv/yaaaaaachan               → Twitch 频道
https://qun.qq.com/channels.html#/channel/123   → QQ 频道 ID
1377545740 25760587                             → 纯数字，查询接口后判断是 UID 还是房间号
新人酱 https://live.bilibili.com/9999           → 可混合输入，首行非链接文字作为显示名
```

使用时需要注意：

- **避免重复**：再次粘贴相同人员，会按 UID、房间号或账号合并到已有行，
  账号匹配不区分大小写；加载配置时也会合并已有重复项。
- **自动命名**：名称留空时使用 B站接口返回的主播名。
- **验证身份**：每行查询房间及主播接口，及时发现错误的房间号或 UID，
  显示「✔ 房间归属一致」或「⚠ 房间 UID 与此不符」。
- **停用不移除**：取消勾选后保留历史，但停止轮询；各来源仍支持 `!id` 单独排除账号。
- **移除人员**：展开该人员并点击「移除」；对应的人员账号会从监控配置中移除，已有历史记录保留。
- **名单搬迁**：支持移除、新增一行、复制名单 JSON，以及从导出文件导入。

新增人员后，各来源会立即生成对应账号及状态行，无需重复配置。

### Twitch 直播

在监控名单中填写 Twitch 用户名，或粘贴频道链接；默认将 `yaaaaaachan`
配置在やーちゃん名下。设置中的「Twitch 直播」可启停监视、调整轮询间隔
（默认 120 秒）或打开内置浏览器登录。首次发现正在直播时也会提醒。
只读取桌面内置浏览器中的频道页（包括频道头像上的 LIVE 标识），不额外调用 Twitch API；
网页自身仍会发送请求。头像没有 LIVE 标识时不会单凭这一点判断下播。
隐藏窗口静音，并尽量阻止播放器下载，检查后离开频道页。
网页结构变化、访问受阻或状态不明确时会报错并保留上次状态，不当作下播。
如果提示未找到直播状态，请在内置浏览器打开频道检查是否需要登录或有访问限制；
选择器超时本身并不证明网络不可达。
网页模式不支持网页版、安卓和无界面模式，也不提供历史直播记录；
由于网页未提供可靠的开播和结束时间，通知不会推测直播时长。

## 3. QQ 频道：不依赖第三方桥的接入方式

QQ 没有匿名读取接口，但可通过官方会话或机器人接口接入，不必依赖 OneBot/NapCat。
QQ 设置提供以下方式：

| 方式 | 能看到什么 | 前置条件 | 备注 |
| --- | --- | --- | --- |
| **`session` 网页会话** | 以成员身份可访问的频道 | 扫码登录，会话保存在 `persist:qq` | 使用腾讯官方频道网页 `pd.qq.com`，读取页面 DOM，不逆向私有协议；页面结构变化时诊断会提供 DOM 样本 |
| **`gateway` 官方机器人网关** | 机器人已加入的频道 | QQ 开放平台创建应用，配置 AppID/AppSecret、消息意图，并将机器人加入目标频道 | WebSocket 直连 `api.sgroup.qq.com`：`getAppAccessToken → /gateway/bot → op2 IDENTIFY → op1 心跳 → op0 事件`，断线使用 `op6 RESUME` |
| **`bridge` 本地推送桥** | 脚本、Tasker 或 HA 主动推送的消息 | 无需 QQ 接口凭据 | `POST http://127.0.0.1:8789/qq`，支持 `{"account":"yahchan"}` 或 `X-Account` 指定归属 |
| `bot` REST 轮询 | 与网关模式相同的范围 | 应用已开通消息接口 | `/channels/{id}/messages` 接口存在；开放平台通常以推送为主，优先使用网关 |

**为什么官方机器人不能直接读取别人的频道？**
机器人只能读取自己已加入的频道；如果不能将机器人加入主播频道，机器人接口就无法访问。
关注他人频道时，可使用网页会话，或将本机已捕获的消息发送到本地推送桥。

已核对的接口细节：

- 鉴权格式为 **`QQBot <token>`**。错误格式会得到不同错误码：
  `Bot` → `11242`，`Bearer` → `11241`，`QQBot` 无效令牌 → `11244`。
  早期 REST 代码使用了错误的 `Bot` 格式，已修正并加入回归测试。
- 凭据错误会直接显示，例如无效 AppID 返回「机器人不存在」，错误码 `10004`。
- Electron 主进程使用 Node 20，没有全局 `WebSocket`，因此网关按需加载依赖 `ws`；
  Node ≥22 的命令行运行环境可使用平台自带的 WebSocket。
- 消息意图位掩码可配置，默认 `4608`，对应公域频道消息和频道消息；
  可启用沙箱地址 `sandbox.api.sgroup.qq.com`。
- `GUILD_MSG_CREATE / AT_MESSAGE_CREATE / C2C / GROUP` 事件会清理
  `<at>`、`<face>`、`<img>` 等内联标记；开播类文本可识别为 `live_start`，
  并按 `channelId` 分配到对应人员。

```bash
npm run qq:test     # 验证本地推送桥
npm run phone:demo  # 演练桥接、转发和只读手机页面
```

## 3c. QQ 群聊和私聊：本机抓取，无需 QQ API

如果目标是本机已登录 QQ 中的群消息或私聊，可使用以下方式：

| 方式 | 操作 | 范围 |
| --- | --- | --- |
| **剪贴板捕获** | 在 QQ 中选中消息并按 Ctrl+C；应用按配置轮询剪贴板，默认 1.2 秒，命中规则后入库并提醒 | 群聊、私聊和任意文本；本机处理，不注入 QQ |
| **`qq-watch-toast.ps1`** | 复制并解析 Windows 通知库 `wpndatabase.db`，使用系统自带的 `winsqlite3.dll`，将 QQ 通知推送到本地桥 | 需开启 QQ 通知并显示通知内容，无需额外安装组件 |
| **`qq-watch-uia.ps1`** | 使用界面自动化（UI Automation）读取 QQ 窗口中的可访问文本，与讲述人使用同一套无障碍接口 | 只读取可见窗口，不挂钩、不修改内存 |

辅助脚本会从应用的 ASAR 包解压到 `%APPDATA%\yachan-watch\helpers\`，
设置界面提供可复制的命令。**先添加 `-DryRun`**，确认实际捕获到的内容。

剪贴板中形如「群名⏎内容」但尚未匹配归属的文本会进入**待归属**列表。
选择对应人员后会记住群名，之后复制同群消息时自动归属。

### Windows QQ 桥接启动脚本，无需注册机器人

前置条件：Windows、PowerShell 5.1+、正常登录的 QQ 账号，
并且已加入要监控的群聊或频道。
**不需要 QQ 开放平台应用、AppID、AppSecret、机器人账号、OneBot 或 NapCat。**

1. 使用 `start.bat` 启动桌面应用。在 QQ 设置中启用 QQ，
   选择**本地推送桥（`bridge`）**并保存，默认端口为 `8789`。
2. 打开目标 QQ 聊天，并保持窗口可见。
3. 在项目目录运行 `start-qq-bridge.bat -DryRun`，先检查文本预览。
   非 ASCII 字符会显示为 `\uXXXX` 转义。如果没有输出，可尝试
   `start-qq-bridge.bat -ListTypes`。
4. 运行 `start-qq-bridge.bat` 开始向信息流发送捕获文本。
   按提示选择**被监控人员**的 QQ 账号，或传入
   `-Account qq-yahchan`，替换为实际账号键。
   如果 QQ 有多个可见窗口，还需选择要捕获的窗口。
   只有所选窗口的文本会归属到所选人员。
5. 切换到属于其他人员的聊天前，先按 **Ctrl+C** 停止捕获。

启动脚本读取应用保存的端口和可选桥接令牌，不修改设置，也不打印令牌。
`-CheckOnly -Account <key>` 仅验证桥接服务，不读取聊天文本。
自定义资料目录可使用 `-SettingsPath "<path>\settings.json"`，
或与应用相同的 `YW_DIR` 环境变量。

打包版在 QQ 设置中提供等效 PowerShell 命令，并将启动脚本解压到
`%APPDATA%\yachan-watch\helpers\qq-watch-bridge.ps1`。

### 同时监控多个可见聊天或频道

将每个目标聊天分别打开为独立 QQ 窗口，然后运行：

```powershell
.\start-qq-bridge.bat -MultiWindow -DryRun
.\start-qq-bridge.bat -MultiWindow
```

启动脚本列出每个窗口的标题和句柄，逐个询问归属人员；输入 `0` 跳过。
归属由窗口句柄决定，不依赖消息关键词。不同窗口中的相同文本会分别保留。
请保持窗口可见；窗口关闭、重新打开或切换聊天后，应停止并重新启动捕获。
不能监控尚未打开的频道、后台隐藏频道，或同一窗口中的多个隐藏聊天标签。

两个 Windows 辅助脚本均保留 UTF-8 字节数组上传类型。
旧版可能将字节展开为 `123 34 ...` 数字字符串，被桥接服务存为 `raw` 消息；
现在会拒绝正文无效的 JSON 请求，而不是将其入库。
按 Ctrl+C 停止旧脚本，再重启桌面应用和辅助脚本以加载修复。
已经归档的数字消息不会自动改写或删除。

界面自动化捕获仍属于实验功能：只读取可见窗口中的可访问文本，
可能包含界面标签，不能恢复未打开的聊天、完整历史或图片；
同一窗口的一次捕获过程中会对相同文本去重。
它不是 QQ 私有接口读取器。工具会话未检测到 QQ，
实际抓取能力仍需在你的桌面通过试运行确认。
如果 QQ 不提供可访问文本，请改用剪贴板捕获或 Windows 通知脚本。

### 手动清理 QQ 消息

在「设置 → ⑧ QQ 消息 / 频道接入 → QQ 消息手动清理」中：

- 输入正整数天数，点击「按天数清理 QQ 消息」，删除早于该时间的 QQ 记录。
- 点击「清空 QQ 消息」，删除所有未收藏 QQ 记录，包括时间未知的消息。
- 两种操作均需确认，只影响 QQ，不清理其他来源，并保留已有 `star` 收藏标记。
  当前界面没有收藏按钮，这项保护适用于数据中已有的标记。
- 按天数清理保留时间未知的消息，避免误删；QQ 同步正在运行时不能清理。

清理结果立即保存。普通重新同步仍保留历史，不会自动执行清理。
QQ 桥接或剪贴板捕获的消息无法通过重新同步恢复，请谨慎删除。

## 3d. B站：只需 UID，其余自动补全

侧栏、来源筛选、诊断和强制同步入口统一显示为 **Bilibili**，
同时包含动态与直播；未读数量合计，动态或直播任一启用时平台入口可用。
卡片、详细同步报告和配置仍保留动态/直播分项，既有记录和标记不需要迁移。
平台的「载入更早」只调用已启用的动态历史接口。

动态与直播共享 **3 个账号检查位置**，包括常规检查、自动补齐、手动回溯和强制同步；
动态最多占用 2 个，预留 1 个给直播，排队的直播任务优先执行。
每次适配器调用结束后释放位置，不让整轮历史同步持续占用并发。
两类检查频率仍各自设置，其他平台的并发行为不变。

### 网页替代轮询

在「设置 → ⑤ Bilibili 动态 / ⑥ Bilibili 直播」分别将**抓取策略**
改为「仅网页」，再用内置浏览器登录 Bilibili。两者共用该登录会话。
程序直接读取动态页面内容和直播页面已加载的房间状态，不主动请求监控 API；
网页读取失败会明确报错，不自动回退到 API，也不会把未知状态当作下播。
隐藏浏览器默认静音；读取 B站直播间时会阻止常见播放地址和媒体请求，
读取完成后离开直播页，尽量避免后台播放及持续下载。可见的登录窗口不受影响。
动态网页读取保留完整字符串编号，避免长编号舍入导致重复或错链。
对于点击跳转、没有动态链接的卡片，会读取卡片自身的编号属性或已加载的页面组件数据，
不额外调用 API；页面数据中的正文、封面和发布时间沿用已有解析器。
如果仍无法提取编号，同步报告会保留解析失败原因，不会只显示历史回溯限制。
视频动态仍从动态页读取，不额外检查投稿视频页；未出现在动态页的录播可能漏抓。
滚动前先抓取顶部新动态，滚动过程中按编号合并，避免虚拟列表移除顶部条目后漏抓。
每个账号检查完成后立即保存并显示新动态，不等待其他账号的慢网页或历史补齐。

仅网页模式也停用动态历史 API：「同步」只读取网页当前显示的内容，
不保证完整覆盖所选天数，不能通过「载入更早」调用历史接口。
新增人员时的身份查询与自动补全仍会调用 API，此策略只控制轮询与同步。
现有抓取策略不会被自动改写；「自动」仍是先尝试 API，失败后使用网页备用。
网页自身可能调用 B站接口，因此不能保证免于风控；网页加载较重，
多人监控时建议先用动态 180 秒、直播 90 秒或更长间隔观察。
此方式需要桌面版内置浏览器，网页版、安卓及无界面模式暂不支持，
选择后会提示不可用而不是悄悄请求 API。

在监控名单填写 `biliUid` 并点击**自动补全**，
或在粘贴框输入链接或数字，应用会调用：

```text
mid → 房间/名称   https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=
房间 → mid        https://api.live.bilibili.com/room/v1/Room/get_info?room_id=
mid → 昵称/头像    https://api.live.bilibili.com/live_user/v1/Master/info?uid=
```

验证示例：`25760587` → UID `1377545740` 和「やーちゃん_Ya酱」。
无直播间时明确说明，不留空；查询失败不会中断整个粘贴流程。

## 3e. 主题与字号

默认使用**浅色主题**，可切换为深色或跟随系统。
基准字号由 14px 调整为 **15.5px**，卡片标题约 16.4px。
顶栏 A−/A＋ 或「设置 → ② 外观」滑块支持 90%–170% 整体缩放。

浅色主题的对比度：正文 **7.7:1**、时间戳 **5.9:1**、
提示 **5.3–6.6:1**、来源标签 **6.5–17:1**，均达到 WCAG AA。
原 `--ink3` 对比度仅 3.8:1，已加深。
日期使用绝对时间，例如 `11-27 21:04`，并提供今天、昨天及日期分节条。

## 3f. MissEvan / 猫耳FM

在监控名单填写猫耳FM 主页地址中的数字：
`https://www.missevan.com/37680929/` → `37680929`。
粘贴链接也可自动识别，监控以下三个信息流：

| 内容 | 接口 |
| --- | --- |
| 声音 | `/person/getusersound?user_id=&page_size=` |
| 剧集 | `/dramaapi/getuserdramas?user_id=&page_size=` |
| 音单 | `/person/getuseralbum?user_id=&page_size=` |

需要注意：

- **匿名请求经常返回空列表**：`{success:true, info:{Datas:[]}}` 是合法响应，
  不代表配置错误。Ya酱主页存在此情况，界面会提示使用内置浏览器登录后抓取，
  会话保存在 `persist:missevan`。
- **平台很少提供日期**：剧集行缺少时间字段，分集的
  `create_time/modified_time/date` 可能均为 `0`；
  `/dramaapi/getdramainfo`、`/sound/getinfobyid` 等探测接口返回 404。
  条目标记为「时间未知」，以「更新至 NN 集」判断更新，不伪造时间。

## 4. 通知

- 🔴 开播和 ⏹ 下播事件绕过批量合并窗口。
- 关键词列表默认包含 `配信, 直播, LIVE, ガチャ, 緊急`，
  可突破免打扰时段，并在信息流中高亮。
- 直播看板并列显示 YouTube 和 B站直播；同时开播时按场次去重，
  B站开播按房间和本场开播时间记录已提醒状态，重启或重复同步不会重复提醒。
- 托盘显示未读数量、直播状态，并提供暂停、立即检查和快捷链接。
- Windows 任务栏叠加角标使用 `assets/badge.png`。

轮询间隔可调整：B站直播 45 秒，YouTube/X 120 秒，B站动态 180 秒。
开播检测延迟通常接近轮询间隔，普通动态按每轮结果批量处理。

直播看板将账号名称、直播状态和时间分行显示，不再重复显示人员名称。
长名称、标题和房间编号可完整换行；开播及最后确认时间各占一行，
窄卡片不会横向溢出，说明文字使用更清晰的字号与对比度。
信息流卡片只显示具体日期时间，不再附加“几分钟前”；直播已播时长仍保留。

B站启动、普通检查和强制同步都会对当前在播且本场尚未提醒的直播补发一次提醒，
即使开播已超过 30 分钟；历史动态仍保持原有静默规则。
相同标题的新场次不会被误判为旧场次，漏看下播后再开播也会按新的开播时间识别。
通知总开关、开播提醒开关和手动暂停仍有效。升级前没有本场提醒标记，
因此升级后的首次检查可能为当前直播补提醒一次；之后保存标记避免重复。

## 4a. 回溯多少天与「载入更早」

「设置 → ② 通知与常规 → **同步最近 / 自动保留 / 每次『载入更早』的天数**」默认 7 天：

- 首次运行仅保存最近 `backfillDays` 天的内容，不自动获取更早历史。
- 在信息流底部、诊断行或侧栏右键点击**更早 7 天**，
  每次向前推进相同天数，静默入库，不弹通知。
- 每个账号在 `state.json` 中保存 `coveredFromTs` 和独立游标：
  B站 `offset`、X `next_token` 或 GraphQL 游标、YouTube 续页令牌、
  QQ `msg_id`；下次从断点继续。
- `historyChunkDays` 可单独设置历史加载步长。
- 侧栏显示「至 M/D ↓」表示可继续加载，「至 M/D ✓」表示已到最早内容。
- 单次最多 8 页、约 300 条，避免一次加载过多；
  关闭跨日自动清理时，`maxItems` 控制旧式保留条数。

### 跨日自动清理

普通轮询日志中的 `Skipped … newly fetched items` 只表示跳过本次新抓取的、
超出同步窗口的内容，不删除已保存记录；实际跨日删除会记录为 `Daily cleanup`。

默认开启，可在同一设置区关闭。所有平台使用设置中的 `backfillDays`，
按**设备本地自然日**保留 N 天，包含今天及前 N−1 天。
例如设为 7 天、今天是 11 月 29 日：保留 11 月 23 日整天起的记录；
只有跨到 11 月 30 日后，才会删除 11 月 23 日的记录，不按小时或分钟逐条过期。

每天成功清理最多一次，并保存日期标记；错过午夜时在下次启动补做。
检查或同步正在运行时，等空闲后再清理。修改天数、重新同步或手动载入旧历史，
不会在已经清理过的当天再次触发删除；临时同步天数也不会改变保留天数。
已有收藏标记和时间未知的记录保留，去重记录及同步游标不清空。
开启后不使用旧式条数上限提前裁掉当天内容。

**注意：更早的手动回溯记录会在下一次跨日清理时删除，QQ 本地记录无法靠重新同步恢复。**
关闭自动清理可长期保存历史；QQ 手动清理和手动清空仍须用户主动操作。

| 来源 | 回溯方式 | 说明 |
| --- | --- | --- |
| B站动态 | `feed/space` 的 `offset` 游标 | 受风控影响，登录后成功率更高 |
| YouTube | 视频页的 innertube 续页接口 | 历史验证一次取得 30 条，日期由相对标签换算，覆盖到 2022-11 |
| X | API v2 的 `start_time`、`end_time`、`next_token`，或 Cookie GraphQL 游标 | 需要凭据；匿名 syndication 和 RSS 没有分页能力 |
| QQ 频道 | REST 模式按 `msg_id` 翻页 | 本地桥和网关只接收实时推送，不提供历史 |

## 4c. 字号缩放不应破坏滚动（v1.3.2）

`fontScale` 通过 CSS `zoom` **只作用于非滚动容器**。
旧版将 `document.body.style.zoom` 与 `.layout{height:calc(100vh - 96px)}`
和 `html,body{overflow:hidden}` 组合使用，导致视口高度也被缩放。
115% 缩放时溢出 84px，150% 时溢出 358px，且没有可滚动父容器，
设置底部及滚动条被裁掉。

修复后外壳采用不依赖 `vh` 的弹性布局；
`.content` 和 `.sources` 不缩放，只缩放内部子元素。
`scrollbar-gutter:stable` 预留滚动条空间，设置页增加固定跳转栏，
并支持 PageUp、PageDown、空格、方向键、Home 和 End。
相关约束由 `test/layout.test.js` 验证。

## 4d. 日期统一格式，不编造时间（v1.3.4）

显示日期统一为 `2026年11月27日 21:04`（`fmtCN`），
日期分节条同时显示星期及今天、昨天提示。修复的问题：

- **异常年份 `58876年1月18日`**：QQ 桌面提供 16 位微秒时间戳，
  旧规则将其误当毫秒。`normTs()` 现在按数量级区分秒、毫秒、微秒和纳秒，
  支持数字字符串及小数秒，例如 `Get-Date -UFormat %s`。
- **文本时间被置零**：`'1795797209943'` 曾被解析为 0，导致有效内容显示时间未知。
  `toTs()` 现在先解析数字，再解析相对或绝对日期文本。
- 无法识别的值，例如 B站动态 ID，仍标记为「时间未知」或 `≈`；
  条目保留排序和通知能力，不伪造日期。

## 4e. 实际抓取 N 天窗口，而不是假定已覆盖（v1.3.5）

设置 7 天窗口时，原有三个独立问题：

- **覆盖标签不准确**：`coveredFromTs` 只会变小，曾被历史加载或
  「4 年前」等相对标签推进到 2021 后便一直停留在那里。
  现在分别保存分页边界和实际数据范围，覆盖状态由
  `windowStatus()` 根据已保存条目计算。
- **轮询只抓第一页**：「检查更新」现在通过 `fillWindow` 按来源游标自动续页，
  最多补抓 3 次，保持静默且不越过窗口起点；每 30 分钟或配置变化后重新检查。
  不支持分页的策略会说明原因，例如未配置 X 凭据。
- **账号串行执行**：同一来源的账号现在并发轮询，结果保持原有顺序；
  单个账号异常不会中断其他账号，各来源仍使用独立计时器。

YouTube 社区动态也会抓取。视频 RSS 不含社区动态，适配器通过带动态页参数的
innertube `browse` 请求和续页取得 `postRenderer`，
解析 ID、文本、图片、投票选项、票数及 `/post/<id>` 链接。
只有相对日期时使用 `tsApprox` 或 `timeUnknown`。
历史实测单轮取得 12 个视频和 12 条动态，开关位于 YouTube 设置。

## 4f. 强制同步与归档完整性（v1.3.6）

`Manager.resync(source|'all', { days })` 对每个账号重新抓取整个窗口：

- 先清理账号增量游标。`CURSOR_KEYS` 包括 `sinceId`、`offset`、
  `page*`、`history*`、`posts*`、`lastMsgId`、`coveredFromTs`、
  `window*` 和 `seen`。
  保留身份字段 `channelId`、`userId`、`wbiKey`、`buvid`，
  以及直播状态 `live`、`liveVideoId`、`startedAt`、`liveStartSig`，
  避免把正在进行的直播再次通知为新开播。
- 按 `mergeItem()` 方式合并：绕过已见跳过逻辑，恢复丢失条目，
  原位刷新已有条目，并保留 `read` 和 `star`。
- 使用各适配器自身的分页能力，最多 12 页，只接收本次窗口内内容，
  不删除更早历史，也不触发通知。
- 按来源和账号报告抓取、新增、刷新、窗口外、页数及覆盖状态；
  无法翻页时提供真实原因，例如未配置 X 凭据或 HTTP 412。
- 同一来源同步期间暂停普通轮询，返回 `{ skipped: 'resync' }`。

存储使用临时文件、`fsync` 和原子重命名。
每次写入后均保留 `.bak1`、`.bak2` 恢复点；数据缩小时先备份。
损坏文件隔离为 `items.json.corrupt-<ts>`，不会静默当作空归档；
磁盘空间不足（`ENOSPC`）时保留旧文件。

`scripts/verify-resync.js` 验证单次写入后截断 `items.json` 的恢复能力：
旧版恢复 0 条，修复后恢复全部 6 条。

## 4g. Telegram 机器人：通知与远程命令（v1.3.7）

`src/core/telegram.js` 提供无额外依赖的 Bot API 客户端和命令循环，
在 `src/main/main.js` 中以 `tgBot` 接入。
通知可同时进入已有转发器和机器人；当 `forward.provider === 'telegram'` 时，
抑制机器人重复副本。

- **共用凭据**：读取 `forward.telegramToken` 和 `forward.telegramChat`。
  `telegram.*` 仅配置行为，包括 `alerts`、`commands`、`urgentOnly`、
  `silent`、`preview`、`pollTimeout`、`apiBase`、`allowChats` 和 `bootstrap`。
  `config.normalize` 限制有效范围，拒绝非 HTTPS 的 `apiBase`。
- **传输限制**：文本按 Telegram 的 4096 字符上限拆分，优先在换行处分段。
  HTTP 429 遵循 `parameters.retry_after`，仅额外重试一次。
  `{ok:false,description}` 直接显示失败。长轮询的客户端超时大于服务端超时，
  并设置 `retries: 0`，避免重复获取更新。
- **转义规则**：通知文本作为不可信数据进行 HTML 转义；
  命令回复使用预先生成的标记，仅逐项转义字段（`rawHtml`），
  避免链接标记显示成纯文本。
- **命令**：`/status`、`/now [src]`、`/sync [days] [src]`、
  `/latest [n]`、`/mute <min>`、`/chatid`、`/help`，
  分别调用管理器的检查、同步、信息流查询和通知控制。
  `/manage` 打开按钮菜单：选择平台和账号并确认移除，或选择添加后发送链接；
  菜单 10 分钟后过期，发送 `/cancel` 可取消。群聊中发送普通链接可能需要
  在 BotFather 关闭隐私模式，也可使用机器人私聊。
  `/monitors [页码]` 列出监控链接和标识；
  `/monitor_add <链接>` 添加，`/monitor_remove <链接或标识>` 移除单个来源账号，
  不删除此人的其他来源。支持 B站空间/直播间、X、YouTube、Twitch 和猫耳FM
  主页和直播间；QQ 频道仍需在应用内配置。
  添加 B站链接时沿用应用的自动补全，可能同时添加对应空间或直播间；
  已停用的来源需在设置中启用。列表仅包含已启用的账号，并标明停用的来源。
  命令按 `allowChats` 授权；未设置列表时使用配置的推送会话 ID。
  管理监控必须先显式配置会话 ID 或允许列表，引导模式不能管理监控。
- **恢复与错误**：`getUpdates` 偏移量保存在
  `state.json` 的 `stateFor('telegram','bot')` 中，重启不会重放旧命令。
  409 表示其他轮询器或 Webhook 占用，401 表示令牌错误，均会停止循环并说明原因。
- **本地验证**：`scripts/verify-telegram.js` 使用模拟 Bot API 和真实管理器，
  验证通知路由、转义、五条命令、`/sync 7` 强制同步、偏移量 105 的保存与恢复，
  以及 429 时恰好多调用一次。

v1.3.8 增加群迁移处理：普通群升级为超级群后，会话 ID 变成 `-100…`，
旧 ID 发送会返回 `Bad Request: group chat was upgraded to a supergroup chat`。
机器人读取 `migrate_to_chat_id`，保存别名，通过 `hooks.setChatId` 更新 ID，
并在 `new_chat_members` 事件中提示群 ID 和隐私模式说明。
接口错误同时给出操作建议，例如 `chat not found` 时先发送 `/start`，
409 时检查是否有其他轮询器或 Webhook。

WebView/Android 也创建真实 `TelegramBot`，支持通知、命令及本地静音，
不再对测试发送提示仅桌面可用；Android 应用在后台可能被系统暂停，因此不保证后台接收命令。
BotFather、群隐私模式及受限网络下 `apiBase` 的历史配置说明位于
`app-builds/README-使用说明.md`。

## 4h. 已登录却仍抓不到 B站动态（v1.3.9）

用户反馈已登录、动态为零，但状态显示正常。
检查 `bilibiliDynamic.check()` 后发现多个失败被混为正常空列表：

- **风控误判为空账号**：B站可能用 HTTP 200 返回业务错误 `-352/-412`。
  `apiFetch()` 现在通过 `isRisk` 识别，更新 WBI 密钥和 buvid3，
  重新签名后重试一次。
- **跳过登录会话**：旧版只在 API 抛异常时使用浏览器兜底；
  正常响应但列表为空时，刚登录的会话不会被读取。
  现在只要没有取得内容，就尝试浏览器会话。
- **解析结构变化被当作正常**：`raws.length > 0 && items.length === 0`
  表示解析器未识别数据。现在报告抓到 N 条但解析出 0 条，并提示提交诊断日志。
- 空同步不再返回 `ok: true`；同步结果显示抓到 0 条，而不是正常。
- `manager.bilibiliAuth()` 报告 `SESSDATA` 是否实际生效，
  以及来自内置浏览器还是手动粘贴，在 B站动态设置中显示。

名称一直显示「新艺名」是另一个问题：`mergeAccounts()` 让保存的账号标签
覆盖自动生成标签，导致模板名称无法随人员改名更新。
现在自动标签跟随人员名称，真正的自定义标签及 `labelCustom: true` 保留。

## 4i. 猫耳FM 直播间（v1.4.0）

Ya酱直播间为 `869215180`。
`/api/v2/live/869215180` 返回的 `creator_id` 与 `creator.user_id`
均为 `37680929`，与主页 ID 一致。

- `talent.missEvanRoom` 生成账号的 `roomId`。
  房间 ID 与人员 ID 是不同命名空间，不能将主页 ID 当作房间号。
- `fetchRoom()` 读取 `status.open`、`broadcasting`、`open_time`、
  `close_time`、`statistics.online|accumulation|attention_count`，
  使用与 B站直播相同的状态机生成 `live_start` 和 `live_end`。
  时长由实际时间戳计算，历史场次 22:31 → 01:13 为 162 分钟。
- 直播中每 60 秒探测一次，失败后退避 5 分钟。
- **自动发现兜底**：平台未提供可用的人员到房间查询接口。
  房间字段为空时，最多每 30 分钟扫描
  `/api/v2/chatroom/open/list?page_size=100`，
  按 `creator_id` 匹配并保存房间号。没有配置且未匹配时明确提示。
- 修复 `account.missevanId` 与 `deriveAccounts()` 写入的
  `missEvanId` 大小写不一致问题。统一由 `uidOf()` 兼容两种拼写，
  仅将纯数字账号键当作 ID，避免 `room-<id>` 得到 `NaN`。
- 修复测试中 `mv.check` 替身未恢复的问题，防止影响其他测试。

## 4j. 自动修复已迁移的 Telegram 群 ID（v1.4.1）

`getUpdates` 只保留约 24 小时更新。
如果机器人开始轮询前群已升级，迁移服务消息可能已过期，
用户只能看到发送失败和超级群迁移错误。

普通群 `-(peerId)` 到超级群 `-100(peerId)` 的转换有确定规则。
`send()` 现在使用 `migratedChatId()` 推导新 ID，重试一次，
通过 `hooks.setChatId` 保存；转发器共用 `forward.telegramChat`，也会同步修复。

已有 `-100` 前缀、正数用户 ID 或长度不合理的 ID 不改写。
两个 ID 都失败时，错误同时列出它们，并提示在群内使用
`/chatid@yourbot` 后选择「用最近会话」。

## 4k. 适配接口结构变化，解释空结果（v1.4.2）

用户反馈 X 和 B站都已登录，但仍报错。强制同步结果区分了两种情况：
B站抓到 13 条却解析出 0 条，是解析器问题；
X 抓到窗口外 99 条而窗口内为零，表示该账号近 30 天没有内容。

- `dynId()` 和 `dynText()` 兼容新旧字段：
  `id`、`id_str`、`dynamic_id(_str)`、
  嵌套的 `content/card/origin/modules`，
  以及 `module_dynamic.opus.summary` 和 `rich_text_nodes`。
- 仍无法解析时，`check()` 记录真实键路径并返回 `shapeSample`。
  受限环境无法直接复现用户响应时，结构日志可用于定位。
- 同步结果增加 `newestSeen`，包含被窗口过滤的最新内容，
  显示「抓到最新……」，以区分无新内容和登录、风控失败。
  说明同时展示适配器的 `detail` 与 `hint`，不再二选一。

## 4l. 防止剪贴板捕获自身内容（v1.4.7）

剪贴板捕获会把用户复制的任何文本作为候选消息，
包括应用自身的账号标签，例如「やーちゃん · QQ 频道」。
以下三层防止误入库：

1. `interpretClipboard` 拒绝标签形状的文本。
2. `manager.noteSelfCopy()` 记录应用写入剪贴板的文本哈希，
   有效期 10 分钟，`ingestClipboard` 拒绝重新捕获。
3. `purgeSelfCaptured()` 清理旧版本已经保存的误捕获条目，
   同时清理对应 `seen`，避免影响之后的真实消息。

渲染界面的复制按钮通过 `clip:self` 报告自身复制操作。

## 4m. B站轮询不再推进到旧动态（v1.5.1）

旧版 `check()` 使用的 `apiFetch()` 同时读取并推进分页游标：

```js
offset: state.offset || '',  page: state.page || 1,
...
state.offset = data.offset;  state.page += 1;      // 问题：普通轮询也推进历史游标
```

`loadOlder()` 使用相同字段，导致每次轮询或历史加载都继续向更旧页面推进，
再也不请求最新一页。

修复后普通轮询始终请求首页（`offset: ''`、`page: 1`），
仅保存续页令牌到 `state.latestOffset`。
历史加载使用独立的 `state.historyOffset` 和 `state.historyPage`，
首次从 `latestOffset` 开始，避免重读首页。
两组字段均加入 `CURSOR_KEYS`，强制同步时一起重置。

回归测试验证：连续三次轮询均请求首页，历史加载后的轮询仍从首页开始。

## 4n. YouTube 按人员监控独立频道（v1.5.5）

`deriveAccounts()` 已按人员生成 YouTube 账号，
但旧版 `check()` 只使用设置中的单一 `cfg.handle`，
导致所有人员轮询同一个频道，后续账号又被去重而没有内容。

- `acctTarget(ctx)` 按账号解析：`account.channelId` → `@handle` 账号键 →
  `UC…` 账号键。仅未通过人员名单配置时才回退到 `cfg.handle`。
  解析出的 ID 和账号名保存在各账号独立状态中。
- `probeLive` 和 `accountLabel` 使用实际账号，不再写死人员。
- 有效但空的频道订阅源返回 `ok: true`，说明没有公开视频；
  真正损坏的订阅源返回 `ok: false` 和具体原因。
  RSS 失败不再中断该频道的直播和社区动态探测。
- `normalize()` 合并同频道账号，只轮询一次，并在标签中保留所有人员名称。
- YouTube 设置列出实际监控人员，并将兜底字段标注为
  「默认频道 handle（名单未填时兜底）」。

### YouTube 直播预告

频道 RSS 不提供完整直播状态。应用会读取播放器元数据，将确认待播的内容显示为
「直播预告」和预定开播时间，归入开播/下播筛选，不当作正在直播，也不显示长描述。
判断依据为平台的预约和直播字段，不按标题关键词猜测；
普通视频、首映视频和已结束的直播录像仍归为视频。
已经入库且误标为视频的条目，在后续检查取得状态后会原位修正，保留已读和已有收藏标记。
预约实际开播时更新卡片并正常提醒一次。状态接口受限时会记录原因并重试，
不把单纯的直播内容标记当作正在直播。

## 4o. Telegram 通知缩短为图片和简短文字（v1.6.0）

旧机器人最多粘贴 900 字正文，手机上每条通知都需要滚动。
`TelegramBot.sendAlert()` 改为发送人员、标题、封面或帖子图片以及链接。

- 使用 `sendPhoto` 和 `photo=<item.images[0]>`，
  HTML 说明包含图标、人员、标题及原帖或直播间链接，
  由 `alertCaption` 限制在 1024 字符内。
- **CDN 兜底**：部分图片服务器拒绝 Telegram 直接获取。
  失败后应用自行下载原始字节，不添加 `Referer`，
  再通过 Node 的 multipart 或 WebView 的 `FormData` + `Blob` 上传。
- **图片识别**：仅接受 `ff d8`、`89 50`、`47 49`、`WEBP` 特征
  或 `image/*` 内容类型，大小为 1.2 KB–4.8 MB。
  HTML 错误页或 JSON 响应不作为图片上传，改用简短文本通知。
- `provider=telegram` 的转发器也采用紧凑格式，不附长正文摘录。
- 修复两个设置分组都标为 ⑬ 的重复编号。

## 4p. 时区、重复名称与开播延迟（v1.6.1）

- **时间偏移 8 小时**：旧版将 B站北京时间按 UTC 解析，
  `Date.parse(s.replace(' ','T') + 'Z')` 会把 20:37 变成次日 04:37，
  误标为预约中。`core/timefmt` 增加 `zoneTime()` 和 `cnTime()`，
  按 +08:00 解析，并限制异常未来时间；已对三个直播间验证。
- **人员名称重复**：账号标签本身已包含名称，
  `tailFor()` 现在剔除重复前缀。应用内检查得到 `dupNames=0`。
- **开播提醒被强制同步阻塞**：旧版同步期间对所有来源返回
  `{skipped:'resync'}`，直播间也停止轮询。
  现在 `kind === 'live'` 的来源不受此限制；
  动态宣布开播时，`liveFastLane()` 立即复查直播间，冷却 20 秒，
  不阻塞当前任务，并记录实际检测延迟。

## 4q. 防止 QQ 通知回声（v1.6.2）

应用自己的通知标题包含「🐧 QQ 频道 · 人员」，
旧 `qq-watch-toast.ps1` 通过 `QQ` 子串筛选通知，
因此把应用通知再次发送到桥接服务，形成假 QQ 消息。

修复分三层：

- 辅助脚本增加 `$SelfMarkers` 排除列表，并同步到 `SkipKeywords`。
- `manager.isSelfEcho()` 在入库时拒绝回声，即使用户仍运行旧脚本也生效。
- 启动时通过 `purgeSelfCaptured()` 清理旧版本保存的回声。

真实消息不受影响。QQ 设置也说明剪贴板和桥接模式不要求 QQ 号或频道 ID，
并列出其他模式的配置要求。辅助脚本保持 ASCII，可由 PowerShell 正常解析。

## 4r. 直播卡片显示开播、结束与时长（v1.6.3）

直播条目不再只显示单个时间戳，而是提供明确状态：

```text
🕒 开播 11月28日 18:29 · 正在进行 · 已播 2 小时 59 分
🕒 开播 11月28日 20:30 · 结束 11月28日 22:30 · 时长 2 小时 0 分
```

- `bilibiliLive` 从平台 `live_time`（+08:00）写入 `startTs`，
  下播条目写入 `endTs` 和 `durationMin`；
  猫耳使用 `open_time`、`close_time`。
  YouTube 无平台开播时间时使用 `startSource: 'observed'`，
  显示「首次检测到」，不冒充真实开播时间。
- 区分 `runningMin` 与 `pollDelayMin`：
  前者为发现时已直播多久，后者为距上次轮询的间隔，日志分别显示。
- 直播看板显示开播和上次结束时间，来自 `snapshot.lastStart/lastEnd`。
- Telegram 说明包含开播、结束和时长，避免延后查看通知时误判仍在直播。
- `rel()` 不再把略晚于当前的时间一律标为预约：
  超过一天显示预约中，未来几小时显示即将开始。
  卡片标题的重复 `·` 分隔符交由 CSS 处理。

## 4s. 发布平台限定为 Windows 和 Android（v1.6.4）

**以下为历史发布记录。当前构建和产物汇总方式以第 1 节为准，
已取代原命令及项目外的发布目录布局。**

根据目标用户平台，删除 `build.linux`、`build.mac`、
`dist:linux` 和 `dist:mac`。当时 `npm run dist` 使用
`electron-builder --win portable zip --x64`，增加了
`release:win`、`release:android`、先测试再发布的 `release`，
以及 `stage` → `scripts/stage-artifacts.js`。
当时脚本向 `app-builds/` 复制产物并签名 APK；
发现 `.AppImage`、`.deb`、`.dmg` 或缺少当前版本产物时审计失败。

早期验证发现两个问题：

- 没有新源文件时仍删除已发布产物，后来改为仅在有新源文件时替换。
- 版本正则 `^yachan-watch-([0-9][^-]*)` 将 `1.6.4.apk` 误当版本，
  删除了刚签名的 APK。后来改用 `\d+\.\d+\.\d+`，
  并在复制或签名后检查文件状态，避免每次重新构建约 103 MB 产物。

## 4t. 下播通知独立控制（v1.6.5）

开播和下播原先共用开关、提示音及紧急程度，
结束时间也经常只是应用再次检查的时刻。调整如下：

- 从 `notifyOnLive` 拆分出 `notifyOnLiveStart` 和 `notifyOnLiveEnd`。
  `liveEndSilent` 默认开启，下播静默发送；
  `liveEndQuietHours` 默认开启，下播遵循免打扰时段；
  开播仍作为紧急事件处理。
- 适配器记录 `lastSeenLiveAt`，下播条目的 `endTs`
  参考最后实际确认的直播时间，并附 `endApprox` 或 `endUnknown`。
  `liveEndLine()` 明确显示最后确认时间及实际结束时间未监测到，
  避免夸大直播时长。
- 桌面弹窗、信息流卡片和 Telegram 共用时间文案。
  `src/renderer/timefmt.js` 为传统脚本渲染器提供对应实现，
  测试防止再次引入重复逻辑。
- `liveBoard()` 增加上一场 `lastStart/lastEnd`，并支持猫耳直播间，
  防止下播后仍显示直播中。

`scripts/verify-live-end.js` 验证适配器、入库、通知策略和 Telegram 发送条件，
包含应用休眠场景。`scripts/seed-end-scenarios.js` 可生成截图验证资料。

## 4y. X 历史加载不再受本轮抓取策略限制（v1.6.10）

v1.6.9 的同步报告显示浏览器策略不支持向更早翻页，
但设置中已取得 X 会话 Cookie。问题来自旧修复：
`check()` 保存本轮成功策略到 `state.strategy` 供界面显示，
`loadOlder()` 却将其当作分页配置，导致无游标的浏览器首页策略阻止历史加载。
60 天同步因此只保存一屏内容。

- `loadOlder()` 独立选择可分页策略：有 Cookie 使用 `graphql`，
  有 Bearer 令牌使用 `api`，均没有时才说明不支持。
- 提取 `ensureRestId()`，保证历史加载在首次 GraphQL 轮询之前也能取得
  `vars.userId`。
- 用 `graphqlPageItems()` 替换历史分支的旧遍历器。
  旧代码只识别 `content.tweet` 或 `content.itemContent.tweet`，
  对轮询能够解析的响应却得到零条。
  合并两套遍历器减少 33 行，并测试同一响应能通过两个入口解析。
- `hasMore:false` 表示已到最早内容，算作窗口覆盖完成，
  同时显示实际翻到日期。仍有页面而提前停止时，
  保持未覆盖状态并说明到达位置。

`scripts/verify-x-resync-depth.js` 演练浏览器返回 12 条近期推文、
GraphQL 提供两页旧内容的场景：
抓取 16、新增 16、翻页 2、覆盖完成；
请求顺序为 `restId → tweets:page1 → tweets:page2`，
归档年龄覆盖 0–55 天。该版本记录了 272 项离线测试。

## 4x. 临时同步窗口使用本次输入值（v1.6.9）

旧版显示近 60 天同步，但抓取为零、窗口外 26 条，
信息流却已有 10/31、10/30 的 X 动态。
原因是 `_resyncAccount` 按本次 `days` 计算起点，
写入过滤器 `_window(list)` 却重新读取默认 7 天配置，
将第 8–60 天内容全部丢弃。

- `_window(list, runDays)` 接收本次天数，限制为 1–365，
  两处同步调用均传入 `days`；保存的设置仍是普通轮询默认值。
- `fetched` 统计适配器返回的所有内容，`outside` 是被丢弃的子集，
  不再出现抓取零条但窗口外 26 条的矛盾计数。
- `covered` 要求 `fetched > 0`；无返回内容不再冒充已覆盖。
  提前停止时说明实际到达日期，而不是只显示叉号。
- 按钮标签读取 `rsRunDays()`，输入框变化时同步更新，
  确保点击的天数与报告一致。
- `scripts/verify-resync-window.js` 使用默认 7 天、本次 60 天，
  返回年龄 3–28 天的 26 条推文，验证全部入库且窗口外为零。

原有 10/31 和 10/30 条目来自之前更宽的同步，时间正确。
强制同步只新增和刷新，不删除更早历史。
缩小同步天数不是列表筛选方式，应使用信息流的时间范围控件。
该版本记录了 266 项离线测试。

## 4w. Telegram 直接显示封面，而不是图片地址（v1.6.8）

当前图片卡片模式会把**直播封面与开播信息合成一张图片**，
机器人提醒与 Telegram 转发均适用。封面先通过程序现有网络层下载，
再按原比例放入卡片，不依赖 Telegram 去获取 B站图片，也不额外调用直播 API。
没有封面地址、下载失败或图片解码失败时，仍发送信息卡并在日志中记录原因，
避免封面问题阻止开播提醒。旧文字通知选项保持不变。
带表情元数据的 B站动态会在图片卡片正文内显示自定义表情；下载或解码失败时
保留原始表情代码并记录日志。每张卡最多加载 32 种表情，其余代码保留为文字。

修复两个问题：

- **链接预览始终关闭**：`forward.telegramNoPreview` 默认 `true`，
  界面却没有控制项。现在使用正向开关 `telegramPreview` 和 `telegramPhoto`，
  在转发设置中显示；旧键仍作为兼容别名保留。
  页面链接独占一行，不再添加影响预览识别的前缀。
- **封面只显示地址**：旧转发器仅支持 `sendMessage`。
  `mirror()` 现在转发完整条目，共用 `alertCaption()`，
  依次尝试 `sendPhoto(photo=url)`、下载字节后 multipart 上传，
  全部失败才使用开启预览的文本消息。
  HTTP 200 但正文为 `"ok":false` 也算失败，不再误报发送成功。

`main.js` 曾在 `forward.provider === 'telegram'` 时跳过机器人路径，
导致转发通道无法收到 v1.6.6 卡片。两条发送路径现在共用说明生成器。

同时修正两个接口使用错误：
`multipartBody(fields, file)` 返回 `{boundary, body}`，
文件参数为 `{field, name, type, buffer}`；
字节检测必须使用 `new Uint8Array(buf.buffer, buf.byteOffset, n)`，
避免读取缓冲池中不属于当前图片的数据。

`latestImage()` 和 `sampleAlert()` 使用含图片的真实归档条目测试发送，
不再用固定纯文本样例。图片与预览卡是不同消息类型；
「设置 → ⑨ 手机 / 远程推送」可分别开启「Telegram 图片卡片 + 链接」
和「Telegram 链接文字消息」；两项都开启会发送两条消息，第二条静音。
适用于所有来源的 Telegram 机器人提醒及转发，链接消息的预览可单独开启，
是否生成预览取决于 Telegram；通知无有效链接或发送失败时会明确报错。

## 4v. 修复频道混淆与 X 旧内容误判（v1.6.7）

两个反馈对应不同原因：

- **一位人员的视频出现在所有人员名下**：
  `acctTarget()` 优先读取旧 `ctx.state.channelId`，
  而不是 `account.channelId`，错误缓存导致所有人员访问同一频道。
  现在账号身份优先；缓存与账号 ID 或 `state.channelHandle` 不符时清理并重新解析。
  仅账号名配置会进行一次账号名到 ID 的验证，记录在 `state.channelChecked`，
  验证失败不阻断轮询。无效的 `UC` 加 22 位字符 ID 会重新从账号名解析。
  启动时 `dedupeCrossChannel()` 按 `_talentOwns` 保留真正所属人员的副本，
  跳过允许跨账号相同 ID 的 QQ 和猫耳。
  `warnSharedChannels()` 提示多位人员共用同一 UID 或频道。
- **内置浏览器有新内容，X 却显示零条**：
  自动策略顺序原为 `['api','graphql','browser',…]`，
  首个非空 GraphQL 旧内容结果阻止浏览器运行。
  现在使用 `['browser','graphql','api','syndication','rss']`；
  最新内容仍在窗口外的结果放入 `staleResults`，继续尝试后续策略。
  全部过旧时显示数量、策略和最新日期，并设置 `staleOnly: true`，
  不再假装未抓到内容。设置中提供仅使用内置浏览器的 `browser` 模式。

三个测试样例使用不真实的 `UCx`、`UCxxxx` ID，
现已改成有效形状，而不是放宽校验。
旧内容判定使用 `ctx.days`，没有新增配置。
该版本记录了 254 项离线测试。

## 4u. Telegram 通知采用结构化卡片（v1.6.6）

生成的图片下方保留简短文字与原始链接，第一行增加通知类型，例如
`【直播开播】 やーちゃん`、`【已下播】 棠果Anthea`、`【新动态】 やーちゃん`。
无需打开图片即可辨认开播、下播、直播预告、新视频或动态；正文仍只放在图片中。
机器人提醒和 Telegram 图片转发使用同一格式。
图片采用圆角信息卡、通知类型标签和大图布局；有可用头像时显示头像，否则显示名字首字。
图片底部显示帖子的发布时间；近似时间带 `≈`，无法确定时标注未知。
直播卡保留开播、结束等可用时间信息。
直播页已加载的 B站主播头像、动态作者头像和已验证的 YouTube 社区作者头像可用于卡片；
同一人员其他来源的通知也可复用其已存档的 B站动态头像。头像缺失或下载失败时显示首字，
不会为获取 B站头像额外调用 API；YouTube 未返回可验证头像时也可能显示首字。
帖子图片和直播封面按原比例显示，图片或头像不可用时记录日志并继续发送文字卡。

旧通知只有图标、通用标题和正文，忽略人员字段，
用户无法判断是谁开播。卡片现在按固定顺序显示：

```text
⏹ 已下播  <b>棠果Anthea</b>
B站 · 房间 1764823434
泥嚎！陪我聊天——小果暂时跟各位说再见了！
🕒 开播 11月28日 21:33 - 结束 11月29日 00:40 · 本场时长 3 小时 7 分
https://live.bilibili.com/1764823434
```

- 第一行始终为事件及加粗人员名；
  名称依次从账号标签、作者、链接房间号、地点标签取得，
  空对象和空输入也有测试覆盖。
- `eventLabel` 和 `placeLabel` 生成平台与地点说明，
  使用实际直播或帖子文本替代通用标题。
- 下播始终显示时长；适配器未提供 `durationMin` 时按时间戳计算。
- 直播过程中缓存 `lastCover`、`liveCover` 或 `lastThumb`，
  保证下播后平台不再返回封面时仍可发送图片。
- 每行正文最多 140 字符，超长卡片优先删除次要行，
  不截断人员名，调整了之前完全不显示正文的规则。

验证发现 `alertCaption` 曾重复定义，旧定义覆盖新卡片逻辑；
调用方漏传 `kind`，以及要求标题末尾有 `！` 的正则，也曾导致事件误判。
相关情况均已加入回归测试。

## 5. 目录结构

```text
src/core/       配置、原子 JSON 存储、条目模型、调度与去重
                notifyRules：通知策略；util：请求/XML/文本；wbi：B站签名
                history.js：回溯窗口及日文、中文、英文相对日期解析
src/adapters/   twitter、bilibiliDynamic、bilibiliLive、youtube、qqChannel
src/main/       main：窗口/托盘/IPC；browserSession：各站点的隐藏浏览器
                qqBridge：本地推送服务；notifier：系统通知
                mobileServer：带令牌保护的局域网只读手机页面
src/core/notifyRules.js  免打扰、关键词升级、批量通知合并
src/core/forwarders.js   ntfy、Telegram、Pushover、Webhook 通知转发
src/preload/    contextBridge，网页不开放 Node 接口
src/renderer/   index.html、styles.css、app.js、demo.js
scripts/        探测、无界面运行、QQ 示例推送、网页预览
test/*.test.js 自动化测试
scripts/ui-qa.js  YW_QA=1 时由 main.js 驱动的界面冒烟测试
```

适配器不依赖 Electron，`check(ctx)` 返回 `{items, ok, detail, hint}`，
同一引擎可在命令行运行。游标和直播状态保存在 `state.json`，
条目 ID 持续去重，直到用户清空记录。

## 6. 故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| B站 `HTTP 412` / `-352` | 当前 IP 触发风控，常见于机房、VPN 或代理 | 用内置浏览器登录或粘贴 Cookie，尽量使用家庭网络 |
| X `HTTP 429` | 匿名嵌入接口限流 | 配置 Bearer 令牌、Cookie 或浏览器会话，应用会自动退避 |
| YouTube 只有视频，没有直播状态 | 当前 IP 的播放器接口受到机器人检查 | RSS 仍可发现新直播条目；直播探测建议使用家庭网络 |
| QQ `EADDRINUSE` | 端口 8789 已被其他实例占用 | 在设置中调整 `bridgePort`，面板会显示实际监听状态 |
| 始终显示未检查 | 来源被停用 | 在设置中启用对应来源 |
| 没有桌面弹窗 | Linux 缺少通知服务，或 macOS 未授权通知 | 应用内提示和声音仍可使用；在系统设置中授权通知，并查看诊断 |

数据保存在 `<appData>/yachan-watch/`，设置 `YW_DIR` 时使用指定目录：
`settings.json`、`items.json` 和 `state.json`。
「设置 → 数据」可将全部数据导出为 JSON。

## 构建验证记录

历史构建记录包含 272 项离线测试，覆盖 WBI 签名、X 的四种响应形状、
B站动态和直播解析、YouTube 直播状态机、存储原子性、QQ 桥接、
通知策略、管理器去重及静默规则，并包含以下接口和界面验证：

| 检查 | 结果 |
| --- | --- |
| 历史回溯（真实网络） | YouTube 单次增加 30 条历史视频，覆盖到 2022-11-28；B站受限 IP 返回 412 并按账号说明原因；QQ 桥明确说明只接收实时消息 |
| QQ 本机抓取 | 剪贴板按实际群名归属，过滤 URL、密码和无关群；未匹配群进入待归属，相关逻辑有测试覆盖 |
| B站自动补全 | `25760587 → UID 1377545740 / やーちゃん_Ya酱` |
| 布局与滚动 | 旧版 115% 溢出 84px、150% 溢出 358px；修复后 100%–170% 的 `overflowPx=0`、`bodyScrollable=0`，跳转栏和键盘滚动可用 |
| 日期解析 | 动态 ID 不再误作时间戳；未知时间明确标注，不伪造日期 |
| 猫耳FM | `user_id=9` 取得「百炼成神」，`newest:"04"` 显示更新至 04 集；Ya酱主页为空时提示登录；核对三个信息流的分页参数 |
| 排序与窗口 | 过滤窗口外内容，信息流按时间倒序；对 6 个标签页验证 `sorted_desc=true` |
| 近似日期 | 猫耳无日期条目显示时间未知；YouTube 粗粒度日期标记 `tsApprox`，不伪装精确时间 |
| `npm run probe`（真实网络） | 看板列出直播间；YouTube RSS 和直播探测正常；受限 IP 上的 B站/X 错误附处理建议 |
| QQ 本地桥 | 示例推送进入信息流并保存到 `items.json`；开播提醒触发；`account` 或 `X-Account` 正确指定归属，无指定时回退首位人员 |
| Electron 在 Xvfb 中启动 | 窗口、托盘及四个标签页显示正常，中日韩字体可用 |
| B站身份验证 | 验证房间与主播 UID 的归属 |
| 隐藏浏览器会话 | 加载并读取 `live.bilibili.com/25760587`，返回直播标题 |
| 界面冒烟测试（IPC） | 验证设置保存读取、搜索、暂停、诊断子行、直播卡片、设置分组及名单验证按钮 |
| 名单粘贴 | 混合链接、纯 ID 和文字能正确解析；再次粘贴合并，不新增重复项 |
| WebView 兼容性（`npm run web:check`） | `require/process/Buffer/module` 均不可用；监控运行，420×860 页面显示卡片，新增人员和转发配置保存，刷新后数据恢复 |
| 手机链路（本地演练） | QQ 推送触发 `live_start`，模拟手机收到 Webhook；只读页面带令牌返回 200，无令牌返回 401 |
| 手机链路（真实 ntfy.sh） | 发布返回 200，通知含开播标题、优先级 4、标签及直播间点击链接 |
| 手机页面（410×860） | 显示直播状态和监控人员，无横向裁剪或重叠 |

以下开发标志通过环境变量启用，不影响正常使用：

- `YW_DIR`、`YW_WAIT`。
- `YW_SHOT=feed=/tmp/a.png,live=/tmp/b.png,…`：截取各标签页。
- `YW_QA=1`：通过 IPC 驱动界面并输出验证结果。
- `YW_BROWSER_TEST=1`：探测隐藏浏览器。
- `YW_URL=http://127.0.0.1:3000/` + `YW_NOPRELOAD=1`：使用模拟数据检查界面。

## 7. 服务条款与使用礼仪

应用限制轮询间隔不低于 15 秒，默认 45 秒至 3 分钟，避免给平台造成过多负载。
Cookie 和浏览器会话抓取仅用于你自己的账号及个人使用；
更高频或更大规模的 X 接入应使用官方 API。
请勿重新发布抓取内容；本应用用于个人查看和提醒。
