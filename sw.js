// 离线缓存：缓存应用外壳，使书架与阅读器可离线使用（书籍本身存于 IndexedDB）
// 策略：网络优先 + 缓存回退。资源均带版本号，缓存键与页面请求一致，避免
// 「断网时模块地址匹配不上 → 回退成 index.html → JS 被当 HTML 返回 → 整页白屏」。
const VERSION = '23'
const CACHE = 'ebook-reader-v23'
const V = '?v=' + VERSION
const CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css' + V,
  './js/app.js' + V,
  './js/store.js' + V,
  './js/translate-book.js' + V,
  './js/dict.js' + V,
  './js/dictionary.js' + V,
  './js/core-dict.js' + V,
  './js/lemma-map.js' + V,
  './js/dict-worker.js' + V,
  './js/txt2epub.js' + V,
  './js/covers.js' + V,
  './js/reader.js' + V,
  './js/settings.js' + V,
  './js/util.js' + V,
  './lib/foliate/view.js' + V,
  './lib/foliate/epub.js',
  './lib/foliate/epubcfi.js',
  './lib/foliate/mobi.js',
  './lib/foliate/paginator.js',
  './lib/foliate/fixed-layout.js',
  './lib/foliate/overlayer.js',
  './lib/foliate/progress.js',
  './lib/foliate/search.js',
  './lib/foliate/text-walker.js',
  './lib/foliate/tts.js',
  './lib/foliate/vendor/zip.js',
  './lib/foliate/vendor/fflate.js',
]

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(CORE).catch(() => {}))
      .then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== location.origin) return // 词典 / 翻译 API、字体 CDN 等走网络，不缓存

  e.respondWith((async () => {
    try {
      const res = await fetch(req)
      if (res && res.status === 200) {
        const copy = res.clone()
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {})
      }
      return res
    } catch (err) {
      const cached = await caches.match(req)
      if (cached) return cached
      // 只有「页面导航」才回退 index.html。
      // 脚本 / 样式请求若回退成 HTML，浏览器会因 MIME 不符而拒绝执行 → 阅读页纯白。
      if (req.mode === 'navigate') {
        const idx = await caches.match('./index.html')
        if (idx) return idx
      }
      return Response.error()
    }
  })())
})
