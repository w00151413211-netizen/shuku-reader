// 查词核心：统一的「双层查词」入口。
// 链路：本地缓存 → 内建离线词典（优先，毫秒级） → 在线 Google 兜底（仅离线未命中时）。
// 在线结果必写回本地缓存，下次同词直接命中，绝不重复联网。
import { getDict, setDict } from './store.js?v=23'
import { lookupOffline } from './dictionary.js?v=23'
import { getSettings } from './settings.js?v=23'

const OFFLINE_HINT = '离线词典未收录该词，请联网查询'
const REQ_TIMEOUT = 8000

async function fetchOnlineDef(word, signal) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' +
    encodeURIComponent(word)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT)
  try {
    const r = await fetch(url, { signal: signal || ctrl.signal })
    if (!r.ok) return null
    const data = await r.json()
    if (Array.isArray(data) && Array.isArray(data[0])) {
      const t = data[0].map(x => (x && x[0]) || '').join('').trim()
      return /[一-鿿]/.test(t) ? t : null
    }
    return null
  } catch { return null }
  finally { clearTimeout(timer) }
}

// rawWord：用户点选/点按的原文（可能含大小写、标点、屈折形）
// 返回：
//   { word, phonetic, pos, def, source:'offline'|'cache'|'online', lemmaOf? }
//   { word, error, offline?, canRetry? }
export async function lookupWord(rawWord, { signal, onLoading } = {}) {
  const word = String(rawWord || '').trim()
  if (!word) return { word, error: '空词' }
  const key = word.toLowerCase()

  // 1) 本地缓存（此前在线查到并落盘的释义）
  try {
    const cached = await getDict(key)
    if (cached && typeof cached === 'string' && cached.trim()) {
      return { word, def: cached, source: 'cache', phonetic: '', pos: '' }
    }
  } catch (e) { /* ignore */ }

  // 2) 内建离线词典（优先，毫秒级，含词形还原）
  try {
    const off = await lookupOffline(word)
    if (off && off.def) {
      return { word: off.word, phonetic: off.phonetic, pos: off.pos, def: off.def, source: 'offline', lemmaOf: off.lemmaOf }
    }
  } catch (e) { /* ignore */ }

  // 缓存模式：完全离线，不发起任何网络请求
  const svc = (getSettings().translateService || 'google')
  if (svc === 'cache') {
    return { word, error: OFFLINE_HINT, offline: true, canRetry: false }
  }

  // 3) 在线兜底（当且仅当离线词典未命中）
  try { onLoading?.('正在联网查询…') } catch (e) {}
  const online = await fetchOnlineDef(word, signal)
  if (online) {
    try { await setDict(key, online) } catch (e) {}   // 关键：写回本地缓存
    return { word, def: online, source: 'online' }
  }

  // 4) 失败：区分断网 / 请求失败（后者可重试）
  const offline = (typeof navigator !== 'undefined' && navigator.onLine === false)
  return { word, error: offline ? OFFLINE_HINT : '联网查询失败，请重试', offline, canRetry: !offline }
}
