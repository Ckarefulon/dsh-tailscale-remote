# dsh-tailscale-remote

打开 DSH 就把本机 Web GUI 通过 **Tailscale Serve** 暴露到你的 tailnet 上，手机在任何网络下
打开一个网址就能用；DSH 退出时把这条路由撤掉。手机链接直接显示在
**「设置 → 通用 → 手机连接」**里，点一下就能复制。

> 给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的插件。
> 只需要「随时随地用手机连上自己电脑上的 DSH」这一件事，不引入任何第三方中转。

## 先看这个：手机怎么进

**最省事的办法：DSH 里打开「设置 → 通用」，往下找到「手机连接」那一行，里面就有链接，
点一下「复制」，发到手机上打开一次即可。** 那一行还能随时「更换密钥」——万一链接泄露，
换了之后旧链接和所有旧登录一起失效。

不想开 DSH 界面时，读状态文件也一样（字段是 `loginUrl`）：

```sh
# 装好并重启 DSH 后，执行（Windows 用 PowerShell 见下）
cat ~/.dsh/tailscale-remote.json
```

读里面 **`loginUrl`** 那个值，形如：

```
https://<你的机器>.<tailnet>.ts.net:7259/remote/<持久密钥>
```

**在手机浏览器打开它一次**（会自动跳转并登录），然后**存成书签/主屏幕图标** ——
这条链接跨重启不变，以后点一下就进。

Windows PowerShell 读法：

```powershell
Get-Content "$env:USERPROFILE\.dsh\tailscale-remote.json"
```

就这么两步：**拿到 `loginUrl` → 手机打开一次并存书签**。下面都是细节。

> DSH 的 Web GUI 要求一次**登录令牌**，没令牌只显示一句
> `dsh web authentication required; ...`。DSH Desktop 又**从不打印**那行链接，令牌还每次重启都换 ——
> 所以插件给你一条**存一次就永久用**的入口。

## 安装

```sh
dsh plugin --profile <你的 profile> add dsh-tailscale-remote
```

装完**重启 DSH**（新包需要重启才会加载）。之后每次开 DSH 它都会自己跑起来。

也可以从本地目录装：

```sh
dsh plugin --profile <profile> add -w /path/to/dsh-tailscale-remote
```

## 它做什么

启动时：

1. 确认 `tailscale` 真的在跑（**用 `tailscale status --json` 验证 `BackendState`，
   不是相信 `tailscale up` 的退出码** —— 见下文）。
2. 把 `https://<你的机器>.<tailnet>.ts.net:7259` 代理到 DSH 自己的 Web 端口
   （端口从 `webServer` 服务上读，不写死）。
3. 把 `<你的机器>.<tailnet>.ts.net:7259` 加进 DSH `/api` 的 Host 信任列表。
4. 打印手机可用的网址，并写一份到 `$DSH_HOME/tailscale-remote.json`。
5. **精简手机那个页面**（默认开，见下文）：只发手机真正需要的客户端插件，首屏插件
   从约 5.3 MB gzip 降到约 1.3 MB。远程端**默认精简**；侧边栏底部那个切换图标可以在
   精简 / 完整之间切换，**选择会记住**（写进状态文件、跨重启保留）。桌面端不受影响。
6. **把静态资源存到手机上**（见「缓存」一节）：插件包本身就是 `immutable` 长缓存，
   外壳 `/assets` 也由本插件补上 `immutable`。于是第二次打开只传 index 与真正变化的数据。
   对外文本响应启用 brotli（q5），index 带强 ETag（匹配 `If-None-Match` 时 304 零正文）。
7. **WebSocket 压缩加强 + 出站做差**（见「出站做差」一节）：DSH gateway 自己配的
   deflate level 1 调到 level 6（只改档位，不动协商字段）；`session/follow` 快照与
   `session/control` 基线在远端已有上一份时只发补丁（v2：投影按**键**级差分，只带 `tokenUsage`、
   `modelSelection` 等真正变化的键），`workspace/follow` 基线也纳入；客户端还原成完整原始帧交给 DSH。
8. **只读 RPC 条件缓存 + 值级差分**（见「只读 RPC」一节，`rpc-cache.js`）：每次请求宿主仍真实执行，
   结果没变只回 74 字节确认帧，结果变了回值级补丁（`session/list` 改一个会话 1.4 KB 而不是 282 KB），
   首次/失配回全量；覆盖 `session/list`、`models/catalog`、`session/projections`、`account/*` 等，
   写操作一律直通；大响应走 brotli。

退出时：只回滚**本次运行自己做过的事**——撤掉 7259 的路由、移除信任项；只有 tailscale
本来就是关着、由 DSH 拉起来的情况下才 `tailscale down`。

> 例外：如果 7259 上已经有一条**精确指向本实例 DSH 端口**的路由（几乎只可能是上次
> DSH 崩溃/被强杀留下的），插件会把它**认领**下来，退出时一并撤掉 —— 否则崩溃恢复
> 之后「关 DSH 就关掉」会永远失效，路由一直留在那儿。

## 为什么必须动信任列表

`tailscale serve` **保留客户端的 Host 头**（实测：从 tailnet 地址访问时，后端收到的
`host` 就是 `xxx.ts.net:7259`）。而 DSH 的 `/api` fence 要求 Host 是回环地址或命中
`trustedHosts`，否则一律 403 —— 表现为**手机上页面能打开、但一发消息就报错**。
插件在运行时把该 authority 推进 `connection.trustedHosts`（这是个可变数组，fence 每次
请求都读它），所以不需要改 profile 的 `cordis.yml`。

## 手机上怎么用（重点：怎么拿到登录链接）

DSH 的 Web GUI 默认要求一次**登录令牌**才让你进去，没有令牌就只显示一句话：

```
dsh web authentication required; reopen the URL printed by dsh web.
```

麻烦的地方在于：**DSH Desktop 从不打印这行链接**（它走 IPC，不走 `dsh web`），而令牌又是
**进程级**的、每次重启都换。所以本插件给你三个拿链接的地方，任选其一。

### ① 设置页里的「手机连接」行（推荐）

**设置 → 通用**，滚到下面有「手机连接」这一行：

- 里面是**手机登录链接**，一个只读输入框 + 「复制」按钮，点一下就能发到手机上。
- 旁边有「更换密钥」：点一下会先让你确认，确认后**旧密钥与所有旧登录一起失效**。
  - **换的到底是什么**：登录链接（`/remote/<密钥>`）只负责**换取**一张会话 cookie。
    密钥泄露后，如果对方已经用它登录过，他手里那张 cookie 是另一把签名密钥签的、
    有效期 10 年 —— 只换登录密钥完全不影响它。所以这里的「更换密钥」会**同时**换掉
    登录密钥**和**会话签名密钥，让泄露的密钥真正失效。
  - **代价**：所有设备（包括你自己的手机）都会被登出，需要用新链接重新登录一次。
    **点按钮的这台设备会被自动补发一张新 cookie、不掉线**，所以在电脑上操作最顺手。
  - 想只换链接、不踢设备？设 `revokeSessionsOnRotate: false`（此时泄露的旧 cookie
    仍然有效，只适合「我确定没人用过那条链接」的情况）。
- 还没就绪时会直接告诉你卡在哪一步（比如「Tailscale 没在运行」），而不是给你一个空框。

> 这一行只在你**打开设置页**时才请求一次状态（外加窗口重新获得焦点时刷新一次），
> 不轮询、不挂定时器。它注册在 DSH 自己的 `/api` 上，所以**只有已登录的浏览器**能读。

### ② 稳定登录入口（存一次书签就够）

插件会在 DSH 自己的 webserver 上注册一条路由：

```
https://<你的机器>.<tailnet>.ts.net:7259/remote/<持久密钥>
```

打开它就会 **302 跳转**到带令牌的地址、种下 cookie，然后你就进 GUI 了。

这条链接的密钥存在状态文件里，**跨重启不变** —— 所以手机上存一次书签，以后点一下就进。

> 密钥本身就是访问门槛：不知道它的人拿不到会话（和 DSH 自己的令牌同一级别）。
> 不需要的话可以设 `loginRoute: false` 关掉。

### ③ 状态文件（永远可以查到）

任何一次启动后，下面这个文件里都有**当前**可用的链接：

```sh
# 三个字段：loginUrl（稳定入口）、url（一次性令牌链接）、plainUrl（干净地址）
cat ~/.dsh/tailscale-remote.json
```

Windows PowerShell：

```powershell
Get-Content "$env:USERPROFILE\.dsh\tailscale-remote.json"
```

拿 `loginUrl` 那个值，在手机上打开即可。它同时也会打到 DSH 的日志里。

### 登录之后

cookie 种下后，直接访问干净地址 `https://<机器>.<tailnet>.ts.net:7259/` 就能进，
可以「添加到主屏幕」当 App 用。

**cookie 有效期默认 10 年**（见下面的 `cookieMaxAgeDays`）—— DSH 原版是 30 天，对
「手机随时连」太短，插件启动时会把 `connection` 上那个活的 `maxAgeMilliseconds`
直接改长。所以正常情况下你**只需要登录一次**。

> 手机上好不好用：**实测可用**。DSH 0.2.0-rc.2 的 Web 前端确实**没有专门的移动端外壳**
> （JS 无 `matchMedia`，CSS 里只有 `prefers-reduced-motion`、没有宽度断点），但它的三栏是
> 弹性布局，在手机宽度下会自然收窄，日常查看会话、发消息、看结果都没问题，不会挤成一条。
> 想要更像 App 的体验（抽屉侧栏、底部导航）需要另外写客户端插件。

## 前置条件

- 本机已安装并登录 Tailscale。
- 该 tailnet 已启用 HTTPS 证书（Tailscale 管理台 → DNS → HTTPS Certificates）。
  没启用时 `tailscale serve` 会失败，日志里会提示。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉则插件完全不动作。 |
| `httpsPort` | `7259` | tailnet 上的 HTTPS 端口。 |
| `connectOnStart` | `true` | tailscale 没在跑时是否把它拉起来。 |
| `serveOnStart` | `true` | 是否建立 Serve 路由。 |
| `teardownOnExit` | `true` | 退出时是否回滚。 |
| `trustedHosts` | `true` | 是否把该 authority 加进 `/api` 信任列表。 |
| `loginRoute` | `true` | 是否注册 `/remote/<持久密钥>` 这个稳定登录入口（设置页那一行的「更换密钥」也依赖它）。 |
| `revokeSessionsOnRotate` | `true` | 换密钥时是否**同时吊销所有已登录的会话**。默认开：密钥泄露时对方可能已用旧密钥换到一张 10 年 cookie，只换登录密钥拦不住他。关掉则只换链接、所有设备继续登录。 |
| `cookieMaxAgeDays` | `3650` | 登录 cookie 有效期（天）。`0` = 不插手 DSH 的 30 天默认值。 |
| `binaryPath` | 自动探测 | `tailscale` CLI 可执行文件路径。 |
| `guiPath` | 自动探测 | Tailscale **桌面客户端**路径（Windows 默认 `tailscale-ipn.exe`）。 |
| `readyTimeoutMs` | `8000` | 等 `tailscale up` 生效的预算。 |
| `guiReadyTimeoutMs` | `25000` | 启动桌面客户端后等 backend 就绪的预算。 |
| `stateFile` | `$DSH_HOME/tailscale-remote.json` | 状态文件位置。 |
| `lite` | `true` | **精简模式**（默认开）：手机那个页面只带基础插件（首屏插件从约 5.3 MB gzip 降到约 1.1 MB）。**桌面端不受影响**。这是**硬开关**：`false` = 这台实例永远不裁页面，那个切换按钮也不出现。开着的时候**远程端默认精简**，用户切到完整的选择会**记住**（写状态文件的 `liteMode`，跨重启保留）。 |
| `liteSeeds` | 内置白名单 | 精简模式保留哪些插件（闭包种子）。只在 DSH 升级改包名、你想自己补几个包时才需要。 |
| `liteHide` | 内置列表 | 精简页面上要藏掉的界面锚点（CSS 选择器）。默认藏掉右侧栏与轨迹页签。**设置入口永远不藏**（手机上进设置页只有那一个地方）。 |
| `websocketCompression` | `true` | 给 DSH 那条 WebSocket（`/api/remote.mux`，会话历史走它）开 `permessage-deflate`。**惰性**挂钩：启动期零开销，第一次握手时才 patch。 |
| `notify` | `true` | **状态通知**（默认开）：会话结束 / 等待审批或提问 / 意外中断时，通知已经开启的远程页面。这是**硬开关**：`false` = 这台实例不采集状态、不注册端点，设置页那个开关和远程页面上的铃铛都不出现。打开时另有运行期总开关（设置里那个，记在 `~/.dsh/tailscale-remote.json` 的 `notify` 字段里）。 |

### 精简模式（手机流量省 79%）

DSH 的 Web 首屏会把插件图里**每一个**客户端包 preload 下来，本机实测约 **5.3 MB（gzip）**。
其中大半手机根本用不到：设置里的账号插画单个包就 2.4 MB，还有插件管理器、模型设置、
各种第三方面板。手机走 Tailscale 时带宽窄，这些字节是纯粹的负担。

插件的做法是**不动 DSH 一行代码**，只在**渲染出来的 index.html** 上做手术：

1. 用一份白名单在活的插件图上求**闭包**，得到精简图（实测 30/86 个包）；
2. 把 `globalThis["__DSH_BOOT__"]` 换成精简图 —— 客户端于是只认这些包；
3. 把整图那些首屏 preload 换成精简版，由插件自己的路由服务，并用 **brotli** 压
   （比 webserver 默认的 gzip level 1 再省约 32%）；
4. 在 head 里补一段 `<style>`，把右侧栏、轨迹页签藏掉，顺手把
   「工作区」标题行里搜索按钮前面那段硬编码空白归零。

**桌面端一个字节都不会变。** Electron 不走这条路：它直接读磁盘上的 index.html，
再经 IPC 把注入表交给客户端；而 `tapIndex` 只参与 `webServer.renderIndex()`，
也就是 HTTP 那条回退路径。所以「不动桌面 DSH」是结构保证，不是小心翼翼。
另外**客户端半边在桌面窗口里一个插槽都不注册**（判据是 preload 注入的
`dshDesktopBoot`，只有桌面窗口才有），所以桌面上的 DSH 与没装本插件时完全一致。

实测（真浏览器 + 真宿主）：精简页面的插件请求只有**两个** —— 一个 bootstrap 小包加一个
合并请求，首屏不再有那条约 5 MB 的 `/plugins/??...`；页面照常启动、连接正常、
工作区与会话列表、输入框全部可用，控制台零报错。

**怎么切换**：侧边栏底部「设置」图标**旁边**多了一个**图标按钮**（16×16 的双向箭头，
与 DSH 自己的图标同规格）。**它在两种页面上都在**（精简页上写「切至完整模式」、完整页上写
「切至精简模式」），点一下就刷成另一版。

规则很简单，而且**默认站在精简那一边**：

- 远程端**默认精简**。点「切至完整模式」后刷成完整页，**这个选择会被记住**（写进
  `~/.dsh/tailscale-remote.json` 的 `liteMode` 字段，跨重启保留）；再点「切至精简模式」
  就切回并记住。
- 之所以敢记忆：插件包与外壳 `/assets` 都是 `immutable` 长缓存（见下面「缓存」一节），
  完整页第一次大、之后同样走缓存，不会再「每次掉进 5 MB 页面」。
- 记忆是**全局一份**（所有远程设备共用），因为 `tapIndex` 拿不到 request，没法按设备区分。
- **桌面窗口里根本没有这个图标**（连插槽都不注册）。
- 设置图标本身**始终保留**：`sidebar.settings` 是 single 插槽、由 `ui-settings` 注册在
  侧边栏底部，是手机上进设置页的唯一入口，藏了就没法改模型/账号/插件了。

### 缓存：第二次打开只传「改动」

手机慢的一大来源是**每次都把同样的静态资源重下一遍**。本插件从三层让它们「存在手机上、
没变就不传」：

- **固件（按模块存，最下面详述）**：客户端每个模块的字节按 `id@rev` 存在浏览器的
  Cache Storage 里。冷启动**一个**请求全量拉取，之后**零请求**；真有包更新时只传它自己。
- **插件包**（`/plugins/??…` 以及本插件的 `/remote-lite-plugins/??…`）本来就带
  `cache-control: public, max-age=31536000, immutable`，URL 里带按文件时间戳算出的 `rev`。
  文件没变 `rev` 就不变，浏览器直接吃缓存。
- **外壳 `/assets`**（DSH 自己的 shell + vendor）默认是 `no-cache` + 弱 ETag：每次刷新都要
  逐个 304 往返（tailnet / DERP 的 RTT 很高），缓存被清时还要重下约 459 KB。这些文件名是
  Vite 内容哈希（`index-DhwETCdw.js`），本插件在 `webserver/request` waterfall 上把它们改写成
  `immutable`（**只改响应头，不重发字节**），于是也不再重下/重验。只对**本实例的 tailnet
  authority** 生效，本地 / 桌面端完全不受影响。

结果是：手机第二次打开只传 index（几 KB）+ 真正变化的 `/api` 数据与 WebSocket 事件，静态资源
全部命中缓存。这也是「精简 / 完整模式可以记忆」的前提。

### 出站做差：会话数据只传「变了的部分」

光靠上面的缓存还不够：**会话数据是活的**，每次重连、刷新、切回一个会话，宿主都会把当前会话的
**完整快照**重新推一遍。本机真宿主实测（DSH 0.3.0-rc.4）：

| 流 | 宿主每次重发的内容 | 原文 | 压缩后（旧） |
| --- | --- | --- | --- |
| `session/follow` | 打开一个会话时的完整快照（364 条事件记录，46 条 assistant/message 占 ~65 万字节） | 1.23 MB | ~170 KB |
| `session/control` | 所有会话的 projections 基线（`type:'baseline'`） | ~2.8 KB（总会话数而定） | ~2 KB |
| `workspace/follow` | 工作区列表 + 归档/置顶会话 id | ~24 KB | ~4 KB |

这些字节 90% 以上是上次已经发过的。本插件在**发往远端的路上**做差：

- **宿主侧**：给 `/api/remote.mux` 的 WebSocket 套一层门面（不动 DSH 的取数、投影、事件流，
  一个字段都不改）。发出的 `item` 帧如果是快照/基线，且远端在连接 URL 里声明「我本地有
  hash=X 的那一份」，就只发一个 `tsr-delta` 帧（`base` + `to` 两个 sha256 前缀 + 补丁）；
  否则照原样发全量。宿主侧缓存只放最近发出去的全量原文（默认上限 8 MB，LRU，进程退出即空）。
- **补丁格式**：
  - follow 快照：`header` / `projections` / `cursor` / `hasMore` / `assistantStream` 逐字段比较，
    只带变了的；`records` 以 `event.seq` 对齐，丢掉窗口前移的部分，公共前后缀不动，只带中间
    变化/新增的记录。纯追加时补丁里只有新消息。
  - control 基线：按 `sessionId` 逐块比较，只带变化的块 + 已消失的 id。
- **远端侧**：index 里多注入一段内联脚本（早于任何 module），给
  `__DSH_TRANSPORT__.createWebSocket` 包一层。收到全量 → 原样交给 DSH，同时把这份 value 按
  `follow:<sessionId>` / `control` 存进 Cache Storage；收到 delta → 用本地 base + 补丁还原成
  **完整的原始帧**再交给 DSH（DSH 看到的与以前完全一样）。还原后必须过哈希校验（`to`）。
- **数据不能乱的保证**：
  - 只对「远端声明持有、且与宿主缓存里那份 hash 完全一致」的 base 做差；对不上就发全量。
  - 远端还原不出来（本地没 base、缓存被清、哈希校验不过）→ 发 `tsr-delta-miss`；宿主立刻用原
    `streamId` 重发该流的全量原文，并在这条连接上放弃对该 key 做差（不再冒险）。客户端在等这份
    全量期间会缓冲该流的后续帧，收到全量后再按原顺序交付，顺序不乱。
  - 全量/差分落盘后远端回 `tsr-delta-ack`（带 hash），宿主才把它作为后续差量的 base。新设备、
    清过缓存、宿主重启后的第一次都是全量。
  - 不认识的远端（旧页面没装客户端脚本 / 不支持 Cache Storage）不受影响：它们不会声明 base，
    宿主侧照旧发全量。
  - 只改传输层；不改 DSH 主程序，不改本地连接，不动协议语义。

实测（真宿主抓到的帧 + 真 `ws` 服务器 + 真实内联脚本）：冷启动 `control` 14,151 B、`follow`
529,127 B 全量送达；同一设备重连时两份都命中差分，整条连接上发出的文本从 543 KB 降到几百字节，
客户端还原后与宿主原始全量**逐字节一致**；实时增量帧（`projection` / `entry`）原样透传。

v2 起补丁更细（`delta.js` 的 `diffProjectionsPatch` / `diffValue`）：

- follow 快照的 `projections` 不再整块重发，而是按投影键比较：只有 `tokenUsage`、`modelSelection`、
  `title` 这些真的变了的键才进补丁；`imageLimits` 等没变的键一个字节都不带。control 基线对每个
  会话块也做同样的键级比较（既不是整份 baseline，也不是整个会话块）。
- 另外把两处频繁重发也纳入做差：`workspace/follow` 的基线（工作区列表 + 225 个归档会话 id，
  约 24 KB；实际只改一个标题 + 移一个会话时补丁约 5.5 KB）走通用 JSON 值补丁
  （对象按 key、数组裁剪公共前后缀）。
- 协议版本升到 2，老缓存库自然作废（第一次仍是全量，随后 ack 恢复做差）。

实测（同一份 1.23 MB 真实 follow 快照 + 2.8 KB control + 24 KB workspace）：冷启动三份全量
（1,257 KB）→ 刷新/重连且数据前进（追加一条消息、`tokenUsage` / `modelSelection` 变化、基线
`sessionStats` 变化、工作区改名+移会话）时线上只发 `tsr-delta` 1.5 KB / 0.5 KB / 5.5 KB
（总计 7.5 KB），客户端还原后与宿主当前全量**逐字节一致**（`V2 REPLAY: PASS`）。

### 只读 RPC：条件缓存 + 值级差分（模型选择、token 计数、账户信息、会话列表…）

WebSocket 做差只覆盖流；模型选择器、设置页、账号面板、侧边栏会话列表走的是 HTTP POST JSON RPC，
它们在重连、切页、打开模型列表时会**反复请求同一份结果**。这些也一并处理（`rpc-cache.js`）：

- **宿主每次仍然真的执行这个 RPC**，所以账号、会话、模型有任何变化结果立刻是新的；缓存只决定
  「响应怎么编码」，不改变「结果是什么」。
- 只对白名单里的**纯读**端点生效：`session/list`（273 KB / 37 KB gzip）、`models/catalog`（8 KB，
  17 个 provider 的模型清单）、`session/projections`、`account/getState`、`account/getProfile`、
  `account/getBalance`、`credentials/describe`。写操作（`session/rename`、`settings/update` 等）
  永远原样直通；`settings/describe` 因含每次新生成的 schema uid（结果不稳定）刻意不收。
- 宿主对成功的 `result` 做规范化 sha256 短 tag（`x-tsr-tag` 响应头）。客户端下次请求带
  `x-tsr-base: <上次的 tag>`：
  - 结果没变 → 只回一个 **74 字节**的 `{"type":"tsr-rpc","unchanged":true,"tag":...}`；
  - 结果变了、宿主还留着 base → 回**值级补丁** `diffValue(base, next)`（对象按 key 递归、数组裁剪
    公共前后缀），例如 291 个会话里只有一个的 `updatedAt`/`running` 变了：线上的结果是 **1.4 KB**
    而不是 282 KB 全量；
  - 首次 / 宿主重启 / 客户端没带 base → 原样回全量（附 `x-tsr-tag`）。
- 大响应（≥1 KB）在客户端接受时走 **brotli** 压缩（此前 POST RPC 只能吃 DSH 自己的 gzip；br
  比 gzip 再省约 15–20%）。
- **远端侧**：内联脚本（`<script data-dsh-tailscale-remote-rpc>`，先于 delta 脚本）包装全局
  `fetch`；delta 脚本再把同一份包装挂到 `__DSH_TRANSPORT__.fetch` 上（connection 插件用
  `transport?.fetch`）。它只拦截白名单端点的 `client-request`：收到 `tsr-rpc` 帧后用本地 base +
  补丁还原，**校验规范化哈希与 tag 一致**才交付，否则丢弃 base 自动重发一次全量。最终交给 DSH
  `connection.rpc.call` 的仍是标准 `{type:'server-response', rpcId, result}`（`rpcId` 换成当次
  请求的），DSH 一行代码都不知道。
- **数据不能乱的保证**：每次请求宿主都重新执行；base 只存在本机内存 LRU（默认 24 MB，进程退出
  即空），不跨重启；客户端本地缓存损坏/被清 → tag 校验失败 → 回退全量；`ok:false` 的错误结果、
  非白名单端点、非 200/非 JSON 响应一律不缓存、不改写。

实测（活宿主真实结果 + 真 HTTP 服务器 + 实际内联脚本）：`session/list` 冷 282 KB → 无变化再拉
**74 B** → 改一个会话的 `updatedAt/running` 后 **1.4 KB 差分** → 再拉 74 B → 再改两处 2.6 KB
差分，DSH 每次拿到的 `result` 都与后端当前结果**逐字节一致**；`models/catalog` 冷 8.6 KB →
无变化 74 B → 改默认模型 244 B 差分 → 改一个模型的 badge 1.4 KB 差分。`account/getState`、
`getProfile`、`getBalance`、`session/projections` 无变化时也都是 74 B。

### 固件：为什么拆开反而更快

**原来的问题**：DSH 把 122 个客户端模块合并成 4 条 combo URL（`plugins/??a/client.js,b/...`），
最大的两条各约 2 MB。合并本身没问题，问题是**缓存单位是整条 combo**：只要其中一个包变了，
整条 URL 就变（rev 是所有成员 `id+rev` 的哈希），**两 MB 全部重下**。所以「有时候对、有时候
像整页重新加载」。

**做法**：combo URL 只当「这次要哪些模块」的提示，不当缓存键。

- 缓存键是 `id@rev` —— DSH 每行自己的元数据哈希，一个包变了只有它自己变；
- 首次打开：把 boot 图里缺的模块 id **一次** POST 到 `/remote-firmware/load`，服务端按行 rev
  逐段拼成一帧回传，边收边写进 Cache Storage；
- **包内 chunk**（`plugins/<id>/client.<name>.js?rev=…`，比如 `dsh-client-ui-react` 的 6 个块）
  走同一个入口：同一时刻被点名的几个 chunk 合并成一次 POST，不预取没被点名的块；
- 之后打开：全部命中本地库，**一个请求都不发**；
- 真有包更新：只把变了的那几个 id 报上去，只传它们。

**为什么不会因为请求变多而变慢**（真实浏览器实测，Edge headless + CDP，完整页 122 模块）：

| | 请求数 | 传输量（brotli） |
|---|---:|---:|
| 现在（4 条 combo，各自 gzip） | 4 | 4,485,625 B |
| 固件冷启动（一条连续流） | 1 | 3,077,477 B（−1.41 MB，−31.4%） |
| 固件第二次打开（全都命中） | **0** | 0 |

端到端（含 bootstrap 与 chunk）的真机数字：

| 场景 | 插件类请求 | 说明 |
|---|---:|---|
| 完整页冷启动 | 5 | 1 bootstrap（保留）+ 4 次固件 POST：3,098,265 B 全量 + 99 KB 并发 chunk 批 + 两个小批；缓存 129 条 |
| 完整页再打开 | 1 | 只剩 bootstrap（HTTP 缓存命中，0 字节）；固件 0 请求 |
| 精简页冷启动（空缓存） | 4 | 1 bootstrap + 3 次固件 POST（1.14 MB + 99 KB + 0.75 KB）；缓存 48 条 |
| 精简页再打开 | 1 | 只剩 bootstrap；固件 0 请求 |

整帧连续压比现在 4 条各自压**更容易吃到重复片段**，所以字节数反而更少。
换句话说：拆开只是改变了**缓存粒度**，没有增加往返。

四个必须知道的细节：

- **bootstrap 那个 `<script src="plugins/??…client-modules…">` 保留不动。** 模块系统本身要靠它
  执行、把 registration 塞进 `pendingQueue`；删了页面直接白屏（`HTML did not preload …/client.js`）。
  它只有 12 KB，本来就走 HTTP 缓存。被删的是 `<link rel="preload">` 那几条 application 预载
  —— 那些字节改由固件那一次 POST 提供，留着只会下两遍。
- **固件响应自己压。** DSH webserver 的 compression 只压可压缩的媒体类型，二进制类型直接放行；
  不自己压就是 6 MB 原文，比原来还差。
- **单成员 batch 的 rev 是组合哈希，不是 row rev。** `plugins/??pkg/client.js&rev=X` 这种形态
  在初始加载时 X 是整条合并的哈希（哪怕只有一个成员），必须用 boot 图里的 `row.rev`；
  只有 HMR 换包时 URL 上的 rev 才是该包自己的新 rev（判据：X 等于该包所在 batch 的 rev → 忽略）。
- **chunk 合并必须用宏任务攒批**（`setTimeout 0`），不能用 `queueMicrotask`：并发的 `loadBundle`
  调用各自要先 `await` 一次缓存读（微任务），微任务里就 flush 会把它们关在批次外面，
  后加入的 chunk 永远发不出去，醒来读不到字节就回退网络。

安全阀：不满足任何一条就**退回 DSH 自己的加载方式**（`<script src>`），页面照旧能开 ——
没有 Cache Storage（隐私模式 / 老浏览器）、URL 不是 combo 也不是 chunk、某个 id 在图里没有 rev、
帧解析失败、请求非 2xx，都走这条路。

> 为什么不能简单地「把不要的包从图里删掉就算完」：`exports.inject` 是**服务级**
> 门禁。像 `ui-sidebar-right` 提供的 `sidebarRight` 被 `ui-chat` 硬依赖，删了它
> `ui-chat` 的 fiber 会停在 `pending`，而 shell 的 boot 审计把 `pending` 算失败，
> **整页白屏**。所以这类包留着、只藏界面；真正能删的是那些没人依赖其服务的。

安全阀：如果白名单在活图上失配（DSH 升级拆包/改名），插件**原样发完整页面**并记一条日志
—— 宁可多发几 MB，也绝不发一个进不去设置页的残缺页面给手机（那里用户没有任何自救手段）。

### 状态通知（手机锁屏前把手机放下的那种用法）

远程端最难受的不是「连不上」，而是「连上了、发完任务、把手机放下」之后那段时间：
任务什么时候结束？是不是卡在审批上等我点？是不是直接炸了？手机得一直亮着看。

所以插件会盯三条状态，命中就给**已经开启通知的远程页面**弹一条浏览器通知：

| 状态 | 什么时候发 | 通知长什么样 |
| --- | --- | --- |
| 🟢 会话完成 | 会话日志里这一轮正常结束（`turn/end` 的 `reason.kind === 'completed'`） | `🟢 会话完成` / 《会话标题》这一轮已经结束 |
| 🟡 等待你的确认 | 工具调用要审批（`approval/request`），或 Agent 在等你回答（`user-questions/request`） | `🟡 等待你的确认` / 《会话标题》：bash |
| 🔴 意外中断 | 这一轮以错误结束（`turn/end(error)`），或会话在轮次之外报错（`api-session/error`） | `🔴 会话意外中断` / 《会话标题》：错误原文（截断） |

**刻意不发的**：用户自己按停止（`aborted(user)`）、上下文用尽（`max-tokens`）、被策略挡下
（`blocked`）、以及**子代理会话的一切**（一次任务能开出几十个，全会变成噪音）。
同一会话同一类别 5 秒内只发一条（一次失败常常从两条链路各报一次）。

#### 开关分两层

1. **总闸** —— 「设置 → 通用 → 手机连接」那一行里的「状态通知」。关掉之后**任何**远程页面
   都收不到通知（宿主这一侧连状态都不采集）。它的选择写进
   `~/.dsh/tailscale-remote.json` 的 `notify` 字段，跨重启保留；配置里的 `notify: false`
   是更硬的开关，会把这个功能和它的 UI 一起藏掉。
2. **每台设备** —— 远程页面侧边栏底部、精简/完整切换按钮旁边的**铃铛**。点一下 = 这台设备
   开始收（浏览器会问一次通知权限），再点一下 = 这台设备不收。选择存在**那台设备自己的
   localStorage** 里，宿主不知道也不需要知道有哪些设备 —— 这比在宿主维护一张设备表省掉
   注册 / 过期 / 清理三件事，而「哪台设备要收」本来也只有在设备上才答得准。

#### 关掉时，那段客户端代码**根本不发给远端**

通知是「宿主判定 + 页面自己弹」，所以客户端那一半也要占字节。总闸关掉之后它就是纯死代码，
于是插件在**投递合并请求时按字节剪掉它**（不是隐藏开关、不是运行时判断）：

- `client/client.js` 里跟通知有关的两段用 `/* @notify-client:begin */ … /* @notify-client:end */`
  圈起来（轮询器 + 两个组件）；
- 总闸关掉时，`/remote-lite-plugins/??…` 吐出的那一份里这两段被整段删除，实测 **51,789 →
  38,298 字节（-13,491）**；与通知无关的东西（设置行、精简/完整切换按钮）一个字节都不动；
- 剪完先**只编译不执行**地验一次（`new Function`），语法不过就退回未剪的字节并记一条
  `notify-strip-invalid` 日志 —— 宁可多发十几 KB 死代码，也绝不发一个白屏页面给手机；
- 剪过的版本换一条 rev（合并请求是 `immutable` 一年缓存，变体不同却共用 URL 的话，切回
  「开」之后浏览器还会用缓存里那份剪过的字节，铃铛就永远不出现）。

代码里那个 `typeof NotifySwitch !== 'function'` / `typeof NotifyRowSwitch !== 'function'`
守卫就是为这一步存在的：剪掉之后它们成了未声明标识符，`typeof` 返回 `'undefined'` 而不抛，
于是那两处注册自然不发生，整包照常启动。

> 注意这只对**远端页面**（精简合并请求）生效：桌面窗口和「切至完整模式」那一版完整页走的是
> DSH 自己的 `/plugins` 路由，插件不碰那条路的字节。桌面本来也不需要省这十几 KB。

#### 它是怎么送达的

宿主侧判定（只有宿主知道这一轮是怎么结束的），写进一个**只在内存里**的环形缓冲
（最多 32 条、30 分钟过期）；远程页面每 4 秒按游标取一次增量
（`GET /api/dsh-tailscale-remote/notify/feed?since=N`，与设置页那两个端点同源、同一个
cookie 鉴权），拿到就用浏览器 `Notification` 弹出来。

细节与限制，都是刻意的：

- **页面刚打开时只对表、不补弹历史**；离开太久（游标被挤出缓冲）也只对表。锁屏一晚上
  回来被十几条旧通知糊一脸，那不叫功能。
- **人正看着页面时不弹**（`visibilityState === 'visible'` 且 `hasFocus()`）：那条消息本来
  就在眼前。切到别的窗口（手机屏灭了、去用别的 App）之后照常弹。
- 通知点一下就关掉并尝试把窗口拉到前台。
- **没有系统级推送**：这不是 Web Push（没有 service worker / VAPID / 推送服务），通知由
  **页面自己**弹出。所以手机浏览器把后台页面冻结之后就不会再有新通知，锁屏太久也一样
  ——这是所有「不开推送服务」的方案共同的天花板。要突破它，只能引入真正的推送服务，
  那需要另一套凭据与配置，和「带 cookie 才能进这个页面」的模型是两条路。
- iPhone / iPad 的 Safari 只有在**添加到主屏幕**（作为 PWA 打开）之后才有 `Notification`；
  没有这个能力时铃铛根本不出现（点了也只会得到一句「不支持」）。

### 手机中途连接为什么快了很多

「刷新页面」只是第一段。手机真正难熬的是**中途操作**：载入历史会话、发命令、收流式回复。
这两件事走的是完全不同的两条路，插件各修了一处：

**① 拉会话历史 / 收事件 = 一条 WebSocket，而 DSH 默认完全不压它。**
会话历史不走 HTTP，走 `/api/remote.mux`；DSH 用 `new WebSocketServer({ noServer: true })`
建它，而 `ws` 的 `perMessageDeflate` 默认是 `false`。实测握手响应里**没有**
`sec-websocket-extensions` —— 那些高度重复的 JSON 事件是明文过的（一个界面 12 KB 的会话，
背后收进了 22.5 MB 下行文本）。

插件在 `ws.WebSocketServer.prototype.handleUpgrade` 上补一层：把 `this.options.perMessageDeflate`
打开。位置很关键 —— `ws` 在 `handleUpgrade` 内部**同步**用 `this.options` 构造 socket，
所以在这里改一定生效，没有竞态。打的又是 DSH 自己那一个 `ws` 模块实例（从 `process.resourcesPath`
下的 `app.asar` 解析），所以对已经建好的 mux 也生效，**不用重启、不碰 DSH 一行代码**。

**② 启动开销为零。** `require('ws')` 要从 asar 里读并编译，实测 **159 ms** —— 花在启动路径上
就是「插件拖慢了启动」。所以这个 patch 是**惰性**的：启动期只挂一个一次性钩子
（`server.prependListener('upgrade')`，只观察不消费事件），等**第一次** WS 握手路过时再 patch。
那 159 ms 于是落在手机那条连接上，而不是你的启动路径上（实测装配耗时 0.04 ms）。

**③ 首屏合并请求自己压。** webserver 的 gzip 是 level 1（约 1.30 MB），同一份字节用
brotli q5 约 0.89 MB、gzip level 6 约 1.06 MB。插件自己压并**缓存**结果（只算一次），
按 `Accept-Encoding` 协商 `br` → `gzip` → 原文，并带 `Vary: Accept-Encoding`。

### 关于「永久不过期」

cookie 的有效期**由本插件自己决定**（`cookieMaxAgeDays`，默认 `3650` 天），因为 cookie
也是本插件自己签的：签名密钥存在 credentials 的 `dsh-tailscale-remote/browser-session`
记录里，校验走本插件注册给 `connection.authentication` 的 provider。

> 早期版本借 DSH 自己的 `connection.browserAuth.secret` 签名。**DSH 0.3.0 起那条路没了**：
> 浏览器令牌认证被拆成独立插件 `@deepseek-ai/dsh-host-authentication-token`，
> `browserAuth` / `authenticatedUrl` / `authorizeIndex` 全部移除（升级指南
> `v0.2.2-rc.2 / connection-page-peer`）。插件从 0.8.0 起自带密钥与 provider。

想更长就把它调大（比如 `36500` = 100 年）；`0` 仍然表示「不额外延长」。

## 为什么不能只调 `tailscale up`

在 Windows 上，如果你从托盘把 Tailscale **完全退出**，tailscaled 服务还在跑，但 backend
处于 `NoState`（`tailscale status` 报 `Tailscale is starting. Please wait.`）。此时
**`tailscale up` 会「立刻 exit 0、不输出任何东西、也什么都不做」**（实测），backend 永远
不会变成 `Running` —— 只看退出码就会误判成功，然后因为读不到 DNS 名而静默放弃。

所以插件**每一步都用 `tailscale status --json` 验证 `BackendState`，而不是相信退出码**：
`tailscale up` 之后 backend 还不是 `Running`，就改为启动**桌面客户端**
（`tailscale-ipn.exe`），它才会真正初始化 backend（实测启动后立刻 `Running` + `Online`）。
桌面客户端以 detached 方式启动，不会随 DSH 退出而被带走。

如果连客户端都拉不起来（例如需要交互式登录），插件会留下明确提示让你手动打开 Tailscale，
并且**不会**谎报成功去配一条连不上的路由。

## 发布（维护者）

包名 `dsh-tailscale-remote` 已发布到 npm。`package.json` 里写了 `publishConfig`
（`access: public` + `registry: https://registry.npmjs.org/`），所以**直接 `npm publish`
不带任何参数**就会发到正确的地方——即使本机 `~/.npmrc` 指向的是镜像站。

后续版本**自动发布**：推送到 `main` 时 `.github/workflows/publish.yml` 会先跑测试再
`npm publish`——但**只有 `package.json` 里的 `version` 是 registry 上还没有的版本时才发**。
所以发版流程就是两步：

1. 改 `package.json` 的 `version`。
2. 推送到 `main`。

这次运行要么发出这个版本，要么报告「该版本已在线上」并以成功结束。
**没改版本号的推送是 no-op，不是失败**——所以每个要发出去的改动都必须自己带一次版本号
变更；只改文档的提交同样会触发工作流，同样 no-op。

认证用 npm **Trusted Publishing（OIDC）**：GitHub 给这个 job 签一个短时 token，npm 拿它换
一个只对这一个包有效的发布 token。**仓库里没有任何 `NPM_TOKEN` secret。** 工作流刻意
**不用** `actions/setup-node` 的 `registry-url` 输入——它会往 `~/.npmrc` 写
`//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`，而该变量没定义时这个占位符会
原样留下、被 npm 当作 token 发出去。registry 交给 `publishConfig` 就够了。

<details>
<summary>一次性配置：绑定 Trusted Publisher</summary>

Trusted Publisher **只能绑到 registry 上已存在的包**，所以**首次发布是手工做的**
（在检出目录里跑了一次 `npm publish`），从第二个版本起才轮到工作流接管。在 npmjs.com 上：
包 → Settings → Trusted Publisher → GitHub Actions，填

| 字段 | 值 |
|---|---|
| Repository | `Ckarefulon/dsh-tailscale-remote` |
| Workflow filename | `publish.yml` |
| Environment | *留空* |

文件名必须**逐字一致**——npm 把授权绑在它上面，写错会表现为发布报 `ENEEDAUTH`。

</details>

## 安全边界

这条路由**只对你的 tailnet 可见**（Tailscale Serve 的默认范围，不是 Funnel），也就是说
只有登录到你这个 tailnet 的设备能连上。**本插件自己签发并校验会话 cookie**（默认 10 年），
它通过 `connection.authentication.register()` 注册成一个认证 provider，因此
`/api` 那条 `auth: 'required'` 路由认可本插件的远程会话；DSH 自己的令牌登录也照常可用，
两层是叠加的。

设置页那一行背后的端点注册在 DSH 自己的 `/api` 前缀路由上
（`connection.fetch`），因此**直接白拿 DSH 的 Host/Origin fence 与浏览器 cookie 鉴权**：
未登录的请求在到达插件之前就被 401 挡掉了。它们也刻意**不用**
`webServer.register({ kind: 'exact', path: '/api/...' })` —— `webserver` 的 `match()`
先查 exact 表，那样会**抢先命中**并遮掉整条 `/api` 路由，把 fence 和鉴权一起绕过去。

**唯一例外是登录入口 `/remote/<密钥>`**：它必须能被**还没有任何凭证**的请求命中，而且必须
容忍手机从别的 App 点进来（`Sec-Fetch-Site: cross-site`）。所以它挂在
`webserver/request` waterfall 上 —— 那是路由匹配与准入**之前**的一层，既绕开
`auth: 'required'` 的默认值，也绕开 `connection` 的 cross-site 源检查。这条路径上的一切
（方法、密钥、cookie 名）都由本插件自己把关。

| 端点 | 作用 |
| --- | --- |
| `GET /api/dsh-tailscale-remote/state` | 当前阶段、手机链接、能否换密钥、换密钥会不会踢设备、精简模式是否可用、现在这一版会不会被裁（`lite`）、持久的页面模式选择（`liteMode: 'lite' \| 'full'`）。不缓存。 |
| `POST /api/dsh-tailscale-remote/rotate` | 换一把新登录密钥，并（默认）吊销所有已登录的会话；给发起方补发一张新 cookie。 |
| `POST /api/dsh-tailscale-remote/lite` | 切换并**记住**页面版本（`{ enabled: true|false }`）。`enabled=false` → 完整（`liteMode='full'`），`enabled=true` → 精简（`liteMode='lite'`），写进状态文件、跨重启保留，默认精简。只有真的有 Web 渲染路径时才可用。 |
| `GET /remote/<密钥>` | 登录入口：302 到根路径并种下会话 cookie。挂在 `webserver/request` 上，不需要任何既有凭证。 |

精简模式的合并请求走插件自己的前缀路由 `/remote-lite-plugins/...`，**不是** `/plugins` ——
后者已经是 `@deepseek-ai/dsh-client-modules` 的前缀路由，重复注册会直接抛错。

该路由刻意**不**走 DSH 的浏览器鉴权：它服务的正是**尚未登录**的那一次首屏请求
（页面必须先拿到脚本才能种 cookie），而且里面只有「这个插件图里本来就会发给该页面的字节」。
`/api` 那三个端点则完全依赖 DSH 的 fence 与鉴权。

### 「更换密钥」到底吊销了什么

这里有**两把独立的密钥**，别把它们混为一谈：

| | 作用 | 换了它会怎样 |
| --- | --- | --- |
| **登录密钥**（本插件的 `/remote/<密钥>`） | 换取会话 cookie 的入口 | 旧链接立刻失效（404/401） |
| **会话签名密钥**（存在 credentials 的 `dsh-tailscale-remote/browser-session` 记录里） | 给会话 cookie 签名 | 所有已发出的 cookie 立刻验不过 |

**只换登录密钥是不够的**：泄露的链接如果已经被用过，对方手里那张 cookie 由第二把密钥
签名、有效期 10 年，换第一把对它毫无影响。所以默认两把一起换（`revokeSessionsOnRotate`）。

实现上三件事缺一不可：credentials 记录（**持久**，否则 DSH 一重启就把旧密钥读回来、
旧 cookie 复活）、活着的 `runtime.secret`（**立即生效**），以及**主动 dispose 所有已建立的
Peer**（已建立的连接不会因为密钥换了就自己断）。写入后会**回读确认**：写错记录键或被只读
来源遮蔽时 `modifyRecord` 会「成功返回但记录没变」，不校验的话就是「报成功、实则没换」。

> 本插件**不用** DSH 自己的 `client-connection/browser-session` 记录，也不碰
> `dsh-auth-*` cookie 名。DSH 0.3.0 的 Token 插件会顺手过期掉同 authority 下的
> `dsh-auth-<43 位>` cookie，共用名字会让两边互相清掉对方的会话。

想彻底踢掉已登录设备也可以直接去改 DSH 自己的凭据 —— 但那只影响 DSH 自己的会话，
对本插件的远程会话无效；用本插件这一行更精确，而且会顺手把新链接给你。

插件**不会覆盖** 7259 上已有的、指向别处的 Serve 配置：检测到冲突就只记日志、不动手。
唯一会接管的情况是发现一条指向**另一个回环端口**的陈旧路由（通常是上次 DSH 换了端口
留下的）。
