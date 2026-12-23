// 「出站做差」：远端已经有的内容，宿主就不再重发整份。
//
// 背景（本机真宿主实测）：
//   - `session/follow` 打开一个会话时，宿主先推一份**完整快照**（569 KB 原文，brotli/deflate
//     压完还要 ~100 KB），里面 346 条记录里绝大部分是上次已经推过的；
//   - `session/control` 的 baseline（~19 KB）每次重连都整份重发；
//   - 手机刷新、切回会话、网络闪断重连，都要再吃一遍这些字节。
//
// 做法：**只在发往远端的路上做变换**，宿主取数/算投影/事件流一个字节都不动。
//   - 宿主侧：在 `/api/remote.mux` 的 WebSocket 上包一层。发出去的 `item` 帧若是
//     snapshot（follow）或 baseline（control），且远端在这次连接的 URL 里声明「我本地有
//     hash=X 的那一份」→ 只发一个 `tsr-delta` 帧（引用 base hash + 补丁）；否则发原文。
//   - 远端侧：插件注入的客户端脚本给 `__DSH_TRANSPORT__.createWebSocket` 包一层。
//     收到全量 → 原样交给 DSH，同时把这份快照存进 Cache Storage（按 key + 内容哈希）；
//     收到 delta → 用本地 base + 补丁还原成**完整的原始帧**再交给 DSH，DSH 看到的与以前
//     完全一样；还原后校验 `to` 哈希，不一致 / 没 base → 发 `tsr-delta-miss` 让宿主立刻
//     重发全量（宿主侧会缓冲该流后续帧直到全量到达，顺序不乱）。
//
// 安全边界：
//   - 补丁只在「远端声明的 base hash == 宿主缓存里那份的 hash」时使用；否则发全量。
//   - 还原结果必须与宿主算的 `to` 哈希一致才交付；否则走 miss → 全量。
//   - 宿主缓存按字节 LRU 限制（默认 8 MB），重启即空；重启后第一次都是全量。
//   - 客户端不存明文消息之外的任何东西；只存快照本身，键是 `follow:<sessionId>` / `control`。

import { createHash } from 'node:crypto'

/** 协议版本；补丁格式/帧格式一变就 +1（远端存储库名带它，老库自然作废）。v2：投影键级差分（follow 快照的 projections、control 基线的每个会话块）。 */
export const DELTA_VERSION = 2

/** 宿主 → 远端的差量帧类型（value.type）。 */
export const DELTA_FRAME_TYPE = 'tsr-delta'
/** 远端 → 宿主：我这边还原不了，请重发全量。 */
export const DELTA_NEED_FULL_TYPE = 'tsr-delta-miss'
/** 远端 → 宿主：某 key 的最新全量我已落盘（带 hash），后续同连接的差量可以基于它。 */
export const DELTA_ACK_TYPE = 'tsr-delta-ack'
/** WebSocket URL 上携带「本地已有 base」的查询参数名。 */
export const DELTA_PARAM = 'tsr_delta'
/** 注入脚本的全局标记（幂等）。 */
export const DELTA_MARKER = '__DSH_TAILSCALE_REMOTE_DELTA__'
/** 远端 Cache Storage 的库名（带协议版本）。 */
export const DELTA_CACHE_NAME = `dsh-tailscale-remote-delta-v${String(DELTA_VERSION)}`
/** 远端 localStorage 里记录「哪些 base 已落盘」的索引键。 */
export const DELTA_INDEX_KEY = `dsh-tailscale-remote.delta.v${String(DELTA_VERSION)}.index`

/** 宿主侧默认缓存上限（字节）与单次连接可接受的 base 声明上限。 */
export const DELTA_CACHE_MAX_BYTES = 8 * 1024 * 1024
const MAX_ANNOUNCED_BASES = 64
const MAX_ANNOUNCE_PARAM_CHARS = 12 * 1024
const HASH_RE = /^[0-9a-f]{16}$/

/**
 * 规范化 JSON：对象键按字典序递归排序，数组保持顺序，等价于 JSON.stringify 对值语义的规范化表示。
 * 两端用它算哈希 —— 这样即使对象键的插入顺序不同（例如 projections 里会话块的排列顺序变了），
 * 语义相同的快照仍然得到同一个 hash，不会误判成「还原结果不对」而触发 miss。
 */
export function canonicalJson(value) {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (kind === 'string') return JSON.stringify(value)
  if (kind === 'boolean') return value ? 'true' : 'false'
  if (kind !== 'object') return 'null'
  if (Array.isArray(value)) {
    const items = []
    for (const item of value) items.push(item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item))
    return `[${items.join(',')}]`
  }
  const parts = []
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`)
  }
  return `{${parts.join(',')}}`
}

/** 任意 JSON 值的规范化哈希（sha256 前 16 个十六进制字符）。RPC 结果缓存/做差两端共用。 */
export function hashCanonicalValue(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16)
}

/** 一份快照文本的内容哈希（解析后规范化再 sha256，取前 16 个十六进制字符 = 64 bit）。 */
export function hashSnapshotText(text) {
  if (typeof text !== 'string') return undefined
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return hashCanonicalValue(parsed)
}

/**
 * 从 `item.value` 判断该用哪个 base key（也是远端存储键）。
 * @returns `{ key, kind }` 或 undefined（不是做差对象）。
 */
export function deltaTargetOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (value.type === 'snapshot' && value.header !== null && typeof value.header === 'object' && typeof value.header.id === 'string' && Array.isArray(value.records)) {
    return { key: `follow:${value.header.id}`, kind: 'follow' }
  }
  if (value.type === 'baseline' && value.value !== null && typeof value.value === 'object' && !Array.isArray(value.value)) {
    if (value.value.projections !== null && typeof value.value.projections === 'object' && !Array.isArray(value.value.projections)) return { key: 'control', kind: 'control' }
    // workspace/follow 的基线：`{ type:'baseline', value:{ items:[{workspaceId,title,path,sessionIds,...}], archivedSessionIds:[...], pinnedSessionIds:[...] } }`
    if (Array.isArray(value.value.items) && Array.isArray(value.value.archivedSessionIds)) return { key: 'workspace', kind: 'workspace' }
  }
  return undefined
}

// —— 通用 JSON 值补丁（对象按 key 递归、数组按公共前后缀裁剪） ——————————————————————
// 给 workspace/follow 基线、以及只读 RPC 结果做差用；与投影键级补丁同协议、同一哈希校验。

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 算出把 `base` 变成 `next` 的补丁；完全相同返回 undefined。
 * 补丁节点：
 *   `{ t:'v', v }` 整值替换；
 *   `{ t:'o', s?:{<key>:子补丁}, d?:[被删的键] }` 对象键级更新；
 *   `{ t:'a', from, to, add }` 数组：保留 `base[0..from)` 与 `base[to..)`，中间换成 `add`。
 */
export function diffValue(base, next) {
  if (base === next) return undefined
  if (isRecord(base) && isRecord(next)) {
    const set = {}
    let any = false
    for (const key of Object.keys(next)) {
      if (!Object.prototype.hasOwnProperty.call(base, key)) {
        set[key] = { t: 'v', v: next[key] }
        any = true
        continue
      }
      const child = diffValue(base[key], next[key])
      if (child !== undefined) {
        set[key] = child
        any = true
      }
    }
    const del = []
    for (const key of Object.keys(base)) if (!Object.prototype.hasOwnProperty.call(next, key)) del.push(key)
    if (!any && del.length === 0) return undefined
    const node = { t: 'o' }
    if (any) node.s = set
    if (del.length > 0) node.d = del
    return node
  }
  if (Array.isArray(base) && Array.isArray(next)) {
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    let from = 0
    while (from < base.length && from < next.length && eq(base[from], next[from])) from += 1
    let suffix = 0
    while (suffix < base.length - from && suffix < next.length - from && eq(base[base.length - 1 - suffix], next[next.length - 1 - suffix])) suffix += 1
    if (from === base.length && from === next.length) return undefined
    return { t: 'a', from, to: base.length - suffix, add: next.slice(from, next.length - suffix) }
  }
  if (JSON.stringify(base) === JSON.stringify(next)) return undefined
  return { t: 'v', v: next }
}

/** 还原通用值补丁；不修改入参。 */
export function applyValuePatch(base, patch) {
  if (patch === undefined) return base
  if (!isRecord(patch) || typeof patch.t !== 'string') return base
  if (patch.t === 'v') return patch.v
  if (patch.t === 'o') {
    const out = isRecord(base) ? { ...base } : {}
    if (Array.isArray(patch.d)) for (const key of patch.d) delete out[key]
    if (isRecord(patch.s)) {
      for (const key of Object.keys(patch.s)) out[key] = applyValuePatch(out[key], patch.s[key])
    }
    return out
  }
  if (patch.t === 'a') {
    const list = Array.isArray(base) ? base : []
    return [...list.slice(0, patch.from), ...(Array.isArray(patch.add) ? patch.add : []), ...list.slice(patch.to)]
  }
  return base
}

/** workspace/follow 基线的补丁。返回 `{ patch }`（相同则为 `{ patch: null }`）。 */
export function diffWorkspaceBaseline(base, next) {
  const patch = diffValue(base, next)
  return { patch: patch === undefined ? null : patch }
}

/** 还原 workspace/follow 基线。 */
export function applyWorkspacePatch(base, patch) {
  return patch === null || patch === undefined ? base : applyValuePatch(base, patch)
}

/** 记录数组做差：返回 `{ drop, from, to, add }`（见 applyRecordsPatch）。 */
export function diffRecords(baseRecords, nextRecords) {
  const seqOf = (record) => (record !== null && typeof record === 'object' && record.event !== null && typeof record.event === 'object' && typeof record.event.seq === 'number' ? record.event.seq : undefined)
  const firstNext = nextRecords.length > 0 ? seqOf(nextRecords[0]) : undefined
  let drop = 0
  if (firstNext !== undefined) {
    while (drop < baseRecords.length) {
      const seq = seqOf(baseRecords[drop])
      if (seq !== undefined && seq < firstNext) drop += 1
      else break
    }
  }
  const kept = baseRecords.slice(drop)
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  let from = 0
  while (from < kept.length && from < nextRecords.length && same(kept[from], nextRecords[from])) from += 1
  let suffix = 0
  while (suffix < kept.length - from && suffix < nextRecords.length - from && same(kept[kept.length - 1 - suffix], nextRecords[nextRecords.length - 1 - suffix])) suffix += 1
  return { drop, from, to: kept.length - suffix, add: nextRecords.slice(from, nextRecords.length - suffix) }
}

/**
 * 还原记录数组：`base[0..drop) 丢掉；base[drop..drop+from) 是保住的头部；再接 add；
 * 最后接 base[drop+to..)（保住的尾部）`。不修改入参（返回新数组）。
 */
export function applyRecordsPatch(baseRecords, patch) {
  const head = baseRecords.slice(patch.drop, patch.drop + patch.from)
  const tail = baseRecords.slice(patch.drop + patch.to)
  return [...head, ...patch.add, ...tail]
}

/**
 * follow 快照的补丁：逐顶层字段比较；`projections` 走键级差分（见 diffProjectionsPatch），
 * 只带真正变化的投影键（例如 `tokenUsage`、`modelSelection`），没变的键（如 `imageLimits`）不重发；
 * `records` 走 seq 对齐的差量。
 * @param base - 宿主缓存里的上一份 value（type:'snapshot'）。
 * @param next - 这次要发的 value。
 * @returns 可直接 JSON 序列化的补丁对象。
 */
export function diffFollowSnapshot(base, next) {
  const patch = {}
  const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b)
  if (differs(base.header, next.header)) patch.header = next.header
  if (differs(base.projections, next.projections)) patch.projections = diffProjectionsPatch(base.projections, next.projections)
  if (base.cursor !== next.cursor) patch.cursor = next.cursor
  if (base.hasMore !== next.hasMore) patch.hasMore = next.hasMore
  if (next.assistantStream === undefined) {
    if (base.assistantStream !== undefined) patch.assistantStream = null
  } else if (differs(base.assistantStream, next.assistantStream)) {
    patch.assistantStream = next.assistantStream
  }
  patch.records = diffRecords(Array.isArray(base.records) ? base.records : [], Array.isArray(next.records) ? next.records : [])
  return patch
}

/** 还原 follow 快照（保持字段顺序，使还原结果的 JSON 文本与宿主一致）。 */
export function applyFollowPatch(base, patch) {
  const out = { ...base }
  if (Object.prototype.hasOwnProperty.call(patch, 'header')) out.header = patch.header
  if (Object.prototype.hasOwnProperty.call(patch, 'projections')) out.projections = applyProjectionsPatch(base.projections, patch.projections)
  if (Object.prototype.hasOwnProperty.call(patch, 'cursor')) out.cursor = patch.cursor
  if (Object.prototype.hasOwnProperty.call(patch, 'hasMore')) out.hasMore = patch.hasMore
  if (Object.prototype.hasOwnProperty.call(patch, 'assistantStream')) {
    if (patch.assistantStream === null) delete out.assistantStream
    else out.assistantStream = patch.assistantStream
  }
  if (patch.records !== undefined) {
    out.records = applyRecordsPatch(Array.isArray(base.records) ? base.records : [], patch.records)
  }
  return out
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 投影集合的补丁。投影集合形如 `{ asOfSeq, values: { <key>: <value> } }`（follow 快照里是
 * `value.projections`，control 基线里是每个会话的块）。
 * 形状不是这个样子的（将来 DSH 改了结构）就整块替换（`{ full }`），保证永远能还原。
 * @returns `{ asOfSeq?, values?: { changed }, removed?: string[], full?: object }`
 */
export function diffProjectionsPatch(base, next) {
  if (!isPlainObject(base) || !isPlainObject(next) || !isPlainObject(base.values) || !isPlainObject(next.values)) return { full: next }
  for (const key of [...Object.keys(base), ...Object.keys(next)]) {
    if (key !== 'asOfSeq' && key !== 'values') return { full: next }
  }
  const patch = {}
  if (JSON.stringify(base.asOfSeq) !== JSON.stringify(next.asOfSeq)) patch.asOfSeq = next.asOfSeq
  const values = {}
  let changed = 0
  for (const key of Object.keys(next.values)) {
    if (!Object.prototype.hasOwnProperty.call(base.values, key) || JSON.stringify(base.values[key]) !== JSON.stringify(next.values[key])) {
      values[key] = next.values[key]
      changed += 1
    }
  }
  const removed = []
  for (const key of Object.keys(base.values)) {
    if (!Object.prototype.hasOwnProperty.call(next.values, key)) removed.push(key)
  }
  if (changed > 0) patch.values = values
  if (removed.length > 0) patch.removed = removed
  return patch
}

/** 还原投影集合（值的键顺序：原有键保持原位，新键追加在后；语义与宿主一致）。 */
export function applyProjectionsPatch(base, patch) {
  if (patch === null || typeof patch !== 'object') return base
  if (Object.prototype.hasOwnProperty.call(patch, 'full')) return patch.full
  const out = isPlainObject(base) ? { ...base } : {}
  if (Object.prototype.hasOwnProperty.call(patch, 'asOfSeq')) out.asOfSeq = patch.asOfSeq
  if (Object.prototype.hasOwnProperty.call(patch, 'values') || Array.isArray(patch.removed)) {
    const values = isPlainObject(base?.values) ? { ...base.values } : {}
    if (isPlainObject(patch.values)) for (const key of Object.keys(patch.values)) values[key] = patch.values[key]
    if (Array.isArray(patch.removed)) for (const key of patch.removed) delete values[key]
    out.values = values
  }
  return out
}

/**
 * control baseline 的补丁：按 sessionId 逐个会话块做**投影键级**差量（只带变化的键，例如
 * 只变了 `tokenUsage`/`sessionStats` 时不会连整个会话块一起重发），外加已消失的会话 id。
 * baseline 形状不对时整份替换（`{ full }`）。
 * @param base - 上一份 value（type:'baseline'）。
 * @param next - 这次的 value。
 */
export function diffControlBaseline(base, next) {
  if (!isPlainObject(base) || !isPlainObject(next) || !isPlainObject(base.value) || !isPlainObject(next.value) || !isPlainObject(base.value.projections) || !isPlainObject(next.value.projections)) {
    return { full: next }
  }
  const baseProjections = base.value.projections
  const nextProjections = next.value.projections
  const blocks = {}
  for (const id of Object.keys(nextProjections)) {
    if (!Object.prototype.hasOwnProperty.call(baseProjections, id)) {
      blocks[id] = { full: nextProjections[id] }
    } else if (JSON.stringify(baseProjections[id]) !== JSON.stringify(nextProjections[id])) {
      blocks[id] = diffProjectionsPatch(baseProjections[id], nextProjections[id])
    }
  }
  const removed = []
  for (const id of Object.keys(baseProjections)) {
    if (!Object.prototype.hasOwnProperty.call(nextProjections, id)) removed.push(id)
  }
  const meta = {}
  for (const key of Object.keys(next.value)) {
    if (key === 'projections') continue
    if (!Object.prototype.hasOwnProperty.call(base.value, key) || JSON.stringify(base.value[key]) !== JSON.stringify(next.value[key])) meta[key] = next.value[key]
  }
  const metaRemoved = []
  for (const key of Object.keys(base.value)) {
    if (key !== 'projections' && !Object.prototype.hasOwnProperty.call(next.value, key)) metaRemoved.push(key)
  }
  const patch = { blocks, removed }
  if (Object.keys(meta).length > 0) patch.meta = meta
  if (metaRemoved.length > 0) patch.metaRemoved = metaRemoved
  return patch
}

/** 还原 control baseline（保持字段顺序：会话块与投影键原位更新，新键追加）。 */
export function applyControlPatch(base, patch) {
  if (patch !== null && typeof patch === 'object' && Object.prototype.hasOwnProperty.call(patch, 'full')) return patch.full
  const baseValue = isPlainObject(base?.value) ? base.value : {}
  const baseProjections = isPlainObject(baseValue.projections) ? baseValue.projections : {}
  const projections = { ...baseProjections }
  if (isPlainObject(patch)) {
    if (Array.isArray(patch.removed)) for (const id of patch.removed) delete projections[id]
    if (isPlainObject(patch.blocks)) {
      for (const id of Object.keys(patch.blocks)) {
        const blockPatch = patch.blocks[id]
        if (isPlainObject(blockPatch) && Object.prototype.hasOwnProperty.call(blockPatch, 'full')) projections[id] = blockPatch.full
        else projections[id] = applyProjectionsPatch(projections[id], blockPatch)
      }
    }
  }
  const value = { ...baseValue, projections }
  if (isPlainObject(patch?.meta)) for (const key of Object.keys(patch.meta)) value[key] = patch.meta[key]
  if (Array.isArray(patch?.metaRemoved)) for (const key of patch.metaRemoved) delete value[key]
  return { ...base, value }
}

/**
 * 宿主侧的出站做差中继。
 *
 * 无状态之外只维护一份「最近发出去的全量快照」LRU：key → `{ hash, json }`。
 * 不持久化；进程重启即空，下次自然走全量。
 * @param options - `{ maxBytes }` 缓存字节上限。
 */
export function createDeltaRelay(options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DELTA_CACHE_MAX_BYTES
  const store = new Map()
  let bytes = 0
  const stats = { delta: 0, full: 0, miss: 0, bytesIn: 0, bytesOut: 0 }

  const remember = (key, hash, json) => {
    const old = store.get(key)
    if (old !== undefined) {
      bytes -= old.bytes
      store.delete(key)
    }
    const entry = { hash, json, bytes: Buffer.byteLength(json, 'utf8') }
    store.set(key, entry)
    bytes += entry.bytes
    // 刚写入的是最新的，从最旧的开始淘汰。
    for (const [oldKey, oldEntry] of store) {
      if (bytes <= maxBytes && store.size <= 128) break
      if (oldKey === key) continue
      store.delete(oldKey)
      bytes -= oldEntry.bytes
    }
  }

  return {
    /**
     * 改写一条出站文本消息（只在它恰好是做差对象时）。
     * @param text - 宿主原本要发出的 JSON 文本。
     * @param conn - 连接状态 `{ bases: Map, noDelta: Set }`（见 createConnectionState）。
     * @returns `{ text, delta, key?, kind?, hash?, fullText? }`。
     */
    rewrite(text, conn) {
      if (typeof text !== 'string' || text.length < 64) return { text, delta: false }
      // 廉价预筛：只有快照/基线两类帧才可能是做差对象；流式增量帧（绝大多数）直接放行，不做 JSON.parse。
      if (!text.includes('"type":"snapshot"') && !text.includes('"type":"baseline"')) return { text, delta: false }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        return { text, delta: false }
      }
      if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'item') return { text, delta: false }
      const target = deltaTargetOf(parsed.value)
      if (target === undefined) return { text, delta: false }
      let json
      try {
        json = JSON.stringify(parsed.value)
      } catch {
        return { text, delta: false }
      }
      const hash = hashSnapshotText(json)
      const cached = store.get(target.key)
      const announced = conn?.bases instanceof Map ? conn.bases.get(target.key) : undefined
      const wasKnown = announced !== undefined
      const usable = cached !== undefined && announced === cached.hash && !(conn?.noDelta instanceof Set && conn.noDelta.has(target.key))
      let result = { text, delta: false, key: target.key, kind: target.kind, hash }
      if (usable) {
        try {
          const base = JSON.parse(cached.json)
          let patch
          if (target.kind === 'follow') patch = diffFollowSnapshot(base, parsed.value)
          else if (target.kind === 'control') patch = diffControlBaseline(base, parsed.value)
          else if (target.kind === 'workspace') patch = diffWorkspaceBaseline(base, parsed.value).patch
          else patch = undefined
          if (patch !== undefined && patch !== null) {
            const deltaValue = { type: DELTA_FRAME_TYPE, v: DELTA_VERSION, kind: target.kind, key: target.key, base: cached.hash, to: hash, patch }
            const deltaText = JSON.stringify({ type: 'item', streamId: parsed.streamId, value: deltaValue })
            if (deltaText.length < text.length) {
              result = { text: deltaText, delta: true, key: target.key, kind: target.kind, hash, fullText: text }
            }
          }
        } catch {
          /* 做差失败就发全量 */
        }
      }
      // 缓存里的 base 只在「远端确认持有同一份」时保留：远端声明的是别的 hash（内容已前进），
      // 或远端回了 miss 要求重发，都把缓存清掉 —— 这次发出的全量成为新缓存，等远端 ack 后才可再用。
      if (cached !== undefined && (announced !== cached.hash || (conn?.noDelta instanceof Set && conn.noDelta.has(target.key)))) {
        store.delete(target.key)
        bytes -= cached.bytes
      }
      remember(target.key, hash, json)
      // 声明表（conn.bases）只在远端确认落盘（ack）后更新：delta 已经基于同一 hash 推导出
      // 新 hash，发出去即可认为远端在还原后持有它；这里只在内容未变（同 hash）时保持声明。
      if (conn?.bases instanceof Map) {
        if (wasKnown && announced !== hash && result.delta !== true) conn.bases.delete(target.key)
        if (result.delta === true) conn.bases.set(target.key, hash)
      }
      stats.bytesIn += text.length
      stats.bytesOut += result.text.length
      if (result.delta) stats.delta += 1
      else stats.full += 1
      return result
    },
    /** 当前缓存条目数（测试/诊断用）。 */
    size: () => store.size,
    /** 当前缓存字节数。 */
    bytes: () => bytes,
    /** 统计：发出过多少次 delta / full、收到多少次 miss、原始与改写后的字符数。 */
    stats,
  }
}

/**
 * 一条远端 WebSocket 连接的状态：它声明了本地持有哪些 base；本次连接里不再对它做差的 key。
 * @param bases - `Map<key, hash>`。
 */
export function createConnectionState(bases = new Map()) {
  return { bases, noDelta: new Set(), lastFull: new Map() }
}

/**
 * 从 upgrade 请求的 URL 里读出远端声明的 base 表。
 * 任何不合法/超长都当「什么都没声明」（退回全量），绝不抛。
 * @param req - IncomingMessage（只用 url）。
 * @returns `Map<key, hash>`。
 */
export function parseAnnouncement(req) {
  const bases = new Map()
  try {
    const raw = typeof req?.url === 'string' ? req.url : ''
    if (raw === '' || raw.length > MAX_ANNOUNCE_PARAM_CHARS) return bases
    const value = new URL(raw, 'http://dsh.invalid').searchParams.get(DELTA_PARAM)
    if (typeof value !== 'string' || value === '') return bases
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== DELTA_VERSION || parsed.bases === null || typeof parsed.bases !== 'object') return bases
    let count = 0
    for (const [key, hash] of Object.entries(parsed.bases)) {
      if (count >= MAX_ANNOUNCED_BASES) break
      if (typeof key !== 'string' || key.length === 0 || key.length > 128) continue
      if (typeof hash !== 'string' || !HASH_RE.test(hash)) continue
      bases.set(key, hash)
      count += 1
    }
  } catch {
    /* 声明解析失败 → 全量 */
  }
  return bases
}

/**
 * 给宿主侧一个真实 `ws` WebSocket 套上做差门面，交给 gateway 当普通 socket 用。
 *
 * 门面只做三件事：
 *   1. 出站 `send(text)`：经 relay 改写（可能变成 delta），并记下该流最近一次全量原文以便重发；
 *   2. 入站 `message`：识别 `tsr-delta-miss`（不交给 gateway），按 key 找到对应流重发全量；
 *   3. 其余属性/方法原样委托给真实 socket。
 * @param ws - `ws` 的 WebSocket 实例。
 * @param conn - `createConnectionState()` 的结果。
 * @param relay - `createDeltaRelay()` 的结果。
 * @param options - `{ compressThreshold }` 重发全量时的压缩门槛（默认 1024）。
 */
export function wrapServerWebSocket(ws, conn, relay, options = {}) {
  const compressThreshold = Number.isFinite(options.compressThreshold) ? options.compressThreshold : 1024
  let messageHandler
  const handleControl = (text) => {
    if (typeof text !== 'string' || text.startsWith('{"type":"') === false) return false
    const kind = text.startsWith('{"type":"' + DELTA_ACK_TYPE + '"') ? DELTA_ACK_TYPE : text.startsWith('{"type":"' + DELTA_NEED_FULL_TYPE + '"') ? DELTA_NEED_FULL_TYPE : undefined
    if (kind === undefined) return false
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return false
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.type !== kind) return false
    const key = typeof parsed.key === 'string' ? parsed.key : undefined
    if (key === undefined) return true
    if (kind === DELTA_ACK_TYPE) {
      // 远端已把这份全量落盘：此后同一连接上的同 key 快照可以做差；对应的待重发原文不再需要。
      if (typeof parsed.hash === 'string' && /^[0-9a-f]{16}$/.test(parsed.hash) && conn?.bases instanceof Map) {
        conn.bases.set(key, parsed.hash)
        if (conn.noDelta instanceof Set) conn.noDelta.delete(key)
      }
      return true
    }
    conn.noDelta.add(key)
    if (conn?.bases instanceof Map) conn.bases.delete(key)
    if (relay?.stats !== undefined) relay.stats.miss += 1
    // 找出等这份全量的流并立刻重发（保持原 streamId，客户端会先交付它再放行缓冲帧）。
    for (const [streamId, entry] of [...conn.lastFull]) {
      if (entry.key !== key) continue
      conn.lastFull.delete(streamId)
      try {
        ws.send(entry.text, { compress: entry.text.length >= compressThreshold }, () => {})
      } catch {
        /* 发送失败由 socket 自身错误路径处理 */
      }
    }
    return true
  }
  ws.on('message', (data, isBinary) => {
    if (!isBinary && data !== undefined) {
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : undefined
      if (text !== undefined && handleControl(text)) return
    }
    if (typeof messageHandler === 'function') messageHandler(data, isBinary)
  })

  const facade = {
    get readyState() {
      return ws.readyState
    },
    get bufferedAmount() {
      return ws.bufferedAmount
    },
    on(event, handler) {
      if (event === 'message') {
        messageHandler = handler
        return facade
      }
      ws.on(event, handler)
      return facade
    },
    once(event, handler) {
      ws.once(event, handler)
      return facade
    },
    off(event, handler) {
      ws.off(event, handler)
      return facade
    },
    removeListener(event, handler) {
      ws.removeListener(event, handler)
      return facade
    },
    addEventListener(event, handler, opts) {
      ws.addEventListener(event, handler, opts)
    },
    removeEventListener(event, handler, opts) {
      ws.removeEventListener(event, handler, opts)
    },
    send(data, sendOptions, callback) {
      if (typeof data === 'string') {
        const rewritten = relay.rewrite(data, conn)
        if (rewritten.delta) {
          try {
            const parsed = JSON.parse(data)
            // 留着**全量原文**：远端万一还原不了（miss）就靠它重发，不能把 delta 文本再发一遍。
            conn.lastFull.set(parsed.streamId, { key: rewritten.key, text: data })
          } catch {
            /* ignore */
          }
          return ws.send(rewritten.text, sendOptions, callback)
        }
        if (rewritten.key !== undefined) {
          // 发的是全量：留着原文，万一远端还原不了（miss）就重发它。流结束（end/error）或新全量到来时替换。
          try {
            const parsed = JSON.parse(data)
            if (conn.noDelta.has(rewritten.key)) conn.lastFull.delete(parsed.streamId)
            else conn.lastFull.set(parsed.streamId, { key: rewritten.key, text: data })
          } catch {
            /* ignore */
          }
        }
      }
      // 流结束：对应的「待重发原文」可以丢了（客户端已收到 end/error，不会再等全量）。
      if (typeof data === 'string' && data.length <= 160 && (data.includes('"type":"end"') || data.includes('"type":"error"'))) {
        try {
          const parsed = JSON.parse(data)
          if (parsed !== null && typeof parsed === 'object' && typeof parsed.streamId === 'string') conn.lastFull.delete(parsed.streamId)
        } catch {
          /* ignore */
        }
      }
      return ws.send(data, sendOptions, callback)
    },
    ping(...args) {
      return ws.ping(...args)
    },
    terminate() {
      return ws.terminate()
    },
    close(...args) {
      return ws.close(...args)
    },
  }
  return facade
}

/**
 * 内联进 index 的客户端半边（定义成真函数再用 toString 内联，避免手写模板字符串转义出错）。
 * 它只依赖参数 `C` 与全局环境（WebSocket / caches / crypto.subtle / localStorage）。
 */
function deltaClientMain(C) {
  const g = globalThis
  if (g[C.marker] !== undefined) return
  if (typeof g.WebSocket !== 'function') return
  if (typeof g.caches === 'undefined' || typeof g.caches.open !== 'function') return
  if (typeof g.crypto === 'undefined' || !g.crypto.subtle || typeof g.crypto.subtle.digest !== 'function') return
  const enc = new TextEncoder()
  // 与宿主 `canonicalJson` 同口径：对象键按字典序递归排序、数组保持顺序。两端必须一致。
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
  // 对已解析的值直接算：先 JSON.stringify 再 JSON.parse 会丢掉 undefined 行为差异，这里直接用 parse 后的值。
  const hashText = async (text) => {
    let value
    try {
      value = JSON.parse(text)
    } catch (_e) {
      return undefined
    }
    const buf = await g.crypto.subtle.digest('SHA-256', enc.encode(canonical(value)))
    const bytes = new Uint8Array(buf)
    let hex = ''
    for (let i = 0; i < 8; i++) hex += bytes[i].toString(16).padStart(2, '0')
    return hex
  }
  let opening = null
  const store = () => (opening !== null ? opening : (opening = g.caches.open(C.store)))
  const urlOf = (key) => C.origin + encodeURIComponent(key)
  const readIndex = () => {
    try {
      const ls = g.localStorage
      if (ls !== undefined && ls !== null) {
        const raw = ls.getItem(C.indexKey)
        if (raw !== null && raw !== undefined) {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && parsed.v === C.version && parsed.bases !== null && typeof parsed.bases === 'object') {
            // 规范化：只留 `{ h, t }`，坏条目丢掉（任何形状问题都不能让后续逻辑抛）。
            const bases = {}
            for (const k of Object.keys(parsed.bases)) {
              const v = parsed.bases[k]
              if (v !== null && typeof v === 'object' && typeof v.h === 'string' && /^[0-9a-f]{16}$/.test(v.h)) bases[k] = { h: v.h, t: typeof v.t === 'number' && Number.isFinite(v.t) ? v.t : 0 }
            }
            return { v: C.version, bases }
          }
        }
      }
    } catch (_e) {}
    return { v: C.version, bases: {} }
  }
  let index = readIndex()
  const saveIndex = () => {
    try {
      const ls = g.localStorage
      if (ls !== undefined && ls !== null) ls.setItem(C.indexKey, JSON.stringify(index))
    } catch (_e) {}
  }
  let protectedKeys = new Set()
  const evict = async () => {
    const follows = Object.keys(index.bases).filter((k) => k.indexOf('follow:') === 0)
    if (follows.length <= C.maxFollow) return
    follows.sort((a, b) => (index.bases[a].t || 0) - (index.bases[b].t || 0))
    let excess = follows.length - C.maxFollow
    for (const key of follows) {
      if (excess <= 0) break
      if (protectedKeys.has(key)) continue
      delete index.bases[key]
      excess -= 1
      try {
        const cache = await store()
        await cache.delete(urlOf(key))
      } catch (_e) {}
    }
    saveIndex()
  }
  const putBase = async (key, text, hash) => {
    try {
      const cache = await store()
      await cache.put(urlOf(key), new Response(text, { headers: { 'content-type': 'application/json' } }))
      index.bases[key] = { h: hash, t: Date.now() }
      saveIndex()
      await evict()
      return true
    } catch (_e) {
      // 写不进 Cache Storage（配额满 / 隐私模式）：清掉可能残留的旧索引，别让宿主以为这份还在。
      try {
        delete index.bases[key]
        saveIndex()
      } catch (_e2) {}
      return false
    }
  }
  const readBase = async (key, expectedHash) => {
    try {
      const meta = index.bases[key]
      if (meta === undefined || meta.h !== expectedHash) return undefined
      const cache = await store()
      const hit = await cache.match(urlOf(key))
      if (hit === undefined) return undefined
      const text = await hit.text()
      if ((await hashText(text)) !== expectedHash) return undefined
      return text
    } catch (_e) {
      return undefined
    }
  }
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  const applyProjections = (base, patch) => {
    if (!isObject(patch)) return base
    if (Object.prototype.hasOwnProperty.call(patch, 'full')) return patch.full
    const out = Object.assign({}, isObject(base) ? base : {})
    if (Object.prototype.hasOwnProperty.call(patch, 'asOfSeq')) out.asOfSeq = patch.asOfSeq
    if (Object.prototype.hasOwnProperty.call(patch, 'values') || Array.isArray(patch.removed)) {
      const values = Object.assign({}, isObject(base) && isObject(base.values) ? base.values : {})
      if (isObject(patch.values)) for (const key of Object.keys(patch.values)) values[key] = patch.values[key]
      if (Array.isArray(patch.removed)) for (const key of patch.removed) delete values[key]
      out.values = values
    }
    return out
  }
  const applyFollow = (base, patch) => {
    const out = Object.assign({}, base)
    const has = (k) => Object.prototype.hasOwnProperty.call(patch, k)
    if (has('header')) out.header = patch.header
    if (has('projections')) out.projections = applyProjections(base.projections, patch.projections)
    if (has('cursor')) out.cursor = patch.cursor
    if (has('hasMore')) out.hasMore = patch.hasMore
    if (has('assistantStream')) {
      if (patch.assistantStream === null) delete out.assistantStream
      else out.assistantStream = patch.assistantStream
    }
    if (patch.records !== undefined) {
      const b = Array.isArray(base.records) ? base.records : []
      const r = patch.records
      out.records = b.slice(r.drop, r.drop + r.from).concat(r.add, b.slice(r.drop + r.to))
    }
    return out
  }
  const applyControl = (base, patch) => {
    if (isObject(patch) && Object.prototype.hasOwnProperty.call(patch, 'full')) return patch.full
    const bv = isObject(base) && isObject(base.value) ? base.value : {}
    const bp = isObject(bv.projections) ? bv.projections : {}
    const np = Object.assign({}, bp)
    if (isObject(patch)) {
      if (Array.isArray(patch.removed)) for (const id of patch.removed) delete np[id]
      if (isObject(patch.blocks)) {
        for (const id of Object.keys(patch.blocks)) {
          const blockPatch = patch.blocks[id]
          if (isObject(blockPatch) && Object.prototype.hasOwnProperty.call(blockPatch, 'full')) np[id] = blockPatch.full
          else np[id] = applyProjections(np[id], blockPatch)
        }
      }
    }
    const value = Object.assign({}, bv, { projections: np })
    if (isObject(patch) && isObject(patch.meta)) for (const key of Object.keys(patch.meta)) value[key] = patch.meta[key]
    if (isObject(patch) && Array.isArray(patch.metaRemoved)) for (const key of patch.metaRemoved) delete value[key]
    const out = Object.assign({}, base)
    out.value = value
    return out
  }
  const targetOf = (value) => {
    if (value === null || typeof value !== 'object') return undefined
    if (value.type === 'snapshot' && value.header !== null && typeof value.header === 'object' && typeof value.header.id === 'string' && Array.isArray(value.records)) return { key: 'follow:' + value.header.id, kind: 'follow' }
    if (value.type === 'baseline' && value.value !== null && typeof value.value === 'object' && !Array.isArray(value.value)) {
      if (value.value.projections !== null && typeof value.value.projections === 'object' && !Array.isArray(value.value.projections)) return { key: 'control', kind: 'control' }
      if (Array.isArray(value.value.items) && Array.isArray(value.value.archivedSessionIds)) return { key: 'workspace', kind: 'workspace' }
    }
    return undefined
  }
  // 通用值补丁还原（与宿主 delta.js 的 applyValuePatch 同口径）；不修改入参。
  const applyValue = (base, patch) => {
    if (patch === undefined) return base
    if (patch === null || typeof patch !== 'object' || typeof patch.t !== 'string') return base
    if (patch.t === 'v') return patch.v
    if (patch.t === 'o') {
      const out = Object.assign({}, base !== null && typeof base === 'object' && !Array.isArray(base) ? base : {})
      if (Array.isArray(patch.d)) for (const key of patch.d) delete out[key]
      if (patch.s !== null && typeof patch.s === 'object') for (const key of Object.keys(patch.s)) out[key] = applyValue(out[key], patch.s[key])
      return out
    }
    if (patch.t === 'a') {
      const list = Array.isArray(base) ? base : []
      return list.slice(0, patch.from).concat(Array.isArray(patch.add) ? patch.add : [], list.slice(patch.to))
    }
    return base
  }
  const rememberFull = async (parsed) => {
    const target = targetOf(parsed.value)
    if (target === undefined) return undefined
    const text = JSON.stringify(parsed.value)
    const h = await hashText(text)
    const saved = await putBase(target.key, text, h)
    if (!saved) return undefined
    // 确认已落盘（宿主据此把这条连接对该 key 的 base 更新为 h，后续快照可直接做差）。
    return { key: target.key, hash: h }
  }
  const reconstruct = async (parsed) => {
    const d = parsed.value
    if (typeof d.key !== 'string' || typeof d.base !== 'string' || typeof d.to !== 'string' || d.v !== C.version) return undefined
    const baseText = await readBase(d.key, d.base)
    if (baseText === undefined) return undefined
    let base
    try {
      base = JSON.parse(baseText)
    } catch (_e) {
      return undefined
    }
    let out
    if (d.kind === 'follow') out = applyFollow(base, d.patch)
    else if (d.kind === 'control') out = applyControl(base, d.patch)
    else if (d.kind === 'workspace') out = d.patch === null ? base : applyValue(base, d.patch)
    else return undefined
    const outText = JSON.stringify(out)
    if ((await hashText(outText)) !== d.to) return undefined
    const saved = await putBase(d.key, outText, d.to)
    if (!saved) return undefined
    return { text: JSON.stringify({ type: 'item', streamId: parsed.streamId, value: out }), key: d.key, hash: d.to }
  }
  const connect = (url) => {
    const entries = Object.keys(index.bases)
      .map((k) => [k, index.bases[k]])
      .filter(([, v]) => v !== null && typeof v === 'object' && typeof v.h === 'string')
      .sort((a, b) => (b[1].t || 0) - (a[1].t || 0))
      .slice(0, C.maxBases)
    protectedKeys = new Set(entries.map(([k]) => k))
    const bases = {}
    for (const [k, v] of entries) bases[k] = v.h
    const target = url + (url.indexOf('?') >= 0 ? '&' : '?') + C.param + '=' + encodeURIComponent(JSON.stringify({ v: C.version, bases }))
    const raw = new g.WebSocket(target)
    const messageListeners = new Map()
    const awaiting = new Map() // streamId -> buffered texts awaiting full resend
    const deliver = (data) => {
      for (const [fn, once] of [...messageListeners]) {
        if (once) messageListeners.delete(fn)
        try {
          fn({ data })
        } catch (_e) {}
      }
    }
    const sendControl = async (message) => {
      try {
        if (typeof raw.send === 'function') {
          const p = raw.send(JSON.stringify(message))
          if (p !== null && typeof p === 'object' && typeof p.then === 'function') await p
        }
      } catch (_e) {}
    }
    const handleText = async (text) => {
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (_e) {
        // 宿主发来的非 JSON 文本（不该有）原样交给 DSH。
        deliver(text)
        return
      }
      if (parsed === null || typeof parsed !== 'object') {
        deliver(text)
        return
      }
      if (parsed.type === 'item' && parsed.value !== null && typeof parsed.value === 'object' && parsed.value.type === C.frameType) {
        let full
        try {
          full = await reconstruct(parsed)
        } catch (_e) {
          full = undefined
        }
        if (full === undefined) {
          // 本地没有 base / 还原校验失败：请求宿主立刻重发全量，并缓冲该流后续帧。
          const streamId = parsed.streamId
          awaiting.set(streamId, [])
          try {
            await sendControl({ type: C.needFull, key: parsed.value.key })
          } catch (_e) {}
          return
        }
        deliver(full.text)
        return
      }
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.streamId === 'string' && awaiting.has(parsed.streamId)) {
        const buf = awaiting.get(parsed.streamId)
        const isFull = parsed.type === 'item' && parsed.value !== null && typeof parsed.value === 'object' && (parsed.value.type === 'snapshot' || parsed.value.type === 'baseline') && targetOf(parsed.value) !== undefined
        if (!isFull) {
          buf.push(text)
          return
        }
        awaiting.delete(parsed.streamId)
        try {
          const stored = await rememberFull(parsed)
          if (stored !== undefined) await sendControl({ type: C.ack, key: stored.key, hash: stored.hash })
        } catch (_e) {}
        deliver(text)
        for (const buffered of buf) deliver(buffered)
        return
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.type === 'item') {
        try {
          const stored = await rememberFull(parsed)
          if (stored !== undefined) await sendControl({ type: C.ack, key: stored.key, hash: stored.hash })
        } catch (_e) {}
      }
      deliver(text)
    }
    let chain = Promise.resolve()
    // 串行链里还没做完的帧数：只要有一帧在做异步还原/落盘，后面所有帧都必须排队，不能插队同步交付
    // （否则快照还在算哈希时，紧随其后的实时增量帧会先到 DSH，打乱「首帧必须是快照」的顺序）。
    let pending = 0
    raw.addEventListener('message', (event) => {
      const data = event.data
      if (typeof data !== 'string') {
        deliver(data)
        return
      }
      // 廉价预筛：只有可能做差的帧（快照/基线，或宿主发来的差分帧本身）才进异步串行链；
      // 其它帧（包括所有实时增量）在没有待处理帧时直接同步交付，不改变它们的时序。
      const maybeDelta =
        data.length >= 32 &&
        (data.indexOf('"type":"snapshot"') >= 0 ||
          data.indexOf('"type":"baseline"') >= 0 ||
          data.indexOf('"type":"' + C.frameType + '"') >= 0)
      if (!maybeDelta && pending === 0 && awaiting.size === 0) {
        deliver(data)
        return
      }
      pending += 1
      chain = chain.then(() => handleText(data), () => handleText(data)).then(
        () => {
          pending -= 1
        },
        () => {
          pending -= 1
        },
      )
    })
    // 连接对象的完整事件面（DSH 用 addEventListener + {once:true}；也会用 removeEventListener 解绑）。
    let closed = false
    const eventListeners = new Map()
    const emit = (type, event) => {
      const fns = [...(eventListeners.get(type) ?? [])]
      if (type === 'close') eventListeners.delete(type)
      for (const fn of fns) {
        try {
          fn(event)
        } catch (_e) {}
      }
    }
    const rawOnOpen = () => emit('open', { type: 'open' })
    const rawOnError = (event) => emit('error', { type: 'error', error: event?.error })
    const rawOnClose = (event) => {
      closed = true
      emit('close', { type: 'close', code: event?.code, reason: event?.reason, wasClean: event?.wasClean })
    }
    raw.addEventListener('open', rawOnOpen)
    raw.addEventListener('error', rawOnError)
    raw.addEventListener('close', rawOnClose)
    return {
      get readyState() {
        return raw.readyState
      },
      get bufferedAmount() {
        return raw.bufferedAmount
      },
      get url() {
        return raw.url
      },
      get protocol() {
        return raw.protocol
      },
      get extensions() {
        return raw.extensions
      },
      get binaryType() {
        return raw.binaryType
      },
      set binaryType(value) {
        try {
          raw.binaryType = value
        } catch (_e) {}
      },
      addEventListener(type, fn, opts) {
        if (type === 'message') {
          if (typeof fn !== 'function') return
          messageListeners.set(fn, opts !== null && typeof opts === 'object' && opts.once === true)
          return
        }
        if (typeof fn !== 'function') return
        const options = opts !== null && typeof opts === 'object' ? opts : {}
        if (options.once === true) {
          const once = (event) => {
            eventListeners.get(type)?.delete(once)
            try {
              fn(event)
            } catch (_e) {}
          }
          once.__fn = fn
          if (!eventListeners.has(type)) eventListeners.set(type, new Set())
          eventListeners.get(type).add(once)
          return
        }
        if (!eventListeners.has(type)) eventListeners.set(type, new Set())
        eventListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'message') {
          messageListeners.delete(fn)
          return
        }
        const set = eventListeners.get(type)
        if (set === undefined) return
        set.delete(fn)
        for (const listener of [...set]) if (listener.__fn === fn) set.delete(listener)
      },
      send(data) {
        raw.send(data)
      },
      close(code, reason) {
        if (closed) return
        try {
          raw.close(code, reason)
        } catch (_e) {}
      },
    }
  }
  // DSH 的 Web 外壳在我们注入之后会**整对象替换** `globalThis.__DSH_TRANSPORT__ = { ownsHost, streamBaseUrl }`
  // （见 shell：`i.__DSH_TRANSPORT__={ownsHost:!0,streamBaseUrl:n}`），connection 插件随后才读它。
  // 所以不能只在当前对象上挂 createWebSocket：用访问器接管这个全局，每次被赋值时都把工厂挂到新对象上，
  // 否则外壳一赋值我们的包装就丢了，差量客户端收不到任何帧。
  const install = (transport) => {
    if (transport !== null && (typeof transport === 'object' || typeof transport === 'function')) {
      if (typeof transport.createWebSocket !== 'function') {
        try {
          transport.createWebSocket = connect
        } catch (_e) {}
      }
      // 只读 RPC 条件缓存/值级差分的客户端包装（rpc-cache.js 内联脚本先执行，把包装挂在全局）。
      // connection 插件用 `transport?.fetch ?? 全局fetch` 发 RPC，所以要让 transport 上也带同一份包装。
      const rpcFetch = g.__DSH_TAILSCALE_REMOTE_RPC_FETCH__
      if (typeof transport.fetch !== 'function' && typeof rpcFetch === 'function') {
        try {
          transport.fetch = rpcFetch
        } catch (_e) {}
      }
    }
    return transport
  }
  let current = g.__DSH_TRANSPORT__
  install(current)
  try {
    Object.defineProperty(g, '__DSH_TRANSPORT__', {
      configurable: true,
      enumerable: true,
      get() {
        return current
      },
      set(value) {
        current = install(value)
      },
    })
  } catch (_e) {
    if (current === undefined) {
      current = {}
      try {
        g.__DSH_TRANSPORT__ = current
      } catch (_e2) {}
    }
    install(current)
  }
  g[C.marker] = C.version
}

/**
 * 内联进 index 的客户端脚本源码。
 * @returns 可内联的脚本文本。
 */
export function deltaClientSource() {
  const config = {
    version: DELTA_VERSION,
    marker: DELTA_MARKER,
    frameType: DELTA_FRAME_TYPE,
    needFull: DELTA_NEED_FULL_TYPE,
    ack: DELTA_ACK_TYPE,
    param: DELTA_PARAM,
    store: DELTA_CACHE_NAME,
    indexKey: DELTA_INDEX_KEY,
    origin: 'https://delta.dsh.invalid/',
    maxBases: 16,
    maxFollow: 12,
  }
  return `(${deltaClientMain.toString()})(${JSON.stringify(config)})`
}

/**
 * 把做差客户端脚本插到第一个 module script 之前（必须早于任何模块执行）。
 * 与 `injectFirmwareClient` 同口径；失败时原样返回。
 */
export function injectDeltaClient(html, source) {
  if (typeof html !== 'string' || typeof source !== 'string' || source === '') return { html, changed: false }
  const tag = `<script data-dsh-tailscale-remote-delta>${source.replaceAll('</script', '<\\/script')}</script>`
  const moduleAt = html.search(/<script[^>]*type="module"/i)
  if (moduleAt >= 0) return { html: `${html.slice(0, moduleAt)}${tag}${html.slice(moduleAt)}`, changed: true }
  const headEnd = html.search(/<\/head>/i)
  if (headEnd < 0) return { html, changed: false }
  return { html: `${html.slice(0, headEnd)}${tag}${html.slice(headEnd)}`, changed: true }
}

