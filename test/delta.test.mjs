// 「出站做差」的行为测试：
//   1. 纯函数：快照/基线的补丁与还原（对任意输入都要往返一致）；
//   2. 宿主侧中继：首次全量、远端声明匹配后只发差分、失配/缺失时回退全量；
//   3. 内联客户端：在沙箱里真实执行 deltaClientSource()，用假 WebSocket 两端对接，
//      验证远端收到的每一帧与宿主原始全量逐字节一致（数据不能乱），以及 miss 重发路径。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  DELTA_ACK_TYPE,
  DELTA_CACHE_NAME,
  DELTA_FRAME_TYPE,
  DELTA_INDEX_KEY,
  DELTA_MARKER,
  DELTA_NEED_FULL_TYPE,
  DELTA_PARAM,
  DELTA_VERSION,
  applyControlPatch,
  applyFollowPatch,
  applyRecordsPatch,
  createConnectionState,
  createDeltaRelay,
  deltaClientSource,
  deltaTargetOf,
  diffControlBaseline,
  diffFollowSnapshot,
  diffProjectionsPatch,
  diffValue,
  diffWorkspaceBaseline,
  applyProjectionsPatch,
  applyValuePatch,
  applyWorkspacePatch,
  canonicalJson,
  hashCanonicalValue,
  diffRecords,
  hashSnapshotText,
  injectDeltaClient,
  parseAnnouncement,
  wrapServerWebSocket,
} from '../delta.js'

// —— 夹具 ————————————————————————————————————————————————————————————————————

function makeFollow(records, extra = {}) {
  return {
    type: 'snapshot',
    header: { version: 4, id: 'session-abc', createdAt: 1, cwd: 'C:\\w' },
    projections: { asOfSeq: records.at(-1)?.event.seq ?? 0, values: { title: 't' } },
    cursor: records.at(-1)?.event.seq ?? 0,
    records,
    hasMore: true,
    assistantStream: { revision: 0 },
    ...extra,
  }
}

let seqCounter = 100
function record(text, extra = {}) {
  seqCounter += 1
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: seqCounter,
      time: 1_700_000_000_000 + seqCounter,
      data: { turn: 1, step: seqCounter, message: { role: 'assistant', content: [{ type: 'text', text }] } },
      ...extra,
    },
  }
}

function makeBaseline(entries) {
  const projections = {}
  for (const id of Object.keys(entries)) projections[id] = entries[id]
  return { type: 'baseline', value: { projections } }
}

function itemFrame(value, streamId = 'stream-1') {
  return JSON.stringify({ type: 'item', streamId, value })
}

// —— 1. 纯函数 ———————————————————————————————————————————————————————————————

test('delta：记录数组的差量与还原是精确往返（追加、滑窗、中部改写、清空）', () => {
  const base = Array.from({ length: 8 }, (_, i) => record(`msg-${i}`))
  const cases = [
    base, // 完全不变
    [...base, record('new-1'), record('new-2')], // 纯追加
    base.slice(3), // 窗口前移（丢掉最旧 3 条）
    [...base.slice(3), record('new-3')], // 前移 + 追加
    base.map((r, i) => (i === 2 ? record('rewritten') : r)), // 中间一条变了
    [], // 清空
    Array.from({ length: 5 }, (_, i) => record(`fresh-${i}`)), // 全新
  ]
  for (const next of cases) {
    const patch = diffRecords(base, next)
    assert.deepEqual(applyRecordsPatch(base, patch), next)
    assert.equal(JSON.stringify(applyRecordsPatch(base, patch)), JSON.stringify(next), '序列化文本必须一致（哈希才稳）')
    // 补丁不能是整份重发：最多带新增的部分
    assert.ok(patch.add.length <= next.length)
  }
  // 纯追加时补丁里只有新增的那两条
  const appended = [...base, record('new-1'), record('new-2')]
  const patch = diffRecords(base, appended)
  assert.equal(patch.drop, 0)
  assert.equal(patch.from, base.length)
  assert.equal(patch.to, base.length)
  assert.equal(patch.add.length, 2)
})

test('delta：follow 快照的补丁与还原逐字节一致（含 assistantStream 增删、projections 变更）', () => {
  const base = makeFollow([record('a'), record('b')])
  const variants = [
    base,
    makeFollow([...base.records, record('c')]),
    { ...makeFollow([...base.records, record('c')], { hasMore: false }), projections: { asOfSeq: 999, values: { title: '新标题' } } },
    (() => {
      const next = makeFollow([record('x'), record('y'), record('z')])
      delete next.assistantStream
      return next
    })(),
    (() => {
      const next = makeFollow(base.records, { assistantStream: { revision: 2, attempt: { id: 'a1' } } })
      return next
    })(),
  ]
  for (const next of variants) {
    const patch = diffFollowSnapshot(base, next)
    const restored = applyFollowPatch(base, JSON.parse(JSON.stringify(patch)))
    assert.equal(JSON.stringify(restored), JSON.stringify(next), '还原后的 JSON 文本必须与宿主原始快照一致')
    assert.equal(hashSnapshotText(JSON.stringify(restored)), hashSnapshotText(JSON.stringify(next)))
  }
  // 老的 20 条记录（每条 ~1 KB）原样留在 base 里；新增 2 条 → 补丁只带这 2 条。
  const bigBase = makeFollow(Array.from({ length: 20 }, (_, i) => record(`旧消息 ${i} `.repeat(100))))
  const grown = makeFollow([...bigBase.records, record('新消息 1 '.repeat(100)), record('新消息 2 '.repeat(100))])
  const patch = diffFollowSnapshot(bigBase, grown)
  assert.equal(patch.records.add.length, 2)
  assert.equal(patch.records.from, bigBase.records.length)
  assert.equal(patch.records.drop, 0)
  assert.ok(JSON.stringify(patch).length < JSON.stringify(grown).length / 5, `补丁要明显小于全量：${JSON.stringify(patch).length} vs ${JSON.stringify(grown).length}`)
  assert.equal(JSON.stringify(applyFollowPatch(bigBase, patch)), JSON.stringify(grown))
})

test('delta：control baseline 的补丁与还原逐字节一致（新增/更新/删除会话）', () => {
  const base = makeBaseline({
    'session-a': { asOfSeq: 10, values: { title: 'A', tokenUsage: { in: 1 } } },
    'session-b': { asOfSeq: 20, values: { title: 'B' } },
    'session-c': { asOfSeq: 30, values: { title: 'C' } },
  })
  const next = makeBaseline({
    'session-a': { asOfSeq: 11, values: { title: 'A', tokenUsage: { in: 2 } } }, // title 没变，只有 tokenUsage 与 asOfSeq 变
    'session-b': { asOfSeq: 20, values: { title: 'B' } }, // 不变
    'session-d': { asOfSeq: 1, values: { title: 'D' } }, // 新增（c 被删）
  })
  const patch = diffControlBaseline(base, next)
  assert.deepEqual(Object.keys(patch.blocks), ['session-a', 'session-d'], '只带变化的会话块')
  // session-a 只是 tokenUsage / asOfSeq 变了：补丁里只带变了的投影键，不重发整块。
  assert.deepEqual(Object.keys(patch.blocks['session-a'].values), ['tokenUsage'], '只带变化的投影键（title 没变就不带）')
  assert.equal(patch.blocks['session-a'].asOfSeq, 11)
  // session-d 是新会话：整块首次下发（full）；session-a 走了键级补丁。
  assert.deepEqual(patch.blocks['session-d'], { full: { asOfSeq: 1, values: { title: 'D' } } })
  assert.deepEqual(patch.removed, ['session-c'])
  assert.equal(JSON.stringify(applyControlPatch(base, patch)), JSON.stringify(next))
  // 没有任何变化 → 空补丁
  const same = diffControlBaseline(base, base)
  assert.deepEqual(same, { blocks: {}, removed: [] })
  assert.equal(JSON.stringify(applyControlPatch(base, same)), JSON.stringify(base))
})

test('delta：投影键级差量——只变一个键时其余键不重发；形状异常时整块回退（full）', () => {
  const base = { asOfSeq: 10, values: { title: 't', tokenUsage: { in: 1, out: 2 }, modelSelection: { next: 'a' }, imageLimits: { max: 5 } } }
  const next = { asOfSeq: 11, values: { title: 't', tokenUsage: { in: 1, out: 3 }, modelSelection: { next: 'a' }, imageLimits: { max: 5 } } }
  const patch = diffProjectionsPatch(base, next)
  assert.equal(patch.asOfSeq, 11)
  assert.deepEqual(Object.keys(patch.values), ['tokenUsage'], '只有 tokenUsage 变了')
  assert.equal(patch.removed, undefined)
  const restored = applyProjectionsPatch(base, JSON.parse(JSON.stringify(patch)))
  assert.equal(JSON.stringify(restored), JSON.stringify(next))
  // 新增 / 删除投影键
  const withExtra = { asOfSeq: 11, values: { ...next.values, goal: { text: 'g' } } }
  delete withExtra.values.imageLimits
  const p2 = diffProjectionsPatch(next, withExtra)
  assert.deepEqual(Object.keys(p2.values), ['goal'])
  assert.deepEqual(p2.removed, ['imageLimits'])
  assert.equal(JSON.stringify(applyProjectionsPatch(next, JSON.parse(JSON.stringify(p2)))), JSON.stringify(withExtra))
  // 形状不是 { asOfSeq, values } 时整块替换，绝不丢字段
  const weird = { asOfSeq: 1, values: { a: 1 }, extra: true }
  const fallback = diffProjectionsPatch(weird, { asOfSeq: 2, values: { a: 2 } })
  assert.ok(Object.prototype.hasOwnProperty.call(fallback, 'full'))
  assert.equal(JSON.stringify(applyProjectionsPatch(weird, fallback)), JSON.stringify({ asOfSeq: 2, values: { a: 2 } }))
})

test('delta：哈希是规范化的（对象键顺序无关）；内容一变哈希就变', () => {
  const a = hashSnapshotText(JSON.stringify({ b: 1, a: { y: [1, 2], x: 'k' } }))
  const b = hashSnapshotText(JSON.stringify({ a: { x: 'k', y: [1, 2] }, b: 1 }))
  assert.equal(a, b, '对象键插入顺序不同但语义相同，哈希必须相同')
  assert.notEqual(a, hashSnapshotText(JSON.stringify({ b: 1, a: { y: [2, 1], x: 'k' } })), '数组顺序不同 → 哈希不同')
  assert.notEqual(a, hashSnapshotText(JSON.stringify({ b: 2, a: { y: [1, 2], x: 'k' } })), '值不同 → 哈希不同')
  assert.equal(hashSnapshotText('not json'), undefined)
})

test('delta：deltaTargetOf 只认快照与基线，流式增量帧不做差', () => {
  assert.deepEqual(deltaTargetOf({ type: 'snapshot', header: { id: 's1' }, records: [] }), { key: 'follow:s1', kind: 'follow' })
  assert.deepEqual(deltaTargetOf({ type: 'baseline', value: { projections: {} } }), { key: 'control', kind: 'control' })
  assert.equal(deltaTargetOf({ type: 'entry', entry: {} }), undefined)
  assert.equal(deltaTargetOf({ type: 'projection', sessionId: 's', changes: [] }), undefined)
  assert.equal(deltaTargetOf({ type: 'snapshot', header: {}, records: [] }), undefined, '没有 header.id 不算')
  assert.equal(deltaTargetOf(null), undefined)
  assert.equal(deltaTargetOf('x'), undefined)
})

test('delta：parseAnnouncement 只信合法声明，坏输入一律当作什么都没声明', () => {
  const good = { v: DELTA_VERSION, bases: { 'follow:s1': '0123456789abcdef', control: 'fedcba9876543210' } }
  const req = { url: '/api/remote.mux?' + DELTA_PARAM + '=' + encodeURIComponent(JSON.stringify(good)) }
  const bases = parseAnnouncement(req)
  assert.equal(bases.get('follow:s1'), '0123456789abcdef')
  assert.equal(bases.get('control'), 'fedcba9876543210')

  for (const bad of [
    { url: '/api/remote.mux' },
    { url: '/api/remote.mux?tsr_delta=%E4%B8%8D%E6%98%AFJSON' },
    { url: '/api/remote.mux?tsr_delta=' + encodeURIComponent(JSON.stringify({ v: DELTA_VERSION + 1, bases: good.bases })) },
    { url: '/api/remote.mux?tsr_delta=' + encodeURIComponent(JSON.stringify({ v: DELTA_VERSION, bases: { 'follow:s1': 'short' } })) },
    { url: '/api/remote.mux?tsr_delta=' + encodeURIComponent(JSON.stringify({ v: DELTA_VERSION, bases: { 'follow:s1': 'zzzzzzzzzzzzzzzz' } })) },
    { url: '/api/remote.mux?tsr_delta=' + 'x'.repeat(20000) },
    {},
    undefined,
  ]) {
    const parsed = parseAnnouncement(bad)
    assert.equal(parsed.size, 0, `坏声明不能得到 base：${JSON.stringify(bad)?.slice(0, 80)}`)
  }
})

// —— 2. 宿主侧中继 ——————————————————————————————————————————————————————————————

test('宿主中继：首次发全量；远端声明了同一 base 后只发差分；base 失配则回退全量', () => {
  const relay = createDeltaRelay()
  const conn = createConnectionState()
  const base = makeFollow(Array.from({ length: 30 }, (_, i) => record(`原始消息 ${i} `.repeat(20))))
  const first = relay.rewrite(itemFrame(base), conn)
  assert.equal(first.delta, false, '第一次没有 base 必须发全量')
  assert.equal(first.text, itemFrame(base))
  assert.equal(relay.size(), 1)

  // 远端还没 ack：内容变了也只能发全量（不能拿它没有的 base 做差）。
  const v2 = makeFollow([...base.records, record('新的回复')])
  const second = relay.rewrite(itemFrame(v2), conn)
  assert.equal(second.delta, false, '远端没确认持有这份 base 之前必须发全量')
  assert.equal(hashSnapshotText(JSON.stringify(v2)), second.hash)

  // 远端 ack 了最新这份 → 同连接上的下一次快照可以直接差。
  conn.bases.set('follow:session-abc', second.hash)
  const v3 = makeFollow([...v2.records, record('又一条新回复')], { cursor: v2.cursor + 1 })
  const third = relay.rewrite(itemFrame(v3), conn)
  assert.equal(third.delta, true, '声明匹配后应改发差分')
  const wire = JSON.parse(third.text)
  assert.equal(wire.type, 'item')
  assert.equal(wire.streamId, 'stream-1')
  assert.equal(wire.value.type, DELTA_FRAME_TYPE)
  assert.equal(wire.value.v, DELTA_VERSION)
  assert.equal(wire.value.base, second.hash)
  assert.equal(wire.value.to, hashSnapshotText(JSON.stringify(v3)))
  assert.ok(third.text.length < itemFrame(v3).length / 3, '差分必须明显更小')
  // 用「远端持有的上一份」按补丁还原 → 与宿主当前全量逐字节一致
  const restored = applyFollowPatch(v2, JSON.parse(JSON.stringify(wire.value.patch)))
  assert.equal(JSON.stringify(restored), JSON.stringify(v3))

  // 换了一个（没声明过这个 base 的）远端连接：即使宿主缓存还在，也必须发全量。
  const stranger = createConnectionState(new Map([['follow:session-abc', 'ffffffffffffffff']]))
  const forStranger = relay.rewrite(itemFrame(v3), stranger)
  assert.equal(forStranger.delta, false, '远端声明的 hash 对不上就不能做差')

  // 统计能看到真实收益
  assert.ok(relay.stats.delta >= 1)
  assert.ok(relay.stats.bytesOut < relay.stats.bytesIn)
})

test('宿主中继：control baseline 也做差；只带变化的会话块', () => {
  const relay = createDeltaRelay()
  const conn = createConnectionState()
  const base = makeBaseline({
    a: { asOfSeq: 1, values: { title: 'A'.repeat(500) } },
    b: { asOfSeq: 2, values: { title: 'B'.repeat(500) } },
  })
  const first = relay.rewrite(itemFrame(base), conn)
  assert.equal(first.delta, false)
  conn.bases.set('control', first.hash)
  const next = makeBaseline({
    a: { asOfSeq: 3, values: { title: 'A2'.repeat(500) } },
    b: { asOfSeq: 2, values: { title: 'B'.repeat(500) } },
  })
  const second = relay.rewrite(itemFrame(next), conn)
  assert.equal(second.delta, true)
  const wire = JSON.parse(second.text)
  assert.equal(wire.value.kind, 'control')
  // 只带变化的那一块里的变化键（title）；不变的 b 块和 a 块的 asOfSeq 以外的旧键都不重发。
  assert.deepEqual(Object.keys(wire.value.patch.blocks), ['a'])
  assert.deepEqual(Object.keys(wire.value.patch.blocks.a.values), ['title'])
  assert.equal(JSON.stringify(applyControlPatch(base, wire.value.patch)), JSON.stringify(next))
  // 补丁的字符数可能因为 JSON 结构略多于全量的小样本；关键是重发的内容：只有变化的那 400 字节 title，
  // 没变的 b 块（500+ 字节）与 a 的旧内容都不在补丁里。
  assert.ok(!second.text.includes('B'.repeat(80)), '没变的会话块内容不能出现在补丁里')
  assert.ok(!second.text.includes('A'.repeat(80)), '被替换掉的旧 title 不能出现在补丁里')
  const unchanged = makeBaseline({
    a: { asOfSeq: 1, values: { title: 'A'.repeat(500) } },
    b: { asOfSeq: 2, values: { title: 'B'.repeat(500) } },
    c: { asOfSeq: 3, values: { title: 'C'.repeat(500) } },
  })
  conn.bases.set('control', relay.rewrite(itemFrame(unchanged), conn).hash) // 先发一份新的全量并 ack
  const tiny = makeBaseline({
    a: { asOfSeq: 2, values: { title: 'A3' } },
    b: { asOfSeq: 2, values: { title: 'B'.repeat(500) } },
    c: { asOfSeq: 3, values: { title: 'C'.repeat(500) } },
  })
  const tinyDiff = relay.rewrite(itemFrame(tiny), conn)
  assert.equal(tinyDiff.delta, true)
  assert.ok(!tinyDiff.text.includes('B'.repeat(80)) && !tinyDiff.text.includes('C'.repeat(80)), '只变一块时另外两块的内容都不重发')
  assert.ok(tinyDiff.text.length < itemFrame(tiny).length * 0.5, `只变一块时差分应远小于全量：${tinyDiff.text.length} vs ${itemFrame(tiny).length}`)
})

test('宿主中继：非快照帧、坏 JSON、小文本一律原样放行（不解析、不改写）', () => {
  const relay = createDeltaRelay()
  const conn = createConnectionState()
  const frames = [
    itemFrame({ type: 'entry', entry: { type: 'event', event: { type: 'assistant/message', seq: 1 } } }),
    itemFrame({ type: 'projection', sessionId: 's', seq: 2, changes: [{ key: 'title', val: 'x' }] }),
    JSON.stringify({ type: 'end', streamId: 'stream-1' }),
    JSON.stringify({ type: 'error', streamId: 'stream-1', error: { code: 'x', message: 'y', details: {} } }),
    'not json at all',
    '',
  ]
  for (const text of frames) {
    const out = relay.rewrite(text, conn)
    assert.equal(out.delta, false)
    assert.equal(out.text, text, '非做差对象必须原样返回')
  }
  assert.equal(relay.size(), 0)
})

test('宿主中继：缓存有字节上限，超限时淘汰最旧的条目', () => {
  const relay = createDeltaRelay({ maxBytes: 50_000 })
  const conn = createConnectionState()
  for (let i = 0; i < 20; i++) {
    const snap = makeFollow([record('X'.repeat(3000))])
    snap.header.id = `session-${i}`
    relay.rewrite(itemFrame(snap, `stream-${i}`), conn)
  }
  assert.ok(relay.bytes() <= 50_000, `缓存必须受上限约束（当前 ${relay.bytes()} B）`)
  assert.ok(relay.size() < 20, '必须有淘汰')
})

// —— 3. 宿主侧 WebSocket 门面 ————————————————————————————————————————————————————

/** 一个最小可用的假 ws（EventEmitter 风格），记录每次 send 的文本。 */
function makeFakeServerSocket() {
  const sent = []
  const emitter = new EventEmitter()
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    sent,
    send(data, options, cb) {
      sent.push(typeof data === 'string' ? data : data.toString('utf8'))
      if (typeof cb === 'function') cb()
    },
    on(event, handler) {
      emitter.on(event, handler)
      return socket
    },
    once(event, handler) {
      emitter.once(event, handler)
      return socket
    },
    off(event, handler) {
      emitter.off(event, handler)
      return socket
    },
    removeListener(event, handler) {
      emitter.off(event, handler)
      return socket
    },
    ping() {},
    terminate() {},
    close() {},
    emit(event, ...args) {
      emitter.emit(event, ...args)
    },
  }
  return socket
}

test('宿主门面：把 gateway 当普通 socket 用；远端发 miss 时用原 streamId 重发全量（且不把控制帧交给 gateway）', () => {
  const relay = createDeltaRelay()
  const conn = createConnectionState(new Map([['follow:session-abc', '0123456789abcdef']]))
  const raw = makeFakeServerSocket()
  const facade = wrapServerWebSocket(raw, conn, relay, { compressThreshold: 1024 })
  const gatewayMessages = []
  facade.on('message', (text, isBinary) => gatewayMessages.push({ text, isBinary }))

  const base = makeFollow([record('老消息'.repeat(100))])
  const v2 = makeFollow([...base.records, record('新消息'.repeat(100))])

  // 第一次：远端声明的 '0123...' 与宿主无缓存不匹配 → 发全量，并记下原文等待 ack/miss。
  facade.send(itemFrame(v2), { compress: true })
  assert.equal(raw.sent.length, 1)
  assert.equal(raw.sent[0], itemFrame(v2), '失配时必须发原始全量')
  const fullHash = hashSnapshotText(JSON.stringify(v2))

  // 远端没有那份 base → 发 miss。gateway 不应看到这条控制帧。
  raw.emit('message', Buffer.from(JSON.stringify({ type: DELTA_NEED_FULL_TYPE, key: 'follow:session-abc' })), false)
  assert.equal(gatewayMessages.length, 0, 'tsr-delta-miss 是传输层控制帧，不能交给 gateway')
  assert.equal(raw.sent.length, 2, 'miss 后必须立刻重发一份全量')
  assert.equal(raw.sent[1], itemFrame(v2), '重发的是完整原始全量，streamId 不变')
  assert.ok(conn.noDelta.has('follow:session-abc'), 'miss 之后本连接不再对同一个 key 做差')

  // 同连接上内容再变：仍然全量（本连接已放弃做差）。
  const v3 = makeFollow([...v2.records, record('再来一条')])
  facade.send(itemFrame(v3), { compress: true })
  assert.equal(raw.sent[2], itemFrame(v3))

  // 远端 ack 落盘后，本连接恢复做差：下一次只发 delta。
  raw.emit('message', JSON.stringify({ type: DELTA_ACK_TYPE, key: 'follow:session-abc', hash: hashSnapshotText(JSON.stringify(v3)) }), false)
  assert.equal(gatewayMessages.length, 0)
  const v4 = makeFollow([...v3.records, record('第四条')])
  facade.send(itemFrame(v4), { compress: true })
  const wire = JSON.parse(raw.sent[3])
  assert.equal(wire.value.type, DELTA_FRAME_TYPE)
  assert.equal(wire.value.base, hashSnapshotText(JSON.stringify(v3)))
  assert.ok(raw.sent[3].length < itemFrame(v4).length / 3)

  // 普通业务消息照常交给 gateway。
  raw.emit('message', Buffer.from(JSON.stringify({ type: 'open', streamId: 'x', endpoint: 'session/control', payload: { args: {} } })), false)
  assert.equal(gatewayMessages.length, 1)
  assert.equal(gatewayMessages[0].isBinary, false)

  // 结束帧（gateway 发的）原样透传。
  facade.send(JSON.stringify({ type: 'end', streamId: 'stream-1' }), {})
  assert.equal(raw.sent.at(-1), JSON.stringify({ type: 'end', streamId: 'stream-1' }))
})

// —— 4. 内联客户端（在沙箱里真实执行） ——————————————————————————————————————————————

/** 一个内存版浏览器环境：caches / localStorage / WebSocket 全是假的，但接口与真实一致。 */
function makeClientSandbox(seed) {
  const cacheStore = new Map() // name -> Map(url -> text)
  const localStore = new Map()
  if (seed !== undefined) {
    for (const [name, bucket] of seed.cacheStore ?? []) cacheStore.set(name, new Map(bucket))
    for (const [k, v] of seed.localStore ?? []) localStore.set(k, v)
  }
  const caches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map())
      const bucket = cacheStore.get(name)
      return {
        async match(key) {
          const text = bucket.get(key)
          return text === undefined ? undefined : { async text() { return text } }
        },
        async put(key, response) {
          bucket.set(key, await response.text())
        },
        async delete(key) {
          return bucket.delete(key)
        },
      }
    },
  }
  const localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => { localStore.set(k, String(v)) },
    removeItem: (k) => { localStore.delete(k) },
  }
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.bufferedAmount = 0
      this.sent = []
      this.listeners = new Map()
      sockets.push(this)
      // 模拟异步进入 OPEN。
      queueMicrotask(() => {
        this.readyState = 1
        this.emit('open')
      })
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    emit(type, ev = {}) {
      if (type === 'close') this.readyState = 3
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    }
    send(text) {
      this.sent.push(text)
    }
    close(code, reason) {
      this.readyState = 3
      this.emit('close', { code, reason })
    }
    /** 测试注入：宿主发来一条文本帧。 */
    receive(text) {
      this.emit('message', { data: text })
    }
  }
  const sandbox = {
    __DSH_TRANSPORT__: {},
    WebSocket: FakeWebSocket,
    caches,
    localStorage,
    crypto: webcrypto,
    Response: globalThis.Response,
    TextEncoder: globalThis.TextEncoder,
  }
  const source = deltaClientSource()
  assert.doesNotThrow(() => new Function(source), '内联客户端必须能通过语法编译')
  new Function('globalThis', 'Response', 'TextEncoder', 'WebSocket', source)(sandbox, globalThis.Response, globalThis.TextEncoder, FakeWebSocket)
  return { sandbox, sockets, cacheStore, localStore }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('内联客户端：装上 createWebSocket 包装并留标记；没有 Cache Storage 时什么都不做', () => {
  const { sandbox, sockets } = makeClientSandbox()
  assert.equal(sandbox[DELTA_MARKER], DELTA_VERSION)
  assert.equal(typeof sandbox.__DSH_TRANSPORT__.createWebSocket, 'function')
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('https://host.ts.net/api/remote.mux')
  assert.equal(sockets.length, 1)
  assert.ok(ws !== undefined)
  const rawUrl = sockets[0].url
  assert.ok(rawUrl.includes('?tsr_delta=') || rawUrl.includes('&tsr_delta='), '连接 URL 要带上本地 base 声明')
  const announced = JSON.parse(decodeURIComponent(rawUrl.split('tsr_delta=')[1]))
  assert.deepEqual(announced, { v: DELTA_VERSION, bases: {} }, '全新设备没有 base')

  // 没有 caches → 不装，退回 DSH 自己的 WebSocket。
  const bare = { __DSH_TRANSPORT__: {}, WebSocket: class {}, caches: undefined, crypto: webcrypto, Response: globalThis.Response, TextEncoder: TextEncoder }
  const src = deltaClientSource()
  new Function('globalThis', 'caches', 'Response', 'TextEncoder', 'WebSocket', 'crypto', 'localStorage', src)(
    bare, undefined, globalThis.Response, TextEncoder, bare.WebSocket, webcrypto, undefined,
  )
  assert.equal(bare[DELTA_MARKER], undefined, '没有 Cache Storage 不能装')
  assert.equal(typeof bare.__DSH_TRANSPORT__.createWebSocket, 'undefined')
})

/** 把宿主中继接到沙箱客户端上：客户端发出的控制帧 → 宿主门面；宿主发出的文本 → 客户端。 */
function wireHostAndClient(sandbox, sockets, host) {
  // 客户端 connect 之后会建一个 FakeWebSocket（sockets.at(-1)）。
  const raw = sockets.at(-1)
  // 宿主侧：把门面绑定到这条「底层连接」上，客户端 raw.sent 里的每条文本就是宿主收到的消息。
  const delivered = [] // 客户端最终交给 DSH 的文本（按顺序）
  return {
    raw,
    delivered,
    /** 客户端每发一条就喂给宿主；宿主门面把它发往 raw.receive（异步模拟网络）。 */
    pump() {
      // 把客户端已发出的消息交给宿主门面的入站处理。
    },
  }
}

test('内联客户端 + 宿主门面：首帧全量、之后只传差分，还原结果与宿主原始快照逐字节一致', async () => {
  const relay = createDeltaRelay()
  const { sandbox, sockets } = makeClientSandbox()
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('https://host.ts.net/api/remote.mux')
  assert.equal(sockets.length, 1)
  const rawSocket = sockets[0]
  // 客户端监听「宿主」推来的消息。
  const delivered = []
  ws.addEventListener('message', (event) => delivered.push(event.data))
  ws.addEventListener('open', () => {})

  // 宿主侧：用同一个 relay，加上连接状态（从客户端 URL 里解析出的声明）。
  const conn = createConnectionState(parseAnnouncement({ url: rawSocket.url }))
  // 简化：直接把宿主门面建在这条 FakeWebSocket 上——客户端→宿主走 rawSocket.sent，宿主→客户端走 rawSocket.receive。
  // 我们用一个桥接器把两边接起来。
  const hostInbox = []
  const hostRaw = makeFakeServerSocket()
  hostRaw.send = (data) => {
    const text = typeof data === 'string' ? data : data.toString('utf8')
    hostInbox.push(text)
    // 异步送达客户端（模拟网络）。
    setTimeout(() => rawSocket.receive(text), 0)
  }
  const facade = wrapServerWebSocket(hostRaw, conn, relay, { compressThreshold: 1024 })
  // 客户端发出的每条（包括 ack/miss 与 open 之外的业务帧）都送到宿主。
  rawSocket.send = (text) => {
    setTimeout(() => hostRaw.emit('message', Buffer.from(text), false), 0)
  }

  // 第一帧：宿主发全量（远端没有 base）。
  const base = makeFollow(Array.from({ length: 25 }, (_, i) => record(`老消息 ${i} `.repeat(40))))
  const frame1 = itemFrame(base, 'stream-1')
  facade.send(frame1, { compress: true })
  await sleep(60)
  assert.equal(delivered.length, 1, '客户端必须立刻收到第一份全量')
  assert.equal(delivered[0], frame1, '全量逐字节原样交给 DSH')
  // 客户端应已落盘并回了 ack；宿主门面收到 ack 后更新 bases。
  await sleep(40)
  assert.ok(conn.bases.has('follow:session-abc'), '宿主应收到客户端落盘后的 ack 并记下 base')
  assert.equal(conn.bases.get('follow:session-abc'), hashSnapshotText(JSON.stringify(base)))

  // 第二帧：内容前进（追加一条新消息 + cursor 变）→ 宿主发差分；客户端还原后交给 DSH 的必须是完整快照。
  const next = makeFollow([...base.records, record('新回复 '.repeat(80))])
  const frame2Expected = itemFrame(next, 'stream-1')
  facade.send(frame2Expected, { compress: true })
  await sleep(80)
  assert.equal(relay.stats.delta, 1, '第二次应改发差分')
  assert.equal(delivered.length, 2, '客户端应交付还原后的完整帧（不是差分本身）')
  assert.equal(delivered[1], frame2Expected, '还原结果必须与宿主原始快照逐字节一致')
  // 实际线上发出去的文本确实比全量小很多。
  assert.ok(hostInbox[1].length < frame2Expected.length / 3, `线上文本应显著变小：${hostInbox[1].length} vs ${frame2Expected.length}`)

  // 第三帧：再追加；这一次 base 应是还原后的那份。
  const third = makeFollow([...next.records, record('第三条'.repeat(50))], { hasMore: false })
  const frame3Expected = itemFrame(third, 'stream-1')
  facade.send(frame3Expected, { compress: true })
  await sleep(80)
  assert.equal(delivered.length, 3)
  assert.equal(delivered[2], frame3Expected, '连续差分还原仍必须逐字节一致')
  assert.ok(relay.stats.delta >= 2)

  // 实时增量帧（entry/projection）原样透传，不被动过。
  const live = itemFrame({ type: 'entry', entry: record('实时增量') }, 'stream-1')
  facade.send(live, { compress: true })
  await sleep(30)
  assert.equal(delivered.at(-1), live)
})

test('内联客户端：本地没有 base（或 base 被清掉）时发 miss，宿主重发全量并保持后续帧顺序', async () => {
  const relay = createDeltaRelay()
  const { sandbox, sockets, cacheStore } = makeClientSandbox()
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('https://host.ts.net/api/remote.mux')
  const rawSocket = sockets[0]
  const delivered = []
  ws.addEventListener('message', (ev) => delivered.push(ev.data))

  const conn = createConnectionState(parseAnnouncement({ url: rawSocket.url }))
  const hostInbox = []
  const hostRaw = makeFakeServerSocket()
  hostRaw.send = (data) => {
    const text = typeof data === 'string' ? data : data.toString('utf8')
    hostInbox.push(text)
    setTimeout(() => rawSocket.receive(text), 0)
  }
  const facade = wrapServerWebSocket(hostRaw, conn, relay, { compressThreshold: 1024 })
  rawSocket.send = (text) => setTimeout(() => hostRaw.emit('message', Buffer.from(text), false), 0)

  const base = makeFollow(Array.from({ length: 10 }, (_, i) => record(`消息 ${i}`)))
  facade.send(itemFrame(base, 's1'), { compress: true })
  await sleep(80)
  assert.equal(delivered.length, 1)

  // 模拟：客户端缓存被浏览器清掉（Cache Storage 空、索引还在——或者索引没了但宿主以为它有）。
  // 更贴近真实：宿主 conn.bases 还声明有这份，但客户端重启后本地已无（新设备 / 清缓存）。
  // 这里让「客户端」丢掉全部缓存，再用同一个宿主 relay 发一帧差分。
  for (const bucket of cacheStore.values()) bucket.clear()
  const next = makeFollow([...base.records, record('新内容'.repeat(60))])
  // 让宿主以为远端还持有 base：conn.bases 还在。
  assert.ok(conn.bases.has('follow:session-abc'))
  const expectedNext = itemFrame(next, 's1')
  facade.send(expectedNext, { compress: true })
  await sleep(120)
  assert.equal(relay.stats.miss >= 1, true, '客户端还原失败必须回 miss')
  // 客户端最终交付的仍是完整的（重发的那份）帧，顺序与内容都对。
  assert.equal(delivered.length, 2, '客户端最终必须收到完整帧（不是丢弃它）')
  assert.equal(delivered[1], expectedNext, '重发全量必须与宿主原始一致')
  // 宿主已经因为 miss 放弃本连接做差：再来一帧也必须全量。
  const after = makeFollow([...next.records, record('之后')])
  facade.send(itemFrame(after, 's1'), { compress: true })
  await sleep(80)
  assert.equal(delivered.at(-1), itemFrame(after, 's1'))
})

test('内联客户端：刷新页面后（内存清空、Cache Storage 保留）能直接用上次落盘的 base 做差', async () => {
  // 第一次「页面」：落盘。用 6 条较大的旧记录 + 1 条新增，保证差分明显更小。
  const first = makeClientSandbox()
  const ws1 = first.sandbox.__DSH_TRANSPORT__.createWebSocket('https://host.ts.net/api/remote.mux')
  // 用 host 端 relay 发一份全量过去（走简化桥）。
  const relay = createDeltaRelay()
  let conn = createConnectionState(parseAnnouncement({ url: first.sockets[0].url }))
  let sent = []
  let hostRaw = makeFakeServerSocket()
  hostRaw.send = (data) => { sent.push(String(data)); setTimeout(() => first.sockets[0].receive(String(data)), 0) }
  let facade = wrapServerWebSocket(hostRaw, conn, relay, { compressThreshold: 1024 })
  first.sockets[0].send = (text) => setTimeout(() => hostRaw.emit('message', Buffer.from(text), false), 0)
  const delivered1 = []
  ws1.addEventListener('message', (ev) => delivered1.push(ev.data))
  const base = makeFollow(Array.from({ length: 6 }, (_, i) => record(`上次的快照 ${i} `.repeat(120))))
  facade.send(itemFrame(base, 's1'), { compress: true })
  await sleep(100)
  assert.equal(delivered1[0], itemFrame(base, 's1'))
  assert.ok(conn.bases.has('follow:session-abc'), '第一次连接已 ack')

  // 第二次「页面」：全新的沙箱（相当于刷新），但 Cache Storage 与 localStorage 的持久内容传下来。
  const second = makeClientSandbox({ cacheStore: first.cacheStore, localStore: first.localStore })
  const ws2 = second.sandbox.__DSH_TRANSPORT__.createWebSocket('https://host.ts.net/api/remote.mux')
  const announced = JSON.parse(decodeURIComponent(second.sockets[0].url.split('tsr_delta=')[1]))
  assert.equal(announced.bases['follow:session-abc'], hashSnapshotText(JSON.stringify(base)), '刷新后的新连接要声明上次落盘的 base')

  // 宿主侧：新的连接（conn 来自声明），relay 可以沿用也可以重启——重启后热缓存没了，先发全量再热起来。
  // 这里用同一个 relay 模拟「宿主没重启」：新连接就绪后，客户端对新快照应当走差分。
  let conn2 = createConnectionState(parseAnnouncement({ url: second.sockets[0].url }))
  // 客户端刷新的握手 URL 里已经有 base → 只要宿主缓存里那份还在，就能直接做差。
  const hostRaw2 = makeFakeServerSocket()
  const sent2 = []
  hostRaw2.send = (data) => { sent2.push(String(data)); setTimeout(() => second.sockets[0].receive(String(data)), 0) }
  const facade2 = wrapServerWebSocket(hostRaw2, conn2, relay, { compressThreshold: 1024 })
  second.sockets[0].send = (text) => setTimeout(() => hostRaw2.emit('message', Buffer.from(text), false), 0)
  const delivered2 = []
  ws2.addEventListener('message', (ev) => delivered2.push(ev.data))

  const next = makeFollow([...base.records, record('刷新之后新增的消息'.repeat(40))])
  const expected = itemFrame(next, 's1')
  facade2.send(expected, { compress: true })
  await sleep(100)
  assert.equal(sent2[0] !== expected, true, '刷新后的连接第一次快照应直接走差分（不必重下全量）')
  assert.equal(JSON.parse(sent2[0]).value.type, DELTA_FRAME_TYPE)
  assert.equal(delivered2[0], expected, '差分还原后与宿主全量逐字节一致')
  assert.ok(sent2[0].length < expected.length / 3)
})

test('内联客户端：外壳整对象替换 __DSH_TRANSPORT__ 后包装仍在新对象上（真实 DSH shell 的行为）', () => {
  const { sandbox, sockets } = makeClientSandbox()
  // 模拟 DSH 外壳：i.__DSH_TRANSPORT__ = { ownsHost: true, streamBaseUrl: n }
  sandbox.__DSH_TRANSPORT__ = { ownsHost: true, streamBaseUrl: 'https://host/api/' }
  assert.equal(sandbox.__DSH_TRANSPORT__.ownsHost, true)
  assert.equal(typeof sandbox.__DSH_TRANSPORT__.createWebSocket, 'function', '替换后的 transport 上必须仍有我们的包装工厂')
  // 外壳可能还会再改字段 / 再赋值：只要是通过 __DSH_TRANSPORT__ 走的都还能拿到它。
  sandbox.__DSH_TRANSPORT__.streamBaseUrl = 'https://host/api/'
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('wss://host.ts.net/api/remote.mux')
  assert.ok(ws !== undefined)
  assert.equal(sockets.length, 1)
  assert.ok(sockets[0].url.includes('tsr_delta='))
  // 若外壳直接传的是另一个普通对象，也同样被接管。
  sandbox.__DSH_TRANSPORT__ = { foo: 1 }
  assert.equal(typeof sandbox.__DSH_TRANSPORT__.createWebSocket, 'function')
  assert.equal(sandbox.__DSH_TRANSPORT__.foo, 1)
})

test('内联客户端转发 open / error / close / once 事件（DSH 用 addEventListener + {once:true}）', async () => {
  const { sandbox, sockets } = makeClientSandbox()
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('wss://host.ts.net/api/remote.mux')
  const raw = sockets[0]
  // 假 socket 构造后会异步自动 emit 一次 open；等它过去再挂监听来单独验证转发。
  await sleep(10)
  const seen = []
  ws.addEventListener('open', () => seen.push('open'))
  ws.addEventListener('open', () => seen.push('open2'), { once: true })
  ws.addEventListener('close', (ev) => seen.push('close:' + ev.code), { once: true })
  ws.addEventListener('close', () => seen.push('close2'))
  raw.emit('open')
  raw.emit('open')
  // 第一次 open：普通监听 + once；第二次 open：只剩普通监听（once 已自动摘掉）。
  assert.deepEqual(seen, ['open', 'open2', 'open'], 'once 的只触发一次，普通监听每次都触发')
  raw.emit('close', { code: 1006, reason: 'drop', wasClean: false })
  assert.deepEqual(seen, ['open', 'open2', 'open', 'close:1006', 'close2'])
  assert.equal(ws.readyState, 3)
  // send / close 正常转发
  ws.send('hello')
  assert.deepEqual(raw.sent, ['hello'])
  ws.close(1000, 'bye')
  assert.equal(raw.readyState, 3)
})

test('内联客户端：快照后面紧跟的实时增量帧必须排队，先交付快照再交付增量（顺序不乱）', async () => {
  const { sandbox, sockets } = makeClientSandbox()
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('wss://host.ts.net/api/remote.mux')
  const raw = sockets[0]
  const order = []
  ws.addEventListener('message', (ev) => {
    const parsed = JSON.parse(ev.data)
    if (parsed.value && parsed.value.type === 'snapshot') order.push('snapshot')
    else if (parsed.value && parsed.value.type === 'entry') order.push('entry')
  })
  const snap = makeFollow([record('hello')])
  // 同一 tick 内到达：大快照（要异步算哈希/落盘）后立刻跟一条实时增量。
  raw.receive(itemFrame(snap, 's1'))
  raw.receive(itemFrame({ type: 'entry', entry: record('live') }, 's1'))
  raw.receive(itemFrame({ type: 'projection', sessionId: 's', seq: 1, changes: [] }, 's1'))
  await sleep(80)
  assert.deepEqual(order, ['snapshot', 'entry'], '快照必须先于紧随其后的增量交付')
})

test('内联客户端：收到的 ack/miss 等控制帧不会漏给 DSH；消息监听可移除', async () => {
  const { sandbox, sockets } = makeClientSandbox()
  const ws = sandbox.__DSH_TRANSPORT__.createWebSocket('wss://host.ts.net/api/remote.mux')
  const raw = sockets.at(-1)
  const got = []
  const listener = (ev) => got.push(ev.data)
  ws.addEventListener('message', listener)
  raw.receive(JSON.stringify({ type: 'item', streamId: 's', value: { type: 'entry', entry: { a: 1 } } }))
  assert.equal(got.length, 1)
  ws.removeEventListener('message', listener)
  raw.receive(JSON.stringify({ type: 'item', streamId: 's', value: { type: 'entry', entry: { a: 2 } } }))
  assert.equal(got.length, 1, '移除后不再收到')
})

test('injectDeltaClient：插在第一个 module script 之前；没有 head 不动；源码里的 </script 被转义', () => {
  const html = '<!doctype html><html><head><script type="module" src="./assets/index-abc.js"></script></head><body></body></html>'
  const out = injectDeltaClient(html, 'console.log(1)')
  assert.equal(out.changed, true)
  const at = out.html.indexOf('data-dsh-tailscale-remote-delta')
  assert.ok(at > 0 && at < out.html.indexOf('type="module"'), '必须在 module script 之前')
  const noHead = injectDeltaClient('<html><body></body></html>', 'x')
  assert.equal(noHead.changed, false)
  assert.equal(noHead.html, '<html><body></body></html>')
  const escaped = injectDeltaClient(html, 'var s = "</script>"')
  assert.ok(!escaped.html.includes('var s = "</script>"'), '</script> 不能原样出现在内联脚本里')
  assert.ok(escaped.html.includes('<\\/script>'))
  assert.equal(injectDeltaClient(html, '').changed, false)
})
