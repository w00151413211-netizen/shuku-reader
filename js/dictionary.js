// 内建离线词典引擎：词形还原 + 毫秒级本地查询（不阻塞主线程）。
// 数据来自 ECDICT（英→中），由 tools/build-dict.cjs 生成：
//   core-dict.js  —— 高频词核心表（内存 Map，点词即查，亚毫秒级）
//   lemma-map.js  —— 不规则屈折 → 原形（went→go / children→child）
// 扩展词库（生僻词/专有名词）可经 Web Worker 载入 IndexedDB 的 offdict 表，详见 dict-worker.js。
import { CORE_DICT, CORE_SIZE } from './core-dict.js?v=23'
import { LEMMA_MAP, LEMMA_SIZE } from './lemma-map.js?v=23'
import { getOfflineExt, bulkOfflineExt } from './store.js?v=23'

// 一次性把核心词表装进内存 Map（~3 万条，仅模块加载时执行一次，~10ms，不在点击时）。
// 点词查询只是一次 Map.get，微秒级，绝不会卡 UI。
const _core = new Map()
for (const k in CORE_DICT) {
  const v = CORE_DICT[k]
  const i = v.indexOf('\t')
  const j = v.indexOf('\t', i + 1)
  _core.set(k, {
    phonetic: i > 0 ? v.slice(0, i) : '',
    pos: j > i ? v.slice(i + 1, j) : '',
    def: j > i ? v.slice(j + 1) : (i > 0 ? v.slice(i + 1) : v),
  })
}

// ---------- 词形还原（Lemmatization） ----------
// 先查不规则表（覆盖 went/children/mice 等），再按规则尝试；
// 关键：只有「还原后的词确实在词典里」才采纳，避免误判把普通词改坏。
export function lemmatize(word) {
  const w = String(word || '').toLowerCase().replace(/[^a-z']/g, '')
  if (!w) return w
  if (LEMMA_MAP[w]) return LEMMA_MAP[w]          // 不规则：went→go
  const cands = []
  if (w.endsWith('ies') && w.length > 4) cands.push(w.slice(0, -3) + 'y')      // tries→try
  if (w.endsWith('ied') && w.length > 4) cands.push(w.slice(0, -3) + 'y')      // cried→cry
  if (w.endsWith('es') && w.length > 3) cands.push(w.slice(0, -2))            // boxes→box / watches→watch
  if (w.endsWith('s') && w.length > 3 && !w.endsWith('ss') && !w.endsWith('us')) cands.push(w.slice(0, -1)) // runs→run
  if (w.endsWith('ed') && w.length > 3) {                                       // stopped→stop / used→use
    let b = w.slice(0, -2); if (/([a-z])\1$/.test(b)) b = b.slice(0, -1)
    cands.push(b); if (_core.has(b + 'e')) cands.push(b + 'e')
  }
  if (w.endsWith('ing') && w.length > 4) {                                      // running→run / making→make
    let b = w.slice(0, -3); if (/([a-z])\1$/.test(b)) b = b.slice(0, -1)
    cands.push(b); if (_core.has(b + 'e')) cands.push(b + 'e')
  }
  if (w.endsWith('er') && w.length > 4) {                                       // larger→large
    let b = w.slice(0, -2); if (/([a-z])\1$/.test(b)) b = b.slice(0, -1)
    cands.push(b); if (_core.has(b + 'e')) cands.push(b + 'e')
  }
  if (w.endsWith('est') && w.length > 5) {                                      // fastest→fast
    let b = w.slice(0, -3); if (/([a-z])\1$/.test(b)) b = b.slice(0, -1)
    cands.push(b); if (_core.has(b + 'e')) cands.push(b + 'e')
  }
  if (w.endsWith('ly') && w.length > 4) cands.push(w.slice(0, -2))            // quickly→quick
  for (const c of cands) if (_core.has(c)) return c
  return w
}

// ---------- 离线查询（优先查，毫秒级） ----------
// 返回 { word, phonetic, pos, def, source:'offline', lemmaOf? } 或 null。
// 先查原形/直接，再词形还原查，再查 IndexedDB 扩展词库（覆盖生僻词/专有名词）。
export async function lookupOffline(rawWord) {
  const w = String(rawWord || '').trim().toLowerCase().replace(/[.,!?;:"]/g, '')
  if (!w || !/^[a-z]/.test(w)) return null
  const direct = _core.get(w)
  if (direct && direct.def) return { word: w, ...direct, source: 'offline' }

  const lemma = lemmatize(w)
  if (lemma !== w) {
    const l = _core.get(lemma)
    if (l && l.def) return { word: lemma, ...l, source: 'offline', lemmaOf: w }
  }
  // 扩展词库（IndexedDB）：仅在核心表未命中时查，且为空表时立即返回，不影响性能
  try {
    const ext = await getOfflineExt(w)
    if (ext && ext.def) return { word: w, ...ext, source: 'offline' }
    if (lemma !== w) {
      const le = await getOfflineExt(lemma)
      if (le && le.def) return { word: lemma, ...le, source: 'offline', lemmaOf: w }
    }
  } catch (e) { /* IndexedDB 不可用时降级为仅核心表 */ }
  return null
}

// ---------- 扩展词库（可选）：经 Web Worker 从 data/offline-dict-full.txt 载入 IndexedDB ----------
// 仅当该文件存在时才启用，不阻塞主线程；查询走 IndexedDB（异步、毫秒级）。
// 用 localStorage 标记避免每次启动重复灌库。
const EXT_FLAG = 'offdict.v15'
let _extLoading = null
export function prepareOfflineExt() {
  if (_extLoading) return _extLoading
  _extLoading = new Promise((resolve) => {
    try {
      if (typeof Worker === 'undefined') return resolve(false)
      if (localStorage.getItem(EXT_FLAG) === '1') return resolve(true)   // 已加载过，跳过
      const wk = new Worker(new URL('./dict-worker.js?v=23', import.meta.url))
      const t = setTimeout(() => { try { wk.terminate() } catch (e) {} resolve(false) }, 60000)
      wk.onmessage = (e) => {
        if (e.data && e.data.type === 'done') {
          clearTimeout(t)
          try { localStorage.setItem(EXT_FLAG, '1') } catch (e2) {}
          resolve(true)
        } else if (e.data && e.data.type === 'error') { clearTimeout(t); resolve(false) }
      }
      wk.onerror = () => { clearTimeout(t); resolve(false) }
      // 用绝对 URL，避免 Worker 脚本位于 /js/ 时把相对路径解析成 /js/data/... 而 404
      const url = new URL('data/offline-dict-full.txt', location.href).href
      wk.postMessage({ url })
    } catch (e) { resolve(false) }
  })
  return _extLoading
}

export const CORE_COUNT = CORE_SIZE
export const LEMMA_COUNT = LEMMA_SIZE
