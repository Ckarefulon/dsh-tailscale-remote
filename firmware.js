// 「固件」：远端页面把客户端代码**按模块**存在本地（Cache Storage），只传缺的那几个。
//
// 背景（实测 DSH 0.3.x）：
//   - 客户端每个模块的脚本都由 `__DSH_TRANSPORT__.loadBundle(url)` 加载
//     （`dsh-client-modules/src/client/main-realm.ts` 的默认实现就是插 `<script src>`）；
//     shell 入口把 `globalThis.__DSH_TRANSPORT__.loadBundle` 透传进模块系统
//     （`index-*.js`: `r.create({ ...loadBundle: o.loadBundle })`）。
//   - DSH 自己会把模块**合并**成少数几个 combo URL（本机 122 个模块 → 4 条，最大的 2 MB）。
//     合并的好处是请求数少；坏处是**缓存单位是整条 combo**：一个成员变了，整条 URL 变，
//     2 MB 全部重下。这正是「固件偶尔像重新加载」的根因。
//
// 本模块的做法：**combo URL 只当「这次要哪些模块」的提示，不当缓存键**。
//   - 缓存键是 `id@rev`（rev 是 DSH 每行各自的元数据哈希，一个包变了只有它自己变）；
//   - 冷启动：**一个** POST 把当前 boot 图里所有模块一次要回来（比现在 4 条 combo 还少），
//     边说边写进本地库；
//   - 之后命中就从库里取，**一个请求都不发**；真有包更新时才发一个只含它的小 POST。
//
// 于是请求数：冷启动 1 个（现在 4 个），不变时 0 个，单包变更时 1 个小请求。
//
// 这里只放**纯逻辑**（URL 解析、帧编解码、内联客户端源码），HTTP 与磁盘动作留在 index.js。

/** 固件路由前缀。刻意与 `/plugins`、`/remote-lite-plugins` 都不同（重复注册会抛）。 */
export const FIRMWARE_ROUTE = '/remote-firmware'

/** 取缺失模块的端点（客户端 `fetch` 打的就是它）。 */
export const FIRMWARE_PATH = `${FIRMWARE_ROUTE}/load`

/**
 * 固件协议版本。**存储布局/帧格式一变就 +1**：本地库名字里带它，老库自然作废，
 * 不会拿旧格式去解析新字节。
 */
export const FIRMWARE_VERSION = 1

/** 页面上「固件已装」的标记全局（幂等用，也方便排查）。 */
export const FIRMWARE_MARKER = '__DSH_TAILSCALE_REMOTE_FIRMWARE__'

/** combo URL 里每个资源的固定后缀（DSH 只用 `client.js`）。 */
const CLIENT_SUFFIX = '/client.js'

/** 包内 chunk 文件名（与 `client-modules` 的 `CLIENT_CHUNK_FILE` 同口径）。 */
const CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

/**
 * 认一个**包内 chunk** URL：`plugins/<id>/<fileName>?rev=<rev>`（精简路由同理）。
 *
 * 为什么 chunk 不能当普通资源走 `<script src>`：DSH 的 `require.async` / `require` 按需
 * 加载的代码块（比如 `dsh-client-ui-react` 的 react / jsx-runtime / react-dom 五个块、
 * `dsh-experimental-inspector` 的 settings 块）全都走 `loadBundle(url)` → `loadShared` →
 * `packageRealms.execute` → `main.execute` → `this.loadBundle(script.url)`。它们与主包
 * **同一个 rev**（row.rev），只是文件名不同。不接管它们，这些块每次都会绕过固件走网络。
 * @param url - `loadBundle` 收到的 URL。
 * @returns `{ id, fileName, rev }`；不是 chunk 或 rev 不可信时 undefined。
 */
export function parseChunkUrl(url) {
  if (typeof url !== 'string') return undefined
  // 文档相对形态没有前导斜杠（`plugins/...`），绝对 URL 才有，所以前缀要兼容两种。
  const match = /(?:^|\/)(?:plugins|remote-lite-plugins)\/([^?#]+)\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)\?([^#]*)$/.exec(url)
  if (match === null) return undefined
  const id = match[1]
  const fileName = match[2]
  // 包名里不能出现 `..` 段或反斜杠（防路径穿越）；`client-modules` 的包名本来也长不成这样。
  if (id === '' || id.split('/').some((part) => part === '' || part === '.' || part === '..') || id.includes('\\')) return undefined
  // `client.node.js` 是 Node 侧入口，`client-modules` 自己也不把它当 chunk 发。
  if (fileName === 'client.node.js' || fileName.startsWith('client.node.')) return undefined
  const revMatch = /(?:^|&)rev=([^&]+)/.exec(match[3])
  if (revMatch === null) return undefined
  const rev = decodeURIComponent(revMatch[1])
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(rev)) return undefined
  return { id, fileName, rev }
}

/**
 * 从一个 combo URL 里取出模块 id 列表；不是 combo（单包 URL、chunk）时返回 undefined。
 *
 * 形态（DSH 与精简路由都用同一套）：
 *   `plugins/??pkg-a/client.js,pkg-b/client.js&rev=xxxx`
 *   `remote-lite-plugins/??pkg-a/client.js&rev=xxxx`
 * 注意 `??` 之后全是查询，`&rev=` 可能不存在（chunk 用 `?rev=`），所以两种都要截断。
 * @param url - `loadBundle` 收到的 URL（文档相对或绝对都可以）。
 * @returns 有序模块 id 列表；不是可识别的 combo 时 undefined。
 */
export function parseBundleIds(url) {
  if (typeof url !== 'string') return undefined
  const at = url.indexOf('/??')
  if (at < 0) return undefined
  let list = url.slice(at + 3)
  const revAt = list.indexOf('&rev=')
  if (revAt >= 0) list = list.slice(0, revAt)
  const queryAt = list.indexOf('?')
  if (queryAt >= 0) list = list.slice(0, queryAt)
  if (list === '') return undefined
  const ids = []
  for (const part of list.split(',')) {
    if (!part.endsWith(CLIENT_SUFFIX)) return undefined
    const id = part.slice(0, -CLIENT_SUFFIX.length)
    // 包名至少要有一个字符，且不能带查询/空段（防拼接出畸形 URL）。
    if (id === '' || id.includes('?')) return undefined
    ids.push(id)
  }
  return ids
}

/**
 * 读一个 combo URL 上自带的 rev —— **只有当它不是「单成员 batch 的组合 rev」时才算数**。
 *
 * 两种 URL 形态长得一模一样（`plugins/??pkg/client.js&rev=X`），但 X 的含义不同：
 *   - 初始加载：`initialUrl = batch.url`，X 是**整条合并的哈希**（哪怕这条只有一个成员，
 *     也还是组合哈希，与 row.rev 不同）。此时必须用 boot 图里的 row.rev；
 *   - HMR 换包：`atRevision(row.url, rev)`，X 是**该包自己的新 rev**，必须覆盖图里的旧值，
 *     否则会命中旧字节、执行过期代码。
 * 判据：X 等于该包所在 batch 的 rev → 是初始加载的组合 rev，忽略；否则 → HMR 的包 rev。
 * @param url - `loadBundle` 收到的 URL。
 * @param ids - 同一个 URL 解析出来的模块 id。
 * @param batchRev - 该 id 所在 batch 的 rev（来自 boot 图）；未知时传 undefined。
 * @returns 该 URL 声明的 rev；不可用时 undefined。
 */
export function revisionOfUrl(url, ids, batchRev) {
  if (typeof url !== 'string' || !Array.isArray(ids) || ids.length !== 1) return undefined
  const match = /[?&]rev=([^&#]+)/.exec(url)
  if (match === null) return undefined
  const rev = decodeURIComponent(match[1])
  // DSH 现在的 rev 是 12 位十六进制（`HASH_REVISION_LENGTH`），但别把形状焊死：
  // 只要求「像一段不透明标识、且不可能带路径分隔符」。放宽是安全的一侧 ——
  // 误判成有效 rev 只会多取一次字节；误判成无效会命中**旧**字节并执行过期代码。
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(rev)) return undefined
  if (typeof batchRev === 'string' && batchRev === rev) return undefined
  return rev
}

/**
 * 把若干模块的字节拼成一个帧：首行 JSON 头（含每段长度），之后是各段原始字节。
 *
 * 为什么用长度前缀而不是分隔符：脚本正文里什么字节都可能出现，只有长度是可信的。
 * 为什么每段是**各自成篇**的字节（每段已用 `;\n` 收尾）：客户端要按模块分开存
 * （缓存粒度就是它），执行时按顺序拼起来即可 —— 与服务端 `composeComboBody` 同口径。
 * @param items - `[{ id, rev, body }]`，body 是 Buffer。
 * @param options - `{ stale }`：宿主认为这些 id 已过期（客户端应丢弃本地副本）。
 * @returns 要发出去的 Buffer。
 */
export function frameFirmwareResponse(items, options = {}) {
  const stale = Array.isArray(options.stale) ? options.stale.filter((id) => typeof id === 'string') : []
  const header = JSON.stringify({
    version: FIRMWARE_VERSION,
    items: items.map((item) => ({
      id: item.id,
      rev: item.rev,
      len: item.body.length,
      // chunk 与主包共用 `id`，必须带上文件名，客户端才能把它存到 chunk 的缓存键下。
      ...(typeof item.fileName === 'string' ? { fileName: item.fileName } : {}),
    })),
    ...(stale.length === 0 ? {} : { stale }),
  })
  return Buffer.concat([Buffer.from(`${header}\n`, 'utf8'), ...items.map((item) => item.body)])
}

/**
 * 解析一帧（`frameFirmwareResponse` 的逆运算）。客户端侧的逻辑在内联源码里另写一份，
 * 两边算法必须一致（测试会交叉验证）。
 * @param buffer - 完整帧字节。
 * @returns `{ version, items: [{ id, rev, body }], stale }`。
 * @throws 帧不完整或头部不合法时抛错（调用方据此退回普通加载）。
 */
export function parseFirmwareFrame(buffer) {
  const bytes = Buffer.from(buffer)
  const newline = bytes.indexOf(0x0a)
  if (newline < 0) throw new Error('firmware: frame has no header line')
  const head = JSON.parse(bytes.subarray(0, newline).toString('utf8'))
  if (head === null || typeof head !== 'object' || !Array.isArray(head.items)) {
    throw new Error('firmware: frame header has no items')
  }
  const items = []
  let at = newline + 1
  for (const item of head.items) {
    if (item === null || typeof item !== 'object') throw new Error('firmware: item is not an object')
    if (typeof item.id !== 'string' || typeof item.rev !== 'string' || !Number.isInteger(item.len) || item.len < 0) {
      throw new Error('firmware: item must carry string id/rev and integer len')
    }
    const end = at + item.len
    if (end > bytes.length) throw new Error('firmware: frame is truncated')
    items.push({
      id: item.id,
      rev: item.rev,
      body: bytes.subarray(at, end),
      ...(typeof item.fileName === 'string' ? { fileName: item.fileName } : {}),
    })
    at = end
  }
  const stale = Array.isArray(head.stale) ? head.stale.filter((id) => typeof id === 'string') : []
  return { version: head.version, items, stale }
}

/**
 * 内联进 index 的客户端半边：装 `loadBundle`、维护本地固件库、按需取增量。
 *
 * 为什么内联而不做成一个 `.js`：它必须在 shell 的 module script **之前**同步装好
 * `__DSH_TRANSPORT__.loadBundle`，否则模块系统已经拿着默认实现了。内联脚本在解析时
 * 立即执行，module script 是延迟执行的，所以顺序天然正确；而且内联不多一次往返。
 *
 * 安全阀（任何一步不满足都**退回 DSH 自己的加载方式**，页面照旧能开）：
 *   - 没有 `caches`（隐私模式 / 老浏览器）→ 不装；
 *   - 读不到 `__DSH_BOOT__` / 某个 id 没有 rev → 那一条 URL 退回 `<script src>`；
 *   - 帧解析失败、请求非 2xx → 同上。
 * @returns 可内联的脚本文本。
 */
export function firmwareClientSource() {
  const config = JSON.stringify({
    version: FIRMWARE_VERSION,
    path: FIRMWARE_PATH,
    marker: FIRMWARE_MARKER,
    store: `dsh-tailscale-remote-firmware-v${String(FIRMWARE_VERSION)}`,
    origin: 'https://firmware.dsh.invalid/',
  })
  return `(()=>{
const C=${config}
const g=globalThis
if(g[C.marker]!==undefined)return
if(typeof g.caches==='undefined'||typeof g.caches.open!=='function')return
const revOf=new Map()
const batchRevOf=new Map()
let release
let ready=false
let opening=null
let priming=null
let chunkBatch=null
const store=()=>opening!==null?opening:(opening=caches.open(C.store))
const prime=()=>{
 if(ready)return true
 const boot=g.__DSH_BOOT__
 if(boot===null||typeof boot!=='object'||!Array.isArray(boot.entries))return false
 for(const row of boot.entries){
  if(row===null||typeof row!=='object')continue
  if(typeof row.id!=='string'||typeof row.rev!=='string')continue
  revOf.set(row.id,row.rev)
 }
 for(const batch of Array.isArray(boot.batches)?boot.batches:[]){
  if(batch===null||typeof batch!=='object'||typeof batch.rev!=='string'||!Array.isArray(batch.entries))continue
  for(const id of batch.entries)batchRevOf.set(id,batch.rev)
 }
 release=boot.release
 ready=true
 return true
}
const idsOf=(url)=>{
 if(typeof url!=='string')return undefined
 const at=url.indexOf('/??')
 if(at<0)return undefined
 let list=url.slice(at+3)
 const revAt=list.indexOf('&rev=')
 if(revAt>=0)list=list.slice(0,revAt)
 const qAt=list.indexOf('?')
 if(qAt>=0)list=list.slice(0,qAt)
 if(list==='')return undefined
 const ids=[]
 for(const part of list.split(',')){
  if(!part.endsWith('/client.js'))return undefined
  const id=part.slice(0,-'/client.js'.length)
  if(id===''||id.indexOf('?')>=0)return undefined
  ids.push(id)
 }
 return ids
}
// 包内 chunk：\`plugins/<id>/<fileName>?rev=<rev>\`（精简路由同理）。与主包同一个 rev。
const chunkOf=(url)=>{
 if(typeof url!=='string')return undefined
 const m=/(?:^|\\/)(?:plugins|remote-lite-plugins)\\/([^?#]+)\\/(client\\.[A-Za-z0-9][A-Za-z0-9._-]*\\.js)\\?([^#]*)$/.exec(url)
 if(m===null)return undefined
 const fileName=m[2]
 if(fileName==='client.node.js'||fileName.startsWith('client.node.'))return undefined
 const rm=/(?:^|&)rev=([^&]+)/.exec(m[3])
 if(rm===null)return undefined
 const rev=decodeURIComponent(rm[1])
 if(!/^[A-Za-z0-9_-]{6,64}$/.test(rev))return undefined
 return { id:m[1], fileName, rev }
}
const revOfUrl=(url,ids)=>{
 if(ids.length!==1)return undefined
 const m=/[?&]rev=([^&#]+)/.exec(url)
 if(m===null)return undefined
 const rev=decodeURIComponent(m[1])
 if(!/^[A-Za-z0-9_-]{6,64}$/.test(rev))return undefined
 // 初始加载给的是 batch.url，它的 rev 是整条合并的哈希（哪怕只有一个成员）；
 // 只有 HMR 换包时 URL 上的 rev 才是该包自己的新 rev。相等即组合 rev，忽略。
 const batchRev=batchRevOf.get(ids[0])
 if(typeof batchRev==='string'&&batchRev===rev)return undefined
 return rev
}
const key=(id,rev)=>C.origin+encodeURIComponent(id)+'@'+rev
const chunkKey=(id,fileName,rev)=>C.origin+'chunk/'+encodeURIComponent(id)+'/'+fileName+'@'+rev
const runScript=(code)=>{
 const el=document.createElement('script')
 el.textContent=code
 document.head.appendChild(el)
 el.remove()
}
const plainLoad=(url)=>new Promise((resolve,reject)=>{
 const el=document.createElement('script')
 el.async=true
 el.src=url
 el.addEventListener('load',()=>{el.remove();resolve()},{once:true})
 el.addEventListener('error',()=>{el.remove();reject(new Error('client-modules: bundle script '+url+' failed to load'))},{once:true})
 document.head.appendChild(el)
})
// 请求体里每项是「模块 id」或「模块 id + / + chunk 文件名」。宿主按同一口径解析。
const request=async(wanted)=>{
 const response=await fetch(C.path,{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify({release,ids:[...wanted]})})
 if(!response.ok)throw new Error('firmware: '+String(response.status))
 const bytes=new Uint8Array(await response.arrayBuffer())
 const newline=bytes.indexOf(10)
 if(newline<0)throw new Error('firmware: frame has no header line')
 const head=JSON.parse(new TextDecoder().decode(bytes.subarray(0,newline)))
 if(head===null||typeof head!=='object'||!Array.isArray(head.items))throw new Error('firmware: frame header has no items')
 const cache=await store()
 const decoder=new TextDecoder()
 let at=newline+1
 for(const item of head.items){
  const end=at+item.len
  if(end>bytes.length)throw new Error('firmware: frame is truncated')
  const code=decoder.decode(bytes.subarray(at,end))
  at=end
  if(typeof item.fileName==='string'){
   try{await cache.put(chunkKey(item.id,item.fileName,item.rev),new Response(code,{headers:{'content-type':'text/javascript; charset=utf-8'}}))}catch(_e){}
  }else{
   revOf.set(item.id,item.rev)
   wanted.delete(item.id)
   try{await cache.put(key(item.id,item.rev),new Response(code,{headers:{'content-type':'text/javascript; charset=utf-8'}}))}catch(_e){}
  }
 }
}
const readOne=async(id)=>{
 const rev=revOf.get(id)
 if(typeof rev!=='string')return undefined
 try{
  const hit=await (await store()).match(key(id,rev))
  return hit===undefined?undefined:await hit.text()
 }catch(_e){return undefined}
}
const readChunk=async(chunk)=>{
 try{
  const hit=await (await store()).match(chunkKey(chunk.id,chunk.fileName,chunk.rev))
  return hit===undefined?undefined:await hit.text()
 }catch(_e){return undefined}
}
const ensureAll=async()=>{
 const wanted=new Set()
 for(const id of revOf.keys())if(await readOne(id)===undefined)wanted.add(id)
 if(wanted.size===0)return
 await request(wanted)
}
const load=async(url)=>{
 if(!prime())return plainLoad(url)
 const ids=idsOf(url)
 if(ids!==undefined){
  const pinned=revOfUrl(url,ids)
  if(pinned!==undefined)revOf.set(ids[0],pinned)
  if(priming===null)priming=ensureAll().catch(()=>{})
  try{await priming}catch(_e){}
  const bodies=[]
  for(const id of ids){
   const body=await readOne(id)
   if(typeof body!=='string')return plainLoad(url)
   bodies.push(body)
  }
  runScript(bodies.join(''))
  return
 }
 const chunk=chunkOf(url)
 if(chunk===undefined)return plainLoad(url)
 let code=await readChunk(chunk)
 if(typeof code!=='string'){
  // 同一时刻被点名的 chunk（比如 react 那五个块会一起到）合并成**一次** POST。
  // 必须用宏任务攒批（setTimeout 0），不能用 queueMicrotask：并发的 load() 各自要先
  // await readChunk（微任务），微任务里就 flush 会把它们关在批次外面 —— 后加入的 chunk
  // 永远发不出去，醒来读不到字节就回退网络。宏任务保证同一轮到达的都已入批。
  const key=chunk.id+'/'+chunk.fileName
  let batch=chunkBatch
  if(batch===null){
   batch=chunkBatch={wanted:new Set(),waiters:[]}
   setTimeout(()=>{
    chunkBatch=null
    request(batch.wanted).then(()=>{for(const r of batch.waiters)r()},()=>{for(const r of batch.waiters)r()})
   },0)
  }
  batch.wanted.add(key)
  await new Promise((resolve)=>{batch.waiters.push(resolve)})
  code=await readChunk(chunk)
 }
 if(typeof code!=='string')return plainLoad(url)
 runScript(code)
}
const guarded=(url)=>load(url).catch(()=>plainLoad(url))
const transport=g.__DSH_TRANSPORT__||(g.__DSH_TRANSPORT__={})
transport.loadBundle=guarded
g[C.marker]=C.version
})()`
}

/**
 * 从 index.html 里删掉「会被固件重复下载」的 combo 预载。
 *
 * 只删 `<link rel="preload" as="script">` 那几条 application 预载：它们的作用只是让浏览器
 * 提前下载整条 combo，而固件装上之后模块字节走 `/remote-firmware/load`（一次全量 POST），
 * 留着只会**把同一批字节下两遍**。
 *
 * **绝不能删 bootstrap 那个 `<script src="plugins/??…client-modules…">`**：
 * 模块系统本身要靠它执行、把 registration 塞进 `pendingQueue`，HTML 里那段内联队列脚本的
 * `create()` 会 `pendingQueue.findIndex(...)`，找不到就直接抛
 * `client-modules: HTML did not preload …/client.js` —— 整页白屏。它也不能走 `loadBundle`：
 * `loadBundle` 正是这个模块建立之后才存在的东西（自举的鸡生蛋）。它是 parser-blocking 的
 * 12 KB，本来就走 HTTP 缓存，留着不亏。
 * @param html - 已经过精简改写的 index.html。
 * @returns `{ html, removed }`。
 */
export function dropDuplicatedLoads(html) {
  if (typeof html !== 'string') return { html, removed: 0 }
  let removed = 0
  const out = html.replace(
    /<link rel="preload" as="script" href="(?:\.\/)?(?:plugins|remote-lite-plugins)\/\?\?[^"]*">/g,
    () => {
      removed += 1
      return ''
    },
  )
  return { html: out, removed }
}

/**
 * 把固件脚本插到第一个 module script **之前**（必须早于它执行，也早于任何模块脚本）。
 *
 * 为什么不用 `</head>` 之前：`<script type="module">` 是延迟执行的，而普通内联脚本
 * 解析即执行，所以只要插在 head 里就够早。这里插在 module script 之前更保险 ——
 * 将来 DSH 若改成同步脚本，顺序依然正确。
 * @param html - 已含 `__DSH_BOOT__` 的 index.html。
 * @param source - `firmwareClientSource()` 的产物。
 * @returns `{ html, changed }`。
 */
export function injectFirmwareClient(html, source) {
  if (typeof html !== 'string' || typeof source !== 'string' || source === '') {
    return { html, changed: false }
  }
  const tag = `<script data-dsh-tailscale-remote-firmware>${source.replaceAll('</script', '<\\/script')}</script>`
  const moduleAt = html.search(/<script[^>]*type="module"/i)
  if (moduleAt >= 0) return { html: `${html.slice(0, moduleAt)}${tag}${html.slice(moduleAt)}`, changed: true }
  const headEnd = html.search(/<\/head>/i)
  if (headEnd < 0) return { html, changed: false }
  return { html: `${html.slice(0, headEnd)}${tag}${html.slice(headEnd)}`, changed: true }
}
