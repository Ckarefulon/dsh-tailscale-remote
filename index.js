/**
 * dsh-tailscale-remote — 把本机 DSH Web GUI 通过 Tailscale Serve 暴露到 tailnet 上，
 * 让手机在任何网络下都能打开；DSH 退出时把这条路由撤掉。
 *
 * 设计要点（都是实测结论，别凭直觉改）：
 *
 * 1. `tailscale serve` **保留客户端的 Host 头**（实测：请求 tailnet 地址时，后端收到
 *    的 `host` 就是 `xxx.ts.net:7259`）。而 DSH 的 `/api` fence（`isTrustedApiRequest`）
 *    要求 Host 是回环地址或命中 `trustedHosts`，否则一律 403。所以插件必须把
 *    `<dnsName>:<port>` 塞进 `connection.trustedHosts`，否则手机上页面能开、RPC 全 403。
 *
 * 2. `connection.trustedHosts` 是服务上一个**公开的可变数组**，fence 每次请求都读它，
 *    所以运行时 push 立刻生效，不需要改 profile 的 cordis.yml。
 *
 * 3. 手机上要"打开网页就能连"，靠的是本插件自己签发的会话 cookie：`/remote/<密钥>`
 *    打开时直接 302 + `Set-Cookie`，之后书签直接访问即可。**不借 DSH 的签名密钥** ——
 *    DSH 0.3.0 把浏览器令牌认证拆成了独立插件（`dsh-host-authentication-token`），
 *    `connection.browserAuth` / `authenticatedUrl` / `authorizeIndex` 全部移除，
 *    借它签名只会静默拿到 undefined。本插件改为自己注册
 *    `connection.authentication.register()` 的 provider 来认自己发的 cookie。
 *
 * 3b. 登录入口挂在 `webserver/request` waterfall 上，**不是** `webServer.register`：
 *    0.3.0 起注册路由的 `auth` 默认是 `required`（未登录一律 401，走不到铸 cookie 那步），
 *    而 `auth: 'anonymous'` 又会让 `connection` 的源检查把手机从别的 App 点进来的
 *    `Sec-Fetch-Site: cross-site` 拦成 403。waterfall 跑在路由匹配与准入之前。
 *
 * 4. 退出清理挂在 `ctx.effect(() => () => ...)` 上：这是唯一可靠的关停挂点（没有
 *    `app-boot/shutdown` 事件，Host 侧也没有 Electron 的 `before-quit`）。清理必须
 *    幂等、绝不 reject（reject 的 disposer 会让 runProfile 抛 AggregateError）。
 *
 * @module dsh-tailscale-remote
 */

import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  IMMUTABLE_CACHE,
  LITE_HIDE,
  LITE_ROUTE,
  NOTIFY_CLIENT_MARKER,
  composeComboBody,
  composeLiteGraph,
  encodeComboBody,
  isHashedShellAsset,
  matchLiteRequest,
  rewriteIndex,
  stripClientSuffix,
  stripNotifyClient,
} from './lite.js'
import {
  FIRMWARE_PATH,
  FIRMWARE_ROUTE,
  dropDuplicatedLoads,
  firmwareClientSource,
  frameFirmwareResponse,
  injectFirmwareClient,
  parseBundleIds,
} from './firmware.js'
import { isIndexPath, optimizeRemoteResponse } from './delivery.js'
import {
  createConnectionState,
  createDeltaRelay,
  deltaClientSource,
  injectDeltaClient,
  parseAnnouncement,
  wrapServerWebSocket,
} from './delta.js'
import { createRpcStore, injectRpcClient, installRpcResponse, isRpcCachePath, rpcClientSource } from './rpc-cache.js'

/** 稳定插件名。 */
export const name = 'dsh-tailscale-remote'

/** 清理阶段单条命令的超时（毫秒）。进程关停预算很紧，宁可放弃也不要拖住。 */
const TEARDOWN_TIMEOUT_MS = 3500

/** 启动阶段单条命令的超时（毫秒）。`tailscale up` 可能要等网络。 */
const SETUP_TIMEOUT_MS = 12000

/** 各平台 tailscale 可执行文件的候选路径，按顺序探测。 */
const BINARY_CANDIDATES = {
  win32: [
    process.env.TAILSCALE_PATH,
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    'tailscale',
  ],
  darwin: [
    process.env.TAILSCALE_PATH,
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/bin/tailscale',
    'tailscale',
  ],
  linux: [
    process.env.TAILSCALE_PATH,
    '/usr/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/sbin/tailscale',
    'tailscale',
  ],
}

/**
 * 各平台的 Tailscale **桌面客户端**——也就是用户手动「打开 Tailscale」的那一下。
 *
 * 为什么需要它：在 Windows（以及 macOS 的 App 形态）上，tailscaled 由客户端负责
 * 初始化 backend。用户从托盘「完全退出」之后，服务还在跑、`tailscale status` 报
 * `BackendState: NoState` + `Health: ["Tailscale is starting. Please wait."]`，
 * 此时 **`tailscale up` 会「立刻 exit 0、不输出任何东西、也什么都不做」**（实测）。
 * 只有把客户端拉起来，backend 才会真正连上（实测：启动后立刻变 Running + Online）。
 */
const GUI_CANDIDATES = {
  win32: [
    process.env.TAILSCALE_GUI_PATH,
    'C:\\Program Files\\Tailscale\\tailscale-ipn.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale-ipn.exe',
  ],
  darwin: [process.env.TAILSCALE_GUI_PATH, '/Applications/Tailscale.app'],
  linux: [process.env.TAILSCALE_GUI_PATH],
}

/** 把行内注释里提到的"配置"收敛成带默认值的普通对象（本包刻意不依赖 schemastery）。 */
function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const port = Number(source.httpsPort)
  return {
    enabled: source.enabled !== false,
    httpsPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 7259,
    connectOnStart: source.connectOnStart !== false,
    serveOnStart: source.serveOnStart !== false,
    teardownOnExit: source.teardownOnExit !== false,
    trustedHosts: source.trustedHosts !== false,
    binaryPath: typeof source.binaryPath === 'string' && source.binaryPath !== '' ? source.binaryPath : undefined,
    guiPath: typeof source.guiPath === 'string' && source.guiPath !== '' ? source.guiPath : undefined,
    // 等 backend 就绪的两段预算：先等 `tailscale up`，再等桌面客户端。
    readyTimeoutMs: Number.isFinite(source.readyTimeoutMs) && source.readyTimeoutMs >= 0 ? source.readyTimeoutMs : 8000,
    guiReadyTimeoutMs:
      Number.isFinite(source.guiReadyTimeoutMs) && source.guiReadyTimeoutMs >= 0 ? source.guiReadyTimeoutMs : 25000,
    stateFile: typeof source.stateFile === 'string' && source.stateFile !== '' ? source.stateFile : undefined,
    // 登录 cookie 的有效期（天）。DSH 默认 30 天，对「手机随时连」太短；
    // 这里直接改 connection 上那个活的 maxAgeMilliseconds，让种下的 cookie 长期有效。
    // 0 表示不动 DSH 的默认值。
    cookieMaxAgeDays:
      Number.isFinite(source.cookieMaxAgeDays) && source.cookieMaxAgeDays >= 0 ? source.cookieMaxAgeDays : 3650,
    // 是否注册一个「稳定登录入口」路由（/remote/<持久密钥>），让手机不用去翻令牌。
    loginRoute: source.loginRoute !== false,
    // 换密钥时是否**同时吊销所有已登录的会话**。
    //
    // 默认 true，因为换密钥的动机通常就是「密钥泄露了」：只换登录密钥的话，
    // 已经用泄露密钥登录过的人手里那张 10 年 cookie 依然有效。代价是所有设备
    // （含自己的手机）都要重新登录一次；点按钮的那台会被补发 cookie、不掉线。
    revokeSessionsOnRotate: source.revokeSessionsOnRotate !== false,
    // 精简模式（默认开）：HTTP 渲染出来的 index.html 只带手机真正需要的那部分客户端插件，
    // 首屏从约 5.3 MB gzip 降到约 1.3 MB。**桌面版不受影响**（它不经过这条路，见 lite.js 顶部）。
    //
    // 这是**硬开关**：false = 这台实例永远不裁页面，那个切换按钮也不出现。
    // 开着的时候，远程端默认发精简页；用户切到完整模式的选择会**记住**（写状态文件的
    // `liteMode`，跨重启保留）。之所以敢记忆：插件包与外壳 `/assets` 都是 immutable
    // 长缓存，完整页第二次起几乎不传字节。
    lite: source.lite !== false,
    // 精简模式的种子包（不填就用 lite.js 里那份默认白名单）。
    // 只在「DSH 升级后默认白名单失配、又想自己补几个包」时才需要。
    liteSeeds: Array.isArray(source.liteSeeds) ? source.liteSeeds.filter((id) => typeof id === 'string') : undefined,
    // 精简页面上要藏掉的界面锚点（CSS 选择器）。不填就用 lite.js 的 LITE_HIDE。
    liteHide: Array.isArray(source.liteHide) ? source.liteHide.filter((s) => typeof s === 'string') : undefined,
    // 给 DSH 的 WebSocket（`/api/remote.mux`，会话历史走它）开 permessage-deflate。
    // 这是「手机拉会话历史慢」的主因：那条 WS 默认完全不压缩。
    websocketCompression: source.websocketCompression !== false,
    // 状态通知（默认开）：会话结束（🟢）/ 等你审批或回答（🟡）/ 意外中断（🔴）时，
    // 给**远程页面**推一条浏览器通知。
    //
    // 这是**硬开关**：false = 这台实例根本不采集状态、也不注册推送端点，设置页里
    // 那个开关和远程页面上那个铃铛都不出现。打开时还有第二层（运行期）总开关，
    // 见 `runtime.notifyEnabled`。
    notify: source.notify !== false,
  }
}

/**
 * 跑一条命令，收集 stdout/stderr，超时就杀掉。
 * 永不 reject —— 调用方永远拿到一个结果对象。
 */
function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    // 刻意不用 AbortSignal.timeout()：它的定时器是 unref 的，关停阶段可能永远不触发。
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 进程可能已经没了 */
      }
      finish({ ok: false, code: -1, stdout, stderr: `${stderr}\n[超时 ${String(timeoutMs)}ms]`.trim() })
    }, timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => finish({ ok: false, code: -1, stdout, stderr: String(error?.message ?? error) }))
    child.on('close', (code) => finish({ ok: code === 0, code: code ?? -1, stdout, stderr }))
  })
}

/** 探测可用的 tailscale 可执行文件；找不到返回 undefined。 */
async function resolveBinary(ctx, configured) {
  const candidates = [...(BINARY_CANDIDATES[process.platform] ?? ['tailscale'])]
  if (configured !== undefined) candidates.unshift(configured)
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue
    // 带路径分隔符的候选先做存在性检查，省一次进程启动。
    if (/[\\/]/.test(candidate) && !existsSync(candidate)) continue
    const result = await run(candidate, ['version'], 5000)
    if (result.ok) return candidate
  }
  return undefined
}

/** 解析 `tailscale status --json`；失败返回 undefined。 */
async function readStatus(binary) {
  const result = await run(binary, ['status', '--json'], 6000)
  if (!result.ok) return undefined
  try {
    return JSON.parse(result.stdout)
  } catch {
    return undefined
  }
}

/** 解析 `tailscale serve status --json`；失败返回 undefined（视为"无配置"）。 */
async function readServeStatus(binary) {
  const result = await run(binary, ['serve', 'status', '--json'], 6000)
  if (result.ok && result.stdout.trim() !== '') {
    try {
      return JSON.parse(result.stdout)
    } catch {
      return undefined
    }
  }
  // 没有 serve 配置时该命令可能以非零码退出，这里统一当作空配置。
  return undefined
}

/** `Self.DNSName` 带结尾点，去掉它才是可用的主机名。 */
function dnsNameOf(status) {
  const raw = status?.Self?.DNSName
  if (typeof raw !== 'string' || raw === '') return undefined
  return raw.replace(/\.$/, '').toLowerCase()
}

/** 探测桌面客户端路径；找不到返回 undefined。 */
function resolveGui(configured) {
  const candidates = [...(GUI_CANDIDATES[process.platform] ?? [])]
  if (typeof configured === 'string' && configured !== '') candidates.unshift(configured)
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * 启动桌面客户端。**刻意 detached + unref**：它是常驻托盘程序，不能因为 DSH
 * 退出就被带走（也不能让 DSH 因为它的 stdio 一直挂着不退出）。
 * @returns 是否成功发起启动（不代表 backend 已就绪）。
 */
function launchGui(target) {
  return new Promise((resolve) => {
    try {
      const child = spawn(target, [], { detached: true, stdio: 'ignore', windowsHide: false })
      child.on('error', () => resolve(false))
      child.unref()
      // 只要没有立刻报错就当作已发起；backend 是否起来由 waitForRunning 判定。
      setTimeout(() => resolve(true), 300)
    } catch {
      resolve(false)
    }
  })
}

/** backend 是否已经 Running。 */
async function isRunning(deps, binary) {
  const status = await deps.readStatus(binary)
  return status?.BackendState === 'Running'
}

/** 轮询等待 backend 变 Running；超时返回 false（绝不抛）。 */
async function waitForRunning(deps, binary, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await isRunning(deps, binary)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

/**
 * 确保 tailscale backend 真的在 Running —— **光看 `tailscale up` 的退出码是不够的**。
 *
 * 顺序：已经 Running 就直接成功 → `tailscale up` → 还不 Running 就拉起桌面客户端。
 * 每一步都用 `readStatus` 验证，而不是相信命令的退出码。
 * @returns true 表示 backend 确实 Running（此时才值得去配 Serve 路由）。
 */
async function ensureRunning(binary, config, deps, logger, undo) {
  if (await isRunning(deps, binary)) {
    logger.info('tailscale-remote: tailscale 本来就在运行，退出时不会把它断开')
    return true
  }
  if (!config.connectOnStart) {
    logger.warn('tailscale-remote: tailscale 未连接，且 connectOnStart=false，跳过')
    return false
  }

  logger.info('tailscale-remote: tailscale 未连接，执行 tailscale up')
  const up = await deps.run(binary, ['up'], SETUP_TIMEOUT_MS)
  if (!up.ok) {
    logger.warn(`tailscale-remote: tailscale up 失败: ${(up.stderr || up.stdout).trim().slice(0, 300)}`)
  }
  if (await waitForRunning(deps, binary, config.readyTimeoutMs)) {
    undo.startedTailscale = true
    return true
  }

  // Windows/macOS：`tailscale up` 在客户端被完全退出后会「exit 0 但什么都不做」，
  // 必须把桌面客户端拉起来才会真正初始化 backend。
  const gui = deps.resolveGui(config.guiPath)
  if (gui === undefined) {
    logger.warn(
      'tailscale-remote: tailscale up 没有生效（backend 仍不是 Running）。' +
        '请手动打开 Tailscale 客户端登录/连接，或设置 config.guiPath 指向它',
    )
    return false
  }
  logger.info(`tailscale-remote: tailscale up 未生效，改为启动桌面客户端 ${gui}`)
  const launched = await deps.launchGui(gui)
  if (!launched) {
    logger.warn(`tailscale-remote: 启动 ${gui} 失败`)
    return false
  }
  if (await waitForRunning(deps, binary, config.guiReadyTimeoutMs)) {
    logger.info('tailscale-remote: tailscale 已由桌面客户端拉起')
    undo.startedTailscale = true
    return true
  }
  logger.warn('tailscale-remote: 等不到 tailscale 进入 Running；请检查客户端是否需要登录')
  return false
}

/**
 * 判定 7259 端口上现有的 serve 路由与我们的目标是什么关系。
 * 只有"空着"或"本来就是指向我们的回环代理"才动手；其余一律视为冲突，不覆盖。
 */
function classifyServe(status, port, target) {
  const web = status?.Web
  const tcp = status?.TCP
  const authority = Object.keys(web ?? {}).find((key) => {
    try {
      return Number(new URL(`https://${key}`).port) === port
    } catch {
      return false
    }
  })
  if (authority === undefined) {
    const claimed = tcp !== undefined && Object.prototype.hasOwnProperty.call(tcp, String(port))
    if (claimed) return { kind: 'conflict', reason: `TCP ${String(port)} 已被其它 Tailscale Serve 配置占用` }
    return { kind: 'absent' }
  }
  const handlers = web?.[authority]?.Handlers
  if (handlers === null || typeof handlers !== 'object') {
    return { kind: 'conflict', reason: `${authority} 的 Serve 处理程序无法识别` }
  }
  const paths = Object.keys(handlers)
  if (paths.length !== 1 || paths[0] !== '/') {
    return { kind: 'conflict', reason: `${authority} 上还有其它路径处理程序（${paths.join(', ')}）` }
  }
  const proxy = handlers['/']?.Proxy
  if (typeof proxy !== 'string') return { kind: 'conflict', reason: `${authority} 的根处理程序不是反向代理` }
  // tailscale 写回的形态可能带尾斜杠；归一化后比较，否则会把自己的路由误判成陈旧路由，
  // 进而把它记成"本次新建"，退出时撤掉一条其实不是自己建的路由。
  const normalized = proxy.replace(/\/+$/, '')
  if (normalized === target) return { kind: 'exact', authority }
  // 指向另一个回环地址 = 上一次 DSH 换端口后留下的陈旧路由，可以接管。
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(normalized)) {
    return { kind: 'stale', authority, previousProxy: proxy }
  }
  return { kind: 'conflict', reason: `${authority} 已代理到 ${proxy}` }
}

/**
 * 解析 DSH home，与 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome` 同一套优先级：
 * 显式配置 > `$DSH_HOME`（空/纯空白视为未设） > `~/.dsh`。
 *
 * 注意：**Host 进程的环境里通常没有 `DSH_HOME`**（那个变量是 shell 调用时才注入的），
 * 所以只读 `process.env.DSH_HOME` 会让状态文件永远写不出来。这里必须回落到 `~/.dsh`。
 */
function resolveDshHome(configured) {
  const fromConfig = typeof configured === 'string' && configured.trim() !== '' ? configured : undefined
  if (fromConfig !== undefined) return fromConfig
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/** 把当前远程地址写一份到磁盘，方便用户随时取用；失败只记日志。 */
async function persistState(ctx, state) {
  const home = resolveDshHome(process.env.DSH_HOME)
  const path = state.stateFile ?? join(home, 'tailscale-remote.json')
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch (error) {
    ctx.logger.warn(`tailscale-remote: 写入 ${path} 失败：${String(error?.message ?? error)}`)
  }
}

/** 读回上一次的状态文件；不存在或坏了都返回 undefined（绝不抛）。 */
async function loadState(scope, config) {
  const home = resolveDshHome(process.env.DSH_HOME)
  const path = config.stateFile ?? join(home, 'tailscale-remote.json')
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 取得（或首次生成）**跨重启稳定**的登录密钥。
 *
 * 为什么要它：DSH 的登录令牌是**进程级**的（`PROCESS_LAUNCH_TOKENS` 以 root ctx 为键），
 * 每次重启 DSH 都会换，用户根本没法记、也没法存成书签。这里自己生成一个持久随机密钥，
 * 存进状态文件，让「手机上的登录链接」永远不变。
 */
async function ensureLoginSecret(scope, config, deps) {
  const previous = await deps.loadState(scope, config)
  const existing = previous?.loginSecret
  if (typeof existing === 'string' && /^[A-Za-z0-9_-]{22,}$/.test(existing)) return existing
  return randomBytes(24).toString('base64url')
}

/**
 * 本插件自己签发的浏览器 cookie 前缀。
 *
 * 刻意**不用** `dsh-auth-`：那是 DSH 自带 Token 插件
 * （`@deepseek-ai/dsh-host-authentication-token`）的名字空间。同一个 authority 下两条
 * cookie 同名会互相覆盖，而且 Token 换密钥时会顺手把 `dsh-auth-<43 位>` 形态的 cookie
 * 全部过期掉（`supersededCookieNames`），我们的会话会被一起清掉。
 */
const OWN_COOKIE_PREFIX = 'dsh-tailscale-'

/** 旧 DSH（≤0.2.x）上 DSH 自己的浏览器会话 cookie 前缀，只用于回落铸造。 */
const LEGACY_COOKIE_PREFIX = 'dsh-auth-'

/** base64url 编码（与 DSH 内部实现逐字一致：+→-、/→_、去掉尾部 =）。 */
function base64url(buffer) {
  return buffer.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

/** base64url 解码；非法输入返回 undefined（绝不抛）。 */
function fromBase64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/u.test(text)) return undefined
  const decoded = Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  // 回编码比对：`Buffer.from(..., 'base64')` 会静默丢掉非法字符，不比对就等于放行。
  return base64url(decoded) === text ? decoded : undefined
}

/**
 * 从 `Cookie` 头里取一个 cookie 的值。
 * @param header - 原始 `Cookie` 头。
 * @param name - cookie 名。
 * @returns 值；没有这个 cookie 时 undefined。
 */
function readCookie(header, name) {
  if (typeof header !== 'string' || header === '') return undefined
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at === -1) continue
    if (part.slice(0, at).trim() !== name) continue
    return part.slice(at + 1).trim()
  }
  return undefined
}

/**
 * 从 `Headers` 或普通对象里读一个头。
 * @param headers - 请求头。
 * @param name - 小写头名。
 * @returns 头值；缺席或非字符串时 undefined。
 */
function headerValue(headers, name) {
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : undefined
  }
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** 一个 authority 对应的 cookie 名（按 authority 派生，多个 authority 互不覆盖）。 */
function ownCookieName(authority) {
  return OWN_COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest())
}

/** 旧 DSH 的 cookie 名（与 `client-connection` 的派生方式逐字一致）。 */
function legacyCookieName(authority) {
  return LEGACY_COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest())
}

/**
 * 铸造**本插件自己**的浏览器会话 cookie。
 *
 * 为什么要自己铸：DSH 正常流程是「带 `?token=` 访问 → 303 + Set-Cookie → 跳回 `/`」。
 * 这条链在手机浏览器上很脆（跨站跳转 + `SameSite=Strict`：从别的 App 点进来时，
 * 后续请求可能不带 cookie，于是又看到那句未授权提示）。自己铸就只要一跳：
 * `/remote/<密钥>` → 302 到 `/` **同时把 cookie 种下去**，而且可以用 `SameSite=Lax`。
 *
 * 值格式：`v1.` + base64url(JSON) + `.` + base64url(HMAC-SHA256(secret, base64url(JSON)))，
 * JSON = `{ version: 1, authority, issuedAt, expiresAt, nonce }`。
 * `nonce` 让「同一毫秒、同一 authority 的两个会话」不会共用同一个 Peer。
 *
 * **不用 DSH 的 `browserAuth.secret`**：DSH 0.3.0 起把浏览器令牌认证拆成了独立插件
 * （`@deepseek-ai/dsh-host-authentication-token`），`connection.browserAuth` 被整个移除，
 * 升级指南 v0.2.2-rc.2 / connection-page-peer 写明了这一点。拿它签名会得到 undefined，
 * 于是「换密钥」和「登录」双双静默失效。
 * @param authority - `<dnsName>:<httpsPort>`。
 * @param secret - 本插件的签名密钥（Buffer）。
 * @param maxAgeMilliseconds - cookie 有效期（毫秒）。
 * @returns 铸好的 cookie；密钥或 authority 不可用时 undefined。
 */
function mintOwnCookie(authority, secret, maxAgeMilliseconds) {
  if (!Buffer.isBuffer(secret) || secret.length === 0) return undefined
  if (typeof authority !== 'string' || authority === '') return undefined
  const issuedAt = Date.now()
  const expiresAt = issuedAt + maxAgeMilliseconds
  if (!Number.isSafeInteger(expiresAt)) return undefined
  const payload = { version: 1, authority, issuedAt, expiresAt, nonce: base64url(randomBytes(16)) }
  const body = base64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const signature = base64url(createHmac('sha256', secret).update(body).digest())
  return {
    name: ownCookieName(authority),
    value: `v1.${body}.${signature}`,
    maxAgeSeconds: Math.floor(maxAgeMilliseconds / 1000),
    expiresAt,
    // 一个会话的身份就是它的正文：正文里带 nonce，所以不同次登录天然不同。
    fingerprint: body,
  }
}

/**
 * 校验本插件签发的 cookie。
 * @param cookieHeader - 原始 `Cookie` 头。
 * @param authority - 本次请求的 authority（`Host` 头原样）。
 * @param secret - 本插件的签名密钥。
 * @returns `{ fingerprint, expiresAt }`；无效、过期或 authority 不符时 undefined。
 */
function verifyOwnCookie(cookieHeader, authority, secret) {
  if (typeof authority !== 'string' || authority === '') return undefined
  if (!Buffer.isBuffer(secret) || secret.length === 0) return undefined
  const raw = readCookie(cookieHeader, ownCookieName(authority))
  if (raw === undefined) return undefined
  const parts = raw.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined
  const body = parts[1]
  const expected = createHmac('sha256', secret).update(body).digest()
  const actual = fromBase64url(parts[2])
  if (actual === undefined || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined
  const decoded = fromBase64url(body)
  if (decoded === undefined) return undefined
  let payload
  try {
    payload = JSON.parse(decoded.toString('utf8'))
  } catch {
    return undefined
  }
  if (payload === null || typeof payload !== 'object') return undefined
  if (payload.version !== 1 || payload.authority !== authority) return undefined
  if (!Number.isSafeInteger(payload.expiresAt) || payload.expiresAt <= Date.now()) return undefined
  return { fingerprint: body, expiresAt: payload.expiresAt }
}

/**
 * 旧 DSH（≤0.2.x）的回落：直接铸造 DSH 自己的浏览器会话 cookie。
 *
 * 0.3.0 起这条路走不通（`connection.browserAuth` 已移除），保留它只是为了让插件在旧
 * DSH 上仍然可用。调用方必须先确认 `connection.browserAuth` 真的在。
 * @returns 铸好的 cookie；拿不到签名密钥时 undefined。
 */
function mintLegacyCookie(connection, authority, maxAgeMilliseconds) {
  const secret = connection?.browserAuth?.secret
  if (!Buffer.isBuffer(secret) || secret.length === 0) return undefined
  const issuedAt = Date.now()
  const expiresAt = issuedAt + maxAgeMilliseconds
  if (!Number.isSafeInteger(expiresAt)) return undefined
  const body = base64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'))
  const signature = base64url(createHmac('sha256', secret).update(body).digest())
  return {
    name: legacyCookieName(authority),
    value: `v1.${body}.${signature}`,
    maxAgeSeconds: Math.floor(maxAgeMilliseconds / 1000),
    expiresAt,
  }
}

/** 把铸好的 cookie 序列化成 `Set-Cookie` 头值。`SameSite=Lax` 是刻意的（见上）。 */
function sessionCookieHeader(minted) {
  return `${minted.name}=${minted.value}; Max-Age=${String(minted.maxAgeSeconds)}; Path=/; Expires=${new Date(minted.expiresAt).toUTCString()}; HttpOnly; SameSite=Lax`
}

/**
 * 设置页那一行读的两个管理端点。
 *
 * 注册在 `connection.fetch` 上而**不是** `webServer.register`：`/api` 那条前缀路由
 * 上挂着 DSH 自己的 Host/Origin fence 与浏览器 cookie 鉴权（`connection.admit`），
 * 注册到 `connection.fetch` 等于白拿这套策略。反过来，用 `webServer.register` 建一条
 * exact 的 `/api/...` 会**抢先命中** `match()` 的 exact 表，把整条 `/api` 前缀路由遮掉。
 */
const STATE_PATH = '/api/dsh-tailscale-remote/state'
const ROTATE_PATH = '/api/dsh-tailscale-remote/rotate'
const LITE_PATH = '/api/dsh-tailscale-remote/lite'

/**
 * 精简 / 完整模式：**持久的选择**（写进状态文件的 `liteMode` 字段）。
 *
 * 早期版本是「每次连上来都精简、按按钮只让下一次完整、绝不记住」（一次性授权窗口）。
 * 那条规则已经不再适用 —— 现在默认 `lite`，用户点成 `full` 后跨重启保留。
 *
 * **为什么现在可以记忆**：插件包早已是 `immutable` 长缓存，外壳 `/assets` 也由本插件补上
 * `immutable`（见 `createLiteController` 里的 shell asset caching）。所以选「完整」之后
 * 第二次起几乎不再传字节，不再有「每次掉进 5 MB 页面」的代价。
 *
 * **为什么只能「全局一份」而不是按设备**：`webServer.tapIndex(transform)` 的签名是
 * `(html) => string`，拿不到 request，无法按 cookie 决定这一版发什么。按设备需要自己
 * shadow 一条 `/` 路由接管 index 渲染（复刻鉴权 + 静态回退），风险高，暂不做。
 */

/**
 * 惰性版：启动期**什么都不做**，只在手机的 WebSocket 真的开始握手时才付出代价。
 *
 * 为什么必须惰性：`require('ws')` 要从 `app.asar` 里读并编译，实测 **159 ms**。
 * 那笔钱花在 DSH 启动路径上就是「插件拖慢了启动」，而用户明确不许。所以这里只挂
 * 一个一次性钩子：等 `/api/remote.mux` 的第一条 upgrade 请求路过时，再在那条请求
 * 里做 patch（此时进程已经起来了，150 ms 落在手机那条连接上，不影响桌面）。
 *
 * 挂哪：`webServer.registerUpgrade` 拿不到（DSH 的 gateway 已经占了那个 path，重复
 * 注册会抛），所以改成监听 `http.Server` 的 `upgrade` 事件。`ws` 的 `noServer` 模式
 * 下，DSH 自己也是靠 `server.on('upgrade')` 把请求交给 `handleUpgrade` 的，所以我们的
 * listener 一定会先于/晚于它跑一次 —— 但只要在**同一个 tick 内** patch 好 prototype，
 * 同步执行的 `handleUpgrade` 就一定能看到新 options。
 *
 * 具体做法：`prependListener` 把一个**只做 patch、不消费请求**的 listener 插到最前，
 * 它就地把 prototype 换好，然后原样让事件继续流向 DSH 的 listener。
 * @param scope - 插件上下文。
 * @param config - 归一化配置。
 * @returns `{ armed }` 或 undefined（配置关掉时）。
 */
function armWebSocketCompression(scope, config) {
  if (!config.websocketCompression) return undefined
  return {
    armed: true,
    /**
     * 第一次握手时调用一次；之后是 no-op。
     * @returns 是否真的 patch 成功。
     */
    armOnce() {
      const result = installWebSocketCompression(scope, config)
      return result?.enabled === true
    },
  }
}

/**
 * 给 `ws` 的 `perMessageDeflate` 选项加强压缩档位（纯函数，便于单测）。
 *
 * 两种情况分开处理，避免动到 DSH 自己已经调好的协商参数：
 *   - `false`（DSH 没开压缩，由本插件打开）：沿用本插件原来的保守默认值
 *     （threshold 1024、双向 no-context-takeover），压缩档位取 6。
 *   - 已是对象（DSH 的 gateway 自己配了 `{ zlibDeflateOptions: { level: 1 } }`）：**只**把
 *     level 提到 6、memLevel 提到 9；窗口、上下文接管、阈值等原样保留（那些是协商参数，
 *     改了会影响客户端能否解码或后续小帧的压缩率）。
 *
 * 实测（本机真会话快照 568,903 B）：level 1 → 123,029 B；level 6 → 100,624 B；level 9 → 99,764 B。
 * 取 6 是因为它吃到了绝大部分收益，而 CPU 只比 level 1 多约一倍（level 9 只再多省 1%）。
 * @param current - `this.options.perMessageDeflate` 的当前值。
 * @returns 新的选项对象。
 */
export function strongerWsDeflateOptions(current) {
  if (current !== null && typeof current === 'object') {
    const zlibDeflateOptions = current.zlibDeflateOptions !== null && typeof current.zlibDeflateOptions === 'object' ? current.zlibDeflateOptions : {}
    return {
      ...current,
      zlibDeflateOptions: {
        ...zlibDeflateOptions,
        level: 6,
        memLevel: 9,
      },
    }
  }
  return {
    threshold: 1024,
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    zlibDeflateOptions: { level: 6, memLevel: 9 },
  }
}

/**
 * 拿到 **DSH 自己用的那一个** `ws` 模块。
 *
 * 为什么不能 `createRequire(import.meta.url)('ws')`：实测在 DSH 运行时里那是
 * `MODULE_NOT_FOUND` —— profile 的 `node_modules` 里没有 `ws`，它在 `app.asar` 的
 * `dsh/node_modules` 下。而**只有**拿到同一个模块实例，对 prototype 的 patch 才会
 * 作用到 DSH 已经建好的那个 `WebSocketServer`（同一个对象，prototype 共享）。
 *
 * 做法：沿 DSH 的包路径找几个锚点，从那里 `createRequire` 解析。`app.asar` 里的
 * 路径对 Node 是普通路径（Electron 的 asar 层负责读），所以 `createRequire` 直接可用。
 *
 * 全部失败就返回 undefined（调用方静默跳过；不开压缩但功能完全正常）。
 * @returns `ws` 模块，或 undefined。
 */
function resolveHostWebSocket() {
  const anchors = []
  // 1) 最可靠：从**正在运行的那个 DSH 的 app 根**出发。宿主进程里 `process.execPath`
  //    指向 Electron/Node 可执行文件，`process.resourcesPath` 在 Electron 下就是
  //    resources 目录（asar 所在处）。
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources !== '') {
    anchors.push(join(resources, 'app.asar', 'dsh', 'index.js'))
    anchors.push(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-api-gateway', 'lib', 'index.js'))
  }
  // 2) 兜底：直接从本模块往上找 `@deepseek-ai/dsh-*`（有些部署是解包安装的）。
  anchors.push(import.meta.url)

  for (const anchor of anchors) {
    try {
      const ws = createRequire(anchor)('ws')
      if (ws?.WebSocketServer?.prototype !== undefined) return ws
    } catch {
      // 这个锚点不行，试下一个。
    }
  }
  return undefined
}

/**
 * 给 DSH 那条 WebSocket 打开 `permessage-deflate` 压缩。
 *
 * 这是「手机中途连接很慢」的最大一项：会话历史/事件全部走 `/api/remote.mux`，
 * 而 DSH 用 `new WebSocketServer({ noServer: true })` 建它，`ws` 的默认
 * `perMessageDeflate: false` 意味着**完全不压**。实测一个会话的界面只有约 12 KB
 * 文字，同一时刻这条 WS 的下行却有 22.5 MB —— 这些 JSON 高度重复，压缩率通常
 * 在 5–15 倍，对窄带手机是决定性的。
 *
 * 实现上只 patch `handleUpgrade`：`ws` 在它内部**同步**调用 `completeUpgrade()`，
 * 而后者用 `this.options` 构造 `WebSocket`，所以在这里把 `this.options.perMessageDeflate`
 * 打开一定生效，没有竞态。
 *
 * 为什么这个 patch 能作用到 DSH 已有的 mux：宿主进程里插件与 DSH 解析到的是同一个
 * `ws` 模块实例（实测严格相等），prototype 是共享的。
 *
 * 一切失败都**静默降级**（只是不开压缩，功能不变），绝不影响启动。
 * @param scope - 插件上下文（用来挂 disposer 与日志）。
 * @param config - 归一化配置（`websocketCompression` 关掉就完全不动）。
 * @returns `{ enabled }`；跳过时返回 undefined。
 */
function installWebSocketCompression(scope, config) {
  if (!config.websocketCompression) return undefined
  // 关键：**不能**从本模块位置解析 `ws` —— 实测在 DSH 运行时里那是 MODULE_NOT_FOUND
  // （profile 的 node_modules 里没有 `ws`，它在 app.asar 里）。必须借用 DSH 自己的
  // 模块图，见 resolveHostWebSocket。
  const ws = resolveHostWebSocket()
  if (ws === undefined) return undefined
  const proto = ws?.WebSocketServer?.prototype
  if (proto === undefined || typeof proto.handleUpgrade !== 'function') return undefined
  // 已经打过（重复加载）就别重复包。
  if (proto.handleUpgrade.__dshTailscaleRemotePatched === true) {
    return { enabled: true, alreadyPatched: true }
  }

  const original = proto.handleUpgrade
  // 宿主侧的出站做差中继（进程内共享一份「最近发出去的全量快照」LRU；只在 WS 压缩装上后才存在）。
  // 只对「远端声明了本地 base」的连接生效，其它连接行为与以前一模一样。
  const relay = createDeltaRelay()
  const patched = function patchedHandleUpgrade(req, socket, head, callback) {
    // DSH 的 gateway 自己会传 `{ zlibDeflateOptions: { level: 1 } }`（它压 569 KB 的会话快照
    // 到 123 KB 就停）；这里在真正建 socket **之前**把参数调到更省流量的档位。
    // 实测同一帧：level 1 → 123,029 B，level 6 → 100,624 B（再省 18%），level 9 → 99,764 B。
    // 只改压缩档位与阈值，不改协议/窗口/上下文接管（客户端怎么协商都仍然成立）。
    if (this.options !== undefined) {
      this.options.perMessageDeflate = strongerWsDeflateOptions(this.options.perMessageDeflate)
    }
    // 出站做差：拿到底层 WebSocket 实例后先包一层门面，再把门面交给 gateway 当普通 socket 用。
    // 远端若在 URL 里声明了本地已有的 base（tsr_delta=...），大快照只发补丁；否则原样全量。
    // **只包 `/api/remote.mux`**：进程里别的 ws 服务器（如果有）行为保持原样，不去碰它们。
    const isGatewayMux = typeof req?.url === 'string' && (req.url === '/api/remote.mux' || req.url.startsWith('/api/remote.mux?'))
    if (isGatewayMux && typeof callback === 'function') {
      const conn = createConnectionState(parseAnnouncement(req))
      return original.call(this, req, socket, head, (websocket) => {
        let facade
        try {
          facade = wrapServerWebSocket(websocket, conn, relay, { compressThreshold: 1024 })
        } catch {
          facade = websocket
        }
        callback(facade)
      })
    }
    return original.call(this, req, socket, head, callback)
  }
  patched.__dshTailscaleRemotePatched = true
  patched.__dshTailscaleRemoteRelay = relay
  proto.handleUpgrade = patched

  scope.effect(
    () => () => {
      // 拆插件时还原，避免留下一个已经没人负责的 patch。
      if (proto.handleUpgrade === patched) proto.handleUpgrade = original
    },
    'tailscale-remote: websocket compression',
  )
  scope.logger.info('tailscale-remote: 已为 DSH 的 WebSocket 开启 permessage-deflate（手机拉会话历史会快很多）')
  return { enabled: true }
}

/**
 * 精简模式：把 HTTP 渲染出来的那份页面裁小。
 *
 * 为什么整条路都挂在 `webServer` + `clientModules` 上，而不是改 DSH：DSH 的宿主半边
 * 每次渲染 index 都会重跑一遍注入表（`collectIndexInjections`），`__DSH_BOOT__` 是
 * 其中一行；本插件只加一个 `tapIndex` 变换，把**渲染结果**换掉，一行 DSH 代码都不动。
 *
 * 三个关键事实（都是读 DSH 源码 + 实测确认的，别凭直觉改）：
 *
 * 1. **桌面版走不到这条路。** Electron 直接读 dist 里的 index.html，再把
 *    `injections` 表经 IPC 交给客户端，客户端靠 `__DSH_TRANSPORT__.loadBundle`
 *    拉包。`tapIndex` 只参与 `webServer.renderIndex()`，而那只在
 *    `dsh-host-frontend-static` 的 HTTP 回退路径上发生。所以桌面端一个字节都不会变。
 *
 * 2. **必须自己服务精简合并请求。** 精简图的包名与整图不同，URL 自然也不同；
 *    `clientModules` 只按它自己那份整图的 URL 查表，认不出精简版 URL。于是本插件
 *    另外注册一条前缀路由（`LITE_ROUTE`），从 `clientModules.clientPath(id)` 拿路径
 *    再拼脚本。刻意用另一个前缀：`/plugins` 已经是 `client-modules` 的前缀路由，
 *    重复注册会抛。
 *
 * 3. **`client-hmr` 不能留。** 它是唯一会通过 `/plugins/events` 把**完整**插件图推回
 *    页面的插件；留着的话客户端立刻把裁掉的包全部重新拉一遍，精简白做。它不在种子
 *    白名单里，闭包也不会带上它（没有任何保留包 inject 它）。已实测：精简集里没有第二个
 *    会触发图同步的包。
 */
/** 固件请求体上限（字节）。122 个包名约 6 KB，留足余量但绝不无限读。 */
const FIRMWARE_REQUEST_MAX_BYTES = 256 * 1024

/** 包内 chunk 文件名白名单（与 `client-modules` 的 `CLIENT_CHUNK_FILE` 同口径）。 */
const CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

/**
 * 读一个 JSON 请求体（带上限）。超限或解析失败都返回 undefined —— 调用方回 400，
 * 客户端那条 URL 就退回普通 `<script src>`，页面照旧能开。
 * @param req - node:http 的 IncomingMessage。
 * @param limit - 字节上限。
 * @returns 解析后的 JSON，或 undefined。
 */
function readJsonBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        finish(undefined)
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(undefined)
      }
    })
    req.on('error', () => finish(undefined))
    req.on('aborted', () => finish(undefined))
  })
}

/**
 * 给一次响应套上「不可变缓存」头（只改 `cache-control`，其它原样）。
 *
 * 为什么要改 `writeHead` 的 headers 参数而不是 `setHeader`：Node 的
 * `writeHead(status, headers)` 里 headers 会**覆盖**之前 `setHeader` 设的同名头；而
 * `frontend-static` 正是把 `cache-control: no-cache` 塞进 writeHead 的 headers 里。
 * 所以必须改那个对象本身。同时处理 `writeHead(code)` / `writeHead(code, msg)` 的形态。
 * @param response - node:http 的 ServerResponse。
 */
function markImmutable(response) {
  const original = response.writeHead
  response.writeHead = function writeHeadImmutable(statusCode, ...rest) {
    try {
      // **只有真正成功的响应才能标 immutable**：404/403/5xx 不是内容哈希寻址的资源，
      // 一旦把瞬时 404 标成一年不可变，浏览器会把「这个文件不存在」记一年 —— 以后补上
      // 同名文件也永远拿不到（实测 /assets/nope-abcdef12.js 曾经 404 + immutable）。
      const cacheable = statusCode === 200 || statusCode === 304
      if (cacheable) {
        const at = rest.findIndex((value) => value !== null && typeof value === 'object')
        if (at === -1) {
          if (!this.headersSent) this.setHeader('cache-control', IMMUTABLE_CACHE)
        } else {
          const headers = rest[at]
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === 'cache-control') delete headers[key]
          }
          headers['cache-control'] = IMMUTABLE_CACHE
        }
      }
    } catch {
      /* 头改不了就保持原样：不缓存顶多慢一点，绝不能因为这里抛错把请求弄坏 */
    }
    return original.apply(this, [statusCode, ...rest])
  }
}

function createLiteController(scope, config, runtime) {
  const webServer = scope.get('webServer', false)
  const clientModules = scope.get('clientModules', false)
  if (webServer === undefined || clientModules === undefined) {
    // 桌面版的 web-runtime 组合里有 webServer；拿不到就静默放弃精简，页面照旧。
    return undefined
  }

  const logger = scope.logger
  /** 内核字节缓存：`包名|变体` → `{ stamp, bytes }`。合并请求每次都会重新拼，但读盘只读一次。 */
  const bundleCache = new Map()
  /** 压好的合并正文缓存：`包名+rev+编码` → `{ body, encoding, rawBytes }`。 */
  const comboCache = new Map()

  /**
   * 这一份精简页面发**哪个变体**。
   *
   * `'notify'` = 带上状态通知那段客户端代码；`'plain'` = 剪掉它。
   * 用户的要求是「通知关掉就别把那部分代码传到远端」，所以这个变体一路要传到
   * `composeLiteGraph` 的 rev 里（否则浏览器会拿缓存里另一份字节）。
   * @returns `'notify'` 或 `'plain'`。
   */
  const notifyVariant = () => (config.notify !== false && runtime.notifyEnabled === true ? 'notify' : 'plain')

  /**
   * 剪掉状态通知那段客户端代码。
   *
   * 三道保险：源码里没有标记就原样返回；剪完先 `new Function` **编译**一次（只编译
   * 不执行）确认还是合法 JS；编译不过就退回原字节并记一次日志。宁可多发那几百字节的
   * 死代码，也绝不发一个语法坏掉的页面 —— 远端用户没有任何自救手段。
   * @param raw - `client.js` 的原始字节。
   * @returns 要发给远端的字节。
   */
  const trimNotifyClient = (raw) => {
    const source = raw.toString('utf8')
    if (!source.includes(NOTIFY_CLIENT_MARKER)) return raw
    const stripped = stripNotifyClient(source)
    try {
      // 只做语法检查，不执行：客户端 bundle 顶层会碰 window，执行会炸。
      new Function(stripped)
    } catch {
      warnLiteUnavailable('notify-strip-invalid')
      return raw
    }
    return Buffer.from(stripped, 'utf8')
  }

  /**
   * 用**当前**的整图重算一次精简图。
   *
   * 刻意每次渲染 index 时都重算：插件图会随 Loader 装配而变（`onGraphChanged`），
   * 缓存住会让「先渲染、后装配」的时序下发出一个缺包的页面。代价是每次 index 请求
   * 求一次闭包 —— 那是几十个字符串的集合运算，可忽略。
   */
  const currentLite = () => {
    const full = clientModules.graph()
    return composeLiteGraph(full, {
      ...(config.liteSeeds === undefined ? {} : { seeds: config.liteSeeds }),
      variant: notifyVariant(),
    })
  }

  /**
   * 读一个包的内核字节；读不到就返回 undefined（调用方回 404，让客户端自己回落单包 URL）。
   *
   * **缓存键必须带文件时间戳**，不能只用包名。教训：早先只用包名做键，于是在 DSH
   * 运行期间改了 `client.js`、装进 profile、刷新页面 —— 宿主仍然吐**第一次读到的那
   * 份旧字节**，表现为「代码明明改了却完全没效果」，浪费了大量时间。
   * 带上 mtime 之后，文件一变就重读，而没变时仍然命中缓存（读盘只花一次）。
   */
  const readBundle = async (id) => {
    const path = clientModules.clientPath(id)
    if (typeof path !== 'string') return undefined
    const variant = notifyVariant()
    // 缓存键带变体：同一份文件在「发通知代码 / 不发」两种形态下字节不同。
    const key = `${id}|${variant}`
    let stamp
    try {
      const info = await stat(path)
      stamp = `${info.mtimeMs}:${info.size}`
    } catch {
      return undefined
    }
    const cached = bundleCache.get(key)
    if (cached !== undefined && cached.stamp === stamp) return cached.bytes
    try {
      const raw = await readFile(path)
      const bytes = variant === 'plain' && stripClientSuffix(id) === name ? trimNotifyClient(raw) : raw
      bundleCache.set(key, { stamp, bytes })
      return bytes
    } catch {
      return undefined
    }
  }

  /**
   * 读一个包内 chunk 的字节（`client.<name>.js`），读不到返回 undefined。
   *
   * 路径规则与 `client-modules` 的 `chunkResponse` 一致：`dirname(clientPath(id)) + '/' + fileName`。
   * 文件名必须先过 `CHUNK_FILE` 白名单（`client.<name>.js`，不含路径分隔符），绝不能让客户端
   * 用 `../../` 之类读到包外。同样按文件时间戳缓存（运行期改 chunk 也能立刻生效）。
   * @param id - 包名。
   * @param fileName - chunk 文件名。
   * @returns 原始字节或 undefined。
   */
  const readChunk = async (id, fileName) => {
    if (!CHUNK_FILE.test(fileName) || fileName === 'client.node.js' || fileName.startsWith('client.node.')) return undefined
    const main = clientModules.clientPath(id)
    if (typeof main !== 'string') return undefined
    const path = join(dirname(main), fileName)
    const key = `${id}/${fileName}|chunk`
    let stamp
    try {
      const info = await stat(path)
      stamp = `${info.mtimeMs}:${info.size}`
    } catch {
      return undefined
    }
    const cached = bundleCache.get(key)
    if (cached !== undefined && cached.stamp === stamp) return cached.bytes
    try {
      const raw = await readFile(path)
      bundleCache.set(key, { stamp, bytes: raw })
      return raw
    } catch {
      return undefined
    }
  }

  /**
   * 把一个合并请求的正文压好并缓存。
   *
   * 缓存键是「包名 + 正文哈希 + 协商到的编码」。
   *
   * **不能只用包名/rev**：`rev` 由 DSH 按包的元数据算，**不随文件内容变化**。
   * 早先用包名做键，于是在 DSH 运行期间改了 `client.js` 也没效果 —— 宿主一直吐
   * 第一次压好的旧正文。加正文哈希之后，内容一变键就变，缓存自动失效；内容没变
   * 时仍然命中（brotli q5 压这几 MB 要约 0.1–0.5 s，不该每次刷新都付）。
   * @param ids - 该段的包名（有序）。
   * @param buffers - 与之对应的原始字节。
   * @param acceptEncoding - 客户端的 `Accept-Encoding`。
   * @returns `{ body, encoding }`。
   */
  const encodeCombo = async (ids, buffers, acceptEncoding) => {
    const raw = composeComboBody(buffers)
    const digest = createHash('sha1').update(raw).digest('hex').slice(0, 16)
    const key = `${ids.join(',')}|${digest}|${String(acceptEncoding ?? '')}`
    const cached = comboCache.get(key)
    if (cached !== undefined) return cached
    const encoded = encodeComboBody(raw, acceptEncoding)
    const record = { ...encoded, rawBytes: raw.length }
    comboCache.set(key, record)
    return record
  }

  /**
   * 压好一帧固件正文，并按「正文哈希 + 编码」缓存。
   *
   * 为什么要自己压而不是交给 webserver：webserver 的 compression 只看媒体类型，
   * 二进制/未知类型直接放行；而这一帧冷启动时是几 MB 的脚本正文 —— 不压就成了
   * 「拆开反而变慢」。而且**整帧连续压**比原来 4 条各自压更容易吃到重复片段。
   *
   * 为什么要缓存：brotli q5 压几 MB 要 0.1–0.5 s，冷启动后同一份字节会被反复请求
   * （firmware 全量 POST 一次、之后每个新设备一次），不该每次都重算。
   * 键用**正文哈希**而不是 id 列表：id 一样但字节变了（运行期改了包）也必须重算。
   * @param frame - `frameFirmwareResponse` 的产物。
   * @param acceptEncoding - 客户端的 `Accept-Encoding`。
   * @returns `{ body, encoding }`。
   */
  const encodeFrame = (frame, acceptEncoding) => {
    const digest = createHash('sha1').update(frame).digest('hex').slice(0, 16)
    const key = `firmware|${digest}|${String(acceptEncoding ?? '')}`
    const cached = comboCache.get(key)
    if (cached !== undefined) return cached
    const encoded = encodeComboBody(frame, acceptEncoding)
    const record = { ...encoded, rawBytes: frame.length }
    comboCache.set(key, record)
    return record
  }

  /**
   * 固件请求：`POST /remote-firmware/load`，正文 `{ release, ids: [id...] }`。
   *
   * 这是「只传增量」的落点。客户端把**缺的** id 一次报上来（一个请求，一次往返），
   * 宿主按行 rev 逐段拼好回一帧。冷启动就是 boot 图里的全部模块，之后通常什么都不缺。
   *
   * 为什么按 id 而不是按 combo URL：combo 的缓存粒度是整条，一个成员变更是 2 MB；
   * 按 id 拿到的是**每个包自己的 rev**，一个包变了只有它那几十 KB 要传。
   *
   * 安全阀：id 必须是当前图里的行；rev 取自行本身（不信任客户端报的 rev，避免
   * 被诱导去读一个任意路径）。解析不了/超量一律 400/413，客户端那条 URL 就退回
   * 普通 `<script src>`，页面照旧能开。
   */
  const serveFirmware = async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    const body = await readJsonBody(req, FIRMWARE_REQUEST_MAX_BYTES)
    if (body === undefined || !Array.isArray(body.ids)) {
      res.writeHead(400, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    // 与客户端同一口径的 revision 表：id 只在图里、且能读到字节时才答应。
    const graph = clientModules.graph()
    const revOf = new Map()
    for (const row of Array.isArray(graph?.entries) ? graph.entries : []) {
      if (row !== null && typeof row === 'object' && typeof row.id === 'string' && typeof row.rev === 'string') {
        revOf.set(row.id, row.rev)
      }
    }
    const items = []
    const stale = []
    const seen = new Set()
    for (const raw of body.ids) {
      if (typeof raw !== 'string' || seen.has(raw)) continue
      seen.add(raw)
      // 两种请求形态：`<id>`（模块主包）与 `<id>/<fileName>`（包内 chunk）。
      // **不能**用 `indexOf('/')` 或 `lastIndexOf('/')` 裸切：scoped 包名（`@scope/name`）
      // 本身含 `/`，会把官方包误判成 chunk（`id=@scope` 查不到 rev → 整批被标 stale）。
      // 判据只能是最后一段是否长得像 chunk 文件名（`client.<name>.js`）。
      const slash = raw.lastIndexOf('/')
      const tail = slash > 0 ? raw.slice(slash + 1) : ''
      if (slash > 0 && CHUNK_FILE.test(tail)) {
        const id = raw.slice(0, slash)
        const fileName = tail
        const rev = revOf.get(id)
        if (rev === undefined) {
          stale.push(raw)
          continue
        }
        const bytes = await readChunk(id, fileName)
        if (bytes === undefined) {
          stale.push(raw)
          continue
        }
        // chunk 同样按 `buildComboScript([chunk])` 口径：`prepareSource + ';\n'`。
        items.push({ id, fileName, rev, body: composeComboBody([bytes]) })
        continue
      }
      const rev = revOf.get(raw)
      if (rev === undefined) {
        // 图里已经没有这个包了（被卸载/HMR 换成别的 id）：让客户端把本地副本丢掉。
        stale.push(raw)
        continue
      }
      const bytes = await readBundle(raw)
      if (bytes === undefined) {
        stale.push(raw)
        continue
      }
      // 与 combo 同口径：每段自成一篇、`;\n` 收尾，客户端拼起来就是一个合法脚本。
      items.push({ id: raw, rev, body: composeComboBody([bytes]) })
    }
    const frame = frameFirmwareResponse(items, { stale })
    // **必须自己压**：webserver 的 compression 只压「可压缩的媒体类型」，而
    // `application/octet-stream` 不在其中；不压的话这一次全量 POST 是约 6 MB 原文，
    // 比原来 4 条合并请求（gzip 后共 4.49 MB）还差 —— 那就成了「拆开反而变慢」。
    // 一段连续流比 4 段各自压更容易吃到重复，实测通常还更省。
    const encoded = encodeFrame(frame, req.headers['accept-encoding'])
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      // 字节本身按 id@rev 寻址；这条响应不含任何「下次别再要」的语义，别让中间层存。
      'cache-control': 'no-store',
      ...(encoded.encoding === undefined ? {} : { 'content-encoding': encoded.encoding }),
      // 别让 webserver 的 compression 再套一层（它看到 Content-Encoding 会跳过）。
      vary: 'Accept-Encoding',
    })
    res.end(req.method === 'HEAD' ? undefined : encoded.body)
  }

  // 固件取件路由。注册成独立前缀，与 `/plugins`、`/remote-lite-plugins` 都不冲突。
  scope.effect(
    () =>
      webServer.register({
        kind: 'prefix',
        path: FIRMWARE_ROUTE,
        handler: (req, res) =>
          serveFirmware(req, res).catch((error) => {
            const detail = String(error?.message ?? error)
            logger.warn(`tailscale-remote: 固件请求处理失败：${detail}`)
            if (!res.headersSent) {
              // 把原因写进响应体：这条路径只对**已认证的远程页面**开放，出错时一句原文
              // 比一个空 500 有用得多（手机上没有任何别的排查手段）。
              res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
              res.end(detail)
            }
          }),
      }),
    'tailscale-remote: firmware route',
  )

  /** 精简合并请求：`<路由>/??<包名>/client.js,...&rev=<rev>`。 */
  const serveLiteBundle = async (req, res) => {
    const url = req.url ?? '/'
    const batch = matchLiteRequest(url, currentLite())
    if (batch === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    const buffers = []
    for (const id of batch.entries) {
      const bytes = await readBundle(id)
      if (bytes === undefined) {
        // 少一个包就整段不成 —— 合并脚本里缺一个包会让紧随其后的包也注册失败，
        // 客户端还得逐包重试。直接 404，让它走 client-modules 的单包 URL。
        logger.warn(`tailscale-remote: 精简请求读不到 ${id} 的客户端包，回 404`)
        res.writeHead(404)
        res.end()
        return
      }
      buffers.push(bytes)
    }
    // 正文自己压：webserver 的 gzip 是 level 1（实测 1,295,803 B），而同一份字节用
    // brotli q5 只要约 880 KB、gzip level 6 要 1,062,672 B。手机走 tailnet 时这是
    // 实打实的省流量和省时间，所以这里自己压并把结果缓存住（只算一次，不是每请求）。
    const encoded = await encodeCombo(batch.entries, buffers, req.headers['accept-encoding'])
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      // 与 client-modules 自己的合并请求同口径：rev 变了 URL 就变，所以可以长期缓存。
      'cache-control': 'public, max-age=31536000, immutable',
      ...(encoded.encoding === undefined ? {} : { 'content-encoding': encoded.encoding }),
      // 别让 webserver 的 compression 再套一层（它会看 Content-Encoding 跳过）。
      vary: 'Accept-Encoding',
    })
    res.end(req.method === 'HEAD' ? undefined : encoded.body)
  }

  // 让 DSH 那条 WebSocket（`/api/remote.mux`）**开启压缩**。
  //
  // 这是「手机上载入会话历史很慢、甚至载不出来」的真正主因：会话历史不走 HTTP，
  // 走的是这条 WS；而 DSH 建 mux 时用的是 `new WebSocketServer({ noServer: true })`，
  // `ws` 的默认值是 `perMessageDeflate: false` —— 实测握手响应里**根本没有**
  // `sec-websocket-extensions`，也就是说那几十 MB 的会话事件是**明文 JSON**过的。
  // 一个真实会话的 `bodyLen` 约 12 KB 的界面，背后收进了 22.5 MB 的下行文本。
  //
  // 做法：patch `ws.WebSocketServer.prototype.handleUpgrade`，让它在读完握手头之后、
  // 真正建 socket 之前把 `this.options.perMessageDeflate` 打开。为什么在这个位置：
  // `completeUpgrade()` 是**同步**用 `this.options` 构造 `WebSocket` 的，所以在
  // `handleUpgrade` 里改 `this.options` 一定生效（没有竞态）。
  //
  // 为什么能拿到同一个 `ws`：宿主进程里 DSH 与插件解析到的是**同一个**模块实例
  // （实测两次 `require('ws')` 严格相等），所以 prototype 上的改动对 DSH 自己已经
  // 建好的那个 mux 也生效 —— 不用重建、不用重启、不碰 DSH 一行代码。
  //
  // 风险控制：拿不到 `ws`、或 prototype 已经不是预期形状，就**静默跳过**（只是没开
  // 压缩，功能完全不受影响）；绝不因为这条路失败而影响启动。
  //
  // **惰性**：这里只是登记一个「等第一条握手路过时再动手」的钩子，启动期**不**
  // `require('ws')`（实测那次 require 要 159 ms，会让桌面端启动变慢）。真正的 patch
  // 发生在下一次 WS 握手时，那一次握手本身要几毫秒，多出来的代价放在手机上、
  // 而不是你的启动路径上。见 armWebSocketCompression。
  let websocketPatch = armWebSocketCompression(scope, config)

  // 惰性触发器：等第一条 WS upgrade 路过时，就地把 `ws` 的 handleUpgrade patch 好。
  //
  // `prependListener` + 不消费事件 = 只观察不干预：DSH 自己那个 listener 照常收到
  // 事件、照常完成握手。patch 必须在同一次 `emit('upgrade')` 的同步链里完成，因为
  // `ws` 的 `handleUpgrade` 也是同步读 `this.options` 的 —— prepend 保证了顺序。
  //
  // 每一步失败都吞掉：压缩没开不影响任何功能，但绝不能让一条 upgrade 因为我们的
  // hook 抛错而断掉（那会让手机连不上）。
  if (websocketPatch !== undefined) {
    const raw = webServer.server
    if (raw !== undefined && typeof raw.prependListener === 'function') {
      const onUpgrade = () => {
        try {
          websocketPatch.armOnce()
        } catch (error) {
          scope.logger.warn(`tailscale-remote: 开启 WebSocket 压缩失败（不影响使用）：${error?.message ?? error}`)
        } finally {
          // 一次性：patch 之后再没有意义，摘掉避免每次握手都走一遍。
          raw.removeListener('upgrade', onUpgrade)
        }
      }
      raw.prependListener('upgrade', onUpgrade)
      scope.effect(
        () => () => {
          try {
            raw.removeListener('upgrade', onUpgrade)
          } catch {
            /* 拆插件时 server 可能已经关了，无所谓 */
          }
        },
        'tailscale-remote: websocket compression trigger',
      )
    } else {
      // 拿不到底层 server（未来的 DSH 改了装配方式）：退回启动期直接 patch。
      // 这条退路会让启动慢 159 ms，所以只在真拿不到时走。
      websocketPatch = installWebSocketCompression(scope, config)
    }
  }

  // index 改写。**只碰渲染结果**，不碰 DSH 的任何服务状态。
  // 改写只在「精简开着」且真的算出了精简图时发生；任何一步失败都原样返回完整页面。
  scope.effect(
    () =>
      webServer.tapIndex((html) => {
        let out = html
        if (liteEnabled()) {
          const lite = currentLite()
          if (lite === undefined) {
            // 白名单在活图上失配（多半是 DSH 升级拆/改了包）。**宁可多发几 MB，也不能
            // 发一个残缺页面** —— 手机上用户没有任何自救手段。只记一次日志，别刷屏。
            warnLiteUnavailable('seed-mismatch')
          } else {
            const result = rewriteIndex(out, { lite, hide: config.liteHide ?? LITE_HIDE })
            if (!result.changed) {
              warnLiteUnavailable(result.reason)
            } else {
              runtime.lite = {
                ids: lite.ids,
                removed: result.removed,
                preloads: result.preloads,
                // 压缩是**惰性**挂上的：这里只报「有没有武装」，不触发它。
                compress: websocketPatch === undefined ? undefined : 'websocket',
                rawBytes: comboCache.get([...comboCache.keys()][0])?.rawBytes,
                wireBytes: [...comboCache.values()][0]?.body?.length,
              }
              out = result.html
            }
          }
        }
        // 固件：把 combo 那些预载/脚本删掉（否则同一批字节会被下载两遍 —— 一次由
        // 预载，一次由固件的全量 POST），再装上 `loadBundle` 覆盖。
        //
        // 顺序不能反：先删重复的预载，再插固件脚本，否则 `dropDuplicatedLoads`
        // 会连我们自己的东西一起扫（它只认 `plugins/??` 前缀，安全，但这个顺序更清楚）。
        const dropped = dropDuplicatedLoads(out)
        const injected = injectFirmwareClient(dropped.html, firmwareClientSource())
        if (injected.changed) {
          runtime.firmware = { removedLoads: dropped.removed }
          // 只读 RPC 条件缓存/值级差分的客户端半边：先于 delta 脚本执行，把 fetch 包装挂到全局。
          const withRpc = injectRpcClient(injected.html, rpcClientSource())
          // 出站做差的客户端半边：给 __DSH_TRANSPORT__.createWebSocket / fetch 包一层（必须早于任何模块执行）。
          // 它只影响远端的 WebSocket/HTTP 传输层；宿主取数/算投影/事件流一个字节都不动。
          const deltaBase = withRpc.changed ? withRpc.html : injected.html
          const withDelta = injectDeltaClient(deltaBase, deltaClientSource())
          return withDelta.changed ? withDelta.html : injected.html
        }
        return out
      }),
    'tailscale-remote: lite index',
  )

  // 精简合并请求的投递路由。
  //
  // 为什么不复用 `clientModules.fetchBundle`：它按**整图**的 URL 查表，认不出精简图的
  // URL（精简图的合并 URL 里包名更少、rev 也不同）。所以这里自己拼：包路径从
  // `clientModules.clientPath(id)` 拿（那是 DSH 的公开读接口），字节从盘上读。
  scope.effect(
    () =>
      webServer.register({
        kind: 'prefix',
        path: LITE_ROUTE,
        handler: (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405)
            res.end()
            return undefined
          }
          // 必须把 promise 交回给 webserver：它 `await route.handler(...)`，
          // 丢掉的话请求会在 body 写出来之前就被当成处理完毕。
          return serveLiteBundle(req, res).catch((error) => {
            logger.warn(`tailscale-remote: 精简请求处理失败：${String(error?.message ?? error)}`)
            if (!res.headersSent) {
              res.writeHead(500)
              res.end()
            }
          })
        },
      }),
    'tailscale-remote: lite bundle route',
  )

  // 外壳静态资源的**不可变缓存**。
  //
  // 现状（实测 DSH 0.3.x）：`/assets` 的非 index 文件由 frontend-static 以
  // `cache-control: no-cache` + 弱 ETag 发出 —— 每次刷新都要逐个 304 往返（tailnet /
  // DERP 的 RTT 很高），缓存被清时还会重下 459 KB 的 shell 脚本。文件名是 Vite 内容哈希，
  // 所以可以安全地改成 `immutable`：内容一变名字就变，永远不会拿到旧字节。
  //
  // 做法：在 `webserver/request` waterfall（路由与准入之前）给这一条请求的
  // `res.writeHead` 套一层，只改 `/assets/<name>-<hash>.<ext>` 这类内容哈希路径。
  // 不自己发文件、不解析 dist 路径 —— 只改响应头，字节仍然由 DSH 原样返回。
  // 只对**本实例的 tailnet authority** 生效，localhost / 桌面端完全不受影响。
  //
  // 同一处还给远端响应装上投递优化（见 delivery.js）：index 走强 ETag + 条件请求，
  // 文本类响应在客户端接受 br 时改用 brotli q5；本地 / 桌面端不经过这条路。
  const deliveryCache = new Map()
  // 只读 RPC 的条件缓存/值级差分（宿主侧内存 LRU；进程退出即空）。
  const rpcStore = createRpcStore()
  scope.effect(
    () =>
      scope.on('webserver/request', async (request, response, next) => {
        try {
          const authority = runtime.state?.authority
          const host = request?.headers?.host
          // Host 头大小写不敏感；先归一化再比，否则大写 Host 会失配、退回 no-cache。
          const sameHost =
            typeof authority === 'string' &&
            authority !== '' &&
            typeof host === 'string' &&
            host !== '' &&
            host.toLowerCase() === authority.toLowerCase()
          if (sameHost && (request.method === 'GET' || request.method === 'HEAD')) {
            const target = new URL(request.url ?? '/', 'http://dsh.invalid')
            if (isHashedShellAsset(target.pathname)) markImmutable(response)
            // 投递优化（index 条件请求 + 文本响应 brotli）：只作用于远端 authority，
            // 本地 / 桌面端完全不经过这里。是否真的生效由 writeHead 时的状态码与类型决定。
            optimizeRemoteResponse(request, response, {
              index: isIndexPath(target.pathname),
              compressCache: deliveryCache,
            })
          } else if (sameHost && request.method === 'POST') {
            const target = new URL(request.url ?? '/', 'http://dsh.invalid')
            // 只对白名单里的纯读 RPC 生效；写操作一律不碰。
            if (isRpcCachePath(target.pathname)) {
              installRpcResponse(request, response, { pathname: target.pathname, store: rpcStore })
            }
          }
        } catch {
          /* 任何意外都不能挡住这条请求：不缓存顶多慢一点，绝不能 500 */
        }
        await next()
      }),
    'tailscale-remote: shell asset caching',
  )

  /** 只记一次同类日志，别在每个 index 请求上刷屏。 */
  let lastWarn
  const warnLiteUnavailable = (reason) => {
    if (lastWarn === reason) return
    lastWarn = reason
    logger.warn(`tailscale-remote: 这一轮不精简页面（${String(reason)}），改发完整页面`)
  }

  /**
   * 这一版页面要不要裁。
   *
   * 两条，顺序不能反：
   *  1. `config.lite` 是**硬开关** —— 关掉就意味着这台实例不做这件事（按钮也翻不过来）。
   *  2. 在允许的前提下看**持久选择**：`runtime.liteMode === 'full'` 才发完整页。
   * @returns 是否把页面裁小。
   */
  function liteEnabled() {
    if (!config.lite) return false
    return runtime.liteMode !== 'full'
  }

  /** 当前的持久页面模式：`'lite' | 'full'`。 */
  function mode() {
    return runtime.liteMode === 'full' ? 'full' : 'lite'
  }

  /** 记住用户的选择；持久化由调用方（lite 端点）负责。 */
  function setMode(next) {
    runtime.liteMode = next === 'full' ? 'full' : 'lite'
  }

  return { liteEnabled, mode, setMode, currentLite, serveLiteBundle }
}

/**
 * 本插件会话签名密钥在 credentials 里的记录键。
 *
 * **必须与旧键分开**：`client-connection/browser-session` 属于 DSH 自己的 Token 插件，
 * 复用那条记录会让本插件和 DSH 抢同一把密钥 —— 一边换密钥另一边立刻全掉线。0.3.0 起
 * DSH 还会拿它验 `dsh-auth-*` cookie，互相污染。
 */
const AUTH_RECORD_KEY = 'dsh-tailscale-remote/browser-session'
/** 会话密钥长度（字节）。32 字节 = HMAC-SHA256 的整块，和 DSH 的 SECRET_BYTES 同口径。 */
const SESSION_SECRET_BYTES = 32
/** 记录格式版本。 */
const STORED_SECRET_VERSION = 1

/** 从请求头取规范化的 authority（cookie 名与签名受众都用它）。 */
function hostAuthority(headers) {
  const host = headerValue(headers, 'host')
  if (typeof host !== 'string' || host === '') return undefined
  try {
    return new URL(`http://${host}`).host
  } catch {
    return undefined
  }
}

/** 把存储里的记录解成密钥 Buffer；格式不对返回 undefined。 */
function storedSecretBuffer(record) {
  if (record === undefined || record === null) return undefined
  if (record.kind !== 'grant') return undefined
  const payload = record.payload
  if (payload === null || typeof payload !== 'object') return undefined
  if (payload.version !== STORED_SECRET_VERSION) return undefined
  const decoded = fromBase64url(payload.secret)
  if (decoded === undefined || decoded.length !== SESSION_SECRET_BYTES) return undefined
  return decoded
}

/**
 * 取得（或首次生成）**本插件自己的**会话签名密钥。
 *
 * 存在 credentials 里（持久），所以 DSH 重启后旧 cookie 依然有效；这也正是「换密钥」
 * 必须连它一起换的原因。
 * @param scope - 带 `credentials` 的上下文。
 * @returns 密钥 Buffer；credentials 不可用时 undefined（此时插件退化成不签发 cookie）。
 */
async function loadOrCreateSecret(scope) {
  const credentials = scope.get('credentials', false)
  if (credentials === undefined || typeof credentials.modifyRecord !== 'function') return undefined
  const generated = base64url(randomBytes(SESSION_SECRET_BYTES))
  const written = await credentials.modifyRecord(AUTH_RECORD_KEY, (current) => {
    if (storedSecretBuffer(current) !== undefined) return Promise.resolve(undefined)
    return Promise.resolve({ kind: 'grant', payload: { version: STORED_SECRET_VERSION, secret: generated } })
  })
  const secret = storedSecretBuffer(written)
  if (secret === undefined) throw new Error('会话密钥记录格式不可用（credentials 里的 dsh-tailscale-remote/browser-session）')
  return secret
}

/**
 * 换掉本插件会话 cookie 的签名密钥，从而**立刻吊销所有已登录的会话**。
 *
 * 为什么换密钥必须连这一步一起做：登录链接（`/remote/<密钥>`）只负责**换取**一张
 * 会话 cookie。密钥泄露后，如果对方已经用它登录过，他手里那张 cookie 是用**会话密钥**
 * 签名的、**有效期 10 年**，换登录密钥完全不影响它。要让泄露的密钥真正失效，
 * 会话密钥也得换。
 *
 * 三件事缺一不可：
 *  1. credentials 记录（**持久**）—— 否则 DSH 一重启就把旧密钥读回来，旧 cookie 复活。
 *  2. 活着的 `runtime.secret`（**立即生效**）—— 它按引用比较签名，改了就当场失效。
 *  3. 关掉所有已建立的 Peer（**立刻踢掉**）—— 旧 cookie 签出来的连接不会因为密钥换了
 *     就自己断，必须主动 dispose。
 * @param scope - 带 `credentials` 的上下文。
 * @param runtime - 活状态；换完写回 `runtime.secret`。
 * @returns 新的密钥字节。
 * @throws credentials 不可用、或写入没有真正落到那条记录上时（绝不假装成功）。
 */
async function rotateSessionSecret(scope, runtime) {
  const credentials = scope.get('credentials', false)
  if (credentials === undefined || typeof credentials.modifyRecord !== 'function') {
    throw new Error('读不到 credentials 服务，无法吊销已登录的会话')
  }

  const secret = base64url(randomBytes(SESSION_SECRET_BYTES))
  const written = await credentials.modifyRecord(AUTH_RECORD_KEY, () =>
    Promise.resolve({
      kind: 'grant',
      payload: { version: STORED_SECRET_VERSION, secret },
    }),
  )

  // 回读确认。写错键、或被只读来源遮蔽时，`modifyRecord` 会**成功返回**但记录没变，
  // 于是这里不校验的话就是「报成功、实则没换」——重启后旧 cookie 复活。
  if (written?.payload?.secret !== secret) {
    throw new Error('会话密钥没有写入成功（credentials 记录未更新）')
  }

  const next = Buffer.from(secret, 'base64url')
  runtime.secret = next
  // 换了密钥还不够：已经建立起来的连接是用旧 cookie 换来的 Peer，必须主动关掉。
  await dropAllSessions(runtime)
  return next
}

/**
 * 关掉所有已建立的远程会话。
 *
 * 顺序有意为之：**先**清掉表、**再**逐个 dispose。dispose 会触发 `signal.abort`，而
 * 我们自己的 abort 监听器里还会读这张表 —— 先清表可以避免在遍历中途改集合。
 * @param runtime - 活状态。
 */
async function dropAllSessions(runtime) {
  const sessions = [...runtime.sessions.values()]
  runtime.sessions.clear()
  await Promise.allSettled(sessions.map((session) => session.peer.dispose?.()))
}

/**
 * 组装管理端点要返回的状态。
 *
 * 刻意**不抛**：「还在启动」「起不来」都是设置页要看的正常答案，不是错误响应。
 * @param config - 归一化后的配置。
 * @param runtime - 本次运行的活状态（见 `apply`）。
 */
function statePayload(config, runtime) {
  const state = runtime.state
  return {
    ok: true,
    enabled: config.enabled,
    phase: runtime.phase,
    error: runtime.error ?? null,
    // 只有「已就绪」才谈得上换密钥：换密钥要写回状态文件并重建登录路由。
    canRotate: config.enabled && config.loginRoute && runtime.phase === 'ready',
    // 换密钥会不会把所有设备踢下线（客户端据此决定警告文案的强度）。
    revokesSessions: config.enabled && config.loginRoute && config.revokeSessionsOnRotate,
    plainUrl: state?.plainUrl ?? null,
    loginUrl: state?.loginUrl ?? null,
    authority: state?.authority ?? null,
    dnsName: state?.dnsName ?? null,
    httpsPort: state?.httpsPort ?? config.httpsPort,
    cookieMaxAgeDays: state?.cookieMaxAgeDays ?? config.cookieMaxAgeDays,
    updatedAt: state?.updatedAt ?? null,
    // 精简模式状态。`lite` = 这一版页面会不会被裁（= 当前持久选择是否 lite）；
    // `liteMode` 是持久选择本身（`'lite' | 'full'`，写进状态文件、跨重启保留）。
    lite: runtime.liteController === undefined ? null : runtime.liteController.liteEnabled(),
    liteAvailable: config.lite && runtime.liteController !== undefined,
    liteMode: runtime.liteController === undefined ? null : runtime.liteController.mode(),
    liteDefault: config.lite,
    liteCount: runtime.lite?.ids?.length ?? null,
    litePreloadRemoved: runtime.lite?.removed ?? null,
    // 状态通知：`notify` = 此刻会不会发（配置 + 运行期总开关都为真），
    // `notifyAvailable` = 这台实例有没有这个能力（配置没关掉）。客户端两件事分开用：
    // 前者说话「现在开没开」，后者说话「这个开关该不该出现」。
    notify: config.enabled && config.notify && runtime.notifyEnabled === true,
    notifyAvailable: config.enabled && config.notify,
    notifyPending: runtime.notify.events.length,
  }
}

/**
 * 注册（或换成）登录入口路由。
 *
 * 换密钥时**必须先撤掉旧的**：路由表按 `(kind, path)` 去重，路径变了不会报冲突，
 * 于是旧链接会继续可用 —— 那会让「换完之后旧链接立刻失效」变成谎话。
 *
 * ## 为什么挂在 `webserver/request` waterfall 上，而不是 `webServer.register`
 *
 * DSH 0.3.0 起 `webServer.register` 的 `auth` **默认是 `required`**（升级指南
 * v0.2.2-rc.2 / connection-page-peer）。登录入口的全部意义就是「还没有任何凭证的人
 * 打进来换一张 cookie」，一旦默认 `required`，请求在进入 handler 之前就被拒成 401，
 * 铸 cookie 的那段代码永远跑不到。
 *
 * 而 `auth: 'anonymous'` 也不是解药：`connection` 的 `webserver/authorize` 监听器对
 * **anonymous 路由同样执行源检查**（`isTrustedRequest`），于是从别的 App 点链接过来时
 * `Sec-Fetch-Site: cross-site` 会先被拦成 403 —— 手机上「点一下就登录」正是这么用的。
 *
 * `webserver/request` 是 waterfall，跑在路由匹配与准入**之前**，因此既能绕开 `required`，
 * 也能绕开 cross-site 源检查。代价是这条路径上的一切都要自己负责：只认 GET/HEAD、
 * 只认本插件的登录密钥、其余请求原样 `next()`。
 * @param runtime - 活状态；`webScope` 缺席时什么都不做。
 * @param connection - `connection` 服务（旧 DSH 上取回落用的签名密钥）。
 * @param config - 归一化后的配置。
 * @param authority - `<dnsName>:<httpsPort>`。
 * @param secret - 要用的登录密钥。
 * @returns 新路径；装不上时返回 undefined。
 */
function installLoginRoute(runtime, connection, config, authority, secret) {
  const webScope = runtime.webScope
  if (webScope === undefined) return undefined
  const webServer = webScope.get('webServer')
  if (webServer === undefined) return undefined

  runtime.login?.dispose?.()
  runtime.login = undefined

  const path = `/remote/${secret}`
  const dispose = webScope.effect(
    () =>
      webScope.on('webserver/request', async (request, response, next) => {
        const target = new URL(request.url ?? '/', 'http://dsh.invalid')
        if (target.pathname !== path) {
          await next()
          return
        }
        if (request.socket?.destroyed || response.destroyed || request.signal?.aborted) return
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { 'cache-control': 'no-store' })
          response.end()
          return
        }

        // 首选：自己铸 cookie，一跳到位（见 mintOwnCookie 的说明）。
        const minted = mintSessionCookie(runtime, connection, authority, config.cookieMaxAgeDays * 86400000)
        if (minted !== undefined) {
          response.writeHead(302, {
            location: `https://${authority}/`,
            'set-cookie': sessionCookieHeader(minted),
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          })
          response.end()
          return
        }
        // 回落：拿不到签名密钥时走 DSH 自己的令牌链。
        response.writeHead(302, {
          location: runtime.handoffUrl ?? `https://${authority}/`,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        })
        response.end()
      }),
    'tailscale-remote: login route',
  )

  runtime.login = { secret, path, dispose }
  return path
}

/**
 * 铸一张本插件的会话 cookie。
 *
 * 两条路：**自己签**（0.3.0 起的主路），或旧 DSH 上回落铸 DSH 自己的 cookie。
 * 把「该走哪条」收在一处，是为了让「换密钥补发 cookie」和「登录入口铸 cookie」永远
 * 用同一个口径 —— 两处口径不一致的话，换完密钥那台设备会莫名其妙掉线。
 * @param runtime - 活状态（取 `runtime.secret`）。
 * @param connection - `connection` 服务（只在回落路上用）。
 * @param authority - 目标 authority。
 * @param maxAgeMilliseconds - 有效期（毫秒）。
 * @returns 铸好的 cookie；两条路都走不通时 undefined。
 */
function mintSessionCookie(runtime, connection, authority, maxAgeMilliseconds) {
  const own = mintOwnCookie(authority, runtime?.secret, maxAgeMilliseconds)
  if (own !== undefined) return own
  return mintLegacyCookie(connection, authority, maxAgeMilliseconds)
}

/**
 * 换一个新密钥：换登录密钥 → 吊销所有会话 → 装上新路由 → 写回状态文件 → 更新活状态。
 *
 * 吊销会话是**有意的**：登录密钥泄露后，对方可能已经用它换到一张 10 年有效的会话
 * cookie；只换登录密钥的话他照样在里面。代价是**所有设备都要重新登录一次**，
 * 包括你自己的手机 —— 这正是「密钥泄露」时该有的行为。
 *
 * 例外：**发起这次更换的那个浏览器会被补发一张新 cookie**，所以它自己不会掉线。
 * 也就是说「在你电脑上点更换」= 电脑留着、其它设备全部踢掉。
 * @param scope - 带 `connection` 的上下文。
 * @param config - 归一化后的配置。
 * @param runtime - 活状态。
 * @param deps - 依赖注入（测试替换用）。
 * @param requestingAuthority - 发起请求的那个 authority（用它给当前浏览器补发 cookie）。
 * @returns `{ loginUrl, loginPath, updatedAt, revokesSessions, stayedSignedIn }`。
 * @throws 未就绪 / 登录入口已关闭 / webServer 或 credentials 不可用时。
 */
async function rotateLoginSecret(scope, config, runtime, deps = REAL_DEPS, requestingAuthority) {
  if (!config.loginRoute) throw new Error('登录入口已关闭（loginRoute=false），没有可更换的密钥')
  const state = runtime.state
  if (state === undefined) throw new Error('远程访问还没就绪，稍后再试')

  const connection = scope.get('connection', false)

  // 先吊销会话，再装新路由：反过来的话，若吊销失败就已经把新密钥写出去了，
  // 用户会以为换成功了，而泄露的那张 cookie 还活着。
  if (config.revokeSessionsOnRotate) await rotateSessionSecret(scope, runtime)

  const secret = randomBytes(24).toString('base64url')
  const loginPath = installLoginRoute(runtime, connection, config, state.authority, secret)
  if (loginPath === undefined) throw new Error('webServer 不可用，换不了密钥')

  const loginUrl = `https://${state.authority}${loginPath}`
  const handoffUrl = state.plainUrl

  const next = {
    ...state,
    url: handoffUrl,
    loginUrl,
    loginPath,
    loginSecret: secret,
    updatedAt: new Date().toISOString(),
  }
  await deps.persistState(scope, next)
  runtime.state = next
  runtime.handoffUrl = handoffUrl
  if (runtime.undo !== undefined) runtime.undo.loginPath = loginPath

  // 给**发起请求的那个 authority** 补一张新 cookie，让点按钮的这台设备不掉线。
  // 只能补这一个：cookie 按 authority 命名并签名，给别的 authority 种的 cookie
  // 浏览器会直接忽略。
  let stayedSignedIn = false
  if (config.revokeSessionsOnRotate && typeof requestingAuthority === 'string' && requestingAuthority !== '') {
    const minted = mintSessionCookie(runtime, connection, requestingAuthority, config.cookieMaxAgeDays * 86400000)
    if (minted !== undefined) stayedSignedIn = true
    return {
      loginUrl,
      loginPath,
      updatedAt: next.updatedAt,
      revokesSessions: true,
      stayedSignedIn,
      cookie: minted === undefined ? null : sessionCookieHeader(minted),
    }
  }

  return { loginUrl, loginPath, updatedAt: next.updatedAt, revokesSessions: config.revokeSessionsOnRotate, stayedSignedIn }
}

/**
 * 状态通知的两个端点（和设置页那两个一样挂在 `connection.fetch` 上）：
 * `feed` 取增量事件，`notify` 改运行期总开关。
 */
const NOTIFY_FEED_PATH = '/api/dsh-tailscale-remote/notify/feed'
const NOTIFY_PATH = '/api/dsh-tailscale-remote/notify'

/** 事件缓冲上限。客户端 4 秒来取一次，32 条足够覆盖一分钟的突发。 */
const NOTIFY_EVENTS_MAX = 32

/** 事件存活时长。手机锁屏一小时再回来时，别把旧事当新事翻出来。 */
const NOTIFY_EVENT_TTL_MS = 30 * 60 * 1000

/**
 * 同类同会话的去重窗口。
 *
 * 一次失败常常从两条链路各报一次（`session/event` 的 `turn/end(error)` 与
 * `api-session/error`），不去重的话手机上会弹两条一模一样的「意外中断」。
 */
const NOTIFY_DEDUPE_MS = 5000

/** 压成一行并截断 —— 通知正文只有一两行的位置。 */
function clipText(text) {
  const flat = String(text).replace(/\s+/gu, ' ').trim()
  if (flat === '') return undefined
  return flat.length > 160 ? `${flat.slice(0, 157)}…` : flat
}

/** 从任意错误值里抠出一句人话。永不抛。 */
function errorText(error) {
  if (error === null || error === undefined) return undefined
  if (typeof error === 'string') return clipText(error)
  if (typeof error.message === 'string') return clipText(error.message)
  try {
    return clipText(JSON.stringify(error))
  } catch {
    return undefined
  }
}

/**
 * `turn/end` 的 reason → 通知类别。
 *
 * 只认两种：`completed`（这一轮干完了 → 🟢）与 `error`（这一轮炸了 → 🔴）。
 * 其余（用户按停止 `aborted(user)`、`interrupted`、`max-tokens`、`blocked`）**不发**：
 * 用户自己停的不需要通知他；上下文不够 / 被策略挡下属于「还能接着操作」的中间态，
 * 每轮都弹一次只会让人把通知关掉。
 * @param reason - `turn/end` 事件里的 `reason`。
 * @returns `{ kind, detail }`，与通知无关时 undefined。
 */
function classifyTurnEnd(reason) {
  if (reason === null || typeof reason !== 'object') return undefined
  if (reason.kind === 'completed') return { kind: 'done', detail: undefined }
  if (reason.kind === 'error') return { kind: 'error', detail: errorText(reason.error) }
  return undefined
}

/**
 * 找这条会话的**活** Session 对象。
 *
 * 事件里给的有时是 Session（`session/event`），有时只是个 `{ id }`（`Agent`），
 * 所以统一回落到 `ctx.sessions` 的活表去查 —— 查不到就是 undefined（不影响发通知）。
 * @param scope - 插件上下文。
 * @param sessionId - 会话 id。
 * @param session - 事件里带的对象（可能不是 Session）。
 */
function liveSessionOf(scope, sessionId, session) {
  if (session !== null && typeof session === 'object' && session.header !== undefined) return session
  try {
    return scope.get('sessions', false)?.get?.(sessionId)
  } catch {
    return undefined
  }
}

/**
 * 这条会话是不是子代理（subagent）的。
 *
 * 子代理每一次 `agent()` 结束都会走一遍 `turn/end(completed)`，而且一次任务能开出
 * 几十个。它们**一律不通知**：用户关心的是自己那个会话，不是内部那一群。
 */
function isSubagentSession(scope, sessionId, session) {
  const live = liveSessionOf(scope, sessionId, session)
  const header = live?.header
  return header?.origin === 'subagent' || header?.parentSession !== undefined
}

/** 会话标题（通知正文里那句「《标题》」）；拿不到时 undefined。 */
function sessionTitleOf(scope, session) {
  try {
    const title = scope.get('sessionTitle', false)?.get?.(session)?.title
    return typeof title === 'string' ? clipText(title) : undefined
  } catch {
    return undefined
  }
}

/** 审批请求的一句话摘要：优先用给用户看的 reason，其次工具名。 */
function describeApproval(request) {
  if (request === null || typeof request !== 'object') return undefined
  const display = request.displayReason
  if (display !== null && typeof display === 'object') {
    const text = clipText(display.zh ?? display.en ?? '')
    if (text !== undefined) return text
  }
  if (typeof request.toolName === 'string' && request.toolName !== '') return clipText(request.toolName)
  return clipText(request.reason ?? '')
}

/** 提问请求的一句话摘要：第一道题的题头（没有就用问题本身）。 */
function describeQuestion(request) {
  const first = Array.isArray(request?.questions) ? request.questions[0] : undefined
  if (first !== null && typeof first === 'object') return clipText(first.header ?? first.question ?? '')
  return undefined
}

/**
 * 状态通知的采集器。
 *
 * 设计要点：
 *
 *  1. **宿主侧判定，客户端只负责弹**。三种状态里只有宿主知道得准：`turn/end` 的
 *     reason、审批/提问的拦截点、以及子代理会话的存在。让浏览器去猜（例如「看着像
 *     空闲了」）会漏、会重复，而且手机一锁屏就全错。
 *  2. **写进一个只在内存里的环形缓冲**，客户端按 `seq` 增量取（见 `notifyPayload`）。
 *     不写盘、不发系统推送：远程页面本来就要带 cookie 才能进来，多一条推送通道
 *     等于多一套凭据与配置，而这条通知的价值窗口只有「页面开着但人没看」。
 *  3. **每个监听器都包在 try/catch 里**。审批 / 提问是 waterfall，我们的监听器
 *     一抛就会让审批链断掉 —— 通知把用户挡在门外，那是最糟的失败方式。
 * @param scope - 插件上下文。
 * @param config - 归一化后的配置。
 * @param runtime - 活状态（缓冲挂在 `runtime.notify` 上）。
 */
function createNotifier(scope, config, runtime) {
  const dedupe = new Map()

  /** 丢掉过期与超额的旧事件（只影响还没被取走的那部分）。 */
  function prune(now) {
    const events = runtime.notify.events
    while (events.length > 0 && now - events[0].at > NOTIFY_EVENT_TTL_MS) events.shift()
    while (events.length > NOTIFY_EVENTS_MAX) events.shift()
  }

  /**
   * 记一条通知事件。
   * @param kind - `'done' | 'question' | 'error'`。
   * @param session - Session 对象、`{ id }` 或会话 id 字符串。
   * @param detail - 附注（工具名 / 问题摘要 / 错误信息），可省略。
   * @returns 记进去的那条事件；被丢弃时 undefined。
   */
  function record(kind, session, detail) {
    if (!config.notify) return undefined
    if (runtime.notifyEnabled !== true) return undefined
    const sessionId = typeof session === 'string' ? session : session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (isSubagentSession(scope, sessionId, session)) return undefined

    const now = Date.now()
    const key = `${kind}:${sessionId}`
    const last = dedupe.get(key)
    if (last !== undefined && now - last < NOTIFY_DEDUPE_MS) return undefined
    // 去重表按 `类别:会话` 记账，长期运行会攒下每个见过的会话；超过一个很小的上限就整体
    // 清空 —— 唯一代价是下一轮可能需要重新去重一次，而它的最坏情况（多弹一条）远小于
    // 一张只增不减表的最坏情况（进程里慢慢长大）。
    if (dedupe.size > 512) dedupe.clear()
    dedupe.set(key, now)

    const live = liveSessionOf(scope, sessionId, session)
    const event = {
      seq: runtime.notify.seq + 1,
      kind,
      at: now,
      sessionId,
      sessionTitle: live === undefined ? undefined : sessionTitleOf(scope, live),
      detail: detail === undefined ? undefined : clipText(detail),
    }
    runtime.notify.seq = event.seq
    runtime.notify.events.push(event)
    prune(now)
    return event
  }

  /**
   * 挂上四个监听。
   *
   * `session/event` 是**热路径**（每个落盘事件都会过一遍），所以第一句就是拿 type
   * 比较字符串，别的什么都不做。
   * @returns 拆除函数。
   */
  function attach() {
    if (!config.notify) return () => {}
    const offs = []
    offs.push(
      scope.on('session/event', (session, event) => {
        try {
          if (event?.type !== 'turn/end') return
          // 继承来的（fork / 恢复出来）事件不是「刚刚发生的事」：它们会成批出现，
          // 照发就会在 DSH 启动那一刻弹一脸「会话完成」。`isOwnSeq` 是宿主的判据。
          if (typeof session?.isOwnSeq === 'function' && session.isOwnSeq(event.seq) !== true) return
          const classified = classifyTurnEnd(event.data?.reason)
          if (classified === undefined) return
          record(classified.kind, session, classified.detail)
        } catch {
          /* 通知坏了也不能影响会话落盘 */
        }
      }),
    )
    offs.push(
      scope.on('api-session/error', (sessionId, message) => {
        try {
          record('error', sessionId, message)
        } catch {
          /* 同上 */
        }
      }),
    )
    offs.push(
      scope.on('approval/request', (request, next) => {
        try {
          record('question', request?.agent, describeApproval(request))
        } catch {
          /* 审批链绝不能被通知拖垮 */
        }
        return next()
      }),
    )
    offs.push(
      scope.on('user-questions/request', (request, next) => {
        try {
          record('question', request?.agent, describeQuestion(request))
        } catch {
          /* 同上 */
        }
        return next()
      }),
    )
    return () => {
      for (const off of offs) {
        try {
          off()
        } catch {
          /* 拆除阶段的失败无所谓 */
        }
      }
    }
  }

  return { record, attach, prune }
}

/**
 * 组装 `feed` 端点的响应。
 *
 * 语义刻意做成「游标 + 增量」：
 *   - **不带 `since`** → 只回游标、不回事件。页面刚打开时不该把历史上那几条重弹一遍。
 *   - `since` 落后太多（超过 `NOTIFY_EVENTS_MAX * 4`）→ 同样只回游标：手机锁屏一晚上
 *     回来，把那期间攒下的通知一口气全弹出来是骚扰，不是功能。
 * @param config - 归一化后的配置。
 * @param runtime - 活状态。
 * @param urlRaw - 请求的 URL（用来取 `since`）。
 */
function notifyPayload(config, runtime, urlRaw) {
  const enabled = config.notify && runtime.notifyEnabled === true
  const cursor = runtime.notify.seq
  let sinceRaw
  try {
    sinceRaw = new URL(String(urlRaw ?? ''), 'http://localhost').searchParams.get('since')
  } catch {
    sinceRaw = null
  }
  const since = sinceRaw === null || sinceRaw === '' ? Number.NaN : Number.parseInt(sinceRaw, 10)
  if (!Number.isFinite(since) || since < 0) return { ok: true, notify: enabled, cursor, events: [] }
  const backlog = cursor - since
  if (backlog <= 0) return { ok: true, notify: enabled, cursor, events: [] }
  if (backlog > NOTIFY_EVENTS_MAX * 4) return { ok: true, notify: enabled, cursor, events: [] }
  const events = runtime.notify.events.filter((event) => event.seq > since).slice(-NOTIFY_EVENTS_MAX)
  return { ok: true, notify: enabled, cursor, events }
}

/**
 * 注册管理端点。
 *
 * 即便 `enabled=false` 也注册：设置页那一行要能回答「为什么没起来」，
 * 而不是只能看到一个 404。
 * @param scope - 带 `connection` 的上下文。
 * @param config - 归一化后的配置。
 * @param runtime - 活状态。
 */
function registerAdminRoutes(scope, config, runtime, deps = REAL_DEPS) {
  const connection = scope.get('connection', false)
  const routes = connection?.fetch
  if (routes === undefined) return

  const json = (payload, status = 200, extraHeaders) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...(extraHeaders ?? {}),
      },
    })

  // 每条路由都显式挂在自己的 effect 上。
  //
  // `connection.fetch.register` 内部**确实**会用「读服务的那个 ctx」调 `owner.effect`，
  // 但那个 ctx 来自 cordis 的服务代理在调用点绑定 —— 与其依赖这条链路，不如自己
  // 明确声明生命周期：`scope.effect(() => routes.register(...))` 拿返回的 disposer
  // 作为清理函数，插件卸载时路由一定跟着走，不多不少。
  scope.effect(
    () =>
      routes.register({
        path: STATE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => Promise.resolve(json(statePayload(config, runtime))),
      }),
    'tailscale-remote: state route',
  )

  scope.effect(
    () =>
      routes.register({
        path: ROTATE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const result = await rotateLoginSecret(scope, config, runtime, deps, hostAuthority(request?.headers))
            // 补发的 cookie 必须由 HTTP 响应带走；放在 body 里没用。
            const cookie = typeof result.cookie === 'string' ? { 'set-cookie': result.cookie } : undefined
            const { cookie: _omitted, ...payload } = result
            return json({ ok: true, ...payload }, 200, cookie)
          } catch (error) {
            return json({ ok: false, error: String(error?.message ?? error) }, 409)
          }
        },
      }),
    'tailscale-remote: rotate route',
  )

  // 切换精简 / 完整模式（**持久的选择**）。
  //
  //   - `{ enabled: false }`（切至完整模式）→ `liteMode = 'full'`，写状态文件；
  //   - `{ enabled: true }`（切至精简模式）→ `liteMode = 'lite'`，写状态文件。
  //
  // 默认 `lite`，选择跨重启保留。之所以敢记忆：插件包与外壳 `/assets` 都是 immutable
  // 长缓存，选完整之后第二次起几乎不传字节（见顶部那段说明）。
  //
  // 为什么必须走服务端而不是客户端记一个标记：这个开关决定的是**宿主下一次渲染
  // index 时发哪一版页面**，只有宿主知道。
  scope.effect(
    () =>
      routes.register({
        path: LITE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const body = await request.json().catch(() => undefined)
            const enabled = body?.enabled
            if (typeof enabled !== 'boolean') {
              return json({ ok: false, error: '缺少 enabled（布尔值）' }, 400)
            }
            const controller = runtime.liteController
            if (controller === undefined) {
              return json({ ok: false, error: '这条 DSH 上没有 Web 渲染路径，精简模式不可用' }, 409)
            }
            if (!config.lite) {
              return json({ ok: false, error: '配置里 lite=false，这台实例不发精简页面' }, 409)
            }
            const mode = enabled ? 'lite' : 'full'
            controller.setMode(mode)
            let persisted = false
            if (runtime.state !== undefined && typeof deps.persistState === 'function') {
              const next = { ...runtime.state, liteMode: mode, updatedAt: new Date().toISOString() }
              await deps.persistState(scope, next)
              runtime.state = next
              persisted = true
            }
            return json({ ok: true, lite: controller.liteEnabled(), liteMode: mode, persisted })
          } catch (error) {
            return json({ ok: false, error: String(error?.message ?? error) }, 409)
          }
        },
      }),
    'tailscale-remote: lite route',
  )

  // 状态通知：远程页面按游标增量取。
  //
  // 为什么是轮询、不是 SSE / WebSocket：这条端点在 DSH 的 `/api` 前缀路由上，
  // handler 拿到的是 `Request → Response`；挂一条长连接既要在 `Response` 的流式体上
  // 赌压缩中间件不缓冲，又要自己处理重连与鉴权过期。而这里一次往返只有几百字节、
  // 4 秒一次 —— 用最笨的方式换「一定通、一定好测」。
  scope.effect(
    () =>
      routes.register({
        path: NOTIFY_FEED_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => Promise.resolve(json(notifyPayload(config, runtime, request?.url))),
      }),
    'tailscale-remote: notify feed route',
  )

  // 运行期总开关（「设置 → 通用 → 手机连接」里那个）。
  //
  // 关掉时**立刻清空缓冲**：否则重新打开的那一刻，客户端会把关闭期间的旧事件当成
  // 新事件一股脑弹出来。游标（`seq`）不回收，所以清空不会让客户端把旧编号当成新的。
  scope.effect(
    () =>
      routes.register({
        path: NOTIFY_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const body = await request.json().catch(() => undefined)
            const enabled = body?.enabled
            if (typeof enabled !== 'boolean') {
              return json({ ok: false, error: '缺少 enabled（布尔值）' }, 400)
            }
            if (!config.notify) {
              return json({ ok: false, error: '配置里 notify=false，这台实例不提供状态通知' }, 409)
            }
            runtime.notifyEnabled = enabled
            if (!enabled) runtime.notify.events.length = 0
            let persisted = false
            if (runtime.state !== undefined && typeof deps.persistState === 'function') {
              const next = { ...runtime.state, notify: enabled, updatedAt: new Date().toISOString() }
              await deps.persistState(scope, next)
              runtime.state = next
              persisted = true
            }
            return json({ ok: true, notify: enabled, persisted })
          } catch (error) {
            return json({ ok: false, error: String(error?.message ?? error) }, 409)
          }
        },
      }),
    'tailscale-remote: notify route',
  )
}

/**
 * 给一个已校验的 cookie 会话取（或建）对应的 Peer。
 *
 * 为什么要按 fingerprint 复用：一个浏览器的每个请求都会带同一张 cookie，每次新建
 * Peer 会让 `deviceHub` 把同一台设备当成无数台，而且换密钥时根本关不干净。
 * @param scope - 带 `connection` 的上下文。
 * @param runtime - 活状态（会话表挂在它上面）。
 * @param fingerprint - cookie 正文（一个会话一个，见 `mintOwnCookie`）。
 * @param expiresAt - cookie 到期时间（毫秒时间戳）。
 * @returns 该会话的 Peer；无法创建时 undefined。
 */
function sessionPeer(scope, runtime, fingerprint, expiresAt) {
  const existing = runtime.sessions.get(fingerprint)
  if (existing !== undefined && !existing.peer.signal.aborted) return existing.peer

  const connection = scope.get('connection', false)
  if (typeof connection?.createPeer !== 'function') return undefined
  let peer
  try {
    // `interactions: 'answer'` 是远程端的实际用法：手机上要能回答问题、批准审批。
    peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
  } catch {
    return undefined
  }
  const record = { peer, expiresAt }
  runtime.sessions.set(fingerprint, record)
  // Peer 被销毁（换密钥、cookie 过期、连接关掉）时把表里的记录一起摘掉，
  // 否则表会随着会话数无限长下去。
  peer.signal.addEventListener(
    'abort',
    () => {
      if (runtime.sessions.get(fingerprint) === record) runtime.sessions.delete(fingerprint)
    },
    { once: true },
  )
  return peer
}

/**
 * 注册本插件自己的认证 provider。
 *
 * ## 为什么必须自己注册
 *
 * DSH 0.3.0 起，浏览器凭证校验搬到了 `@deepseek-ai/dsh-host-authentication-token`，
 * `connection` 只留一个空的 `connection.authentication` 注册表（升级指南
 * v0.2.2-rc.2 / connection-page-peer）。别人签的 cookie，这个注册表一律不认；插件想让
 * 自己签的 cookie 生效，唯一合法的路就是 `connection.authentication.register()`。
 *
 * provider 的契约（`ConnectionAuthentication.authenticate`）：拿到请求头事实，返回
 * 一个 **Peer** 表示认下了，返回 `undefined` 表示不认。返回值必须是活的 Peer，否则
 * `/api` 那条 `auth: 'required'` 路由会以 503 收场。
 *
 * **绝不能抛**：注册表里任一 provider 抛异常只会让整条链以 503 结束，而这里
 * 「cookie 不对」是完全正常的日常情况。
 * @param scope - 带 `connection` 的上下文。
 * @param config - 归一化后的配置。
 * @param runtime - 活状态。
 * @returns provider 的 disposer；注册表不可用时 undefined。
 */
function installAuthentication(scope, config, runtime) {
  // `connection.authentication` 是 DSH 自己的服务键（`ConnectionAuthentication` 用
  // `super(ctx, "connection.authentication")` 提供）。它是**兄弟**插件提供的服务，
  // 到达时机与本插件没有顺序保证，所以走 inject 而不是一次性 `get`。
  scope.inject(['connection.authentication'], (authScope) => {
    const registry = authScope.get('connection.authentication', false)
    if (registry === undefined || typeof registry.register !== 'function') {
      scope.logger.warn('tailscale-remote: 拿不到 connection.authentication，远程页面会要求 DSH 自己的令牌登录')
      return
    }

    const provider = {
      authenticate(request) {
        try {
          if (runtime.secret === undefined) return undefined
          const authority = hostAuthority(request?.headers)
          if (authority === undefined) return undefined
          // 只认本插件发的 authority：别的 authority 的 cookie 拿来用等于越权。
          if (runtime.state !== undefined && authority !== runtime.state.authority) return undefined
          const cookieHeader = headerValue(request?.headers, 'cookie')
          const verified = verifyOwnCookie(cookieHeader, authority, runtime.secret)
          if (verified === undefined) return undefined
          if (verified.expiresAt <= Date.now()) return undefined
          return sessionPeer(scope, runtime, verified.fingerprint, verified.expiresAt)
        } catch (error) {
          scope.logger.warn(`tailscale-remote: 校验远程会话时出错：${String(error?.message ?? error)}`)
          return undefined
        }
      },
    }

    runtime.authDispose = authScope.effect(() => registry.register(provider), 'tailscale-remote: authentication provider')
  })
}


function freshRuntime(undo) {
  return {
    phase: 'starting',
    error: undefined,
    /** 最近一次写盘的状态快照（见 `setup` 末尾）。 */
    state: undefined,
    /** 登录入口落地的那个 webServer 作用域；换密钥时复用它。 */
    webScope: undefined,
    /** 当前登录路由 `{ secret, path, dispose }`；换密钥时先撤掉它。 */
    login: undefined,
    /** 回落跳转用的带令牌地址。 */
    handoffUrl: undefined,
    /**
     * 本插件自己的会话签名密钥（Buffer）。`loadOrCreateSecret` 填，换密钥时替换。
     *
     * 为什么自己拿一把：DSH 0.3.0 把浏览器令牌认证拆成了独立插件，`connection.browserAuth`
     * 整个消失。借它的密钥签名会静默拿到 undefined，登录与换密钥双双失效。
     */
    secret: undefined,
    /**
     * 已建立的远程会话：`fingerprint → { peer, expiresAt }`。
     *
     * 认证 provider 每认下一个 cookie 就确保这里有对应的一条；换密钥时按这张表把
     * 所有连接**主动关掉**（只换密钥的话，已建立的连接不会自己断）。
     */
    sessions: new Map(),
    /**
     * 精简 / 完整模式的**持久选择**：`'lite' | 'full'`。
     *
     * 初值 `'lite'`（安全默认）；`setup` 起来后从状态文件的 `liteMode` 字段读回。
     * `config.lite === false` 时它不起作用（硬开关，永远不裁）。
     */
    liteMode: 'lite',
    /** 最近一次改写 index 的结果 `{ ids, removed, preloads }`；只用于状态端点观察。 */
    lite: undefined,
    /** `createLiteController` 的产物；桌面端没有 webServer/clientModules 时为 undefined。 */
    liteController: undefined,
    /**
     * 状态通知的运行期总开关（设置页那个开关写的就是它）。
     *
     * 初值来自 config，`setup` 起来后会从状态文件里读回上一次的选择 —— 但**只有**
     * 配置没关掉时才认那个值（config 的 `notify: false` 是硬开关，用户不该因为上次
     * 留了个 true 就又被通知）。
     */
    notifyEnabled: true,
    /** 还没被取走的事件缓冲区 `{ seq, events }`。只在内存里，进程重启即清空。 */
    notify: { seq: 0, events: [] },
    /** `createNotifier` 的产物；配置关掉时为 undefined。 */
    notifier: undefined,
    undo,
  }
}

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {unknown} rawConfig - 该行声明的 config。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  // connection 是可选依赖：服务晚到也会触发，永不出现则保持静默。
  // 服务只从 scope 参数上取（inject 新建的 fiber 的 store 里才有它）。
  ctx.inject(['connection'], (scope) => {
    if (scope.get('connection') === undefined) return

    /** 本次运行真正做过的副作用，退出时按这个清单回滚。 */
    const undo = {
      /** 我们 push 进 trustedHosts 的那一项。 */
      trustedHost: undefined,
      /** 7259 路由是不是我们建的（本来就在就留着，不动）。 */
      createdRoute: false,
      /** tailscale 是不是我们拉起来的（本来 Running 就不 down）。 */
      startedTailscale: false,
      /** 启动阶段探测到的可执行文件，退出时直接复用——关停预算里再探一次就超时了。 */
      binary: undefined,
      /** 注册的登录入口路径（fiber 拆除时路由会跟着注销，这里只作记录）。 */
      loginPath: undefined,
      disposed: false,
    }
    const runtime = freshRuntime(undo)
    runtime.notifyEnabled = config.notify

    // 管理端点**即便 enabled=false 也注册**：设置页那一行要能回答「为什么没起来」，
    // 而不是只能看到一个 404。客户端半边是独立声明的，禁用时照样会加载并渲染这一行。
    if (!config.enabled) {
      runtime.phase = 'disabled'
      ctx.logger.info('tailscale-remote: enabled=false，只提供设置页状态，不动作')
      registerAdminRoutes(scope, config, runtime)
      return
    }

    registerAdminRoutes(scope, config, runtime)

    // 认证 provider 必须**早于**任何请求装上：它是「远程页面能不能过 /api 的
    // auth: required」的唯一依据。挂在这里而不是 setup 里，是因为 setup 要等
    // tailscale 起来才走到，而设置页在启动阶段就要能读状态。
    installAuthentication(scope, config, runtime)

    // 状态通知：采集端不依赖 tailscale / webServer，只要插件启用就挂上。
    //
    // 监听器跟着 fiber 走（`scope.effect`），插件卸载就摘掉；采集本身在总开关关掉时
    // 是空转（`record` 第一句就返回），所以挂着的成本只有四个回调指针。
    if (config.notify) {
      const notifier = createNotifier(scope, config, runtime)
      runtime.notifier = notifier
      scope.effect(() => notifier.attach(), 'tailscale-remote: notify listeners')
      ctx.logger.info('tailscale-remote: 状态通知已装配（远程页面开启后才会收到）')
    }

    // 精简模式的装配。
    //
    // 单独一段嵌套 inject：`webServer` / `clientModules` 与 `connection` 的到达顺序没有
    // 保证，只声明 `connection` 时这两个可能还没到。服务迟到也要装上，所以走 inject
    // 而不是在这里一次性读（晚到会被 `ctx.get(..., false)` 静默跳过，精简就永远不生效）。
    //
    // 桌面版拿不到 `webServer`（那条渲染路径在 Electron 里），此时什么都不做 ——
    // 这正是「桌面端一个字节都不动」的落点。
    scope.inject(['webServer', 'clientModules'], (liteScope) => {
      runtime.liteController = createLiteController(liteScope, config, runtime)
      if (runtime.liteController !== undefined) {
        ctx.logger.info('tailscale-remote: 精简模式已装配（只作用于 HTTP 渲染的页面，桌面端不受影响）')
      }
    })

    // 退出清理挂在这里：这是唯一可靠的关停挂点，且 disposer 绝不能 reject。
    scope.effect(() => async () => {
      if (undo.disposed) return
      undo.disposed = true
      if (!config.teardownOnExit) return
      // 关停预算很紧：全部吞掉异常，绝不让 disposer reject（会变成 AggregateError）。
      await Promise.allSettled([teardown(scope, config, undo)])
    }, 'tailscale-remote: teardown')

    // 启动流程异步跑，不阻塞 Loader 装配。
    setup(scope, config, undo, REAL_DEPS, runtime).catch((error) => {
      runtime.phase = 'error'
      runtime.error = String(error?.message ?? error)
      scope.logger.warn(`tailscale-remote: 启动失败：${runtime.error}`)
    })
  })
}

/** 真实依赖；测试通过 `deps` 参数替换它们，生产路径永远用这一份。 */
const REAL_DEPS = {
  run,
  resolveBinary,
  readStatus,
  readServeStatus,
  waitForPort,
  persistState,
  loadState,
  ensureLoginSecret,
  loadOrCreateSecret,
  announce,
  launchGui,
  resolveGui,
}

/** 启动：拉起 tailscale → 建 serve 路由 → 信任该 authority → 打印手机可用的链接。 */
async function setup(scope, config, undo, deps = REAL_DEPS, runtime = freshRuntime(undo)) {
  const logger = scope.logger
  runtime.undo = undo
  runtime.phase = 'starting'
  runtime.error = undefined
  // 两个**持久选择**都记在同一个状态文件里，启动时读回：
  //   - `liteMode`（'lite' | 'full'）：只在 config.lite 允许时认（配置硬关掉时不裁）；
  //   - `notify`：只在 config.notify 允许时认（配置硬关掉时不通知）。
  // 读不到（第一次跑 / 文件坏了）就用默认值：精简 + 通知开着。
  if ((config.lite || config.notify) && typeof deps.loadState === 'function') {
    try {
      const previous = await deps.loadState(scope, config)
      if (config.lite && (previous?.liteMode === 'lite' || previous?.liteMode === 'full')) {
        runtime.liteMode = previous.liteMode
      }
      if (config.notify && typeof previous?.notify === 'boolean') runtime.notifyEnabled = previous.notify
    } catch {
      /* 读不回来就用默认值 */
    }
  }

  const binary = await deps.resolveBinary(scope, config.binaryPath)
  if (binary === undefined) {
    runtime.phase = 'unavailable'
    runtime.error = '找不到 tailscale 可执行文件'
    logger.warn('tailscale-remote: 找不到 tailscale 可执行文件；请安装 Tailscale 或用 config.binaryPath 指定路径')
    return
  }
  // 记下来给退出阶段复用：关停时只有几秒预算，不能再跑一轮 `tailscale version` 探测。
  undo.binary = binary

  let status = await deps.readStatus(binary)
  const wasRunning = status?.BackendState === 'Running'

  // 关键：必须验证 backend 真的 Running，不能只信 `tailscale up` 的退出码
  // （Windows 上客户端被完全退出时，up 会 exit 0 但什么都不做）。
  const running = await ensureRunning(binary, config, deps, logger, undo)
  if (!running) {
    runtime.phase = 'unavailable'
    runtime.error = 'tailscale 没在运行'
    return
  }
  if (!wasRunning) status = await deps.readStatus(binary)

  const dnsName = dnsNameOf(status)
  if (dnsName === undefined) {
    runtime.phase = 'unavailable'
    runtime.error = '读不到 tailnet DNS 名称'
    logger.warn('tailscale-remote: 读不到 tailnet DNS 名称，跳过 Serve 配置')
    return
  }

  // DSH 自己的 Web 端口从服务上读，绝不写死。
  const port = await deps.waitForPort(scope)
  if (port === undefined) {
    runtime.phase = 'unavailable'
    runtime.error = '等不到 DSH Web 端口'
    logger.warn('tailscale-remote: 等不到 DSH Web 端口，跳过 Serve 配置')
    return
  }

  const target = `http://127.0.0.1:${String(port)}`
  const authority = `${dnsName}:${String(config.httpsPort)}`

  if (config.serveOnStart) {
    const serveStatus = await deps.readServeStatus(binary)
    const state = classifyServe(serveStatus, config.httpsPort, target)
    if (state.kind === 'conflict') {
      runtime.phase = 'error'
      runtime.error = `${String(config.httpsPort)} 端口上有冲突的 Serve 配置（${state.reason}）`
      logger.warn(`tailscale-remote: ${String(config.httpsPort)} 端口上有冲突的 Serve 配置（${state.reason}），不覆盖`)
      return
    }
    if (state.kind === 'exact') {
      // 已经有一条精确指向本实例 DSH 端口的路由。它只可能是上一次运行留下的
      // （正常退出会撤掉，所以这种情况基本等于「上次 DSH 是崩溃/强杀结束的」）。
      // 既然目标就是我们自己，就把它**认领下来**，退出时一并撤掉 —— 否则用户的
      // 「关 DSH 就关掉」在崩溃恢复后会永远失效，路由会一直留在那儿。
      logger.info(`tailscale-remote: ${authority} 已在代理 ${target}，接管它（退出时会撤掉）`)
      undo.createdRoute = true
    } else {
      if (state.kind === 'stale') {
        logger.info(`tailscale-remote: 接管陈旧路由 ${state.authority}（原代理 ${state.previousProxy}）`)
      }
      const serve = await deps.run(binary, ['serve', '--bg', `--https=${String(config.httpsPort)}`, target], SETUP_TIMEOUT_MS)
      if (!serve.ok) {
        const detail = (serve.stderr || serve.stdout).trim().slice(0, 300)
        runtime.phase = 'error'
        runtime.error = detail === '' ? '配置 Serve 失败' : detail
        logger.warn(
          `tailscale-remote: 配置 Serve 失败: ${detail}；` +
            '若提示 HTTPS 证书，请先在 Tailscale 管理台为该 tailnet 启用 HTTPS 证书',
        )
        return
      }
      undo.createdRoute = true
    }
  }

  // 关键一步：让 DSH 的 /api fence 接受这个 authority，否则手机上前端能开、RPC 全 403。
  if (config.trustedHosts) {
    const trusted = connectionTrustedHosts(scope)
    if (trusted === undefined) {
      logger.warn('tailscale-remote: 读不到 connection.trustedHosts，远程 RPC 会被 403 拒绝')
    } else if (!trusted.includes(authority)) {
      trusted.push(authority)
      undo.trustedHost = authority
      logger.info(`tailscale-remote: 已把 ${authority} 加入 /api 信任列表`)
    }
  }

  const plainUrl = `https://${authority}/`
  const connection = scope.get('connection')

  // 本插件自己的会话签名密钥（持久，存在 credentials 里）。
  // 拿不到就退化成「不签发 cookie」：远程页面仍可用 DSH 自己的令牌链接打开，
  // 只是存不了书签 —— 比让整条链路炸掉好。
  if (runtime.secret === undefined) {
    try {
      runtime.secret = await deps.loadOrCreateSecret(scope)
    } catch (error) {
      logger.warn(`tailscale-remote: 建会话密钥失败（${String(error?.message ?? error)}），登录链接将退化成一次性令牌`)
    }
  }
  if (runtime.secret === undefined) {
    logger.warn('tailscale-remote: 没有会话密钥，手机书签链接不可用（远程页面仍可用 DSH 令牌链接）')
  } else {
    logger.info(`tailscale-remote: 会话 cookie 有效期 ${String(config.cookieMaxAgeDays)} 天（本插件自己签名）`)
  }

  // 旧 DSH（≤0.2.x）上顺手把 DSH 自己的 cookie 有效期也拉长。
  // 0.3.0 起 `connection.browserAuth` 已不存在，这段只是回落，别当成主路径。
  if (config.cookieMaxAgeDays > 0) {
    const maxAgeMilliseconds = config.cookieMaxAgeDays * 86400000
    const auth = connection?.browserAuth
    if (auth !== undefined && Number.isSafeInteger(Date.now() + maxAgeMilliseconds)) {
      auth.maxAgeMilliseconds = maxAgeMilliseconds
      logger.info(`tailscale-remote: 旧 DSH 的登录 cookie 有效期设为 ${String(config.cookieMaxAgeDays)} 天`)
    }
  }

  let handoffUrl = plainUrl
  try {
    // 旧 DSH 上 authenticatedUrl 会把本进程的启动令牌加到链接上；0.3.0 起它没了。
    handoffUrl = connection?.authenticatedUrl?.(plainUrl) ?? plainUrl
  } catch {
    handoffUrl = plainUrl
  }
  runtime.handoffUrl = handoffUrl

  // 稳定的登录入口：/remote/<持久密钥> → 302 到带令牌的地址。
  // 令牌每次都变、用户没法存书签；这条路径的密钥写在状态文件里，**跨重启不变**，
  // 所以手机上存一次就够了。密钥同时充当访问门槛（不知道密钥的人拿不到会话）。
  let loginUrl = plainUrl
  let loginPath
  if (config.loginRoute) {
    const secret = await deps.ensureLoginSecret(scope, config, deps)
    // 路径在这里**同步**算出来：`scope.inject` 的服务晚到时回调是异步的，
    // 若等回调再算，webServer 迟到就会让状态文件里丢掉 loginUrl。
    loginPath = `/remote/${secret}`
    loginUrl = `https://${authority}${loginPath}`
    undo.loginPath = loginPath
    // 登录入口的跳转目标就是上面这个带令牌的地址；注册在 DSH 自己的 webserver 上
    // （所以不需要第二个端口、也不需要额外的 tailscale serve 路由）。
    // 嵌套 inject：webServer 缺席时只丢登录入口，tailscale / 信任项照常工作。
    scope.inject(['webServer'], (webScope) => {
      runtime.webScope = webScope
      installLoginRoute(runtime, connection, config, authority, secret)
    })
  }

  const loginSecret = loginPath === undefined ? undefined : loginPath.slice('/remote/'.length)
  const snapshot = {
    url: handoffUrl,
    loginUrl,
    loginPath,
    loginSecret,
    plainUrl,
    authority,
    dnsName,
    httpsPort: config.httpsPort,
    target,
    cookieMaxAgeDays: config.cookieMaxAgeDays,
    // 两个持久选择都写进状态文件，下次启动读回来：精简/完整模式 + 状态通知开关。
    // `config.lite === false` 时不写 `liteMode`（硬开关，记它没有意义）。
    liteMode: config.lite ? runtime.liteMode : undefined,
    notify: runtime.notifyEnabled,
    updatedAt: new Date().toISOString(),
    stateFile: config.stateFile,
  }
  await deps.persistState(scope, snapshot)
  runtime.state = snapshot
  runtime.phase = 'ready'
  runtime.error = undefined

  logger.info(`tailscale-remote: 手机可用地址 ${plainUrl}`)
  if (loginUrl !== plainUrl) {
    logger.info(`tailscale-remote: 手机登录入口（存一次书签即可，跨重启不变）${loginUrl}`)
  }
  logger.info(`tailscale-remote: 一次性令牌链接（每次重启都会变）${handoffUrl}`)
  // 也打到 stdout：桌面版的日志面板里能直接看到。
  deps.announce?.(plainUrl, loginUrl, handoffUrl)
}

/** 默认的 announce：写 stdout，桌面版日志面板可见。 */
function announce(plainUrl, loginUrl, handoffUrl) {
  console.log(`dsh tailscale-remote: ${plainUrl}`)
  if (loginUrl !== plainUrl) console.log(`dsh tailscale-remote (手机登录入口): ${loginUrl}`)
  console.log(`dsh tailscale-remote (一次性令牌): ${handoffUrl}`)
}

/**
 * 等 `webServer.port` 就绪。
 * WebServer 在构造函数里就 provide 了服务，但端口要等 `[Service.init]` 的异步 listen
 * 完成才赋值；插件激活时机与它没有顺序保证，所以这里轮询而不是一次性读。
 */
async function waitForPort(scope, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const port = scope.get('webServer')?.port
    if (Number.isInteger(port) && port > 0) return port
    if (Date.now() >= deadline) return undefined
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** 从 connection 服务上取那个可变的 trustedHosts 数组。 */
function connectionTrustedHosts(scope, strict = true) {
  const connection = scope.get('connection', strict)
  const trusted = connection?.trustedHosts
  return Array.isArray(trusted) ? trusted : undefined
}

/** 退出：按 undo 清单回滚。幂等、并发安全、绝不抛。 */
async function teardown(scope, config, undo, deps = REAL_DEPS) {
  const logger = scope.logger
  try {
    if (undo.trustedHost !== undefined) {
      // strict=false：关停时 connection 的 fiber 可能已经不再 active，但仍要清掉那一项。
      const trusted = connectionTrustedHosts(scope, false)
      if (trusted !== undefined) {
        const at = trusted.indexOf(undo.trustedHost)
        if (at !== -1) trusted.splice(at, 1)
      }
      undo.trustedHost = undefined
    }
  } catch {
    /* 上下文可能已经在拆除中 */
  }

  if (!undo.createdRoute && !undo.startedTailscale) return

  const binary = undo.binary ?? (await deps.resolveBinary(scope, config.binaryPath))
  if (binary === undefined) return

  // 两条清理各自独立：Serve 路由没建起来不代表 tailscale 不是我们拉起的。
  if (undo.createdRoute) {
    undo.createdRoute = false
    const off = await deps.run(binary, ['serve', `--https=${String(config.httpsPort)}`, 'off'], TEARDOWN_TIMEOUT_MS)
    if (off.ok) logger.info(`tailscale-remote: 已撤销 ${String(config.httpsPort)} 端口上的 Serve 路由`)
    else logger.warn(`tailscale-remote: 撤销 Serve 路由失败: ${(off.stderr || off.stdout).trim().slice(0, 200)}`)
  }

  if (undo.startedTailscale) {
    undo.startedTailscale = false
    const down = await deps.run(binary, ['down'], TEARDOWN_TIMEOUT_MS)
    if (down.ok) logger.info('tailscale-remote: 已断开 tailscale（本次由 DSH 拉起）')
    else logger.warn(`tailscale-remote: tailscale down 失败: ${(down.stderr || down.stdout).trim().slice(0, 200)}`)
  }
}

/**
 * 纯函数与底层 runner 的测试入口。
 * 生产路径不读这个对象；它只为单元测试而存在（决定"要不要覆盖已有 Serve 配置"的
 * `classifyServe` 是这里风险最高的一段逻辑，必须有牙齿地测）。
 */
export const internals = {
  normalizeConfig,
  classifyServe,
  dnsNameOf,
  resolveDshHome,
  resolveGui,
  run,
  resolveBinary,
  readServeStatus,
  readStatus,
  waitForPort,
  waitForRunning,
  ensureRunning,
  ensureLoginSecret,
  mintSessionCookie,
  mintOwnCookie,
  mintLegacyCookie,
  verifyOwnCookie,
  ownCookieName,
  legacyCookieName,
  readCookie,
  loadOrCreateSecret,
  installAuthentication,
  sessionPeer,
  dropAllSessions,
  sessionCookieHeader,
  statePayload,
  installLoginRoute,
  rotateLoginSecret,
  rotateSessionSecret,
  hostAuthority,
  registerAdminRoutes,
  createLiteController,
  installWebSocketCompression,
  armWebSocketCompression,
  strongerWsDeflateOptions,
  freshRuntime,
  setup,
  teardown,
  REAL_DEPS,
  STATE_PATH,
  ROTATE_PATH,
  LITE_PATH,
  markImmutable,
  AUTH_RECORD_KEY,
  NOTIFY_FEED_PATH,
  NOTIFY_PATH,
  NOTIFY_EVENTS_MAX,
  NOTIFY_EVENT_TTL_MS,
  NOTIFY_DEDUPE_MS,
  classifyTurnEnd,
  describeApproval,
  describeQuestion,
  errorText,
  clipText,
  createNotifier,
  notifyPayload,
}
