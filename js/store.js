// IndexedDB 存储层：书籍、阅读进度、词典缓存、整本翻译缓存
const DB_NAME = 'book-reader-db'
const DB_VERSION = 3
let _db = null

function openDB() {
  if (_db) return _db
  _db = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('books')) {
        const os = db.createObjectStore('books', { keyPath: 'id' })
        os.createIndex('addedAt', 'addedAt')
      }
      if (!db.objectStoreNames.contains('dict')) {
        db.createObjectStore('dict', { keyPath: 'key' })
      }
      // 整本翻译缓存：每本书一份，paras 为「原文→译文」映射，可离线复用
      if (!db.objectStoreNames.contains('translations')) {
        db.createObjectStore('translations', { keyPath: 'bookId' })
      }
      // 扩展离线词库（生僻词/专有名词）：由 Web Worker 从 data/offline-dict-full.txt 批量载入
      if (!db.objectStoreNames.contains('offdict')) {
        db.createObjectStore('offdict', { keyPath: 'word' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return _db
}

function tx(store, mode, fn) {
  return openDB().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const os = t.objectStore(store)
    const request = fn(os)
    t.oncomplete = () => resolve(request ? request.result : undefined)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  }))
}

export function addBook(record) {
  return tx('books', 'readwrite', os => os.put(record))
}
export function getAllBooks() {
  return tx('books', 'readonly', os => os.getAll()).then(list => (list || []).sort((a, b) => b.addedAt - a.addedAt))
}
export function getBook(id) {
  return tx('books', 'readonly', os => os.get(id))
}
export function deleteBook(id) {
  return tx('books', 'readwrite', os => os.delete(id))
}
export function updateBook(id, patch) {
  return getBook(id).then(rec => {
    if (!rec) return null
    const merged = { ...rec, ...patch }
    return tx('books', 'readwrite', os => os.put(merged)).then(() => merged)
  })
}

// ---- 词典缓存（查词结果持久化，离线可用）----
export function getDict(key) {
  return tx('dict', 'readonly', os => os.get(key)).then(r => r && r.value)
}
export function setDict(key, value) {
  return tx('dict', 'readwrite', os => os.put({ key, value }))
}
// 批量写入词典（整本翻译时的生词预缓存），单事务完成
export function bulkSetDict(entries) {
  if (!entries || !entries.length) return Promise.resolve(0)
  return openDB().then(db => new Promise((resolve, reject) => {
    const t = db.transaction('dict', 'readwrite')
    const os = t.objectStore('dict')
    for (const [key, value] of entries) os.put({ key, value })
    t.oncomplete = () => resolve(entries.length)
    t.onerror = () => reject(t.error)
  }))
}

// ---- 扩展离线词库（生僻词/专有名词，IndexedDB）----
export function getOfflineExt(word) {
  return tx('offdict', 'readonly', os => os.get(String(word).toLowerCase()))
    .then(r => (r && r.value) || null)
}
export function bulkOfflineExt(entries) {
  if (!entries || !entries.length) return Promise.resolve(0)
  return openDB().then(db => new Promise((resolve, reject) => {
    const t = db.transaction('offdict', 'readwrite')
    const os = t.objectStore('offdict')
    for (const [word, value] of entries) os.put({ word: String(word).toLowerCase(), value })
    t.oncomplete = () => resolve(entries.length)
    t.onerror = () => reject(t.error)
  }))
}

// ---- 整本翻译缓存 ----
// 取值后 paras 是普通对象，调用方自行转 Map
export function getBookTranslation(bookId) {
  return tx('translations', 'readonly', os => os.get(bookId))
}
export function putBookTranslation(rec) {
  return tx('translations', 'readwrite', os => os.put(rec))
}
export function deleteBookTranslation(bookId) {
  return tx('translations', 'readwrite', os => os.delete(bookId))
}
