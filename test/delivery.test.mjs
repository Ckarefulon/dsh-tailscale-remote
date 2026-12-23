// 远端投递层优化的行为测试：index 条件请求（ETag/304）、文本响应 brotli、
// 以及「只对远端 tailnet authority 生效、其它响应一律原样放行」。
//
// 这一层最怕两件事：把不该压的（流式 SSE、图片、已编码的响应）缓冲坏；或者把旧内容
// 当成新内容发出去。下面的用例都在真 node:http 服务器上跑，验证的是线上真实行为。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { brotliDecompressSync, gzipSync } from 'node:zlib'
import { internals } from '../index.js'
import {
  acceptsBrotli,
  etagMatches,
  isCompressibleType,
  isIndexPath,
  optimizeRemoteResponse,
  strongEtag,
} from '../delivery.js'
import { IMMUTABLE_CACHE } from '../lite.js'

const { createLiteController, freshRuntime } = internals

/** 起一个真实 HTTP 服务器；handler(req, res) 拥有完整响应生命周期。 */
async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const close = () => new Promise((resolve) => server.close(resolve))
  return { server, port, close }
}

/** 发一个原始 HTTP GET/HEAD，返回状态码、头与原始字节（不解压）。 */
function rawRequest(port, path, { headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** 在服务器前面套上插件真实的 webserver/request 监听器（只对指定 authority 生效）。 */
function withPlugin({ authority = 'host.ts.net:7259', lite = false } = {}) {
  const requestListeners = []
  const scope = {
    store: {},
    logger: { info() {}, warn() {}, error() {} },
    get: (name) => scope.store[name],
    on: (event, listener) => {
      if (event !== 'webserver/request') throw new Error(`未预期的事件 ${event}`)
      requestListeners.push(listener)
      return () => {
        const at = requestListeners.indexOf(listener)
        if (at !== -1) requestListeners.splice(at, 1)
      }
    },
    effect: (fn) => {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
  }
  scope.store.webServer = {
    taps: [],
    tapIndex(transform) {
      scope.store.webServer.taps.push(transform)
      return () => {}
    },
    register() {
      return () => {}
    },
  }
  scope.store.clientModules = { graph: () => undefined, clientPath: () => undefined }
  const runtime = freshRuntime({})
  runtime.state = { authority }
  createLiteController(scope, { enabled: true, lite, notify: false, liteHide: [] }, runtime)
  assert.equal(requestListeners.length, 1, '控制器必须挂上唯一一个 webserver/request 监听器')
  return requestListeners[0]
}

/** 把「插件的 request 监听器 → 业务处理器」串成一个真实服务器。 */
async function listenThrough(listener, handle) {
  return listen((req, res) => {
    void listener(req, res, async () => handle(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
}

test('纯函数：ETag 强、内容变则变；If-None-Match 支持列表/弱形式/星号', () => {
  const a = strongEtag(Buffer.from('hello'))
  const b = strongEtag(Buffer.from('hello'))
  const c = strongEtag(Buffer.from('hello!'))
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.ok(a.startsWith('"') && a.endsWith('"') && !a.startsWith('W/'), '必须是强 ETag')
  assert.equal(etagMatches(a, a), true)
  assert.equal(etagMatches(`W/${a}`, a), true, '弱化形式也按弱比较命中')
  assert.equal(etagMatches(`"other", ${a}`, a), true, '逗号列表里命中')
  assert.equal(etagMatches('*', a), true)
  assert.equal(etagMatches('"other"', a), false)
  assert.equal(etagMatches(undefined, a), false)
  assert.equal(etagMatches('', a), false)
  assert.equal(etagMatches(a, undefined), false)
})

test('纯函数：Accept-Encoding 解析（br / q=0 / 通配 / 缺省）', () => {
  assert.equal(acceptsBrotli('br'), true)
  assert.equal(acceptsBrotli('gzip, deflate, br'), true)
  assert.equal(acceptsBrotli('gzip, br;q=0.5'), true)
  assert.equal(acceptsBrotli('br;q=0'), false)
  assert.equal(acceptsBrotli('gzip, deflate'), false)
  assert.equal(acceptsBrotli('*'), true)
  assert.equal(acceptsBrotli('*;q=0'), false)
  assert.equal(acceptsBrotli(undefined), false)
  assert.equal(acceptsBrotli(''), false)
})

test('纯函数：可压缩类型白名单与 index 路径', () => {
  assert.equal(isCompressibleType('text/javascript; charset=utf-8'), true)
  assert.equal(isCompressibleType('text/css'), true)
  assert.equal(isCompressibleType('text/html; charset=utf-8'), true)
  assert.equal(isCompressibleType('application/json'), true)
  assert.equal(isCompressibleType('application/manifest+json'), true)
  assert.equal(isCompressibleType('image/svg+xml'), true)
  assert.equal(isCompressibleType('text/event-stream'), false, 'SSE 不能整体缓冲')
  assert.equal(isCompressibleType('image/png'), false)
  assert.equal(isCompressibleType('font/woff2'), false)
  assert.equal(isCompressibleType(undefined), false)
  assert.equal(isIndexPath('/'), true)
  assert.equal(isIndexPath('/index.html'), true)
  assert.equal(isIndexPath('/assets/index-abcdef12.js'), false)
  assert.equal(isIndexPath('/api/session/list'), false)
})

test('真 HTTP：index 首次 200 带强 ETag + no-cache + br，内容没变回 304 零正文，内容变了回新正文', async () => {
  const listener = withPlugin()
  let html = `<!doctype html><title>t</title><body>${'x'.repeat(2000)}</body>`
  const { port, close } = await listenThrough(listener, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  try {
    const first = await rawRequest(port, '/', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(first.status, 200)
    assert.equal(first.headers['content-encoding'], 'br', '远端带 br 时走 brotli')
    assert.equal(first.headers['cache-control'], 'no-cache', 'index 每次都要重验')
    assert.ok(/^"[A-Za-z0-9_-]+"$/.test(first.headers.etag), '必须是强 ETag')
    assert.equal(brotliDecompressSync(first.body).toString('utf8'), html, '解压后与原文逐字节一致')
    assert.equal(first.headers.vary, 'Accept-Encoding')

    const second = await rawRequest(port, '/', {
      headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br', 'if-none-match': first.headers.etag },
    })
    assert.equal(second.status, 304, '内容没变回 304')
    assert.equal(second.body.length, 0, '304 必须零正文')
    assert.equal(second.headers.etag, first.headers.etag)

    // 内容变了：拿旧 ETag 来问也不能回 304，必须回新正文 + 新 ETag（绝不拿旧缓存）。
    html = html.replace('x'.repeat(2000), 'y'.repeat(2000))
    const changed = await rawRequest(port, '/', {
      headers: { host: 'host.ts.net:7259', 'accept-encoding': 'br', 'if-none-match': first.headers.etag },
    })
    assert.equal(changed.status, 200, '内容变了不能回 304')
    assert.notEqual(changed.headers.etag, first.headers.etag, 'ETag 必须随内容变')
    assert.equal(brotliDecompressSync(changed.body).toString('utf8'), html)
  } finally {
    await close()
  }
})

test('真 HTTP：外壳 JS 在远端走 brotli 且仍保持 immutable；大写 Host 同样生效；404 与本地不经过优化', async () => {
  const listener = withPlugin()
  const asset = `console.log(${JSON.stringify('a'.repeat(5000))})`
  const { port, close } = await listenThrough(listener, (req, res) => {
    if (req.url === '/assets/index-abcdef12.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', etag: 'W/"x"' })
      res.end(asset)
    } else if (req.url === '/assets/nope-abcdef12.js') {
      res.writeHead(404)
      res.end()
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('local')
    }
  })
  try {
    const remote = await rawRequest(port, '/assets/index-abcdef12.js', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(remote.status, 200)
    assert.equal(remote.headers['cache-control'], IMMUTABLE_CACHE)
    assert.equal(remote.headers['content-encoding'], 'br')
    assert.equal(brotliDecompressSync(remote.body).toString('utf8'), asset)

    // 大写 Host 也要生效（Host 头大小写不敏感）。
    const upper = await rawRequest(port, '/assets/index-abcdef12.js', { headers: { host: 'HOST.TS.NET:7259', 'accept-encoding': 'br' } })
    assert.equal(upper.headers['cache-control'], IMMUTABLE_CACHE, '大写 Host 不应退回 no-cache')
    assert.equal(upper.headers['content-encoding'], 'br')

    // 404 绝不能被标成 immutable。
    const missing = await rawRequest(port, '/assets/nope-abcdef12.js', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'br' } })
    assert.equal(missing.status, 404)
    assert.equal(missing.headers['cache-control'], undefined, '404 不能标 immutable')

    // 本地地址：一字节都不动。
    const local = await rawRequest(port, '/assets/index-abcdef12.js', { headers: { host: '127.0.0.1:49213', 'accept-encoding': 'gzip, br' } })
    assert.equal(local.headers['cache-control'], 'no-cache')
    assert.equal(local.headers['content-encoding'], undefined, '本地不经过优化')
    assert.equal(local.body.toString('utf8'), asset)
  } finally {
    await close()
  }
})

test('真 HTTP：JSON RPC 响应在远端被 brotli；SSE / PNG / 已编码 / 重定向 / 非 GET 一律原样放行', async () => {
  const listener = withPlugin()
  const json = JSON.stringify({ ok: true, items: Array.from({ length: 200 }, (_, i) => ({ i, text: '重复文本重复文本' })) })
  const gzBody = gzipSync(Buffer.from('raw-response'))
  const sseChunks = ['data: 1\n\n', 'data: 2\n\n']
  const { port, close } = await listenThrough(listener, (req, res) => {
    if (req.url === '/api/json') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(json)
    } else if (req.url === '/api/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sseChunks[0])
      res.end(sseChunks[1])
    } else if (req.url === '/api/png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    } else if (req.url === '/api/encoded') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzBody)
    } else if (req.url === '/api/redirect') {
      res.writeHead(302, { location: '/', 'content-type': 'text/plain' })
      res.end('moved')
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('plain')
    }
  })
  try {
    const jsonRes = await rawRequest(port, '/api/json', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(jsonRes.status, 200)
    assert.equal(jsonRes.headers['content-encoding'], 'br')
    assert.equal(jsonRes.headers['cache-control'], 'no-store', '业务头原样保留')
    assert.equal(brotliDecompressSync(jsonRes.body).toString('utf8'), json)

    // 客户端不接受 br：不能自己压，也不能假装带 content-encoding。
    const noBr = await rawRequest(port, '/api/json', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip' } })
    assert.equal(noBr.headers['content-encoding'], undefined, '客户端只要 gzip 时交回原链')
    assert.equal(noBr.body.toString('utf8'), json)

    const sse = await rawRequest(port, '/api/sse', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(sse.headers['content-encoding'], undefined, 'SSE 不能被缓冲压缩')
    assert.equal(sse.body.toString('utf8'), sseChunks.join(''), 'SSE 必须完整原样')
    assert.equal(sse.headers['cache-control'], undefined, 'SSE 不注入缓存头')

    const png = await rawRequest(port, '/api/png', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(png.headers['content-encoding'], undefined)
    assert.deepEqual([...png.body], [0x89, 0x50, 0x4e, 0x47])

    const encoded = await rawRequest(port, '/api/encoded', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'gzip, br' } })
    assert.equal(encoded.headers['content-encoding'], 'gzip', '已经压过的响应原样放行')
    assert.deepEqual(encoded.body, gzBody)

    const redirect = await rawRequest(port, '/api/redirect', { headers: { host: 'host.ts.net:7259', 'accept-encoding': 'br' } })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.body.toString('utf8'), 'moved')

    // 非 GET（HEAD）不装包装：响应头由 DSH 原样写。
    const head = await rawRequest(port, '/api/json', { method: 'HEAD', headers: { host: 'host.ts.net:7259', 'accept-encoding': 'br' } })
    assert.equal(head.status, 200)
    assert.equal(head.headers['content-encoding'], undefined, 'HEAD 不参与缓冲优化')
    assert.equal(head.body.length, 0)
  } finally {
    await close()
  }
})

test('压缩缓存按正文哈希复用，且不跨不同正文串用', async () => {
  const cache = new Map()
  const make = () => {
    const res = {
      headersSent: false,
      writeHead: () => {},
      write: () => true,
      end: () => res,
      flushHeaders: () => {},
    }
    return res
  }
  const body = Buffer.from('x'.repeat(4000))
  const a = make()
  optimizeRemoteResponse({ method: 'GET', headers: { 'accept-encoding': 'br' } }, a, { index: false, compressCache: cache })
  a.writeHead(200, { 'content-type': 'text/javascript' })
  a.end(body)
  assert.equal(cache.size, 1)
  const cached = [...cache.values()][0]
  const b = make()
  optimizeRemoteResponse({ method: 'GET', headers: { 'accept-encoding': 'br' } }, b, { index: false, compressCache: cache })
  b.writeHead(200, { 'content-type': 'text/javascript' })
  b.end(body)
  assert.equal(cache.size, 1, '同一份正文命中缓存，不新增条目')
  assert.equal([...cache.values()][0], cached)
  const other = make()
  optimizeRemoteResponse({ method: 'GET', headers: { 'accept-encoding': 'br' } }, other, { index: false, compressCache: cache })
  other.writeHead(200, { 'content-type': 'text/javascript' })
  other.end(Buffer.from('y'.repeat(4000)))
  assert.equal(cache.size, 2, '正文变了必须重新压')
})

test('安全阀：响应对象形状不对 / 非 GET 时直接返回 false，不碰响应', () => {
  assert.equal(optimizeRemoteResponse({ method: 'GET', headers: {} }, undefined, {}), false)
  assert.equal(optimizeRemoteResponse({ method: 'POST', headers: {} }, {}, {}), false)
  const bare = { writeHead() {}, write() {}, end() {} }
  const original = { writeHead: bare.writeHead, write: bare.write, end: bare.end }
  assert.equal(optimizeRemoteResponse({ method: 'GET', headers: {} }, bare, {}), true)
  // 没有 writeHead 调用就结束：不能因为装了包装而改变已有方法（直通路径保持原函数）。
  bare.end()
  assert.equal(bare.writeHead, original.writeHead, '直通后恢复原 writeHead')
  assert.equal(bare.write, original.write)
  assert.equal(bare.end, original.end)
})
