// 后台 Worker：把 data/offline-dict-full.txt 批量载入 IndexedDB 的 offdict 表。
// 在独立线程执行，不阻塞阅读器主线程；查询时主线程只做 IndexedDB 的 key 查询（异步、毫秒级）。
// 经典 Worker（无 import），兼容 iOS WKWebView。
self.onmessage = async (ev) => {
  const url = ev.data && ev.data.url
  if (!url) { self.postMessage({ type: 'error', message: 'no url' }); return }
  let text
  try {
    const r = await fetch(url)
    if (!r.ok) { self.postMessage({ type: 'error', message: 'HTTP ' + r.status }); return }
    text = await r.text()
  } catch (e) { self.postMessage({ type: 'error', message: String(e) }); return }

  const lines = text.split('\n')
  const dbName = 'book-reader-db'
  const dbVer = 3
  let db
  try {
    db = await new Promise((res, rej) => {
      const req = indexedDB.open(dbName, dbVer)
      req.onsuccess = () => res(req.result)
      req.onerror = () => rej(req.error)
    })
  } catch (e) { self.postMessage({ type: 'error', message: 'db ' + e }); return }

  // 分块写入，单事务批量提交，避免一次性 4 万条卡死 Worker
  const CHUNK = 2000
  let done = 0
  try {
    for (let i = 0; i < lines.length; i += CHUNK) {
      const slice = lines.slice(i, i + CHUNK)
      await new Promise((res, rej) => {
        const t = db.transaction('offdict', 'readwrite')
        const os = t.objectStore('offdict')
        for (const line of slice) {
          if (!line) continue
          const tab = line.indexOf('\t')
          const tab2 = line.indexOf('\t', tab + 1)
          const tab3 = line.indexOf('\t', tab2 + 1)
          const word = line.slice(0, tab)
          const phonetic = tab2 > tab ? line.slice(tab + 1, tab2) : ''
          const pos = tab3 > tab2 ? line.slice(tab2 + 1, tab3) : ''
          const def = tab3 > tab2 ? line.slice(tab3 + 1) : line.slice(tab2 + 1)
          if (word) os.put({ word, value: { phonetic, pos, def } })
        }
        t.oncomplete = () => res()
        t.onerror = () => rej(t.error)
      })
      done += slice.length
      self.postMessage({ type: 'progress', n: done })
    }
    self.postMessage({ type: 'done', n: done })
  } catch (e) {
    self.postMessage({ type: 'error', message: String(e) })
  } finally {
    try { db.close() } catch (e) {}
  }
}
