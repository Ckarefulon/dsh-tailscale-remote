// 远端投递层的通用优化（只作用于**发往远端**的 HTTP 响应，本地/桌面端一个字节都不经过这里）：
//
//   1. index.html 是每次请求现渲染的（精简/完整、通知开关、插件图都会改变它），不能长缓存；
//      但内容没变时可以让浏览器带 `If-None-Match` 来问一声，回 304 空正文（0 字节）。
//      为此在响应发出前缓冲正文、按内容算强 ETag，并附 `Cache-Control: no-cache`（每次必须重验）。
//   2. DSH webserver 的 compression 只有 gzip level 1；这里对文本类响应（外壳 JS/CSS、
//      bootstrap 合并脚本、JSON RPC 响应等）改用 brotli q5（按正文哈希缓存结果）。
//      客户端不支持 br 时原样交回 DSH 自己的压缩链，不做任何改动。
//
// 安全边界：
//   - 只处理 200 且正文是白名单文本类型、尚未带 Content-Encoding 的响应；
//     流式响应（text/event-stream）、图片/字体/二进制、304/404 等一律直接放行。
//   - 内容变了 ETag 就变（按实际发出的字节算），不存在「缓存住旧页面」的可能。
//   - 任何一步异常都恢复原始响应对象并放行：优化失败最多慢一点，绝不能把响应弄坏。

import { createHash } from 'node:crypto'
import { brotliCompressSync, constants } from 'node:zlib'

/** 正文小于这个字节数就不值得自己压（压缩头开销可能比省下的还多）。 */
export const DELIVERY_BROTLI_MIN_BYTES = 1024

/**
 * 可以走「条件请求（ETag/304）」的只读 RPC 端点（POST + JSON envelope）。
 *
 * 只列**纯读**方法：它们的结果只取决于请求参数与宿主当前状态，重放没有副作用。
 * 不能把写操作（prompt / cancel / 设置修改）放进来 —— 304 会让调用方以为没执行。
 * 服务端只把 `result.ok === true` 的响应标上 ETag，并只对 `result` 本身算哈希
 * （envelope 里的 `rpcId` 每次调用都不同，不能参与哈希）。
 */
export const RPC_CONDITIONAL_PATHS = ['/api/session/list', '/api/session/projections']

/** 可以被 brotli 的文本类 Content-Type（text/event-stream 刻意不在内）。 */
const COMPRESSIBLE_TYPE = /^(?:text\/(?:javascript|css|html|plain|xml)|application\/(?:json|javascript|manifest\+json|xml)|image\/svg\+xml)(?:\s*;|$)/i

/** 压缩结果缓存上限（按正文 sha1 索引）。 */
const COMPRESS_CACHE_MAX = 32

/** 这个 Content-Type 是否属于可安全整体缓冲并压缩的文本。 */
export function isCompressibleType(contentType) {
  return typeof contentType === 'string' && COMPRESSIBLE_TYPE.test(contentType.trim())
}

/** 这个 pathname 是不是 index 页面（DSH 在 dist 根与 index.html 两处都渲染它）。 */
export function isIndexPath(pathname) {
  return pathname === '/' || pathname === '/index.html'
}

/** 按实际发出的正文字节算强 ETag（base64url 的 sha1，与 DSH 自己的弱 ETag 不同）。 */
export function strongEtag(bytes) {
  return `"${createHash('sha1').update(bytes).digest('base64url')}"`
}

/**
 * `If-None-Match` 是否命中给定 ETag。支持逗号列表、`*`、弱前缀 `W/`（按 RFC 9110 的弱比较：
 * 我们的 ETag 是强的，但中间层/客户端可能回传弱化形式）。
 */
export function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || ifNoneMatch === '' || typeof etag !== 'string' || etag === '') return false
  const bare = (token) => token.trim().replace(/^W\//i, '')
  const target = bare(etag)
  for (const part of ifNoneMatch.split(',')) {
    const token = part.trim()
    if (token === '*') return true
    if (bare(token) === target) return true
  }
  return false
}

/** 客户端是否接受 brotli（正确处理 `br;q=0` 与 `*`）。 */
export function acceptsBrotli(header) {
  if (typeof header !== 'string' || header === '') return false
  let wildcard
  for (const part of header.split(',')) {
    const pieces = part.trim().toLowerCase().split(';')
    const name = pieces[0].trim()
    if (name !== 'br' && name !== '*') continue
    let q = 1
    for (const piece of pieces.slice(1)) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(piece)
      if (match !== null) q = Number(match[1])
    }
    if (name === 'br') return q > 0
    wildcard = q > 0
  }
  return wildcard === true
}

/** 用与固件/精简合并同口径的 brotli q5 压一段文本。 */
export function brotliText(body) {
  return brotliCompressSync(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 5,
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    },
  })
}

/** 把 writeHead 的重载参数（状态码、可选状态文本、headers 对象或原始键值数组）归一成小写键对象。 */
function normalizeHead(args) {
  let statusMessage
  const headers = {}
  for (const arg of args) {
    if (typeof arg === 'string') {
      statusMessage = arg
    } else if (Array.isArray(arg)) {
      for (let i = 0; i + 1 < arg.length; i += 2) headers[String(arg[i]).toLowerCase()] = arg[i + 1]
    } else if (arg !== null && typeof arg === 'object') {
      for (const [key, value] of Object.entries(arg)) {
        if (value !== undefined) headers[key.toLowerCase()] = value
      }
    }
  }
  return { statusMessage, headers }
}

/** 把一个 write/end 的 chunk 归一成 Buffer（字符串按给定编码，缺省 utf8）。 */
function chunkToBuffer(chunk, encoding) {
  if (chunk === undefined || chunk === null) return undefined
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
  return Buffer.from(chunk)
}

/**
 * 给一个远端响应装上「可缓冲优化」的包装。
 *
 * 必须在响应头真正写出**之前**调用（即 `webserver/request` waterfall 里、`await next()` 之前）。
 * 是否真的缓冲要等 `writeHead` 时看状态码与 Content-Type 才能定；不符合条件就立即恢复原始
 * 方法并原样转发，后续写正文完全走 DSH 原来的路径。
 *
 * @param request - node:http IncomingMessage（只读 headers）。
 * @param response - node:http ServerResponse。
 * @param options - `{ index, compressCache }`：index 为真时走 ETag/304 逻辑；compressCache 是跨请求共享的压缩缓存 Map。
 * @returns 是否装了包装（只读路径判断失败时返回 false，响应不受影响）。
 */
export function optimizeRemoteResponse(request, response, options = {}) {
  if (request === null || typeof request !== 'object' || response === null || typeof response !== 'object') return false
  // 只处理 GET：HEAD 的响应本来就没有正文，缓冲后只能算出「空正文」的 ETag / 编码，反而与 GET 不一致。
  if (request.method !== 'GET') return false
  if (typeof response.writeHead !== 'function' || typeof response.write !== 'function' || typeof response.end !== 'function') return false
  const innerWriteHead = response.writeHead
  const innerWrite = response.write
  const innerEnd = response.end
  const innerFlush = typeof response.flushHeaders === 'function' ? response.flushHeaders : undefined
  const isIndex = options.index === true
  const compressCache = options.compressCache instanceof Map ? options.compressCache : new Map()

  let mode = 'pending' // pending | buffering | passthrough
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

  // 客户端中途断开时别把已经缓冲的字节一直攥着（close 在正常结束之后也会触发，清空无害）。
  const drop = () => {
    chunks = []
    size = 0
  }
  if (typeof response.once === 'function') response.once('close', drop)

  const forwardHead = (args) => innerWriteHead.apply(response, args)

  response.writeHead = function writeHeadBuffered(code, ...rest) {
    if (mode !== 'pending') return forwardHead([code, ...rest])
    const parsed = normalizeHead(rest)
    const contentType = parsed.headers['content-type']
    const alreadyEncoded = parsed.headers['content-encoding'] !== undefined
    const eligible = code === 200 && !alreadyEncoded && parsed.headers['content-range'] === undefined && isCompressibleType(contentType)
    if (!eligible) {
      mode = 'passthrough'
      restore()
      return forwardHead([code, ...rest])
    }
    mode = 'buffering'
    statusCode = code
    head = parsed
    // 缓冲期间不让任何人提前把响应头刷出去（DSH 的 writeResponse 在 writeHead 后会 flushHeaders）。
    response.flushHeaders = () => {}
    return response
  }

  response.write = function writeBuffered(chunk, encoding, callback) {
    if (mode !== 'buffering') {
      // 还没见过 writeHead 就直接 write（或已经直通）：交回原实现并摘掉包装。
      if (mode === 'pending') restore()
      return innerWrite.apply(response, arguments)
    }
    if (response.headersSent || response.destroyed || response.writableEnded) {
      // 有人绕过了 writeHead 直接写：把控制权交回原实现。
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

  response.end = function endBuffered(chunk, encoding, callback) {
    if (mode !== 'buffering') {
      // 没调过 writeHead 的 end（Node 隐式 200 + 默认头）：原样放行。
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
    const body = Buffer.concat(chunks, size)
    chunks = []
    const headers = { ...head.headers }
    delete headers['content-length']
    if (headers.vary === undefined) headers.vary = 'Accept-Encoding'
    const acceptEncoding = request.headers?.['accept-encoding']
    const canBrotli = acceptsBrotli(acceptEncoding) && body.length >= DELIVERY_BROTLI_MIN_BYTES

    // index：条件请求优先（304 没有正文，也不需要压）。
    if (isIndex) {
      const etag = strongEtag(body)
      headers.etag = etag
      headers['cache-control'] = 'no-cache'
      if (etagMatches(request.headers?.['if-none-match'], etag)) {
        restore()
        innerWriteHead.call(response, 304, { etag, 'cache-control': 'no-cache', vary: 'Accept-Encoding' })
        innerEnd.call(response, callback)
        return
      }
      if (canBrotli) {
        const compressed = compressCached(body)
        headers['content-encoding'] = 'br'
        headers['content-length'] = String(compressed.length)
        restore()
        innerWriteHead.call(response, statusCode, headers)
        innerWrite.call(response, compressed)
        innerEnd.call(response, callback)
        return
      }
      restore()
      innerWriteHead.call(response, statusCode, headers)
      innerWrite.call(response, body)
      innerEnd.call(response, callback)
      return
    }

    // 其余文本响应：只在能吃到 brotli 时自己压；否则原样交给 DSH 自己的压缩链。
    if (canBrotli) {
      const compressed = compressCached(body)
      headers['content-encoding'] = 'br'
      headers['content-length'] = String(compressed.length)
      restore()
      innerWriteHead.call(response, statusCode, headers)
      innerWrite.call(response, compressed)
      innerEnd.call(response, callback)
      return
    }
    restore()
    innerWriteHead.call(response, statusCode, headers)
    innerWrite.call(response, body)
    innerEnd.call(response, callback)
  }

  function compressCached(body) {
    const key = createHash('sha1').update(body).digest('hex')
    const hit = compressCache.get(key)
    if (hit !== undefined) return hit
    const compressed = brotliText(body)
    if (compressCache.size >= COMPRESS_CACHE_MAX) compressCache.delete(compressCache.keys().next().value)
    compressCache.set(key, compressed)
    return compressed
  }

  return true
}
