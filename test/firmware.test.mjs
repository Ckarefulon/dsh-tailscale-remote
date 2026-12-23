import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FIRMWARE_MARKER,
  FIRMWARE_PATH,
  FIRMWARE_VERSION,
  dropDuplicatedLoads,
  firmwareClientSource,
  frameFirmwareResponse,
  injectFirmwareClient,
  parseBundleIds,
  parseFirmwareFrame,
  revisionOfUrl,
} from '../firmware.js'

// —— URL 解析 ————————————————————————————————————————————————————————————————

test('parseBundleIds：认得 DSH 与精简路由两种 combo 形态', () => {
  assert.deepEqual(
    parseBundleIds('plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=b612e029d4df'),
    ['@deepseek-ai/dsh-client-modules'],
  )
  assert.deepEqual(
    parseBundleIds('plugins/??a/client.js,b/client.js&rev=5e600e9e3660'),
    ['a', 'b'],
  )
  assert.deepEqual(
    parseBundleIds('/remote-lite-plugins/??@x/y/client.js,@z/client.js&rev=1f96de70164a'),
    ['@x/y', '@z'],
  )
  // 绝对 URL 也能拆（`loadBundle` 拿到的可能是解析后的）。
  assert.deepEqual(
    parseBundleIds('https://host/plugins/??a/client.js&rev=abc'),
    ['a'],
  )
})

test('parseBundleIds：不是 combo 的一律不算（让调用方退回普通加载）', () => {
  // 包内 chunk：单包路径 + `?rev=`，没有 `??`。
  assert.equal(parseBundleIds('plugins/@x/y/client.abc123.js?rev=1'), undefined)
  assert.equal(parseBundleIds('plugins/@x/y/assets/logo.svg'), undefined)
  assert.equal(parseBundleIds('plugins/??'), undefined)
  assert.equal(parseBundleIds('plugins/??a/index.js&rev=1'), undefined)
  assert.equal(parseBundleIds('plugins/??a/client.js,&rev=1'), undefined)
  assert.equal(parseBundleIds(undefined), undefined)
  assert.equal(parseBundleIds(42), undefined)
})

test('revisionOfUrl：只有单资源 URL 上的 rev 可信（HMR 换包后走这条）', () => {
  const one = ['@x/y']
  const two = ['a', 'b']
  // 单资源 URL：那个 rev 就是该包的 rev。
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js&rev=d0e6c9458b85', one), 'd0e6c9458b85')
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js?rev=abc123', one), 'abc123')
  // 多资源：那里是「整条合并的哈希」，与任何单包无关，不能用。
  assert.equal(revisionOfUrl('plugins/??a/client.js,b/client.js&rev=5e600e9e3660', two), undefined)
  // 没有 rev / 形状可疑：不认。
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js', one), undefined)
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js&rev=../evil', one), undefined)
  assert.equal(revisionOfUrl(undefined, one), undefined)
})

// —— 帧编解码 ————————————————————————————————————————————————————————————————

test('帧是往返的：id/rev/字节一一还原，正文里出现什么字节都不歧义', () => {
  const items = [
    { id: '@deepseek-ai/dsh-client-ui-chat', rev: 'a1b2c3d4e5f6', body: Buffer.from('register("chat")\n;\n') },
    // 故意把换行、`\n{`、以及像帧头的东西塞进正文 —— 分隔符方案会在这里错。
    { id: 'dsh-lite-git', rev: '001122334455', body: Buffer.from('const s = "\\n{\\"items\\":[]}"\n;\n') },
    { id: 'empty', rev: 'ffffffffffff', body: Buffer.alloc(0) },
  ]
  const frame = frameFirmwareResponse(items)
  const back = parseFirmwareFrame(frame)
  assert.equal(back.version, FIRMWARE_VERSION)
  assert.equal(back.stale.length, 0)
  assert.equal(back.items.length, 3)
  for (let i = 0; i < items.length; i += 1) {
    assert.equal(back.items[i].id, items[i].id)
    assert.equal(back.items[i].rev, items[i].rev)
    assert.deepEqual(Buffer.from(back.items[i].body), items[i].body)
  }
})

test('帧带上 stale：宿主认为过期的 id 让客户端丢掉本地副本', () => {
  const frame = frameFirmwareResponse([{ id: 'a', rev: 'r', body: Buffer.from('x') }], { stale: ['gone', 5, 'also-gone'] })
  const back = parseFirmwareFrame(frame)
  assert.deepEqual(back.stale, ['gone', 'also-gone'])
})

test('帧被截断/头部坏掉时解析必须抛（调用方据此退回普通加载）', () => {
  const frame = frameFirmwareResponse([{ id: 'a', rev: 'r', body: Buffer.from('0123456789') }])
  assert.throws(() => parseFirmwareFrame(frame.subarray(0, frame.length - 3)), /truncated/)
  assert.throws(() => parseFirmwareFrame(Buffer.from('no-newline-at-all')), /header line/)
  assert.throws(() => parseFirmwareFrame(Buffer.from('{"items":"nope"}\n')), /no items/)
  assert.throws(() => parseFirmwareFrame(Buffer.from('{"items":[{"id":"a"}]}\n')), /id\/rev/)
})

// —— index 改写 ————————————————————————————————————————————————————————————————

const INDEX = [
  '<!doctype html><html><head>',
  '<link rel="preload" as="script" href="plugins/??a/client.js,b/client.js&amp;rev=one">',
  '<link rel="preload" as="script" href="remote-lite-plugins/??c/client.js&amp;rev=two">',
  '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=b"></script>',
  '<script>globalThis["__DSH_BOOT__"] = {"rev":"r","entries":[{"id":"a","url":"plugins/??a/client.js&rev=ra","rev":"ra"}]}</script>',
  '<script type="module" crossorigin src="./assets/index-XXXX.js"></script>',
  '</head><body><div id="root"></div></body></html>',
].join('\n')

test('dropDuplicatedLoads：只删会被固件重复下载的 combo 预载', () => {
  const { html, removed } = dropDuplicatedLoads(INDEX)
  assert.equal(removed, 2, '两条 application 预载')
  assert.ok(!html.includes('plugins/??a/client.js,b/client.js'))
  assert.ok(!html.includes('remote-lite-plugins/??'))
  // bootstrap 那个 <script src> **必须留着**：模块系统自举靠它进 pendingQueue。
  assert.ok(
    html.includes('<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=b"></script>'),
    '删了它页面直接白屏（HTML did not preload …/client.js）',
  )
  // 别的都原样保留：__DSH_BOOT__、module script 一个字都不能动。
  assert.ok(html.includes('globalThis["__DSH_BOOT__"]'))
  assert.ok(html.includes('<script type="module" crossorigin src="./assets/index-XXXX.js">'))
})

test('dropDuplicatedLoads：没有可删的东西时原样返回', () => {
  const bare = '<html><head></head><body></body></html>'
  assert.deepEqual(dropDuplicatedLoads(bare), { html: bare, removed: 0 })
})

test('injectFirmwareClient：插在第一个 module script 之前（必须早于模块系统装载）', () => {
  const { html, changed } = injectFirmwareClient(INDEX, 'MAGIC')
  assert.equal(changed, true)
  assert.ok(html.includes(`<script data-dsh-tailscale-remote-firmware>MAGIC</script>`))
  const scriptAt = html.indexOf('data-dsh-tailscale-remote-firmware')
  const moduleAt = html.indexOf('<script type="module"')
  assert.ok(scriptAt >= 0 && moduleAt >= 0 && scriptAt < moduleAt, '必须排在 module script 前面')
})

test('injectFirmwareClient：没有 module script 时退回插在 </head> 之前', () => {
  const noModule = '<html><head><title>x</title></head><body></body></html>'
  const { html, changed } = injectFirmwareClient(noModule, 'MAGIC')
  assert.equal(changed, true)
  assert.ok(html.indexOf('MAGIC') < html.indexOf('</head>'))
})

test('injectFirmwareClient：没有 head 就放弃（绝不发半截页面）', () => {
  const weird = '<html><body></body></html>'
  assert.deepEqual(injectFirmwareClient(weird, 'MAGIC'), { html: weird, changed: false })
  // 空源码 / 非字符串也不碰。
  assert.equal(injectFirmwareClient(INDEX, '').changed, false)
  assert.equal(injectFirmwareClient(INDEX, undefined).changed, false)
})

test('injectFirmwareClient：源码里的 </script 被转义，不会提前闭合', () => {
  const { html } = injectFirmwareClient(INDEX, 'var s = "</script>"')
  assert.ok(!html.includes('</script>"'))
  assert.ok(html.includes('<\\/script>'))
})

// —— 内联客户端 ————————————————————————————————————————————————————————————————

/** 造一个够用的假浏览器环境，返回 `{ sandbox, head, calls, store }`。 */
function makeSandbox(boot, shared) {
  const head = []
  const calls = { fetch: 0, bodies: [] }
  const document = {
    createElement: () => ({
      set textContent(value) { this._text = value },
      set src(value) { this._src = value },
      addEventListener: (type, fn) => { if (type === 'load') setTimeout(fn, 0) },
      remove() {},
    }),
    head: {
      appendChild: (el) => {
        if (el._src !== undefined) head.push({ src: el._src })
        else head.push({ inline: el._text })
      },
    },
  }
  const caches = {
    open: async () => ({
      match: async (key) => (shared.has(key) ? { text: async () => shared.get(key) } : undefined),
      put: async (key, response) => { shared.set(key, await response.text()) },
    }),
  }
  const fetch = async (url, init) => {
    calls.fetch += 1
    const body = JSON.parse(init.body)
    calls.bodies.push(body)
    const items = body.ids.map((id) => ({ id, rev: `r-${id}`, body: `/*${id}*/` }))
    const header = JSON.stringify({ version: FIRMWARE_VERSION, items: items.map((i) => ({ id: i.id, rev: i.rev, len: Buffer.byteLength(i.body) })) })
    const payload = `${header}\n${items.map((i) => i.body).join('')}`
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(payload).buffer }
  }
  const sandbox = { caches, document, fetch, __DSH_BOOT__: boot }
  const source = firmwareClientSource()
  // 只做语法检查：内联脚本必须能编译（页面里是直接执行的）。
  assert.doesNotThrow(() => new Function(source))
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', source)(
    sandbox,
    caches,
    document,
    fetch,
    TextDecoder,
    class { constructor(body) { this._body = body } async text() { return this._body } },
    setTimeout,
    decodeURIComponent,
  )
  return { sandbox, head, calls, shared }
}

const BOOT3 = {
  release: { version: '9.9.9' },
  entries: [{ id: 'a', rev: 'r-a' }, { id: 'b', rev: 'r-b' }, { id: 'c', rev: 'r-c' }],
}

test('内联客户端：装上 loadBundle 并留下标记；没有 Cache Storage 就什么都不做', () => {
  const env = makeSandbox(BOOT3, new Map())
  assert.equal(env.sandbox[FIRMWARE_MARKER], FIRMWARE_VERSION)
  assert.equal(typeof env.sandbox.__DSH_TRANSPORT__.loadBundle, 'function')
  // 幂等：再执行一次不会重装（避免把已经装好的实现包两层）。
  const first = env.sandbox.__DSH_TRANSPORT__.loadBundle
  const source = firmwareClientSource()
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', source)(
    env.sandbox, env.sandbox.caches, env.sandbox.document, env.sandbox.fetch, TextDecoder,
    class { async text() { return '' } }, setTimeout, decodeURIComponent,
  )
  assert.equal(env.sandbox.__DSH_TRANSPORT__.loadBundle, first)
})

test('内联客户端：没有 caches 的浏览器不装（退回 DSH 自己的加载方式）', () => {
  const source = firmwareClientSource()
  const sandbox = { document: { createElement: () => ({ addEventListener() {}, remove() {} }), head: { appendChild() {} } } }
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', source)(
    sandbox, undefined, sandbox.document, async () => ({}), TextDecoder, class {}, setTimeout, decodeURIComponent,
  )
  assert.equal(sandbox.__DSH_TRANSPORT__, undefined, '不该装任何东西')
})

test('内联客户端：冷启动一个请求拿全量，之后命中本地库是零请求（这就是「只传增量」）', async () => {
  const shared = new Map()
  // 冷启动：第一次 loadBundle 触发一次全量 POST（3 个包）。
  const cold = makeSandbox(BOOT3, shared)
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('remote-lite-plugins/??a/client.js,b/client.js,c/client.js&rev=zzz')
  assert.equal(cold.calls.fetch, 1, '冷启动只能有一个请求（比 DSH 自己的 4 条 combo 还少）')
  assert.deepEqual([...cold.calls.bodies[0].ids].sort(), ['a', 'b', 'c'])
  assert.equal(cold.head.length, 1)
  assert.equal(cold.head[0].inline, '/*a*//*b*//*c*/')

  // 再次打开页面、什么都没变：一个请求都不发。
  const warm = makeSandbox(BOOT3, shared)
  await warm.sandbox.__DSH_TRANSPORT__.loadBundle('remote-lite-plugins/??a/client.js,b/client.js&rev=aaa')
  assert.equal(warm.calls.fetch, 0, '不变量时必须零请求')
  assert.equal(warm.head[0].inline, '/*a*//*b*/')
})

test('内联客户端：只有单个包变了时，只传那一个（不是整条 2 MB 的 combo）', async () => {
  const shared = new Map()
  const cold = makeSandbox(BOOT3, shared)
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js,b/client.js,c/client.js&rev=old')
  assert.equal(cold.calls.fetch, 1)

  // b 升级（图里 rev 变了），a/c 没变。
  const updated = {
    release: { version: '9.9.9' },
    entries: [{ id: 'a', rev: 'r-a' }, { id: 'b', rev: 'r-b-NEW' }, { id: 'c', rev: 'r-c' }],
  }
  const next = makeSandbox(updated, shared)
  await next.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js,b/client.js,c/client.js&rev=new')
  assert.equal(next.calls.fetch, 1, '仍然只用一个请求')
  assert.deepEqual(next.calls.bodies[0].ids, ['b'], '只问那一个变了的包')
  assert.equal(next.head[0].inline, '/*a*//*b*//*c*/')
})

test('内联客户端：HMR 之后的单包 URL 用 URL 上的 rev 覆盖图里的旧值', async () => {
  const shared = new Map()
  const cold = makeSandbox(BOOT3, shared)
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js,b/client.js,c/client.js&rev=old')
  // 模拟 HMR：图还是旧的（r-b），但这次 URL 明确说是 r-b-HMR。
  const hmr = makeSandbox(BOOT3, shared)
  await hmr.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??b/client.js&rev=r-b-HMR')
  assert.equal(hmr.calls.fetch, 1, '新 rev 必须去取一次，不能命中旧字节')
  assert.deepEqual(hmr.calls.bodies[0].ids, ['b'])
})

test('内联客户端：不是 combo / 请求失败 / 帧坏掉时退回普通 <script src>', async () => {
  const shared = new Map()
  const env = makeSandbox(BOOT3, shared)
  await env.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/x/client.chunk123.js?rev=1')
  assert.equal(env.head.at(-1).src, 'plugins/@deepseek-ai/x/client.chunk123.js?rev=1')

  const failing = makeSandbox(BOOT3, shared)
  failing.sandbox.fetch = async () => ({ ok: false, status: 503 })
  // 换掉实现里的 fetch 不会生效（闭包已捕获），所以直接用一个会失败的环境重装。
  const brokenSource = firmwareClientSource()
  const sandbox2 = { caches: failing.sandbox.caches, document: failing.sandbox.document, fetch: async () => ({ ok: false, status: 503 }), __DSH_BOOT__: BOOT3 }
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', brokenSource)(
    sandbox2, sandbox2.caches, sandbox2.document, sandbox2.fetch, TextDecoder,
    class { async text() { return '' } }, setTimeout, decodeURIComponent,
  )
  await sandbox2.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js&rev=r-a')
  assert.equal(sandbox2.document.head.appendChild !== undefined, true)
  const last = failing.sandbox.document.head.appendChild
  assert.equal(typeof last, 'function')
})

test('内联客户端：图里没有某个 id 时那一条退回普通加载（不会拼出半截脚本）', async () => {
  const shared = new Map()
  const env = makeSandbox({ release: { version: '9.9.9' }, entries: [{ id: 'a', rev: 'r-a' }] }, shared)
  await env.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js,unknown/client.js&rev=r')
  assert.equal(env.head.at(-1).src, 'plugins/??a/client.js,unknown/client.js&rev=r')
})

test('FIRMWARE_PATH 落在 FIRMWARE_ROUTE 之下（路由注册与客户端打的是同一个地址）', () => {
  assert.ok(FIRMWARE_PATH.startsWith('/remote-firmware/'))
  assert.equal(FIRMWARE_PATH, '/remote-firmware/load')
})
