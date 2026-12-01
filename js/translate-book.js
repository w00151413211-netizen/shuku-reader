// 整本翻译模块：长按书架图书触发「一键翻译整本书」。
// 用谷歌翻译把全书段落一次性译好并缓存到 IndexedDB；之后阅读时直接复用缓存，
// 不再逐段联网。同时把书中生词批量预译，写入全局 dict 缓存，使点词查义也能离线。
//
// 关键健壮性设计（历史 bug：进度永远停在 0%、生词只缓存一半就停）：
//  1) 每个请求都有硬超时（REQ_TIMEOUT），不会因为 fetch 挂住而让整批 Promise.all 永久等待；
//  2) 多通道自动降级（google gtx → clients5 → LibreTranslate），单通道故障不影响整体；
//  3) 通道熔断后带「冷却窗」自动恢复：长任务中途被限流不会永久失效，冷却后自动续上；
//  4) 段落文本去重后再请求（同段落只翻译一次），大幅减少请求数与触发限流的概率；
//  5) 每完成一批立刻回报进度；阶段性落盘，取消/失败都保留已译部分，可断点续译；
//  6) 生词预缓存使用独立的翻译器实例（不继承正文阶段的熔断），且去掉「2 分钟硬截止」，
//     改为「可取消 + 按请求超时 + 通道冷却恢复」，确保 2000 个生词能真正缓存完。
import { makeBook } from '../lib/foliate/view.js?v=23'
import { CORE_DICT } from './core-dict.js?v=23'
import {
  putBookTranslation, bulkSetDict, getBookTranslation, deleteBookTranslation,
} from './store.js?v=23'

const PARA_SELECTOR = 'p, li, blockquote, dd, h1, h2, h3, h4'
// 离线核心词表已覆盖高频词，生词预缓存只针对「离线词典没收录」的词，
// 既废除了原先「仅前 2000 词频」的硬上限，又把在线请求量压到最小。
const OFFLINE_SET = new Set(Object.keys(CORE_DICT))
// 单次请求的文本上限：超长段落先按句子切分再分别翻译，否则谷歌会返回 400，
// 这是「整本显示已译、实际很多段落没有译文」的主要成因之一。
const MAX_SEG = 600
const CONCURRENCY = 4
const REQ_TIMEOUT = 10000       // 单次 HTTP 请求硬超时（毫秒）
const MAX_FAIL_STREAK = 10      // 连续失败段落数上限 → 判定网络不可用，立即中断并报错
const SAVE_EVERY = 40           // 每译好多少段落盘一次
const WORD_LIMIT = 30000        // 生词预缓存安全上限（按词频排序；离线已收录的词不计入，实际远小于此）
const WORD_CONC = 4             // 生词并发数
const WORD_RETRY = 3            // 单个生词失败重试次数（吸收限流/抖动）

const enc = encodeURIComponent
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hasCJK = s => /[一-鿿]/.test(s || '')
const abortErr = () => new DOMException('已取消', 'AbortError')
const LOG = (...a) => { try { console.log('[translate]', ...a) } catch (e) {} }

function normalize(t) {
  return String(t || '').replace(/\s+/g, ' ').trim()
}

// 按句末标点把长段落切成 <= MAX_SEG 的片段
function splitLong(text) {
  if (text.length <= MAX_SEG) return [text]
  const parts = []
  let buf = ''
  const sentences = text.match(/[^.!?。！？]+[.!?。！？]*["'”’)\]]*\s*/g) || [text]
  for (const s of sentences) {
    if (buf && buf.length + s.length > MAX_SEG) { parts.push(buf); buf = s }
    else buf += s
  }
  if (buf) parts.push(buf)
  return parts
}

// ---------- 网络层：带硬超时的 fetch ----------
// 用 Promise.race 兜底：即使底层 fetch 不响应 abort（DNS/TLS 黑洞、某些 WebView 实现），
// 定时器也会主动 reject，绝不会让整批 Promise.all 永久挂住（历史 bug：进度永远 0%）。
async function fetchWithTimeout(url, init, signal, ms = REQ_TIMEOUT) {
  if (signal?.aborted) throw abortErr()
  const ctrl = new AbortController()
  let timer = null
  let onAbort = null
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => {
      try { ctrl.abort() } catch (e) {}
      const err = new Error('请求超时'); err.code = 'TIMEOUT'; rej(err)
    }, ms)
  })
  const aborted = new Promise((_, rej) => {
    onAbort = () => { try { ctrl.abort() } catch (e) {} rej(abortErr()) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([fetch(url, { ...init, signal: ctrl.signal }), timeout, aborted])
  } catch (e) {
    if (e?.name === 'AbortError') {
      if (signal?.aborted) throw abortErr()
      const err = new Error('请求超时'); err.code = 'TIMEOUT'; throw err
    }
    throw e
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function statusError(r) {
  const e = new Error(`HTTP ${r.status}`)
  e.code = 'HTTP_' + r.status
  return e
}

// ---------- 翻译通道 ----------
function parseGtx(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null
  const t = data[0].map(x => (x && x[0]) || '').join('')
  return hasCJK(t) ? t.trim() : null
}
function parseClients5(data) {
  if (typeof data === 'string') return hasCJK(data) ? data.trim() : null
  if (Array.isArray(data)) {
    const s = data.map(x => (Array.isArray(x) ? (x[0] || '') : (typeof x === 'string' ? x : ''))).join('')
    return hasCJK(s) ? s.trim() : null
  }
  return null
}
function parseLibre(data) {
  const t = data && (data.translatedText || (data.translations && data.translations[0] && data.translations[0].text))
  return t && hasCJK(t) ? String(t).trim() : null
}

const PROVIDERS = [
  {
    name: 'google',
    run: (text, signal) => fetchWithTimeout(
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' + enc(text),
      {}, signal,
    ).then(async r => (r.ok ? parseGtx(await r.json()) : Promise.reject(statusError(r)))),
  },
  {
    name: 'google2',
    run: (text, signal) => fetchWithTimeout(
      'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN&q=' + enc(text),
      {}, signal,
    ).then(async r => (r.ok ? parseClients5(await r.json()) : Promise.reject(statusError(r)))),
  },
  {
    name: 'libre',
    run: (text, signal) => fetchWithTimeout('https://translate.argosopentech.com/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: text, source: 'auto', target: 'zh', format: 'text' }),
    }, signal,
    ).then(async r => (r.ok ? parseLibre(await r.json()) : Promise.reject(statusError(r)))),
  },
]

// 一次翻译任务的全部状态（每次调用独立，避免上一次取消/失败的残留影响这一次）
// opts.cooldown / timeoutCooldown：通道熔断后的冷却窗；timeoutCooldown 更短（超时=基本不可达）。
// opts.maxStall：所有通道持续不可用的累计时长上限，超过才判定真·离线并抛错中断。
function createTranslator(signal, opts = {}) {
  const dead = new Map()           // name -> 熔断解除时间戳(ms)
  const pfail = new Map()          // name -> 连续失败计数
  const COOLDOWN = opts.cooldown || 45000
  const TIMEOUT_COOLDOWN = opts.timeoutCooldown || 20000
  const MAX_STALL = opts.maxStall || 90000
  const state = { failStreak: 0, okCount: 0, lastError: '', timeoutCount: 0, stallMs: 0 }

  const isDead = name => {
    const until = dead.get(name)
    if (!until) return false
    if (Date.now() > until) { dead.delete(name); pfail.delete(name); return false }
    return true
  }
  const kill = (name, cooldown) => dead.set(name, Date.now() + cooldown)

  async function once(text) {
    // 全部通道当前熔断：等待最近的冷却窗结束再试（自动恢复，避免半途而废）。
    // 仅在「累计不可用时长」超过阈值时才判定为真正离线并中断，给短暂抖动/限流留足恢复空间。
    if (PROVIDERS.every(p => isDead(p.name))) {
      if (signal?.aborted) throw abortErr()
      const wait = Math.max(800, Math.min(...PROVIDERS.map(p => {
        const u = dead.get(p.name); return u ? u - Date.now() : 0
      })))
      state.stallMs += wait
      if (state.stallMs > MAX_STALL) {
        const err = new Error(state.timeoutCount
          ? '翻译请求超时（网络无法访问翻译服务）。请检查网络 / 代理后重试'
          : `无法连接翻译服务（${state.lastError || '网络受限'}）。请检查网络后重试`)
        err.code = 'NETWORK_DOWN'
        throw err
      }
      await sleep(Math.min(wait, 3000))   // 最多等 3s 一轮，期间可被取消
      if (signal?.aborted) throw abortErr()
      dead.clear(); pfail.clear()          // 冷却结束，清空熔断状态重新尝试
      return once(text)
    }
    for (const p of PROVIDERS) {
      if (isDead(p.name)) continue
      if (signal?.aborted) throw abortErr()
      try {
        const t = await p.run(text, signal)
        if (t) { pfail.set(p.name, 0); state.okCount++; return t }
        state.lastError = `${p.name} 未返回有效译文`
      } catch (e) {
        if (e?.name === 'AbortError') throw e
        const n = (pfail.get(p.name) || 0) + 1
        pfail.set(p.name, n)
        state.lastError = `${p.name} ${e?.code || e?.message || e}`
        if (e?.code === 'TIMEOUT') state.timeoutCount++
        LOG(`通道 ${p.name} 失败(${n}):`, e?.code || e?.message)
        // 同一通道连续失败 2 次 → 本次任务内熔断并冷却；超时是强信号（对方基本不可达），1 次即熔断
        if (n >= 2 || e?.code === 'TIMEOUT') kill(p.name, e?.code === 'TIMEOUT' ? TIMEOUT_COOLDOWN : COOLDOWN)
      }
    }
    return null   // 本轮所有可用通道都失败（可能部分熔断），由上层决定是否重试兜底
  }

  async function translate(text) {
    const segs = splitLong(text)
    if (segs.length === 1) {
      const t = await once(segs[0])
      return t
    }
    const out = []
    for (const s of segs) {
      if (signal?.aborted) throw abortErr()
      const t = await once(s)
      if (!t) return null            // 任一分段失败则不采用，避免残缺译文
      out.push(t)
      await sleep(20)
    }
    return out.join('')
  }

  return { state, translate, dead, isStalled: () => state.stallMs > MAX_STALL }
}

// ---------- 抽取全书段落 ----------
async function extractParas(file) {
  const book = await makeBook(file)
  const paras = []
  for (const section of book.sections || []) {
    let doc
    try { doc = await section.createDocument() } catch (e) { continue }
    if (!doc) continue
    for (const b of doc.querySelectorAll(PARA_SELECTOR)) {
      const t = normalize(b.textContent)
      if (t.length > 1) paras.push(t)
    }
  }
  return paras
}

// ---------- 生词收集（按词频取最常见的前 N 个，优先覆盖高频词）----------
function collectWords(paras, limit = WORD_LIMIT) {
  const freq = new Map()
  for (const p of paras) {
    for (const raw of p.split(/[^a-zA-Z']+/)) {
      const w = raw.toLowerCase().replace(/^'+|'+$/g, '')
      if (w.length >= 2 && /^[a-z]/.test(w) && !OFFLINE_SET.has(w)) {
        freq.set(w, (freq.get(w) || 0) + 1)
      }
    }
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(e => e[0])
}

// ---------- 生词预缓存（独立翻译器实例：不继承正文阶段的熔断）----------
// 设计要点：
//  - 不再有「2 分钟硬截止」——2000 个生词在 4 并发下真实耗时约 3~5 分钟，旧截止会砍掉一半；
//    改为「可取消 + 按请求超时 + 通道冷却恢复」，一定能跑完；
//  - 每个生词最多重试 WORD_RETRY 次（指数退避），吸收限流/抖动；
//  - 阶段内异常（含持续不可用）一律转为「停止并保住已缓存」，绝不丢已译数据；
//  - 增量落盘（每满一批写一次 IndexedDB），取消/失败都不丢失。
async function prewarmWords(wordArr, signal, onProgress, baseDone, grandTotal, translator) {
  const total = wordArr.length
  if (!total) return 0
  let i = 0, saved = 0, failed = 0, pending = []
  let stalled = false
  const flush = async () => {
    if (!pending.length) return
    const batch = pending; pending = []
    try { await bulkSetDict(batch) } catch (e) { LOG('生词落盘失败', e?.message || e) }
  }
  const report = (doneInWords) => {
    const done = baseDone + doneInWords
    onProgress?.({ phase: 'words', done, total: grandTotal })
  }
  try {
    while (i < total) {
      if (signal?.aborted) break
      const chunk = wordArr.slice(i, i + WORD_CONC)
      const zhs = await Promise.all(chunk.map(async w => {
        for (let attempt = 0; attempt < WORD_RETRY; attempt++) {
          try {
            const zh = await translator.translate(w)
            if (zh) return zh
          } catch (e) {
            if (e?.name === 'AbortError') throw e
            if (e?.code === 'NETWORK_DOWN') { stalled = true; return null }  // 持续不可用：停止生词缓存，保住已译
          }
          if (attempt < WORD_RETRY - 1) await sleep(140 * (attempt + 1))   // 退避后重试
        }
        return null
      }))
      if (stalled) break
      zhs.forEach((zh, k) => { if (hasCJK(zh)) { pending.push([chunk[k], zh]); saved++ } else failed++ })
      i += chunk.length
      if (pending.length >= 50) await flush()
      report(i)
      await sleep(35)
    }
  } finally {
    await flush()   // 无论正常结束还是中断，都已译生词必须落盘
  }
  if (failed) LOG(`生词预缓存：${saved} 成功，${failed} 失败`, stalled ? '（因持续不可用提前停止）' : '')
  else LOG(`生词预缓存完成：${saved} 个`)
  return saved
}

// ---------- 主流程 ----------
export async function translateWholeBook(file, bookId, opts = {}) {
  const { onProgress, onPhase, signal } = opts
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('离线状态无法翻译，请联网后再试')
  }

  onPhase?.('extract')
  let paras
  try {
    paras = await extractParas(file)
  } catch (e) {
    LOG('解析全书失败', e)
    throw new Error('解析书籍失败：' + (e?.message || e))
  }
  const total = paras.length
  if (!total) throw new Error('该书没有可翻译的正文内容')
  LOG(`共抽取 ${total} 段`)

  // 生词清单提前算好：既用于「按词频取前 N」，也用于计算总工作量（进度条统一口径）
  const wordArr = collectWords(paras, WORD_LIMIT)
  const wordTotal = wordArr.length
  const grandTotal = total + wordTotal   // 正文段 + 生词，作为统一进度分母

  // 断点续译：已有缓存里已译好的段落直接跳过（再次长按点「一键翻译」= 补全）
  let prev = null
  try { prev = await getBookTranslation(bookId) } catch (e) { LOG('读取旧缓存失败', e) }
  const map = { ...((prev && prev.paras) || {}) }

  // map 的键是「段落原文」，重复段落会合并成同一个键。因此不能用键数当已译段数，
  // 否则重复段落多的书覆盖率被严重低估 → 误判 partial → 打开时不自动开启翻译。
  // 这里按「段落实例」计数，并对相同文本去重后只请求一次。
  const instCount = new Map()
  for (const p of paras) instCount.set(p, (instCount.get(p) || 0) + 1)

  let doneParas = 0
  const uniqTodo = []
  for (const t of instCount.keys()) {
    if (hasCJK(map[t])) doneParas += instCount.get(t)
    else uniqTodo.push(t)
  }

  const saveSnapshot = () => putBookTranslation({
    bookId, paras: { ...map }, words: {}, createdAt: Date.now(),
    paraCount: doneParas, total, partial: true,
  }).catch(e => LOG('落盘失败', e))

  // 即使一段都没译，也要先报一次进度：让界面从「解析全书」切到「翻译正文」
  onProgress?.({ phase: 'paragraph', done: doneParas, total: grandTotal, resume: doneParas > 0 })
  LOG(`待译段落 ${uniqTodo.length} 个（去重前 ${total - doneParas}）；生词 ${wordTotal} 个`)

  const translator = createTranslator(signal)
  let lastSaved = doneParas
  let skipped = 0
  let idx = 0

  const reportParas = () =>
    onProgress?.({ phase: 'paragraph', done: doneParas, total: grandTotal, skipped })

  try {
    while (idx < uniqTodo.length) {
      if (signal?.aborted) throw abortErr()
      const chunk = uniqTodo.slice(idx, idx + CONCURRENCY)
      idx += chunk.length
      await Promise.all(chunk.map(async (t) => {
        let zh = null
        try {
          zh = await translator.translate(t)
        } catch (e) {
          if (e?.name === 'AbortError') throw e
          // 持续不可用（NETWORK_DOWN）直接中断整批；其余瞬时失败仅跳过本段
          if (e?.code === 'NETWORK_DOWN') throw e
          translator.state.failStreak++
          LOG('段落翻译失败', e?.code || e?.message, '失败连击=', translator.state.failStreak)
          if (translator.state.failStreak >= MAX_FAIL_STREAK) throw e
          return
        }
        if (zh) {
          map[t] = zh
          doneParas += instCount.get(t) || 1
          translator.state.failStreak = 0
        } else {
          skipped++
        }
      }))
      // 每完成一批立即回报进度：不会出现「进度一直 0%」的假死
      reportParas()
      if (doneParas - lastSaved >= SAVE_EVERY) { lastSaved = doneParas; await saveSnapshot() }
      await sleep(40)
    }
  } catch (e) {
    // 取消 / 网络中断：先保住已译部分，再把错误抛给 UI
    await saveSnapshot()
    throw e
  }

  if (signal?.aborted) { await saveSnapshot(); throw abortErr() }

  // 收尾重试：第一轮因瞬时抖动/限流被跳过的段落，再给一次机会（提升完整度）
  const retryList = uniqTodo.filter(t => !hasCJK(map[t]))
  if (retryList.length) {
    LOG(`收尾重试 ${retryList.length} 个失败段落`)
    for (let r = 0; r < retryList.length; r += CONCURRENCY) {
      if (signal?.aborted) throw abortErr()
      const chunk = retryList.slice(r, r + CONCURRENCY)
      await Promise.all(chunk.map(async t => {
        if (hasCJK(map[t])) return
        let zh = null
        for (let a = 0; a < 2 && !zh; a++) {
          try { zh = await translator.translate(t) } catch (e) { if (e?.name === 'AbortError') throw e }
          if (!zh && a < 1) await sleep(220)
        }
        if (zh) { map[t] = zh; doneParas += instCount.get(t) || 1; translator.state.failStreak = 0 }
      }))
      reportParas()
      await sleep(50)
    }
  }

  // 先把正文译文落盘，再做生词预热（生词阶段中断也不会丢正文）
  await saveSnapshot()
  let wordCount = 0
  onPhase?.('words')
  onProgress?.({ phase: 'words', done: doneParas, total: grandTotal })
  try {
    // 生词阶段用独立翻译器：重置熔断状态，避免正文阶段被限流「连坐」到生词
    const wordTranslator = createTranslator(signal, { cooldown: 60000, timeoutCooldown: 25000, maxStall: 120000 })
    wordCount = await prewarmWords(wordArr, signal, onProgress, doneParas, grandTotal, wordTranslator)
  } catch (e) {
    if (e?.name === 'AbortError') throw e
    LOG('生词预缓存中断（不影响正文）', e?.message || e)
  }

  // 生词阶段若被取消，仍保住已译正文（生词已尽量落盘）
  if (signal?.aborted) { await saveSnapshot(); throw abortErr() }

  const done = doneParas
  const coverage = total ? done / total : 0
  const partial = coverage < 0.98
  await putBookTranslation({
    bookId, paras: map, words: {}, createdAt: Date.now(),
    paraCount: done, total, coverage, partial, wordCount,
  })
  onProgress?.({ phase: 'done', done: grandTotal, total: grandTotal })
  LOG(`完成：${done}/${total} 段，coverage=${coverage.toFixed(3)}，生词 ${wordCount}`)
  return { paraCount: done, total, wordCount, missing: Math.max(0, total - done), coverage, partial, skipped }
}

export { getBookTranslation, deleteBookTranslation }
