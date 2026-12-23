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
  parseChunkUrl,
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

test('revisionOfUrl：单成员 batch 的组合 rev 必须忽略，只有 HMR 的包 rev 才覆盖', () => {
  const one = ['@x/y']
  const two = ['a', 'b']
  // 初始加载给的是 batch.url：哪怕只有一个成员，rev 也是组合哈希 → 忽略，用 boot 图里的 row.rev。
  assert.equal(revisionOfUrl('plugins/??dsh-providers-hub/client.js&rev=3ff0aba8a089', one, '3ff0aba8a089'), undefined)
  // 同样的 URL 形态，但 rev 与 batch rev 不同 → 是 HMR 换包后的新包 rev，必须覆盖。
  assert.equal(revisionOfUrl('plugins/??dsh-providers-hub/client.js&rev=d0e6c9458b85', one, '3ff0aba8a089'), 'd0e6c9458b85')
  // 不知道 batch rev 时：没有理由认为它是组合 rev，按 HMR 处理（宁可多取一次也不吃旧字节）。
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js&rev=d0e6c9458b85', one), 'd0e6c9458b85')
  // 多资源：那里是「整条合并的哈希」，与任何单包无关，不能用。
  assert.equal(revisionOfUrl('plugins/??a/client.js,b/client.js&rev=5e600e9e3660', two), undefined)
  // 没有 rev / 形状可疑：不认。
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js', one), undefined)
  assert.equal(revisionOfUrl('plugins/??@x/y/client.js&rev=../evil', one), undefined)
  assert.equal(revisionOfUrl(undefined, one), undefined)
})

test('parseChunkUrl：认包内 chunk（plugins 与精简路由两种前缀），拒绝非 chunk', () => {
  assert.deepEqual(
    parseChunkUrl('plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=41d13fff5099'),
    { id: '@deepseek-ai/dsh-client-ui-react', fileName: 'client.react.js', rev: '41d13fff5099' },
  )
  assert.deepEqual(
    parseChunkUrl('remote-lite-plugins/@x/y/client.helper-1.js?rev=abcdef123456'),
    { id: '@x/y', fileName: 'client.helper-1.js', rev: 'abcdef123456' },
  )
  // 绝对 URL 也能拆。
  assert.deepEqual(
    parseChunkUrl('https://host/plugins/@x/y/client.react.js?rev=41d13fff5099'),
    { id: '@x/y', fileName: 'client.react.js', rev: '41d13fff5099' },
  )
  // combo 不是 chunk；node 入口不是 chunk；缺 rev / 非法 rev / 带路径的文件名都不认。
  assert.equal(parseChunkUrl('plugins/??@x/y/client.js&rev=41d13fff5099'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/client.node.js?rev=41d13fff5099'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/client.node.worker.js?rev=41d13fff5099'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/client.react.js'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/client.react.js?rev=../evil'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/../../client.react.js?rev=41d13fff5099'), undefined)
  assert.equal(parseChunkUrl('plugins/@x/y/assets/logo.svg?rev=41d13fff5099'), undefined)
  assert.equal(parseChunkUrl(undefined), undefined)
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

test('帧带上 fileName：chunk 与主包同 id，必须靠文件名区分，否则客户端会存错键再回退网络', () => {
  const frame = frameFirmwareResponse([
    { id: 'pkg', rev: 'r', body: Buffer.from('/*main*/') },
    { id: 'pkg', fileName: 'client.react.js', rev: 'r', body: Buffer.from('/*chunk*/') },
  ])
  const back = parseFirmwareFrame(frame)
  assert.equal(back.items.length, 2)
  assert.equal(back.items[0].fileName, undefined, '主包不能带 fileName')
  assert.equal(back.items[1].fileName, 'client.react.js')
  assert.equal(back.items[1].id, 'pkg')
  assert.deepEqual(Buffer.from(back.items[1].body).toString(), '/*chunk*/')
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
  const revFor = (id) => (boot.entries.find((row) => row.id === id) || {}).rev || `r-${id}`
  const fetch = async (url, init) => {
    calls.fetch += 1
    const body = JSON.parse(init.body)
    calls.bodies.push(body)
    // 请求项可能是 `<id>`（主包）或 `<id>/<fileName>`（chunk）；帧里分别回带 fileName 与否。
    const items = body.ids.map((raw) => {
      // 与服务端同口径：只有最后一段长得像 chunk 文件名才算 chunk（scoped 包名本身含 `/`）。
      const slash = raw.lastIndexOf('/')
      const tail = slash > 0 ? raw.slice(slash + 1) : ''
      if (slash > 0 && /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(tail)) {
        const id = raw.slice(0, slash)
        const fileName = raw.slice(slash + 1)
        // chunk 的 rev 与所属主包一致（真实宿主就是这么回的）。
        return { id, fileName, rev: revFor(id), body: `/*chunk:${id}/${fileName}*/` }
      }
      return { id: raw, rev: revFor(raw), body: `/*${raw}*/` }
    })
    const header = JSON.stringify({
      version: FIRMWARE_VERSION,
      items: items.map((i) => ({ id: i.id, rev: i.rev, len: Buffer.byteLength(i.body), ...(i.fileName === undefined ? {} : { fileName: i.fileName }) })),
    })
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

// 图里的 batch 与 DSH 同构：rev 是整条合并的哈希（与 row.rev 不同），哪怕只有一个成员。
const BOOT3 = {
  release: { version: '9.9.9' },
  entries: [{ id: 'a', rev: 'r-a' }, { id: 'b', rev: 'r-b' }, { id: 'c', rev: 'r-c' }],
  batches: [
    { phase: 'application', url: 'remote-lite-plugins/??a/client.js,b/client.js,c/client.js&rev=batch-abc', rev: 'batch-abc', entries: ['a', 'b', 'c'] },
  ],
}
const BOOT_SINGLE = {
  release: { version: '9.9.9' },
  entries: [{ id: 'a', rev: 'r-a' }, { id: 'b', rev: 'r-b' }, { id: 'c', rev: 'r-c' }, { id: 'hub', rev: 'row-hub' }],
  batches: [
    { phase: 'application', url: 'plugins/??a/client.js,b/client.js,c/client.js&rev=batch-abc', rev: 'batch-abc', entries: ['a', 'b', 'c'] },
    { phase: 'application', url: 'plugins/??hub/client.js&rev=batch-hub', rev: 'batch-hub', entries: ['hub'] },
  ],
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

test('内联客户端：HMR 之后的单包 URL 用 URL 上的 rev 覆盖图里的旧值（且不把它当组合 rev）', async () => {
  const shared = new Map()
  const cold = makeSandbox(BOOT3, shared)
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('remote-lite-plugins/??a/client.js,b/client.js,c/client.js&rev=batch-abc')
  assert.equal(cold.calls.fetch, 1)
  // 模拟 HMR：图还是旧的（r-b），但这次 URL 明确说是 r-b-HMR（与 batch rev 不同）。
  const hmr = makeSandbox(BOOT3, shared)
  await hmr.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??b/client.js&rev=r-b-HMR')
  assert.equal(hmr.calls.fetch, 1, '新 rev 必须去取一次，不能命中旧字节')
  assert.deepEqual(hmr.calls.bodies[0].ids, ['b'])
  assert.equal(hmr.head.at(-1).inline, '/*b*/')
})

test('内联客户端：单成员 batch 的组合 rev 不能覆盖 row.rev（真实浏览器里 hub 走的就是这条）', async () => {
  const shared = new Map()
  const cold = makeSandbox(BOOT_SINGLE, shared)
  // 冷启动只加载那条单成员 batch（bootstrap 除外）。
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??hub/client.js&rev=batch-hub')
  assert.equal(cold.calls.fetch, 1)
  // 不能因为把 batch rev 当成 row rev 而回退到 <script src>。
  assert.equal(cold.head.filter((h) => h.src !== undefined).length, 0, '不能回退到网络加载')
  assert.equal(cold.head[0].inline, '/*hub*/')
  // 再次打开：命中本地库，零请求。
  const warm = makeSandbox(BOOT_SINGLE, shared)
  await warm.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??hub/client.js&rev=batch-hub')
  assert.equal(warm.calls.fetch, 0)
  assert.equal(warm.head[0].inline, '/*hub*/')
})

test('内联客户端：包内 chunk 也走固件——首次按需取一个，之后命中本地库零请求', async () => {
  const shared = new Map()
  // 带 ui-react 的图：它的五个 chunk 在真实浏览器里就是这种 URL。
  const boot = {
    release: { version: '9.9.9' },
    entries: [{ id: '@deepseek-ai/dsh-client-ui-react', rev: 'r-react' }, { id: 'b', rev: 'r-b' }],
    batches: [{ phase: 'application', url: 'plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x', rev: 'batch-x', entries: ['@deepseek-ai/dsh-client-ui-react', 'b'] }],
  }
  const cold = makeSandbox(boot, shared)
  // 先让 boot 图里两个主包都进库（模拟一次正常启动）。
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x')
  assert.equal(cold.calls.fetch, 1)
  // 包内 chunk：URL 上的 rev 是该包自己的 rev（与主包一致）。
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=r-react')
  assert.equal(cold.calls.fetch, 2, 'chunk 第一次要按需取')
  assert.deepEqual(cold.calls.bodies[1].ids, ['@deepseek-ai/dsh-client-ui-react/client.react.js'])
  assert.equal(cold.head.at(-1).inline, '/*chunk:@deepseek-ai/dsh-client-ui-react/client.react.js*/')
  // 同一个 chunk 再来：命中本地库，不发请求。
  const before = cold.calls.fetch
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=r-react')
  assert.equal(cold.calls.fetch, before, 'chunk 第二次必须零请求')
  assert.equal(cold.head.at(-1).inline, '/*chunk:@deepseek-ai/dsh-client-ui-react/client.react.js*/')
})

test('内联客户端：同时点名的多个 chunk 合并成一次请求（不预取没被点名的块）', async () => {
  const shared = new Map()
  const boot = {
    release: { version: '9.9.9' },
    entries: [{ id: '@deepseek-ai/dsh-client-ui-react', rev: 'r-react' }, { id: 'b', rev: 'r-b' }],
    batches: [{ phase: 'application', url: 'plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x', rev: 'batch-x', entries: ['@deepseek-ai/dsh-client-ui-react', 'b'] }],
  }
  const cold = makeSandbox(boot, shared)
  await cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x')
  assert.equal(cold.calls.fetch, 1)
  // 三个 chunk 并发点名（真实浏览器里 react 的五个块就是几乎同时到的）。
  const before = cold.calls.fetch
  await Promise.all([
    cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/dsh-client-ui-react/client.react.js?rev=r-react'),
    cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/dsh-client-ui-react/client.react-jsx-runtime.js?rev=r-react'),
    cold.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/dsh-client-ui-react/client.react-dom.js?rev=r-react'),
  ])
  assert.equal(cold.calls.fetch - before, 1, '三个并发 chunk 只能发一个 POST')
  assert.deepEqual([...cold.calls.bodies.at(-1).ids].sort(), [
    '@deepseek-ai/dsh-client-ui-react/client.react-dom.js',
    '@deepseek-ai/dsh-client-ui-react/client.react-jsx-runtime.js',
    '@deepseek-ai/dsh-client-ui-react/client.react.js',
  ])
  // 只取了被点名的那三个，没有预取同目录里其它块。
  assert.equal(cold.calls.bodies.at(-1).ids.length, 3)
  // 三个都执行了（顺序按到达顺序）。
  const inlines = cold.head.filter((h) => h.inline !== undefined).map((h) => h.inline).slice(-3).sort()
  assert.deepEqual(inlines, [
    '/*chunk:@deepseek-ai/dsh-client-ui-react/client.react-dom.js*/',
    '/*chunk:@deepseek-ai/dsh-client-ui-react/client.react-jsx-runtime.js*/',
    '/*chunk:@deepseek-ai/dsh-client-ui-react/client.react.js*/',
  ])
})

test('内联客户端：cache.match 有真实延迟时，并发 chunk 仍必须全部入批（queueMicrotask 会漏发）', async () => {
  const shared = new Map()
  const boot = {
    release: { version: '9.9.9' },
    entries: [{ id: '@deepseek-ai/dsh-client-ui-react', rev: 'r-react' }, { id: 'b', rev: 'r-b' }],
    batches: [{ phase: 'application', url: 'plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x', rev: 'batch-x', entries: ['@deepseek-ai/dsh-client-ui-react', 'b'] }],
  }
  // 手工装一个「慢」环境：cache.match 延迟一个宏任务，模拟真实浏览器的异步。
  const head = []
  const calls = { fetch: 0, bodies: [] }
  const slow = new Map(shared)
  const document = {
    createElement: () => ({ set textContent(v) { this._t = v }, set src(v) { this._s = v }, addEventListener() {}, remove() {} }),
    head: { appendChild(el) { if (el._s !== undefined) head.push({ src: el._s }); else head.push({ inline: el._t }) } },
  }
  const caches = { open: async () => ({
    match: async (k) => { await new Promise((r) => setTimeout(r, 0)); return slow.has(k) ? { text: async () => slow.get(k) } : undefined },
    put: async (k, r) => { slow.set(k, await r.text()) },
  }) }
  const fetch = async (url, init) => {
    calls.fetch += 1
    const body = JSON.parse(init.body); calls.bodies.push(body)
    const revFor = (id) => (boot.entries.find((r) => r.id === id) || {}).rev || `r-${id}`
    const items = body.ids.map((raw) => {
      const slash = raw.lastIndexOf('/'); const tail = slash > 0 ? raw.slice(slash + 1) : ''
      if (slash > 0 && /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(tail)) { const id = raw.slice(0, slash); return { id, fileName: tail, rev: revFor(id), body: `/*chunk:${raw}*/` } }
      return { id: raw, rev: revFor(raw), body: `/*${raw}*/` }
    })
    const header = JSON.stringify({ version: FIRMWARE_VERSION, items: items.map((i) => ({ id: i.id, rev: i.rev, len: Buffer.byteLength(i.body), ...(i.fileName === undefined ? {} : { fileName: i.fileName }) })) })
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(`${header}\n${items.map((i) => i.body).join('')}`).buffer }
  }
  const sandbox = { caches, document, fetch, __DSH_BOOT__: boot }
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', firmwareClientSource())(
    sandbox, caches, document, fetch, TextDecoder, class { constructor(b) { this._b = b } async text() { return this._b } }, setTimeout, decodeURIComponent,
  )
  await sandbox.__DSH_TRANSPORT__.loadBundle('plugins/??@deepseek-ai/dsh-client-ui-react/client.js,b/client.js&rev=batch-x')
  const before = calls.fetch
  const base = '@deepseek-ai/dsh-client-ui-react/'
  await Promise.all([
    sandbox.__DSH_TRANSPORT__.loadBundle(`plugins/${base}client.react.js?rev=r-react`),
    sandbox.__DSH_TRANSPORT__.loadBundle(`plugins/${base}client.react-jsx-runtime.js?rev=r-react`),
    sandbox.__DSH_TRANSPORT__.loadBundle(`plugins/${base}client.react-dom.js?rev=r-react`),
    sandbox.__DSH_TRANSPORT__.loadBundle(`plugins/${base}client.react-dom-client.js?rev=r-react`),
    sandbox.__DSH_TRANSPORT__.loadBundle(`plugins/${base}client.react-virtual.js?rev=r-react`),
  ])
  const sent = calls.bodies.slice(before).flatMap((b) => b.ids).sort()
  assert.equal(calls.fetch - before, 1, '五个并发 chunk 只能发一个 POST')
  assert.equal(sent.length, 5, '五个 chunk 必须全部发出（不能有任何一个漏发后回退网络）')
  for (const name of ['react.js', 'react-jsx-runtime.js', 'react-dom.js', 'react-dom-client.js', 'react-virtual.js']) {
    assert.ok(sent.includes(`${base}client.${name}`), `${name} 必须在同一个请求里`)
  }
  assert.equal(head.filter((h) => h.src !== undefined).length, 0, '不应回退到 <script src>')
})

test('内联客户端：不是 combo / 请求失败 / 帧坏掉时退回普通 <script src>', async () => {
  const shared = new Map()
  const env = makeSandbox(BOOT3, shared)
  // 普通静态资源（非 chunk、非 combo）不归固件管。
  await env.sandbox.__DSH_TRANSPORT__.loadBundle('plugins/@deepseek-ai/x/assets/logo.svg')
  assert.equal(env.head.at(-1).src, 'plugins/@deepseek-ai/x/assets/logo.svg')

  // 请求失败：退回普通加载（页面照旧能开）。
  const failing = makeSandbox(BOOT3, shared)
  const brokenSource = firmwareClientSource()
  const sandbox2 = { caches: failing.sandbox.caches, document: failing.sandbox.document, fetch: async () => ({ ok: false, status: 503 }), __DSH_BOOT__: BOOT3 }
  new Function('globalThis', 'caches', 'document', 'fetch', 'TextDecoder', 'Response', 'setTimeout', 'decodeURIComponent', brokenSource)(
    sandbox2, sandbox2.caches, sandbox2.document, sandbox2.fetch, TextDecoder,
    class { async text() { return '' } }, setTimeout, decodeURIComponent,
  )
  await sandbox2.__DSH_TRANSPORT__.loadBundle('plugins/??a/client.js&rev=r-a')
  // 拿不到字节时绝不能执行半截脚本：必须出现 <script src> 回退。
  assert.equal(failing.head.filter((h) => h.src !== undefined).length, 1, '失败时必须退回普通 <script src>')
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
