// 只读 RPC 的条件缓存 + 值级差分（「和出站做差一起处理」的 HTTP 半边）。
//
// 背景（本机真宿主实测）：
//   - `session/list`：273 KB 原文 / 37 KB gzip，每次连接建立/重连，DSH 客户端都会重新拉一次
//     （ClientSessions.handleConnected → refreshList）。291 个会话的列表，几乎全是上次已经拿过的。
//   - `models/catalog`：8 KB（17 个 provider 的模型清单），打开模型选择器/设置页都要。
//   - `session/projections`、`credentials/describe`、`account/getState|getProfile|getBalance` 等
//     每次重连/切页都会重新请求，大多数时候结果完全没变。
//   - 这些接口全都是 HTTP POST JSON（`{type:'client-request', rpcId, method, payload:{args}}`），
//     之前它们只走 DSH 自己的 gzip 压缩；GM 的 brotli 也没有覆盖到 POST。
//
// 做法（只对宿主侧 Web 响应做变换，DSH 的取数逻辑一行不动）：
//   1. 宿主仍然**每次真的执行**这个 RPC（所以只要账号、会话、模型有任何变化，结果立刻是新的）；
//   2. 宿主对 `result` 做规范化哈希（tag）；客户端下次请求时带 `x-tsr-base: <上次的 tag>`；
//   3. 若新的 tag == base → 回一个 ~70 字节的 `{type:'tsr-rpc', unchanged:true, tag}`；
//   4. 否则若宿主最近还保留着 base tag 对应的结果 → 回 `diffValue(base, next)` 的值级补丁
//      （例如 session/list 里只有几个会话的 updatedAt/running 变了，其余 280+ 条不重发）；
//   5. 否则（首次 / 清缓存 / 宿主重启）→ 原样回完整响应（只加 `x-tsr-tag` 响应头），并可按 br 压缩。
//   客户端（内联脚本，包 `__DSH_TRANSPORT__.fetch`）收到 tsr-rpc 帧后用本地 base + 补丁还原，
//   校验规范化哈希；任何不符 → 丢掉 base 重发一次（服务端会回全量）。最终交给 DSH
//   `connection.rpc.call` 的仍是标准的 `{type:'server-response', rpcId, result}`。
//
// 安全边界：
//   - **只对白名单里的纯读端点 + `result.ok === true`** 生效；写操作（prompt/rename/settings 修改等）
//     永远不缓存、不改写。
//   - 每次请求宿主都重新执行；缓存只影响「响应怎么编码」，不影响「结果是什么」。
//   - 客户端校验 tag；不匹配就回退全量，绝不把不一致的补丁交给 DSH。
//   - 缓存全部在内存（LRU，进程退出即空），不写盘、不跨重启；不同 peer 的结果各按内容 tag 存，
//     有人拿到别人的 tag 也只会拼出 hash 不符 → 自动回退全量，不会串数据。

import { createHash } from 'node:crypto'
import { canonicalJson, diffValue } from './delta.js'
import { acceptsBrotli, brotliText } from './delivery.js'

/** brotli 的门槛：小于它就不值得自己压（交给 DSH 的 gzip 链即可）。 */
const RPC_BROTLI_MIN_BYTES = 1024

function normalizeHead(args) {
  let statusMessage
  const headers = {}
  for (const arg of args) {
    if (typeof arg === 'string') statusMessage = arg
    else if (Array.isArray(arg)) {
      for (let i = 0; i + 1 < arg.length; i += 2) headers[String(arg[i]).toLowerCase()] = arg[i + 1]
    } else if (arg !== null && typeof arg === 'object') {
      for (const [key, value] of Object.entries(arg)) if (value !== undefined) headers[key.toLowerCase()] = value
    }
  }
  return { statusMessage, headers }
}

function chunkToBuffer(chunk, encoding) {
  if (chunk === undefined || chunk === null) return undefined
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
  return Buffer.from(chunk)
}

/**
 * 给一条 POST 只读 RPC 响应装上「条件缓存 + 值级差分」包装。
 * 必须在响应头写出之前（`webserver/request` waterfall 里、`await next()` 之前）调用。
 * 只有 200、文本/JSON 类型且尚未编码的响应才会被缓冲改写；其余立即恢复直通。
 * @param request - IncomingMessage（读 x-tsr-base 与 accept-encoding）。
 * @param response - ServerResponse。
 * @param options - `{ pathname, store }`；store 由 createRpcStore() 创建。
 * @returns 是否已装包装。
 */
export function installRpcResponse(request, response, options = {}) {
  if (request === null || typeof request !== 'object' || response === null || typeof response !== 'object') return false
  if (request.method !== 'POST') return false
  if (!isRpcCachePath(options.pathname)) return false
  if (typeof response.writeHead !== 'function' || typeof response.write !== 'function' || typeof response.end !== 'function') return false
  const innerWriteHead = response.writeHead
  const innerWrite = response.write
  const innerEnd = response.end
  const innerFlush = typeof response.flushHeaders === 'function' ? response.flushHeaders : undefined
  const store = options.store
  const BROTLI_MIN = RPC_BROTLI_MIN_BYTES
  let mode = 'pending'
  let head = null
  let statusCode = 0
  let chunks = []
  let size = 0

  const restore = () => {
    response.writeHead = innerWriteHead
    response.write = innerWrite
    response.end = innerEnd
    if (innerFlush !== undefined) response.flushHeaders = innerFlush
  }
  const drop = () => {
    chunks = []
    size = 0
  }
  if (typeof response.once === 'function') response.once('close', drop)

  response.writeHead = function writeHeadRpc(code, ...rest) {
    if (mode !== 'pending') return innerWriteHead.apply(response, [code, ...rest])
    const parsed = normalizeHead(rest)
    const contentType = parsed.headers['content-type']
    const alreadyEncoded = parsed.headers['content-encoding'] !== undefined
    const eligible = code === 200 && !alreadyEncoded && parsed.headers['content-range'] === undefined && typeof contentType === 'string' && /^application\/json(?:\s*;|$)/i.test(contentType.trim())
    if (!eligible) {
      mode = 'passthrough'
      restore()
      return innerWriteHead.apply(response, [code, ...rest])
    }
    mode = 'buffering'
    statusCode = code
    head = parsed
    response.flushHeaders = () => {}
    return response
  }

  response.write = function writeRpc(chunk, encoding, callback) {
    if (mode !== 'buffering') {
      if (mode === 'pending') restore()
      return innerWrite.apply(response, arguments)
    }
    if (response.headersSent || response.destroyed || response.writableEnded) {
      mode = 'passthrough'
      restore()
      return innerWrite.apply(response, arguments)
    }
    const buffer = chunkToBuffer(chunk, encoding)
    if (buffer !== undefined && buffer.length > 0) {
      chunks.push(buffer)
      size += buffer.length
    }
    const cb = typeof encoding === 'function' ? encoding : callback
    if (typeof cb === 'function') process.nextTick(cb)
    return true
  }

  response.end = function endRpc(chunk, encoding, callback) {
    if (mode !== 'buffering') {
      if (mode === 'pending') restore()
      return innerEnd.apply(response, arguments)
    }
    if (response.headersSent || response.destroyed || response.writableEnded) {
      mode = 'passthrough'
      restore()
      return innerEnd.apply(response, arguments)
    }
    const buffer = chunkToBuffer(chunk, encoding)
    if (buffer !== undefined && buffer.length > 0) {
      chunks.push(buffer)
      size += buffer.length
    }
    const cb = typeof encoding === 'function' ? encoding : callback
    finalize(cb)
    return response
  }

  function finalize(callback) {
    const raw = Buffer.concat(chunks, size)
    chunks = []
    const originalText = raw.toString('utf8')
    let out = { body: originalText, rewritten: false, tag: undefined }
    try {
      out = rewriteRpcResponse({
        pathname: options.pathname,
        baseTag: request.headers?.[RPC_BASE_HEADER],
        responseBodyText: originalText,
        store,
      })
    } catch {
      out = { body: originalText, rewritten: false, tag: undefined }
    }
    const headers = { ...head.headers }
    delete headers['content-length']
    if (out.tag !== undefined) headers[RPC_TAG_HEADER] = out.tag
    const outBuf = Buffer.from(out.body, 'utf8')
    const acceptEncoding = request.headers?.['accept-encoding']
    try {
      if (outBuf.length >= BROTLI_MIN && acceptsBrotli(acceptEncoding)) {
        const compressed = brotliText(outBuf)
        headers['content-encoding'] = 'br'
        headers['content-length'] = String(compressed.length)
        headers.vary = 'Accept-Encoding'
        restore()
        innerWriteHead.call(response, statusCode, headers)
        innerWrite.call(response, compressed)
        innerEnd.call(response, callback)
        return
      }
      headers['content-length'] = String(outBuf.length)
      restore()
      innerWriteHead.call(response, statusCode, headers)
      innerWrite.call(response, outBuf)
      innerEnd.call(response, callback)
    } catch {
      // 压缩失败等意外：原样把原始正文交回去（绝不把响应弄坏）。
      try {
        restore()
      } catch {}
      if (!response.headersSent) {
        const fallbackHeaders = { ...head.headers }
        delete fallbackHeaders['content-encoding']
        delete fallbackHeaders['content-length']
        innerWriteHead.call(response, statusCode, fallbackHeaders)
        innerWrite.call(response, raw)
        innerEnd.call(response, callback)
      }
    }
  }

  return true
}

/** 只读、可安全条件缓存的 RPC 端点（pathname 精确匹配）。
 * 只收「同样的请求参数 + 同样的宿主状态 → 同样的结果」的查询型 RPC。
 *   - `session/list` / `session/projections`：列表与会话投影（重连时 DSH 必拉，273 KB / 3 KB）。
 *   - `models/catalog`：模型目录（打开模型选择器/设置页拉，8 KB）。
 *   - `account/getState|getProfile|getBalance`：账号视图、资料、余额（账号面板刷新时拉，~250 B）。
 *   - `credentials/describe`：凭据槽位状态（只返回是否已设置，不含秘密）。
 * 刻意不收：`settings/describe`（含每次生成的 schema uid，结果不稳定，缓存只会白占内存）、
 * `skills/list`（带宿主绝对路径，体积小）、`credentials/set|unset` 等写操作、任何流/事件端点。 */
export const RPC_CACHE_ENDPOINTS = [
  '/api/session/list',
  '/api/session/projections',
  '/api/models/catalog',
  '/api/account/getState',
  '/api/account/getProfile',
  '/api/account/getBalance',
  '/api/credentials/describe',
]

/** 请求头：客户端带上它本地那份结果的 tag；响应头：本次结果的 tag。 */
export const RPC_BASE_HEADER = 'x-tsr-base'
export const RPC_TAG_HEADER = 'x-tsr-tag'
/** 自定义帧类型（只在响应体里出现，用于我们的 fetch 包装识别）。 */
export const RPC_FRAME_TYPE = 'tsr-rpc'
export const RPC_FRAME_VERSION = 1
/** 协议版本：存储命名用。 */
export const RPC_STORE_VERSION = 1

const RPC_TAG_RE = /^[0-9a-f]{24}$/
const DEFAULT_RPC_STORE_BYTES = 24 * 1024 * 1024

/** 端点是否是白名单里的纯读 RPC（接收 pathname 如 `/api/session/list`）。 */
export function isRpcCachePath(pathname) {
  return RPC_CACHE_ENDPOINTS.includes(pathname)
}

/** 结果的规范化哈希（sha256 前 24 个 hex；与两端 canonicalJson 同口径）。 */
export function rpcTagOf(result) {
  return createHash('sha256').update(canonicalJson(result)).digest('hex').slice(0, 24)
}

/** 客户端/宿主共用的 tag 格式检查。 */
export function isRpcTag(value) {
  return typeof value === 'string' && RPC_TAG_RE.test(value)
}

/**
 * 宿主侧内存 LRU：tag → 结果 JSON 文本。
 * 只在需要给「客户端手里已有的那份」算补丁时用到；重启即空 → 第一次自然是全量。
 * @param options - `{ maxBytes }`。
 */
export function createRpcStore(options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_RPC_STORE_BYTES
  const store = new Map()
  let bytes = 0
  const stats = { full: 0, unchanged: 0, patch: 0, bytesIn: 0, bytesOut: 0 }
  return {
    get(tag) {
      const entry = store.get(tag)
      if (entry === undefined) return undefined
      // LRU：取用即刷新。
      store.delete(tag)
      store.set(tag, entry)
      return entry.json
    },
    remember(tag, resultJson) {
      const size = Buffer.byteLength(resultJson, 'utf8')
      const old = store.get(tag)
      if (old !== undefined) {
        bytes -= old.bytes
        store.delete(tag)
      }
      store.set(tag, { json: resultJson, bytes: size })
      bytes += size
      for (const [key, entry] of store) {
        if (bytes <= maxBytes) break
        if (key === tag) continue
        store.delete(key)
        bytes -= entry.bytes
      }
    },
    stats,
    size: () => store.size,
    bytes: () => bytes,
  }
}

/**
 * 宿主侧改写一条成功的只读 RPC 响应。
 *
 * @param options - `{ pathname, requestBodyText, baseTag, responseBodyText, store }`。
 *   `responseBodyText` 是 DSH 原本要发出的标准信封 `{type:'server-response', rpcId, result}`。
 * @returns `{ body, tag?, rewritten }`：`body` 是要发出的正文（字符串）；`rewritten` 表示被换成了
 *   `tsr-rpc` 帧或附带了 tag。非白名单 / 非成功 / 解析失败一律原样返回 `{body: responseBodyText, rewritten:false}`。
 */
export function rewriteRpcResponse({ pathname, requestBodyText, baseTag, responseBodyText, store }) {
  const original = { body: responseBodyText, rewritten: false }
  if (!isRpcCachePath(pathname) || store === undefined) return original
  let envelope
  try {
    envelope = JSON.parse(responseBodyText)
    // 如果调用方提供了请求体，就确认它确实是针对同一个方法的合法 client-request（不合法就不碰）。
    if (requestBodyText !== undefined) {
      const request = JSON.parse(requestBodyText)
      if (request === null || typeof request !== 'object' || request.type !== 'client-request' || typeof request.method !== 'string' || '/api/' + request.method !== pathname) return original
    }
  } catch {
    return original
  }
  if (envelope === null || typeof envelope !== 'object' || envelope.type !== 'server-response') return original
  const result = envelope.result
  if (result === null || typeof result !== 'object' || result.ok !== true) return original
  const tag = rpcTagOf(result)
  const resultJson = JSON.stringify(result)
  const want = isRpcTag(baseTag) ? baseTag : undefined
  try {
    if (want !== undefined && want === tag) {
      // 结果和客户端手里那份完全一样：零结果字节，只回一个确认。
      store.stats.unchanged += 1
      const tiny = JSON.stringify({ type: RPC_FRAME_TYPE, v: RPC_FRAME_VERSION, tag, unchanged: true })
      store.stats.bytesOut += tiny.length
      store.stats.bytesIn += resultJson.length
      return { body: tiny, tag, rewritten: true }
    }
    if (want !== undefined) {
      const baseJson = store.get(want)
      if (baseJson !== undefined) {
        try {
          const baseResult = JSON.parse(baseJson)
          const patch = diffValue(baseResult, result)
          if (patch !== undefined) {
            const framed = JSON.stringify({ type: RPC_FRAME_TYPE, v: RPC_FRAME_VERSION, tag, patch })
            if (framed.length < resultJson.length) {
              store.remember(tag, resultJson)
              store.stats.patch += 1
              store.stats.bytesOut += framed.length
              store.stats.bytesIn += resultJson.length
              return { body: framed, tag, rewritten: true }
            }
          }
        } catch {
          /* base 损坏 → 回全量 */
        }
      }
    }
    store.remember(tag, resultJson)
    store.stats.full += 1
    store.stats.bytesOut += resultJson.length
    store.stats.bytesIn += resultJson.length
    return { body: responseBodyText, tag, rewritten: true }
  } catch {
    return original
  }
}

// —— 下面这块会被 toString() 内联进 index 的客户端脚本 ——————————————————————————————
// 与上面的 canonicalJson / applyValuePatch / hash 必须同口径。只依赖 C 与全局 fetch/crypto/caches/localStorage。

/** 客户端配置对象（给内联用）。 */
export function rpcClientConfig() {
  return {
    version: RPC_FRAME_VERSION,
    frameType: RPC_FRAME_TYPE,
    baseHeader: RPC_BASE_HEADER,
    tagHeader: RPC_TAG_HEADER,
    endpoints: RPC_CACHE_ENDPOINTS,
    keyPrefix: '/api/',
    store: `dsh-tailscale-remote-rpc-v${String(RPC_STORE_VERSION)}`,
    indexKey: `dsh-tailscale-remote.rpc.v${String(RPC_STORE_VERSION)}.index`,
    origin: 'https://rpc.dsh.invalid/',
    maxEntries: 16,
    hashHexChars: 24,
    fetchMarker: '__DSH_TAILSCALE_REMOTE_RPC_FETCH__',
  }
}

/**
 * 客户端 fetch 包装的实现（会被 toString 内联）。
 * @param g - globalThis。
 * @param C - rpcClientConfig()。
 */
export function rpcClientMain(g, C) {
  const enc = new TextEncoder()
  const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  const canonical = (value) => {
    if (value === null) return 'null'
    const kind = typeof value
    if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    if (kind === 'string') return JSON.stringify(value)
    if (kind === 'boolean') return value ? 'true' : 'false'
    if (kind !== 'object') return 'null'
    if (Array.isArray(value)) {
      const items = []
      for (const item of value) items.push(item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonical(item))
      return '[' + items.join(',') + ']'
    }
    const parts = []
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      parts.push(JSON.stringify(key) + ':' + canonical(item))
    }
    return '{' + parts.join(',') + '}'
  }
  const hashString = async (text) => {
    const buf = await g.crypto.subtle.digest('SHA-256', enc.encode(text))
    const bytes = new Uint8Array(buf)
    let hex = ''
    for (let i = 0; i < C.hashHexChars / 2; i++) hex += bytes[i].toString(16).padStart(2, '0')
    return hex
  }
  const hashValue = async (value) => hashString(canonical(value))
  const applyValue = (base, patch) => {
    if (patch === undefined) return base
    if (patch === null || typeof patch !== 'object' || typeof patch.t !== 'string') return base
    if (patch.t === 'v') return patch.v
    if (patch.t === 'o') {
      const out = Object.assign({}, isRecord(base) ? base : {})
      if (Array.isArray(patch.d)) for (const key of patch.d) delete out[key]
      if (isRecord(patch.s)) for (const key of Object.keys(patch.s)) out[key] = applyValue(out[key], patch.s[key])
      return out
    }
    if (patch.t === 'a') {
      const list = Array.isArray(base) ? base : []
      return list.slice(0, patch.from).concat(Array.isArray(patch.add) ? patch.add : [], list.slice(patch.to))
    }
    return base
  }
  // —— 持久层：内存 Map（快）+ Cache Storage（刷新后仍在）+ localStorage 索引（tag） ——
  const memory = new Map() // key -> { tag, result }
  const readIndex = () => {
    try {
      const ls = g.localStorage
      if (ls !== undefined && ls !== null) {
        const raw = ls.getItem(C.indexKey)
        if (raw !== null && raw !== undefined) {
          const parsed = JSON.parse(raw)
          if (isRecord(parsed) && parsed.v === 1 && isRecord(parsed.entries)) {
            const entries = {}
            for (const k of Object.keys(parsed.entries)) {
              const v = parsed.entries[k]
              if (isRecord(v) && typeof v.t === 'string' && /^[0-9a-f]{24}$/.test(v.tag)) entries[k] = { tag: v.tag, t: typeof v.t === 'number' && Number.isFinite(v.t) ? v.t : 0 }
            }
            return { v: 1, entries }
          }
        }
      }
    } catch (_e) {}
    return { v: 1, entries: {} }
  }
  const index = readIndex()
  let persistFailed = false
  const saveIndex = () => {
    try {
      const ls = g.localStorage
      if (ls !== undefined && ls !== null && !persistFailed) ls.setItem(C.indexKey, JSON.stringify(index))
    } catch (_e) {}
  }
  let opening = null
  const store = () => (opening !== null ? opening : (opening = g.caches.open(C.store)))
  const urlOf = (key) => C.origin + encodeURIComponent(key)
  const persist = async (key, entry) => {
    if (persistFailed) return
    try {
      const cache = await store()
      await cache.put(urlOf(key), new Response(JSON.stringify(entry), { headers: { 'content-type': 'application/json' } }))
      index.entries[key] = { tag: entry.tag, t: Date.now() }
      const keys = Object.keys(index.entries)
      if (keys.length > C.maxEntries) {
        keys.sort((a, b) => (index.entries[a].t || 0) - (index.entries[b].t || 0))
        for (const old of keys.slice(0, keys.length - C.maxEntries)) {
          if (old === key) continue
          delete index.entries[old]
          try { await cache.delete(urlOf(old)) } catch (_e) {}
        }
      }
      saveIndex()
    } catch (_e) {
      // 配额满/隐私模式：只留内存这份，不影响本次页面使用。
      persistFailed = true
    }
  }
  const loadPersisted = async (key) => {
    const meta = index.entries[key]
    if (meta === undefined) return undefined
    try {
      const cache = await store()
      const hit = await cache.match(urlOf(key))
      if (hit === undefined) return undefined
      const entry = JSON.parse(await hit.text())
      if (!isRecord(entry) || entry.tag !== meta.tag || !isRecord(entry.result)) return undefined
      const memoryEntry = { tag: entry.tag, result: entry.result }
      memory.set(key, memoryEntry)
      return memoryEntry
    } catch (_e) {
      return undefined
    }
  }
  const remember = async (key, entry) => {
    memory.set(key, entry)
    await persist(key, entry)
  }

  // 拿到「原生」fetch：如果包装脚本被重复执行，不能在我们的包装上再包一层（否则死循环）。
  // 原生 fetch 存在 g[C.rawFetchKey] 下，我们的 rpcFetch 自己也用这个引用发请求。
  const existing = g[C.fetchMarker]
  if (existing !== undefined) return existing
  if (typeof g.fetch !== 'function' || typeof g.Response !== 'function' || typeof g.Headers !== 'function' || typeof g.URL !== 'function') return undefined
  if (typeof g.crypto === 'undefined' || g.crypto === null || !g.crypto.subtle || typeof g.crypto.subtle.digest !== 'function') return undefined
  if (typeof g.caches === 'undefined' || g.caches === null || typeof g.caches.open !== 'function') return undefined
  const rawFetch = g.fetch.bind(g)
  const baseFetch = rawFetch
  const jsonHeaders = (extra) => Object.assign({ 'content-type': 'application/json' }, extra)
  // 重建 Response 时把已经解压过的编码相关头去掉（body 是明文文本）。
  const rebuild = (text, response) => {
    const headers = new g.Headers()
    for (const [name, value] of response.headers) {
      const lower = name.toLowerCase()
      if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding') continue
      headers.set(name, value)
    }
    return new g.Response(text, { status: response.status, statusText: response.statusText, headers })
  }
  const eligibleRequest = (input, init) => {
    try {
      if (init === undefined || init === null || init.method !== 'POST' || typeof init.body !== 'string') return undefined
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
      if (typeof url !== 'string') return undefined
      const pathname = new URL(url, 'https://rpc.dsh.invalid/').pathname
      if (!C.endpoints.includes(pathname)) return undefined
      if (typeof init.body !== 'string') return undefined
      const message = JSON.parse(init.body)
      if (!isRecord(message) || message.type !== 'client-request' || typeof message.rpcId !== 'string') return undefined
      if (typeof message.method !== 'string' || C.keyPrefix + message.method !== pathname) return undefined
      if (!isRecord(message.payload)) return undefined
      return { pathname, message, args: message.payload.args === undefined ? null : message.payload.args }
    } catch (_e) {
      return undefined
    }
  }
  /** 发请求；omitBase=true 时不带 base 头（全量重取）。 */
  const send = async (input, init, info, baseTag) => {
    const headers = new g.Headers(init.headers || {})
    if (baseTag !== undefined) headers.set(C.baseHeader, baseTag)
    else headers.delete(C.baseHeader)
    return baseFetch(input, Object.assign({}, init, { headers }))
  }
  const storeFullResponse = async (key, tag, jsonResult) => {
    if (typeof tag !== 'string' || !/^[0-9a-f]{24}$/.test(tag) || !isRecord(jsonResult)) return
    if (jsonResult.ok !== true) return
    // 自己再算一遍（不盲信响应头里的 tag）；不一致就不缓存。
    try {
      const mine = await hashValue(jsonResult)
      if (mine === tag) await remember(key, { tag, result: jsonResult })
    } catch (_e) {}
  }
  const rpcFetch = async (input, init) => {
    const info = eligibleRequest(input, init)
    if (info === undefined) return baseFetch(input, init)
    const key = info.pathname + '\n' + canonical(info.args)
    let base = memory.get(key)
    if (base === undefined) base = await loadPersisted(key)
    let response = await send(input, init, info, base === undefined ? undefined : base.tag)
    if (!response.ok) return response
    const contentType = response.headers.get('content-type') || ''
    if (!/json/i.test(contentType) && !response.headers.has(C.tagHeader)) return response
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (_e) {
      return rebuild(text, response)
    }
    if (isRecord(parsed) && parsed.type === C.frameType) {
      // 需要本地 base 还原；没有/不符 → 丢掉 base 重新全量取一次。
      const fallback = async () => {
        const retry = await send(input, init, info, undefined)
        if (!retry.ok) return retry
        const retryText = await retry.text()
        let retryJson
        try {
          retryJson = JSON.parse(retryText)
        } catch (_e) {
          return rebuild(retryText, retry)
        }
        if (isRecord(retryJson) && retryJson.type === 'server-response' && retryJson.rpcId === info.message.rpcId) {
          await storeFullResponse(key, retry.headers.get(C.tagHeader), retryJson.result)
        }
        return rebuild(retryText, retry)
      }
      if (base === undefined || typeof parsed.tag !== 'string' || !/^[0-9a-f]{24}$/.test(parsed.tag)) return fallback()
      let result
      try {
        if (parsed.unchanged === true) {
          if (parsed.tag !== base.tag) return fallback()
          result = base.result
        } else {
          result = applyValue(base.result, parsed.patch)
        }
      } catch (_e) {
        return fallback()
      }
      // 还原结果必须与 tag 的规范化哈希一致，否则绝不交付。
      let mine
      try {
        mine = await hashValue(result)
      } catch (_e) {
        return fallback()
      }
      if (mine !== parsed.tag) return fallback()
      await remember(key, { tag: parsed.tag, result })
      const envelope = JSON.stringify({ type: 'server-response', rpcId: info.message.rpcId, result })
      return new g.Response(envelope, { status: 200, headers: jsonHeaders({ [C.tagHeader]: parsed.tag }) })
    }
    if (isRecord(parsed) && parsed.type === 'server-response' && parsed.rpcId === info.message.rpcId) {
      const tag = response.headers.get(C.tagHeader)
      if (typeof tag === 'string') await storeFullResponse(key, tag, parsed.result)
      // 原响应体已经被读过：用读到的文本重建一个 Response 交给 DSH（去掉已解压的编码头）。
      return rebuild(text, response)
    }
    return rebuild(text, response)
  }
  // 装上：既包全局 fetch（大多数直接调用），也导出给 delta 客户端挂到 transport.fetch 上。
  try {
    g.fetch = rpcFetch
  } catch (_e) {}
  g[C.fetchMarker] = rpcFetch
  return rpcFetch
}

/** 生成内联进 index 的 fetch 包装源码。 */
export function rpcClientSource() {
  return `(function(g){var C=${JSON.stringify(rpcClientConfig())};try{var impl=(${rpcClientMain.toString()})(g,C);if(typeof impl==='function')g.__DSH_TAILSCALE_REMOTE_RPC_FETCH__=impl}catch(e){}})(globalThis)`
}

/** 把 RPC 客户端脚本插到第一个 module script 之前（必须先于 delta 脚本执行）。 */
export function injectRpcClient(html, source) {
  if (typeof html !== 'string' || typeof source !== 'string' || source === '') return { html, changed: false }
  const tag = `<script data-dsh-tailscale-remote-rpc>${source.replaceAll('</script', '<\\/script')}</script>`
  const moduleAt = html.search(/<script[^>]*type="module"/i)
  if (moduleAt >= 0) return { html: `${html.slice(0, moduleAt)}${tag}${html.slice(moduleAt)}`, changed: true }
  const headEnd = html.search(/<\/head>/i)
  if (headEnd < 0) return { html, changed: false }
  return { html: `${html.slice(0, headEnd)}${tag}${html.slice(headEnd)}`, changed: true }
}
