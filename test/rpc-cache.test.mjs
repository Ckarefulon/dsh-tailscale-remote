// 只读 RPC 条件缓存/值级差分的测试：
//   1. 纯函数：白名单、canonical tag、宿主侧 rewrite（unchanged/patch/full/失败原样放行）；
//   2. 真 HTTP：经 installRpcResponse 包装的 JSON RPC 服务器 + 内联客户端脚本（在沙箱真实执行）
//      端到端往返：首次全量 → 二次 unchanged → 结果变化 → 差分还原 → 篡改 base → 自动回退全量；
//   3. 白名单外的方法（写操作）一字节不改；非 200 / 非成功结果不加 tag。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { webcrypto } from 'node:crypto'
import {
  RPC_BASE_HEADER,
  RPC_CACHE_ENDPOINTS,
  RPC_FRAME_TYPE,
  RPC_TAG_HEADER,
  createRpcStore,
  installRpcResponse,
  isRpcCachePath,
  isRpcTag,
  rewriteRpcResponse,
  rpcClientConfig,
  rpcClientMain,
  rpcClientSource,
  rpcTagOf,
} from '../rpc-cache.js'

const clientReq = (method, args, rpcId = 'rpc-' + Math.random().toString(36).slice(2)) => JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } })
const serverRes = (rpcId, result) => JSON.stringify({ type: 'server-response', rpcId, result })

test('rpc：白名单只含纯读端点；tag 是规范哈希且 24 位 hex', () => {
  for (const p of ['/api/session/list', '/api/session/projections', '/api/models/catalog', '/api/account/getState', '/api/account/getProfile', '/api/account/getBalance']) {
    assert.equal(isRpcCachePath(p), true, p)
  }
  for (const p of ['/api/session/prompt', '/api/session/rename', '/api/settings/update', '/api/account/signOut', '/api/session/control', '/api/session/list/x', '/api']) {
    assert.equal(isRpcCachePath(p), false, p)
  }
  assert.ok(RPC_CACHE_ENDPOINTS.length >= 6)
  const a = rpcTagOf({ ok: true, value: { b: 1, a: { y: [1, 2], x: 'k' } } })
  const b = rpcTagOf({ ok: true, value: { a: { x: 'k', y: [1, 2] }, b: 1 } })
  assert.equal(a, b, '对象键顺序无关')
  assert.match(a, /^[0-9a-f]{24}$/)
  assert.equal(isRpcTag(a), true)
  assert.equal(isRpcTag('xyz'), false)
  assert.notEqual(a, rpcTagOf({ ok: true, value: { b: 1, a: { y: [2, 1], x: 'k' } } }))
})

test('rpc 宿主侧：首次全量带 tag → 相同结果回 unchanged 小帧 → 结果变化回值级补丁 → 未知 base 回全量', () => {
  const store = createRpcStore()
  const path = '/api/session/list'
  const reqBody = clientReq('session/list', {})
  const result1 = { ok: true, value: { items: Array.from({ length: 40 }, (_, i) => ({ sessionId: `s-${i}`, updatedAt: 1000 + i, title: 't'.repeat(30) })) } }
  const r1 = rewriteRpcResponse({ pathname: path, requestBodyText: reqBody, responseBodyText: serverRes('rpc-1', result1), store })
  assert.equal(r1.rewritten, true)
  assert.equal(r1.tag, rpcTagOf(result1))
  assert.ok(r1.body.includes('"server-response"'), '首次必须原样全量')
  const tag1 = r1.tag

  // 相同结果 + 带上 base → 只回一个确认小帧
  const r2 = rewriteRpcResponse({ pathname: path, baseTag: tag1, requestBodyText: reqBody, responseBodyText: serverRes('rpc-2', result1), store })
  const frame2 = JSON.parse(r2.body)
  assert.equal(frame2.type, RPC_FRAME_TYPE)
  assert.equal(frame2.unchanged, true)
  assert.equal(frame2.tag, tag1)
  assert.ok(r2.body.length < 120 && r2.body.length < r1.body.length / 20, `unchanged 帧应极小：${r2.body.length} vs ${r1.body.length}`)

  // 一个会话变了 → 只发变化字段的补丁
  const result3 = { ok: true, value: { items: result1.value.items.map((it, i) => (i === 7 ? { ...it, updatedAt: 9999 } : it)) } }
  const r3 = rewriteRpcResponse({ pathname: path, baseTag: tag1, requestBodyText: reqBody, responseBodyText: serverRes('rpc-3', result3), store })
  const frame3 = JSON.parse(r3.body)
  assert.equal(frame3.type, RPC_FRAME_TYPE)
  assert.equal(frame3.tag, rpcTagOf(result3))
  assert.ok(frame3.patch !== undefined)
  assert.ok(r3.body.length < r1.body.length / 8, `补丁应显著小于全量：${r3.body.length} vs ${r1.body.length}`)
  // 补丁里不包含其它 39 条会话的内容
  assert.ok(!r3.body.includes('"s-0"') && !r3.body.includes('"s-39"'))
  assert.equal(store.stats.full, 1)
  assert.equal(store.stats.unchanged, 1)
  assert.equal(store.stats.patch, 1)

  // 未知 base（客户端从没在这台宿主上拿过 / 宿主重启了）→ 全量
  const r4 = rewriteRpcResponse({ pathname: path, baseTag: 'f'.repeat(24), requestBodyText: reqBody, responseBodyText: serverRes('rpc-4', result3), store })
  assert.equal(JSON.parse(r4.body).type, 'server-response')
  assert.equal(r4.body, serverRes('rpc-4', result3))
})

test('rpc 宿主侧：非白名单 / 失败结果 / 方法不匹配 / 非信封 一律原样放行', () => {
  const store = createRpcStore()
  const ok = serverRes('rpc-x', { ok: true, value: { a: 1 } })
  // 写端点
  assert.deepEqual(rewriteRpcResponse({ pathname: '/api/session/rename', requestBodyText: clientReq('session/rename', {}), responseBodyText: ok, store }), { body: ok, rewritten: false })
  // 失败的 result（ok:false）：不加 tag、不缓存
  const fail = serverRes('rpc-x', { ok: false, error: { code: 'gateway/x', message: 'nope', details: {} } })
  const r = rewriteRpcResponse({ pathname: '/api/models/catalog', requestBodyText: clientReq('models/catalog', {}), responseBodyText: fail, store })
  assert.equal(r.rewritten, false)
  assert.equal(r.body, fail)
  assert.equal(store.size(), 0)
  // 请求方法跟路径对不上：不碰
  const mismatch = rewriteRpcResponse({ pathname: '/api/models/catalog', requestBodyText: clientReq('settings/describe', {}), responseBodyText: ok, store })
  assert.equal(mismatch.rewritten, false)
  // 不是 JSON / 不是 server-response
  for (const body of ['not json', '{"type":"other"}', '[]', 'null']) {
    const out = rewriteRpcResponse({ pathname: '/api/models/catalog', requestBodyText: clientReq('models/catalog', {}), responseBodyText: body, store })
    assert.deepEqual(out, { body, rewritten: false })
  }
})

// —— 真 HTTP 往返 ——————————————————————————————————————————————————————————————

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const close = () => new Promise((resolve) => server.close(resolve))
  return { port, close }
}
function rawRequest(port, path, { headers = {}, method = 'POST', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

/** 浏览器沙箱：caches / localStorage / crypto / Response / Headers / URL / 真 fetch。 */
function makeSandbox(fetchImpl, seed) {
  const cacheStore = new Map()
  const localStore = new Map()
  if (seed) {
    for (const [n, b] of seed.cacheStore ?? []) cacheStore.set(n, new Map(b))
    for (const [k, v] of seed.localStore ?? []) localStore.set(k, v)
  }
  const caches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map())
      const bucket = cacheStore.get(name)
      return {
        async match(key) { const t = bucket.get(key); return t === undefined ? undefined : { async text() { return t } } },
        async put(key, response) { bucket.set(key, await response.text()) },
        async delete(key) { return bucket.delete(key) },
      }
    },
  }
  const localStorage = { getItem: (k) => (localStore.has(k) ? localStore.get(k) : null), setItem: (k, v) => { localStore.set(k, String(v)) }, removeItem: (k) => { localStore.delete(k) } }
  const sandbox = { fetch: fetchImpl, Response: globalThis.Response, Headers: globalThis.Headers, URL: globalThis.URL, caches, localStorage, crypto: webcrypto, TextEncoder: globalThis.TextEncoder }
  new Function('globalThis', 'Response', 'Headers', 'URL', 'TextEncoder', rpcClientSource())(sandbox, globalThis.Response, globalThis.Headers, globalThis.URL, globalThis.TextEncoder)
  return { sandbox, cacheStore, localStore }
}

/** 一个最小「DSH 后端」：按方法返回结果；记录每次真正发出的线上字节。 */
function makeBackend(port) {
  const state = { items: Array.from({ length: 60 }, (_, i) => ({ sessionId: `session-${i}`, updatedAt: 1000 + i, title: 'T'.repeat(40), running: false })), modelEpoch: 1, fail: false, wire: [] }
  return state
}

test('rpc 真 HTTP：内联客户端把条件缓存/差分完全透明化——DSH 拿到的 result 与后端当前结果逐字节一致', async () => {
  const backend = makeBackend()
  const store = createRpcStore()
  const { port, close } = await listen((req, res) => {
    // 模拟 DSH webserver：先过插件包装，再由业务写响应。
    if (isRpcCachePath(new URL(req.url, 'http://x').pathname)) installRpcResponse(req, res, { pathname: new URL(req.url, 'http://x').pathname, store })
    const chunks = []
    let size = 0
    req.on('data', (c) => { chunks.push(c); size += c.length })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const msg = JSON.parse(text)
      if (req.url === '/api/session/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { items: backend.items } } }))
      } else if (req.url === '/api/models/catalog') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { epoch: backend.modelEpoch, groups: [{ id: 'g', models: [{ id: 'm', name: 'Model '.repeat(20) }] }] } } }))
      } else if (req.url === '/api/session/rename') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { renamed: true } } }))
      } else {
        res.writeHead(404); res.end()
      }
    })
  })
  try {
    const online = []
    const spyFetch = async (input, init) => {
      const absolute = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input
      const res = await globalThis.fetch(absolute, init)
      const clone = res.clone()
      const raw = await clone.text()
      const enc = res.headers.get('content-encoding')
      online.push({ url: String(input), bytes: Buffer.byteLength(raw), len: raw.length, text: raw, type: (() => { try { return JSON.parse(raw).type } catch { return '?' } })(), status: res.status })
      return res
    }
    const { sandbox, cacheStore, localStore } = makeSandbox(spyFetch)
    const rpcFetch = sandbox.fetch
    assert.notEqual(rpcFetch, spyFetch)
    assert.equal(sandbox.__DSH_TAILSCALE_REMOTE_RPC_FETCH__, rpcFetch)

    /** 像 DSH 的 createWebConnectionRpc 一样调用并解析。 */
    const call = async (method, args) => {
      const rpcId = 'rpc-' + Math.random().toString(36).slice(2)
      const res = await rpcFetch('/api/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) })
      assert.equal(res.status, 200)
      const json = await res.json()
      assert.equal(json.type, 'server-response')
      assert.equal(json.rpcId, rpcId, 'rpcId 必须匹配客户端每次发出的 id')
      return json.result
    }

    // 1) 冷启动：全量
    const a1 = await call('session/list', {})
    assert.equal(a1.ok, true)
    assert.deepEqual(a1.value.items, backend.items)
    assert.equal(online.at(-1).type, 'server-response')
    const fullBytes = online.at(-1).bytes
    assert.ok(fullBytes > 3000)

    // 2) 再拉一次（无变化）：线上是 tsr-rpc unchanged 小帧，DSH 仍拿到完整结果
    const a2 = await call('session/list', {})
    assert.deepEqual(a2, a1)
    assert.equal(online.at(-1).type, RPC_FRAME_TYPE)
    assert.ok(online.at(-1).bytes < 120, `unchanged 帧应 < 120 B：${online.at(-1).bytes}`)

    // 3) 后端数据变了（一个会话 updatedAt 变了、一个 running 变了）：线上是差分，DSH 拿到的等于新结果
    backend.items[3] = { ...backend.items[3], updatedAt: 7777, running: true }
    const a3 = await call('session/list', {})
    assert.deepEqual(a3.value.items, backend.items)
    assert.equal(online.at(-1).type, RPC_FRAME_TYPE)
    assert.ok(online.at(-1).bytes < fullBytes / 4, `差分应远小于全量：${online.at(-1).bytes} vs ${fullBytes}`)

    // 4) 又没变化 → 再次 unchanged（新 tag）
    const a4 = await call('session/list', {})
    assert.deepEqual(a4.value.items, backend.items)
    assert.ok(online.at(-1).bytes < 120)

    // 5) 模型目录：首次全量 → 不变 → epoch 变化（小差分）
    const m1 = await call('models/catalog', {})
    assert.equal(m1.value.epoch, 1)
    assert.equal(online.at(-1).type, 'server-response')
    const mFull = online.at(-1).bytes
    const m2 = await call('models/catalog', {})
    assert.deepEqual(m2, m1)
    assert.equal(online.at(-1).type, RPC_FRAME_TYPE)
    assert.ok(online.at(-1).bytes < 120)
    backend.modelEpoch = 2
    const m3 = await call('models/catalog', {})
    assert.equal(m3.value.epoch, 2)
    assert.deepEqual(m3.value.groups, m1.value.groups)
    assert.equal(online.at(-1).type, RPC_FRAME_TYPE)
    assert.ok(!online.at(-1).text.includes('Model Model Model'), '没变的模型清单不能重发')
    assert.ok(online.at(-1).bytes < mFull)

    // 6) 写操作（不在白名单）：原样全量响应，不加 x-tsr-tag
    const w = await call('session/rename', { sessionId: 'session-0', title: 'x' })
    assert.deepEqual(w, { ok: true, value: { renamed: true } })
    assert.equal(online.at(-1).type, 'server-response')

    // 7) 模拟「刷新后本地缓存被改坏」：重启一个沙箱（保留 storage），篡改持久库里的 result
    for (const bucket of cacheStore.values()) {
      for (const [k, v] of bucket) {
        const entry = JSON.parse(v)
        if (k.includes('session%2Flist')) { entry.result.value.items[0].title = 'CORRUPTED'; bucket.set(k, JSON.stringify(entry)) }
      }
    }
    const b2 = makeSandbox(spyFetch, { cacheStore, localStore })
    const resp = await b2.sandbox.fetch('/api/session/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-tamper', method: 'session/list', payload: { args: {} } }) })
    const j = await resp.json()
    assert.equal(j.rpcId, 'rpc-tamper')
    assert.deepEqual(j.result.value.items, backend.items, '损坏的 base 必须被哈希校验拦住，自动回退全量，绝不交付坏数据')
    assert.equal(online.at(-1).type, 'server-response', '回退后线上拿的是服务端原始全量')
  } finally {
    await close()
  }
})

test('rpc 真 HTTP：服务端 br 压缩、响应头、直通响应与非白名单都不受影响', async () => {
  const store = createRpcStore()
  const { port, close } = await listen((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname
    if (isRpcCachePath(pathname)) installRpcResponse(req, res, { pathname, store })
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const reqBody = Buffer.concat(chunks).toString('utf8')
      const msg = JSON.parse(reqBody)
      if (pathname === '/api/session/rename') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { items: 'x'.repeat(5000) } } }))
        return
      }
      if (pathname === '/api/models/catalog') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'server-response', rpcId: msg.rpcId, result: { ok: true, value: { groups: [{ id: 'g', models: Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, name: 'Model Name '.repeat(4) })) }] } } }))
        return
      }
      res.writeHead(404); res.end()
    })
  })
  try {
    const big = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'models/catalog', payload: { args: {} } })
    const none = await rawRequest(port, '/api/models/catalog', { headers: { 'content-type': 'application/json' }, body: big })
    assert.equal(none.status, 200)
    assert.equal(none.headers['content-encoding'], undefined, '不走 br：明文')
    assert.match(none.headers['x-tsr-tag'], /^[0-9a-f]{24}$/)
    const full = none.body.toString('utf8')

    const br = await rawRequest(port, '/api/models/catalog', { headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip, br' }, body: big })
    assert.equal(br.headers['content-encoding'], 'br', '大响应走 brotli')
    assert.ok(br.body.length < Buffer.byteLength(full) * 0.6, `br 应显著更小：${br.body.length} vs ${Buffer.byteLength(full)}`)
    const { brotliDecompressSync } = await import('node:zlib')
    assert.equal(brotliDecompressSync(br.body).toString('utf8'), full, 'br 解压后与明文逐字节一致')
    assert.equal(br.headers['x-tsr-tag'], none.headers['x-tsr-tag'])

    // 带 base 第二次：unchanged 小帧（即使客户端要 br，小帧也不会被压成 br——低于门槛）
    const again = await rawRequest(port, '/api/models/catalog', { headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip, br', 'x-tsr-base': none.headers['x-tsr-tag'] }, body: big })
    assert.equal(again.headers['x-tsr-tag'], none.headers['x-tsr-tag'])
    const j = JSON.parse(again.body.toString('utf8'))
    assert.equal(j.type, RPC_FRAME_TYPE)
    assert.equal(j.unchanged, true)

    // 非白名单：一字节不动、无 tag 头
    const write = await rawRequest(port, '/api/session/rename', { headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip, br' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r2', method: 'session/rename', payload: { args: {} } }) })
    assert.equal(write.status, 200)
    assert.equal(write.headers['x-tsr-tag'], undefined)
    assert.equal(write.headers['content-encoding'], undefined)
    assert.equal(JSON.parse(write.body.toString('utf8')).result.value.items.length, 5000)
  } finally {
    await close()
  }
})

test('rpc 客户端源码：浏览器缺 fetch/caches/crypto 时安全退出；重复执行不重复包装', () => {
  const bare = { Response: globalThis.Response, Headers: globalThis.Headers, URL: globalThis.URL, crypto: webcrypto, caches: undefined, localStorage: undefined, fetch: async () => {} }
  new Function('globalThis', 'Response', 'Headers', 'URL', 'TextEncoder', rpcClientSource())(bare, globalThis.Response, globalThis.Headers, globalThis.URL, globalThis.TextEncoder)
  assert.equal(bare.__DSH_TAILSCALE_REMOTE_RPC_FETCH__, undefined, '没有 Cache Storage 不装')
  assert.equal(typeof bare.fetch, 'function')

  const ok = { Response: globalThis.Response, Headers: globalThis.Headers, URL: globalThis.URL, TextEncoder: globalThis.TextEncoder, crypto: webcrypto, caches: { async open() {} }, localStorage: { getItem: () => null, setItem() {} }, fetch: async () => {} }
  const original = ok.fetch
  new Function('globalThis', 'Response', 'Headers', 'URL', 'TextEncoder', rpcClientSource())(ok, globalThis.Response, globalThis.Headers, globalThis.URL, globalThis.TextEncoder)
  const wrapped = ok.fetch
  assert.notEqual(wrapped, original)
  // 再执行一次（页面里脚本重复出现 / 热重载）：返回同一个包装，不叠层。
  new Function('globalThis', 'Response', 'Headers', 'URL', 'TextEncoder', rpcClientSource())(ok, globalThis.Response, globalThis.Headers, globalThis.URL, globalThis.TextEncoder)
  assert.equal(ok.fetch, wrapped, '重复执行不能把 fetch 包两层（否则递归）')
  // 非白名单调用直接透传给原始 fetch
  return (async () => {
    let called = 0
    const s = { Response: globalThis.Response, Headers: globalThis.Headers, URL: globalThis.URL, TextEncoder: globalThis.TextEncoder, crypto: webcrypto, caches: { async open() {} }, localStorage: { getItem: () => null, setItem() {} }, fetch: async () => { called += 1; return new Response('plain') } }
    new Function('globalThis', 'Response', 'Headers', 'URL', 'TextEncoder', rpcClientSource())(s, globalThis.Response, globalThis.Headers, globalThis.URL, globalThis.TextEncoder)
    const r = await s.fetch('https://x/api/session/rename', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'session/rename', payload: { args: {} } }) })
    assert.equal(await r.text(), 'plain')
    assert.equal(called, 1)
  })()
})
